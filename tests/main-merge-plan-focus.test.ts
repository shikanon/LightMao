import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { AgentGoal, AgentPlan, Run } from '../packages/shared/types.ts';
import { Store } from '../packages/shared/store.ts';
import { mainMergePlanFocus } from '../apps/agent/main-merge-plan-focus.ts';
import type { MainChangeReceipt } from '../apps/agent/main-change-receipt.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { claimExecutionFocus, executionFocusAllows, executionFocusPayload } from '../apps/agent/goal-execution-focus.ts';
import { availableMainRequestFocus } from '../apps/agent/main-preflight-focus.ts';

function boundary() {
  const file = { path: 'gameplay/game.js', sha256: goalDigest('generic fixture source'), bytes: 32 };
  const source = { files: [file], sha256: goalDigest([file]), totalBytes: 32, excluded: [], excludedCount: 0 };
  const goal = { id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(),
    currentRunId: randomUUID(), status: 'active', contractHash: goalDigest('user contract'),
    runtime: { sourceVersion: source.sha256, action: 'verify' },
  } as AgentGoal;
  const run = { id: goal.currentRunId, status: 'running', workMode: 'goal',
    goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
  } as Run;
  const plan = { id: goal.sessionId, projectId: goal.projectId, sessionId: goal.sessionId,
    goalId: goal.id, contractHash: goal.contractHash, revision: 2,
    steps: [{ id: 'merge', text: '合并 gameplay/game.js，随后验证完整游戏',
      acceptance: '实际入口、动作、画面和完整同步音轨仍未验证', status: 'in_progress' }],
  } as AgentPlan;
  const changes: MainChangeReceipt = {
    protocol: 'main-change-receipt-v1', status: 'available',
    binding: { goalId: goal.id, contractHash: goal.contractHash!, projectId: goal.projectId, sessionId: goal.sessionId },
    current: { runId: run.id, validity: 'recorded_only', operations: [{
      tool: 'apply_subagent_changes', archiveRef: goalDigest('actual archive'),
      payloadSha256: goalDigest('original payload'), at: new Date().toISOString(),
      path: file.path, sha256: file.sha256, mergedFile: {
        taskId: randomUUID(), checkpointId: randomUUID(), beforeSha256: null,
        afterSha256: file.sha256, totalFiles: 1,
      },
    }] },
    recent: [], omitted: 0, damaged: 0, unknown: 0, failed: 0,
    excludedRuns: 0, olderRunsOmitted: 0, diagnosticOnly: true, grantsAcceptance: false,
  };
  return { goal, run, plan, source, changes, tools: ['update_plan', 'read_file'], allowed: true };
}

test('authenticated original merge bytes offer an ordinary model-authored plan reconciliation', () => {
  const b = boundary(), before = JSON.stringify(b), focus = mainMergePlanFocus(b);
  assert(focus);
  assert.deepEqual(focus.tools, ['update_plan']);
  assert.equal(focus.planOperation?.archiveRef, b.changes.current!.operations[0].archiveRef);
  assert.equal(focus.planOperation?.originalRunId, b.run.id);
  assert.equal(JSON.stringify(b), before);
  const parameters = { type: 'object', properties: {
    objective: { type: 'string' }, contractHash: { type: 'string' }, steps: { type: 'array' },
  }, required: ['objective', 'steps'] };
  const wire = executionFocusPayload({ messages: [{ role: 'system', content: focus.text }],
    tools: ['update_plan', 'read_file'].map(name => ({ type: 'function', function: { name, parameters } })),
  }, focus)!;
  assert.deepEqual(wire.tools.map(t => t.function.name), ['update_plan']);
  assert.deepEqual(wire.tools[0].function.parameters, parameters);
  assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'update_plan' } });
  assert(executionFocusAllows(focus, 'update_plan', { steps: b.plan.steps }));
  assert(!executionFocusAllows(focus, 'apply_subagent_changes', {}));
  for (const changed of [
    { allowed: false }, { tools: ['read_file'] },
    { goal: { ...b.goal, status: 'interrupted' as const } },
    { run: { ...b.run, workMode: 'plan' as const } },
    { goal: { ...b.goal, runtime: { ...b.goal.runtime!, action: 'rebase' as const } } },
    { plan: { ...b.plan, contractHash: goalDigest('different contract') } },
    { plan: { ...b.plan, sessionId: randomUUID() } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], status: 'pending' as const }] } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '读取 gameplay/game.js，核对合并结果' }] } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '合并 other/file.js' }] } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '合并 gameplay/game.js.backup' }] } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '合并 gameplay/game.js/other.js' }] } },
    { plan: { ...b.plan, steps: [{ ...b.plan.steps[0], text: '合并 gameplay/game.js 如果后续角色允许' }] } },
    { changes: { ...b.changes, status: 'unavailable' as const } },
    { changes: { ...b.changes, binding: { ...b.changes.binding!, goalId: randomUUID() } } },
    { changes: { ...b.changes, current: { ...b.changes.current!, runId: randomUUID() } } },
    { changes: { ...b.changes, current: { ...b.changes.current!, operations: [] } } },
    { changes: { ...b.changes, current: { ...b.changes.current!, operations: [
      { ...b.changes.current!.operations[0], tool: 'write_file' as const },
    ] } } },
    { changes: { ...b.changes, current: { ...b.changes.current!, operations: [
      { ...b.changes.current!.operations[0], mergedFile: {
        ...b.changes.current!.operations[0].mergedFile!, totalFiles: 2,
      } },
    ] } } },
    { source: { ...b.source, sha256: goalDigest('wrong snapshot') } },
  ]) assert.equal(mainMergePlanFocus({ ...b, ...changed }), undefined);
  const driftFile = { ...b.source.files[0], sha256: goalDigest('new actual file') };
  const drift = { ...b.source, files: [driftFile], sha256: goalDigest([driftFile]) };
  assert.equal(mainMergePlanFocus({ ...b, source: drift,
    goal: { ...b.goal, runtime: { ...b.goal.runtime!, sourceVersion: drift.sha256 } } }), undefined);
});

test('historical reconciliation requires the entire original group to match current source and preserves its run', () => {
  const b = boundary(), originalRunId = randomUUID();
  const sibling = { path: 'gameplay/sibling.js', sha256: goalDigest('unchanged sibling'), bytes: 20 };
  const source = { ...b.source, files: [...b.source.files, sibling],
    sha256: goalDigest([...b.source.files, sibling]) };
  const original = b.changes.current!.operations[0];
  const operations = [{ ...original, mergedFile: { ...original.mergedFile!, totalFiles: 2 } },
    { ...original, path: sibling.path, sha256: sibling.sha256,
      mergedFile: { ...original.mergedFile!, afterSha256: sibling.sha256, totalFiles: 2 } }];
  const history = { runId: originalRunId, validity: 'historical_not_current' as const,
    sourceVersion: goalDigest('earlier source differs'), operations };
  const input = { ...b, source,
    goal: { ...b.goal, runtime: { ...b.goal.runtime!, sourceVersion: source.sha256 } },
    changes: { ...b.changes, current: { ...b.changes.current!, operations: [] }, recent: [history] } };
  const before = JSON.stringify(input), focus = mainMergePlanFocus(input)!;
  assert(focus);
  assert.equal(focus.planOperation!.originalRunId, originalRunId);
  assert.equal(focus.sourceVersion, source.sha256);
  assert.equal(focus.planOperation!.files.length, 2);
  assert.equal(JSON.stringify(input), before);
  for (const recent of [
    [{ ...history, validity: 'recorded_only' as const }],
    [{ ...history, runId: b.run.id }],
    [{ ...history, runId: 'unbound-run' }],
    [{ ...history, operations: operations.slice(0, 1) }],
    [{ ...history, operations: [operations[0], operations[0]] }],
    [{ ...history, operations: [operations[0], { ...operations[1],
      payloadSha256: goalDigest('different payload') }] }],
  ]) assert.equal(mainMergePlanFocus({ ...input, changes: { ...input.changes, recent } }), undefined);
  const changedSibling = { ...sibling, sha256: goalDigest('current sibling changed') };
  const drift = { ...source, files: [source.files[0], changedSibling],
    sha256: goalDigest([source.files[0], changedSibling]) };
  assert.equal(mainMergePlanFocus({ ...input, source: drift,
    goal: { ...input.goal, runtime: { ...input.goal.runtime!, sourceVersion: drift.sha256 } } }), undefined);
  const current = mainMergePlanFocus({ ...input,
    changes: { ...input.changes, current: b.changes.current } })!;
  assert.equal(current.planOperation!.originalRunId, b.run.id, 'A valid current operation has priority');
});

test('restating an already claimed merge cannot release another plan opportunity', async () => {
  const b = boundary(), focus = mainMergePlanFocus(b)!;
  const newRun = { ...b.run, id: randomUUID() };
  const file = { path: 'unrelated.txt', sha256: goalDigest('unrelated new file'), bytes: 4 };
  const source = { ...b.source, files: [...b.source.files, file], sha256: goalDigest([...b.source.files, file]) };
  const restated = mainMergePlanFocus({ ...b, run: newRun, source,
    goal: { ...b.goal, currentRunId: newRun.id, runtime: { ...b.goal.runtime!, sourceVersion: source.sha256 } },
    plan: { ...b.plan, revision: 3, steps: [{ ...b.plan.steps[0], id: 'reworded',
      text: '合并 gameplay/game.js：继续原验收' }] },
    changes: { ...b.changes, current: { runId: newRun.id, validity: 'recorded_only', operations: [] },
      recent: [{ ...b.changes.current!, validity: 'historical_not_current' }] },
  })!;
  assert(restated);
  assert.equal(restated.planOperation!.originalRunId, b.run.id);
  assert.equal(restated.key, focus.key);
  const root = await mkdtemp(join(tmpdir(), 'lm-merge-plan-claim-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    assert(claimExecutionFocus(store, 'owner', b.run.id, focus));
    assert.equal(claimExecutionFocus(store, 'owner', newRun.id, restated), false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
  const scope = {
    runId: b.run.id, goal: { ...b.goal, sourceVersion: b.source.sha256 },
    planRevision: b.plan.revision, needsPlanRefresh: false, rebasePlanReady: false,
    failureNeedsPlanRefresh: false, dispositionWork: false,
    handoffClaimed: () => false, executionClaimed: () => false,
  };
  assert.equal(availableMainRequestFocus({ execution: focus }, scope).execution, focus);
  assert.equal(availableMainRequestFocus({ execution: focus }, { ...scope, planRevision: 3 }).execution, undefined);
  assert.equal(availableMainRequestFocus({ execution: focus }, { ...scope, executionClaimed: () => true }).execution, undefined);
});
