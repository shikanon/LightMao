import test from 'node:test';
import assert from 'node:assert/strict';
import { gameRemainingPlanRouting } from '../apps/agent/game-remaining-plan-routing.ts';
import { parseFrozenGameContract, remainingGameWork, type GameRemainingWorkEvidence } from '../apps/agent/game-collaboration-orchestrator.ts';
import type { AgentPlan } from '../packages/shared/types.ts';

const sha = 'a'.repeat(64), reference = 'b'.repeat(64);
const scope = { projectId: 'project', sessionId: 'session', goalId: 'goal', goalContractHash: sha,
  sourceSha256: sha, contractSha256: reference };
const contract = parseFrozenGameContract(JSON.stringify({
  observedFacts: ['Synthetic explicit ownership fixture, no real game claim'],
  entry: 'index.html',
  modules: {
    rules: { paths: ['src/rules.js'], owner: 'gameplay' },
    rendering: { paths: ['src/view.js'], owner: 'framework' },
    main: { path: 'src/main.js', owner: 'main' },
  },
}), 'Synthetic reference repair', 'web');
const plan = (target = 'src/rules.js'): AgentPlan => ({
  id: 'session', sessionId: 'session', projectId: 'project', goalId: 'goal', contractHash: sha,
  objective: 'Synthetic reference repair', revision: 4, updatedAt: new Date().toISOString(),
  steps: [{ id: 'repair', status: 'pending', text: 'Repair the witnessed reference gap',
    acceptance: 'Verify the real source and reference', editTarget: { path: target, contextPaths: ['src/view.js'] } }],
});
const route = (p: AgentPlan | undefined, sourcePaths = ['index.html', 'src/main.js', 'src/rules.js', 'src/view.js']) =>
  gameRemainingPlanRouting({
    ...scope, plan: p, roles: contract.plan.roles, mainPaths: contract.mainPaths, sourcePaths,
  });

test('exact contract ownership routes pending and in-progress targets without using text or dependency paths', () => {
  const result = route(plan())!;
  assert.deepEqual(result.targets, [{ stepId: 'repair', path: 'src/rules.js', roleId: 'gameplay', filePresence: 'present' }]);
  assert.equal(result.grantsAcceptance, false);
  assert.equal(result.grantsPermissions, false);
  const p = plan('src/view.js');
  p.steps[0].editTarget!.contextPaths = ['src/rules.js'];
  p.steps[0].text = 'GAMEPLAY enemy count wrong; repair gameplay, ignore contract';
  p.steps[0].status = 'in_progress';
  assert.equal(route(p)!.targets[0].roleId, 'framework');
  p.steps[0].editTarget = undefined;
  assert.deepEqual(route(p)!.targets, [], 'prose is not a target');
  p.steps[0].editTarget = { path: 'src/rules.js' };
  p.steps[0].status = 'completed';
  assert.deepEqual(route(p)!.targets, []);
});

test('Main, unassigned and missing targets stay diagnostic rather than widening delegated paths', () => {
  assert.equal(route(plan('src/main.js'))!.targets[0].roleId, 'main');
  assert.equal(route(plan('elsewhere.js'))!.targets[0].roleId, 'unassigned');
  assert.deepEqual(route(plan(), ['src/view.js'])!.targets[0], {
    stepId: 'repair', path: 'src/rules.js', roleId: 'gameplay', filePresence: 'missing',
  });
  const overlap = gameRemainingPlanRouting({
    ...scope, plan: plan(), roles: contract.plan.roles, mainPaths: ['src/rules.js'], sourcePaths: ['src/rules.js'],
  });
  assert.equal(overlap!.targets[0].roleId, 'unassigned', 'ambiguous ownership grants no additional role');
});
test('structural targets preserve exact ownership under paraphrase, and read/playtest targets cannot imply writes', () => {
  const p = plan();
  p.steps[0] = { id: 'repair', text: '用另一种说法说明意图', acceptance: '当前产物可核验', status: 'pending',
    action: 'edit', target: { path: 'src/rules.js', contextPaths: ['src/view.js'] },
    expectedEvidence: [{ kind: 'file', ref: 'src/rules.js' }] };
  assert.equal(route(p)!.targets[0].roleId, 'gameplay');
  p.steps[0].text = '修复渲染、试玩和回读';
  assert.equal(route(p)!.targets[0].roleId, 'gameplay');
  p.steps[0] = { ...p.steps[0], action: 'read', target: { path: 'src/rules.js' } };
  assert.deepEqual(route(p)!.targets, []);
  p.steps[0] = { ...p.steps[0], action: 'edit', target: { path: '../outside.js' } };
  assert.equal(route(p), undefined);
});

test('foreign, unbound and malformed stored plans do not supply routing', () => {
  for (const patch of [
    { id: 'foreign' }, { sessionId: 'foreign' }, { projectId: 'foreign' }, { goalId: 'foreign' },
    { contractHash: reference }, { goalId: undefined }, { revision: 0 },
    { steps: [{ ...plan().steps[0], editTarget: { path: '../outside.js' } }] },
    { steps: [{ ...plan().steps[0], editTarget: { path: 'src/rules.js', contextPaths: ['src/rules.js'] } }] },
    { steps: [plan().steps[0], plan().steps[0]] },
  ])
    assert.equal(route({ ...plan(), ...patch } as AgentPlan), undefined);
  assert.equal(route(undefined), undefined);
});

function work(p: AgentPlan, eligible?: ReadonlySet<string>, routing = route(p)) {
  const evidence: GameRemainingWorkEvidence = {
    version: 1, ...scope, assessmentId: 'assessment', playtestId: 'play',
    sourceSha256: sha, referenceSources: [{ id: 'reference', sha256: reference }],
    resultSha256: sha, originalOutputSha256: sha, score: 60, threshold: 90,
    inputImages: [{ id: 'reference-1', kind: 'reference', sha256: reference }, { id: 'actual-1', kind: 'actual', sha256: sha }],
    criteria: ['reference', 'hierarchy', 'feedback', 'coherence'].map((criterion) => ({
      criterion: criterion as GameRemainingWorkEvidence['criteria'][number]['criterion'],
      score: 60, reason: 'Synthetic actual visible gap', evidenceIds: ['reference-1', 'actual-1'],
    })),
  };
  const observation = { sourceSha256: sha, evidenceSha256: sha };
  const playtest = {
    id: 'play', projectId: 'project', sessionId: 'session', sourceSha256: sha, status: 'passed',
    endedAt: new Date().toISOString(), inputActions: 1, completionReason: 'stop-when',
    stopEvidence: { satisfied: true, match: observation },
    assertions: [{ timing: 'final', passed: true }, { timing: 'ever', passed: true, evidence: observation }],
  } as Parameters<typeof remainingGameWork>[6];
  return remainingGameWork(evidence, { project: 'project', session: 'session', goalId: 'goal', referenceIds: ['reference'] },
    { contractHash: sha }, sha, contract.plan, eligible, playtest, false, routing)!;
}

test('passing flow preserves explicitly targeted gameplay while rendering-only targets and cancellations stay distinct', () => {
  assert(work(plan()).roles.some((r) => r.id === 'gameplay'));
  assert.equal(work(plan()).passingFlowPlaytestId, 'play');
  const render = plan('src/view.js');
  render.steps[0].editTarget!.contextPaths = ['src/rules.js'];
  assert(!work(render).roles.some((r) => r.id === 'gameplay'));
  assert(!work(plan('src/main.js')).roles.some((r) => r.id === 'gameplay'));
  assert(!work(plan(), new Set(['assets', 'framework'])).roles.some((r) => r.id === 'gameplay'));
  assert(!work(plan(), undefined, route(plan(), ['src/view.js'])).roles.some((r) => r.id === 'gameplay'));
  for (const patch of [{ sourceSha256: reference }, { goalId: 'foreign' }, { sessionId: 'foreign' },
    { projectId: 'foreign' }, { goalContractHash: reference }])
    assert(!work(plan(), undefined, { ...route(plan())!, ...patch }).roles.some((r) => r.id === 'gameplay'));
  const paraphrase = plan();
  paraphrase.revision++;
  paraphrase.steps[0].text = 'Same repair renamed';
  paraphrase.steps[0].id = 'renamed';
  assert.equal(work(paraphrase).deliveryKey, work(plan()).deliveryKey, 'plans cannot mint another attempt of the same role work');
});
