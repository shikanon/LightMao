import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { captureEngineSnapshot } from '../apps/agent/engine-files.ts';
import type { Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';
import { readQueuedSubagentRecovery } from '../apps/agent/subagent-recovery.ts';

for (const enabled of [true, false])
  test(`real Goal prepareRequest ${enabled ? 'starts' : 'does not start'} the original queued child with collaboration ${enabled ? 'enabled' : 'disabled'}`,
    { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lm-goal-queued-pi-'));
      const hash = (text: string) => createHash('sha256').update(text).digest('hex');
      const contract = '{"version":1,"entry":"index.html"}';
      const errors: string[] = [];
      let phase: 'initial' | 'resumed' = 'initial';
      let mainRequests = 0, heldChildren = 0, recoveredRequests = 0;
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      const hold = (response: ServerResponse) =>
        new Promise<void>((resolve) => response.destroyed ? resolve() : response.once('close', () => resolve()));
      const send = (response: ServerResponse, delta: Record<string, unknown>) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish] of [[delta, null], [{}, delta.tool_calls ? 'tool_calls' : 'stop']] as const)
          response.write('data: ' + JSON.stringify({
            id: 'unbilled-queued-first-start', object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: part, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
          }) + '\n\n');
        response.end('data: [DONE]\n\n');
      };
      const upstream = createServer(async (request, response) => {
        try {
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const body = JSON.parse(raw);
          assert.equal(body.stream, true);
          const system = body.messages.filter((m: any) => m.role === 'system')
            .map((m: any) => JSON.stringify(m.content)).join('\n');
          if (!system.includes('你是 LightMao 的独立子 Agent，用中文')) {
            mainRequests++;
            await hold(response);
            return;
          }
          if (phase === 'initial') {
            heldChildren++;
            await hold(response);
            return;
          }
          assert(enabled);
          if (JSON.stringify(body.messages).includes('Occupy original queue slot')) {
            send(response, { role: 'assistant', content: '已有角色已退出执行，未提交文件，待主 Agent 核验。' });
            return;
          }
          assert(JSON.stringify(body.messages).includes('ORIGINAL_QUEUED_FRAMEWORK'));
          recoveredRequests++;
          if (recoveredRequests === 1)
            send(response, { role: 'assistant', tool_calls: [{
              index: 0, id: 'first-real-write', type: 'function', function: {
                name: 'write_file', arguments: JSON.stringify({
                  path: 'module2/state.js', content: 'export const firstStart = true;\n',
                }),
              },
            }] });
          else if (recoveredRequests === 2)
            send(response, { role: 'assistant', content: '原排队职责已完成私有实现，待主 Agent 核验。' });
          else assert.fail('unexpected resumed child request');
        } catch (error) {
          if (response.destroyed) return;
          errors.push(String(error));
          if (!response.headersSent) response.writeHead(500);
          response.end('unbilled fixture failed');
        }
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const api = await createApi({
        dataDir: dir, demo: true, arkKey: 'unbilled-queue-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
      const executor = new IsolatedExecutor(join(dir, 'baseline-worker'));
      const until = async (predicate: () => boolean) => {
        const deadline = Date.now() + 18000;
        while (!predicate() && !errors.length && Date.now() < deadline) await delay(15);
        assert.deepEqual(errors, []);
        assert(predicate(), JSON.stringify({ mainRequests, heldChildren, recoveredRequests }));
      };
      try {
        assert((await executor.ready()).available);
        local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
        for (const id of ['writer', 'collaboration'])
          assert.equal((await api.app.inject({
            method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
          })).statusCode, 200);
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
        const project = (await local.app.inject({
          method: 'POST', url: '/local/projects', headers,
          payload: { name: 'Queued Goal recovery', engine: 'Web', description: '' },
        })).json<Project>();
        const session = (await local.app.inject({
          method: 'POST', url: '/local/sessions', headers, payload: { projectId: project.id },
        })).json<SessionView>();
        await mkdir(join(project.root, 'docs'));
        await writeFile(join(project.root, 'docs/game-contract.json'), contract);
        const started = await local.app.inject({
          method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
          payload: { mode: 'ark', workMode: 'goal',
            prompt: '持续实现独立 TypeScript 模块，主 Agent 保留入口和最终核验。',
            goalOptions: { evidencePolicy: 'artifact' } },
        });
        assert.equal(started.statusCode, 200, started.body);
        const first = started.json<Run>();
        await until(() => mainRequests === 1);
        local.collaboration.setPlan(owner, session.id, project.id, {
          objective: first.prompt, milestones: ['Independent source then Main review'],
          roles: [0, 1, 2].map((index) => ({
            id: 'role' + index, name: 'Role ' + index, kind: 'implementer',
            capabilities: ['project'], writePaths: ['module' + index + '/'],
          })),
        });
        const orchestrationId = hash(randomUUID());
        const baselineRoot = join(dir, 'collaboration-baselines', owner, orchestrationId, 'project');
        await mkdir(join(baselineRoot, '..'), { recursive: true });
        const snapshot = await captureEngineSnapshot(
          executor, project.root, baselineRoot, 20000, new AbortController().signal, 'web',
        );
        let target = '';
        for (const index of [0, 1, 2]) {
          const task = await local.collaboration.delegate(
            owner, login.token, session.id, project.id, first.id, 'ark',
            { roleId: 'role' + index, objective: index === 2 ? 'ORIGINAL_QUEUED_FRAMEWORK' : 'Occupy original queue slot',
              acceptance: 'Main must verify actual source', writePaths: ['module' + index + '/'],
              checkpointEveryTurns: 4 },
            undefined, { orchestrationId, baselineRoot, sourceBinding: {
              sourceSha256: snapshot.sha256, contractPath: 'docs/game-contract.json', contractSha256: hash(contract),
            } },
          );
          if (index === 2) target = task.id;
        }
        await until(() => heldChildren === 2);
        assert.equal(local.collaboration.get(owner, project.id, target).status, 'queued');
        await local.app.close();
        local = undefined;
        phase = 'resumed';
        if (!enabled)
          await api.app.inject({ method: 'PATCH', url: '/api/plugins/collaboration', headers, payload: { enabled: false } });
        local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
        const old = local.collaboration.get(owner, project.id, target);
        assert.equal(old.status, 'interrupted');
        assert.equal(old.memory, undefined);
        assert.equal(old.runtimeAttempt, undefined);
        const goal = local.workflows.goal(owner, session.id)!;
        const resumed = await local.app.inject({
          method: 'POST', url: `/local/sessions/${session.id}/goal/control`, headers,
          payload: { action: 'resume', revision: goal.revision },
        });
        assert.equal(resumed.statusCode, 200, resumed.body);
        await until(() => mainRequests === 2 &&
          (!enabled || local!.collaboration.get(owner, project.id, target).status === 'reported'));
        const current = local.collaboration.get(owner, project.id, target);
        const main = local.workflows.goal(owner, session.id)!.currentRunId!;
        assert.equal(local.collaboration.tasks(owner, session.id).length, 3);
        assert.equal(current.parentRunId, first.id);
        assert.deepEqual(local.store.list<ToolDetail>('tool-detail', owner).filter((d) => d.runId === main), []);
        if (enabled) {
          assert.equal(recoveredRequests, 2);
          assert.equal(current.runtimeAttempt?.number, 1);
          assert.equal(current.runtimeAttempt?.parentRunId, main);
          assert(readQueuedSubagentRecovery(local.store, owner, current));
          assert.equal(await readFile(join(dir, 'collaboration', owner, target, 'project/module2/state.js'), 'utf8'),
            'export const firstStart = true;\n');
        } else {
          await local.tick();
          assert.equal(recoveredRequests, 0);
          assert.equal(current.status, 'interrupted');
        }
        await assert.rejects(readFile(join(project.root, 'module2/state.js')), /ENOENT/);
        assert.deepEqual(errors, []);
      } finally {
        await local?.app.close();
        await executor.close();
        upstream.closeAllConnections();
        await api.app.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    });
