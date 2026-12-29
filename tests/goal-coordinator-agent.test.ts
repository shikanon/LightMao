import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm, readFile, access, writeFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { GoalCoordinator } from '../apps/agent/goal-coordinator.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import type { AgentGoal, Project, Run, SessionView } from '../packages/shared/types.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};
const content = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : JSON.stringify(value);

test(
  'native Pi consumes a seeded first-execution transition and writes actual source while external work stays pending',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-native-execution-transition-'));
    const errors: string[] = [];
    let mainCalls = 0, reviewCalls = 0, mediaCalls = 0;
    let planRefreshed = false;
    const upstream = createServer(async (request, response) => {
      try {
        if (!request.url?.includes('chat/completions')) {
          mediaCalls++;
          throw Error('This scheduling fixture authorizes no provider media submission');
        }
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw) as Body;
        const system = body.messages.filter((m) => m.role === 'system')
          .map((m) => content(m.content)).join('\n');
        if (body.stream === false) {
          assert(JSON.stringify(body.messages).includes('LIGHTMAO_GOAL_SUPERVISOR_V1'));
          reviewCalls++;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: JSON.stringify({
              action: 'change_strategy', summary: '落实已授权的主干写入并核对真实文件。',
              newAttempts: [{ hypothesis: '一次执行窗口应产生主干文件',
                steps: ['写入 delivered.html'], successSignal: '磁盘包含执行交付' }],
              completionAssessment: { status: 'not_ready',
                explanation: '只验证宿主调度，不包含游戏质量验收', missingEvidence: ['游戏实证'] },
            }) } }],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }));
        } else if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          sse(response, { role: 'assistant', content: JSON.stringify({
            summary: '主干文件已写入，游戏质量和任务完成尚未验证。',
          }) });
        } else {
          if (!planRefreshed && body.tools?.some((tool) => tool.function.name === 'update_plan')) {
            planRefreshed = true;
            sse(response, call('refresh-current-environment-plan', 'update_plan', {
              steps: [{ id: 'delivery', text: '写入主干交付', status: 'in_progress', acceptance: '真实磁盘文件' }],
            }));
            return;
          }
          if (!body.tools?.some((tool) => tool.function.name === 'write_file')) {
            assert(body.tools?.some((tool) => tool.function.name === 'load_capabilities'));
            sse(response, call('load-authorized-project-tools', 'load_capabilities', {
              groups: ['project'],
            }));
            return;
          }
          mainCalls++;
          sse(response, mainCalls === 1
            ? call('actual-transition-delivery', 'write_file', {
                path: 'delivered.html', content: '<!doctype html><p>执行交付</p>',
              })
            : { role: 'assistant', content: '实际文件已交付，尚未完成游戏验收。' });
        }
      } catch (error) {
        errors.push(String(error));
        if (!response.headersSent) response.writeHead(500);
        response.end('{}');
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir, demo: true, arkKey: 'unbilled-execution-transition-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir, apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 3600000,
    });
    const executor = new IsolatedExecutor(dir);
    await executor.ready();
    const projects = new ProjectService(local.store, dir);
    let coordinator: GoalCoordinator | undefined;
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({ method: 'PATCH', url: '/api/plugins/writer', headers,
        payload: { installed: true, enabled: true } });
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      assert.equal((await local.app.inject({
        method: 'POST', url: '/local/authorization', headers,
      })).statusCode, 200);
      const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Native execution transition', engine: 'Web', description: '' } })).json<Project>();
      const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json<SessionView>();
      const workflow = local.workflows;
      const goal = workflow.create(owner, session.id, project.id, '执行调度回归 fixture', 'ark',
        { evidencePolicy: 'artifact' });
      // Seed the audited scheduling history only. This fixture makes no game,
      // media, playtest or fidelity claim; the next Pi file write is real.
      const environment = local.runtimeIdentity.version;
      const seed = '<!doctype html><p>existing source</p>';
      await writeFile(join(project.root, 'index.html'), seed);
      const source = (await executor.file<{ sha256: string }>(
        project.root, false, 'fingerprint_project', {},
      )).sha256;
      const current = () => workflow.goal(owner, session.id)!;
      const begin = (initial = false) => {
        const run: Run = {
          id: randomUUID(), goalId: goal.id, sessionId: session.id, projectId: project.id,
          status: 'completed', mode: 'ark', workMode: 'goal', prompt: goal.objective,
          text: 'host-seeded scheduling history', startedAt: goal.createdAt,
          endedAt: new Date().toISOString(),
        };
        local.store.put('run', owner, run);
        local.traces.start({ owner, project: project.id, session: session.id, run: run.id },
          { goalId: goal.id });
        workflow.begin(owner, goal.id, run.id);
        workflow.checkpoint(owner, goal.id, run.id, {
          phase: 'start', sourceVersion: initial ? '0'.repeat(64) : source,
          environmentVersion: environment,
        });
        return run;
      };
      const finish = (run: Run) => {
        workflow.checkpoint(owner, goal.id, run.id, { phase: 'finish' });
        workflow.finishRun(owner, run);
        local.traces.append(owner, run.id, {
          kind: 'run.completed', name: 'Seeded scheduling boundary', status: 'completed', spanId: run.id,
        });
      };
      const inspect = (phase: 'main' | 'review') =>
        coordinator!.inspect(owner, current(), phase, { pendingExternal: true });
      const initial = begin(true);
      workflow.plan(owner, session.id, project.id, {
        objective: goal.objective,
        steps: [{ id: 'delivery', text: '写入主干交付', status: 'in_progress', acceptance: '真实磁盘文件' }],
      });
      workflow.checkpoint(owner, goal.id, initial.id, {
        phase: 'tool', sourceVersion: source,
        operation: { name: 'write_file',
          argsSha256: createHash('sha256').update(seed).digest('hex'), succeeded: true },
      });
      finish(initial);
      workflow.enableSupervision(owner, session.id, { intervalRounds: 12 });
      // An authenticated existing job keeps the scheduler limited throughout.
      const externalId = randomUUID();
      api.store.put('generation', owner, {
        id: externalId, ownerId: owner, projectId: project.id, sessionId: session.id,
        requestId: initial.id + ':existing-fixture-job', kind: 'image', name: 'Existing job',
        model: 'fixture', status: 'running', pollAfter: new Date(Date.now() + 60000).toISOString(),
        createdAt: goal.createdAt, updatedAt: goal.createdAt,
      });
      coordinator = new GoalCoordinator({
        store: local.store, executor, projects, hostRuntimeVersion: local.runtimeIdentity.version,
        sourceProbeMs: 0,
        executionReviewKey: (account: string, g: AgentGoal, sha: string) =>
          workflow.coordinationExecutionReviewKey(account, g, sha),
        strategyReview: (account: string, g: AgentGoal, sha: string) =>
          workflow.coordinationStrategyReview(account, g, sha),
      });
      assert(coordinator.claim(owner, await inspect('main')));
      const read = (run: Run, index: number) => workflow.checkpoint(owner, goal.id, run.id, {
        phase: 'tool', operation: { name: 'read_file',
          argsSha256: index.toString(16).padStart(64, '0'), succeeded: true },
      });
      const early = begin();
      read(early, 1);
      finish(early);
      assert(coordinator.claim(owner, await inspect('review')));
      const { intent } = workflow.startReview(owner, session.id, current().revision);
      workflow.recordReview(owner, session.id, intent.id, {
        action: 'change_strategy', summary: 'Seeded prior independent strategy',
        alternatives: ['Write the delivery file.'],
      });
      assert(coordinator.claim(owner, await inspect('main')));
      const stalled = begin();
      for (let index = 2; index <= 8; index++) read(stalled, index);
      finish(stalled);
      const transition = await inspect('review');
      assert.equal(transition.reason, 'execution-transition-review');
      assert(transition.canProceed);
      await local.tick();
      const end = Date.now() + 10000;
      while (reviewCalls === 0 && Date.now() < end && !errors.length) await delay(10);
      while (current().status === 'reviewing' && Date.now() < end && !errors.length) await delay(10);
      assert.deepEqual(errors, []);
      assert.equal(reviewCalls, 1, JSON.stringify({
        status: current().status, reason: current().reason,
      }));
      await local.tick();
      while (mainCalls < 2 && Date.now() < end && !errors.length) await delay(10);
      assert.deepEqual(errors, []);
      assert(mainCalls >= 2, 'native Main did not complete a real file tool cycle: ' +
        JSON.stringify({ mainCalls, goal: current(), ticket: await inspect('main') }));
      assert.match(await readFile(join(project.root, 'delivered.html'), 'utf8'), /执行交付/);
      assert.equal(mediaCalls, 0);
      assert.equal(api.store.get<{ status: string }>('generation', externalId, owner)?.status, 'running');
      assert.equal(current().completion, undefined);
      assert(local.store.list<{ type: string; data: { reason: string } }>('event', owner)
        .some((event) => event.type === 'goal.coordination' &&
          event.data.reason === 'execution-transition-main'));
    } finally {
      await coordinator?.close();
      await executor.close();
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
function gate() {
  let release!: () => void;
  return {
    promise: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}
const call = (id: string, name: string, args: unknown) => ({
  role: 'assistant',
  tool_calls: [
    { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
});
function sse(response: ServerResponse, delta: Record<string, unknown>) {
  if (response.destroyed) return;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [
    [delta, null],
    [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
  ])
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'unbilled-parent-child-dependency',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: part, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
            : {}),
        }) +
        '\n\n',
    );
  response.end('data: [DONE]\n\n');
}

test(
  'real Pi main reviews and creates its unique entry/import while auto-delegated children wait on that entry; handoff preserves children and raw child prose never enters review',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-parent-child-coordination-'));
    const allowReview = gate(),
      entryReady = gate(),
      finishMain = gate();
    const errors: string[] = [],
      children = new Map<string, number>(),
      mainRequests = new Map<string, number>();
    let local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '',
      session!: SessionView,
      project!: Project,
      firstRun = '',
      reviews = 0,
      contractReviews = 0;
    let sawEntryWithActiveChildren = false;
    const objective = '自主复刻一个可玩游戏，素材、玩法、框架独立协作并实际验收';
    const childCanary = 'PRIVATE_CHILD_PROCESS_MUST_NOT_ENTER_MAIN_REVIEW';
    const upstream = createServer(async (request, response) => {
      try {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw) as Body;
        const system = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => content(m.content))
          .join('\n');
        if (body.stream === false && system.includes('游戏开发契约领域QA')) {
          contractReviews++;
          const snapshot = JSON.parse(
            content(body.messages.findLast((m) => m.role === 'user')?.content),
          );
          assert.deepEqual(
            snapshot.references,
            [],
            'this scheduler fixture claims no actual game/video understanding',
          );
          assert.equal(snapshot.contract.json.entryOwner, 'main');
          assert(!body.tools?.length);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      decision: 'approve',
                      summary:
                        '本独立调度fixture只检验主入口与模块归属，没有游戏视觉或玩法验收结论。',
                      contradictions: [],
                      unknowns: [],
                      understanding: snapshot.availableSources
                        .filter((r: { kind: string }) => ['goal', 'constraint'].includes(r.kind))
                        .map((r: object) => ({
                          fact: '本fixture目标与主入口/私有模块职责依当前契约执行，完成必须另验。',
                          classification: 'constraint',
                          critical: true,
                          sourceRefs: [r],
                        })),
                      sourceRefs: snapshot.availableSources,
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
            }),
          );
          return;
        }
        if (body.stream === false) {
          const prompt = JSON.stringify(body.messages);
          assert(prompt.includes('LIGHTMAO_GOAL_SUPERVISOR_V1'));
          assert(
            !prompt.includes(childCanary),
            'the reviewer gets main trunk, never raw child details',
          );
          assert(!body.tools?.length);
          const count = ++reviews;
          if (count === 1) await allowReview.promise;
          if (response.destroyed) return;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      action: count === 1 ? 'continue' : 'needs_user',
                      summary:
                        count === 1
                          ? '主入口与资源导入仍由主 Agent 独立完成，不必等待私有模块收尾。'
                          : '本 fixture 已验证调度，游戏没有通过试玩或完成验收。',
                      newAttempts:
                        count === 1
                          ? [
                              {
                                hypothesis: '先补主入口解除实际父子依赖',
                                steps: ['写入唯一入口并导入主工程资源'],
                                successSignal: '孩子真实观察到入口后继续交付',
                              },
                            ]
                          : [],
                      completionAssessment: {
                        status: 'not_ready',
                        explanation: '只有调度行为证据，游戏验收尚未执行',
                        missingEvidence: ['实际游戏试玩与视觉验收'],
                      },
                      ...(count === 1
                        ? {}
                        : { question: '继续前请确认本独立验收 fixture 已结束。' }),
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
            }),
          );
          return;
        }
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          assert.equal(body.messages.length, 2, 'the handoff uses an ephemeral receipt context');
          const receipt = JSON.parse(content(body.messages[1].content));
          assert.equal(receipt.protocol, 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
          assert.equal(receipt.canonicalGoal.objective, objective);
          assert(receipt.receipt.operations.length > 0);
          assert(!JSON.stringify(body.messages).includes(childCanary));
          assert(
            receipt.receipt.operations.every(
              (operation: any) =>
                operation.archiveRef &&
                operation.recordedState &&
                !('summary' in operation) &&
                !('arguments' in operation),
            ),
          );
          sse(response, {
            role: 'assistant',
            content: JSON.stringify({
              summary: '冻结契约与模块仍有效，子任务独立执行；主入口待整合，未试玩、未完成。',
            }),
          });
          return;
        }
        if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
          const user = content(body.messages.findLast((m) => m.role === 'user')?.content);
          const encoded = user.match(/全局任务中的角色：(\{[^\n]*\})\n当前任务：/)?.[1];
          assert(encoded);
          const role = JSON.parse(encoded).id as string;
          const turn = (children.get(role) || 0) + 1;
          children.set(role, turn);
          if (role !== 'gameplay' && turn === 1) {
            // This is a real dependency: the upstream will not produce a child
            // deliverable until the main-owned file actually exists on disk.
            await entryReady.promise;
            if (response.destroyed) return;
            assert.match(await readFile(join(project.root, 'index.html'), 'utf8'), /main-entry/);
          }
          if (turn === 1) {
            const paths: Record<string, string> = {
              assets: 'handoffs/assets/manifest.json',
              gameplay: 'gameplay/state.js',
              framework: 'runtime/render.js',
            };
            const text =
              role === 'assets'
                ? JSON.stringify({ source: 'fixture', jobIds: [], qa: 'not_accepted' })
                : `export const privateRole = '${role}';\n`;
            sse(
              response,
              call(`${role}-write`, 'write_file', { path: paths[role], content: text }),
            );
          } else
            sse(response, {
              role: 'assistant',
              content: childCanary + ': private module only; integration and playtest pending.',
            });
          return;
        }
        const toolManifest = system.match(
          /<lightmao-host-tools>\s*(\{[\s\S]*?\})\s*<\/lightmao-host-tools>/,
        );
        assert(toolManifest, 'the main model must receive the current host tool inventory');
        const currentTools = JSON.parse(toolManifest[1]);
        assert.equal(currentTools.protocol, 'LIGHTMAO_HOST_TOOLS_V1');
        assert.deepEqual(
          currentTools.tools.slice().sort(),
          (body.tools || []).map((tool) => tool.function.name).sort(),
          'old not-found history cannot replace the actual current request declarations',
        );
        const goal = local.workflows.goal(owner, session.id)!;
        const runId = goal.currentRunId!;
        const turn = (mainRequests.get(runId) || 0) + 1;
        mainRequests.set(runId, turn);
        if (!firstRun) firstRun = runId;
        if (runId === firstRun) {
          if (turn === 1) {
            sse(
              response,
              call('freeze-contract', 'write_file', {
                path: 'docs/game-contract.json',
                content: JSON.stringify({
                  objective,
                  observedFacts: ['本 fixture 仅验证真实本地调度，无真实游戏视频或媒体质量结论'],
                  unknowns: ['游戏视觉、音频和可玩性均未验收'],
                  entry: 'index.html',
                  entryOwner: 'main',
                  modules: {
                    gameplay: {
                      path: 'gameplay/state.js',
                      owner: 'gameplay',
                      exports: ['createState'],
                    },
                    renderer: {
                      path: 'runtime/render.js',
                      owner: 'framework',
                      exports: ['render'],
                    },
                    bootstrap: { path: 'index.html', owner: 'main' },
                  },
                  interfaces: { state: 'createState()', renderer: 'render(state, manifest)' },
                  assets: { dir: 'assets/generated/', manifest: 'handoffs/assets/manifest.json' },
                }),
              }),
            );
          } else {
            assert.equal(
              local.collaboration.tasks(owner, session.id).length,
              3,
              'the host really auto-delegates after observing write_file content, no model delegation call',
            );
            sse(response, {
              role: 'assistant',
              content:
                '实际冻结契约已保存，三个角色已由宿主启动。主入口归主 Agent，需下一轮补齐并整合。',
            });
          }
          return;
        }
        assert.equal(mainRequests.size, 2, 'the fixture must not spin a third main run');
        if (turn === 1) {
          assert(local.collaboration.hasActive(owner, session.id));
          local.collaboration.leases.assertMainWrite(
            owner,
            project.id,
            'assets/generated/import-ready.json',
          );
          sse(
            response,
            call('main-import-metadata', 'write_file', {
              path: 'assets/generated/import-ready.json',
              content: '{"ownedBy":"main"}',
            }),
          );
        } else if (turn === 2) {
          assert(local.collaboration.hasActive(owner, session.id));
          sse(
            response,
            call('unique-main-entry', 'write_file', {
              path: 'index.html',
              content: '<!doctype html><canvas id="main-entry"></canvas>',
            }),
          );
        } else {
          assert.match(await readFile(join(project.root, 'index.html'), 'utf8'), /main-entry/);
          sawEntryWithActiveChildren = local.collaboration.hasActive(owner, session.id);
          entryReady.release();
          await finishMain.promise;
          sse(response, {
            role: 'assistant',
            content: '唯一入口与主资源目录可写，孩子已观察真实文件继续；模块尚未合并，游戏未完成。',
          });
        }
      } catch (error) {
        if (response.destroyed) return;
        errors.push(error instanceof Error ? error.message : String(error));
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'unbilled dependency fixture failed' }));
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'unbilled-parent-child-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 25,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/writer',
        headers,
        payload: { installed: true, enabled: true },
      });
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: { name: 'Parent child dependency', engine: 'Web', description: '' },
        })
      ).json<Project>();
      session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const until = async (predicate: () => boolean, label: string) => {
        const end = Date.now() + 22000;
        while (!predicate() && Date.now() < end && !errors.length) await delay(20);
        assert.deepEqual(errors, []);
        assert(
          predicate(),
          label +
            ': ' +
            JSON.stringify({
              reviews,
              main: [...mainRequests],
              children: [...children],
              goal: local.workflows.goal(owner, session.id),
              tasks: local.collaboration
                .tasks(owner, session.id)
                .map((t) => ({ role: t.role.id, status: t.status, summary: t.summary })),
            }),
        );
      };
      const response = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: {
          mode: 'ark',
          workMode: 'goal',
          // Writable child roles are scoped to the explicitly selected team.
          expertTeamChoice: 'game-development',
          prompt: objective,
          goalOptions: { evidencePolicy: 'artifact', mediaBudget: { image: 0, video: 0 } },
        },
      });
      assert.equal(response.statusCode, 200, response.body);
      const runId = response.json<Run>().id;
      await until(
        () => reviews === 1 && ['assets', 'framework'].every((role) => children.has(role)),
        'main-only review did not begin while two private children wait',
      );
      await assert.rejects(access(join(project.root, 'index.html')));
      assert.equal(local.store.get<Run>('run', runId, owner)?.status, 'completed');
      assert(
        local.collaboration.hasActive(owner, session.id),
        'the previous hasActive -> continue rule would remain stuck here',
      );
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'reviewing');
      allowReview.release();
      await until(
        () => sawEntryWithActiveChildren,
        'main did not perform independent entry/import work while children were waiting on it',
      );
      await until(
        () => local.collaboration.tasks(owner, session.id).every((t) => t.status === 'reported'),
        'actual child dependency did not resolve after main source delivery',
      );
      assert.equal(local.collaboration.hasActive(owner, session.id), false);
      assert.equal(local.workflows.goal(owner, session.id)?.completion, undefined);
      assert.equal(
        local.collaboration.tasks(owner, session.id).filter((t) => t.status === 'cancelled').length,
        0,
      );
      finishMain.release();
      await until(
        () => local.workflows.goal(owner, session.id)?.status === 'blocked',
        'fixture did not reach its explicit noncompletion boundary',
      );
      assert.equal(mainRequests.size, 2);
      assert.equal(reviews, 2);
      assert.equal(contractReviews, 1);
      assert.equal(local.workflows.goal(owner, session.id)?.completion, undefined);
      const coordination = local.store
        .list<{ type: string; data: { phase: string } }>('event', owner)
        .filter((e) => e.type === 'goal.coordination');
      assert(
        coordination.some((e) => e.data.phase === 'review') &&
          coordination.some((e) => e.data.phase === 'main'),
      );
      assert.deepEqual(errors, []);
    } finally {
      allowReview.release();
      entryReady.release();
      finishMain.release();
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

for (const phase of ['main', 'review'] as const)
  test(
    `a no-ticket ${phase} wait discovers ${phase === 'main' ? 'an orphan perception submission' : 'a backend running-to-unknown transition'} and queues fresh recovery while preserving workers and original requests; explicit pause still fences them`,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () => {
      const dir = await mkdtemp(join(tmpdir(), `lm-no-ticket-${phase}-`));
      const mainHandoff = gate(),
        childHold = gate();
      let mainCalls = 0,
        childCalls = 0,
        reviewCalls = 0,
        mediaSubmissions = 0;
      const errors: string[] = [];
      const upstream = createServer(async (request, response) => {
        try {
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const body = JSON.parse(raw) as Body;
          if (!request.url?.includes('chat/completions')) {
            mediaSubmissions++;
            throw Error('fixture never authorizes a paid media submission');
          }
          const system = body.messages
            .filter((m) => m.role === 'system')
            .map((m) => content(m.content))
            .join('\n');
          if (body.stream === false) {
            reviewCalls++;
            throw Error('an already-claimed review must not be submitted');
          }
          if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
            childCalls++;
            await childHold.promise;
            if (!response.destroyed)
              sse(response, {
                role: 'assistant',
                content: 'private fixture held until cancellation',
              });
          } else {
            mainCalls++;
            await mainHandoff.promise;
            sse(response, { role: 'assistant', content: '主干 fixture 已交接，验收尚未完成。' });
          }
        } catch (error) {
          if (response.destroyed) return;
          errors.push(error instanceof Error ? error.message : String(error));
          if (!response.headersSent)
            response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'unbilled idle-dependency fixture failed' }));
        }
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const api = await createApi({
        dataDir: dir,
        demo: true,
        arkKey: 'unbilled-idle-status-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const local = await createLocalAgent({
        dataDir: dir,
        apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
        tickMs: 3600000,
      });
      const executor = new IsolatedExecutor(dir);
      await executor.ready();
      const projects = new ProjectService(local.store, dir);
      const coordinator = new GoalCoordinator({
        store: local.store,
        executor,
        projects,
        hostRuntimeVersion: local.runtimeIdentity.version,
      });
      try {
        const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json();
        const owner = login.user.id,
          headers = { authorization: 'Bearer ' + login.token };
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
        const project = (
          await local.app.inject({
            method: 'POST',
            url: '/local/projects',
            headers,
            payload: { name: 'Unknown task idle scheduler', engine: 'Web', description: '' },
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
        const until = async (predicate: () => boolean, label: string) => {
          const end = Date.now() + 8000;
          while (!predicate() && Date.now() < end && !errors.length) await delay(10);
          assert.deepEqual(errors, []);
          assert(
            predicate(),
            label + ': ' + JSON.stringify(local.workflows.goal(owner, session.id)),
          );
        };
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            mode: 'ark',
            workMode: 'goal',
            expertTeamChoice: 'game-development',
            prompt: '本地独立调度状态验收 fixture',
            goalOptions: { evidencePolicy: 'artifact', mediaBudget: { image: 0, video: 0 } },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        const parentId = started.json<Run>().id;
        await until(() => mainCalls === 1, 'main fixture did not start');
        local.collaboration.setPlan(owner, session.id, project.id, {
          objective: '仅验证私有子任务生命周期',
          milestones: ['保持实际子请求待处理'],
          roles: [{ id: 'observer', name: '独立只读观察', kind: 'reviewer', writePaths: [] }],
        }, parentId);
        const task = await local.collaboration.delegate(
          owner,
          login.token,
          session.id,
          project.id,
          parentId,
          'ark',
          { roleId: 'observer', objective: '保持独立只读请求', acceptance: '真实取消，不生成媒体' },
        );
        await until(() => childCalls === 1, 'child fixture did not start');
        mainHandoff.release();
        await until(
          () =>
            local.workflows.goal(owner, session.id)?.status === 'reviewing' &&
            !local.workflows.goal(owner, session.id)?.currentRunId,
          'main did not hand off',
        );
        let goal = local.workflows.goal(owner, session.id)!;
        if (phase === 'main')
          goal = local.workflows.control(owner, session.id, 'resume', goal.revision);
        const ticket = await coordinator.inspect(owner, goal, phase);
        assert(ticket.limited && ticket.canProceed);
        assert(coordinator.claim(owner, ticket));
        const backendId = randomUUID();
        if (phase === 'review')
          api.store.put('generation', owner, {
            id: backendId,
            ownerId: owner,
            projectId: project.id,
            sessionId: session.id,
            requestId: parentId + ':submitted-fixture',
            kind: 'image',
            name: 'existing job',
            model: 'fixture',
            status: 'running',
            pollAfter: new Date(Date.now() + 60000).toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        await local.tick();
        assert.equal(
          local.workflows.goal(owner, session.id)?.status,
          phase === 'main' ? 'active' : 'reviewing',
        );
        assert.equal(reviewCalls, 0);
        assert.equal(mainCalls, 1);
        if (phase === 'main')
          local.store.put('image-observation-intent', owner, {
            id: randomUUID(),
            projectId: project.id,
            sessionId: session.id,
            runId: parentId,
            state: 'submitting',
            requestId: 'orphan-with-no-backend-receipt',
          });
        else
          api.store.put('generation', owner, {
            ...api.store.get<{ id: string }>('generation', backendId, owner)!,
            status: 'unknown',
          });
        assert.equal(
          local.store
            .list<{ type: string }>('event', owner)
            .filter((event) => event.type === 'generation.progress').length,
          0,
        );
        // A cached idle tick performs no model dispatch or backend resubmission.
        await local.tick();
        assert.equal(
          local.workflows.goal(owner, session.id)?.status,
          phase === 'main' ? 'active' : 'reviewing',
        );
        await delay(5100);
        await local.tick();
        const interrupted = local.workflows.goal(owner, session.id)!;
        assert.equal(interrupted.status, 'interrupted');
        assert(!interrupted.reason?.includes('用户暂停'));
        const recovery = local.workflows.failureRecovery(owner, session.id)!;
        assert.equal(recovery.failureKind, 'unknown_operation');
        assert.equal(
          recovery.status,
          'waiting',
          'fresh host verification precedes any new inference',
        );
        assert.equal(recovery.sourceRunId, parentId);
        assert.equal(recovery.autoReplay, false);
        assert.equal(local.collaboration.get(owner, project.id, task.id).status, 'running');
        assert.equal(local.collaboration.hasActive(owner, session.id), true);
        assert.equal(interrupted.completion, undefined);
        assert.equal(mainCalls, 1);
        assert.equal(childCalls, 1);
        assert.equal(reviewCalls, 0);
        assert.equal(mediaSubmissions, 0);
        const paused = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/goal/control`,
          headers,
          payload: { action: 'pause', revision: interrupted.revision },
        });
        assert.equal(paused.statusCode, 200, paused.body);
        assert.equal(local.workflows.goal(owner, session.id)?.status, 'paused');
        assert.equal(local.collaboration.get(owner, project.id, task.id).status, 'cancelled');
        assert.equal(local.collaboration.hasActive(owner, session.id), false);
        assert.equal(mainCalls, 1);
        assert.equal(childCalls, 1);
        assert.equal(reviewCalls, 0);
        assert.equal(mediaSubmissions, 0);
        assert.deepEqual(errors, []);
      } finally {
        mainHandoff.release();
        childHold.release();
        await coordinator.close();
        await executor.close();
        await local.app.close();
        await api.app.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
