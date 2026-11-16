import test from 'node:test';
import assert from 'node:assert/strict';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { mainPreparationSnapshot, preparationRecord } from '../apps/agent/main-request-preparation.ts';
import { mainActionSnapshot, arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';
import { prepareMainRequestContext, refreshMainGoalContext } from '../apps/agent/main-request-context.ts';
import { prepareMainSourceIntake } from '../apps/agent/main-request-source-intake.ts';
import { prepareMainSourceDeliveries } from '../apps/agent/main-request-source-deliveries.ts';
import { prepareMainSourceIntegration } from '../apps/agent/main-request-source-integration.ts';
import { prepareMainDisposition } from '../apps/agent/main-request-disposition.ts';
import { prepareMainAssetCandidates } from '../apps/agent/main-request-asset-candidates.ts';
import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { MainRequestFocusScope } from '../apps/agent/main-preflight-focus.ts';
const scope: MainRequestFocusScope = {
  runId: 'run', goal: { id: 'goal', status: 'active', currentRunId: 'run' },
  needsPlanRefresh: false, rebasePlanReady: false, failureNeedsPlanRefresh: false, dispositionWork: false,
  handoffClaimed: () => false, executionClaimed: () => false,
};
test('request preparation reasons are immutable, nested hash checked and replayable without changing readiness', () => {
  const records = [preparationRecord('intake', 'unavailable', ['consistent-intake-read-failed'],
    { sourceVersion: goalDigest('source') }, 'integration'),
    preparationRecord('asset', 'blocked', ['writer-disabled'], {}, 'asset')];
  const preparation = mainPreparationSnapshot('run', records);
  const snapshot = mainActionSnapshot({}, { ...scope, preparation });
  records[0].reasons.push('later'); records.length = 0;
  const decision = arbitrateMainActions(snapshot);
  assert.deepEqual(arbitrateMainActions(JSON.parse(JSON.stringify(snapshot))), decision);
  assert.equal(decision.selected?.kind, 'continue');
  assert(decision.candidates.find(c => c.kind === 'integration')!.reasons.includes('intake:consistent-intake-read-failed'));
  assert(decision.candidates.find(c => c.kind === 'asset')!.reasons.includes('asset:writer-disabled'));
  assert.equal(preparation.progressGranted, false); assert.equal(preparation.executesTool, false);
  assert.throws(() => preparation.records[0].reasons.push('tamper'));
  assert.throws(() => mainActionSnapshot({}, { ...scope, runId: 'other', preparation }), /身份/);
  const broken = structuredClone(snapshot); broken.preparation!.records[0].status = 'ready';
  const { sha256: _, ...body } = broken; broken.sha256 = goalDigest(body);
  assert.throws(() => arbitrateMainActions(broken), /哈希/);
});
test('context stage keeps SDK tool pairing and refreshes current policy without touching persisted history', () => {
  const messages: AgentMessage[] = [
    { role: 'system', content: 'old prose', timestamp: 1, sections: { agentPolicy: 'policy', durableGoal: 'old' },
      toolsAdded: [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }] },
    { role: 'user', content: '继续', timestamp: 2 },
  ];
  const before = structuredClone(messages);
  const prepared = prepareMainRequestContext(messages, { plugins: [{
    id: 'collaboration', installed: true, enabled: true, tools: ['record_subagent_disposition'],
  }] } as any);
  const refreshed = refreshMainGoalContext(prepared.messages, {
    policy: { objective: '<全目标>', needsPlanRefresh: true }, nextDirective: { action: 'replan' },
    needsPlanRefresh: true, progressReport: false,
  });
  assert(prepared.collaborationEnabled && prepared.dispositionEnabled);
  assert.equal(getCurrentSystemMessage(refreshed)?.content, '');
  assert(getCurrentSystemMessage(refreshed)?.sections?.durableGoal?.includes('\\u003c全目标>'));
  assert(getCurrentSystemMessage(refreshed)?.sections?.rollingPlanCheckpoint?.includes('update_plan'));
  assert.deepEqual(getCurrentTools(refreshed).map(t => t.name), ['read_file']);
  assert.deepEqual(messages, before); assert.equal(refreshed[1], messages[1]);
});
test('blocked intake/integration/disposition stages cannot read source, evaluate a task or reuse diagnostic authority', async () => {
  const never = () => assert.fail('blocked preparation must not execute');
  const intake = await prepareMainSourceIntake({ blockers: ['intake-tool-unavailable'],
    deliveries: [{ status: 'available' }], readSource: never } as any);
  assert.equal(intake.refreshed, false);
  assert.deepEqual(intake.record.reasons, ['intake-tool-unavailable']);
  const integration = prepareMainSourceIntegration({ store: {} as any, blockers: ['effects-pending'],
    deliveries: [{ status: 'available' }] as any, state: never });
  assert.equal(integration.focus, undefined);
  const disposition = await prepareMainDisposition({ blockers: ['disposition-disabled'], readSource: never } as any);
  assert.equal(disposition.work, undefined);
});
test('intake failed real reader clears old evidence and reports failure; absent delivery never fingerprints', async () => {
  const source = { files: [], sha256: goalDigest([]) };
  const previous = { proof: { sha256: 'bad-old-proof' } };
  let reads = 0;
  const input = { blockers: [], previous, ownerId: 'owner', projectId: 'project', sessionId: 'session',
    runId: 'run', goalId: 'goal', contractHash: goalDigest('contract'),
    readSource: async () => { reads++; return source; },
    deliveries: [{ status: 'available', taskId: 'task', taskStatus: 'reported', goalId: 'goal',
      contractHash: goalDigest('contract'), taskSha256: goalDigest('task'), privateSourceSha256: goalDigest('private'),
      files: [{ path: 'main.js' }], referenceOnly: true, grantsAcceptance: false,
      grantsPermissions: false, taskStatusChanged: false }],
    service: { tasks: () => { throw Error('original consistency failure'); } },
  };
  const failed = await prepareMainSourceIntake(input as any);
  assert.equal(reads, 1); assert.equal(failed.intake, undefined); assert.equal(failed.refreshed, true);
  assert.equal(failed.record.status, 'unavailable'); assert.equal((failed.error as Error).message, 'original consistency failure');
  const absent = await prepareMainSourceIntake({ ...input, deliveries: [] } as any);
  assert.equal(reads, 1); assert.equal(absent.intake, previous); assert.equal(absent.refreshed, false);
});
test('delivery preparation preserves eligible order and two-delivery boundary, keeps excluded reasons and report is read only', async () => {
  const calls: string[] = [];
  const tasks = ['first', 'second', 'third', 'settled', 'wrong-goal', 'empty'].map(id => ({
    id, status: 'reported', goalBinding: { goalId: id === 'wrong-goal' ? 'other' : 'goal', contractHash: 'contract' },
    changes: id === 'empty' ? [] : [{ path: id + '.js' }],
  }));
  const input = { store: {} as any, owner: 'owner', projectId: 'project', sessionId: 'session',
    goal: { id: 'goal', contractHash: 'contract' } as any, progressReport: false, tasks: tasks as any,
    changes: {} as any, service: {
      get: () => assert.fail('reported tasks need no stopped-source lookup'),
      taskSettlement: (_: string, __: string, id: string) => ({ settled: id === 'settled' }),
      sourceDeliveryContext: async (_: string, __: string, ___: string, id: string) => {
        calls.push(id); return { taskId: id, status: 'available' };
      },
    } as any };
  const observed = await prepareMainSourceDeliveries(input);
  assert.deepEqual(calls, ['first', 'second']);
  assert.deepEqual(observed.deliveries.map(d => d.taskId), calls);
  assert(observed.records.some(r => r.facts.taskId === 'third' && r.reasons.includes('request-delivery-limit')));
  assert(observed.records.some(r => r.facts.taskId === 'settled' && r.reasons.includes('task-already-settled')));
  assert(observed.records.some(r => r.facts.taskId === 'wrong-goal' && r.reasons.includes('task-goal-binding-mismatch')));
  assert(observed.records.some(r => r.facts.taskId === 'empty' && r.reasons.includes('source-changes-missing')));
  await prepareMainSourceDeliveries({ ...input, progressReport: true });
  assert.deepEqual(calls, ['first', 'second']);
});
test('asset pipeline keeps an existing execution candidate and records absent sealed inputs without creating authority', () => {
  const execution = { key: 'existing-execution' };
  const source = { files: [], sha256: goalDigest([]) };
  const result = prepareMainAssetCandidates({
    input: { store: {}, owner: 'owner', goalId: 'goal', contractHash: 'contract', source, inventory: undefined,
      deliveries: [], tools: [], readReference: () => undefined, canImport: () => false },
    execution, goal: { id: 'goal', contractHash: 'contract', projectId: 'project', sessionId: 'session' },
    inventory: { sourceSha256: source.sha256, hasScopedPreparedMotion: false },
    engine: 'Web', focusAllowed: false, canPlanAssetAssembly: false,
    workingSet: { store: {} }, needsPlanRefresh: true,
  } as any);
  assert.equal(result.execution, execution); assert.equal(result.handoff, undefined);
  assert(result.records.some(r => r.reasons.includes('sealed-asset-manifest-missing')));
  assert(result.records.every(r => r.status !== 'ready'));
});
