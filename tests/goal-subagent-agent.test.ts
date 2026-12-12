import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { defaultGameCollaborationPlan } from '../apps/agent/collaboration-policy.ts';
import type { LocalBootstrap, Project, Run, SessionView } from '../packages/shared/types.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
  [key: string]: unknown;
};
const content = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : JSON.stringify(value);
function gate() {
  let release!: () => void;
  return {
    promise: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}

test(
  'a simple game Goal loads safe role delegation; real Pi children progress beyond four turns, survive main handoff, and session pause fences running and queued historical parents',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    // The upstream is an explicit, unbilled protocol fixture. It proves actual
    // Pi/tool/lifecycle behavior, not Ark output quality or a playable remake.
    const dir = await mkdtemp(join(tmpdir(), 'lm-goal-subagent-pi-'));
    const report = gate(),
      afterHandoff = gate(),
      held = gate();
    const errors: string[] = [];
    const childRequests = new Map<string, Body[]>();
    const closedChildren = new Set<string>();
    const objective = '按参考复刻一个可玩游戏';
    const plan = defaultGameCollaborationPlan({ objective });
    const paths: Record<string, string> = {
      assets: 'handoffs/assets/step-5.json',
      gameplay: 'gameplay/step-5.js',
      framework: 'runtime/renderer.js',
    };
    const modulePath = (role: string, turn: number) =>
      role === 'assets'
        ? `handoffs/assets/step-${Math.ceil(turn / 2)}.json`
        : `gameplay/step-${Math.ceil(turn / 2)}.js`;
    let mainCalls = 0,
      reports = 0,
      previousCalls = 0;
    let project: Project;
    let firstMainTools: string[] = [];
    const sse = (response: ServerResponse, delta: Record<string, unknown>) => {
      if (response.destroyed) return;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish] of [
        [delta, null],
        [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
      ])
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'unbilled-goal-child-fixture',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: part, finish_reason: finish }],
              ...(finish
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            }) +
            '\n\n',
        );
      response.end('data: [DONE]\n\n');
    };
    const calls = (key: string, entries: [string, unknown][]) => ({
      role: 'assistant',
      tool_calls: entries.map(([name, args], index) => ({
        index,
        id: `${key}-${index}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })),
    });
    const delegate = (roleId: string): [string, unknown] => [
      'delegate_subagent',
      {
        roleId,
        objective: `根据已冻结契约实现 ${roleId} 私有模块`,
        acceptance: '真实私有变更与主工程核验分开，未集成不声称完成',
        writePaths:
          roleId === 'framework'
            ? [paths[roleId]]
            : [1, 3, 5, 7, 9].map((turn) => modulePath(roleId, turn)),
        maxTurns: 4,
      },
    ];
    const upstream = createServer(async (request, response) => {
      try {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw) as Body;
        if (body.stream === false) {
          // The scheduler may review the main handoff while children continue.
          // Hold that real request so this fixture can exercise session pause
          // without supplying a competing integration strategy.
          assert(JSON.stringify(body.messages).includes('LIGHTMAO_GOAL_SUPERVISOR_V1'));
          await held.promise;
          if (!response.destroyed) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
          }
          return;
        }
        assert.equal(body.stream, true);
        const system = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => content(m.content))
          .join('\n');
        const user = content(body.messages.findLast((m) => m.role === 'user')?.content);
        if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
          const encoded = user.match(/全局任务中的角色：(\{[^\n]*\})\n当前任务：/)?.[1];
          assert(encoded, 'the host gives each child its actual role and isolated assignment');
          const role = JSON.parse(encoded).id as string;
          const requests = childRequests.get(role) || [];
          requests.push(body);
          childRequests.set(role, requests);
          const turn = requests.length;
          const names = body.tools!.map((tool) => tool.function.name);
          for (const forbidden of [
            'delegate_subagent',
            'plan_subagents',
            'complete_goal',
            'request_capability',
          ])
            assert(!names.includes(forbidden), `a child must not gain ${forbidden}`);
          if (role === 'assets')
            for (const required of [
              'generate_image',
              'generate_video',
              'analyze_reference',
              'analyze_attachment',
              'get_perception_result',
            ])
              assert(names.includes(required), `the enabled asset role must receive ${required}`);
          else
            assert(
              !names.includes('generate_image') && !names.includes('generate_video'),
              'project-only gameplay cannot buy media',
            );
          assert(
            ['assets', 'gameplay'].includes(role),
            'a queued framework task must never begin during cancellation',
          );
          if (turn === 10) await afterHandoff.promise;
          if (turn >= 11) {
            response.once('close', () => {
              if (!response.writableEnded) closedChildren.add(role);
            });
            await held.promise;
          }
          sse(
            response,
            calls(
              `${role}-${turn}`,
              turn % 2
                ? [
                    [
                      'write_file',
                      {
                        path: modulePath(role, turn),
                        content:
                          role === 'assets'
                            ? JSON.stringify({ role, actualPrivateTurn: turn })
                            : `export const actualPrivateTurn = ${turn};\n`,
                      },
                    ],
                  ]
                : [['read_file', { path: modulePath(role, turn) }]],
            ),
          );
          return;
        }
        if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
          reports++;
          assert(!body.tools?.length);
          assert.equal(body.max_tokens, 2048);
          assert.deepEqual(body.response_format, { type: 'json_object' });
          await report.promise;
          sse(response, {
            role: 'assistant',
            content: JSON.stringify({
              summary:
                '主工程已保存接口契约并分派三个独立角色。两个私有任务仍执行中，框架排队；未合并、未试玩、未完成。',
            }),
          });
          return;
        }
        if (user.includes('PREVIOUS_PARENT_FIXTURE')) {
          previousCalls++;
          sse(response, {
            role: 'assistant',
            content: '只读会话初始化已结束；此fixture没有游戏完成声明。',
          });
          return;
        }
        const turn = ++mainCalls;
        if (turn === 1) {
          firstMainTools = body.tools!.map((tool) => tool.function.name);
          assert(firstMainTools.length <= 64, 'the initial expert Goal must fit the gateway tool limit');
          assert(!firstMainTools.includes('manage_memory_trial'));
          assert(firstMainTools.includes('plan_subagents'));
          assert(firstMainTools.includes('delegate_subagent'));
          assert.match(system, /素材.*玩法.*框架/s);
          assert(system.includes('docs/game-contract.json'));
          for (const role of ['assets', 'gameplay', 'framework'])
            assert(
              system.includes(`"id":"${role}"`),
              'natural input must inject the default role contracts',
            );
          sse(
            response,
            calls('main-contract', [
              [
                'write_file',
                {
                  path: 'docs/game-contract.json',
                  content: JSON.stringify({
                    objective,
                    entryOwner: 'main',
                    modules: ['handoffs/assets/', 'gameplay/', 'runtime/'],
                    exports: [
                      'createGameState',
                      'updateGame',
                      'applySkill',
                      'createRenderer',
                      'render',
                      'bindInput',
                    ],
                    events: ['skill_choice', 'wave_finished'],
                    pivot: [0.5, 0.8],
                    evidence: 'Protocol fixture has no real reference analysis or playtest.',
                  }),
                },
              ],
            ]),
          );
        } else if (turn === 2) {
          assert.equal(
            JSON.parse(await readFile(join(project.root, 'docs/game-contract.json'), 'utf8'))
              .entryOwner,
            'main',
          );
          sse(response, calls('main-plan', [['plan_subagents', plan]]));
        } else if (turn === 3)
          sse(response, calls('main-two-seats', [delegate('assets'), delegate('gameplay')]));
        else if (turn === 4) sse(response, calls('main-queue', [delegate('framework')]));
        else
          assert.fail(
            'the main loop must hand off after four turns without cancelling its progressing children',
          );
      } catch (error) {
        if (response.destroyed) return;
        errors.push(error instanceof Error ? error.message : String(error));
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'the local protocol fixture rejected a request' }));
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'unbilled-protocol-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 25,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id,
        headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['writer', 'image-generation', 'video-generation', 'perception']) {
        const configured = await api.app.inject({
          method: 'PATCH',
          url: `/api/plugins/${id}`,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(configured.statusCode, 200, configured.body);
      }
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: {
            name: 'Private progressing role protocol fixture',
            engine: 'Web',
            description: '',
            expertTeamId: 'game-development',
          },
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
        const end = Date.now() + 20000;
        while (!predicate() && Date.now() < end && !errors.length) await delay(20);
        assert.deepEqual(errors, []);
        assert(
          predicate(),
          label +
            ': ' +
            JSON.stringify({
              mainCalls,
              reports,
              children: [...childRequests].map(([role, requests]) => [role, requests.length]),
              goal: local.workflows.goal(owner, session.id),
              tasks: local.collaboration.tasks(owner, session.id).map((task) => ({
                id: task.id,
                status: task.status,
                role: task.role.id,
                turns: task.turns,
                summary: task.summary,
              })),
            }),
        );
      };
      const previous = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: { mode: 'ark', prompt: 'PREVIOUS_PARENT_FIXTURE 初始化只读会话' },
      });
      assert.equal(previous.statusCode, 200, previous.body);
      const previousId = previous.json<Run>().id;
      await until(
        () => local.store.get<Run>('run', previousId, owner)?.status === 'completed',
        'previous actual Pi run did not finish',
      );
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: {
          mode: 'ark',
          workMode: 'goal',
          prompt: objective,
          goalOptions: { evidencePolicy: 'artifact', mediaBudget: { image: 0, video: 0 } },
        },
      });
      assert.equal(started.statusCode, 200, started.body);
      const mainId = started.json<Run>().id;
      await until(
        () =>
          reports === 1 &&
          ['assets', 'gameplay'].every((role) => childRequests.get(role)?.length === 10),
        'children did not reach nine actual tool turns',
      );
      assert.equal(mainCalls, 4);
      assert.equal(previousCalls, 1);
      let tasks = local.collaboration.tasks(owner, session.id);
      assert.equal(tasks.length, 3);
      for (const role of ['assets', 'gameplay']) {
        const task = tasks.find((t) => t.role.id === role)!;
        assert.equal(task.status, 'running', task.summary);
        assert.equal(task.turns, 9);
        assert.equal(task.progressCheckpoint?.turns, 8);
        assert.equal(task.progressCheckpoint?.unchangedCheckpoints, 0);
        assert.equal(task.parentRunId, mainId);
        assert.equal(
          local.traces.head(owner, task.id).goalId,
          local.workflows.goal(owner, session.id)?.id,
          'the real child Trace belongs to the same canonical Goal, not only a parent span',
        );
        assert.equal(task.maxTurns, 4, 'the old field is retained as the checkpoint interval');
        const privateRoot = join(dir, 'collaboration', owner, task.id, 'project');
        assert((await readFile(join(privateRoot, paths[role]), 'utf8')).includes('9'));
        await assert.rejects(
          access(join(project.root, paths[role])),
          'private output must not silently merge',
        );
        const toolFacts = local.store
          .list<{ projectId: string; sessionId: string; runId: string; isError: boolean }>(
            'tool-detail',
            owner,
          )
          .filter(
            (detail) =>
              detail.projectId === task.id &&
              detail.sessionId === task.id &&
              detail.runId === task.runtimeAttempt?.id,
          );
        assert(
          task.runtimeAttempt && task.runtimeAttempt.id !== task.id,
          'each real execution has its own request namespace',
        );
        assert(
          task.memory && task.memory.revision > 0,
          'the progressing child saves its own durable context',
        );
        assert.equal(toolFacts.length, 9);
        assert(toolFacts.every((detail) => !detail.isError));
      }
      assert.equal(tasks.find((t) => t.role.id === 'framework')!.status, 'queued');
      report.release();
      await until(() => {
        const goal = local.workflows.goal(owner, session.id);
        return goal?.status === 'reviewing' && !goal.currentRunId;
      }, 'main handoff did not retain the pending Goal review');
      assert.equal(local.store.get<Run>('run', mainId, owner)?.status, 'completed');
      assert(
        local.collaboration.tasks(owner, session.id).filter((t) => t.status === 'running')
          .length === 2,
      );
      afterHandoff.release();
      await until(
        () => ['assets', 'gameplay'].every((role) => childRequests.get(role)?.length === 11),
        'progressing children were cancelled at the main handoff',
      );
      assert(
        local.collaboration.tasks(owner, session.id).filter((t) => t.turns === 10).length === 2,
      );
      // Recover an additional queued task under a genuine prior run identity.
      // The actual progressing children and the third role above were delegated
      // through the current main Pi loop, with real tools and private copies.
      const previousParentTask = await local.collaboration.delegate(
        owner,
        login.token,
        session.id,
        project.id,
        previousId,
        'ark',
        {
          roleId: 'assets',
          objective: '历史主运行的排队素材任务，暂停后不可启动',
          acceptance: '会话暂停需跨 parent 统一撤销',
          writePaths: ['handoffs/assets/alternate.json'],
          maxTurns: 4,
        },
      );
      assert.equal(previousParentTask.status, 'queued');
      const goal = local.workflows.goal(owner, session.id)!;
      const paused = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/goal/control`,
        headers,
        payload: { action: 'pause', revision: goal.revision },
      });
      assert.equal(paused.statusCode, 200, paused.body);
      await until(
        () => closedChildren.size === 2 && !local.collaboration.hasActive(owner, session.id),
        'session pause did not abort both child transports',
      );
      tasks = local.collaboration.tasks(owner, session.id);
      assert.equal(tasks.length, 4);
      assert(tasks.every((task) => task.status === 'cancelled'));
      assert.equal(
        tasks.find((task) => task.id === previousParentTask.id)!.parentRunId,
        previousId,
      );
      assert.equal(tasks.find((task) => task.role.id === 'framework')!.turns, 0);
      assert.equal(tasks.find((task) => task.id === previousParentTask.id)!.turns, 0);
      assert.deepEqual(local.collaboration.leases.list(owner, project.id), []);
      held.release();
      await local.tick();
      await local.tick();
      await delay(120);
      assert.equal(mainCalls, 4);
      assert.equal(childRequests.size, 2);
      for (const role of ['assets', 'gameplay']) {
        assert.equal(
          childRequests.get(role)!.length,
          11,
          'pause cannot retry the aborted request or drain another child with the same role',
        );
        const task = tasks.find((value) => value.role.id === role && value.parentRunId === mainId)!;
        assert.equal(task.turns, 10);
        const privateOutput = await readFile(
          join(dir, 'collaboration', owner, task.id, 'project', paths[role]),
          'utf8',
        );
        assert(privateOutput.includes('9'));
        assert(
          !privateOutput.includes('11'),
          'the aborted model request must not perform a late private write',
        );
      }
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'paused');
      assert.equal(local.workflows.goal(owner, session.id)?.completion, undefined);
      assert.equal(local.workflows.due().length, 0);
      assert.equal(local.workflows.reviewDue().length, 0);
      assert.deepEqual(errors, []);
    } finally {
      report.release();
      afterHandoff.release();
      held.release();
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
