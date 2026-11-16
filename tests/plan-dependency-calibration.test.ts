import test from 'node:test';
import assert from 'node:assert/strict';
import { calibratePlanDependencies, currentPlanDependencyProblems } from '../apps/agent/plan-dependency-calibration.ts';
import { planCompletionBinding, planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import type { AgentGoal, AgentPlan, GoalEvidence, PlanStep } from '../packages/shared/types.ts';

function fixture() {
  const goal = { id: 'goal', projectId: 'project', sessionId: 'session', status: 'active',
    currentRunId: 'run', contractHash: goalDigest('contract'),
    runtime: { sourceVersion: goalDigest('source'), environmentVersion: goalDigest('environment') } } as AgentGoal;
  const evidence: GoalEvidence = { ...planCompletionBinding(goal), kind: 'visual-assessment', ref: 'original',
    sha256: goal.runtime!.sourceVersion, summary: '原62分',
    assessment: { scope: 'sampled-reference-stages', referenceId: 'reference',
      referenceVersion: goalDigest('reference'), receiptSha256: goalDigest('original-output'),
      score: 62, wholeGameVerified: false } };
  const dep: PlanStep = { id: 'observe', text: '观察', acceptance: '原门槛', action: 'assess', status: 'completed',
    target: { kind: 'visual', scope: 'whole-game' },
    expectedEvidence: [{ kind: 'visual-assessment', ref: 'original', minScore: 60 }] };
  dep.completion = { ...planCompletionBinding(goal), at: '2026-11-15T00:00:00Z',
    definitionHash: planStepDefinitionHash(dep), evidence: [evidence] };
  const next: PlanStep = { id: 'edit', text: '修正', acceptance: '当前源码', status: 'in_progress',
    action: 'edit', target: { path: 'game.js' }, dependsOn: [dep.id],
    expectedEvidence: [{ kind: 'file', ref: 'game.js' }] };
  const plan = { id: 'session', sessionId: 'session', projectId: 'project', goalId: goal.id,
    contractHash: goal.contractHash, revision: 2, steps: [dep, next] } as AgentPlan;
  const current = () => ({ goal, plan });
  return { goal, plan, evidence, dep, next, current };
}
test('unchanged originals release dependencies without completion, progress or historical mutation', async () => {
  const f = fixture(), before = structuredClone(f.current()); let reads = 0;
  const observed = await calibratePlanDependencies({ runId: 'run', current: f.current, verify: async (refs, context) => {
    reads++; assert.deepEqual(refs, [{ kind: 'visual-assessment', ref: 'original' }]);
    assert.deepEqual(context, { purpose: 'plan-step' });
    return [{ ...f.evidence, runId: 'later-read', verifiedAt: '2026-11-15T01:00:00Z', summary: '新回读' }];
  } });
  assert.equal(reads, 1); assert(observed.allowed);
  assert.deepEqual(currentPlanDependencyProblems(observed, f.current(), 'run'), []);
  assert.deepEqual(f.current(), before);
  for (const key of ['executesTool', 'grantsAcceptance', 'progressGranted'] as const) assert.equal(observed[key], false);
});
for (const scenario of ['failed', 'missing', 'low-score', 'new-output', 'changed-source'] as const)
  test(`dependency original ${scenario} cannot release editing`, async () => {
    const f = fixture(), before = structuredClone(f.current());
    const result = await calibratePlanDependencies({ runId: 'run', current: f.current, verify: async () => {
      if (scenario === 'failed') throw Error('original parent unavailable');
      if (scenario === 'missing') return [];
      if (scenario === 'low-score') return [{ ...f.evidence, assessment: { ...f.evidence.assessment!, score: 40 } }];
      if (scenario === 'changed-source') return [{ ...f.evidence, sourceVersion: goalDigest('other source') }];
      return [{ ...f.evidence, assessment: { ...f.evidence.assessment!, receiptSha256: goalDigest('new-output') } }];
    } });
    assert.equal(result.allowed, false);
    assert(currentPlanDependencyProblems(result, f.current(), 'run').length);
    assert.equal(result.problems[0].dependencyId, 'observe');
    assert.deepEqual(f.current(), before);
  });
test('transitive ancestors share one original read and each gets an attributable failure reason', async () => {
  const f = fixture();
  const middle = structuredClone(f.dep); middle.id = 'middle'; middle.dependsOn = [f.dep.id];
  middle.completion!.definitionHash = planStepDefinitionHash(middle);
  f.plan.steps.splice(1, 0, middle); f.next.dependsOn = [middle.id];
  let reads = 0;
  const result = await calibratePlanDependencies({ runId: 'run', current: f.current, verify: async () => {
    reads++; throw Error('original failed');
  } });
  assert.equal(reads, 1); assert.equal(result.originals.length, 1);
  assert.deepEqual(result.problems.map(p => p.dependencyId), ['middle', 'observe']);
});
test('structurally stale receipts refuse before original transport', async () => {
  const f = fixture(); f.dep.completion!.environmentVersion = goalDigest('old environment');
  const result = await calibratePlanDependencies({ runId: 'run', current: f.current,
    verify: async () => assert.fail('stale binding cannot read an original') });
  assert.equal(result.allowed, false); assert.equal(result.originals.length, 0);
  assert(result.problems.some(p => p.reason === 'completion-environmentVersion-mismatch'));
});
for (const change of ['plan', 'contract', 'run', 'source'] as const)
  test(`dependency reads cannot cross a ${change} race`, async () => {
    const f = fixture();
    const result = await calibratePlanDependencies({ runId: 'run', current: f.current, verify: async () => {
      if (change === 'plan') f.plan.revision++;
      if (change === 'contract') f.goal.contractHash = goalDigest('new contract');
      if (change === 'run') f.goal.currentRunId = 'other-run';
      if (change === 'source') f.goal.runtime!.sourceVersion = goalDigest('new-source');
      return [f.evidence];
    } });
    assert.equal(result.allowed, false);
    assert(result.problems.some(p => p.reason === 'dependency-state-changed-during-read'));
    assert.deepEqual(currentPlanDependencyProblems(result, f.current(), 'run'), ['dependency-observation-binding-changed']);
  });
test('unobserved, tampered and stale snapshots cannot be reused as dependency authority', async () => {
  const f = fixture();
  assert.deepEqual(currentPlanDependencyProblems(undefined, f.current(), 'run'), ['dependency-original-not-observed']);
  const result = await calibratePlanDependencies({ runId: 'run', current: f.current, verify: async () => [f.evidence] });
  assert.deepEqual(currentPlanDependencyProblems({ ...result, originals: [] }, f.current(), 'run'),
    ['dependency-observation-binding-changed']);
  f.plan.revision++;
  assert.deepEqual(currentPlanDependencyProblems(result, f.current(), 'run'), ['dependency-observation-binding-changed']);
});
test('an independent step requires no original transport', async () => {
  const f = fixture(); f.next.dependsOn = [];
  const result = await calibratePlanDependencies({ runId: 'run', current: f.current,
    verify: async () => assert.fail('no dependencies') });
  assert(result.allowed); assert.equal(result.originals.length, 0);
});
