import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import type { Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';
import type { SubagentMemoryData } from '../packages/shared/subagent-memory.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};
const text = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part?.type === 'text' ? part.text : JSON.stringify(part))).join('\n')
      : JSON.stringify(value);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const modulePath = 'worker/state.ts';
const objective =
  '使用 Sub-Agent 协作持续实现独立 TypeScript 模块，维护独立记忆，主 Agent 保留入口和最终核验。';
const assignment = 'SAME_GOAL_CHILD_OBJECTIVE_NO_REDELEGATION';
const fact = 'PERSISTENT_CHILD_FACT_SILVER_PINE';
const state = (): SubagentMemoryData => ({
  facts: [
    {
      id: 'source-fact',
      text: fact,
      refs: [{ kind: 'job', id: 'unbilled-original-job-reference' }],
    },
  ],
  unknowns: [{ id: 'acceptance', text: 'Main integration and final verification remain pending.' }],
  attempts: [
    {
      id: 'first-method',
      hypothesis: 'Keep the original private module and continue its source.',
      outcome: 'in_progress',
    },
  ],
  next: [{ action: 'Continue the saved source and inspect the actual result before reporting.' }],
  externalTasks: [
    {
      kind: 'other',
      requestId: 'unbilled-original-request-reference',
      jobId: 'unbilled-original-job-reference',
      status: 'completed',
    },
  ],
  assetHandoffs: [],
});

for (const collaboration of ['enabled', 'disabled'] as const)
  test(
    `Goal prepareRequest ${collaboration === 'enabled' ? 'automatically resumes the same known host-interrupted child' : 'does not resume a child after collaboration was disabled'} without a model resume tool call`,
    { skip: process.platform !== 'darwin', timeout: 45000 },
    async () => {
      // Real temporary API/Pi/workers with an explicitly synthetic upstream.
      // The two Main requests are held before finalization, so no supervisor
      // request is left unknown and no production supervision setting is changed.
      const dir = await mkdtemp(join(tmpdir(), 'lm-goal-child-recovery-pi-'));
      const errors: string[] = [],
        initialChild: Body[] = [],
        resumedChild: Body[] = [],
        newMain: Body[] = [];
      let phase: 'initial' | 'resumed' = 'initial',
        initialMainRequests = 0;
      let oldMainHeld = false,
        oldChildHeld = false,
        oldMainClosed = false,
        oldChildClosed = false;
      let owner = '',
        taskId = '',
        project!: Project,
        session!: SessionView;
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      const content = (value: string) => `export const value = "${value}";\n`;
      const send = (response: ServerResponse, delta: Record<string, unknown>) => {
        if (response.destroyed) return;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish] of [
          [delta, null],
          [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
        ] as const)
          response.write(
            'data: ' +
              JSON.stringify({
                id: 'unbilled-goal-child-recovery',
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
      const call = (response: ServerResponse, id: string, name: string, args: unknown) =>
        send(response, {
          role: 'assistant',
          tool_calls: [
            { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
          ],
        });
      const hold = async (
        response: ServerResponse,
        kind: 'old-main' | 'old-child' | 'new-main',
      ) => {
        if (kind === 'old-main') oldMainHeld = true;
        if (kind === 'old-child') oldChildHeld = true;
        await new Promise<void>((resolve) => {
          if (response.destroyed) resolve();
          else
            response.once('close', () => {
              if (kind === 'old-main') oldMainClosed = true;
              if (kind === 'old-child') oldChildClosed = true;
              resolve();
            });
        });
      };
      const until = async (predicate: () => boolean, label: string) => {
        const deadline = Date.now() + 16000;
        while (!predicate() && !errors.length && Date.now() < deadline) await delay(15);
        assert.deepEqual(errors, [], label);
        assert(
          predicate(),
          label +
            ': ' +
            JSON.stringify({
              initialMainRequests,
              initialChild: initialChild.length,
              resumedChild: resumedChild.length,
              newMain: newMain.length,
              goal: owner && local ? local.workflows.goal(owner, session.id) : undefined,
              tasks:
                owner && local
                  ? local.collaboration.tasks(owner, session.id).map((task) => ({
                      id: task.id,
                      status: task.status,
                      turns: task.turns,
                      summary: task.summary,
                    }))
                  : [],
            }),
        );
      };
      const upstream = createServer(async (request, response) => {
        try {
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const body = JSON.parse(raw) as Body;
          assert.equal(body.stream, true, 'the held Main never enters supervisor or summary work');
          const system = body.messages
            .filter((message) => message.role === 'system')
            .map((message) => text(message.content))
            .join('\n');
          if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
            const names = body.tools!.map((tool) => tool.function.name);
            for (const denied of [
              'resume_subagent',
              'delegate_subagent',
              'plan_subagents',
              'complete_goal',
            ])
              assert(!names.includes(denied));
            for (const allowed of [
              'write_file',
              'edit_file',
              'read_file',
              'read_subagent_memory',
              'update_subagent_memory',
            ])
              assert(names.includes(allowed));
            const all = JSON.stringify(body.messages);
            assert(all.includes(assignment));
            const revisions = [...system.matchAll(/宿主独立记忆revision：(\d+)/g)];
            assert.equal(revisions.length, 1);
            const revision = Number(revisions[0][1]);
            if (phase === 'initial') {
              initialChild.push(body);
              const turn = initialChild.length;
              if (turn === 1)
                call(response, 'goal-child-original-write', 'write_file', {
                  path: modulePath,
                  content: content('one'),
                });
              else if (turn === 2)
                call(response, 'goal-child-original-read', 'read_file', {
                  path: modulePath,
                  offset: 0,
                  limit: 4000,
                });
              else if (turn === 3)
                call(response, 'goal-child-memory', 'update_subagent_memory', {
                  expectedRevision: revision,
                  state: state(),
                });
              else if (turn === 4)
                call(response, 'goal-child-original-edit', 'edit_file', {
                  path: modulePath,
                  oldText: '"one"',
                  newText: '"two"',
                });
              else if (turn === 5)
                call(response, 'goal-child-current-source', 'read_file', {
                  path: modulePath,
                  offset: 0,
                  limit: 4000,
                });
              else if (turn === 6)
                call(response, 'goal-child-read-memory', 'read_subagent_memory', { offset: 0 });
              else if (turn === 7) await hold(response, 'old-child');
              else assert.fail('unexpected initial child request');
              return;
            }
            assert.equal(
              collaboration,
              'enabled',
              'disabled collaboration must prevent automatic child requests',
            );
            resumedChild.push(body);
            const turn = resumedChild.length;
            if (turn === 1) {
              assert(all.includes(fact));
              assert(all.includes('unbilled-original-job-reference'));
              assert(
                body.messages.some(
                  (message) =>
                    message.role === 'tool' && text(message.content).includes(content('two')),
                ),
                'current-source exact read result is restored into the actual child wire',
              );
              call(response, 'goal-child-resumed-edit', 'edit_file', {
                path: modulePath,
                oldText: '"two"',
                newText: '"three"',
              });
            } else if (turn === 2)
              call(response, 'goal-child-resumed-read', 'read_file', {
                path: modulePath,
                offset: 0,
                limit: 4000,
              });
            else if (turn === 3)
              send(response, {
                role: 'assistant',
                content:
                  'Continued the original private module. Main merge and acceptance remain pending.',
              });
            else assert.fail('unexpected automatically resumed child request');
            return;
          }
          assert(system.includes(objective), 'the canonical original Goal remains in Main context');
          if (phase === 'resumed') {
            newMain.push(body);
            // No reply/tool call: automatic child continuation must already be
            // performed by prepareRequest, independently of a model decision.
            await hold(response, 'new-main');
            return;
          }
          const turn = ++initialMainRequests;
          if (turn === 1)
            call(response, 'goal-main-plan', 'plan_subagents', {
              objective,
              milestones: ['Independent source implementation and durable child memory.'],
              roles: [
                {
                  id: 'worker',
                  name: 'Independent implementer',
                  kind: 'implementer',
                  capabilities: ['project'],
                  writePaths: ['worker/'],
                },
              ],
            });
          else if (turn === 2)
            call(response, 'goal-main-delegate', 'delegate_subagent', {
              roleId: 'worker',
              objective: assignment,
              acceptance: 'Current files must be verified and integrated by Main.',
              writePaths: ['worker/'],
              checkpointEveryTurns: 4,
            });
          else if (turn === 3) await hold(response, 'old-main');
          else assert.fail('unexpected initial Goal Main request');
        } catch (error) {
          if (response.destroyed) return;
          errors.push(error instanceof Error ? error.stack || error.message : String(error));
          if (!response.headersSent)
            response.writeHead(500, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({ error: 'Explicit unpaid Goal child fixture rejected the protocol' }),
          );
        }
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const api = await createApi({
        dataDir: dir,
        demo: true,
        arkKey: 'unpaid-goal-child-recovery-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
      try {
        local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
        const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json();
        owner = login.user.id;
        const headers = { authorization: 'Bearer ' + login.token };
        for (const id of ['writer', 'collaboration']) {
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
              name: 'Goal child automatic recovery fixture',
              engine: 'Web',
              description: '',
            },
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
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            mode: 'ark',
            workMode: 'goal',
            prompt: objective,
            goalOptions: { evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        const firstMain = started.json<Run>();
        await until(
          () => oldMainHeld && oldChildHeld,
          'both real Goal Main and child must reach saved open requests',
        );
        const originalGoal = local.workflows.goal(owner, session.id)!;
        assert.equal(originalGoal.status, 'active');
        assert.equal(originalGoal.currentRunId, firstMain.id);
        const tasks = local.collaboration.tasks(owner, session.id);
        assert.equal(tasks.length, 1);
        const original = tasks[0];
        taskId = original.id;
        assert.equal(original.turns, 6);
        assert.equal(original.goalBinding?.goalId, originalGoal.id);
        assert.equal(original.goalBinding?.contractHash, originalGoal.contractHash);
        const oldAttempt = original.runtimeAttempt!.id;
        const privateRoot = join(dir, 'collaboration', owner, taskId, 'project');
        assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), content('two'));
        const originals = local.store
          .list<ToolDetail>('tool-detail', owner)
          .filter((detail) => detail.projectId === taskId && detail.runId === oldAttempt)
          .map((detail) => ({
            detail,
            payload: local!.store.get('tool-payload', detail.id, owner),
          }));
        assert.equal(originals.length, 6);
        assert(originals.every(({ detail }) => !detail.isError));
        const originalReceiptsHash = hash(originals);
        await local.app.close();
        local = undefined;
        await until(
          () => oldMainClosed && oldChildClosed,
          'known host shutdown must abort both transports',
        );
        if (collaboration === 'disabled') {
          const disabled = await api.app.inject({
            method: 'PATCH',
            url: '/api/plugins/collaboration',
            headers,
            payload: { enabled: false },
          });
          assert.equal(disabled.statusCode, 200, disabled.body);
        }
        phase = 'resumed';
        local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 50 });
        const interruptedGoal = local.workflows.goal(owner, session.id)!;
        const interruptedChild = local.collaboration.get(owner, project.id, taskId);
        assert.equal(interruptedGoal.status, 'interrupted');
        assert.equal(interruptedChild.status, 'interrupted');
        assert.equal(
          local.collaboration.verifiedCancellation(owner, project.id, taskId)?.code,
          'SERVICE_SHUTDOWN',
        );
        assert.equal(interruptedGoal.id, originalGoal.id);
        assert.equal(interruptedGoal.contractHash, originalGoal.contractHash);
        assert.equal(resumedChild.length, 0, 'restart never itself replays a model request');
        const continued = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/goal/control`,
          headers,
          payload: { action: 'resume', revision: interruptedGoal.revision },
        });
        assert.equal(continued.statusCode, 200, continued.body);
        await until(
          () =>
            newMain.length === 1 &&
            (collaboration === 'disabled' ||
              local!.collaboration.get(owner, project.id, taskId).status === 'reported'),
          'Goal resume must create Main and obey the host automatic-child recovery policy',
        );
        const goal = local.workflows.goal(owner, session.id)!,
          current = local.collaboration.get(owner, project.id, taskId);
        assert.equal(goal.id, originalGoal.id);
        assert.equal(goal.contractHash, originalGoal.contractHash);
        assert.equal(goal.objective, objective);
        assert(goal.currentRunId && goal.currentRunId !== firstMain.id);
        assert.equal(
          local.collaboration.tasks(owner, session.id).length,
          1,
          'host reattaches the same task; it never redelegates',
        );
        assert.equal(current.id, original.id);
        assert.equal(current.agentId, original.agentId);
        assert.equal(current.parentRunId, firstMain.id);
        assert.equal(local.store.get<Run>('run', firstMain.id, owner)?.status, 'interrupted');
        const newMainTools = local.store
          .list<ToolDetail>('tool-detail', owner)
          .filter((detail) => detail.runId === goal.currentRunId);
        assert.deepEqual(
          newMainTools,
          [],
          'the new Main model has not issued any tool call, including resume_subagent',
        );
        assert.equal(
          hash(
            originals.map(({ detail }) => ({
              detail: local!.store.get('tool-detail', detail.id, owner),
              payload: local!.store.get('tool-payload', detail.id, owner),
            })),
          ),
          originalReceiptsHash,
        );
        if (collaboration === 'enabled') {
          assert.equal(resumedChild.length, 3);
          assert.equal(current.status, 'reported');
          assert.equal(current.activeParentRunId, goal.currentRunId);
          assert.equal(current.runtimeAttempt!.number, 2);
          assert.notEqual(current.runtimeAttempt!.id, oldAttempt);
          assert.equal(current.runtimeAttempt!.previousAttemptId, oldAttempt);
          assert(current.turns > 6);
          assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), content('three'));
          const restored = local.collaboration.memories.restore(
            bindSubagentMemory(owner, current, { actorId: current.agentId }),
          );
          assert.deepEqual(restored.state.facts, state().facts);
          assert.deepEqual(restored.state.externalTasks, state().externalTasks);
          assert(
            local.traces
              .events(owner, goal.currentRunId!)
              .events.some((event) => event.kind === 'subagent.resume_requested'),
          );
        } else {
          await local.tick();
          await local.tick();
          assert.equal(resumedChild.length, 0);
          assert.equal(current.status, 'interrupted');
          assert.equal(current.runtimeAttempt!.id, oldAttempt);
          assert.equal(current.turns, 6);
          assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), content('two'));
          assert(
            !local.traces
              .events(owner, goal.currentRunId!)
              .events.some((event) => event.kind === 'subagent.resume_requested'),
          );
        }
        await assert.rejects(
          readFile(join(project.root, modulePath)),
          'a recovered report never silently merges the private file',
        );
        assert.deepEqual(errors, []);
      } finally {
        await local?.app.close();
        upstream.closeAllConnections();
        await api.app.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
