import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

test(
  'native Main passes the old 12-turn limit and resumes after a checkpoint pause',
  { timeout: 120_000 },
  async () => {
    const checkpoint = 13;
    const dir = await mkdtemp(join(tmpdir(), 'lm-act-loop-native-'));
    const failures: string[] = [];
    const requests = new Map<string, number>();
    const sourceRefs = new Map<string, string>();
    const upstream = createServer(async (request, response) => {
      try {
        assert.equal(request.url, '/api/v3/chat/completions');
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          messages: { role: string; content: unknown }[];
          tools?: { function: { name: string } }[];
        };
        const tag = body.messages
          .filter(({ role }) => role === 'user')
          .map(
            ({ content }) =>
              JSON.stringify(content).match(/ACT-FIXTURE:(unique|repeated|mixed|resume|truncated)/u)?.[1],
          )
          .findLast(Boolean);
        assert(tag, 'expected a known user instruction');
        const turn = (requests.get(tag) || 0) + 1;
        requests.set(tag, turn);
        const finished = tag === 'resume' || (tag === 'unique' && turn === checkpoint + 1);
        const truncated = tag === 'truncated';
        const name = tag === 'mixed' ? ['read_file', 'project_memory', 'search_archive'][(turn - 1) % 3]
          : truncated ? 'write_file' : turn === 1 ? 'read_file' : 'read_tool_result';
        assert(
          turn <= (tag === 'unique' ? checkpoint + 1 : tag === 'repeated' || tag === 'mixed' ? checkpoint : 2),
          `native run did not stop: ${tag} turn ${turn}`,
        );
        if (tag === 'resume')
          assert(
            body.messages.some(
              ({ role, content }) =>
                role === 'user' && JSON.stringify(content).includes('ACT-FIXTURE:repeated'),
            ),
          );
        if (turn > 1 && !finished && !truncated)
          assert(
            body.messages.some(({ role }) => role === 'tool'),
            'missing prior observation',
          );
        if (!finished)
          assert(
            body.tools?.some(({ function: fn }) => fn.name === name),
            `${name} undeclared`,
          );
        if (turn === 2 && !finished && !truncated) {
          const ref = body.messages
            .filter(({ role }) => role === 'tool')
            .map(({ content }) => JSON.stringify(content).match(/详情引用 ([a-f0-9]{64})/u)?.[1])
            .find(Boolean);
          assert(ref, 'missing the original read receipt');
          sourceRefs.set(tag, ref);
        }
        const delta = finished
          ? { role: 'assistant', content: 'Finished with the observed project context.' }
          : {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `${tag}-${turn}`,
                  type: 'function',
                  function: {
                    name,
                    arguments: JSON.stringify(
                      truncated
                        ? { path: 'must-not-exist.gd', content: 'this response is truncated' }
                        : tag === 'mixed' && name !== 'read_file'
                          ? { query: 'fixture' }
                        : name === 'read_file'
                          ? { path: 'fixture.gd', offset: 0, limit: 640 }
                          : {
                              ref: sourceRefs.get(tag),
                              offset: tag === 'unique' ? (turn - 2) * 16 : (turn % 2) * 16,
                              limit: 16,
                            },
                    ),
                  },
                },
              ],
            };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const end of [false, true]) {
          response.write(
            `data: ${JSON.stringify({
              id: `watchdog-${tag}-${turn}`,
              object: 'chat.completion.chunk',
              created: 1,
              model: 'local-act-watchdog-fixture',
              choices: [
                {
                  index: 0,
                  delta: end ? {} : delta,
                  finish_reason: end
                    ? truncated
                      ? 'length'
                      : finished
                        ? 'stop'
                        : 'tool_calls'
                    : null,
                },
              ],
              ...(end
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            })}\n\n`,
          );
        }
        response.end('data: [DONE]\n\n');
      } catch (error) {
        failures.push(String(error));
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: join(dir, 'api'),
      demo: true,
      arkKey: 'act-watchdog-local-test-only',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: join(dir, 'agent'),
      apiUrl: api.app.listeningOrigin,
      actLoopCheckInterval: checkpoint,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id;
      const headers = { authorization: `Bearer ${login.token}` };
      for (const id of ['workspace', 'writer']) {
        const enabled = await api.app.inject({
          method: 'PATCH',
          url: `/api/plugins/${id}`,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(enabled.statusCode, 200, enabled.body);
      }
      const bootstrap = await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      assert.equal(bootstrap.statusCode, 200, bootstrap.body);
      const project = bootstrap.json<{ projects: Project[] }>().projects[0];
      await writeFile(join(project.root, 'fixture.gd'), '0123456789abcdef'.repeat(40));
      const session = async () => {
        const res = await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json<SessionView>().id;
      };
      const run = async (sid: string, tag: string) => {
        const res = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${sid}/runs`,
          headers,
          payload: {
            prompt: `ACT-FIXTURE:${tag} work with this fixture`,
            workMode: 'act',
            mode: 'ark',
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        const { id } = res.json<Run>();
        const end = Date.now() + 80_000;
        do {
          const run = local.store.get<Run>('run', id, owner);
          if (run?.endedAt) return run;
          await delay(35);
        } while (Date.now() < end && !failures.length);
        const final = local.store.get<Run>('run', id, owner);
        const tail = local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((event) => event.traceId === id)
          .slice(-8)
          .map(({ kind, name, status }) => ({ kind, name, status }));
        assert.fail(
          `Main did not settle: ${tag}; ${JSON.stringify({
            requests: Object.fromEntries(requests),
            final: final?.status,
            toolCount: final?.toolCount,
            error: final?.error,
            tail,
            failures,
          })}`,
        );
      };
      const checkpoints = (id: string) =>
        local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((e) => e.traceId === id && e.kind === 'act.loop.checkpoint');
      const toolResults = (id: string) =>
        local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((e) => e.traceId === id && e.kind === 'tool.finished');
      const uniqueSession = await session(),
        repeatedSession = await session();
      const [unique, repeated] = await Promise.all([
        run(uniqueSession, 'unique'),
        run(repeatedSession, 'repeated'),
      ]);
      assert.equal(unique.status, 'completed', unique.error);
      assert.equal(requests.get('unique'), checkpoint + 1);
      assert.deepEqual(
        checkpoints(unique.id).map((event) => event.status),
        ['continued'],
      );
      assert.equal(repeated.status, 'interrupted', repeated.error);
      assert.equal(repeated.stopReason, 'repeated-tool-loop');
      assert.equal(requests.get('repeated'), checkpoint);
      assert.equal(repeated.toolCount, checkpoint);
      assert.deepEqual(
        checkpoints(repeated.id).map((event) => event.status),
        ['interrupted'],
      );
      for (const result of [unique, repeated]) {
        const tools = toolResults(result.id);
        assert.equal(tools.length, checkpoint);
        assert(tools.every(({ status }) => status === 'completed'));
      }
      assert.notEqual(repeated.id, unique.id);
      const mixed = await run(await session(), 'mixed');
      assert.equal(mixed.status, 'interrupted', JSON.stringify({ error: mixed.error, failures }));
      assert.equal(mixed.stopReason, 'repeated-tool-loop');
      assert.equal(mixed.toolCount, checkpoint);
      assert.equal(requests.get('mixed'), checkpoint);
      assert(toolResults(mixed.id).every(({ status }) => status === 'completed'));
      assert.deepEqual(checkpoints(mixed.id).map(event => event.status), ['interrupted']);
      const resumed = await run(repeatedSession, 'resume');
      assert.equal(resumed.status, 'completed', resumed.error);
      assert.equal(requests.get('resume'), 1);
      const truncated = await run(await session(), 'truncated');
      assert.equal(truncated.status, 'failed', truncated.error);
      assert.match(truncated.error || '', /连续两次模型输出被截断/u);
      assert.equal(requests.get('truncated'), 2);
      await assert.rejects(readFile(join(project.root, 'must-not-exist.gd')), { code: 'ENOENT' });
      assert.deepEqual(failures, []);
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
