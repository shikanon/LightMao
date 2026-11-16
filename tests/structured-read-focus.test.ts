import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';
import type { GoalCheckpoint, GoalReadCoverage } from '../packages/shared/long-horizon.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { structuredReadFocus, structuredReadCurrent } from '../apps/agent/structured-read-focus.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { mainActionSnapshot, arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { prepareMainExecutionCandidates } from '../apps/agent/main-request-execution-candidates.ts';
import { claimExecutionFocus, dispatchExecutionFocus, hasExecutionFocus,
  executionFocusPayload, executionFocusReadArguments, executionFocusAllows } from '../apps/agent/goal-execution-focus.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function fixture() {
  const path = 'game.js', contents = '汉字🙂'.repeat(2300);
  const files = [{ path, sha256: sha(contents), bytes: Buffer.byteLength(contents) }];
  const source = { files, totalBytes: files[0].bytes, sha256: goalDigest(files), excluded: [], excludedCount: 0 };
  const step: PlanStep = { id: 'inspect', text: '建立原文件依据', acceptance: '完整实际回读',
    status: 'in_progress', action: 'read', target: { path }, expectedEvidence: [{ kind: 'file', ref: path }] };
  const goal = { id: 'goal', projectId: 'project', sessionId: 'session', currentRunId: 'run',
    status: 'active', contractHash: sha('contract'), checkpointCount: 1, runtime: {
      checkpointId: 'checkpoint', sourceVersion: source.sha256, environmentVersion: sha('env'),
      action: 'continue', readCoverage: [], verifiedEvidence: [], activeErrors: [], findings: [],
    } } as unknown as AgentGoal;
  const plan = { id: 'session', goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
    contractHash: goal.contractHash, revision: 3, steps: [step] } as AgentPlan;
  const input = { projectId: 'project', sessionId: 'session', runId: 'run', goal, plan, source,
    checkpoint: undefined as GoalCheckpoint | undefined };
  const seal = (coverage: GoalReadCoverage[] = []) => {
    goal.runtime!.readCoverage = coverage;
    const body = { id: goal.runtime!.checkpointId, goalId: goal.id, projectId: goal.projectId,
      sessionId: goal.sessionId, runId: 'run', sequence: goal.checkpointCount!, at: '2026-11-15T00:00:00Z',
      contractHash: goal.contractHash!, input: { phase: 'start' as const,
        sourceVersion: source.sha256, environmentVersion: goal.runtime!.environmentVersion },
      runtime: structuredClone(goal.runtime!) };
    input.checkpoint = { ...body, sha256: goalDigest(body) };
    return input.checkpoint;
  };
  const covered = (ranges: [number, number][], totalChars = contents.length) => ({
    path, fileSha256: files[0].sha256, totalChars, ranges, archiveRefs: ['actual-archive'],
  });
  seal();
  return { input, source, goal, plan, step, contents, seal, covered, focus: () => structuredReadFocus(input) };
}
test('current structured read chooses bounded UTF-16 gaps and stops for separate calibration', () => {
  const f = fixture();
  assert.notEqual(f.source.files[0].bytes, f.contents.length);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 0, limit: 4000 });
  f.seal([f.covered([[0, 4000]])]);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 4000, limit: 4000 });
  f.seal([f.covered([[1000, 2000], [4000, 6000]])]);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 0, limit: 1000 });
  f.seal([f.covered([[0, 2000], [4000, 6000]])]);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 2000, limit: 2000 });
  f.seal([f.covered([[0, 8000]])]);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 8000, limit: 1200 });
  f.seal([f.covered([[0, f.contents.length]])]);
  assert.deepEqual(f.focus().reasons, ['structured-read-covered-awaits-calibration']);
  assert.equal(f.step.status, 'in_progress'); assert.equal(f.step.completion, undefined);
});
test('empty files require an actual original inspection and old SHA coverage cannot skip it', () => {
  const f = fixture(), oldCoverage = f.covered([[0, f.contents.length]]);
  f.source.files[0] = { path: 'game.js', sha256: sha(''), bytes: 0 };
  f.source.sha256 = goalDigest(f.source.files); f.goal.runtime!.sourceVersion = f.source.sha256;
  f.seal([oldCoverage]);
  assert.deepEqual(f.focus().focus?.read, { path: 'game.js', offset: 0, limit: 4000 });
  f.seal([f.covered([], 0)]);
  assert.deepEqual(f.focus().reasons, ['structured-read-covered-awaits-calibration']);
});
test('missing, foreign, tampered and mutable-only checkpoint facts cannot release reads', () => {
  const f = fixture(), original = structuredClone(f.input.checkpoint!);
  f.input.checkpoint = undefined;
  assert.deepEqual(f.focus().reasons, ['structured-read-checkpoint-binding-mismatch']);
  for (const [field, value] of Object.entries({ runId: 'other', projectId: 'other', sequence: 9, contractHash: sha('other') })) {
    f.input.checkpoint = { ...original, [field]: value };
    assert.deepEqual(f.focus().reasons, ['structured-read-checkpoint-binding-mismatch']);
  }
  f.input.checkpoint = { ...original, sha256: sha('tampered') };
  assert.deepEqual(f.focus().reasons, ['structured-read-checkpoint-hash-mismatch']);
  f.input.checkpoint = original; f.goal.runtime!.readCoverage = [f.covered([[0, 4000]])];
  assert.deepEqual(f.focus().reasons, ['structured-read-checkpoint-runtime-mismatch']);
  for (const ranges of [[[0, 5000], [4000, 6000]], [[0, 4000], [4000, 6000]], [[0, 99999]], [[4000, 0]]]) {
    f.seal([f.covered(ranges as [number, number][])]);
    assert.deepEqual(f.focus().reasons, ['structured-read-coverage-invalid']);
  }
  f.seal([f.covered([[0, 4000]]), f.covered([[0, 4000]])]);
  assert.deepEqual(f.focus().reasons, ['structured-read-coverage-invalid']);
});
test('structured dependencies and pinned targets retain exact mismatch reasons', () => {
  const f = fixture();
  f.step.target!.sourceVersion = sha('old');
  assert.deepEqual(f.focus().reasons, ['structured-read-source-pin-mismatch']);
  delete f.step.target!.sourceVersion;
  f.step.expectedEvidence![0].sha256 = sha('old file');
  assert.deepEqual(f.focus().reasons, ['structured-read-file-pin-mismatch']);
  delete f.step.expectedEvidence![0].sha256;
  const dep = { ...f.step, id: 'prerequisite', status: 'completed' as const };
  dep.completion = { definitionHash: planStepDefinitionHash(dep), at: '2026-11-15T00:00:00Z',
    goalId: f.goal.id, contractHash: f.goal.contractHash, sourceVersion: sha('old source'),
    environmentVersion: f.goal.runtime!.environmentVersion, evidence: [{ kind: 'file', ref: 'game.js',
      sha256: f.source.files[0].sha256, sourceVersion: sha('old source'),
      environmentVersion: f.goal.runtime!.environmentVersion, summary: 'historical' }] };
  f.plan.steps.push(dep); f.step.dependsOn = ['prerequisite'];
  const result = f.focus();
  assert(result.reasons.includes('dependency:prerequisite:completion-sourceVersion-mismatch'));
  assert.equal(result.focus, undefined);
});
test('prose, IDs, revisions and repeated receipts cannot mint read claims; final binding still detects changes', t => {
  const f = fixture(), first = f.focus().focus!;
  const dir = mkdtempSync('/tmp/lm-structured-read-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.put('run', 'owner', { id: 'run', status: 'running' } as Run);
  assert(claimExecutionFocus(store, 'owner', 'run', first));
  dispatchExecutionFocus(store, 'owner', 'run', first.key);
  f.step.id = 'renamed'; f.step.text = '修复 试玩 read 随意措辞'; f.step.acceptance = '另一种说明'; f.plan.revision++;
  f.goal.runtime!.checkpointId = 'new-checkpoint'; f.goal.checkpointCount!++; f.seal();
  const changed = f.focus().focus!;
  assert.equal(changed.key, first.key); assert(hasExecutionFocus(store, 'owner', changed.key));
  assert(!claimExecutionFocus(store, 'owner', 'run', changed));
  assert.deepEqual(structuredReadCurrent(first, f.input).reasons,
    ['structured-read-plan-revision-changed', 'structured-read-binding-changed']);
  f.seal([f.covered([[0, 4000]])]);
  const continuation = f.focus().focus!; assert.notEqual(continuation.key, first.key);
  assert(claimExecutionFocus(store, 'owner', 'run', continuation));
  const payload = executionFocusPayload({ messages: [{ role: 'system', content: continuation.text }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }] }, continuation)!;
  assert.deepEqual(payload.tools[0].function.parameters, { type: 'object', properties: {}, additionalProperties: false });
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'read_file' } });
  assert.deepEqual(executionFocusReadArguments(continuation, {}), continuation.read);
  assert(executionFocusAllows(continuation, 'read_file', continuation.read));
  assert(!executionFocusAllows(continuation, 'read_file', { ...continuation.read, offset: 0 }));
});
test('ordinary candidate preparation and arbitration bind reads without claiming or editing', t => {
  const f = fixture(), dir = mkdtempSync('/tmp/lm-structured-read-candidate-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.put('agent-plan', 'owner', f.plan); store.put('goal-checkpoint', 'owner', f.input.checkpoint!);
  const input: Parameters<typeof prepareMainExecutionCandidates>[0] = {
    store, ownerId: 'owner', ...f.input, engine: 'Web', focusAllowed: true, blockers: [],
    integrationPrepared: false, assetPrepared: false, collaborationGoal: f.goal,
    tools: ['read_file'], plugins: [{ installed: true, enabled: true, tools: ['read_file'] }] as any,
    workflows: { goal: () => f.goal, executionFocusReview: () => undefined, guard: () => ({ allowed: true }) } as any,
    collaboration: { leases: { list: () => [] } } as any, references: [], playtests: {
      goalPlaytests: () => [], firstPlaytestPreview: () => undefined, addedMediaSincePlaytest: () => undefined,
    } as any, runIds: new Set(['run']), workingSet: { scope: { ownerId: 'owner', projectId: 'project',
      sessionId: 'session', runId: 'run' }, recentMain: [], maxBytes: 16000 },
    contractInUse: () => false, observeMainFiles: () => undefined,
  };
  const result = prepareMainExecutionCandidates(input);
  assert(result.execution?.structuredRead);
  assert.equal(store.list('goal-execution-focus', 'owner').length, 0);
  assert.equal(result.records.find(r => r.facts.operation === 'structured-file-read')?.status, 'ready');
  const scope = { runId: 'run', goal: { id: f.goal.id, status: 'active', currentRunId: 'run',
    contractHash: f.goal.contractHash, sourceVersion: f.source.sha256,
    environmentVersion: f.goal.runtime!.environmentVersion, checkpointId: f.goal.runtime!.checkpointId },
    planRevision: f.plan.revision, needsPlanRefresh: false, rebasePlanReady: false,
    failureNeedsPlanRefresh: false, dispositionWork: false, planIntent: {
      stepId: f.step.id, origin: 'structured' as const, action: f.step.action, target: f.step.target },
    handoffClaimed: () => false, executionClaimed: () => false };
  const decision = arbitrateMainActions(mainActionSnapshot({ execution: result.execution }, scope));
  assert.equal(decision.selected?.kind, 'execution');
  const stale = arbitrateMainActions(mainActionSnapshot({ execution: result.execution },
    { ...scope, goal: { ...scope.goal, checkpointId: 'other' } }));
  assert(stale.candidates.find(c => c.kind === 'execution')?.reasons.includes('structured-read-checkpoint-changed'));
  const denied = prepareMainExecutionCandidates({ ...input,
    workflows: { ...input.workflows, guard: () => ({ allowed: false }) } as any });
  assert(denied.records.find(r => r.facts.operation === 'structured-file-read')?.reasons.includes('structured-read-guard-rejected'));
  const deferred = prepareMainExecutionCandidates({ ...input, integrationPrepared: true });
  assert(deferred.records.find(r => r.facts.operation === 'structured-file-read')?.reasons.includes('integration-candidate-prepared'));
});
