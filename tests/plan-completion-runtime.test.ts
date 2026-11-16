import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { activePlanStep, readyPlanSteps, planDependenciesReady, validPlanCompletion,
  planStepDefinitionHash, planCompletionBinding, planDependencyProblems } from '../apps/agent/structured-plan.ts';
import type { AgentPlan, GoalEvidence, PlanStep } from '../packages/shared/types.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const first: PlanStep = { id: 'first', text: '说明文字', acceptance: '当前文件核验',
  status: 'completed', action: 'edit', target: { path: 'game.js' },
  expectedEvidence: [{ kind: 'file', ref: 'game.js' }] };
const next: PlanStep = { id: 'next', text: '换一种说法', acceptance: '原页完整回读',
  status: 'in_progress', action: 'read', target: { path: 'notes.json' },
  dependsOn: ['first'], expectedEvidence: [{ kind: 'file', ref: 'notes.json' }] };
const binding = { goalId: 'goal', contractHash: sha('contract'),
  sourceVersion: sha('source'), environmentVersion: sha('environment') };
const evidence: GoalEvidence = { kind: 'file', ref: 'game.js', sha256: sha('file'),
  sourceVersion: binding.sourceVersion, environmentVersion: binding.environmentVersion,
  summary: '宿主核验当前文件' };
const completed = (): PlanStep => ({ ...first, completion: { ...binding,
  definitionHash: planStepDefinitionHash(first), at: '2026-11-15T00:00:00Z', evidence: [evidence] } });
const saved = (step = completed()): AgentPlan => ({ id: 'session', projectId: 'project',
  sessionId: 'session', objective: '完整游戏', revision: 1, updatedAt: '2026-11-15T00:00:00Z',
  goalId: binding.goalId, contractHash: binding.contractHash, steps: [step, next] });

test('historical completion stays readable but cannot release dependencies after any runtime binding drift', () => {
  const plan = saved(), original = structuredClone(plan);
  for (const key of ['goalId', 'contractHash', 'sourceVersion', 'environmentVersion'] as const) {
    const current = { ...binding, [key]: sha('changed-' + key) };
    assert.equal(validPlanCompletion(plan.steps[0], current), false, key);
    assert.equal(planDependenciesReady(next, plan.steps, current), false, key);
    assert.deepEqual(readyPlanSteps(plan, current.sourceVersion, current), [], key);
    assert.equal(activePlanStep(plan, current.sourceVersion, current), undefined, key);
    assert(validPlanCompletion(plan.steps[0]), 'historical scope is still structurally valid');
  }
  assert.deepEqual(plan, original);
});

test('matching outer receipt cannot launder stale underlying evidence or stale transitive prerequisites', () => {
  const plan = saved();
  for (const key of ['sourceVersion', 'environmentVersion'] as const) {
    const forged = { ...completed(), completion: { ...completed().completion!,
      evidence: [{ ...evidence, [key]: sha('old') }] } };
    assert.equal(planDependenciesReady(next, saved(forged).steps, binding), false, key);
  }
  const ancestor = { ...completed(), id: 'ancestor' };
  ancestor.completion = { ...ancestor.completion!,
    definitionHash: planStepDefinitionHash(ancestor), sourceVersion: sha('old') };
  const middle = { ...completed(), dependsOn: ['ancestor'] };
  middle.completion = { ...middle.completion!, definitionHash: planStepDefinitionHash(middle) };
  assert.equal(planDependenciesReady(next, [ancestor, middle, next], binding), false);
  assert.equal(planDependenciesReady(next, plan.steps, binding), true);
});

test('missing current bindings and malformed persisted dependency cycles fail closed with replayable reasons', () => {
  const plan = saved();
  assert.equal(planDependenciesReady(next, plan.steps, planCompletionBinding(undefined)), false);
  assert(planDependencyProblems(next, plan.steps, { ...binding, environmentVersion: undefined })
    .some(p => p.dependencyId === 'first' && p.reason === 'completion-environmentVersion-mismatch'));
  const cycle = { ...completed(), dependsOn: ['next'] };
  cycle.completion = { ...cycle.completion!, definitionHash: planStepDefinitionHash(cycle) };
  assert.deepEqual(planDependencyProblems({ ...next, status: 'completed' }, [cycle, {
    ...next, status: 'completed', completion: { ...binding, at: '2026-11-15',
      definitionHash: planStepDefinitionHash(next), evidence: [{ ...evidence, ref: 'notes.json' }] },
  }], binding), [{ dependencyId: 'next', reason: 'dependency-cycle' }]);
});

for (const drift of ['sourceVersion', 'environmentVersion'] as const)
  test(`ordinary phase submission must reverify after ${drift} drift and keep failed submission atomic`, async t => {
    const root = mkdtempSync('/tmp/lm-plan-completion-runtime-'), store = new Store(root + '/local.sqlite');
    t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
    const service = new WorkflowService(store);
    const goal = service.create('owner', 'session', 'project', '完整游戏', 'ark', { evidencePolicy: 'artifact' });
    service.begin('owner', goal.id, 'run');
    const state = { sourceVersion: binding.sourceVersion, environmentVersion: binding.environmentVersion };
    service.checkpoint('owner', goal.id, 'run', { phase: 'start', ...state });
    service.plan('owner', 'session', 'project', { steps: [{ ...first, status: 'in_progress' }, { ...next, status: 'pending' }] });
    const input = { steps: [first, next] };
    const accepted = await service.planWithVerification('owner', 'session', 'project', input, false, async () => [evidence]);
    const originalReceipt = structuredClone(accepted.steps[0].completion);
    const originalCheckpoints = service.checkpoints('owner', 'session');
    service.checkpoint('owner', goal.id, 'run', { phase: 'tool', ...state, [drift]: sha('changed-' + drift) });
    const before = structuredClone(service.view('owner', 'session').plan);
    assert.throws(() => service.plan('owner', 'session', 'project', input), /当前源码|当前环境|当前.*证据/);
    let calls = 0;
    await assert.rejects(() => service.planWithVerification('owner', 'session', 'project', input, false,
      async refs => { calls++; assert.deepEqual(refs, [{ kind: 'file', ref: 'game.js' }]); return [evidence]; }),
    /当前源码|当前环境|当前.*证据/);
    assert.equal(calls, 1, 'a same-definition old receipt must not skip verification');
    assert.deepEqual(service.view('owner', 'session').plan, before);
    const fresh = await service.planWithVerification('owner', 'session', 'project', input, false,
      async () => [{ ...evidence, [drift]: sha('changed-' + drift) }]);
    assert.equal(fresh.steps[0].completion?.[drift], sha('changed-' + drift));
    assert.deepEqual(accepted.steps[0].completion, originalReceipt);
    assert.deepEqual(service.checkpoints('owner', 'session').filter(c => originalCheckpoints.some(old => old.id === c.id)),
      originalCheckpoints);
    assert.equal(service.goal('owner', 'session')?.status, 'active');
    assert.equal(store.list('goal-completion-candidate', 'owner').length, 0);
  });
