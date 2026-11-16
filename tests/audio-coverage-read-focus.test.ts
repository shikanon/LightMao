import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { audioCoverageReadFocus, audioCoverageReadArgs } from '../apps/agent/audio-coverage-read-focus.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { claimExecutionFocus, dispatchExecutionFocus, executionFocusAllows,
  executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';
import { mainActionSnapshot, arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { mainPreflightTools } from '../apps/agent/main-preflight-focus.ts';
import { prepareMainExecutionCandidates, type MainExecutionPreparationInput } from '../apps/agent/main-request-execution-candidates.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync('/tmp/lm-audio-coverage-focus-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const scope = { ownerId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID() };
  const goal = { id: randomUUID(), ...scope, status: 'active', currentRunId: scope.runId,
    contractHash: sha('contract'), evidencePolicy: 'artifact',
    runtime: { sourceVersion: sha('project-source'), environmentVersion: sha('environment') } } as unknown as AgentGoal;
  const reference = { id: randomUUID(), projectId: scope.projectId, status: 'ready' as const,
    sha256: sha('original-mp4'), hasAudio: true, audios: [] };
  const step: PlanStep = { id: 'audio', action: 'assess', status: 'in_progress', text: '取得实际音轨缺口',
    acceptance: '完整原片音轨经宿主核验', target: { kind: 'audio', scope: 'whole-game',
      sourceVersion: goal.runtime!.sourceVersion, referenceId: reference.id, referenceVersion: reference.sha256 },
    expectedEvidence: [{ kind: 'audio-assessment' }] };
  const save = (steps: PlanStep[] = [step], revision = 3) => store.put('agent-plan', scope.ownerId,
    { id: scope.sessionId, projectId: scope.projectId, sessionId: scope.sessionId, goalId: goal.id,
      contractHash: goal.contractHash, revision, steps } as AgentPlan);
  store.put('run', scope.ownerId, { id: scope.runId, projectId: scope.projectId, sessionId: scope.sessionId,
    goalId: goal.id, workMode: 'goal', status: 'running' } as Run);
  save();
  const o = { ...scope, store, sourceVersion: goal.runtime!.sourceVersion!, goal,
    plan: store.get<AgentPlan>('agent-plan', scope.sessionId, scope.ownerId),
    runIds: new Set([scope.runId]), references: [reference] };
  const focus = (changes: Partial<Parameters<typeof audioCoverageReadFocus>[0]> = {}) =>
    audioCoverageReadFocus({ ...o, plan: store.get('agent-plan', scope.sessionId, scope.ownerId), ...changes });
  const input: MainExecutionPreparationInput = {
    ...scope, store, engine: 'Web', source: { files: [], sha256: o.sourceVersion, totalBytes: 0, excluded: [], excludedCount: 0 },
    focusAllowed: true, blockers: [], assetPrepared: false, integrationPrepared: false,
    collaborationGoal: goal, workflows: { goal: () => goal, executionFocusReview: () => undefined,
      guard: () => ({ allowed: true }) } as any, collaboration: { leases: { list: () => [] } } as any,
    tools: ['list_references'], plugins: [{ installed: true, enabled: true, tools: ['list_references'] }] as any,
    references: [reference] as any, playtests: { goalPlaytests: () => [] } as any, runIds: o.runIds,
    workingSet: { scope, recentMain: [], maxBytes: 6000 }, contractInUse: () => false, observeMainFiles: () => undefined,
  };
  const prepare = (changes: Partial<MainExecutionPreparationInput> = {}) =>
    prepareMainExecutionCandidates({ ...input, ...changes });
  return { scope, store, goal, reference, step, o, focus, save, input, prepare };
}

test('empty audio inventory schedules one fixed coverage read with prose-independent identity and no writes', t => {
  const f = fixture(t), snapshot = () => JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all());
  const before = snapshot(), a = f.focus(); assert(a.focus); assert.deepEqual(a.reasons, []);
  assert.equal(snapshot(), before);
  f.save([{ ...f.step, text: '修复/试玩/创建均只是说明', acceptance: 'English explanation of the same requirement' }], 4);
  const b = f.focus().focus!;
  assert.equal(b.key, a.focus.key); assert.equal(b.audioCoverageRead!.definitionHash, a.focus.audioCoverageRead!.definitionHash);
  const result = f.prepare(); assert.equal(result.execution?.key, b.key);
  assert.equal(result.records.find(r => r.facts.operation === 'audio-coverage-read')!.facts.disposition, 'selected');
  assert.equal(result.records.find(r => r.facts.operation === 'browser-replay')!.facts.disposition, 'deferred');
  const wire = executionFocusPayload({ messages: [{ role: 'system', content: b.text }],
    tools: [{ type: 'function', function: { name: 'list_references', parameters: { type: 'object' } } }] }, b)!;
  const args = audioCoverageReadArgs(f.reference.id);
  assert.deepEqual(wire.tools[0].function.parameters.required, Object.keys(args));
  for (const [key, value] of Object.entries(args))
    assert.deepEqual(wire.tools[0].function.parameters.properties[key].enum, [value]);
  assert(executionFocusAllows(b, 'list_references', args));
  for (const changed of [{ ...args, offset: 16 }, { ...args, referenceId: randomUUID() },
    { ...args, audioObservation: { jobId: randomUUID() } }, { view: args.view, referenceId: args.referenceId }])
    assert.equal(executionFocusAllows(b, 'list_references', changed), false);
  const messages: any[] = [{ role: 'system', content: b.text, timestamp: 1,
    toolsAdded: [{ name: 'list_references', description: 'native', parameters: { type: 'object' } }] }];
  assert.deepEqual(mainPreflightTools(messages, { execution: b })[0].parameters, wire.tools[0].function.parameters);
  assert(claimExecutionFocus(f.store, f.scope.ownerId, f.scope.runId, b));
  dispatchExecutionFocus(f.store, f.scope.ownerId, f.scope.runId, b.key);
  f.save([{ ...f.step, id: 'renamed', text: '重新解释同一阶段' }], 5);
  const repeat = f.prepare();
  assert.equal(repeat.execution, undefined);
  assert(repeat.records.find(r => r.facts.operation === 'audio-coverage-read')!.reasons.includes('claim-already-recorded'));
  assert.equal(f.store.get<AgentPlan>('agent-plan', f.scope.sessionId, f.scope.ownerId)!.steps[0].completion, undefined);
});

test('audio coverage preserves dependency, source, selected track and authorization boundaries', t => {
  const f = fixture(t);
  const missing = (changes: Partial<Parameters<typeof f.focus>[0]>, reason: string) =>
    assert.deepEqual(f.focus(changes).reasons, [reason]);
  f.save([{ ...f.step, target: { ...f.step.target, sourceVersion: undefined } }]);
  missing({}, 'audio-plan-source-mismatch');
  f.save([{ ...f.step, target: { ...f.step.target, referenceVersion: undefined } }]);
  missing({}, 'audio-plan-reference-pins-missing');
  f.save([{ ...f.step, target: { ...f.step.target, scope: 'frames' } }]);
  missing({}, 'audio-plan-step-invalid');
  f.save();
  missing({ references: [] }, 'audio-reference-version-mismatch');
  missing({ references: [{ ...f.reference, sha256: sha('changed') }] }, 'audio-reference-version-mismatch');
  missing({ references: [{ ...f.reference, hasAudio: false }] }, 'audio-reference-track-missing');
  missing({ goal: { ...f.goal, currentRunId: randomUUID() } }, 'current-plan-binding-missing');
  const dependency: PlanStep = { id: 'dep', action: 'read', target: { path: 'game.js' },
    text: '真实原文件', acceptance: '真实原文件', status: 'completed', expectedEvidence: [{ kind: 'file', ref: 'game.js' }] };
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  assert(f.focus().reasons.includes('audio-plan-dependency-incomplete'));
  dependency.completion = { at: '2026-11-15T00:00:00Z', definitionHash: planStepDefinitionHash(dependency),
    evidence: [{ kind: 'file', ref: 'game.js', sha256: sha('file'), summary: 'native file receipt' }] };
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  assert.equal(f.focus().focus, undefined, 'unbound historical receipt cannot release current audio');
  Object.assign(dependency.completion, { goalId: f.goal.id, contractHash: f.goal.contractHash,
    sourceVersion: f.goal.runtime!.sourceVersion, environmentVersion: f.goal.runtime!.environmentVersion });
  Object.assign(dependency.completion.evidence[0], { sourceVersion: f.goal.runtime!.sourceVersion,
    environmentVersion: f.goal.runtime!.environmentVersion });
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]); assert(f.focus().focus);
  f.save();
  for (const [changes, reason] of [
    [{ tools: [] }, 'audio-coverage-tool-unavailable'],
    [{ plugins: [] }, 'audio-coverage-tool-unavailable'],
    [{ workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } }, 'audio-coverage-guard-rejected'],
    [{ focusAllowed: false, blockers: ['contract-prerequisite-required'] }, 'contract-prerequisite-required'],
    [{ focusAllowed: false, blockers: ['effects-pending'] }, 'effects-pending'],
    [{ integrationPrepared: true }, 'integration-candidate-prepared'],
  ] as [Partial<MainExecutionPreparationInput>, string][]) {
    const result = f.prepare(changes); assert.equal(result.execution, undefined);
    assert(result.records.find(r => r.facts.operation === 'audio-coverage-read')!.reasons.includes(reason));
  }
});

test('coverage status pages and repeated GETs cannot reset claims; newly observed original audio state can', t => {
  const f = fixture(t), first = f.focus().focus!;
  const receipt = { id: 'playtest-audio-observation:' + sha('intent'), jobId: randomUUID(),
    projectId: f.scope.projectId, sessionId: f.scope.sessionId, runId: f.scope.runId,
    referenceId: f.reference.id, referenceSha256: f.reference.sha256, sourceSha256: sha('native-playable-source'),
    inputSha256: sha('submitted-two-wavs'), playtestId: randomUUID() };
  f.store.put('audio-assessment', f.scope.ownerId, receipt);
  const withOriginal = f.focus().focus!; assert.notEqual(withOriginal.key, first.key);
  f.store.put('audio-coverage-status', f.scope.ownerId, { id: sha('status'), completeRecordedAudio: true });
  assert.equal(f.focus().focus!.key, withOriginal.key);
  const archive = new ToolContextArchive(f.store);
  const observe = (status: string) => {
    const job = { id: receipt.jobId, projectId: receipt.projectId, sessionId: receipt.sessionId,
      runId: receipt.runId, requestId: receipt.id, inputSha256: receipt.inputSha256,
      sourceVersion: receipt.sourceSha256, referenceVersion: receipt.referenceSha256, status,
      ...(status === 'completed' ? { outputSha256: sha('original-output') } : {}) };
    return archive.save(f.scope, { id: randomUUID(), name: 'get_perception_result', arguments: { jobId: job.id } },
      { content: [{ type: 'text', text: JSON.stringify(job) }], details: {} }, false, new Date().toISOString());
  };
  observe('unknown');
  const unknown = f.focus().focus!; assert.notEqual(unknown.key, withOriginal.key);
  observe('unknown'); assert.equal(f.focus().focus!.key, unknown.key);
  observe('completed');
  const completed = f.focus().focus!; assert.notEqual(completed.key, unknown.key);
  observe('completed'); assert.equal(f.focus().focus!.key, completed.key);
  f.store.put('audio-assessment', f.scope.ownerId, { ...receipt, id: 'unrelated', sessionId: randomUUID() });
  assert.equal(f.focus().focus!.key, completed.key);
  assert.equal(f.store.get<AgentPlan>('agent-plan', f.scope.sessionId, f.scope.ownerId)!.steps[0].status, 'in_progress');
});

test('audio arbitration replays chosen/deferred reasons and withdraws changed structural targets', t => {
  const f = fixture(t), focus = f.focus().focus!;
  const scope = { runId: f.scope.runId, goal: { id: f.goal.id, status: 'active', currentRunId: f.scope.runId,
    contractHash: f.goal.contractHash, sourceVersion: f.o.sourceVersion, environmentVersion: f.goal.runtime!.environmentVersion },
    planRevision: 3, needsPlanRefresh: false, rebasePlanReady: false, failureNeedsPlanRefresh: false,
    dispositionWork: false, dependenciesReady: true,
    planIntent: { stepId: f.step.id, origin: 'structured' as const, action: f.step.action, target: f.step.target },
    handoffClaimed: () => false, executionClaimed: () => false };
  const original = arbitrateMainActions(mainActionSnapshot({ execution: focus }, scope));
  assert.equal(original.selected?.key, focus.key);
  assert.deepEqual(arbitrateMainActions(JSON.parse(JSON.stringify(original.snapshot))), original);
  const changed = arbitrateMainActions(mainActionSnapshot({ execution: focus }, { ...scope,
    planIntent: { ...scope.planIntent, action: 'playtest' } }));
  assert(changed.candidates.find(c => c.kind === 'execution')!.reasons.includes('audio-plan-target-changed'));
  const environment = arbitrateMainActions(mainActionSnapshot({ execution: focus }, { ...scope,
    goal: { ...scope.goal, environmentVersion: sha('changed') } }));
  assert(environment.candidates.find(c => c.kind === 'execution')!.reasons.includes('environment-version-changed'));
});
