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

import { IsolatedExecutor } from '../../apps/agent/isolation.ts';
import { execFileSync } from 'node:child_process';

// A held Goal needs a source fingerprint but never executes project code.
// On Linux use the same read-only implementation as the native file worker.
export function heldGoalSnapshot(t: TestContext, root: string) {
  if (process.platform !== 'linux') return;
  const original = IsolatedExecutor.prototype.file;
  t.mock.method(IsolatedExecutor.prototype, 'file', async function (
    this: IsolatedExecutor, ...args: Parameters<IsolatedExecutor['file']>
  ) {
    if (args[0] === root && !args[1] && args[2] === 'fingerprint_project') {
      args[4]?.throwIfAborted();
      const scratch = await mkdtemp(join(tmpdir(), 'lm-goal-snapshot-'));
      try {
        const worker = join(import.meta.dirname, '../../dist/runtime/file-worker.cjs');
        const result = JSON.parse(execFileSync(process.execPath, [worker], {
          cwd: root,
          env: { TMPDIR: scratch },
          input: JSON.stringify({ root, operation: 'fingerprint_project', args: {} }),
          encoding: 'utf8',
          timeout: 8000,
        }));
        assert.equal(result.ok, true, result.error);
        return result.value;
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
    return original.call(this, ...args);
  });
}

export const board = (projectId: string) => '/local/board?projectId=' + projectId;
type Method = 'POST' | 'PATCH' | 'DELETE' | 'PUT';

export async function fixture(
  t: TestContext,
  tool?: { name: string; args: object },
  official = true,
  assistant?: (body: {
    messages: { role: string; content: unknown }[];
    tools?: unknown[];
    model: string;
  }) => unknown,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-board-'));
  const reviews: { messages: unknown[]; tools?: unknown[] }[] = [];
  const judgments: unknown[] = [];
  const goalFixture = {
    active: false,
    calls: 0,
    reviews: 0,
    initialGap: false,
    holdAssessment: false,
    missingIds: 0,
  };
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
      for (const m of messages.slice(last + 1))
        if (m.role === 'tool')
          toolResults.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    }
    const assessment =
      !!assistant && JSON.stringify(messages[last]?.content).includes('personalGoalReview');
    if (assessment) reviews.push(body);
    const personal = assessment
      ? (judgments.shift() ?? {
          verdict: 'insufficient',
          reason: '缺少可验证的交付证据。',
          refs: [],
        })
      : assistant && JSON.stringify(messages[last]?.content).includes('currentUser')
        ? assistant(body)
        : undefined;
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
    if (assessment && goalFixture.holdAssessment) {
      await new Promise<void>((resolve) => {
        held.push(resolve);
        res.once('close', resolve);
      });
      if (res.destroyed) return;
    }
    if ((goalRound || goalFixture.active) && body.stream === false) {
      const encoded = JSON.stringify(messages.map((m) => m.content)).includes('review_snapshot')
        ? messages
            .map((m) =>
              Array.isArray(m.content) ? m.content.map((c) => c.text).join('') : String(m.content),
            )
            .join(' ')
            .match(/<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/)?.[1]
        : undefined;
      if (goalFixture.active) goalFixture.reviews++;
      const candidate = encoded && JSON.parse(encoded).candidate;
      if (goalFixture.active && candidate) {
        const content = JSON.stringify({
          action: 'completion_candidate',
          candidateId: goalFixture.missingIds-- > 0 ? undefined : candidate.id,
          summary: '核对本次候选。',
          newAttempts: [],
          completionAssessment: {
            status: 'candidate',
            explanation: '已提交本次写入的文件。',
            missingEvidence: [],
          },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'project-review',
            object: 'chat.completion',
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
          }),
        );
        return;
      }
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
    let requested = tool;
    let callTool = !personal && tool && !messages.slice(last + 1).some((m) => m.role === 'tool');
    if (goalFixture.active && !personal && body.tools?.length) {
      const n = ++goalFixture.calls - (goalFixture.initialGap ? 1 : 0);
      requested =
        n === 1
          ? { name: 'write_file', args: { path: 'evidence.txt', content: 'verified' } }
          : n === 2 && goalFixture.initialGap
            ? { name: 'read_file', args: { path: join(projects[0].root, 'evidence.txt') } }
            : n === (goalFixture.initialGap ? 3 : 2)
              ? {
                  name: 'complete_goal',
                  args: {
                    evidence: [{ kind: 'file', ref: join(projects[0].root, 'evidence.txt') }],
                    report: {
                      findings: '核对当前项目交付文件，结果符合指定目标。',
                      verification: '检查本次写入和原文件的当前版本，文件内容与要求一致。',
                      limitations: '仅核对本次交付。',
                    },
                  },
                }
              : undefined;
      callTool = !!requested;
    }
    const reply =
      !personal && goalFixture.active && !body.tools?.length
        ? { role: 'assistant', content: JSON.stringify({ summary: '已交付指定文件，请核对。' }) }
        : personal
          ? { role: 'assistant', content: JSON.stringify(personal) }
          : callTool
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'board-' + requests.length,
                    type: 'function',
                    function: { name: requested!.name, arguments: JSON.stringify(requested!.args) },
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
    reviews,
    judgments,
    goalFixture,
    toolResults,
    release,
    call,
    good,
    until,
    restart,
  };
}
