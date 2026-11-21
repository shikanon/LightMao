import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mainActionSnapshot, arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { selectMainRequestFocus, availableMainRequestFocus, mainRequestFocusPayload,
  type MainRequestFocusCandidates, type MainRequestFocusScope } from '../apps/agent/main-preflight-focus.ts';
import type { GameAssetHandoffFocus } from '../apps/agent/game-asset-handoff-focus.ts';
import type { SourceIntegrationFocus } from '../apps/agent/subagent-source-integration-focus.ts';
import { goalExecutionFocus, type GoalExecutionFocus } from '../apps/agent/goal-execution-focus.ts';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const scope = (): MainRequestFocusScope => ({
  runId: 'run', goal: { id: 'goal', status: 'active', currentRunId: 'run',
    contractHash: sha('contract'), sourceVersion: sha('source') }, planRevision: 3,
  needsPlanRefresh: false, rebasePlanReady: false, failureNeedsPlanRefresh: false, dispositionWork: false,
  integrationClaimed: () => false, handoffClaimed: () => false, executionClaimed: () => false,
});
const asset = (): GameAssetHandoffFocus => ({ key: sha('asset'), goalId: 'goal', contractHash: sha('contract'),
  sourceVersion: sha('source'), taskId: 'task', taskSha256: sha('task'), manifestPath: 'assets/pack.json',
  manifestSha256: sha('pack'), text: 'HOST_ASSET', tools: ['verify_subagent_result'], mode: 'metadata-verify',
  metadataTask: { taskId: 'task', tool: 'verify_subagent_result' }, merge: { playtestId: 'test', consumed: [] } });
function prepared(): MainRequestFocusCandidates {
  const handoff = asset();
  const execution = goalExecutionFocus({ key: sha('execution'), tools: ['write_file'], canEdit: () => false,
    workingSet: { sourceVersion: sha('source'), entries: [{
      key: 'page', name: 'read_file', ref: 'archive', path: 'src/state.js', fileSha256: sha('state'),
      contents: 'export const state = 1;', offset: 0, end: 23, currentFileVerified: true,
    }] },
    plannedCreation: { path: 'src/main.js', planRevision: 3, presentPaths: ['src/state.js'],
      step: { id: 'create', text: '建立主入口', status: 'in_progress', acceptance: '真实启动',
        action: 'create', target: { path: 'src/main.js' }, expectedEvidence: [{ kind: 'file', ref: 'src/main.js' }] } } });
  assert(execution);
  const integration = { key: sha('integration'), runId: 'run', goalId: 'goal', contractHash: sha('contract'),
    sourceVersion: sha('source'), planRevision: 3, text: 'HOST_INTEGRATION' } as SourceIntegrationFocus;
  return { integration, handoff, execution };
}
function wire(p: MainRequestFocusCandidates) {
  return { messages: [{ role: 'system', content: [p.handoff?.text, p.execution?.text].join('\n') }],
    tools: ['verify_subagent_result', 'write_file'].map(name => ({ type: 'function', function: {
      name, description: name, parameters: { type: 'object', properties: { content: { type: 'string' } } },
    } })), tool_choice: 'auto' };
}
test('immutable snapshots replay deterministic priority and retain all deferred and failed guard reasons', () => {
  const p = prepared(), s = scope();
  const snapshot = mainActionSnapshot(p, s), decision = arbitrateMainActions(snapshot);
  assert.equal(decision.selected?.kind, 'integration');
  assert.equal(decision.candidates.find(c => c.kind === 'asset')?.status, 'deferred');
  assert.match(decision.candidates.find(c => c.kind === 'execution')!.reason, /higher-priority:integration/);
  s.goal!.sourceVersion = sha('changed');
  assert.equal(snapshot.goal?.sourceVersion, sha('source'));
  assert(Object.isFrozen(snapshot.goal));
  assert.throws(() => snapshot.candidates.push({ kind: 'continue', priority: 999, key: 'fake', reasons: [] }));
  assert.deepEqual(arbitrateMainActions(JSON.parse(JSON.stringify(snapshot))), decision);
  assert.throws(() => arbitrateMainActions({ ...snapshot, planRevision: 4 }), /哈希/);
  const changed = arbitrateMainActions(mainActionSnapshot(p, { ...s, needsPlanRefresh: true,
    integrationAllowed: false, dependenciesReady: false, executionClaimed: () => true }));
  const reasons = changed.candidates.find(c => c.kind === 'execution')!.reasons;
  assert(reasons.includes('source-version-changed') && reasons.includes('claim-already-recorded') &&
    reasons.includes('plan-dependency-incomplete') && reasons.includes('plan-refresh-required'));
  assert.equal(changed.selected?.kind, 'refresh-plan');
  assert.deepEqual(arbitrateMainActions(JSON.parse(JSON.stringify(changed.snapshot))), changed);
});
test('unreviewed first browser test requires exact Goal, environment, checkpoint and structured plan bindings', () => {
  const s = scope();
  s.goal!.environmentVersion = sha('environment');
  s.goal!.checkpointId = 'preview-checkpoint';
  s.planIntent = { stepId: 'play', origin: 'structured', action: 'playtest', target: { engine: 'browser' } };
  const firstPlaytest = { previewId: 'preview', entry: 'index.html', expectedSourceSha256: sha('source'),
    checkpointId: 'preview-checkpoint', binding: { goalId: 'goal', contractHash: sha('contract'),
      runId: 'run', environmentVersion: sha('environment') } };
  const execution: GoalExecutionFocus = { key: sha('first-browser'), sourceVersion: sha('source'),
    planRevision: 3, planStepId: 'play', text: 'HOST_FIRST_BROWSER', tools: ['run_browser_playtest'],
    editable: [], contextPages: [], firstPlaytest };
  assert.equal(availableMainRequestFocus({ execution }, s).execution, execution);
  for (const changes of [
    { firstPlaytest: { ...firstPlaytest, binding: undefined } },
    { firstPlaytest: { ...firstPlaytest, checkpointId: 'old-preview' } },
    { firstPlaytest: { ...firstPlaytest, binding: { ...firstPlaytest.binding, goalId: 'foreign-goal' } } },
    { firstPlaytest: { ...firstPlaytest, binding: { ...firstPlaytest.binding, contractHash: sha('other contract') } } },
    { firstPlaytest: { ...firstPlaytest, binding: { ...firstPlaytest.binding, runId: 'other-run' } } },
    { firstPlaytest: { ...firstPlaytest, binding: { ...firstPlaytest.binding, environmentVersion: sha('other environment') } } },
    { planStepId: 'other-step' }, { planRevision: undefined },
  ]) assert.equal(availableMainRequestFocus({ execution: { ...execution, ...changes } }, s).execution, undefined);
  assert.equal(availableMainRequestFocus({ execution }, { ...s, planIntent: {
    ...s.planIntent, action: 'read', target: { path: 'index.html' } } }).execution, undefined);
  assert.equal(availableMainRequestFocus({ execution }, { ...s, dependenciesReady: false }).execution, undefined);
});
test('current original slice reading precedes assets and retains exact Goal, plan and dependency authority', () => {
  const s = scope(); s.goal!.environmentVersion = sha('environment');
  s.planIntent = { stepId: 'play', origin: 'structured', action: 'playtest', target: { engine: 'browser' } };
  const functionalSliceRead = {
    goalId: 'goal', contractHash: sha('contract'), environmentVersion: sha('environment'),
    stepId: 'play', definitionHash: sha('step'), contextSha256: sha('context'), jobSha256: sha('job'),
    args: { jobId: 'playtest', view: 'functional-slice' as const,
      sliceSelection: { sliceId: 'attack', checkId: 'hp' }, offset: 0 },
  };
  const execution: GoalExecutionFocus = { key: sha('slice-read'), sourceVersion: sha('source'),
    planRevision: 3, functionalSliceRead, text: 'HOST_SLICE_READ', tools: ['read_playtest_log'],
    editable: [], contextPages: [] };
  const p = { execution, handoff: asset() };
  const result = arbitrateMainActions(mainActionSnapshot(p, s));
  assert.equal(result.selected?.kind, 'execution');
  assert.equal(result.candidates.find(c => c.kind === 'execution')?.priority, 95);
  assert.equal(availableMainRequestFocus(p, s).verificationFirst, true);
  for (const changes of [
    { functionalSliceRead: { ...functionalSliceRead, goalId: 'foreign' } },
    { functionalSliceRead: { ...functionalSliceRead, contractHash: sha('changed') } },
    { functionalSliceRead: { ...functionalSliceRead, environmentVersion: sha('changed') } },
    { functionalSliceRead: { ...functionalSliceRead, stepId: 'other-step' } },
    { sourceVersion: sha('changed') }, { planRevision: 4 },
  ]) assert.equal(availableMainRequestFocus({ execution: { ...execution, ...changes } }, s).execution, undefined);
  for (const changed of [
    { ...s, needsPlanRefresh: true }, { ...s, dependenciesReady: false },
    { ...s, dispositionWork: true }, { ...s, executionClaimed: () => true },
  ]) assert.equal(availableMainRequestFocus({ execution }, changed).execution, undefined);
});
test('final projection records missing anchors, claims only a viable selected action and suppresses repeated attempts', () => {
  const p = prepared(), s = scope(), observations: unknown[] = [], claims: string[] = [];
  // Keep a complete focus for wire projection; authority-disabled integration
  // is retained as an unavailable candidate with an explicit reason.
  s.integrationAllowed = false;
  const select = () => selectMainRequestFocus(wire(p), {
    current: () => ({ prepared: p, scope: s }), finalize: payload => payload,
    claim: selected => { claims.push(selected.kind); s.handoffClaimed = () => true; return true; },
    observe: (decision, observation) => observations.push(observation || decision),
  });
  const first = select();
  assert.equal(first.selected?.kind, 'asset');
  assert.deepEqual(claims, ['asset']);
  assert.equal(first.decision.candidates.find(c => c.kind === 'integration')?.reason, 'integration-authority-changed');
  const next = availableMainRequestFocus(p, s);
  assert.equal(next.handoff, undefined);
  assert(next.execution);
  assert.equal(mainRequestFocusPayload(wire(p), next)?.kind, 'execution');
  assert(observations.some(o => (o as { reason?: string }).reason === 'atomic-claim-recorded'));
});
test('failed claim re-arbitrates lower ready candidates, failed final budget never claims, and missing anchors remain explained', () => {
  const p = prepared(); p.integration = undefined;
  const s = scope(), claims: string[] = [], observations: { reason?: string }[] = [];
  const result = selectMainRequestFocus(wire(p), {
    current: () => ({ prepared: p, scope: s }), finalize: payload => payload,
    claim: selected => { claims.push(selected.kind); return selected.kind === 'execution'; },
    observe: (_, o) => { if (o) observations.push(o); },
  });
  assert.equal(result.selected?.kind, 'execution');
  assert.deepEqual(claims, ['asset', 'execution']);
  assert.equal(result.decision.candidates.find(c => c.kind === 'asset')?.reason, 'atomic-claim-rejected');
  assert(observations.some(o => o.reason === 'atomic-claim-rejected'));
  assert.throws(() => selectMainRequestFocus(wire(p), {
    current: () => ({ prepared: p, scope: s }), finalize: () => { throw Error('actual budget rejection'); },
    claim: () => assert.fail('budget rejection cannot claim'), observe: () => {},
  }), /budget rejection/);
  const missing = { ...wire(p), messages: [{ role: 'system', content: p.execution!.text }] };
  const fallback = selectMainRequestFocus(missing, {
    current: () => ({ prepared: p, scope: s }), finalize: payload => payload, claim: () => true, observe: () => {},
  });
  assert.equal(fallback.selected?.kind, 'execution');
  assert.equal(fallback.decision.candidates.find(c => c.kind === 'asset')?.reason, 'host-anchor-or-tool-declaration-missing');
});
