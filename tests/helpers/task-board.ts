import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../../apps/agent/server.ts';
import { createApi } from '../../apps/api/server.ts';
import { DEFAULT_AGENT_MODEL } from '../../packages/shared/model-budget.ts';
import type { TaskBoardData } from '../../packages/shared/task-board.ts';
import type { LocalBootstrap } from '../../packages/shared/types.ts';

export const board = (projectId: string) => '/local/board?projectId=' + projectId;
type Method = 'POST' | 'PATCH' | 'DELETE' | 'PUT';

export async function fixture(
  t: TestContext,
  tool?: { name: string; args: object },
  official = true,
  assistant?: (body: { messages: {role:string;content:unknown}[]; tools?: unknown[]; model:string }) => unknown,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-board-'));
  const requests: { prompt: string; model: string; history: string }[] = [];
  const toolResults: string[] = [];
  const held: (() => void)[] = [];
  const release = () => held.splice(0).forEach((done) => done());
  // Only the final provider is simulated. Auth, capacity, run lifecycle, history
  // and the durable queue are shared with the normal desktop Agent.
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const messages = body.messages as { role: string; content: unknown }[];
    const last = messages.findLastIndex((m) => m.role === 'user');
    if (assistant) {
      for (const m of messages.slice(last+1))
        if (m.role === 'tool') toolResults.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    }
    const personal = assistant && JSON.stringify(messages[last]?.content).includes('currentUser')
      ? assistant(body) : undefined;
    const prompt =
      JSON.stringify(messages[last]?.content ?? '')
        .match(/BOARD_[A-Z_]+/g)
        ?.at(-1) ?? '';
    // Continuations put the reviewer's next step in the last user message.
    // Hold that live turn until stop, just like the first review.
    const goalRound =
      prompt === 'BOARD_GOAL' || (!prompt && JSON.stringify(messages).includes('BOARD_GOAL'));
    requests.push({ prompt, model: body.model, history: JSON.stringify(messages.slice(0, last)) });
    if (!personal && (prompt.startsWith('BOARD_HOLD') || (goalRound && requests.length > 1))) {
      await new Promise<void>((resolve) => {
        held.push(resolve);
        res.once('close', resolve);
      });
      if (res.destroyed) return;
    }
    if (goalRound && body.stream === false) {
      const content = JSON.stringify({
        action: 'continue',
        summary: 'The requested report has not been verified yet.',
        newAttempts: [
          {
            hypothesis: 'The report could still be missing.',
            steps: ['Read the report and verify the contents.'],
            successSignal: 'The file matches the request.',
          },
        ],
        completionAssessment: {
          status: 'not_ready',
          explanation: 'No evidence yet.',
          missingEvidence: ['report.md'],
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'board-review',
          object: 'chat.completion',
          choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        }),
      );
      return;
    }
    if (prompt === 'BOARD_FAIL') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'BadRequest', message: 'Rejected by fixture' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const callTool = !personal && tool && !messages.slice(last + 1).some((m) => m.role === 'tool');
    const reply = personal ? { role:'assistant',content:JSON.stringify(personal) } : callTool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'board-' + requests.length,
              type: 'function',
              function: { name: tool.name, arguments: JSON.stringify(tool.args) },
            },
          ],
        }
      : { role: 'assistant', content: 'Result of ' + prompt };
    for (const [delta, finish_reason] of [
      [reply, null],
      [{}, callTool ? 'tool_calls' : 'stop'],
    ]) {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write('data: ' + JSON.stringify({ id: 'board', model: body.model, choices }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: official ? 'board-test-only' : undefined,
    arkBase: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
    modelId: DEFAULT_AGENT_MODEL,
  });
  const capacity = { waits: 0 };
  api.app.addHook('onResponse', async (request, reply) => {
    if (request.url === '/api/v1/chat/completions' && reply.statusCode === 429) capacity.waits++;
  });
  const apiUrl = await api.app.listen({ host: '127.0.0.1', port: 0 });
  const start = () => createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
  let local = await start();
  t.after(async () => {
    release();
    await local.app.close();
    await api.app.close();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });
  const login = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
  const { token } = login.json<{ token: string }>();
  const headers = { authorization: 'Bearer ' + token };
  async function call(url: string, payload?: unknown, method?: Method, credential = token) {
    return local.app.inject({
      method: method || (payload ? 'POST' : 'GET'),
      url,
      headers: { authorization: 'Bearer ' + credential },
      ...(payload ? { payload } : {}),
    });
  }
  async function good<T = TaskBoardData>(url: string, payload?: unknown, method?: Method) {
    const response = await call(url, payload, method);
    assert.equal(response.statusCode, 200, url + ' ' + response.body);
    return response.json<T>();
  }
  const { projects, sessions } = await good<LocalBootstrap>('/local/bootstrap');
  const projectId = projects[0].id;
  const sessionId = sessions[0].id;
  async function until(predicate: (b: TaskBoardData) => boolean, project = projectId) {
    const deadline = Date.now() + 12000;
    for (;;) {
      const b = await good(board(project));
      if (predicate(b)) return b;
      if (Date.now() > deadline) assert.fail('Board did not settle: ' + JSON.stringify(b));
      await delay(35);
    }
  }
  async function restart() {
    await local.app.close();
    local = await start();
  }
  return {
    api,
    dir,
    capacity,
    headers,
    inject: () => local.app,
    project: projects[0],
    projectId,
    sessionId,
    requests,
    toolResults,
    release,
    call,
    good,
    until,
    restart,
  };
}
