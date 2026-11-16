import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { eventPlanFixture } from './event-plan-fixture.ts';
import { eventPacketPlanAddress } from '../apps/agent/paired-event-evidence.ts';
import { eventPacketDelivery, eventPacketReadArgs, verifyEventWorkflowEvidence,
  eventPlanCalibrationProposal, eventPlanObservationProposal, pendingEventPlanObservations } from '../apps/agent/event-plan-observation.ts';
import { structuredPlanInput, planStepDefinitionHash, planTargetEvidenceMatches, validPlanCompletion,
  planDependenciesReady } from '../apps/agent/structured-plan.ts';
import { goalDigest, requiresExecution } from '../apps/agent/long-horizon.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import type { GoalEvidence, PlanStep, Run } from '../packages/shared/types.ts';
import { eventResultReadFocus } from '../apps/agent/event-result-read-focus.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { executionFocusAllows, executionFocusPayload, claimExecutionFocus, dispatchExecutionFocus } from '../apps/agent/goal-execution-focus.ts';
import { mainActionSnapshot, arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { prepareMainExecutionCandidates, type MainExecutionPreparationInput } from '../apps/agent/main-request-execution-candidates.ts';

async function fixture(t: { after: (fn: () => void) => void }) {
  const f = await eventPlanFixture(), dir = mkdtempSync('/tmp/lm-structured-event-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const service = new WorkflowService(store), ownerId = 'owner', projectId = 'project', sessionId = 'session', runId = 'run';
  const g = service.create(ownerId, sessionId, projectId, '完整游戏持续验证', 'ark', { evidencePolicy: 'artifact' });
  service.begin(ownerId, g.id, runId);
  store.put('run', ownerId, { id: runId, goalId: g.id, projectId, sessionId, status: 'running' } as Run);
  service.checkpoint(ownerId, g.id, runId, { phase: 'start', sourceVersion: f.parent.sourceSha256,
    environmentVersion: goalDigest('env') });
  const scope = { ownerId, projectId, sessionId, runId, goalId: g.id, sourceVersion: f.parent.sourceSha256 };
  const archive = new ToolContextArchive(store), address = eventPacketPlanAddress(f.packet)!;
  const step: PlanStep = { id: 'event', text: '核对原观察', acceptance: '原页交付，不判定对应', status: 'in_progress', ...address };
  const plan = service.plan(ownerId, sessionId, projectId, { steps: [step] });
  const original = archive.save(scope, { id: 'packet', name: 'inspect_playtest_capture',
    arguments: eventPacketReadArgs(address.target.eventPacket) }, {
    content: [{ type: 'text', text: JSON.stringify(f.packet) }], details: {},
  }, false, '2026-11-15T00:00:00Z');
  const reader = archive.reader(scope, new Set([runId]));
  let serial = 0;
  const read = async (offset: number, limit = 4000) => {
    const args = { ref: original.id, view: 'result' as const, offset, limit };
    const result = await reader.execute('read-' + serial, args);
    return archive.save(scope, { id: 'read-' + serial++, name: 'read_tool_result', arguments: args },
      result, false, '2026-11-15T00:00:01Z');
  };
  const readAll = async () => {
    const whole = archive.read(ownerId, projectId, original.id, { view: 'result', limit: 1 });
    for (let offset = 0; offset < whole.totalChars; offset += 4000) await read(offset);
  };
  const host = { store, archive, scope, phaseOnly: true, readOriginal: async () => f.packet,
    assertCurrent: () => {}, producedAfterAmendment: () => {} };
  return { ...f, store, service, scope, archive, original, step, plan, read, readAll, host };
}

test('event action pins four originals and preserves definitions across explanatory languages', async t => {
  const f = await fixture(t), s = f.step;
  assert(structuredPlanInput.safeParse({ objective: '完整游戏', steps: [s] }).success);
  assert.equal(planStepDefinitionHash(s), planStepDefinitionHash({ ...s, text: 'Review observed event', acceptance: 'Full original delivery' }));
  for (const changed of [
    { action: 'assess' }, { action: 'read', target: { path: 'game.js', ...s.target } },
    { target: { ...s.target, scope: 'whole-game' } }, { target: { ...s.target, referenceId: 'foreign' } },
    { target: { ...s.target, sourceVersion: undefined } }, { target: { ...s.target, eventPacket: undefined } },
    { expectedEvidence: [{ ...s.expectedEvidence![0], decision: 'matched' }] },
    { expectedEvidence: [{ ...s.expectedEvidence![0], minScore: 100 }] },
    { expectedEvidence: [{ ...s.expectedEvidence![0], sha256: goalDigest('other') }] },
  ]) assert.equal(structuredPlanInput.safeParse({ objective: '完整游戏', steps: [{ ...s, ...changed }] }).success, false);
  await assert.rejects(verifyEventWorkflowEvidence(f.host, f.packet.inventorySha256), /尚未完整回读/);
  await assert.rejects(verifyEventWorkflowEvidence({ ...f.host, phaseOnly: false }, f.packet.inventorySha256), /完整游戏/);
});

test('only authenticated complete original result pages produce a delivery receipt, preserving every unknown', async t => {
  const f = await fixture(t), ref = f.packet.inventorySha256;
  await f.read(0); assert.equal(eventPacketDelivery(f.store, f.archive, f.scope, ref), undefined);
  await f.readAll();
  const delivery = eventPacketDelivery(f.store, f.archive, f.scope, ref)!; assert(delivery);
  const evidence = await verifyEventWorkflowEvidence(f.host, ref);
  assert.equal(evidence.eventObservation!.eventIdentity, 'unknown');
  assert.equal(evidence.eventObservation!.acceptance, false); assert.equal(evidence.eventObservation!.progressGranted, false);
  assert(planTargetEvidenceMatches(f.step, evidence));
  for (const patch of [
    { sourceVersion: goalDigest('stale') }, { sha256: goalDigest('other') }, { kind: 'motion-assessment' },
    { eventObservation: { ...evidence.eventObservation, semanticSynchronization: 'verified' } },
    { eventObservation: { ...evidence.eventObservation, deliveredChars: 1 } },
  ]) assert.equal(planTargetEvidenceMatches(f.step, { ...evidence, ...patch } as GoalEvidence), false);
  const proof = { ...evidence, environmentVersion: goalDigest('env') };
  const completed = await f.service.planWithVerification(f.scope.ownerId, f.scope.sessionId, f.scope.projectId,
    { steps: [{ ...f.step, status: 'completed' }] }, false, async () => [proof]);
  assert(validPlanCompletion(completed.steps[0]));
  assert.equal(f.service.goal(f.scope.ownerId, f.scope.sessionId)!.runtime!.verifiedEvidence.length, 0);
  assert(planDependenciesReady({ ...f.step, id: 'next', dependsOn: ['event'] }, completed.steps));
  for (const change of [
    (payload: any) => payload.result.details.inspection.end--,
    (payload: any) => payload.result.content[0].text += 'forged',
    (payload: any) => payload.arguments.offset = 3999,
    (payload: any) => payload.isError = true,
  ]) {
    const row = f.store.list<any>('tool-detail', f.scope.ownerId).find(d => d.name === 'read_tool_result' &&
      JSON.parse(f.store.get<any>('tool-payload', d.id, f.scope.ownerId)!.text).arguments.offset === 4000)!;
    const payload = f.store.get<any>('tool-payload', row.id, f.scope.ownerId)!, parsed = JSON.parse(payload.text);
    change(parsed); const changed = JSON.stringify(parsed);
    f.store.put('tool-payload', f.scope.ownerId, { ...payload, text: changed });
    f.store.put('tool-detail', f.scope.ownerId, { ...row, sha256: goalDigest(changed) });
    assert.equal(eventPacketDelivery(f.store, f.archive, f.scope, ref), undefined);
    f.store.put('tool-payload', f.scope.ownerId, payload); f.store.put('tool-detail', f.scope.ownerId, row);
  }
});

test('unknown original re-read and source drift retain the previous phase; stale observations do not reopen a loop', async t => {
  const f = await fixture(t), ref = f.packet.inventorySha256;
  await f.readAll();
  for (let n = 0; n < 8; n++) f.service.checkpoint(f.scope.ownerId, f.scope.goalId, f.scope.runId, {
    phase: 'tool', sourceVersion: f.scope.sourceVersion, environmentVersion: goalDigest('env'),
    operation: { name: 'read_file', argsSha256: goalDigest('read' + n), resultSha256: goalDigest('result' + n), succeeded: true },
  });
  const goal = f.service.goal(f.scope.ownerId, f.scope.sessionId)!; assert(requiresExecution(goal.runtime));
  const pending = pendingEventPlanObservations(f.store, f.archive, f.scope.ownerId, goal, f.plan);
  assert.deepEqual([...pending], [ref]);
  const raw = { steps: [{ ...f.step, status: 'completed' as const, text: 'Another explanation' }] };
  assert(eventPlanCalibrationProposal(raw, f.plan, goal, pending));
  assert(f.service.guard(f.scope.ownerId, goal.id, { name: 'update_plan', args: raw, argsSha256: goalDigest(raw) }).allowed);
  assert.equal(eventPlanCalibrationProposal({ steps: [{ ...f.step, text: '修复和试玩' }] }, f.plan, goal, pending), false);
  assert.equal(eventPlanCalibrationProposal({ steps: [{ ...raw.steps[0], target: { ...f.step.target, sourceVersion: goalDigest('old') } }] },
    f.plan, goal, pending), false);
  const before = f.service.view(f.scope.ownerId, f.scope.sessionId).plan;
  await assert.rejects(f.service.planWithVerification(f.scope.ownerId, f.scope.sessionId, f.scope.projectId, raw, false,
    async () => [await verifyEventWorkflowEvidence({ ...f.host, readOriginal: async () => ({ ...f.packet, status: 'unavailable' }) }, ref)]));
  assert.deepEqual(f.service.view(f.scope.ownerId, f.scope.sessionId).plan, before);
  await assert.rejects(verifyEventWorkflowEvidence({ ...f.host, assertCurrent: () => { throw Error('source changed'); } }, ref), /source changed/);
  assert.equal(pendingEventPlanObservations(f.store, f.archive, f.scope.ownerId,
    { ...goal, runtime: { ...goal.runtime!, sourceVersion: goalDigest('other') } }, f.plan).size, 0);
  const evidence = await verifyEventWorkflowEvidence(f.host, ref);
  const done = await f.service.planWithVerification(f.scope.ownerId, f.scope.sessionId, f.scope.projectId, raw, false,
    async () => [{ ...evidence, environmentVersion: goalDigest('env') }]);
  assert.equal(pendingEventPlanObservations(f.store, f.archive, f.scope.ownerId, goal, done).size, 0);
});

async function candidateFixture(t: { after: (fn: () => void) => void }) {
  const f = await fixture(t), { scope } = f;
  const backendSha256 = goalDigest('backend'), window = { startSeconds: 0, durationSeconds: 1, fps: 5 };
  const key = { version: 'video-observation-v1', ownerId: scope.ownerId, backendSha256,
    projectId: scope.projectId, sessionId: scope.sessionId, mode: 'playtest', sourceVersion: scope.sourceVersion,
    originalSha256: f.parent.containerSha256, parentManifestSha256: f.parent.parentManifestSha256,
    playtestId: f.parent.playtestId, clipId: f.parent.videoClipId,
    referenceId: f.reference.id, referenceVersion: f.reference.sourceSha256, referenceWindow: window, window };
  const id = goalDigest(key);
  const manifest = (id: 'actual-video' | 'reference-video') => ({ id, kind: 'video', sha256: goalDigest(id), bytes: 200,
    seconds: 0, durationSeconds: 1, video: { codec: 'h264', width: 320, height: 240,
      frameCount: 30, modelSamplingFps: 5, timelineSha256: goalDigest('timeline'), audioCaptured: false } });
  const video = videoObservationIntentSchema.parse({ ...key, id, requestId: 'video-observation:' + id,
    purpose: 'vision', runId: scope.runId, jobId: f.selection.video.jobId,
    inputSha256: f.packet.observations.actualVideo.inputSha256,
    windowManifestSha256: goalDigest('window'), referenceWindowManifestSha256: goalDigest('reference window'),
    expectedManifest: [manifest('actual-video'), manifest('reference-video')] });
  f.store.put('video-observation-intent', scope.ownerId, video);
  const audio = { id: goalDigest('audio intent'), jobId: f.selection.audio.jobId, ownerId: scope.ownerId,
    projectId: scope.projectId, sessionId: scope.sessionId, runId: scope.runId,
    sourceVersion: scope.sourceVersion, audio: { playtestId: f.parent.playtestId, clipId: 'audio-0' },
    reference: { referenceId: f.reference.id, sample: { sourceSha256: f.reference.sourceSha256 } } };
  f.store.put('playtest-audio-observation-intent', scope.ownerId, audio);
  f.store.put('playtest', scope.ownerId, { id: f.parent.playtestId, projectId: scope.projectId, sessionId: scope.sessionId,
    runId: scope.runId, status: 'passed', endedAt: '2026-11-15T00:00:00Z', sourceSha256: scope.sourceVersion });
  const goal = f.service.goal(scope.ownerId, scope.sessionId)!;
  const input = { store: f.store, ...scope, backendSha256, goal, plan: f.plan, runIds: new Set([scope.runId]),
    references: [{ id: f.reference.id, projectId: scope.projectId, status: 'ready' as const, sha256: f.reference.sourceSha256 }] };
  return { ...f, backendSha256, window, video, audio, goal, input };
}

test('event candidate pins original records, survives prose changes and cannot replay its claim', async t => {
  const f = await candidateFixture(t), { scope, window, audio, goal, input } = f;
  const prepared = eventResultReadFocus(input), a = prepared.focus!; assert(a, prepared.reasons.join(','));
  const b = eventResultReadFocus({ ...input, plan: { ...f.plan, revision: f.plan.revision + 1,
    steps: [{ ...f.step, text: 'Observe reference response', acceptance: 'All original pages delivered' }] } }).focus!;
  assert.equal(a.key, b.key); assert.deepEqual(a.eventRead, b.eventRead);
  const wire = executionFocusPayload({ messages: [{ role: 'system', content: a.text }],
    tools: [{ type: 'function', function: { name: 'inspect_playtest_capture' } }], tool_choice: 'auto' }, a)!;
  assert.equal(wire.tools[0].function.parameters.properties.eventEvidence.type, 'object');
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'inspect_playtest_capture' } });
  assert(executionFocusAllows(a, 'inspect_playtest_capture', eventPacketReadArgs(a.eventRead!.packet)));
  assert(executionFocusAllows(a, 'inspect_playtest_capture', JSON.parse(JSON.stringify(eventPacketReadArgs(a.eventRead!.packet)))));
  assert.equal(executionFocusAllows(a, 'inspect_playtest_capture', {}), false);
  assert.equal(executionFocusAllows(a, 'inspect_playtest_capture', { ...eventPacketReadArgs(a.eventRead!.packet), videoWindow: window }), false);
  const arbitrationScope = { runId: scope.runId, goal: { id: goal.id, status: goal.status, currentRunId: scope.runId,
    contractHash: goal.contractHash, sourceVersion: scope.sourceVersion, environmentVersion: goal.runtime!.environmentVersion },
    planRevision: f.plan.revision, needsPlanRefresh: false, rebasePlanReady: false, failureNeedsPlanRefresh: false,
    dispositionWork: false, planIntent: { stepId: f.step.id, origin: 'structured' as const, action: f.step.action, target: f.step.target },
    handoffClaimed: () => false, executionClaimed: () => false };
  const decision = arbitrateMainActions(mainActionSnapshot({ execution: a }, arbitrationScope));
  assert.equal(decision.selected!.kind, 'execution');
  assert.deepEqual(arbitrateMainActions(JSON.parse(JSON.stringify(decision.snapshot))), decision);
  const stale = arbitrateMainActions(mainActionSnapshot({ execution: a }, { ...arbitrationScope,
    goal: { ...arbitrationScope.goal, environmentVersion: goalDigest('changed') } }));
  assert(stale.candidates.find(c => c.kind === 'execution')!.reasons.includes('environment-version-changed'));
  assert(claimExecutionFocus(f.store, scope.ownerId, scope.runId, a));
  dispatchExecutionFocus(f.store, scope.ownerId, scope.runId, a.key);
  assert.equal(claimExecutionFocus(f.store, scope.ownerId, scope.runId, b), false);
  for (const change of [
    { sourceVersion: goalDigest('other') },
    { backendSha256: goalDigest('other') },
    { references: [{ ...input.references[0], sha256: goalDigest('other') }] },
    { runIds: new Set<string>() },
    { plan: { ...f.plan, steps: [{ ...f.step, dependsOn: ['missing'] }] } },
    { plan: { ...f.plan, steps: [{ ...f.step, target: { ...f.step.target,
      eventPacket: { ...f.step.target!.eventPacket!, eventEvidence: { ...f.selection,
        video: { ...f.selection.video, actualObservationIndex: 1, referenceObservationIndex: 2 } } } } }] } },
  ]) assert.equal(eventResultReadFocus({ ...input, ...change }).focus, undefined);
  f.store.put('playtest-audio-observation-intent', scope.ownerId, { ...audio, sessionId: 'foreign' });
  assert.equal(eventResultReadFocus(input).focus, undefined);
});

test('fresh original admission preserves all previous work and cannot renew a dispatched original', async t => {
  const f = await candidateFixture(t), { scope } = f;
  const focus = eventResultReadFocus(f.input).focus!;
  const previous = f.service.plan(scope.ownerId, scope.sessionId, scope.projectId, { steps: [
    { id: 'implementation', text: '继续完整实现', acceptance: '当前源码修改有依据', status: 'pending',
      action: 'edit', target: { path: 'game.js' }, expectedEvidence: [{ kind: 'file', ref: 'game.js' }] },
    { id: 'playback', text: '检查整局', acceptance: '原输入覆盖全部阶段', status: 'pending',
      action: 'playtest', target: { engine: 'browser' }, expectedEvidence: [{ kind: 'playtest' }],
      dependsOn: ['implementation'] },
  ] });
  for (let n = 0; n < 8; n++) f.service.checkpoint(scope.ownerId, scope.goalId, scope.runId, {
    phase: 'tool', sourceVersion: scope.sourceVersion, environmentVersion: goalDigest('env'),
    operation: { name: 'read_file', argsSha256: goalDigest('prior-read' + n),
      resultSha256: goalDigest('prior-result' + n), succeeded: true },
  });
  const goal = f.service.goal(scope.ownerId, scope.sessionId)!; assert(requiresExecution(goal.runtime));
  const raw = { steps: [...previous.steps, f.step] };
  const admit = (value: unknown, current = goal) =>
    eventPlanObservationProposal(f.store, scope.ownerId, value, previous, current);
  const before = f.service.view(scope.ownerId, scope.sessionId).plan;
  const runtime = structuredClone(goal.runtime);
  assert(admit(raw));
  assert(admit({ steps: [...previous.steps.map(s => ({ ...s, text: 'Another explanation', acceptance: 'Same work' })),
    { ...f.step, text: 'Observe the original event', acceptance: 'Original pages only' }] }));
  assert(f.service.guard(scope.ownerId, goal.id, { name: 'update_plan', args: raw, argsSha256: goalDigest(raw) }).allowed);
  assert(f.service.projectTools(scope.ownerId, scope.sessionId, [{ name: 'update_plan' }]).length);
  for (const steps of [
    [f.step],
    [...previous.steps.slice(1), f.step],
    [...previous.steps, { ...f.step, status: 'pending' as const }],
    [{ ...previous.steps[0], target: { path: 'other.js' } }, previous.steps[1], f.step],
    [{ ...previous.steps[0], expectedEvidence: [{ kind: 'file', ref: 'other.js' }] }, previous.steps[1], f.step],
    [previous.steps[0], { ...previous.steps[1], dependsOn: [] }, f.step],
    [...previous.steps, { ...f.step, target: { ...f.step.target, sourceVersion: goalDigest('old') } }],
    [...previous.steps, { ...f.step, target: { ...f.step.target, eventPacket: {
      ...f.step.target!.eventPacket!, eventEvidence: { ...f.selection, video: {
        ...f.selection.video, actualObservationIndex: 1 } } } } }],
  ]) {
    assert.equal(admit({ steps }), false);
    assert.equal(f.service.guard(scope.ownerId, goal.id,
      { name: 'update_plan', args: { steps }, argsSha256: goalDigest(steps) }).allowed, false);
  }
  assert.equal(admit(raw, { ...goal, runtime: { ...goal.runtime!, sourceVersion: goalDigest('drift') } }), false);
  assert.deepEqual(f.service.view(scope.ownerId, scope.sessionId).plan, before);
  assert.deepEqual(f.service.goal(scope.ownerId, scope.sessionId)!.runtime, runtime);
  assert(claimExecutionFocus(f.store, scope.ownerId, scope.runId, focus));
  dispatchExecutionFocus(f.store, scope.ownerId, scope.runId, focus.key);
  assert.equal(admit(raw), false);
  assert.equal(admit({ steps: [...previous.steps, { ...f.step, id: 'renamed', text: 'Read again' }] }), false);
  assert.equal(f.service.projectTools(scope.ownerId, scope.sessionId, [{ name: 'update_plan' }]).length, 0);
});

test('authored contract prerequisite cannot hide sealed original reads but every other blocker and permission remains', async t => {
  const f = await candidateFixture(t), { scope } = f;
  const calls: NonNullable<Parameters<WorkflowService['guard']>[2]>[] = [];
  const input: MainExecutionPreparationInput = {
    store: f.store, ...scope, engine: 'Web', backendSha256: f.backendSha256,
    source: { sha256: scope.sourceVersion, files: [], totalBytes: 0, excluded: [], excludedCount: 0 },
    focusAllowed: false, blockers: ['contract-prerequisite-required'], assetPrepared: false, integrationPrepared: false,
    collaborationGoal: f.goal, runIds: f.input.runIds, references: f.input.references as MainExecutionPreparationInput['references'],
    tools: ['inspect_playtest_capture'],
    plugins: [{ installed: true, enabled: true, tools: ['inspect_playtest_capture'] }] as any,
    workflows: { goal: () => f.goal, executionFocusReview: () => undefined,
      guard: (_owner: string, _goal: string, operation: Parameters<WorkflowService['guard']>[2]) => {
        calls.push(operation!); return { allowed: true };
      } } as any,
    collaboration: { leases: { list: () => [] } } as any,
    playtests: { goalPlaytests: () => [], firstPlaytestPreview: () => undefined, addedMediaSincePlaytest: () => undefined },
    workingSet: { scope, recentMain: [], maxBytes: 16000 },
    contractInUse: () => false, observeMainFiles: () => undefined,
  };
  const record = (result: ReturnType<typeof prepareMainExecutionCandidates>) =>
    result.records.find(r => r.facts.operation === 'event-result-read')!;
  const ready = prepareMainExecutionCandidates(input);
  assert.deepEqual(ready.execution?.tools, ['inspect_playtest_capture']);
  assert.equal(record(ready).facts.disposition, 'selected');
  assert.deepEqual(calls, [{ name: 'inspect_playtest_capture',
    args: eventPacketReadArgs(f.step.target!.eventPacket!), argsSha256: goalDigest(eventPacketReadArgs(f.step.target!.eventPacket!)),
    affectedPaths: undefined }]);
  assert(ready.records.filter(r => r.facts.operation !== 'event-result-read')
    .every(r => r.reasons.includes('contract-prerequisite-required')));
  const check = (changes: Partial<MainExecutionPreparationInput>, reason: string) => {
    const before = calls.length, result = prepareMainExecutionCandidates({ ...input, ...changes });
    assert.equal(result.execution, changes.execution);
    assert(record(result).reasons.includes(reason), JSON.stringify(record(result)));
    assert.equal(calls.length, before);
  };
  for (const reason of ['plan-refresh-required', 'permission-pending', 'failure-recovery-required'])
    check({ blockers: ['contract-prerequisite-required', reason] }, reason);
  check({ blockers: [] }, 'execution-focus-not-allowed');
  check({ source: undefined }, 'source-snapshot-missing');
  check({ assetPrepared: true }, 'asset-candidate-prepared');
  check({ integrationPrepared: true }, 'integration-candidate-prepared');
  check({ tools: [] }, 'event-result-tool-unavailable');
  check({ plugins: [] }, 'event-result-tool-unavailable');
  check({ plugins: [{ installed: true, enabled: false, tools: ['inspect_playtest_capture'] }] as any },
    'event-result-tool-unavailable');
  check({ execution: ready.execution }, 'earlier-execution-candidate-prepared');
  const denied = prepareMainExecutionCandidates({ ...input, workflows: {
    ...input.workflows, guard: () => ({ allowed: false }) } as any });
  assert.equal(denied.execution, undefined);
  assert(record(denied).reasons.includes('event-result-guard-rejected'));
  assert.equal(f.store.list('goal-execution-focus', scope.ownerId).length, 0);
  assert.equal(f.store.list('perception-job', scope.ownerId).length, 0);
});
