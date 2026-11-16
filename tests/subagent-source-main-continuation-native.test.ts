import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { ChildContext } from '../apps/agent/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const textOf = (v: any): string => typeof v === 'string' ? v :
  Array.isArray(v) ? v.map(p => textOf(p.text)).join('\n') : JSON.stringify(v);
const control = process.env.LIGHTMAO_STOPPED_SOURCE_CONTROL === '1';
const decision = process.env.LIGHTMAO_STOPPED_SOURCE_DECISION ?? 'integrate_requested';
assert(['integrate_requested', 'defer', 'reject', 'rework'].includes(decision));
const boundary = process.env.LIGHTMAO_STOPPED_SOURCE_BOUNDARY ?? 'none';
assert(['none', 'user_before_stop', 'user_after_stop', 'user_after_decision', 'user_after_verify',
  'goal_changed', 'contract_changed', 'grants_revoked', 'private_changed', 'main_changed',
  'attempt_changed', 'lease_conflict', 'decision_bypass', 'defer_continued'].includes(boundary));
assert(!control || boundary === 'none');
assert(boundary !== 'decision_bypass' || ['defer', 'reject', 'rework'].includes(decision));
const vetoBeforeMain = ['user_before_stop', 'user_after_stop'].includes(boundary);
const race = !['none', 'decision_bypass', 'user_before_stop', 'user_after_stop', 'defer_continued'].includes(boundary);
const expectedMerge = !control && ['none', 'defer_continued'].includes(boundary) && decision === 'integrate_requested';
const planContinuation = process.env.LIGHTMAO_STOPPED_SOURCE_PLAN_CONTINUATION === '1';
assert(!planContinuation || (!control && boundary === 'none' && decision === 'integrate_requested'));
const planContinuationBoundary = process.env.LIGHTMAO_STOPPED_SOURCE_PLAN_BOUNDARY ?? 'none';
assert(['none', 'plan_changed', 'source_changed'].includes(planContinuationBoundary));
assert(planContinuation || planContinuationBoundary === 'none');
const planHistory = process.env.LIGHTMAO_STOPPED_SOURCE_PLAN_HISTORY === '1';
assert(!planHistory || planContinuation);
const path = 'gameplay/game.js';
const source = 'export const createGame = () => ({count:0});\n';
const remaining = ['Main must verify unique entry wiring, real gameplay, generated artwork, continuous motion and complete synchronized audio against the recording.'];
function sse(res: ServerResponse, id: string, name: string, args: object) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish] of [[{ role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] }, null], [{}, 'tool_calls']])
    res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-stopped-source-main',
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } : {}),
    }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
function finishMain(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-original-main-finished',
    choices: [{ index: 0, delta: { role: 'assistant',
      content: '原模块合并已完成；真实入口、玩法、美术、连续动作与完整同步音轨仍需继续取证。' },
    finish_reason: 'stop' }],
    usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test('actual Main continuation preserves the sealed original source attempt for audited review',
  { timeout: 60000 }, async t => {
  const dir = await realpath(await mkdtemp('/tmp/lm-stopped-source-main-'));
  const runtime = await loadReferenceRuntime(process.env.LIGHTMAO_STOPPED_SOURCE_RUNTIME_ROOT,
    process.env.LIGHTMAO_STOPPED_SOURCE_RUNTIME_SHA256);
  const rawRequests: any[] = [], errors: string[] = [];
  const mains: any[] = [], children: any[] = [], resumedChildren: any[] = [];
  let phase = 'initial', api: any, local: any, executor: IsolatedExecutor | undefined;
  let goal: any, taskId = '', original: any, result: any, firstRead: any, atMainReview: any;
  let owner = '', projectRoot = '', decisionSent = false;
  let invalidate: (() => Promise<void>) | undefined, invalidation: any;
  let deferredBoundary: any;
  let boundaryCalls = 0, integrationCalls = 0;
  let planContinuationCalls = 0;
  let focusedPlanParameters: unknown;
  let originalMergeRunId: string | undefined, laterMain: any, historyPlanAuthored = false;
  let evidenceSaved = false;
  const initialPlanStep = {
    id: 'source-review',
    text: planContinuation && !planHistory ? '合并 gameplay/game.js 后核验真实入口与完整音画'
      : 'Review the original submitted module and retain all final fidelity obligations',
    acceptance: 'Actual integration, runtime, art, motion and full synchronized audio still require evidence',
    status: 'in_progress',
  };
  const historyPlanStep = { ...initialPlanStep,
    text: '合并 gameplay/game.js 后核验真实入口与完整音画' };
  let initialHeld!: () => void, submitted!: () => void, mainReadConsumed!: () => void;
  let resumedChildReached!: () => void;
  const initialBoundary = new Promise<void>(r => initialHeld = r);
  const sourceBoundary = new Promise<void>(r => submitted = r);
  let readBoundary = new Promise<void>(r => mainReadConsumed = r);
  const resumedBoundary = new Promise<void>(r => resumedChildReached = r);
  const hold = async (response: ServerResponse) => {
    if (response.destroyed) return;
    await new Promise<void>(r => response.once('close', () => r()));
  };
  const upstream = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      rawRequests.push({ phase, path: request.url, body: raw, bytes: Buffer.byteLength(raw), sha256: hash(raw) });
      const body = JSON.parse(raw);
      const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => textOf(m.content)).join('\n');
      if (system.includes('你是 LightMao 的独立子 Agent')) {
        if (phase !== 'initial') {
          resumedChildren.push(body);
          resumedChildReached();
          await hold(response);
          return;
        }
        children.push(body);
        if (children.length === 1) sse(response, 'original-contract', 'read_file', { path: 'docs/game-contract.json' });
        else if (children.length === 2) sse(response, 'original-source', 'write_file', { path, content: source });
        else {
          assert.equal(children.length, 3);
          sse(response, 'original-submit', 'submit_subagent_source', { summary: 'Actual original assigned source', remaining });
        }
        return;
      }
      assert(body.stream && system.includes(goal.objective), 'Only the original Goal Main or child may request');
      if (body.tool_choice?.function?.name === 'update_plan') {
        if (planContinuation && system.includes('"planOperation":')) {
          planContinuationCalls++;
          assert.equal(planContinuationCalls, 1);
          assert.deepEqual(body.tools.map((t: any) => t.function.name), ['update_plan']);
          const merged = local.store.list('tool-detail', owner).find((d: any) =>
            d.toolCallId === 'current-main-apply_subagent_changes');
          assert(merged && !merged.isError);
          assert(system.includes(merged.id) && system.includes(hash(source)));
          assert(system.includes('不能仅因合并成功把整项验收标为完成'));
          assert(body.tools[0].function.parameters.properties.steps, 'Keep the ordinary model-authored plan schema');
          focusedPlanParameters = body.tools[0].function.parameters;
          if (planContinuationBoundary === 'plan_changed') {
            local.workflows.plan(owner, goal.sessionId, goal.projectId, {
              objective: goal.objective, contractHash: goal.contractHash,
              steps: [{ id: 'external-plan', text: '核对新计划；原合并不能自动批准验收',
                acceptance: initialPlanStep.acceptance, status: 'in_progress' }],
            });
          }
          if (planContinuationBoundary === 'source_changed')
            await writeFile(join(projectRoot, 'independent-source-change.txt'), 'source changed after the focused request');
          sse(response, 'main-plan-after-merge', 'update_plan', {
            objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'runtime-check', text: '核验当前真实入口并运行；保留未验证美术、连续动作和完整同步音频',
              acceptance: initialPlanStep.acceptance, status: 'in_progress' }],
          });
          return;
        }
        if (planHistory && phase === 'historical-plan') historyPlanAuthored = true;
        sse(response, planHistory && phase === 'historical-plan' ? 'later-main-active-merge-plan' :
          'main-plan-' + phase, 'update_plan', { objective: goal.objective,
          contractHash: goal.contractHash,
          steps: [planHistory && phase === 'historical-plan' ? historyPlanStep : initialPlanStep] });
        return;
      }
      if (phase === 'initial') {
        if (rawRequests.length === 1) {
          sse(response, 'original-main-plan', 'update_plan', { objective: goal.objective,
            contractHash: goal.contractHash, steps: [initialPlanStep] });
        } else { initialHeld(); await hold(response); }
        return;
      }
      mains.push(body);
      const choice = body.tool_choice?.function?.name;
      if (planHistory && phase === 'historical-plan') {
        if (!historyPlanAuthored) {
          historyPlanAuthored = true;
          sse(response, 'later-main-active-merge-plan', 'update_plan', { objective: goal.objective,
            contractHash: goal.contractHash, steps: [historyPlanStep] });
          return;
        }
        assert.equal(planContinuationCalls, 1,
          'A later actual Main must reconcile a still-active step using the authenticated original merge');
        assert(!system.includes('"planOperation":'), 'The original opportunity must be consumed');
        assert(body.tools.some((t: any) => t.function.name === 'read_file'));
        assert.deepEqual(body.tools.find((t: any) => t.function.name === 'update_plan').function.parameters,
          focusedPlanParameters, 'The complete ordinary planning schema must survive the historical request');
        mainReadConsumed();
        await hold(response);
        return;
      }
      if (vetoBeforeMain || (boundary === 'decision_bypass' && decisionSent) ||
        (race && invalidation && integrationCalls > 0)) {
        if (vetoBeforeMain && boundaryCalls === 0) {
          boundaryCalls++;
          sse(response, 'veto-main-read-original', 'read_subagent_changes', { taskId, view: 'manifest' });
          return;
        }
        const failedId = integrationCalls ? 'current-main-' +
          (boundary === 'user_after_verify' ? 'apply_subagent_changes' : 'verify_subagent_result') : undefined;
        if (failedId) {
          const failed = local.store.list('tool-detail', owner).find((d: any) =>
            d.toolCallId === failedId);
          assert(failed?.isError, 'A changed boundary must fail the actual original operation');
        }
        const step = boundaryCalls - (vetoBeforeMain ? 1 : 0);
        if (step < 2) {
          const name = step === 0 ? 'verify_subagent_result' : 'apply_subagent_changes';
          assert(body.tools.some((v: any) => v.function.name === name), 'Exercise the real declared native tool');
          boundaryCalls++;
          sse(response, 'boundary-' + name, name, { taskId });
          return;
        }
        for (const name of ['verify_subagent_result', 'apply_subagent_changes']) {
          const failed = local.store.list('tool-detail', owner).find((d: any) => d.toolCallId === 'boundary-' + name);
          assert(failed?.isError, 'Ordinary native tools must not bypass the original boundary');
        }
        mainReadConsumed();
        await hold(response);
        return;
      }
      if (!control && (choice === 'record_subagent_disposition' ||
        (boundary === 'defer_continued' && phase === 'recontinued' && !decisionSent))) {
        assert(body.tools.some((v: any) => v.function.name === 'record_subagent_disposition'));
        assert(!decisionSent);
        atMainReview = local.store.get('subagent-task', taskId, owner);
        assert.equal(atMainReview.status, 'interrupted', 'Reading a source never promotes the stopped Task');
        await assert.rejects(readFile(join(projectRoot, path)), { code: 'ENOENT' });
        assert.equal(resumedChildren.length, 0);
        const intakeLine = system.split('\n').find((line: string) => line.startsWith('{"version":"subagent-intake-v1",'));
        assert(intakeLine, 'Actual Main must receive the original source intake');
        const page = JSON.parse(intakeLine).tasks.find((t: any) => t.taskId === taskId)?.page;
        assert(page?.contentStatus === 'text');
        assert.equal(page.text, page.view === 'after' ? source :
          '--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1,1 @@\n+' + source);
        assert(system.includes(remaining[0]));
        if (boundary === 'defer_continued' && phase === 'recontinued') {
          assert(system.includes(deferredBoundary.disposition.receipt.id), 'New Main must see the authentic prior deferral');
          assert.equal(local.collaboration.sourceDisposition(owner, atMainReview.projectId, taskId).receipt.input.decision, 'defer');
        }
        firstRead = { content: system };
        decisionSent = true;
        const actualDecision = boundary === 'defer_continued' && phase === 'continued' ? 'defer' : decision;
        sse(response, actualDecision === 'defer' && boundary === 'defer_continued'
          ? 'current-main-source-decision-deferred' : 'current-main-source-decision',
        'record_subagent_disposition', { taskId, decision: actualDecision,
          reason: 'Review the original source and preserve its host stop, attempt and all final fidelity obligations.',
          ...(actualDecision === 'defer' ? { missingEvidence: ['The original unique entry and full gameplay audiovisual fidelity have not been verified.'] } : {}),
        });
        return;
      }
      if (!control && ['verify_subagent_result', 'apply_subagent_changes'].includes(choice)) {
        assert.equal(decision, 'integrate_requested');
        const currentTask = local.collaboration.get(owner, atMainReview.projectId, taskId);
        assert.equal(currentTask.status, choice === 'verify_subagent_result' ? 'interrupted' : 'verified');
        integrationCalls++;
        if (race && !invalidation &&
          (boundary === 'user_after_verify' ? choice === 'apply_subagent_changes' : choice === 'verify_subagent_result'))
          await invalidate!();
        sse(response, 'current-main-' + choice, choice, { taskId });
        return;
      }
      if (!control && decisionSent) {
        if (planContinuation && !planHistory) {
          assert.equal(planContinuationCalls, 1, 'A real merged active step must reconcile the plan before normal tools return');
          assert(!system.includes('"planOperation":'), 'The original opportunity must be consumed');
          assert(body.tools.some((t: any) => t.function.name === 'read_file'));
          assert.deepEqual(body.tools.find((t: any) => t.function.name === 'update_plan').function.parameters,
            focusedPlanParameters, 'The complete ordinary planning schema must survive the focused request');
        }
        mainReadConsumed();
        if (planHistory) { finishMain(response); return; }
        await hold(response);
        return;
      }
      if (mains.length === 1) {
        if (control) await resumedBoundary;
        sse(response, 'current-main-read-original-manifest', 'read_subagent_changes', { taskId, view: 'manifest' });
      } else {
        firstRead = body.messages.findLast((m: any) => m.role === 'tool' &&
          m.tool_call_id === 'current-main-read-original-manifest');
        mainReadConsumed();
        await hold(response);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      initialHeld(); submitted(); mainReadConsumed();
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    await local?.app.close();
    await executor?.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>(r => upstream.close(() => r()));
    if (planHistory && !evidenceSaved) {
      const database = join(dir, 'agent/local.sqlite');
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        const records = (db.prepare('SELECT kind,id,owner,data FROM records').all() as any[])
          .map(r => ({ kind: r.kind, id: r.id, owner: r.owner, data: JSON.parse(r.data) }));
        await writeFile(join(dir, 'failure-evidence.json'), JSON.stringify({
          kind: 'unbilled-native-historical-merge-plan-failure', cleanupComplete: true,
          evaluatedRuntime: runtime.identity, planContinuationBoundary, planHistory,
          originalMergeRunId, laterMain, owner, projectId: goal?.projectId,
          sessionId: goal?.sessionId, taskId, original, stopped: original?.interruptionRef,
          errors, rawRequests, records, planContinuationCalls, paidCalls: 0, fullGoalComplete: false,
        }, null, 2));
        console.log(JSON.stringify({ failureEvidence: join(dir, 'failure-evidence.json'),
          originalMergeRunId, laterMain: laterMain?.id, planContinuationCalls, paidCalls: 0 }));
      } finally { db.close(); }
    }
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  api = await runtime.createApi({ dataDir: join(dir, 'api'), demo: true,
    arkKey: 'explicit-unbilled-stopped-source-main', arkBase: 'http://127.0.0.1:' +
      (upstream.address() as { port: number }).port });
  const gatewayRawRequests = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const agentDir = join(dir, 'agent');
  const makeAgent = () => runtime.createLocalAgent({ dataDir: agentDir,
    apiUrl: api.app.listeningOrigin, tickMs: planHistory ? 3600000 : 50 });
  local = await makeAgent();
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  for (const id of ['writer', 'collaboration']) {
    const configured = await api.app.inject({ method: 'PATCH', url: `/api/plugins/${id}`, headers,
      payload: { installed: true, enabled: true } });
    assert.equal(configured.statusCode, 200, configured.body);
  }
  const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
    const r = await local.app.inject({ method, url, headers, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await call('GET', '/local/bootstrap');
  const project = await call('POST', '/local/projects', { name: 'Actual Main stopped source review', engine: 'Web' });
  projectRoot = project.root;
  const sessionId = (await call('POST', '/local/sessions', { projectId: project.id })).id;
  await mkdir(join(project.root, 'docs'));
  const contract = JSON.stringify({ entry: 'index.html', modules: { gameplay: { owner: 'gameplay', paths: [path] } } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  goal = local.workflows.create(owner, sessionId, project.id,
    'Continue the original source integration and prove faithful gameplay, generated artwork, continuous motion and complete synchronized audio', 'ark',
    { evidencePolicy: 'artifact' });
  const parent = await call('POST', `/local/sessions/${sessionId}/runs`,
    { prompt: '继续', mode: 'ark', workMode: 'goal', goalId: goal.id });
  await initialBoundary;
  assert.deepEqual(errors, []);
  const acceptance = sourceImplementationDeliveryContract([path], 'index.html');
  local.collaboration.setPlan(owner, sessionId, project.id, { objective: goal.objective,
    milestones: ['Review original source without replaying a submitted worker'],
    roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', capabilities: ['project'],
      writePaths: [path], deliveryContract: acceptance }] });
  const orchestrationId = hash('actual-stopped-source-main ' + project.id);
  const baselineRoot = join(agentDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  executor = new IsolatedExecutor(agentDir);
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const realChild = local.collaboration.options.runChild;
  local.collaboration.options.runChild = async (ctx: ChildContext) => {
    result = await realChild(ctx);
    original = local.store.get('subagent-task', ctx.task.id, owner);
    submitted();
    await new Promise<void>(r => {
      if (ctx.signal.aborted) r();
      else ctx.signal.addEventListener('abort', () => r(), { once: true });
    });
    return result;
  };
  const delegated = await local.collaboration.delegate(owner, login.token, sessionId, project.id, parent.id, 'ark',
    { roleId: 'gameplay', objective: 'Implement only the original assigned module', acceptance, writePaths: [path] },
    'actual-stopped-source-main-delegate', { orchestrationId, baselineRoot, sourceBinding: {
      contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256,
    } });
  taskId = delegated.id;
  await sourceBoundary;
  assert.deepEqual(errors, []);
  assert.equal(children.length, 3);
  assert(original.sourceSubmission);
  const privateRoot = local.store.get('project', taskId, owner).root;
  const privateBefore = await executor.file<EngineSnapshot>(privateRoot, false, 'fingerprint_project', {});
  const beforeTools = local.store.list('tool-detail', owner).filter((d: any) => d.projectId === taskId)
    .map((detail: any) => ({ detail, payload: local.store.get('tool-payload', detail.id, owner) }));
  const cancel = () => local.collaboration.cancel(owner, project.id, taskId,
    { origin: 'user', code: 'EXPLICIT_FIXTURE_CANCEL', reason: 'Explicit veto of this fresh native fixture source.' });
  if (boundary === 'user_before_stop') await cancel();
  await local.app.close();
  phase = 'continued';
  local = await makeAgent();
  const stopped = local.collaboration.get(owner, project.id, taskId);
  assert.equal(stopped.status, boundary === 'user_before_stop' ? 'cancelled' : 'interrupted');
  if (boundary === 'user_after_stop') await cancel();
  invalidate = async () => {
    const before = {
      task: local.collaboration.get(owner, project.id, taskId),
      goal: local.workflows.goal(owner, sessionId),
      project: local.store.get('project', project.id, owner),
      leases: local.collaboration.leases.list(owner, project.id),
    };
    // Deliberate changes affect only this newly created loopback fixture.
    // Original evaluated projects, traces, immutable receipts and stop rows
    // remain untouched. Never manufacture a successful tool or Task status.
    if (boundary.startsWith('user_')) await cancel();
    else if (boundary === 'goal_changed') local.workflows.control(owner, sessionId, 'pause', before.goal.revision);
    else if (boundary === 'contract_changed') await writeFile(join(project.root, 'docs/game-contract.json'),
      contract + '\n');
    else if (boundary === 'grants_revoked') local.store.put('project', owner,
      { ...before.project, access: 'read' });
    else if (boundary === 'private_changed') await writeFile(join(privateRoot, path), source + '// external private change\n');
    else if (boundary === 'main_changed') {
      await mkdir(join(project.root, 'gameplay'), { recursive: true });
      await writeFile(join(project.root, path), '// independent current Main file\n');
    } else if (boundary === 'attempt_changed') local.store.put('subagent-task', owner,
      { ...before.task, runtimeAttempt: { ...before.task.runtimeAttempt, id: 'deliberately-changed-fixture-attempt' } });
    else if (boundary === 'lease_conflict') local.collaboration.leases.acquire(owner, project.id,
      'independent-fixture-holder', [path]);
    else assert.fail('Unsupported boundary invalidation: ' + boundary);
    invalidation = { boundary, before, after: {
      task: local.collaboration.get(owner, project.id, taskId),
      goal: local.workflows.goal(owner, sessionId),
      project: local.store.get('project', project.id, owner),
      leases: local.collaboration.leases.list(owner, project.id),
    } };
  };
  const interruptedGoal = local.workflows.goal(owner, sessionId);
  assert.equal(interruptedGoal.status, 'interrupted');
  await call('POST', `/local/sessions/${sessionId}/goal/control`,
    { action: 'resume', revision: interruptedGoal.revision });
  if (planHistory) {
    const recovery = local.workflows.failureRecovery(owner, sessionId);
    assert.equal(recovery?.status, 'waiting');
    assert(recovery.nextCheckAt);
    const deadline = Date.now() + 10000;
    while (Date.now() < Date.parse(recovery.nextCheckAt)) {
      assert(Date.now() < deadline, 'Wait only for the original recovery due time');
      await new Promise(r => setTimeout(r, 20));
    }
    const desktopKey = await readFile(join(agentDir, 'desktop-control.key'));
    const wake = await local.app.inject({ method: 'POST', url: '/local/native/wake',
      headers: { 'x-lightmao-desktop-key': desktopKey.toString('hex') }, payload: {} });
    assert.equal(wake.statusCode, 200, wake.body);
    const checked = local.workflows.failureRecovery(owner, sessionId);
    assert(checked && !['waiting', 'claimed', 'held'].includes(checked.status));
    if (!local.workflows.goal(owner, sessionId).currentRunId)
      await call('POST', `/local/sessions/${sessionId}/runs`,
        { prompt: '继续', mode: 'ark', workMode: 'goal' });
  }
  await readBoundary;
  if (planHistory) {
    assert.deepEqual(errors, []);
    const mergeDetail = local.store.list('tool-detail', owner).find((d: any) =>
      d.toolCallId === 'current-main-apply_subagent_changes');
    assert(mergeDetail && !mergeDetail.isError);
    originalMergeRunId = mergeDetail.runId;
    const deadline = Date.now() + 10000;
    while (local.store.get('run', originalMergeRunId, owner)?.status === 'running') {
      assert(Date.now() < deadline, 'The original Main must finish normally before the later round');
      await new Promise(r => setTimeout(r, 20));
    }
    assert.equal(local.store.get('run', originalMergeRunId, owner)?.status, 'completed');
    assert.equal(planContinuationCalls, 0, 'The original review plan has no literal active merge step');
    phase = 'historical-plan';
    readBoundary = new Promise<void>(r => mainReadConsumed = r);
    laterMain = await call('POST', `/local/sessions/${sessionId}/runs`,
      { prompt: '继续', mode: 'ark', workMode: 'goal' });
    assert.notEqual(laterMain.id, originalMergeRunId);
    assert.equal(laterMain.goalId, goal.id);
    await readBoundary;
  }
  if (control) await resumedBoundary;
  if (boundary === 'defer_continued') {
    assert.deepEqual(errors, []);
    const deferred = local.collaboration.get(owner, project.id, taskId);
    assert.equal(deferred.status, 'interrupted');
    const disposition = local.collaboration.sourceDisposition(owner, project.id, taskId);
    assert.equal(disposition.receipt.input.decision, 'defer');
    assert.equal(disposition.closed, false);
    deferredBoundary = { task: deferred, disposition, firstRead, atMainReview,
      runId: local.workflows.goal(owner, sessionId).currentRunId };
    await local.app.close();
    phase = 'recontinued';
    decisionSent = false;
    readBoundary = new Promise<void>(r => mainReadConsumed = r);
    local = await makeAgent();
    const interruptedAgain = local.workflows.goal(owner, sessionId);
    assert.equal(interruptedAgain.status, 'interrupted');
    await call('POST', `/local/sessions/${sessionId}/goal/control`,
      { action: 'resume', revision: interruptedAgain.revision });
    await readBoundary;
    assert.notEqual(local.workflows.goal(owner, sessionId).currentRunId, deferredBoundary.runId);
  }
  assert.deepEqual(errors, []);
  const current = local.collaboration.get(owner, project.id, taskId);
  const privateAfter = await executor.file<EngineSnapshot>(privateRoot, false, 'fingerprint_project', {});
  const afterTools = beforeTools.map(({ detail }: any) => ({ detail: local.store.get('tool-detail', detail.id, owner),
    payload: local.store.get('tool-payload', detail.id, owner) }));
  const kinds = ['subagent-task', 'subagent-base', 'subagent-source-submission', 'subagent-execution-attempt',
    'subagent-attempt-stop', 'subagent-cancellation', 'subagent-user-stop', 'run', 'agent-goal', 'agent-plan',
    'tool-detail', 'tool-payload', 'trace-head', 'trace-event', 'trace-payload', 'project', 'collaboration-plan',
    'subagent-disposition-receipt', 'subagent-disposition-head', 'subagent-disposition-call',
    'subagent-verification-disposition', 'subagent-source-integration-focus', 'shared-checkpoint', 'shared-lease',
    ...(planContinuation ? ['goal-execution-focus'] : []),
    ...(planHistory ? ['goal-checkpoint', 'goal-contract'] : [])];
  const evidence = {
    kind: 'unbilled-native-stopped-source-main-continuation', control, decision, boundary, invalidation, deferredBoundary,
    ...(planContinuation ? { planContinuation, planContinuationCalls, planContinuationBoundary } : {}),
    ...(planHistory ? { planHistory, originalMergeRunId, laterMain, historyPlanAuthored } : {}),
    loopbackOnly: true, paidCalls: 0,
    evaluatedRuntime: runtime.identity, exitAuthentication: runtime.identity.mode === 'frozen-release'
      ? await authenticateReferenceRuntime(runtime.identity.root, runtime.identity.sha256) : undefined,
    owner, projectId: project.id, sessionId, taskId, parent, original, result, stopped, atMainReview, current,
    firstRead, rawRequests, gatewayRawRequests, mains, children, resumedChildren,
    privateBefore, privateAfter, beforeTools, afterTools, fullGoalComplete: false,
  };
  if (boundary === 'private_changed') assert.notEqual(privateAfter.sha256, privateBefore.sha256);
  else assert.deepEqual(privateAfter, privateBefore);
  assert.deepEqual(afterTools, beforeTools);
  if (expectedMerge)
    assert.equal(await readFile(join(project.root, path), 'utf8'), source);
  else if (boundary === 'main_changed')
    assert.equal(await readFile(join(project.root, path), 'utf8'), '// independent current Main file\n');
  else await assert.rejects(readFile(join(project.root, path)), { code: 'ENOENT' });
  assert.notEqual(local.workflows.goal(owner, sessionId).status, 'completed');
  if (planContinuation) {
    assert.equal(planContinuationCalls, 1);
    const actual = local.store.list('tool-detail', owner).filter((d: any) =>
      d.toolCallId === 'main-plan-after-merge');
    assert.equal(actual.length, 1);
    assert.equal(actual[0].isError, planContinuationBoundary !== 'none');
    const saved = local.store.get('agent-plan', sessionId, owner);
    if (planContinuationBoundary === 'none') assert.equal(saved.steps[0].id, 'runtime-check');
    else {
      assert.notEqual(saved.steps[0].id, 'runtime-check', 'A stale focus must never replace the current plan');
      assert(saved.steps.every((s: any) => s.status !== 'completed'));
    }
  }
  if (control) {
    assert.equal(resumedChildren.length, 1);
    assert.notEqual(current.runtimeAttempt.id, original.runtimeAttempt.id);
    assert(textOf(firstRead.content).includes('[工具失败]'));
  } else if (['none', 'defer_continued'].includes(boundary)) {
    assert.equal(resumedChildren.length, 0, 'A successful source submission must not relaunch the child');
    assert.deepEqual(current.runtimeAttempt, original.runtimeAttempt);
    assert(decisionSent, 'The current Main must explicitly decide after reading the original source');
    assert.equal(atMainReview.status, 'interrupted');
    assert.equal(current.status, decision === 'integrate_requested' ? 'merged' : 'interrupted');
    assert.deepEqual(current.cancellation, stopped.cancellation);
    assert.equal(current.interruptionRef, stopped.interruptionRef);
    assert(textOf(firstRead.content).includes(original.sourceSubmission.ref));
    assert(textOf(firstRead.content).includes(remaining[0]));
    const details = local.store.list('tool-detail', owner)
      .filter((d: any) => d.runId === (planHistory ? originalMergeRunId :
        local.workflows.goal(owner, sessionId).currentRunId));
    const decisions = details.filter((d: any) => d.name === 'record_subagent_disposition');
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].isError, false);
    for (const name of ['verify_subagent_result', 'apply_subagent_changes']) {
      const actual = details.filter((d: any) => d.name === name);
      assert.equal(actual.length, decision === 'integrate_requested' ? 1 : 0);
      if (actual.length) assert.equal(actual[0].isError, false);
    }
  } else {
    assert.equal(resumedChildren.length, 0);
    if (boundary !== 'attempt_changed') assert.deepEqual(current.runtimeAttempt, original.runtimeAttempt);
    assert.deepEqual(current.sourceSubmission, original.sourceSubmission);
    assert(!['verified', 'merged'].includes(current.status), 'Rejected operations cannot promote original stopped source');
    if (!boundary.startsWith('user_')) {
      assert.deepEqual(current.cancellation, stopped.cancellation);
      assert.equal(current.interruptionRef, stopped.interruptionRef);
    } else assert(current.userStop || current.cancellation?.origin === 'user', 'Explicit user veto remains durable');
    assert.equal(local.store.list('shared-checkpoint', owner).length, 0, 'No native merge transaction was started');
  }
  await local.app.close();
  local = undefined;
  const db = new DatabaseSync(join(agentDir, 'local.sqlite'), { readOnly: true });
  db.exec('BEGIN');
  try {
    const records = Object.fromEntries(kinds.map(kind => [kind, db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
      .all(kind, owner).map((r: any) => JSON.parse(r.data))]));
    const afterCleanup = records['subagent-task'].find((task: any) => task.id === taskId);
    await writeFile(join(dir, 'evidence.json'), JSON.stringify({ ...evidence, records, afterCleanup,
      cleanupComplete: true }, null, 2));
    evidenceSaved = true;
  } finally { db.exec('COMMIT'); db.close(); }
  console.log(JSON.stringify({ evidence: join(dir, 'evidence.json'), control, decision, boundary,
    planContinuation, planContinuationCalls, planContinuationBoundary, planHistory,
    resumedChildren: resumedChildren.length, oldAttempt: original.runtimeAttempt.id,
    currentAttempt: current.runtimeAttempt.id, status: current.status, paidCalls: 0 }));
});
