import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, Run } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

test(
  'Act withholds premature delivery, rechecks actual edits and requires each requested script receipt',
  {
    skip: process.platform !== 'darwin',
    timeout: 90_000,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-verification-host-'));
    const errors: string[] = [];
    const turns: { system: string; result: string; tools: string[] }[] = [];
    let scenario: 'syntax' | 'scripts' | 'failure' | 'denied' | 'revoked' | 'paused' = 'syntax';
    let pauseWorkspace: () => Promise<void>;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          messages: { role: string; content: string }[];
          tools: { function: { name: string } }[];
        };
        const system = JSON.stringify(body.messages.filter((m) => m.role === 'system'));
        const result = body.messages
          .filter((m) => m.role === 'tool')
          .map((m) => m.content)
          .join('\n');
        const request = turns.push({ system, result, tools: body.tools.map((t) => t.function.name) });
        const turn = request - Number(scenario !== 'syntax' && scenario !== 'paused');
        assert(turn <= 6);
        if (scenario === 'revoked' && turn === 1) await pauseWorkspace();
        const digest = result.match(/"sourceSha256"\s*:\s*"([a-f0-9]{64})"/)?.[1];
        function action() {
          if (scenario === 'paused' || (scenario === 'revoked' && turn > 1)) return;
          if (scenario === 'syntax') {
            if (turn === 1)
              return {
                name: 'write_file',
                args: { path: 'sum.cjs', content: 'module.exports = ;' },
              };
            if (turn === 3)
              return {
                name: 'edit_file',
                args: { path: 'sum.cjs', oldText: '= ;', newText: '= 42;' },
              };
            return;
          }
          if (!turn) {
            const quote = body.messages.findLast(m => m.role === 'user')!.content;
            const commands = scenario === 'scripts' ? ['npm test', 'npm run build']
              : scenario === 'denied' || scenario === 'failure' ? ['npm test'] : [];
            const requirements = commands.map(command => ({
              action: 'test', value: scenario === 'denied' ? 'forbid' : 'require', command, quote,
            }));
            return { name: 'load_capabilities', args: {
              groups: ['verification'], ...(commands.length && { requirements }),
            } };
          }
          if (turn === 1) return { name: 'verify_project', args: { check: 'static' } };
          if (turn === 2 || (scenario === 'scripts' && turn === 4)) {
            assert(digest, 'static source digest missing in tool output: ' + result.slice(-650));
            return {
              name: 'verify_project',
              args: { check: turn === 2 ? 'test' : 'build', expectedSourceSha256: digest },
            };
          }
        }
        const call = action();
        const delta = call
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'verify-' + turn,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                },
              ],
            }
          : {
              role: 'assistant',
              content:
                scenario !== 'failure' && turn >= 4 ? 'Checked delivery.' : 'Premature success.',
            };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const stop of [false, true]) {
          const packet = {
            id: 'v-' + turn,
            model: 'fixture',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [
              {
                index: 0,
                delta: stop ? {} : delta,
                finish_reason: stop ? (call ? 'tool_calls' : 'stop') : null,
              },
            ],
          };
          res.write('data: ' + JSON.stringify(packet) + '\n\n');
        }
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error));
        res.writeHead(400).end('bad fixture request');
      }
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const address = upstream.address();
    assert(address && typeof address === 'object');
    const api = await createApi({
      dataDir: join(dir, 'api'),
      demo: true,
      arkKey: 'local-verification-fixture',
      arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: join(dir, 'agent'),
      apiUrl: api.app.listeningOrigin,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      const project = (await local.app.inject({ url: '/local/bootstrap', headers })).json<{
        projects: Project[];
      }>().projects[0];
      // A saved pause from an older installation must not control the internal verifier.
      local.store.put('project-capability-pauses', login.user.id, {
        id: project.id, pauses: { plugins: ['project-verification'] },
      });
      pauseWorkspace = async () => {
        const response = await local.app.inject({
          method: 'PATCH', url: '/local/projects/' + project.id + '/capabilities', headers,
          payload: { kind: 'plugins', capabilityId: 'workspace', paused: true },
        });
        assert.equal(response.statusCode, 200, response.body);
      };
      async function run(name: typeof scenario, prompt: string) {
        scenario = name;
        turns.length = 0;
        const session = (
          await local.app.inject({
            method: 'POST',
            url: '/local/sessions',
            headers,
            payload: { projectId: project.id },
          })
        ).json();
        const response = await local.app.inject({
          method: 'POST',
          url: '/local/sessions/' + session.id + '/runs',
          headers,
          payload: { prompt, mode: 'ark', workMode: 'act', expertTeamChoice: 'none' },
        });
        assert.equal(response.statusCode, 200, response.body);
        const id = response.json<Run>().id;
        const deadline = Date.now() + 25_000;
        do {
          assert.deepEqual(errors, []);
          const current = local.store.get<Run>('run', id, login.user.id);
          if (current?.endedAt) return current;
          await delay(25);
        } while (Date.now() < deadline);
        assert.fail('verification run timed out');
      }
      const syntax = await run('syntax', '请创建文件 sum.cjs 并写入有效的 JavaScript 代码。');
      assert.equal(syntax.status, 'completed', syntax.error);
      assert.equal(syntax.text, 'Checked delivery.');
      assert.equal(turns.length, 4);
      assert.match(turns[2].system, /语法检查失败/);
      assert.equal(await readFile(join(project.root, 'sum.cjs'), 'utf8'), 'module.exports = 42;');
      const checks = local.store
        .list<TraceEvent>('trace-event', login.user.id)
        .filter((t) => t.traceId === syntax.id && t.kind === 'project.syntax_check')
        .sort((a, b) => a.sequence - b.sequence);
      assert.deepEqual(
        checks.map((t) => t.status),
        ['failed', 'passed'],
      );
      await writeFile(
        join(project.root, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test sum.test.cjs', build: 'node build.cjs' } }),
      );
      await writeFile(
        join(project.root, 'sum.test.cjs'),
        "require('node:test')('sum',()=>require('node:assert/strict').equal(require('./sum.cjs'),42));",
      );
      await writeFile(
        join(project.root, 'build.cjs'),
        "require('node:fs').writeFileSync('sum.cjs','private');",
      );
      const scripts = await run('scripts', '运行 npm test 和 npm run build');
      assert.deepEqual(errors, []);
      assert.equal(scripts.status, 'completed', scripts.error);
      assert.equal(scripts.text, 'Checked delivery.');
      assert.equal(turns.length, 6);
      assert(!turns[0].tools.includes('verify_project'));
      assert(turns[1].tools.includes('verify_project'));
      assert.match(turns[4].system, /build 未通过/);
      assert.match(turns[5].result, /"runner":"node-test"/);
      assert.match(turns[5].result, /"runner":"node"/);
      assert.equal(await readFile(join(project.root, 'sum.cjs'), 'utf8'), 'module.exports = 42;');
      await run('denied', '检查项目语法，不要运行 npm test');
      assert.deepEqual(errors, []);
      assert.match(turns.at(-1)?.result ?? '', /未收到用户直接运行/);
      assert.doesNotMatch(turns.at(-1)?.result ?? '', /"runner":"node-test"/);
      await writeFile(join(project.root, 'sum.cjs'), 'module.exports = 43;');
      const failure = await run('failure', '运行 npm test');
      assert.deepEqual(errors, []);
      assert.equal(failure.status, 'failed', failure.error);
      assert.equal(failure.text, '');
      assert.match(failure.error ?? '', /test 未通过/);
      assert.match(turns.at(-1)?.result ?? '', /ERR_ASSERTION/);
      await run('revoked', '检查项目语法');
      assert(!turns[0].tools.includes('verify_project'));
      assert(turns[1].tools.includes('verify_project'));
      assert.match(turns.at(-1)?.result ?? '', /授权.*不可用/);
      assert.doesNotMatch(turns.at(-1)?.result ?? '', /sourceSha256/);
      const paused = await run('paused', '检查项目语法');
      assert(!turns[0].tools.includes('read_file'));
      assert(!turns[0].tools.includes('verify_project'));
      // Continuing a pre-upgrade request neither installs a plugin nor restores workspace access.
      local.store.put('capability-request', login.user.id, {
        id: 'old-request', sessionId: paused.sessionId, projectId: project.id,
        pluginId: 'project-verification', state: 'pending', reason: '检查语法', createdAt: new Date().toISOString(),
      });
      const acknowledged = await local.app.inject({
        method: 'POST', url: '/local/sessions/' + paused.sessionId + '/capabilities/old-request',
        headers, payload: { approved: true },
      });
      assert.equal(acknowledged.statusCode, 200, acknowledged.body);
      assert.deepEqual(acknowledged.json().requests, []);
      const stored = local.store.get<{ pauses: { plugins: string[] } }>(
        'project-capability-pauses', project.id, login.user.id,
      );
      assert(stored?.pauses.plugins.includes('workspace'));
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
