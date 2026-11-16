import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
  tool_choice?: { function?: { name?: string } };
};
const objective = '使用独立 Sub-Agent 实现 TypeScript 模块；Main 保留集成和最终核验责任。';
const assignment = 'HEALTHY_ISOLATED_CHILD_SURVIVES_MAIN_LOOP';
const modulePath = 'worker/result.ts';
const delivered = 'export const evidence = "written-after-real-main-loop-stop";\n';
const beforePause = 'export const evidence = "actual-private-work-before-user-pause";\n';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytesHash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const content = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => (part?.type === 'text' ? part.text : '')).join('\n')
      : '';

function reply(response: ServerResponse, delta: Record<string, unknown>) {
  assert(!response.destroyed, 'a healthy held child transport must still be writable');
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [
    [delta, null],
    [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
  ] as const)
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'explicit-unpaid-main-loop-child-fixture',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: part, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 } }
            : {}),
        }) +
        '\n\n',
    );
  response.end('data: [DONE]\n\n');
}
function call(response: ServerResponse, name: string, args: unknown) {
  reply(response, {
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: randomUUID(),
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
}

for (const mode of ['main-loop', 'main-network', 'user-pause'] as const)
  test(
    mode === 'main-loop'
      ? 'actual Pi Main loop cancellation preserves a healthy isolated child through pending review and successful private write/read/report'
      : mode === 'main-network'
        ? 'a real Main native transport reset leaves the healthy child in its original attempt to finish actual private work without resuming or rewriting the failed Main'
        : 'explicit Goal pause cancels the real child, preserves private work and does not authorize any automatic continuation after reopening',
    { skip: process.platform !== 'darwin', timeout: 45000 },
    async () => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-native-goal-loop-child-')));
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      let owner = '',
        project!: Project,
        session!: SessionView,
        mainRequests = 0,
        childRequests = 0,
        reviewRequests = 0,
        recoveredMainRequests = 0,
        recoveryPlans = 0;
      let recoveringMain = false,
        adoptionObserved = false,
        mergeObserved = false;
      let heldMain: ServerResponse | undefined,
        heldChild: ServerResponse | undefined,
        heldReview: ServerResponse | undefined,
        childHeld = false,
        mainHeld = false,
        childClosed = false,
        mainClosed = false;
      const errors: string[] = [],
        gateway: { traceId: string; spanId: string }[] = [];
      const diagnose = () => ({
        mainRequests,
        childRequests,
        reviewRequests,
        recoveredMainRequests,
        recoveryPlans,
        childHeld,
        childClosed,
        mainClosed,
        goal: (() => {
          const goal = local && owner ? local.workflows.goal(owner, session.id) : undefined;
          return goal
            ? {
                id: goal.id,
                status: goal.status,
                revision: goal.revision,
                rounds: goal.rounds,
                review: goal.supervision?.status,
                action: goal.runtime?.action,
                repeatedFailure: goal.runtime?.repeatedFailure,
                unresolvedChildren: goal.runtime?.unresolvedChildren,
                conflictedLeases: goal.runtime?.conflictedLeases,
                findings: goal.runtime?.findings.map(({ category, code, severity }) => ({
                  category,
                  code,
                  severity,
                })),
              }
            : undefined;
        })(),
        tasks:
          local && owner
            ? local.collaboration.tasks(owner, session.id).map((task) => ({
                id: task.id,
                status: task.status,
                turns: task.turns,
                summary: task.summary,
              }))
            : [],
      });
      const until = async (predicate: () => boolean, label: string) => {
        const deadline = Date.now() + 16000;
        while (!predicate() && !errors.length && Date.now() < deadline) await delay(15);
        assert.deepEqual(errors, [], label);
        assert(predicate(), label + ': ' + JSON.stringify(diagnose()));
      };
      const failRead = (response: ServerResponse) =>
        call(response, 'read_file', {
          path: 'missing-main-loop-source.ts',
          // Different valid argument offsets still perform the same real failed
          // read. The host, rather than a fabricated counter, recognizes it.
          offset: mainRequests,
          limit: 4000,
        });
      const stopMain = (response: ServerResponse) => {
        if (mode === 'main-network') {
          // Actual isolated upstream transport failure; the production adapter
          // must derive its own original error and recovery classification.
          response.destroy();
        } else failRead(response);
      };
      const upstream = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString()) as Body;
          const system = body.messages
            .filter((message) => ['system', 'developer'].includes(message.role))
            .map((message) => content(message.content))
            .join('\n');
          if (body.stream === false) {
            reviewRequests++;
            heldReview = response;
            return; // Actual review transport remains open until fixture cleanup.
          }
          assert.equal(body.stream, true);
          if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            reply(response, {
              role: 'assistant',
              content: JSON.stringify({ summary: 'Original Goal remains unfinished.' }),
            });
            return;
          }
          if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
            childRequests++;
            assert(JSON.stringify(body.messages).includes(assignment));
            for (const name of ['write_file', 'read_file'])
              assert(body.tools?.some((tool) => tool.function.name === name));
            if ((mode !== 'user-pause' && childRequests === 1) || childRequests === 2) {
              childHeld = true;
              heldChild = response;
              response.once('close', () => {
                childClosed = true;
              });
              if (mode !== 'user-pause' && heldMain) {
                stopMain(heldMain);
                heldMain = undefined;
              }
              return;
            }
            if (mode === 'user-pause' && childRequests === 1)
              call(response, 'write_file', { path: modulePath, content: beforePause });
            else if (mode !== 'user-pause' && childRequests === 3)
              reply(response, {
                role: 'assistant',
                content:
                  'Private module was written and read back; Main integration remains pending.',
              });
            else assert.fail('unexpected real child request');
            return;
          }
          assert(system.includes(objective));
          if (recoveringMain) {
            assert.equal(mode, 'main-network');
            const currentGoal = local!.workflows.goal(owner, session.id)!;
            assert.equal(currentGoal.status, 'active');
            const task = local!.collaboration.tasks(owner, session.id)[0];
            if (body.tool_choice?.function?.name === 'update_plan') {
              assert(++recoveryPlans < 3, 'the real plan bridge must settle');
              call(response, 'update_plan', {
                objective,
                contractHash: currentGoal.contractHash,
                steps: [
                  {
                    id: 'integrate',
                    text: 'Verify the existing private module, integrate and read the actual file.',
                    status: 'in_progress',
                    acceptance: 'Completed scoped tool archives and actual integrated bytes.',
                  },
                ],
              });
              return;
            }
            recoveredMainRequests++;
            const name = ['verify_subagent_result', 'apply_subagent_changes', 'read_file'][
              recoveredMainRequests - 1
            ];
            if (name)
              assert(
                body.tools?.some((tool) => tool.function.name === name),
                'the real recovered SDK wire must advertise ' + name,
              );
            if (recoveredMainRequests === 1)
              call(response, 'verify_subagent_result', { taskId: task.id });
            else if (recoveredMainRequests === 2) {
              assert.equal(task.status, 'verified', 'actual verify must succeed before apply');
              assert.equal(
                task.activeParentRunId,
                currentGoal.currentRunId,
                'verified CAS must adopt only the current Main',
              );
              adoptionObserved = true;
              call(response, 'apply_subagent_changes', { taskId: task.id });
            } else if (recoveredMainRequests === 3) {
              assert.equal(task.status, 'merged');
              assert.equal(await readFile(join(project.root, modulePath), 'utf8'), delivered);
              mergeObserved = true;
              call(response, 'read_file', { path: modulePath, offset: 0, limit: 4000 });
            } else {
              assert.equal(recoveredMainRequests, 4);
              assert(
                body.messages.some(
                  (message) =>
                    message.role === 'tool' && content(message.content).includes(delivered.trim()),
                ),
                'the real Main wire must receive its integrated source readback',
              );
              reply(response, {
                role: 'assistant',
                content:
                  'Existing private module integrated and read back. Overall Goal acceptance remains pending.',
              });
            }
            return;
          }
          mainRequests++;
          if (mainRequests === 1)
            call(response, 'plan_subagents', {
              objective,
              milestones: ['One independently written and verified private module.'],
              roles: [
                {
                  id: 'worker',
                  name: 'Independent module implementer',
                  kind: 'implementer',
                  capabilities: ['project'],
                  writePaths: ['worker/'],
                },
              ],
            });
          else if (mainRequests === 2)
            call(response, 'delegate_subagent', {
              roleId: 'worker',
              objective: assignment,
              acceptance: 'Actual private source bytes and readback; Main still owns acceptance.',
              writePaths: ['worker/'],
              checkpointEveryTurns: 4,
            });
          else if (mode === 'user-pause' || !childHeld) {
            assert.equal(mainRequests, 3);
            mainHeld = true;
            heldMain = response;
            response.once('close', () => {
              mainClosed = true;
            });
          } else if (mode === 'main-network') {
            assert.equal(mainRequests, 3, 'the original failing Main request is never replayed');
            stopMain(response);
          } else {
            assert(mainRequests < 15, 'real repeated failures must trigger the loop guard');
            assert(body.tools?.some((tool) => tool.function.name === 'read_file'));
            failRead(response);
          }
        } catch (error) {
          if (response.destroyed) return;
          errors.push(error instanceof Error ? error.stack || error.message : String(error));
          if (!response.headersSent) response.writeHead(500);
          response.end('Explicit synthetic lifecycle fixture rejected the request');
        }
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const api = await createApi({
        dataDir: dir,
        demo: true,
        arkKey: 'explicit-unpaid-goal-loop-child-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      });
      api.app.addHook('preHandler', async (request) => {
        if (request.url.startsWith('/api/v1/chat/completions'))
          gateway.push({
            traceId: String(request.headers['x-lightmao-trace-id'] || ''),
            spanId: String(request.headers['x-lightmao-span-id'] || ''),
          });
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const apiUrl = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
      try {
        local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 60000 });
        const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json();
        owner = login.user.id;
        const headers = { authorization: 'Bearer ' + login.token };
        for (const id of ['writer', 'collaboration']) {
          const result = await api.app.inject({
            method: 'PATCH',
            url: `/api/plugins/${id}`,
            headers,
            payload: { installed: true, enabled: true },
          });
          assert.equal(result.statusCode, 200, result.body);
        }
        assert.equal(
          (await local.app.inject({ url: '/local/bootstrap', headers })).statusCode,
          200,
        );
        project = (
          await local.app.inject({
            method: 'POST',
            url: '/local/projects',
            headers,
            payload: { name: 'Native Main loop and isolated child', engine: 'Web' },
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
        if (mode !== 'user-pause') {
          // Establish the ordinary immutable monitor contract before any Main
          // starts. Its default four-checkpoint interval would correctly end
          // these experiments before the actual loop or recovered integration.
          local.workflows.create(owner, session.id, project.id, objective, 'ark', {
            evidencePolicy: 'artifact',
          });
          local.workflows.enableSupervision(owner, session.id, {
            intervalRounds: 12,
            maxOutputTokens: 2048,
          });
        }
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            mode: 'ark',
            workMode: 'goal',
            prompt: mode !== 'user-pause' ? '继续' : objective,
            goalOptions: { evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        const main = started.json<Run>();
        await until(
          () => childHeld && (mode !== 'user-pause' || mainHeld),
          'real Main and healthy child reached the chosen lifecycle boundary',
        );
        const tasks = local.collaboration.tasks(owner, session.id);
        assert.equal(tasks.length, 1);
        const child = tasks[0],
          privateRoot = join(dir, 'collaboration', owner, child.id, 'project');
        const goal = local.workflows.goal(owner, session.id)!;
        assert.equal(child.status, 'running');
        assert.equal(child.goalBinding?.goalId, goal.id);
        assert.equal(child.goalBinding?.contractHash, goal.contractHash);
        assert.equal(child.parentRunId, main.id);
        const originalAttempt = child.runtimeAttempt!.id;
        assert(
          local.collaboration.leases
            .list(owner, project.id)
            .some((lease) =>
              child.leases.some((held) => held.id === lease.id && held.token === lease.token),
            ),
        );

        if (mode !== 'user-pause') {
          await until(
            () => local!.store.get<Run>('run', main.id, owner)?.status !== 'running',
            'actual Main loop or native network failure reaches its own terminal state',
          );
          assert.equal(
            local.store.get<Run>('run', main.id, owner)?.status,
            mode === 'main-loop' ? 'cancelled' : 'failed',
            JSON.stringify(diagnose()),
          );
          const stopped = local.workflows.goal(owner, session.id)!;
          if (mode === 'main-loop') {
            assert.equal(stopped.status, 'reviewing', JSON.stringify(diagnose()));
            assert.equal(stopped.supervision?.status, 'pending');
            assert.equal(stopped.runtime?.action, 'blocked');
            assert(
              stopped.runtime.findings.some(
                (finding) => finding.category === 'plan_loop' && finding.severity === 'error',
              ),
            );
            assert(
              stopped.runtime.findings.some(
                (finding) => finding.category === 'collaboration' && finding.severity === 'warning',
              ),
            );
            assert.equal(stopped.runtime.unresolvedChildren, 1);
            assert.equal(stopped.runtime.conflictedLeases, 0);
            assert(stopped.runtime.repeatedFailure >= 5);
            assert.equal(local.collaboration.get(owner, project.id, child.id).status, 'running');
            assert.equal(
              local.collaboration.verifiedCancellation(owner, project.id, child.id),
              undefined,
            );
            assert(!heldChild!.destroyed);
            assert(
              local.collaboration.leases
                .list(owner, project.id)
                .some((lease) =>
                  child.leases.some((held) => held.id === lease.id && held.token === lease.token),
                ),
            );
            const failures = local.store
              .list<ToolDetail>('tool-detail', owner)
              .filter((detail) => detail.runId === main.id && detail.name === 'read_file');
            assert(
              failures.length >= 5 &&
                failures.every((detail) => detail.state === 'failed' && detail.isError),
            );
            await local.tick();
            await until(
              () => reviewRequests === 1,
              'Main-only supervision can inspect a stopped loop while the healthy child is still running',
            );
          } else {
            assert.equal(stopped.status, 'interrupted', JSON.stringify(diagnose()));
            assert.equal(local.workflows.failureRecovery(owner, session.id)?.status, 'waiting');
            assert.equal(
              local.workflows.failureRecovery(owner, session.id)?.failureKind,
              'network',
            );
            assert.equal(mainRequests, 3);
            assert.equal(reviewRequests, 0);
            assert(!heldChild!.destroyed);
            assert.equal(local.collaboration.get(owner, project.id, child.id).status, 'running');
            assert.equal(
              local.collaboration.verifiedCancellation(owner, project.id, child.id),
              undefined,
            );
            assert(
              local.collaboration.leases
                .list(owner, project.id)
                .some((lease) =>
                  child.leases.some((held) => held.id === lease.id && held.token === lease.token),
                ),
            );
          }
          const parentRecord = local.store.db
            .prepare("SELECT data FROM records WHERE kind='run' AND id=? AND owner=?")
            .get(main.id, owner)!.data;
          const parentTools = local.store
            .list<ToolDetail>('tool-detail', owner)
            .filter((detail) => detail.runId === main.id)
            .map((detail) => ({
              detail,
              payload: local!.store.get('tool-payload', detail.id, owner),
            }));
          const parentToolsSha = hash(parentTools),
            stoppedRequests = mainRequests;
          const nativeRows = () =>
            api.store.db
              .prepare(
                "SELECT id,data FROM records WHERE kind='usage' AND owner='system' AND json_extract(data,'$.userId')=? AND json_extract(data,'$.traceId')=? ORDER BY id",
              )
              .all(owner, main.id);
          await until(
            () =>
              nativeRows().length >= 3 &&
              nativeRows().every((row) => JSON.parse(row.data as string).status !== 'pending'),
            'all original Main usage records settle before child continuation',
          );
          const nativeSha = hash(nativeRows());
          const binding = {
            projectId: project.id,
            sessionId: session.id,
            goalId: stopped.id,
            contractHash: stopped.contractHash!,
            parentRunId: main.id,
          };
          assert(
            local.workflows.parentContinuation(owner, binding),
            JSON.stringify({
              ...diagnose(),
              recovery: local.workflows.failureRecovery(owner, session.id),
              parentSha256: hash(local.store.get<Run>('run', main.id, owner)),
              boundary: local.store
                .list<{ id: string; parentRunId: string; parentRunSha256: string }>(
                  'goal-recovery-parent-boundary',
                  owner,
                )
                .filter((row) => row.parentRunId === main.id),
            }),
          );
          assert.equal(local.collaboration.get(owner, project.id, child.id).status, 'running');
          call(heldChild!, 'write_file', { path: modulePath, content: delivered });
          await until(
            () =>
              childRequests === 2 ||
              local!.collaboration.get(owner, project.id, child.id).status !== 'running',
            'child actually executes its post-Main-stop write',
          );
          assert.equal(childRequests, 2, JSON.stringify(diagnose()));
          call(heldChild!, 'read_file', { path: modulePath, offset: 0, limit: 4000 });
          await until(
            () => local!.collaboration.get(owner, project.id, child.id).status !== 'running',
            'healthy child completes its actual readback and ordinary report',
          );
          const reported = local.collaboration.get(owner, project.id, child.id);
          assert.equal(reported.status, 'reported', JSON.stringify(diagnose()));
          assert.equal(reported.runtimeAttempt?.id, originalAttempt);
          assert.equal(reported.parentRunId, main.id);
          assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), delivered);
          assert(
            reported.changes.some(
              (change) => change.path === modulePath && change.after === bytesHash(delivered),
            ),
          );
          assert.equal(
            local.collaboration.verifiedCancellation(owner, project.id, child.id),
            undefined,
          );
          assert.equal(local.collaboration.leases.list(owner, project.id).length, 0);
          const details = local.store
            .list<ToolDetail>('tool-detail', owner)
            .filter((detail) => detail.projectId === child.id && detail.runId === originalAttempt);
          assert.equal(details.length, 2);
          for (const detail of details) {
            assert.equal(detail.state, 'completed');
            assert.equal(detail.isError, false);
            assert.equal(detail.ownerId, owner);
            assert.equal(detail.sessionId, child.id);
            const payload: { id: string; text: string } = local.store.get<{
              id: string;
              text: string;
            }>('tool-payload', detail.id, owner)!;
            assert.equal(bytesHash(payload.text), detail.sha256);
            const archived = JSON.parse(payload.text);
            assert.equal(archived.arguments.path, modulePath);
            if (detail.name === 'read_file')
              assert(content(archived.result.content).includes(delivered.trim()));
          }
          assert.equal(
            mainRequests,
            stoppedRequests,
            'child continuation cannot resume or replay Main',
          );
          assert.equal(
            local.collaboration.tasks(owner, session.id).length,
            1,
            'the original child is not redelegated',
          );
          assert.equal(
            local.store.db
              .prepare("SELECT data FROM records WHERE kind='run' AND id=? AND owner=?")
              .get(main.id, owner)!.data,
            parentRecord,
          );
          assert.equal(
            hash(
              parentTools.map(({ detail }) => ({
                detail: local!.store.get('tool-detail', detail.id, owner),
                payload: local!.store.get('tool-payload', detail.id, owner),
              })),
            ),
            parentToolsSha,
          );
          assert.equal(
            hash(nativeRows()),
            nativeSha,
            'original Main native fees and status are retained byte-for-byte',
          );
          assert(gateway.some((row) => row.traceId === child.id && row.spanId));
          await assert.rejects(
            readFile(join(project.root, modulePath)),
            'a reported private module is not automatically merged',
          );
          assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
          if (mode === 'main-network') {
            const waiting = local.workflows.failureRecovery(owner, session.id)!;
            assert.equal(waiting.status, 'waiting');
            assert(waiting.nextCheckAt);
            recoveringMain = true;
            // Real time and the native scheduler perform recovery. No resume,
            // synthetic context, Goal edit or new child delegation is supplied.
            await delay(Math.max(0, Date.parse(waiting.nextCheckAt) - Date.now()) + 20);
            await local.tick();
            const recovered = () =>
              local!.store
                .list<Run>('run', owner)
                .find(
                  (run) =>
                    run.goalId === stopped.id && run.workMode === 'goal' && run.id !== main.id,
                );
            await until(
              () => !!recovered() && recovered()!.status !== 'running',
              'native backoff schedules a new Main to verify, apply and read the existing child',
            );
            const newMain = recovered()!;
            assert.equal(newMain.status, 'completed', JSON.stringify(diagnose()));
            assert.notEqual(newMain.id, main.id);
            assert(adoptionObserved && mergeObserved);
            assert.equal(recoveredMainRequests, 4);
            assert.equal(childRequests, 3, 'the completed child is never replayed or redelegated');
            const merged = local.collaboration.get(owner, project.id, child.id);
            assert.equal(merged.status, 'merged');
            assert.equal(merged.activeParentRunId, newMain.id);
            assert.equal(merged.parentRunId, main.id);
            assert.equal(merged.runtimeAttempt?.id, originalAttempt);
            assert.equal(await readFile(join(project.root, modulePath), 'utf8'), delivered);
            assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), delivered);
            const integration = local.store
              .list<ToolDetail>('tool-detail', owner)
              .filter(
                (detail) =>
                  detail.runId === newMain.id &&
                  ['verify_subagent_result', 'apply_subagent_changes', 'read_file'].includes(
                    detail.name,
                  ),
              );
            assert.deepEqual(integration.map((detail) => detail.name).sort(), [
              'apply_subagent_changes',
              'read_file',
              'verify_subagent_result',
            ]);
            for (const detail of integration) {
              assert.equal(detail.projectId, project.id);
              assert.equal(detail.sessionId, session.id);
              assert.equal(detail.state, 'completed');
              assert.equal(detail.isError, false);
              const archive: { id: string; text: string } = local.store.get<{
                id: string;
                text: string;
              }>('tool-payload', detail.id, owner)!;
              assert.equal(bytesHash(archive.text), detail.sha256);
              if (detail.name === 'read_file')
                assert(content(JSON.parse(archive.text).result.content).includes(delivered.trim()));
            }
            assert.equal(
              local.store.db
                .prepare("SELECT data FROM records WHERE kind='run' AND id=? AND owner=?")
                .get(main.id, owner)!.data,
              parentRecord,
            );
            assert.equal(
              hash(
                parentTools.map(({ detail }) => ({
                  detail: local!.store.get('tool-detail', detail.id, owner),
                  payload: local!.store.get('tool-payload', detail.id, owner),
                })),
              ),
              parentToolsSha,
            );
            assert.equal(hash(nativeRows()), nativeSha);
            assert.equal(local.collaboration.tasks(owner, session.id).length, 1);
            assert.notEqual(local.workflows.goal(owner, session.id)?.status, 'completed');
          }
        } else {
          assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), beforePause);
          const paused = await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/goal/control`,
            headers,
            payload: { action: 'pause', revision: goal.revision },
          });
          assert.equal(paused.statusCode, 200, paused.body);
          await until(
            () =>
              childClosed &&
              mainClosed &&
              local!.store.get<Run>('run', main.id, owner)?.status === 'cancelled',
            'explicit user pause aborts both real transports',
          );
          const stopped = local.collaboration.get(owner, project.id, child.id),
            stoppedGoal = local.workflows.goal(owner, session.id)!;
          assert.equal(stopped.status, 'cancelled');
          assert.equal(
            local.collaboration.verifiedCancellation(owner, project.id, child.id)?.code,
            'USER_PAUSED_GOAL',
          );
          assert.equal(local.collaboration.leases.list(owner, project.id).length, 0);
          assert.equal(stoppedGoal.status, 'paused');
          const original = local.store
            .list<ToolDetail>('tool-detail', owner)
            .filter((detail) => detail.runId === originalAttempt)
            .map((detail) => ({
              detail,
              payload: local!.store.get('tool-payload', detail.id, owner),
            }));
          const originalSha = hash(original),
            counts = { mainRequests, childRequests, reviewRequests };
          await local.app.close();
          local = undefined;
          local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 60000 });
          assert.equal(
            (await local.app.inject({ url: '/local/bootstrap', headers })).statusCode,
            200,
          );
          await local.tick();
          await local.tick();
          await delay(150);
          assert.deepEqual({ mainRequests, childRequests, reviewRequests }, counts);
          const reopened = local.collaboration.get(owner, project.id, child.id),
            reopenedGoal = local.workflows.goal(owner, session.id)!;
          assert.equal(reopened.status, 'cancelled');
          assert.equal(reopened.runtimeAttempt?.id, originalAttempt);
          assert.equal(reopened.turns, stopped.turns);
          assert.equal(reopenedGoal.status, 'paused');
          assert.equal(reopenedGoal.rounds, stoppedGoal.rounds);
          assert.equal(reopenedGoal.activeElapsedMs, stoppedGoal.activeElapsedMs);
          assert.equal(
            local.collaboration.verifiedCancellation(owner, project.id, child.id)?.code,
            'USER_PAUSED_GOAL',
          );
          assert.equal(await readFile(join(privateRoot, modulePath), 'utf8'), beforePause);
          assert.equal(
            hash(
              original.map(({ detail }) => ({
                detail: local!.store.get('tool-detail', detail.id, owner),
                payload: local!.store.get('tool-payload', detail.id, owner),
              })),
            ),
            originalSha,
          );
          await assert.rejects(readFile(join(project.root, modulePath)));
        }
        assert.deepEqual(errors, []);
      } finally {
        await local?.app.close();
        heldMain?.destroy();
        heldChild?.destroy();
        heldReview?.destroy();
        upstream.closeAllConnections();
        await api.app.close();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
