import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

// Give the independent continuation scenario its own store and account.
// Sharing one would span three per-account gateway rate windows.
for (const continuationOnly of [true, false]) test(
  continuationOnly
    ? 'native Main resumes an empty cutoff with an unchanged prefix and writes once'
    : 'native Main passes the old 12-turn limit and resumes after a checkpoint pause',
  { timeout: 120_000 },
  async () => {
    const checkpoint = 13;
    const dir = await mkdtemp(join(tmpdir(), 'lm-act-loop-native-'));
    const failures: string[] = [];
    let retryPrefix: unknown, retryTools: unknown;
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
              JSON.stringify(content).match(/ACT-FIXTURE:(unique|repeated|mixed|resume|truncated|recoverLength|emptyLength|longReply|handoff|observationRetry)/u)?.[1],
          )
          .findLast(Boolean);
        assert(tag, 'expected a known user instruction');
        const handoff = tag === 'handoff';
        const retry = tag === 'observationRetry';
        // Round zero registers the user's staging choice. The same input alone
        // cannot activate progress tools.
        const turn = (requests.get(tag) ?? (handoff || retry ? -1 : 0)) + 1;
        requests.set(tag, turn);
        const longReply = tag === 'longReply';
        const finished = (retry && turn === 4) || tag === 'resume' || (tag === 'recoverLength' && turn === 3) || (longReply && turn === 6) || (tag === 'unique' && turn === checkpoint + 1) || (handoff && turn === 10);
        if (handoff && turn === 8) {
          assert(body.tools?.some(t => t.function.name === 'read_file'));
          assert(body.tools?.some(t => t.function.name === 'record_progress'));
          assert.match(JSON.stringify(body.messages), /progress.md/);
          assert(!body.tools?.some(t => t.function.name === 'read_progress'));
        }
        if (tag === 'resume' || tag === 'unique') {
          assert(!body.tools?.some(t => t.function.name === 'record_progress'));
          assert(!JSON.stringify(body.messages).includes('按实际依赖分阶段'));
        }
        if (handoff && turn === 10) {
          assert(body.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('RESUME_POINT')));
        }
        if (handoff && turn === 9) {
          assert(body.tools?.some(t => t.function.name === 'read_file'));
          assert(body.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes('RESUME_POINT')));
          assert(!body.messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes('RESUME_POINT')));
        }
        if (retry && turn === 2) {
          retryPrefix = body.messages;
          retryTools = body.tools;
        }
        if (retry && turn === 3) {
          assert.equal(body.messages.at(-1)?.role, 'user');
          assert.match(String(body.messages.at(-1)?.content), /LightMao 自动续接/);
          assert.deepEqual(body.messages.slice(0,-1),retryPrefix);
          assert.deepEqual(body.tools,retryTools);
          assert.equal(body.messages.at(-2)?.role, 'tool');
          assert(!JSON.stringify(body.messages).includes('fixture'.repeat(10)));
          assert(body.tools?.some(t => t.function.name === 'write_file'));
        } else {
          assert(!JSON.stringify(body.messages).includes('LightMao 自动续接'));
        }
        const emptyLimit = (retry && turn === 2) || tag === 'emptyLength' || (tag === 'recoverLength' && turn < 3);
        const truncated = tag === 'truncated' || emptyLimit || (longReply && !finished);
        if (tag === 'recoverLength' && turn === 3)
          assert.match(JSON.stringify(body.messages), /连续达到输出上限/);
        if (longReply && turn > 1)
          assert.match(JSON.stringify(body.messages), /直接续写剩余内容/);
        if ((tag === 'recoverLength' || tag === 'emptyLength') && turn === 2)
          {
            assert.match(JSON.stringify(body.messages), /上次生成达到单次输出上限/);
            assert(!JSON.stringify(body.messages).includes('fixture'.repeat(10)));
          }
        const name = turn === 0 ? 'load_capabilities' : handoff ? (turn === 8 ? 'record_progress' : turn === 9 ? 'read_progress' : 'read_file')
          : retry && turn === 3 ? 'write_file'
          : tag === 'mixed' ? ['read_file', 'project_memory', 'search_archive'][(turn - 1) % 3]
          : truncated ? 'write_file' : turn === 1 ? 'read_file' : 'read_tool_result';
        assert(
          turn <= (longReply ? 6 : retry ? 4 : handoff ? 10 : tag === 'unique' ? checkpoint + 1 : tag === 'repeated' || tag === 'mixed' ? checkpoint : 4),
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
        if (!finished && !emptyLimit && !longReply)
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
        const delta = longReply ? { role: 'assistant', content: 'Part-' + turn + '.' }
          : emptyLimit ? { role: 'assistant', reasoning_content: 'fixture'.repeat(42000) } : finished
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
                      turn === 0 ? {requirements:[{action:'staged',value:'require',quote:'分阶段执行并验证这个项目'}]}
                      : handoff ? turn === 9 ? {} : turn === 8 ? { summary: 'RESUME_POINT', gaps: ['check last section'] }
                        : { path: 'large.txt', offset: (turn - 1) * 4000, limit: 4000 }
                      : retry && turn === 3 ? { path: 'after-retry.txt', createOnly:true, content:'verified next step' }
                      : truncated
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
      await writeFile(join(project.root, 'large.txt'), '1234567890'.repeat(4000));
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
            prompt: `ACT-FIXTURE:${tag} work with this fixture` + (tag === 'handoff' || tag === 'observationRetry' ? ' 分阶段执行并验证这个项目' : ''),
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
      if (continuationOnly) {
        const truncated = await run(await session(), 'truncated');
        assert.equal(truncated.status, 'failed', truncated.error);
        assert.match(truncated.error || '', /自动分段续接仍未完成/u);
        assert.equal(requests.get('truncated'), 4);
        await assert.rejects(readFile(join(project.root, 'must-not-exist.gd')), { code: 'ENOENT' });
        const recovered = await run(await session(), 'recoverLength');
        assert.equal(recovered.status, 'completed', recovered.error);
        assert.match(recovered.text, /Finished with the observed/);
        assert.equal(requests.get('recoverLength'), 3);
        assert.equal(recovered.toolCount, 0);
        const exhausted = await run(await session(), 'emptyLength');
        assert.equal(exhausted.status, 'failed', exhausted.error);
        assert.match(exhausted.error || '', /自动分段续接仍未完成/u);
        assert.equal(requests.get('emptyLength'), 4);
        assert.equal(exhausted.text, '');
        const long = await run(await session(), 'longReply');
        assert.equal(long.status, 'completed', JSON.stringify({ error: long.error, failures }));
        assert.equal(long.text, 'Part-1.Part-2.Part-3.Part-4.Part-5.Part-6.');
        assert.equal(long.toolCount, 0);
        const retry = await run(await session(), 'observationRetry');
        assert.equal(retry.status, 'completed', retry.error);
        assert.equal(requests.get('observationRetry'), 4);
        assert.equal(retry.toolCount, 3);
        assert.equal(await readFile(join(project.root, 'after-retry.txt'),'utf8'), 'verified next step');
        assert.deepEqual((await readdir(join(dir,'agent'))).filter(x => x.startsWith('act-')), []);
        assert.deepEqual(failures, []);
        return;
      }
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
      const journals = async () => (await readdir(join(dir,'agent'))).filter(x => x.startsWith('act-'));
      assert.deepEqual(await journals(), []);
      const handoff = await run(await session(), 'handoff');
      assert.equal(handoff.status, 'completed', handoff.error);
      assert.equal(requests.get('handoff'), 10);
      assert.equal(handoff.toolCount, 10);
      assert.equal((await journals()).length, 1);
      const markdown = await readFile(join(dir,'agent',(await journals())[0],'progress.md'),'utf8');
      assert.match(markdown, /RESUME_POINT/);
      assert.match(markdown, /check last section/);
      await assert.rejects(readFile(join(project.root, 'progress.md')), { code: 'ENOENT' });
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
