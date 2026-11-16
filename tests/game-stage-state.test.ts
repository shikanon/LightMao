import test from 'node:test';
import assert from 'node:assert/strict';
import { goalDigest, reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { gameStageState } from '../apps/agent/game-stage-state.ts';
import { gameImplementationWork, implementationDependencyAction } from '../apps/agent/game-implementation-work.ts';
import { calibratePlanDependencies } from '../apps/agent/plan-dependency-calibration.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { arbitrateMainActions, mainActionSnapshot } from '../apps/agent/main-action-arbitration.ts';
import type { AgentGoal, AgentPlan, GoalEvidence, PlanStep } from '../packages/shared/types.ts';
import type { GoalCheckpoint, GoalRuntimeState } from '../packages/shared/long-horizon.ts';
import type { GameAssetHandoffFocus } from '../apps/agent/game-asset-handoff-focus.ts';

const source = goalDigest('source'), environment = goalDigest('environment'), contract = goalDigest('contract');
function fixture() {
  const runtime = reviewCheckpoint(undefined, { phase: 'start', sourceVersion: source, environmentVersion: environment },
    { checkpointId: 'checkpoint', at: '2026-11-15T00:00:00Z', planRevision: 1, evidencePolicy: 'playtest' });
  const goal = { id: 'goal', projectId: 'project', sessionId: 'session', contractHash: goalDigest('user'),
    currentRunId: 'run', objective: '实现合同中的玩法模块并实际验证全部规则', status: 'active',
    evidencePolicy: 'playtest', runtime } as AgentGoal;
  const step: PlanStep = { id: 'create', status: 'pending', text: '完成尚未实现的职责',
    acceptance: '当前源码产物可核验，随后由主工程实际试玩', action: 'create',
    target: { path: 'gameplay/rules.js' }, expectedEvidence: [{ kind: 'file', ref: 'gameplay/rules.js' }] };
  const plan: AgentPlan = { id: 'session', projectId: goal.projectId, sessionId: goal.sessionId,
    goalId: goal.id, contractHash: goal.contractHash, objective: goal.objective, revision: 1,
    updatedAt: '2026-11-15T00:00:00Z', steps: [step] };
  const body = { id: 'checkpoint', goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
    runId: 'run', sequence: 1, at: '2026-11-15T00:00:00Z', contractHash: goal.contractHash!,
    input: { phase: 'start' as const, sourceVersion: source, environmentVersion: environment }, runtime };
  const checkpoint: GoalCheckpoint = { ...body, sha256: goalDigest(body) };
  const input = { goal, plan, checkpoint, source: { sha256: source, totalBytes: 1,
    files: [{ path: 'docs/game-contract.json', sha256: contract, bytes: 1 }], excluded: [], excludedCount: 0 },
    contractSha256: contract, mainPaths: ['index.html'],
    roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer' as const, writePaths: ['gameplay/'] }],
    references: [{ id: 'reference', sha256: goalDigest('reference') }] };
  return { input, step, plan, goal };
}

test('forty distinct unverified writes retain playable debt despite engineering source progress', () => {
  let state: GoalRuntimeState | undefined;
  for (let n = 0; n <= 40; n++) {
    state = reviewCheckpoint(state, { phase: n ? 'tool' : 'start',
      sourceVersion: goalDigest('source-' + n), environmentVersion: environment,
      ...(n ? { operation: { name: 'write_file', argsSha256: goalDigest('write-' + n), succeeded: true } } : {}),
    }, { checkpointId: 'checkpoint-' + n, at: '2026-11-15T00:00:00Z', planRevision: 1, evidencePolicy: 'playtest' });
  }
  assert.equal(state!.noProgressCheckpoints, 0, 'legacy counter describes engineering progress');
  assert.equal(state!.activity!.sourceChanges, 40);
  assert.equal(state!.activity!.checkpointsWithoutPlaytestValidation, 40);
  assert.equal(state!.validationDebt, 40);
  assert.equal(state!.action, 'verify');
  const f = fixture();
  const stage = gameStageState({ ...f.goal, runtime: state }, f.plan);
  assert.equal(stage.verificationRequired, true);
  assert.equal(stage.coreLoop.status, 'unknown');
  assert.equal(stage.wholeGameVerified, false);
});

test('compile, file and sampled visual receipts cannot certify game entry or full gameplay', () => {
  const f = fixture();
  f.goal.runtime!.verifiedEvidence = ['file', 'engine-job', 'visual-assessment'].map(kind => ({
    kind: kind as GoalEvidence['kind'], ref: kind, sha256: source,
    sourceVersion: source, environmentVersion: environment,
  }));
  const stage = gameStageState(f.goal, f.plan);
  assert.equal(stage.entry.status, 'unknown'); assert.equal(stage.input.status, 'unknown');
  assert.equal(stage.visual.status, 'sampled-evidence');
  assert.equal(stage.coreLoop.status, 'unknown'); assert.equal(stage.motion.continuousMotion, 'unknown');
  assert.equal(stage.audio.synchronization, 'unknown');
  f.goal.runtime!.verifiedEvidence.push({ kind: 'playtest', ref: 'test', sha256: source,
    sourceVersion: source, environmentVersion: environment });
  assert.equal(gameStageState(f.goal).input.status, 'tested-assertions-passed');
  f.goal.runtime!.sourceVersion = goalDigest('changed');
  assert.equal(gameStageState(f.goal).input.status, 'unknown');
});

test('a missing explicit create responsibility survives wording changes without low score and cannot become implicit edit', () => {
  const f = fixture(), first = gameImplementationWork(f.input);
  assert(first.evidence); assert.equal(first.evidence.targets[0].filePresence, 'missing');
  assert.equal(first.evidence.targets[0].roleId, 'gameplay');
  assert.equal(first.evidence.targets[0].workClass, 'implementation');
  f.step.text = '试玩之后调整规则'; f.step.acceptance = '用另一种说法解释同一验收';
  f.plan.revision++;
  const rephrased = gameImplementationWork(f.input);
  assert.equal(rephrased.evidence!.deliveryKey, first.evidence.deliveryKey);
  f.step.action = 'edit';
  assert.equal(gameImplementationWork(f.input).evidence, undefined);
  f.step.action = 'create'; f.step.target!.path = 'index.html';
  f.step.expectedEvidence![0].ref = 'index.html';
  assert.equal(gameImplementationWork(f.input).evidence, undefined, 'Main remains Main');
});

test('invalidated dependency originals and corrupt checkpoint cannot release implementation', async () => {
  const f = fixture();
  const dependency: PlanStep = { id: 'preview', status: 'completed', action: 'assess',
    text: '核对预览', acceptance: '当前抽样画面达标',
    target: { kind: 'visual', scope: 'whole-game' },
    expectedEvidence: [{ kind: 'visual-assessment', ref: 'score', minScore: 90 }] };
  const evidence: GoalEvidence = { kind: 'visual-assessment', ref: 'score', sha256: source, summary: 'Original fixture',
    sourceVersion: source, environmentVersion: environment, assessment: {
      scope: 'sampled-reference-stages', referenceId: 'reference', referenceVersion: goalDigest('reference'),
      receiptSha256: goalDigest('original'), score: 95, wholeGameVerified: false } };
  dependency.completion = { definitionHash: planStepDefinitionHash(dependency), at: f.plan.updatedAt,
    goalId: f.goal.id, contractHash: f.goal.contractHash, sourceVersion: source, environmentVersion: environment,
    evidence: [evidence] };
  f.step.dependsOn = ['preview']; f.plan.steps.unshift(dependency);
  const action = implementationDependencyAction(f.step);
  const good = await calibratePlanDependencies({ runId: 'run', action,
    current: () => ({ goal: f.goal, plan: f.plan }), verify: async () => [evidence] });
  assert(gameImplementationWork({ ...f.input, requireCalibration: true,
    calibrations: new Map([['create', good]]) }).evidence);
  const bad = await calibratePlanDependencies({ runId: 'run', action,
    current: () => ({ goal: f.goal, plan: f.plan }), verify: async () => {
      throw Error('original no longer completed');
    } });
  assert.equal(gameImplementationWork({ ...f.input, requireCalibration: true,
    calibrations: new Map([['create', bad]]) }).evidence, undefined);
  f.input.checkpoint.sha256 = goalDigest('corrupt');
  assert.equal(gameImplementationWork(f.input).evidence, undefined);
});

test('verification debt elevates a ready input test above an asset candidate', () => {
  const f = fixture(); f.goal.runtime!.validationDebt = 4;
  const execution = { key: 'verification', sourceVersion: source, planRevision: f.plan.revision,
    tools: ['run_browser_playtest'], editable: [], contextPages: [], text: '', firstGodotPlaytest: {
      goalId: f.goal.id, contractHash: f.goal.contractHash!, runId: 'run',
      engineJobId: 'engine', expectedSourceSha256: source, checkpointId: 'checkpoint' } };
  const handoff = { key: 'asset', sourceVersion: source, goalId: f.goal.id, contractHash: f.goal.contractHash,
    mode: 'import' } as GameAssetHandoffFocus;
  const snapshot = mainActionSnapshot({ execution, handoff }, {
    runId: 'run', goal: { id: f.goal.id, status: 'active', currentRunId: 'run', contractHash: f.goal.contractHash,
      sourceVersion: source }, planRevision: f.plan.revision, needsPlanRefresh: false, rebasePlanReady: false,
    failureNeedsPlanRefresh: false, dispositionWork: false, handoffClaimed: () => false,
    executionClaimed: () => false, gameStage: gameStageState(f.goal, f.plan),
  });
  const decision = arbitrateMainActions(snapshot);
  assert.equal(decision.selected?.kind, 'execution');
  assert.equal(decision.candidates.find(c => c.kind === 'asset')!.status, 'deferred');
});
