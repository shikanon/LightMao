import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SharedCheckpoint, SubAgentTask } from '../packages/shared/collaboration.ts';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage } from '../packages/shared/types.ts';
import { projectClosedGoalTasks } from '../apps/agent/goal-history-projection.ts';
import { conversationRecompositionPressure } from '../apps/agent/conversation-recomposition.ts';
import type { StoredConversationMemoryItem } from '../apps/agent/conversation-summary-lineage.ts';
import {
  buildIntegratedDelivery,
  commitDependencyRecord,
  readIntegratedDelivery,
} from '../apps/agent/subagent-dependency-delivery.ts';
import { recoveryDigest, SUBAGENT_ATTEMPT_KIND } from '../apps/agent/subagent-recovery.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const at = '2026-12-12T00:00:00.000Z';

test('cross-Goal history folds an exact old child merge with its original source only', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lightmao-goal-history-'));
  const store = new Store(join(root, 'local.sqlite'));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'new-run' };
  const oldId = 'old-goal',
    newId = 'new-goal',
    oldRunId = 'old-run';
  const { ownerId, projectId, sessionId } = scope;
  const contractHash = 'b'.repeat(64);
  store.put('run', ownerId, {
    id: scope.runId,
    goalId: newId,
    workMode: 'goal',
    projectId,
    sessionId,
    status: 'running',
  });
  store.put('run', ownerId, {
    id: oldRunId,
    goalId: oldId,
    workMode: 'goal',
    projectId,
    sessionId,
    status: 'completed',
    endedAt: at,
  });
  store.put('agent-goal', ownerId, {
    id: oldId,
    projectId,
    sessionId,
    status: 'completed',
    contractHash,
    completion: { at, contractHash },
  });
  const path = 'src/controller.ts';
  const after = sha('after');
  const files = [{ path, bytes: 5, sha256: after }];
  const snapshot = {
    files,
    totalBytes: 5,
    sha256: recoveryDigest(files),
    excluded: [],
    excludedCount: 0,
  };
  const task: SubAgentTask = {
    id: 'task-aabbcc',
    status: 'verified',
    parentRunId: oldRunId,
    agentId: 'old-agent',
    runtimeAttempt: { id: 'old-child-attempt', number: 1, parentRunId: oldRunId, startedAt: at },
    projectId,
    sessionId,
    goalBinding: { goalId: oldId, contractHash },
    window: 1,
    role: { id: 'implementation', name: 'implementer', kind: 'implementer', writePaths: [path] },
    objective: 'Controller implementation',
    acceptance: 'live exact source',
    writePaths: [path],
    dependsOn: [],
    maxTurns: 3,
    turns: 1,
    summary: 'Patched controller',
    baseSha256: recoveryDigest([]),
    branchSha256: snapshot.sha256,
    changes: [{ path, before: null, after }],
    leases: [],
    verifiedRunId: oldRunId,
    verifiedAt: at,
    verifiedProjectSha256: snapshot.sha256,
    checkpointId: 'checkpoint',
    createdAt: at,
    updatedAt: at,
  };
  const attempt = {
    id: task.runtimeAttempt!.id,
    ownerId,
    taskId: task.id,
    agentId: task.agentId,
    projectId,
    sessionId,
    goalBinding: task.goalBinding,
    attempt: task.runtimeAttempt,
    sourceSha256: task.baseSha256,
  };
  store.put(SUBAGENT_ATTEMPT_KIND, ownerId, { ...attempt, sha256: recoveryDigest(attempt) });
  const point: SharedCheckpoint = {
    id: task.checkpointId!,
    taskId: task.id,
    projectId,
    status: 'applied',
    files: [{ path, before: null, beforeSha256: null, afterSha256: after }],
    createdAt: at,
    updatedAt: at,
  };
  store.put('shared-checkpoint', ownerId, { ...point, ownerId });
  const delivery = buildIntegratedDelivery(ownerId, task, point, snapshot);
  commitDependencyRecord(store, delivery);
  const merged: SubAgentTask = {
    ...task,
    status: 'merged',
    integratedDelivery: { ref: delivery.id, sha256: delivery.sha256 },
  };
  store.put('subagent-task', ownerId, merged);
  assert.equal(readIntegratedDelivery(store, ownerId, merged).id, delivery.id);

  const sources: ChatMessage[] = [
    {
      id: 'm0',
      role: 'assistant',
      at,
      mode: 'ark',
      runId: oldRunId,
      text: '原交付子任务 ' + task.id,
    },
    {
      id: 'm1',
      role: 'user',
      at,
      mode: 'ark',
      runId: scope.runId,
      text: '切换到本次目标，继续按新约束执行。',
    },
  ];
  const local =
    '待合并子任务 ' + task.id + '（交付路径：src/controller.ts 和该子任务的全部已审阅改动范围）';
  const items: StoredConversationMemoryItem[] = [
    { kind: 'pending', sourceIds: ['m0'], text: local },
    { kind: 'pending', sourceIds: ['m1'], text: local },
    { kind: 'pending', sourceIds: ['m0'], text: local + '，并且核验外部作业未知费用。' },
    { kind: 'constraint', sourceIds: ['m1'], text: '新目标继续使用用户当前约束。' },
    { kind: 'reported', sourceIds: ['m0'], text: '异议：旧目标的收据需回读。' },
  ];
  const original = JSON.stringify(items);
  const projected = projectClosedGoalTasks({
    store,
    scope,
    items,
    sources,
    sourceIds: (item) => ('sourceIds' in item ? item.sourceIds : []),
  });
  assert.equal(projected[0].kind, 'reported');
  assert.match(projected[0].text, /已合并（原消息 m0）/);
  assert.deepEqual(projected.slice(1), items.slice(1));
  assert.equal(JSON.stringify(items), original);

  store.put('shared-checkpoint', ownerId, { ...point, ownerId, status: 'rolled_back' });
  const rolledBack = projectClosedGoalTasks({
    store,
    scope,
    items,
    sources,
    sourceIds: (item) => ('sourceIds' in item ? item.sourceIds : []),
  });
  assert.deepEqual(rolledBack, items);
});

test('recomposition pressure counts current protections and rewritable items', () => {
  const items: StoredConversationMemoryItem[] = [
    { kind: 'constraint', text: '用户约束', sourceIds: ['m1'] },
    { kind: 'decision', text: '当前决定', sourceIds: ['m2'] },
    { kind: 'reported', text: '状态未核验', sourceIds: ['m3'] },
    { kind: 'reported', text: '可以改写的观察', sourceIds: ['m4'] },
  ];
  const snapshot = JSON.stringify(items);
  const pressure = conversationRecompositionPressure(items, 3200);
  assert.equal(pressure.protectedItems, 3);
  assert.equal(pressure.rewritableItems, 1);
  assert.equal(pressure.protectedUsage, pressure.protectedVisibleChars / 3200);
  assert.equal(JSON.stringify(items), snapshot);
});
