import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { recoveryDigest } from '../apps/agent/subagent-recovery.ts';
import { diagnoseReferenceGoal } from '../scripts/diagnose-reference-goal.ts';

test('read-only diagnosis preserves first lease stop separately from the current native attempt failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-native-attempt-diagnostic-'));
  const localDb = join(dir, 'local.sqlite');
  const store = new Store(localDb);
  try {
    store.put('agent-goal', 'owner', { id: 'goal', projectId: 'project', sessionId: 'session' });
    const goalBinding = { goalId: 'goal', contractHash: 'hash' };
    const cancellation = { origin: 'host', code: 'LEASE_FENCED', at: '2026-11-11T08:08:25.000Z',
      reason: 'PRIVATE_FIRST_REASON' };
    const attempt = { id: 'attempt-2', number: 2, previousAttemptId: 'attempt-1',
      parentRunId: 'parent', resumedFrom: 'checkpoint', startedAt: '2026-11-11T08:08:34.000Z' };
    const task = { id: 'task', projectId: 'project', sessionId: 'session', parentRunId: 'parent',
      goalBinding, role: { id: 'framework' }, status: 'interrupted', changes: [],
      cancellation, runtimeAttempt: attempt, interruptionRef: 'stop-2' };
    store.put('subagent-task', 'owner', task);
    const save = <T extends { id: string }>(kind: string, unsigned: T) =>
      store.put(kind, 'owner', { ...unsigned, sha256: recoveryDigest(unsigned) });
    save('subagent-cancellation', { id: task.id, ownerId: 'owner', projectId: 'project',
      sessionId: 'session', parentRunId: 'parent', goalBinding, cancellation } as any);
    save('subagent-execution-attempt', { id: attempt.id, ownerId: 'owner', taskId: task.id,
      projectId: 'project', sessionId: 'session', goalBinding, attempt } as any);
    const stop = { id: 'stop-2', ownerId: 'owner', taskId: task.id, attemptId: attempt.id,
      cancellation: { origin: 'host', code: 'SUBAGENT_EXECUTION_FAILED',
        at: '2026-11-11T08:08:52.000Z', reason: 'PRIVATE_PROVIDER_BODY' } };
    save('subagent-attempt-stop', stop);
    const snapshot = () => JSON.stringify(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all());
    const before = snapshot();
    const result = diagnoseReferenceGoal({ localDb, owner: 'owner', goalId: 'goal' }).subagents[0];
    assert(result.firstCancellation.status === 'verified');
    assert(result.currentAttemptInterruption.status === 'verified');
    assert.equal(result.firstCancellation.code, 'LEASE_FENCED');
    assert.equal(result.currentAttemptInterruption.code, 'SUBAGENT_EXECUTION_FAILED');
    assert.equal(result.currentAttemptInterruption.attemptId, attempt.id);
    assert.equal(result.grantsRecovery, false);
    assert.equal(snapshot(), before);
    assert(!JSON.stringify(result).includes('PRIVATE_'));
    store.put('subagent-attempt-stop', 'owner', { ...stop, sha256: 'tampered' });
    assert.equal(diagnoseReferenceGoal({ localDb, owner: 'owner', goalId: 'goal' })
      .subagents[0].currentAttemptInterruption.status, 'unverified');
    save('subagent-attempt-stop', { ...stop, attemptId: 'wrong-attempt' });
    assert.equal(diagnoseReferenceGoal({ localDb, owner: 'owner', goalId: 'goal' })
      .subagents[0].currentAttemptInterruption.status, 'unverified');
  } finally {
    store.close(); await rm(dir, { recursive: true, force: true });
  }
});
