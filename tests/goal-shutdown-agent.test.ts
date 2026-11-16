import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { stopReferenceGameHost } from '../scripts/reference-game-host-stop.ts';
import type {
  AgentGoal,
  Project,
  Run,
  Session,
  SessionView,
  Usage,
} from '../packages/shared/types.ts';

const sourceText = 'A real Pi write completed before the next model response was interrupted.\n';
const objective =
  '持续写入并核对本项目的进度文档，保留全部原始内容。先写入进度记录再继续检查，不宣称任务完成。';
function send(response: ServerResponse, delta: Record<string, unknown>, terminal: boolean) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'unbilled-shutdown-fixture',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: null }],
      }) +
      '\n\n',
  );
  if (terminal) {
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'unbilled-shutdown-fixture',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
        }) +
        '\n\n',
    );
    response.end('data: [DONE]\n\n');
  }
}

for (const phase of ['working', 'progress-report', 'finalization-failure'] as const)
  for (const action of ['native-shutdown', 'benchmark-limit', 'goal-pause', 'run-stop'] as const)
    test(
      `real Pi ${action} during ${phase} preserves the source and canonical Goal without automatic replay`,
      { skip: process.platform !== 'darwin', timeout: 30000 },
      async () => {
        // Real API/Agent/Pi lifecycle with an explicitly synthetic, unpaid provider.
        // A completed tool turn precedes an open HTTP stream. Nothing targets the live workspace/DB.
        const dir = await mkdtemp(join(tmpdir(), 'lightmao-goal-shutdown-'));
        const toolTurns = phase === 'progress-report' ? 4 : 1;
        const sourceAtTurn = (turn: number) => sourceText + `Actual saved revision ${turn}.\n`;
        const finalSourceText = sourceAtTurn(toolTurns);
        const sourceSha = createHash('sha256').update(finalSourceText).digest('hex');
        let modelCalls = 0,
          heldClosed = false,
          finalBootstrapUnavailable = false;
        const errors: string[] = [],
          held = new Set<ServerResponse>();
        const upstream = createServer(async (request, response) => {
          try {
            assert.equal(request.url, '/chat/completions');
            let raw = '';
            for await (const chunk of request) raw += chunk;
            const body = JSON.parse(raw);
            assert.equal(body.stream, true);
            modelCalls++;
            if (modelCalls <= toolTurns) {
              assert(body.tools.some((tool: any) => tool.function.name === 'write_file'));
              send(
                response,
                {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'persist-source-before-stop-' + modelCalls,
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({
                          path: 'progress-note.txt',
                          content: sourceAtTurn(modelCalls),
                        }),
                      },
                    },
                  ],
                },
                true,
              );
            } else {
              assert.equal(
                modelCalls,
                toolTurns + 1,
                'no stopped/unknown request or Goal may replay automatically',
              );
              if (phase === 'progress-report') {
                assert(!body.tools?.length);
                assert(JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
                const receipt = JSON.parse(
                  body.messages.find((message: any) => message.role === 'user').content,
                );
                assert.equal(receipt.protocol, 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
                assert.equal(receipt.receipt.operations.length, toolTurns);
                assert(
                  receipt.receipt.operations.every(
                    (operation: any) =>
                      operation.tool === 'write_file' &&
                      operation.recordedState === 'completed' &&
                      !operation.isError &&
                      operation.archiveRef,
                  ),
                );
                assert(!body.messages.some((message: any) => message.role === 'tool'));
                assert(!JSON.stringify(body.messages).includes(sourceText));
              } else {
                assert(
                  body.messages.some((message: any) => message.role === 'tool'),
                  'the first actual write result reaches Pi history',
                );
              }
              held.add(response);
              response.once('close', () => {
                heldClosed = true;
                held.delete(response);
              });
              send(
                response,
                { role: 'assistant', content: '正在核对已保存的进度记录，尚未完成。' },
                false,
              );
            }
          } catch (error) {
            errors.push((error as Error).message);
            if (!response.headersSent)
              response.writeHead(500, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: 'private shutdown fixture failed' }));
          }
        });
        await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
        const api = await createApi({
          dataDir: dir,
          demo: true,
          arkKey: 'fixture-no-paid-shutdown-provider',
          arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
        });
        api.app.addHook('onRequest', async (request) => {
          if (finalBootstrapUnavailable && request.url === '/api/bootstrap')
            throw Object.assign(Error('fixture backend unavailable during finalization'), {
              statusCode: 503,
            });
        });
        await api.app.listen({ host: '127.0.0.1', port: 0 });
        const options = {
          dataDir: dir,
          apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
          tickMs: 25,
        };
        let local = await createLocalAgent(options);
        const until = async (check: () => boolean, label: string) => {
          const end = Date.now() + 10000;
          while (!check() && !errors.length && Date.now() < end) await delay(20);
          assert.deepEqual(errors, []);
          assert(check(), label + ': modelCalls=' + modelCalls);
        };
        try {
          const login = (
            await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
          ).json();
          const owner = login.user.id,
            headers = { authorization: 'Bearer ' + login.token };
          const writer = await api.app.inject({
            method: 'PATCH',
            url: '/api/plugins/writer',
            headers,
            payload: { installed: true, enabled: true },
          });
          assert.equal(writer.statusCode, 200, writer.body);
          await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
          const project = (
            await local.app.inject({
              method: 'POST',
              url: '/local/projects',
              headers,
              payload: { name: 'Private stop semantics fixture', engine: 'Web', description: '' },
            })
          ).json<Project>();
          const session = (
            await local.app.inject({
              method: 'POST',
              url: '/local/sessions',
              headers,
              payload: { projectId: project.id },
            })
          ).json<SessionView>();
          const started = await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/runs`,
            headers,
            payload: {
              prompt: objective,
              mode: 'ark',
              workMode: 'goal',
              goalOptions: { evidencePolicy: 'artifact', mediaBudget: { image: 0, video: 0 } },
            },
          });
          assert.equal(started.statusCode, 200, started.body);
          const runId = started.json<Run>().id;
          await until(
            () => modelCalls === toolTurns + 1,
            'Pi did not enter the actual hanging request',
          );
          assert.equal(
            await readFile(join(project.root, 'progress-note.txt'), 'utf8'),
            finalSourceText,
          );
          const before = local.workflows.goal(owner, session.id)!;
          assert.equal(before.status, 'active');
          assert.equal(before.currentRunId, runId);
          assert.equal(before.objective, objective);
          assert.equal(local.store.list('goal-contract', owner).length, 1);
          const immutableContracts = JSON.stringify(local.store.list('goal-contract', owner));
          const sourceVersion = before.runtime?.sourceVersion;
          assert.match(sourceVersion || '', /^[a-f0-9]{64}$/);
          const initialRunCount = local.store.list('run', owner).length;
          assert.equal(api.store.list('generation', owner).length, 0);
          assert.equal(api.store.list('perception-job', owner).length, 0);
          if (phase === 'finalization-failure') finalBootstrapUnavailable = true;

           if (action === 'benchmark-limit') {
             const boundary = await stopReferenceGameHost(local.app, dir);
             assert.deepEqual(boundary, {
               origin: 'host',
               route: '/local/native/prepare-shutdown',
             });
           } else if (action === 'native-shutdown') {
            const desktopKey = (await readFile(join(dir, 'desktop-control.key'))).toString('hex');
            const shutdown = await local.app.inject({
              method: 'POST',
              url: '/local/native/prepare-shutdown',
              headers: { 'x-lightmao-desktop-key': desktopKey },
              payload: {},
            });
            assert.equal(shutdown.statusCode, 200, shutdown.body);
          } else if (action === 'goal-pause') {
            const pause = await local.app.inject({
              method: 'POST',
              url: `/local/sessions/${session.id}/goal/control`,
              headers,
              payload: { action: 'pause', revision: before.revision },
            });
            assert.equal(pause.statusCode, 200, pause.body);
          } else {
            const stop = await local.app.inject({
              method: 'POST',
              url: `/local/runs/${runId}/stop`,
              headers,
              payload: {},
            });
            assert.equal(stop.statusCode, 200, stop.body);
          }
          await until(
            () => local.store.get<Run>('run', runId, owner)?.status !== 'running',
            'interrupted request did not settle',
          );
          await until(() => heldClosed, 'the aborted Pi HTTP transport did not close');
           const hostStop = action === 'native-shutdown' || action === 'benchmark-limit';
           const expectedRun = hostStop ? 'interrupted' : 'cancelled';
           const expectedGoal = hostStop ? 'interrupted' : 'paused';
          const run = (
            await local.app.inject({ method: 'GET', url: `/local/runs/${runId}`, headers })
          ).json<Run>();
          const goal = local.workflows.goal(owner, session.id)!;
          assert.equal(run.status, expectedRun, run.error);
          if (phase === 'finalization-failure')
            assert.match(
              run.error || '',
              /fixture backend unavailable during finalization/u,
              'a real finalization HTTP failure must exercise the startRun catch path',
            );
          assert.equal(goal.status, expectedGoal, goal.reason);
           if (hostStop) {
            assert.match(goal.reason!, /宿主退出/u);
            assert(!goal.reason!.includes('用户暂停'));
          } else assert.match(goal.reason!, /用户暂停/u);
          assert.equal(goal.id, before.id);
          assert.equal(goal.objective, before.objective);
          assert.equal(goal.contractHash, before.contractHash);
          assert.equal(goal.contractVersion, before.contractVersion);
          assert.equal(goal.rounds, before.rounds);
          assert.equal(goal.currentRunId, undefined);
          assert.equal(goal.nextRunAt, undefined);
          assert.equal(goal.lastRunId, runId);
          assert.equal(goal.runtime?.sourceVersion, sourceVersion);
          assert.equal(
            JSON.stringify(local.store.list('goal-contract', owner)),
            immutableContracts,
          );
          const storedSession = local.store.get<Session>('session', session.id, owner)!;
          assert.equal(storedSession.status, expectedRun);
          assert(JSON.stringify(storedSession.transcript).includes('persist-source-before-stop'));
          assert.equal(
            local.store
              .list<{ state: string; name: string }>('tool-detail', owner)
              .filter((detail) => detail.name === 'write_file' && detail.state === 'completed')
              .length,
            toolTurns,
          );
          const usage = api.store.list<Usage>('usage');
          assert.equal(
            usage.length,
            toolTurns + 1,
            'both the completed request and interrupted charge/accounting intent remain recorded',
          );
          assert.equal(
            usage.filter((entry) => entry.status === 'completed' && entry.totalTokens === 115)
              .length,
            toolTurns,
          );
          const paidReceiptIds = usage.map((entry) => entry.id).sort();

          await local.app.close();
          local = await createLocalAgent(options);
          await local.tick();
          await local.tick();
          await delay(100);
          const restored = local.workflows.goal(owner, session.id)!;
          assert.equal(restored.id, before.id);
          assert.equal(restored.status, expectedGoal);
          assert.equal(restored.objective, objective);
          assert.equal(restored.contractHash, before.contractHash);
          assert.equal(restored.lastRunId, runId);
          assert.equal(restored.currentRunId, undefined);
          assert.equal(restored.nextRunAt, undefined);
          assert.equal(local.store.get<Run>('run', runId, owner)!.status, expectedRun);
          assert.equal(local.store.list('run', owner).length, initialRunCount);
          const bytes = await readFile(join(project.root, 'progress-note.txt'));
          assert.equal(createHash('sha256').update(bytes).digest('hex'), sourceSha);
          assert.equal(
            JSON.stringify(local.store.list('goal-contract', owner)),
            immutableContracts,
          );
          assert.deepEqual(
            api.store
              .list<Usage>('usage')
              .map((entry) => entry.id)
              .sort(),
            paidReceiptIds,
          );
          assert.equal(
            modelCalls,
            toolTurns + 1,
            'neither user stop nor host interruption automatically resumes on startup/tick',
          );
          assert.deepEqual(errors, []);
        } finally {
          for (const response of held) response.destroy();
          await local.app.close();
          await api.app.close();
          upstream.closeAllConnections();
          await new Promise<void>((done) => upstream.close(() => done()));
          await rm(dir, { recursive: true, force: true });
        }
      },
    );
