import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { createHash } from 'node:crypto';
import { motionFixture } from './video-motion-review-fixture.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { motionPlanAddress } from '../apps/agent/motion-plan-address.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { availableMainRequestFocus, mainPreflightTools } from '../apps/agent/main-preflight-focus.ts';
import { executionFocusAllows, executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';
import { prepareMainExecutionCandidates, type MainExecutionPreparationInput } from '../apps/agent/main-request-execution-candidates.ts';
import { mainPreparationSnapshot, verifyMainPreparation } from '../apps/agent/main-request-preparation.ts';
import { claimExecutionFocus, dispatchExecutionFocus, goalExecutionFocus } from '../apps/agent/goal-execution-focus.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const operations = ['functional-slice-read', 'media-wiring', 'structured-file-read', 'event-result-read', 'motion-result-read', 'audio-coverage-read', 'structured-native-replay', 'structured-browser-replay', 'browser-replay', 'first-godot-playtest', 'first-browser-playtest',
  'reviewed-execution', 'planned-repair', 'main-file-creation'];
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync('/tmp/lm-execution-preparation-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const texts = { 'game.js': 'export const feedback = "weak";\n', 'state.js': 'export const state = {};\n' };
  const files = Object.entries(texts).map(([path, text]) => ({ path, sha256: sha(text), bytes: Buffer.byteLength(text) }));
  const source = { files, sha256: goalDigest(files), totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    excluded: [], excludedCount: 0 };
  const goal = { id: 'goal', ...scope, status: 'active', evidencePolicy: 'artifact',
    objective: '持续按录屏开发并验证完整游戏', contractHash: sha('contract'),
    currentRunId: scope.runId, runtime: { sourceVersion: source.sha256, environmentVersion: sha('environment'),
      action: 'continue', validationDebt: 1, noProgressCheckpoints: 0 },
  } as unknown as AgentGoal;
  store.put('run', scope.ownerId, { id: scope.runId, goalId: goal.id, projectId: scope.projectId,
    sessionId: scope.sessionId, status: 'running' } as Run);
  const archive = new ToolContextArchive(store);
  let reads = 0;
  const read = (path: keyof typeof texts, stale = false) => {
    const text = texts[path], fileSha256 = stale ? sha('old contents') : sha(text);
    archive.save(scope, { id: 'read-' + reads++, name: 'read_file', arguments: { path } }, {
      content: [{ type: 'text', text: JSON.stringify(text) }],
      details: { inspection: { path, fileSha256, offset: 0, end: text.length, totalChars: text.length } },
    }, false, '2026-11-15T00:00:00Z');
  };
  const step: PlanStep = { id: 'feedback', status: 'in_progress', text: '使反馈符合阶段要求',
    acceptance: '当前文件已修正', action: 'edit', target: { path: 'game.js' },
    expectedEvidence: [{ kind: 'file', ref: 'game.js' }] };
  const plan = (steps: PlanStep[] = [step]) => store.put('agent-plan', scope.ownerId,
    { id: scope.sessionId, ...scope, goalId: goal.id, contractHash: goal.contractHash,
      revision: 3, steps } as unknown as AgentPlan);
  plan();
  const input: MainExecutionPreparationInput = {
    store, ...scope, engine: 'Web', source, focusAllowed: true, blockers: [],
    assetPrepared: false, integrationPrepared: false, collaborationGoal: goal,
    workflows: { goal: () => goal, executionFocusReview: () => undefined, guard: () => ({ allowed: true }) } as any,
    collaboration: { leases: { list: () => [] } } as any,
    tools: ['read_file', 'edit_file', 'write_file', 'record_progress', 'run_browser_playtest'],
    plugins: [{ id: 'writer', installed: true, enabled: true,
      tools: ['read_file', 'edit_file', 'write_file', 'run_browser_playtest'] }] as any,
    references: [], playtests: { goalPlaytests: () => [], ruleRecipe: () => undefined,
      firstPlaytestPreview: () => undefined, addedMediaSincePlaytest: () => undefined } as any,
    runIds: new Set([scope.runId]), workingSet: { scope, recentMain: [], maxBytes: 16000 },
    contractInUse: () => false, observeMainFiles: () => undefined,
  };
  const prepare = (changes: Partial<MainExecutionPreparationInput> = {}) => prepareMainExecutionCandidates({ ...input, ...changes });
  return { store, goal, source, scope, read, step, plan, input, prepare };
}
const record = (result: ReturnType<typeof prepareMainExecutionCandidates>, operation: string) =>
  result.records.find(r => r.facts.operation === operation)!;

test('blocked execution records every operation without querying candidates, permissions or working pages', t => {
  const f = fixture(t), never = () => assert.fail('blocked candidate must not query host authority');
  const result = f.prepare({ focusAllowed: false, blockers: ['plan-refresh-required'],
    workflows: { goal: never, executionFocusReview: never, guard: never },
    collaboration: { leases: { list: never } } as any, contractInUse: never });
  assert.equal(result.execution, undefined);
  assert.deepEqual(result.records.map(r => r.facts.operation), operations);
  for (const r of result.records) {
    assert.equal(r.status, 'blocked'); assert(r.reasons.includes('plan-refresh-required'));
  }
  const snapshot = mainPreparationSnapshot('run', result.records);
  verifyMainPreparation(JSON.parse(JSON.stringify(snapshot)), 'run');
  assert.equal(snapshot.executesTool, false); assert.equal(snapshot.progressGranted, false);
  assert.equal(f.store.list('goal-execution-focus', 'owner').length, 0);
});
test('prepared original slice read can precede assets only with current step, enabled reader and guard', t => {
  const f = fixture(t);
  const step: PlanStep = { id: 'play', status: 'in_progress', text: '检查全部原始切片页',
    acceptance: '规则语义仍需独立验证', action: 'playtest', target: { engine: 'browser' },
    expectedEvidence: [{ kind: 'playtest' }] };
  f.plan([step]);
  const focus = { key: sha('original-check-read'), sourceVersion: f.source.sha256, planRevision: 3,
    planStepId: step.id, planStepDefinitionHash: planStepDefinitionHash(step),
    tools: ['read_playtest_log'], editable: [], contextPages: [], text: 'HOST_SLICE',
    functionalSliceRead: { goalId: f.goal.id, contractHash: f.goal.contractHash!,
      environmentVersion: f.goal.runtime!.environmentVersion!, stepId: step.id,
      definitionHash: planStepDefinitionHash(step), contextSha256: sha('context'), jobSha256: sha('job'),
      args: { jobId: 'original-playtest', view: 'functional-slice' as const,
        sliceSelection: { sliceId: 'attack', checkId: 'hp' }, offset: 0 } } };
  const input: Partial<MainExecutionPreparationInput> = { assetPrepared: true,
    tools: ['read_playtest_log'], plugins: [{ installed: true, enabled: true, tools: ['read_playtest_log'] }] as any,
    functionalSliceRead: { focus, reasons: [] } };
  assert.equal(f.prepare(input).execution?.key, focus.key);
  for (const changes of [
    { plugins: [{ installed: true, enabled: false, tools: ['read_playtest_log'] }] as any },
    { integrationPrepared: true },
    { focusAllowed: false, blockers: ['contract-prerequisite-required'] },
    { workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } as any },
  ]) assert.equal(f.prepare({ ...input, ...changes }).execution, undefined);
  f.plan([{ ...step, dependsOn: ['missing'] }]);
  const blocked = f.prepare(input);
  assert.equal(blocked.execution, undefined);
  assert(record(blocked, 'functional-slice-read').reasons.some(r => r.includes('dependency:missing')));
});
test('native structural replay selects the pinned recipe once and keeps permission, source and baseline absence reasons', t => {
  const f = fixture(t), baselineId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', recipeSha = sha('native recipe');
  const replayStep: PlanStep = { id: 'replay', status: 'in_progress', text: '换一种说法', acceptance: '原输入通过',
    action: 'playtest', target: { engine: 'godot', sourceVersion: f.source.sha256,
      replayOf: baselineId, replayRecipeSha256: recipeSha }, expectedEvidence: [{ kind: 'playtest' }] };
  f.plan([replayStep]);
  const jobs = [{ id: baselineId, projectId: f.scope.projectId, sessionId: f.scope.sessionId, runId: f.scope.runId,
    status: 'passed', rendering: 'headless', inputActions: 1, nativeInputRecipe: {
      version: 'godot-input-recipe-v1', sha256: recipeSha, bytes: 100 } }];
  f.store.put('playtest', f.scope.ownerId, jobs[0]);
  const input: Partial<MainExecutionPreparationInput> = { engine: 'Godot',
    tools: ['run_godot_playtest'], plugins: [{ installed: true, enabled: true, tools: ['run_godot_playtest'] }] as any,
    playtests: { ...f.input.playtests, goalPlaytests: () => jobs } as any };
  const ready = f.prepare(input); assert(ready.execution?.replayEngine === 'godot');
  assert.equal(record(ready, 'structured-native-replay').facts.disposition, 'selected');
  assert(record(ready, 'first-godot-playtest').reasons.includes('earlier-execution-candidate-prepared'));
  const denied = f.prepare({ ...input, workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } as any });
  assert.equal(denied.execution, undefined);
  assert(record(denied, 'structured-native-replay').reasons.includes('native-replay-guard-rejected'));
  f.plan([{ ...replayStep, target: { ...replayStep.target, replayOf: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } }]);
  const unavailable = f.prepare(input);
  assert(record(unavailable, 'structured-native-replay').reasons.includes('native-replay-selected-baseline-missing'));
  f.plan([replayStep]);
  assert(claimExecutionFocus(f.store, 'owner', 'run', ready.execution!));
  dispatchExecutionFocus(f.store, 'owner', 'run', ready.execution!.key);
  f.plan([{ ...replayStep, text: 'English: check feedback', acceptance: 'same structural requirement' }]);
  const repeated = f.prepare(input);
  assert.equal(repeated.execution, undefined);
  assert(record(repeated, 'structured-native-replay').reasons.includes('claim-already-recorded'));
});
test('current first browser test with validation debt precedes assets without requiring a strategy review', t => {
  const f = fixture(t);
  f.goal.evidencePolicy = 'playtest';
  f.goal.checkpointCount = 1;
  f.goal.supervision = { enabled: true } as AgentGoal['supervision'];
  f.goal.runtime = { ...f.goal.runtime!, validationDebt: 4, checkpointId: 'preview-checkpoint',
    activeErrors: [], unresolvedChildren: 0, conflictedLeases: 0 };
  const cp = { id: 'preview-checkpoint', goalId: f.goal.id, contractHash: f.goal.contractHash,
    projectId: f.scope.projectId, sessionId: f.scope.sessionId, runId: f.scope.runId, sequence: 1,
    input: { phase: 'tool', sourceVersion: f.source.sha256,
      environmentVersion: f.goal.runtime.environmentVersion,
      operation: { name: 'start_game_preview', succeeded: true } }, runtime: f.goal.runtime };
  f.store.put('goal-checkpoint', f.scope.ownerId, { ...cp, sha256: goalDigest(cp) });
  f.plan([{ id: 'play', status: 'in_progress', action: 'playtest', target: { engine: 'browser' },
    text: '执行当前已接线源码的完整输入循环', acceptance: '原始输入及当前版本证据',
    expectedEvidence: [{ kind: 'playtest' }] }]);
  const preview = { id: 'preview', entry: 'game.js', active: true, busy: false, canClose: true,
    purpose: 'agent', projectId: f.scope.projectId, sessionId: f.scope.sessionId,
    runId: f.scope.runId, sourceSha256: f.source.sha256 };
  const changes = { assetPrepared: true,
    playtests: { ...f.input.playtests, firstPlaytestPreview: () => preview } as any };
  const ready = f.prepare(changes);
  assert(ready.execution?.firstPlaytest);
  assert.equal(ready.execution.reviewId, undefined);
  assert.equal(record(ready, 'first-browser-playtest').facts.disposition, 'selected');
  assert.equal(ready.records.filter(r => r.facts.operation === 'first-browser-playtest').length, 1);
  const denied = f.prepare({ ...changes, workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } as any });
  assert.equal(denied.execution, undefined);
  const integrating = f.prepare({ ...changes, integrationPrepared: true });
  assert.equal(integrating.execution, undefined);
  assert(record(integrating, 'first-browser-playtest').reasons.includes('integration-candidate-prepared'));
});
test('structured intent survives explanation rewrites and preparation never consumes its focus', t => {
  const f = fixture(t); f.read('game.js');
  const a = f.prepare(); assert(a.execution?.editBinding);
  f.plan([{ ...f.step, text: '读取？修复？试玩？这些词只用于说明',
    acceptance: '描述改变，精确目标和动作不变' }]);
  const b = f.prepare();
  assert.deepEqual(b.execution?.editBinding, a.execution.editBinding);
  assert.equal(b.execution?.key, a.execution.key);
  assert.deepEqual(b.execution?.tools, ['edit_file', 'record_progress']);
  assert.equal(record(b, 'planned-repair').facts.disposition, 'selected');
  assert.equal(record(b, 'main-file-creation').facts.disposition, 'deferred');
  assert.equal(f.store.list('goal-execution-focus', 'owner').length, 0);
  assert(claimExecutionFocus(f.store, 'owner', 'run', b.execution!));
  dispatchExecutionFocus(f.store, 'owner', 'run', b.execution!.key);
  const repeated = f.prepare();
  assert.equal(repeated.execution, undefined);
  assert(record(repeated, 'planned-repair').reasons.includes('repair-claim-already-recorded'));
});
test('unproved dependencies, stale source, lease and edit denial retain distinct absence reasons', t => {
  const f = fixture(t); f.read('game.js');
  f.plan([{ id: 'read', status: 'completed', text: '读取', acceptance: '读取', action: 'read',
    target: { path: 'state.js' }, expectedEvidence: [{ kind: 'file', ref: 'state.js' }] },
  { ...f.step, dependsOn: ['read'] }]);
  const blocked = f.prepare(); assert.equal(blocked.execution, undefined);
  assert(record(blocked, 'planned-repair').reasons.includes('active-ready-plan-step-missing'));
  f.plan();
  const stale = f.prepare({ workflows: { ...f.input.workflows,
    goal: () => ({ ...f.goal, runtime: { ...f.goal.runtime!, sourceVersion: sha('stale') } }) } });
  assert.equal(stale.execution, undefined);
  assert(record(stale, 'planned-repair').reasons.includes('runtime-source-mismatch'));
  const leased = f.prepare({ collaboration: { leases: { list: () => [{ path: 'game.js' }] } } as any });
  assert.equal(leased.execution, undefined);
  assert(record(leased, 'planned-repair').reasons.includes('repair-path-leased'));
  const denied = f.prepare({ workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } as any });
  assert.equal(denied.execution, undefined);
  assert(record(denied, 'planned-repair').reasons.includes('repair-edit-guard-rejected'));
  const noTool = f.prepare({ tools: ['read_file'] });
  assert.equal(noTool.execution, undefined);
  assert(record(noTool, 'planned-repair').reasons.includes('repair-tool-unavailable'));
});
test('declared current dependency is read before edit and dispatched read is never scheduled again', t => {
  const f = fixture(t); f.read('game.js');
  f.plan([{ ...f.step, target: { path: 'game.js', contextPaths: ['state.js'] } }]);
  const first = f.prepare(); assert.deepEqual(first.execution?.read, { path: 'state.js', offset: 0, limit: 4000 });
  assert.deepEqual(first.execution?.tools, ['read_file']);
  assert(claimExecutionFocus(f.store, 'owner', 'run', first.execution!));
  dispatchExecutionFocus(f.store, 'owner', 'run', first.execution!.key);
  f.read('state.js');
  const next = f.prepare(); assert(next.execution?.editBinding);
  assert.equal(next.execution?.read, undefined);
  assert.notEqual(next.execution?.key, first.execution!.key);
});
test('planned repair replaces only an unversioned replay and keeps the displaced candidate identity', t => {
  const f = fixture(t); f.read('game.js');
  const replay = goalExecutionFocus({ key: 'base', workingSet: { sourceVersion: f.source.sha256, entries: [] },
    tools: ['run_browser_playtest'], canEdit: () => false,
    replay: { replayOf: 'historical', expectedSourceSha256: f.source.sha256 } })!;
  const unversioned = f.prepare({ execution: replay });
  assert(unversioned.execution?.editBinding);
  assert.equal(record(unversioned, 'planned-repair').facts.replacesExecutionKey, replay.key);
  const versioned = { ...replay, planRevision: 3 };
  const retained = f.prepare({ execution: versioned });
  assert.equal(retained.execution, versioned);
  assert(record(retained, 'planned-repair').reasons.includes('versioned-execution-candidate-prepared'));
});
test('review replay yields to a current planned edit and archives both internal candidate decisions', t => {
  const f = fixture(t); f.read('game.js');
  f.goal.evidencePolicy = 'playtest';
  const historical = { id: 'historical', runId: 'run', sourceSha256: sha('old source'), status: 'passed',
    browserInputRecipe: { version: 'browser-input-recipe-v1', sha256: sha('sealed recipe'), bytes: 100 } };
  const result = f.prepare({
    workflows: { ...f.input.workflows, executionFocusReview: () => ({
      id: 'review', goalId: f.goal.id, contractHash: f.goal.contractHash,
      environmentVersion: f.goal.runtime!.environmentVersion, repairOnly: false,
    }) } as any,
    playtests: { ...f.input.playtests,
      goalPlaytests: (_: string, __: unknown, filter: any) => filter?.sourceSha256 ? [] : [historical],
      ruleRecipe: () => ({ playtestId: historical.id }),
    } as any,
  });
  assert(result.execution?.editBinding);
  const prior = record(result, 'reviewed-execution'), repair = record(result, 'planned-repair');
  assert.equal(prior.status, 'blocked'); assert.equal(prior.facts.disposition, 'deferred');
  assert(prior.reasons.includes('superseded-by-planned-repair'));
  assert.equal(repair.facts.replacesExecutionKey, prior.facts.key);
  assert.equal(repair.facts.disposition, 'selected');
});
test('main creation requires verified current dependency pages and one guarded missing path', t => {
  const f = fixture(t);
  f.plan([{ ...f.step, action: 'create', target: { path: 'bootstrap.js' } }]);
  const mainFiles = { sourceSha256: f.source.sha256, contractSha256: sha('contract'), missingPaths: ['bootstrap.js'],
    omittedMissingPaths: 0, presentPaths: ['state.js'], grantsPermissions: false };
  const absent = f.prepare({ observeMainFiles: () => mainFiles });
  assert.equal(absent.execution, undefined);
  assert(record(absent, 'main-file-creation').reasons.includes('current-main-dependency-pages-missing'));
  f.read('state.js', true);
  assert.equal(f.prepare({ observeMainFiles: () => mainFiles }).execution, undefined);
  f.read('state.js');
  const ready = f.prepare({ observeMainFiles: () => mainFiles });
  assert.equal(ready.execution?.createTarget, 'bootstrap.js');
  assert.deepEqual(ready.execution?.tools, ['write_file']);
  assert(claimExecutionFocus(f.store, 'owner', 'run', ready.execution!));
  dispatchExecutionFocus(f.store, 'owner', 'run', ready.execution!.key);
  const repeated = f.prepare({ observeMainFiles: () => mainFiles });
  assert.equal(repeated.execution, undefined);
  assert(record(repeated, 'main-file-creation').reasons.includes('creation-claim-already-recorded'));
});
test('a failed current reader retains completed candidates and identifies the unfinished operation without fallback', t => {
  const f = fixture(t), retained: Parameters<typeof mainPreparationSnapshot>[1][number][] = [];
  const original = Error('original host goal read failure');
  assert.throws(() => f.prepare({ onRecord: r => retained.push(r),
    workflows: { ...f.input.workflows, goal: () => { throw original; } } }), e => e === original);
  assert(retained.length > 0);
  const failed = retained.at(-1)!;
  assert.equal(failed.facts.operation, 'planned-repair');
  assert.equal(failed.status, 'unavailable');
  assert.deepEqual(failed.reasons, ['candidate-construction-incomplete']);
  const partial = mainPreparationSnapshot('run', retained);
  verifyMainPreparation(JSON.parse(JSON.stringify(partial)), 'run');
  assert.equal(partial.executesTool, false); assert.equal(partial.grantsAcceptance, false);
  assert.equal(f.store.list('goal-execution-focus', 'owner').length, 0);
});
test('current composite supplement uses structured browser actions independent of explanation', t => {
  const f = fixture(t); f.goal.evidencePolicy = 'playtest';
  const latestProbe = { id: 'passed', runId: 'run', status: 'passed', sourceSha256: f.source.sha256,
    browserInputRecipe: { version: 'browser-input-recipe-v1', sha256: sha('sealed recipe'), bytes: 100 } } as any;
  const changes = { latestProbe, reuse: { playtestId: latestProbe.id,
    observation: { sourceSha256: f.source.sha256, wideComposite: [{ composite: 'screen' }] } as any },
    playtests: { ...f.input.playtests, ruleRecipe: () => ({ playtestId: latestProbe.id }) } as any };
  for (const action of ['validate', 'playtest'] as const) {
    const runs = ['核对当前构建', '画面混合截图 visual screen globalCompositeOperation'].map(text => {
      f.plan([{ ...f.step, text, action, target: { engine: 'browser' },
        expectedEvidence: [{ kind: 'playtest' }] }]);
      return f.prepare(changes);
    });
    assert(runs[0].execution?.compositeOriginRefresh);
    assert.deepEqual(runs[0].execution, runs[1].execution);
    assert.equal(record(runs[0], 'browser-replay').facts.disposition, 'selected');
  }
  for (const action of ['read', 'edit'] as const) {
    f.plan([{ ...f.step, action, text: '混合截图 screen globalCompositeOperation，复验画面' }]);
    const noRun = f.prepare(changes);
    assert.equal(noRun.execution?.replay, undefined);
    assert(record(noRun, 'browser-replay').reasons.includes('replay-baseline-missing'));
  }
  f.plan([{ ...f.step, action: 'validate', target: { engine: 'godot' },
    text: '画面混合 visual', expectedEvidence: [{ kind: 'engine-job' }] }]);
  assert.equal(f.prepare(changes).execution?.replay, undefined);
});
test('structured composite supplement requires passed current unlocated samples and sealed command metadata', t => {
  const f = fixture(t); f.goal.evidencePolicy = 'playtest';
  f.plan([{ ...f.step, action: 'validate', target: { engine: 'browser' },
    expectedEvidence: [{ kind: 'playtest' }] }]);
  const latestProbe = { id: 'passed', runId: 'run', status: 'passed', sourceSha256: f.source.sha256,
    browserInputRecipe: { version: 'browser-input-recipe-v1', sha256: sha('sealed recipe'), bytes: 100 } } as any;
  const observation = { sourceSha256: f.source.sha256, wideComposite: [{ composite: 'screen' }] } as any;
  const playtests = { ...f.input.playtests, ruleRecipe: () => ({ playtestId: latestProbe.id }) } as any;
  const changes = { latestProbe, reuse: { playtestId: latestProbe.id, observation }, playtests };
  assert(f.prepare(changes).execution?.compositeOriginRefresh);
  for (const reuse of [undefined, { ...changes.reuse, playtestId: 'other' },
    { ...changes.reuse, observation: { ...observation, sourceSha256: sha('historical') } },
    { ...changes.reuse, observation: { ...observation, wideComposite: [] } },
    { ...changes.reuse, observation: { ...observation, wideComposite: [{ setter: { path: 'game.js', line: 1 } }] } }]) {
    assert.equal(f.prepare({ ...changes, reuse }).execution?.replay, undefined);
  }
  assert.equal(f.prepare({ ...changes, latestProbe: { ...latestProbe, status: 'failed' } }).execution?.replay, undefined);
  assert.equal(f.prepare({ ...changes, latestProbe: { ...latestProbe, sourceSha256: sha('historical') } }).execution?.replay, undefined);
  const noRecipe = f.prepare({ ...changes, latestProbe: { ...latestProbe, browserInputRecipe: undefined } });
  assert.equal(noRecipe.execution?.replay, undefined);
  assert(record(noRecipe, 'browser-replay').reasons.includes('replay-command-proof-incomplete'));
  f.plan([{ ...f.step, action: 'validate', target: { engine: 'browser', sourceVersion: sha('historical') },
    expectedEvidence: [{ kind: 'playtest' }] }]);
  assert.equal(f.prepare(changes).execution?.replay, undefined);
});

function motionReadFixture(t: { after: (fn: () => void) => void }) {
  const f = fixture(t), m = motionFixture(), c = { ...m.context, sourceVersion: f.source.sha256 };
  const backendSha256 = goalDigest('http://127.0.0.1:1');
  Object.assign(f.scope, { projectId: c.projectId, sessionId: c.sessionId });
  Object.assign(f.goal, { projectId: c.projectId, sessionId: c.sessionId });
  f.input.projectId = c.projectId; f.input.sessionId = c.sessionId;
  const key = { version: 'video-observation-v1', ownerId: f.scope.ownerId, backendSha256,
    projectId: c.projectId, sessionId: c.sessionId, mode: 'playtest', sourceVersion: c.sourceVersion,
    originalSha256: c.actual.originalSha256, parentManifestSha256: c.parentManifestSha256,
    playtestId: c.playtestId, clipId: c.clipId, videoReview: 'motion', referenceId: c.referenceId,
    referenceVersion: c.referenceVersion, referenceWindow: { startSeconds: 9, durationSeconds: 1, fps: 5 },
    window: { startSeconds: 2, durationSeconds: 1, fps: 5 } };
  const id = goalDigest(key);
  const intent = videoObservationIntentSchema.parse({ ...key, id, requestId: 'video-observation:' + id,
    purpose: 'vision', runId: f.scope.runId, jobId: m.job.id,
    windowManifestSha256: c.actual.windowManifestSha256,
    referenceWindowManifestSha256: c.reference.windowManifestSha256,
    expectedManifest: m.job.inputManifest, inputSha256: m.job.inputSha256, videoMotionReview: c });
  f.store.put('video-observation-intent', f.scope.ownerId, intent);
  const a = motionPlanAddress(intent)!;
  const step: PlanStep = { id: 'motion', status: 'in_progress', text: '确认阶段差距',
    acceptance: '原任务诊断保持不变', action: a.action, target: a.target, expectedEvidence: a.expectedEvidence };
  const save = (steps: PlanStep[] = [step], revision = 3) => f.store.put('agent-plan', f.scope.ownerId,
    { id: c.sessionId, sessionId: c.sessionId, projectId: c.projectId, goalId: f.goal.id,
      contractHash: f.goal.contractHash, revision, steps } as unknown as AgentPlan);
  const changes = { tools: ['get_perception_result'], backendSha256,
    plugins: [{ id: 'perception', installed: true, enabled: true, tools: ['get_perception_result'] }] as any,
    references: [{ id: c.referenceId, projectId: c.projectId, status: 'ready', sha256: c.referenceVersion }] as any };
  const prepare = (extra: Partial<MainExecutionPreparationInput> = {}) => f.prepare({ ...changes, ...extra });
  save();
  return { ...f, intent, step, save, changes, prepare };
}

test('structured motion read preserves original GET under rephrasing, wire arbitration and one-shot claims', t => {
  const f = motionReadFixture(t), first = f.prepare();
  assert.deepEqual(first.execution?.tools, ['get_perception_result']);
  const focus = first.execution!;
  assert.equal(record(first, 'motion-result-read').facts.disposition, 'selected');
  assert.equal(record(first, 'browser-replay').facts.disposition, 'deferred');
  f.save([{ ...f.step, text: '修复/创建/试玩只是说明', acceptance: '不同的说明，还是原诊断' }], 4);
  const next = f.prepare().execution!;
  assert.equal(next.key, focus.key);
  assert.equal(next.planRevision, 4);
  const available = availableMainRequestFocus({ execution: next }, {
    runId: f.scope.runId, goal: { id: f.goal.id, status: 'active', currentRunId: f.scope.runId,
      contractHash: f.goal.contractHash, sourceVersion: f.source.sha256,
      environmentVersion: f.goal.runtime!.environmentVersion },
    planRevision: 4, needsPlanRefresh: false, rebasePlanReady: false,
    failureNeedsPlanRefresh: false, dispositionWork: false, dependenciesReady: true,
    planIntent: { stepId: f.step.id, origin: 'structured', action: 'assess', target: f.step.target },
    handoffClaimed: () => false, executionClaimed: key => false,
  });
  assert.equal(available.execution, next);
  const payload = executionFocusPayload({ messages: [{ role: 'system', content: next.text }],
    tools: [{ type: 'function', function: { name: 'get_perception_result', parameters: { type: 'object' } } }] }, next)!;
  assert.equal(payload.tools[0].function.name, 'get_perception_result');
  assert.deepEqual(payload.tools[0].function.parameters.properties.jobId.enum, [f.intent.jobId]);
  assert(executionFocusAllows(next, 'get_perception_result', { jobId: f.intent.jobId }));
  assert.equal(executionFocusAllows(next, 'get_perception_result', { jobId: f.intent.jobId, waitSeconds: 25 }), false);
  assert.equal(executionFocusAllows(next, 'inspect_playtest_capture', { jobId: f.intent.jobId }), false);
  const messages: any[] = [{ role: 'system', content: next.text, timestamp: 1,
    toolsAdded: [{ name: 'get_perception_result', description: 'broad', parameters: { type: 'object' } }] }];
  assert.deepEqual(mainPreflightTools(messages, available)[0].parameters, payload.tools[0].function.parameters);
  assert.equal(f.store.list('goal-execution-focus', f.scope.ownerId).length, 0);
  assert(claimExecutionFocus(f.store, f.scope.ownerId, f.scope.runId, next));
  dispatchExecutionFocus(f.store, f.scope.ownerId, f.scope.runId, next.key);
  f.save([{ ...f.step, id: 'reworded', text: '再看同一个结果' }], 5);
  const repeated = f.prepare();
  assert.equal(repeated.execution, undefined);
  assert(record(repeated, 'motion-result-read').reasons.includes('claim-already-recorded'));
});

test('motion GET candidate requires dependencies, exact original intent, backend/reference/context and permission', t => {
  const f = motionReadFixture(t), check = (extra: Partial<MainExecutionPreparationInput>, reason: string) => {
    const result = f.prepare(extra);
    assert.equal(result.execution, undefined);
    assert(record(result, 'motion-result-read').reasons.includes(reason),
      JSON.stringify(record(result, 'motion-result-read')));
  };
  check({ backendSha256: sha('other') }, 'motion-intent-scope-mismatch');
  check({ tools: [] }, 'motion-result-tool-unavailable');
  check({ plugins: [] }, 'motion-result-tool-unavailable');
  check({ workflows: { ...f.input.workflows, guard: () => ({ allowed: false }) } as any }, 'motion-result-guard-rejected');
  check({ references: [{ ...f.changes.references[0], sha256: sha('other') }] as any }, 'motion-reference-version-mismatch');
  f.save([{ ...f.step, target: { ...f.step.target, motionContextSha256: sha('other') } }]);
  check({}, 'motion-intent-target-mismatch');
  f.save([{ ...f.step, target: { ...f.step.target, sourceVersion: sha('old') } }]);
  check({}, 'motion-plan-source-mismatch');
  const dependency: PlanStep = { id: 'dep', action: 'read', target: { path: 'state.js' },
    status: 'completed', text: '原依赖', acceptance: '真实文件', expectedEvidence: [{ kind: 'file', ref: 'state.js' }] };
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  check({}, 'motion-plan-dependency-incomplete');
  dependency.completion = { at: '2026-11-15', definitionHash: planStepDefinitionHash(dependency),
    evidence: [{ kind: 'file', ref: 'state.js', sha256: sha('file'), summary: 'host receipt' }] };
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  check({}, 'dependency:dep:completion-sourceVersion-mismatch');
  Object.assign(dependency.completion, { goalId: f.goal.id, contractHash: f.goal.contractHash,
    sourceVersion: f.goal.runtime!.sourceVersion, environmentVersion: f.goal.runtime!.environmentVersion });
  Object.assign(dependency.completion.evidence[0], { sourceVersion: f.goal.runtime!.sourceVersion,
    environmentVersion: f.goal.runtime!.environmentVersion });
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  assert(f.prepare().execution);
  const oldEnvironment = dependency.completion.environmentVersion;
  dependency.completion.environmentVersion = sha('old environment');
  f.save([dependency, { ...f.step, dependsOn: ['dep'] }]);
  check({}, 'dependency:dep:completion-environmentVersion-mismatch');
  dependency.completion.environmentVersion = oldEnvironment;
  f.save();
  f.store.put('video-observation-intent', f.scope.ownerId, { ...f.intent, id: sha('duplicate') });
  check({}, 'motion-original-intent-not-unique');
  f.store.remove('video-observation-intent', sha('duplicate'), f.scope.ownerId);
  f.store.put('video-observation-intent', f.scope.ownerId, { ...f.intent, inputSha256: 'invalid' });
  check({}, 'motion-original-intent-invalid');
  assert.equal(f.store.list('goal-execution-focus', f.scope.ownerId).length, 0);
});
