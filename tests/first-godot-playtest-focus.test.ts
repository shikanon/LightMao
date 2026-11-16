import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { firstGodotPlaytestFocus } from '../apps/agent/first-playtest-focus.ts';
import { engineExecution } from '../apps/agent/execution-observation.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import {
  claimExecutionFocus, dispatchExecutionFocus, executionFocusAllows,
  executionFocusPayload, plannedGodotPlaytestStep,
} from '../apps/agent/goal-execution-focus.ts';
import { availableMainRequestFocus } from '../apps/agent/main-preflight-focus.ts';
import type { AgentGoal, AgentPlan, EngineJob } from '../packages/shared/types.ts';
import type { GoalCheckpoint } from '../packages/shared/long-horizon.ts';
import { Store } from '../packages/shared/store.ts';

function boundary() {
  const source = { sha256: goalDigest('current native source'), files: [],
    totalBytes: 0, excluded: [], excludedCount: 0 };
  const environmentVersion = goalDigest('native environment');
  const runtime = {
    checkpointId: 'run-cp', sourceVersion: source.sha256, environmentVersion,
    action: 'continue', validationDebt: 0, noProgressCheckpoints: 0,
    activeErrors: [], unresolvedChildren: 0, conflictedLeases: 0,
    verifiedEvidence: [],
    strategyAttempt: { reviewId: 'settled-review', status: 'progress', sourceVersion: source.sha256 },
  } as unknown as NonNullable<AgentGoal['runtime']>;
  const goal = {
    id: 'goal', projectId: 'project', sessionId: 'session', status: 'active', currentRunId: 'main',
    contractHash: goalDigest('contract'), evidencePolicy: 'playtest', checkpointCount: 4,
    supervision: { enabled: true }, runtime,
  } as AgentGoal;
  const plan = {
    goalId: goal.id, sessionId: goal.sessionId, projectId: goal.projectId,
    contractHash: goal.contractHash, revision: 2,
    steps: [{ id: 'first', text: '运行一次 Godot 原生试玩', acceptance: '实际玩家输入', status: 'in_progress' }],
  } as AgentPlan;
  const engineJob = {
    id: 'engine', projectId: goal.projectId, runId: goal.currentRunId,
    action: 'run', status: 'completed', stage: 'finished', verification: 'process_only',
    endedAt: '2026-11-14T00:00:00.000Z', snapshot: { sha256: source.sha256, fileCount: 0, totalBytes: 0 },
    phases: [{ name: 'run', code: 0, signal: null, errorCount: 0, warningCount: 0 }], diagnostics: [],
  } as unknown as EngineJob;
  const cp = {
    id: runtime.checkpointId, sequence: goal.checkpointCount, at: '2026-11-14T00:00:01.000Z',
    goalId: goal.id, sessionId: goal.sessionId, projectId: goal.projectId, runId: goal.currentRunId,
    contractHash: goal.contractHash,
    input: { phase: 'tool', sourceVersion: source.sha256, environmentVersion,
      operation: { name: 'run_godot', succeeded: true },
      execution: engineExecution(engineJob),
      verifiedEvidence: [{ kind: 'engine-job', ref: engineJob.id, sha256: source.sha256,
        sourceVersion: source.sha256, environmentVersion }],
    }, runtime,
  };
  return {
    goal, plan, engineJob, source,
    checkpoint: { ...cp, sha256: goalDigest(cp) } as GoalCheckpoint,
    tools: ['run_godot_playtest'], hasPriorPlaytest: false, guardAllowed: true,
  };
}
function reseal(b: ReturnType<typeof boundary>) {
  const { sha256: _, ...body } = b.checkpoint;
  b.checkpoint.sha256 = goalDigest(body);
}

test('native first test follows an explicit current plan after run progress, retaining model assertions', () => {
  const b = boundary(), focus = firstGodotPlaytestFocus(b)!;
  assert(focus);
  assert.equal(focus.reviewId, undefined);
  assert.equal(focus.firstGodotPlaytest?.engineJobId, b.engineJob.id);
  const chosen = { expectedSourceSha256: b.source.sha256, goal: 'Exercise observed input',
    assertions: [{ field: 'inputs', op: 'gte', value: 1 }], visible: true, maxSteps: 3 };
  assert(executionFocusAllows(focus, 'run_godot_playtest', chosen));
  assert.equal(executionFocusAllows(focus, 'run_browser_playtest', chosen), false);
  assert.equal(executionFocusAllows(focus, 'run_godot_playtest', { ...chosen, expectedSourceSha256: goalDigest('old') }), false);
  assert.equal(executionFocusAllows(focus, 'run_godot_playtest', { ...chosen, replayOf: 'old' }), false);
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: 'run_godot_playtest', parameters: {
      type: 'object', properties: { goal: { type: 'string' }, assertions: { type: 'array' },
        visible: { type: 'boolean' }, maxSteps: { type: 'integer' } },
    } } }],
  }, focus)!;
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
  assert.deepEqual(wire.tools[0].function.parameters.required, ['expectedSourceSha256', 'goal', 'assertions']);
  assert.deepEqual(wire.tools[0].function.parameters.properties.assertions, { type: 'array' });
  assert.deepEqual(wire.tools[0].function.parameters.properties.visible, { type: 'boolean' });
  assert.equal(Object.hasOwn(wire.tools[0].function.parameters.properties, 'entry'), false);
  assert.equal(Object.hasOwn(wire.tools[0].function.parameters.properties, 'actionRules'), false);
  const scope = {
    runId: b.goal.currentRunId!, goal: { id: b.goal.id, status: b.goal.status,
      currentRunId: b.goal.currentRunId, contractHash: b.goal.contractHash, sourceVersion: b.source.sha256 },
    planRevision: b.plan.revision, needsPlanRefresh: false, rebasePlanReady: false,
    failureNeedsPlanRefresh: false, dispositionWork: false,
    handoffClaimed: () => false, executionClaimed: () => false,
  };
  assert.equal(availableMainRequestFocus({ execution: focus }, scope).execution, focus);
  for (const changed of [
    { goal: { ...scope.goal, id: 'other' } }, { goal: { ...scope.goal, contractHash: goalDigest('old') } },
    { runId: 'other', goal: { ...scope.goal, currentRunId: 'other' } },
    { planRevision: 3 }, { needsPlanRefresh: true }, { executionClaimed: () => true },
  ]) assert.equal(availableMainRequestFocus({ execution: focus }, { ...scope, ...changed }).execution, undefined);
});

test('native first test rejects non-execution, changed authority and forged current checkpoints', () => {
  const mutations: [string, (b: ReturnType<typeof boundary>) => void][] = [
    ['unsupervised', b => { b.goal.supervision = undefined; }],
    ['inactive', b => { b.goal.status = 'reviewing'; }],
    ['runtime policy', b => { b.goal.evidencePolicy = 'runtime'; }],
    ['rebase', b => { b.goal.runtime!.action = 'rebase'; }],
    ['active errors', b => { b.goal.runtime!.activeErrors.push('compile failed'); }],
    ['children', b => { b.goal.runtime!.unresolvedChildren = 1; }],
    ['leases', b => { b.goal.runtime!.conflictedLeases = 1; }],
    ['old plan', b => { b.plan.goalId = 'old'; }],
    ['old contract', b => { b.plan.contractHash = goalDigest('old'); }],
    ['different project', b => { b.plan.projectId = 'other'; }],
    ['different session', b => { b.plan.sessionId = 'other'; }],
    ['pending step', b => { b.plan.steps[0].status = 'pending'; }],
    ['repair', b => { b.plan.steps[0].text = '修复 main.gd 然后试玩'; }],
    ['edit target', b => { b.plan.steps[0].editTarget = { path: 'main.gd' }; }],
    ['old current SHA', b => { b.plan.steps[0].text += '，当前源码 SHA ' + goalDigest('old'); }],
    ['old source', b => { b.engineJob.snapshot!.sha256 = goalDigest('old'); }],
    ['different run', b => { b.engineJob.runId = 'other'; }],
    ['wrong project run', b => { b.engineJob.projectId = 'other'; }],
    ['failed run', b => { b.engineJob.status = 'failed'; }],
    ['compiler', b => { b.engineJob.action = 'check_script'; }],
    ['validation', b => { b.engineJob.action = 'validate'; }],
    ['signal injection', b => { b.engineJob.action = 'probe_signal'; }],
    ['state transfer', b => { b.engineJob.action = 'probe_state'; }],
    ['wrong phase', b => { b.engineJob.phases[0].name = 'import'; }],
    ['phase failure', b => { b.engineJob.phases[0].code = 1; }],
    ['error despite code zero', b => { b.engineJob.phases[0].errorCount = 1; }],
    ['tests failed', b => { b.engineJob.verification = 'tests_failed'; }],
    ['missing snapshot bytes', b => { b.engineJob.snapshot!.totalBytes = 1; }],
    ['old checkpoint', b => { b.checkpoint.id = 'old'; }],
    ['old sequence', b => { b.checkpoint.sequence--; }],
    ['old checkpoint Goal', b => { b.checkpoint.goalId = 'other'; }],
    ['old checkpoint environment', b => { b.checkpoint.input.environmentVersion = goalDigest('old'); }],
    ['no execution', b => { b.checkpoint.input.execution = undefined; }],
    ['forged execution', b => { b.checkpoint.input.execution!.signature = goalDigest('forged'); }],
    ['no verified source', b => { b.checkpoint.input.verifiedEvidence = []; }],
    ['wrong verified source', b => { b.checkpoint.input.verifiedEvidence![0].ref = 'other'; }],
    ['unbound time', b => { b.checkpoint.at = '2026-11-13T00:00:00.000Z'; }],
    ['failed operation', b => { b.checkpoint.input.operation!.succeeded = false; }],
    ['guard', b => { b.guardAllowed = false; }],
    ['disabled tool', b => { b.tools = []; }],
    ['prior test', b => { b.hasPriorPlaytest = true; }],
  ];
  for (const [label, mutate] of mutations) {
    const b = boundary(); mutate(b); reseal(b);
    assert.equal(firstGodotPlaytestFocus(b), undefined, label);
  }
  const b = boundary(); b.checkpoint.sha256 = goalDigest('tampered bytes');
  assert.equal(firstGodotPlaytestFocus(b), undefined);
});

test('native plan recognition is an action and a new job or plan cannot renew a first-test claim', async () => {
  for (const text of ['执行首次原生试玩', 'Godot试玩', 'run_godot_playtest', '对当前源码运行一轮 Godot 试玩']) {
    assert(plannedGodotPlaytestStep({ ...boundary().plan.steps[0], text }, boundary().source.sha256), text);
  }
  for (const text of ['读取原生试玩日志', '确认 Godot 试玩是否成功', '不要运行 Godot 试玩',
    '运行 Godot validate', '运行浏览器试玩', '修复 main.gd；运行原生试玩']) {
    assert.equal(plannedGodotPlaytestStep({ ...boundary().plan.steps[0], text }, boundary().source.sha256), false, text);
  }
  const root = await mkdtemp(join(tmpdir(), 'lm-native-first-claim-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const b = boundary(), focus = firstGodotPlaytestFocus(b)!;
    assert(claimExecutionFocus(store, 'owner', 'main', focus));
    dispatchExecutionFocus(store, 'owner', 'main', focus.key);
    b.plan.revision++;
    b.engineJob.id = 'new-engine';
    b.checkpoint.input.execution = engineExecution(b.engineJob);
    b.checkpoint.input.verifiedEvidence![0].ref = b.engineJob.id;
    reseal(b);
    const next = firstGodotPlaytestFocus(b)!;
    assert(next); assert.equal(next.key, focus.key);
    assert.equal(claimExecutionFocus(store, 'owner', 'main', next), false);
    assert.equal(claimExecutionFocus(store, 'other-owner', 'main', next), false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
