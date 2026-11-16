import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { SubagentDispositionReceipt } from '../packages/shared/subagent-disposition.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import type { AgentGoal, Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

type Wire = {
  messages: { role: string; content: unknown; tool_call_id?: string }[];
  tools?: { type: string; function: { name: string } }[];
  tool_choice?: { type: string; function?: { name: string } } | string;
  parallel_tool_calls?: boolean;
  reasoning_effort?: string;
  thinking?: { type: string };
  max_tokens?: number;
  max_completion_tokens?: number;
};
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('\n')
      : JSON.stringify(content);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const decisionTool = 'record_subagent_disposition';
const decisionCall = 'actual-server-source-disposition';
const reportMarker = 'LIGHTMAO_MAIN_PROGRESS_REPORT_V1';

function sse(response: ServerResponse, delta: Record<string, unknown>) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [part, finish] of [
    [delta, null],
    [{}, delta.tool_calls ? 'tool_calls' : 'stop'],
  ] as const)
    response.write(
      'data: ' +
        JSON.stringify({
          id: 'local-unbilled-server-disposition',
          object: 'chat.completion.chunk',
          model: 'local-sse-fixture',
          choices: [{ index: 0, delta: part, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
            : {}),
        }) +
        '\n\n',
    );
  response.end('data: [DONE]\n\n');
}

for (const deliveryKind of ['initial', 'delayed', 'integrate', 'renew'] as const)
for (const unrelatedUnknown of deliveryKind === 'initial' || deliveryKind === 'delayed' ? [false, true] : [false])
  test(
    `actual API/LocalAgent/Pi/SDK ${deliveryKind} source disposition restores ordinary Goal execution${unrelatedUnknown ? ' while retaining an unrelated Main unknown perception' : ''} without game acceptance`,
    { timeout: 45000 },
    async (t) => {
      const delayed = deliveryKind !== 'initial';
      const integrate = deliveryKind === 'integrate' || deliveryKind === 'renew';
      const verificationTwice = deliveryKind === 'renew';
      // Actual local services, filesystem workers, host collector, tool executor
      // and SDK. The only upstream is the loopback SSE fixture below.
      const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-disposition-server-pi-')));
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      let api: Awaited<ReturnType<typeof createApi>> | undefined;
      let owner = '',
        taskId = '',
        sessionId = '';
      let originalGoal: AgentGoal;
      let planInput: {
        objective: string;
        contractHash: string;
        steps: { id: string; text: string; acceptance: string; status: 'in_progress' }[];
      };
      const errors: string[] = [],
        ordinary: Wire[] = [],
        plans: Wire[] = [],
        reports: Wire[] = [];
      let consumedReceipt:
        | {
            taskId: string;
            receiptRef: string;
            closed: boolean;
            decision: string;
            grantsAcceptance: boolean;
            taskStatusChanged: boolean;
          }
        | undefined;
      let deliveredIntake = '';
      let delayedDeliveryObserved = false;
      const tracePayload = (event: TraceEvent) => {
        assert(local && event.payloadRef);
        const stored = local.store.get<{ text: string; sha256: string }>(
          'trace-payload',
          event.payloadRef,
          owner,
        );
        assert(stored);
        assert.equal(sha(stored.text), stored.sha256);
        assert.equal(stored.sha256, event.payloadSha256);
        return JSON.parse(stored.text);
      };
      const upstream = createServer(async (request, response) => {
        try {
          assert.equal(request.method, 'POST');
          assert(
            request.url?.endsWith('/chat/completions'),
            'only local mocked chat may be requested',
          );
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Wire;
          const system = body.messages
            .filter((message) => ['system', 'developer'].includes(message.role))
            .map((message) => textOf(message.content))
            .join('\n');
          const choice =
            typeof body.tool_choice === 'object' ? body.tool_choice.function?.name : undefined;
          if (system.includes(reportMarker)) {
            reports.push(body);
            assert.equal(body.tools?.length ?? 0, 0);
            sse(response, {
              role: 'assistant',
              content: JSON.stringify({
                summary: '已按真实代码交付作出处置并继续原Goal；最终验收仍未完成。',
              }),
            });
            return;
          }
          if (choice === 'update_plan') {
            plans.push(body);
            assert.equal(body.tools?.length, 1, 'keep the real plan refresh gate');
            sse(response, {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'real-plan-refresh-' + plans.length,
                  type: 'function',
                  function: { name: 'update_plan', arguments: JSON.stringify(planInput) },
                },
              ],
            });
            return;
          }
          if (delayed && !delayedDeliveryObserved) {
            assert(local && task && !local.store.get('subagent-task', taskId, owner));
            assert.notEqual(choice, decisionTool, 'a missing delivery has no forced decision');
            local.store.put('subagent-task', owner, task);
            delayedDeliveryObserved = true;
            sse(response, { role: 'assistant', tool_calls: [{
              index: 0, id: 'ordinary-before-late-delivery', type: 'function',
              function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/part.js' }) },
            }] });
            return;
          }
          ordinary.push(body);
          assert(local);
          const current = local.workflows.goal(owner, sessionId);
          assert.equal(current?.id, originalGoal.id);
          assert.equal(current?.contractHash, originalGoal.contractHash);
          assert.equal(current?.objective, originalGoal.objective);
          assert(current?.currentRunId);
          if (ordinary.length === 1) {
            assert(
              body.tools?.some(
                (tool) => tool.type === 'function' && tool.function.name === decisionTool,
              ),
            );
            assert.deepEqual(body.tool_choice, {
              type: 'function',
              function: { name: decisionTool },
            });
            assert.equal(body.parallel_tool_calls, false);
            assert.equal(body.reasoning_effort, 'none');
            assert.deepEqual(body.thinking, { type: 'disabled' });
            assert.equal(body.max_tokens, 8192);
            assert.equal(body.max_completion_tokens, undefined);
            const events = local.traces.events(owner, current.currentRunId).events;
            const observed = events.findLast(
              (event) => event.kind === 'goal.subagent_intake.observed',
            );
            assert(
              observed,
              'server must create actual read-only intake, not a fake eligibility flag',
            );
            const intake = tracePayload(observed) as {
              text: string;
              proof: { runId: string; goalId: string; contractHash: string };
            };
            deliveredIntake = intake.text;
            assert.equal(intake.proof.runId, current.currentRunId);
            assert.equal(intake.proof.goalId, originalGoal.id);
            assert.equal(intake.proof.contractHash, originalGoal.contractHash);
            const page = JSON.parse(intake.text).tasks.find(
              (task: { taskId: string }) => task.taskId === taskId,
            )?.page;
            assert(page?.text.includes('speed = 2'), 'actual private diff must be in the intake');
            assert(
              system.includes(intake.text) || system.includes(JSON.stringify(intake.text)),
              'whole real intake must reach SDK wire',
            );
            sse(response, {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: decisionCall,
                  type: 'function',
                  function: {
                    name: decisionTool,
                    arguments: JSON.stringify({
                      taskId,
                      decision: integrate ? 'integrate_requested' : 'rework',
                      reason: integrate
                        ? 'Request integration of the inspected source through actual verification and CAS apply.'
                        : 'The observed private implementation needs a new design; keep the current Main files and replan this source attempt.',
                    }),
                  },
                },
              ],
            });
          } else if (integrate && ordinary.length >= 2 && ordinary.length <= (verificationTwice ? 4 : 3)) {
            assert.notEqual(choice, decisionTool, 'native verification cannot force a duplicate decision');
            const name = ordinary.length < (verificationTwice ? 4 : 3)
              ? 'verify_subagent_result' : 'apply_subagent_changes';
            if (name === 'apply_subagent_changes') {
              const verified = local.collaboration.get(owner, current.projectId, taskId);
              const prior = local.collaboration.sourceDisposition(owner, current.projectId, taskId)!;
              assert.equal(prior.receipt?.input.decision, 'integrate_requested');
              assert.equal(prior.receipt?.artifact.taskSha256, sha(JSON.stringify(task)));
              const frozenReceipts = JSON.stringify(local.store.list('subagent-disposition-receipt', owner));
              const frozenTransitions = JSON.stringify(local.store.list('subagent-verification-disposition', owner));
              const changes = [
                { branchSha256: sha('changed private bytes') },
                { changes: [{ ...verified.changes[0], after: sha('new source') }] },
                { sourceBinding: { ...verified.sourceBinding, contractSha256: sha('different contract') } },
                { role: { ...verified.role, responsibility: 'Different obligations' } },
                { role: { ...verified.role, capabilities: ['project', 'audio'] } },
                { writePaths: ['other/'] },
                { acceptance: 'Different obligation' },
                { objective: 'Different implementation' },
                { dependsOn: [taskId] },
                { goalBinding: { ...verified.goalBinding, contractHash: sha('changed goal') } },
                { cancellation: { at: new Date().toISOString(), origin: 'user' } },
                { userStop: { at: new Date().toISOString(), origin: 'user' } },
                { verifiedProjectSha256: sha('new main source') },
                { verifiedRunId: 'different verifier' },
              ];
              for (const patch of changes) {
                local.store.put('subagent-task', owner, { ...verified, ...patch });
                const invalid = local.collaboration.sourceDisposition(owner, current.projectId, taskId);
                assert.equal(invalid?.receipt ?? null, null,
                  'changed complete Task cannot inherit integration: ' + JSON.stringify(patch));
              }
              local.store.put('subagent-task', owner, verified);
              assert.equal(local.collaboration.sourceDisposition(owner, current.projectId, taskId)!.receipt!.id,
                prior.receipt!.id);
              assert.equal(JSON.stringify(local.store.list('subagent-disposition-receipt', owner)), frozenReceipts);
              assert.equal(JSON.stringify(local.store.list('subagent-verification-disposition', owner)), frozenTransitions);
              const proof = local.store.list<{ id: string }>('subagent-verification-disposition', owner)[0];
              for (const command of [
                'UPDATE records SET data=data WHERE kind=? AND id=?',
                'DELETE FROM records WHERE kind=? AND id=?',
              ]) assert.throws(() => local!.store.db.prepare(command).run(
                'subagent-verification-disposition', proof.id), /immutable/u);
            }
            assert(body.tools?.some(tool => tool.function.name === name));
            sse(response, { role: 'assistant', tool_calls: [{
              index: 0, id: 'actual-source-' + name + '-' + ordinary.length, type: 'function',
              function: { name, arguments: JSON.stringify({ taskId }) },
            }] });
          } else {
            assert.equal(
              ordinary.length,
              integrate ? verificationTwice ? 5 : 4 : 2,
              'one forced decision, optional native verification/apply, then ordinary execution',
            );
            assert.notEqual(
              choice,
              decisionTool,
              'persisted source decision must restore ordinary execution',
            );
            const receiptMessage = body.messages.find(
              (message) => message.role === 'tool' && message.tool_call_id === decisionCall,
            );
            assert(receiptMessage, 'real tool receipt must be consumed by the next SDK request');
            const resultText = textOf(receiptMessage.content);
            const detail = local.store
              .list<ToolDetail>('tool-detail', owner)
              .find(
                (detail) =>
                  detail.runId === current.currentRunId &&
                  detail.toolCallId === decisionCall &&
                  detail.name === decisionTool,
              );
            assert(detail);
            const prefix = `[工具完成] ${decisionTool}\n`;
            assert(resultText.startsWith(prefix));
            const footer = resultText.indexOf(`\n详情引用 ${detail.id}；`);
            assert(
              footer > prefix.length,
              'actual archived tool wrapper must retain the whole compact receipt',
            );
            const receiptText = resultText.slice(prefix.length, footer);
            assert.equal(receiptText, detail.summary);
            consumedReceipt = JSON.parse(receiptText);
            assert.equal(consumedReceipt?.taskId, taskId);
            assert.equal(consumedReceipt?.decision, integrate ? 'integrate_requested' : 'rework');
            assert.equal(consumedReceipt?.closed, !integrate);
            assert.equal(consumedReceipt?.grantsAcceptance, false);
            assert.equal(consumedReceipt?.taskStatusChanged, false);
            assert(consumedReceipt?.receiptRef);
            assert(
              resultText.length < 1800,
              'compact model receipt must not inline the full host witness',
            );
            assert(!resultText.includes('textPages'));
            sse(response, {
              role: 'assistant',
              content: integrate
                ? '已通过真实核验与CAS合并接入交付；继续原Goal，尚未证明游戏或质量验收通过。'
                : '已记录本次源码交付返工。主工程文件保留，继续原始独立功能目标；没有合并、取消角色或宣布验收通过。',
            });
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.stack || error.message : String(error));
          if (!response.headersSent)
            response.writeHead(500, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({ error: 'Local server disposition fixture rejected the protocol' }),
          );
        }
      });
      t.after(async () => {
        await local?.app.close();
        await api?.app.close();
        upstream.closeAllConnections();
        if (upstream.listening)
          await new Promise<void>((resolve) => upstream.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      });
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      api = await createApi({
        dataDir: dir,
        demo: true,
        arkKey: 'local-unbilled-disposition-fixture',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({
        dataDir: dir,
        apiUrl: 'http://127.0.0.1:' + (api.app.server.address() as { port: number }).port,
        tickMs: 60000,
      });
      const loginResponse = await api.app.inject({
        method: 'POST',
        url: '/api/auth/demo',
        payload: {},
      });
      assert.equal(loginResponse.statusCode, 200, loginResponse.body);
      const login = loginResponse.json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      const boot = await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      assert.equal(boot.statusCode, 200, boot.body);
      const projectResponse = await local.app.inject({
        method: 'POST',
        url: '/local/projects',
        headers,
        payload: {
          name: 'Source handoff actual server wiring',
          description: 'Independent module fixture',
          engine: 'Web',
        },
      });
      assert.equal(projectResponse.statusCode, 200, projectResponse.body);
      const project = projectResponse.json<Project>();
      const sessionResponse = await local.app.inject({
        method: 'POST',
        url: '/local/sessions',
        headers,
        payload: { projectId: project.id },
      });
      assert.equal(sessionResponse.statusCode, 200, sessionResponse.body);
      sessionId = sessionResponse.json<SessionView>().id;
      await mkdir(join(project.root, 'src'));
      await mkdir(join(project.root, 'docs'));
      await writeFile(join(project.root, 'src/part.js'), 'export const speed = 1;\n');
      await writeFile(join(project.root, 'docs/game-contract.json'), '{"interfaces":{}}');
      originalGoal = local.workflows.create(
        owner,
        sessionId,
        project.id,
        '处理已有模块交付并继续实现独立功能，保留当前主工程文件',
        'ark',
        { evidencePolicy: 'artifact' },
      );
      assert.equal(originalGoal.supervision?.enabled ?? false, false);
      assert(originalGoal.contractHash);
      planInput = {
        objective: originalGoal.objective,
        contractHash: originalGoal.contractHash,
        steps: [
          {
            id: 'source-handoff',
            text: '核对已有模块交付，再继续独立功能',
            acceptance: '交付处置有真实回执；原Goal及主工程保留',
            status: 'in_progress',
          },
        ],
      };
      local.workflows.plan(owner, sessionId, project.id, planInput);
      const oldParent: Run = {
        id: randomUUID(),
        projectId: project.id,
        sessionId,
        goalId: originalGoal.id,
        status: 'completed',
        mode: 'ark',
        workMode: 'goal',
        prompt: 'Original source handoff',
        text: 'Private module reported; awaiting Main decision.',
        startedAt: new Date(Date.now() - 1000).toISOString(),
        endedAt: new Date().toISOString(),
      };
      local.store.put('run', owner, oldParent);
      local.traces.start(
        { owner, project: project.id, session: sessionId, run: oldParent.id },
        { goalId: originalGoal.id },
      );
      local.traces.append(owner, oldParent.id, {
        kind: 'run.finished',
        name: 'original completed Main',
        spanId: oldParent.id,
        status: 'completed',
      });
      const oldIntent = unrelatedUnknown
        ? {
            id: sha('unrelated-prior-main-observation'),
            ownerId: owner,
            projectId: project.id,
            sessionId,
            runId: oldParent.id,
            sourceVersion: sha('old-source'),
            sha256: sha('old-image'),
          }
        : undefined;
      if (oldIntent) local.store.put('image-observation-intent', owner, oldIntent);
      const oldIntentRaw =
        oldIntent &&
        (local.store.db
          .prepare(
            "SELECT data FROM records WHERE kind='image-observation-intent' AND owner=? AND id=?",
          )
          .get(owner, oldIntent.id) as { data: string } | undefined);
      const base = await snapshotEngineProject(project.root, false, false);
      taskId = randomUUID();
      const branchRoot = join(dir, 'collaboration', owner, taskId, 'project');
      await mkdir(join(branchRoot, '..'), { recursive: true });
      await cp(project.root, branchRoot, { recursive: true });
      await writeFile(join(branchRoot, 'src/part.js'), 'export const speed = 2;\n');
      const branch = await snapshotEngineProject(branchRoot, false, false);
      local.store.put<Project & { internalTaskId: string }>('project', owner, {
        ...project,
        id: taskId,
        internalTaskId: taskId,
        ...(await new ProjectService(local.store, dir).identity(branchRoot)),
      });
      local.store.put('subagent-base', owner, { id: taskId, snapshot: base });
      const deliveryContract = sourceImplementationDeliveryContract(['src/'], 'index.html');
      const task: SubAgentTask & { ownerId: string; branchProjectId: string } = {
        id: taskId,
        ownerId: owner,
        branchProjectId: taskId,
        projectId: project.id,
        sessionId,
        parentRunId: oldParent.id,
        window: 1,
        goalBinding: { goalId: originalGoal.id, contractHash: originalGoal.contractHash },
        sourceBinding: {
          contractPath: 'docs/game-contract.json',
          contractSha256: base.files.find((file) => file.path === 'docs/game-contract.json')!
            .sha256,
          sourceSha256: base.sha256,
        },
        role: {
          id: 'programmer',
          name: 'Independent module implementer',
          kind: 'implementer',
          writePaths: ['src/'],
          deliveryContract,
          capabilities: ['project'],
        },
        objective: 'Implement the independent source module',
        acceptance: deliveryContract,
        writePaths: ['src/'],
        dependsOn: [],
        maxTurns: 4,
        turns: 7,
        status: 'reported',
        summary: 'Source implementation reported; not merged or accepted.',
        leases: [],
        baseSha256: base.sha256,
        branchSha256: branch.sha256,
        changes: [
          {
            path: 'src/part.js',
            before: base.files.find((file) => file.path === 'src/part.js')!.sha256,
            after: branch.files.find((file) => file.path === 'src/part.js')!.sha256,
          },
        ],
        createdAt: oldParent.startedAt,
        updatedAt: oldParent.endedAt!,
      };
      local.collaboration.setPlan(owner, sessionId, project.id, {
        objective: originalGoal.objective,
        milestones: ['review source handoff'],
        roles: [task.role],
      });
      if (!delayed) local.store.put('subagent-task', owner, task);
      local.traces.start(
        { owner, project: project.id, session: sessionId, run: taskId },
        { goalId: originalGoal.id, kind: 'subagent', parentTraceId: oldParent.id },
      );
      local.traces.append(owner, taskId, {
        kind: 'model.request',
        name: 'original complete child tool grant',
        spanId: taskId,
        payload: {
          messages: [],
          tools: ['read_file', 'write_file', 'read_subagent_memory', 'update_subagent_memory'].map(
            (name) => ({ type: 'function', function: { name } }),
          ),
        },
      });
      local.traces.append(owner, taskId, {
        kind: 'run.finished',
        name: 'reported',
        spanId: taskId,
        status: 'reported',
      });
      const originalTaskRaw = JSON.stringify(task);
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${sessionId}/runs`,
        headers,
        payload: { mode: 'ark', workMode: 'goal', goalId: originalGoal.id, prompt: '继续' },
      });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json<Run>();
      const deadline = Date.now() + 25000;
      while (
        local.store.get<Run>('run', run.id, owner)?.status === 'running' &&
        Date.now() < deadline &&
        !errors.length
      )
        await delay(20);
      assert.deepEqual(errors, []);
      const completed = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(
        completed.status,
        'completed',
        JSON.stringify({
          error: completed.error,
          ordinary: ordinary.length,
          plans: plans.length,
          reports: reports.length,
        }),
      );
      assert.equal(completed.goalId, originalGoal.id);
      if (delayed) assert(delayedDeliveryObserved);
      assert.equal(ordinary.length, integrate ? verificationTwice ? 5 : 4 : 2);
      assert(consumedReceipt);
      const receipts = local.store.list<SubagentDispositionReceipt>(
        'subagent-disposition-receipt',
        owner,
      );
      assert.equal(receipts.length, 1);
      const receipt = receipts[0];
      assert.equal(receipt.id, consumedReceipt.receiptRef);
      assert.deepEqual(receipt.scope, {
        ownerId: owner,
        projectId: project.id,
        sessionId,
        goalId: originalGoal.id,
        contractHash: originalGoal.contractHash,
      });
      assert.equal(receipt.input.decision, integrate ? 'integrate_requested' : 'rework');
      assert.equal(receipt.witness.currentMainRunId, run.id);
      assert.equal(receipt.artifact.taskId, taskId);
      assert.equal(receipt.artifact.privateSourceSha256, branch.sha256);
      assert.equal(receipt.witness.settlementEligible, true);
      assert.equal(receipt.grantsAcceptance, false);
      assert.equal(receipt.grantsPermissions, false);
      assert.equal(local.collaboration.get(owner, project.id, taskId).status, integrate ? 'merged' : 'reported');
      if (!integrate) assert.equal(
          JSON.stringify(local.collaboration.get(owner, project.id, taskId)), originalTaskRaw);
      else {
        assert.equal(JSON.parse(originalTaskRaw).status, 'reported');
        const applied = local.store.list<ToolDetail>('tool-detail', owner).filter(detail =>
          detail.runId === run.id && ['verify_subagent_result', 'apply_subagent_changes'].includes(detail.name));
        assert.equal(applied.length, verificationTwice ? 3 : 2);
        assert(applied.every(detail => detail.state === 'completed' && !detail.isError));
      }
      assert.equal((await snapshotEngineProject(project.root, false, false)).sha256,
        integrate ? branch.sha256 : base.sha256);
      assert.equal((await snapshotEngineProject(branchRoot, false, false)).sha256, branch.sha256);
      assert.equal(
        await readFile(join(project.root, 'src/part.js'), 'utf8'),
        integrate ? 'export const speed = 2;\n' : 'export const speed = 1;\n',
      );
      assert.equal(
        await readFile(join(branchRoot, 'src/part.js'), 'utf8'),
        'export const speed = 2;\n',
      );
      const goal = local.workflows.goal(owner, sessionId)!;
      assert.equal(goal.id, originalGoal.id);
      assert.equal(goal.objective, originalGoal.objective);
      assert.equal(goal.contractHash, originalGoal.contractHash);
      assert.deepEqual(goal.userConstraints, originalGoal.userConstraints);
      assert.notEqual(goal.status, 'completed');
      assert.equal(goal.supervision?.enabled ?? false, false);
      const trace = local.traces.events(owner, run.id);
      assert.equal(trace.integrity, true);
      if (!integrate) {
      const scopeEvents = trace.events.filter(
        (event) => event.kind === 'goal.subagent_disposition.external_scope',
      );
      assert.equal(scopeEvents.length, 1);
      const externalScope = tracePayload(scopeEvents[0]);
      assert.equal(externalScope.confirmed, true);
      assert.equal(externalScope.coverage, 'source-disposition-external-scope-only');
      assert.equal(externalScope.grantsCompletion, false);
      assert.equal(externalScope.feeState, 'not-assessed');
      if (oldIntent) {
        const classified = externalScope.classifications.find(
          (value: { requestId: string }) => value.requestId === 'image-observation:' + oldIntent.id,
        );
        assert(classified, 'the real reconciliation result must reach the source gate');
        assert.equal(classified.status, 'unknown');
        assert.equal(classified.relation, 'unrelated');
        assert.equal(classified.registeredRun.id, oldParent.id);
        assert.equal(classified.origin.kind, 'image-observation-intent');
        assert.equal(
          (
            local.store.db
              .prepare(
                "SELECT data FROM records WHERE kind='image-observation-intent' AND owner=? AND id=?",
              )
              .get(owner, oldIntent.id) as { data: string }
          ).data,
          oldIntentRaw!.data,
        );
        assert.equal(
          api.store.list('perception-job', owner).length,
          0,
          'unknown original is never resubmitted',
        );
      }
      } else {
        const transitions = local.store.list<{
          receiptRef: string; receiptSha256: string; beforeTaskSha256: string; afterTaskSha256: string;
          grantsAcceptance: boolean; grantsPermissions: boolean; filesApplied: boolean;
        }>('subagent-verification-disposition', owner);
        assert.equal(transitions.length, verificationTwice ? 2 : 1);
        assert.equal(transitions[0].receiptRef, receipt.id);
        assert.equal(transitions[0].receiptSha256, receipt.sha256);
        assert.equal(transitions[0].beforeTaskSha256, receipt.artifact.taskSha256);
        assert.notEqual(transitions[0].afterTaskSha256, receipt.artifact.taskSha256);
        assert.equal(transitions[0].grantsAcceptance, false);
        assert.equal(transitions[0].grantsPermissions, false);
        assert.equal(transitions[0].filesApplied, false);
      }
      const selected = trace.events.filter(
          (event) => event.kind === 'goal.subagent_disposition_work.selected',
        ),
        attempted = trace.events.filter(
          (event) => event.kind === 'goal.subagent_disposition_work.attempted',
        );
      assert.equal(selected.length, 1);
      assert.equal(attempted.length, 1);
      const selection = tracePayload(selected[0]),
        attempt = tracePayload(attempted[0]);
      assert.equal(selection.taskId, taskId);
      assert.equal(selection.scope.runId, run.id);
      assert.equal(selection.scope.goalId, originalGoal.id);
      assert.equal(selection.decisionChosenByHost, false);
      assert.equal(selection.executesTool, false);
      assert.equal(selection.progressGranted, false);
      assert.equal(attempt.taskId, taskId);
      assert.equal(attempt.attemptKey, selection.attemptKey);
      assert.equal(attempt.isError, false);
      assert.equal(attempt.progressGranted, false);
      const requests = trace.events
        .filter((event) => event.kind === 'model.request')
        .map((event) => tracePayload(event) as Wire);
      const focused = requests.filter(
        (body) =>
          typeof body.tool_choice === 'object' && body.tool_choice.function?.name === decisionTool,
      );
      assert.equal(
        focused.length,
        1,
        'actual Trace must contain exactly one forced source-decision request',
      );
      assert(
        focused[0].messages.some(
          (message) =>
            ['system', 'developer'].includes(message.role) &&
            (textOf(message.content).includes(deliveredIntake) ||
              textOf(message.content).includes(JSON.stringify(deliveredIntake))),
        ),
      );
      const details = local.store
        .list<ToolDetail>('tool-detail', owner)
        .filter((detail) => detail.runId === run.id && detail.name === decisionTool);
      assert.equal(details.length, 1);
      assert.equal(details[0].state, 'completed');
      assert.equal(details[0].isError, false);
      assert.equal(attempted[0].toolDetailRef, details[0].id);
      assert.equal(
        local.store.list<SubAgentTask>('subagent-task', owner).length,
        1,
        'no role is automatically redispatched or cancelled',
      );
    },
  );
