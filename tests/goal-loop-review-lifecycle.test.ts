import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import {
  GoalFailureRecoveryJournal,
  attestGoalRecoveryHostSnapshot,
} from '../apps/agent/goal-failure-recovery.ts';

const owner = 'loop-review-owner',
  project = 'loop-review-project',
  session = 'loop-review-session',
  source = goalDigest('unchanged real project fixture'),
  environment = goalDigest('actual host fixture');

async function fixture(
  fn: (f: {
    store: Store;
    service: WorkflowService;
    goal: AgentGoal;
    run: Run;
    finish: (status?: 'completed' | 'cancelled') => Run;
    missOldFinish: () => AgentGoal;
    restart: () => WorkflowService;
    now: () => number;
  }) => void | Promise<void>,
  conflictedLeases = 0,
  unknownBranch = false,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-loop-review-lifecycle-')),
    path = join(dir, 'private.sqlite');
  let store = new Store(path),
    now = Date.parse('2026-11-05T15:00:00.000Z');
  const service = new WorkflowService(store, () => now);
  try {
    service.create(owner, session, project, '完成原目标，真实核验当前产物', 'ark', {
      evidencePolicy: 'playtest',
    });
    const created = service.enableSupervision(owner, session);
    const run: Run = {
      id: 'actual-main',
      goalId: created.id,
      projectId: project,
      sessionId: session,
      mode: 'ark',
      workMode: 'goal',
      status: 'running',
      prompt: created.objective,
      text: '本轮重复调查，没有新修改或运行验证，目标未完成。',
      startedAt: new Date(now).toISOString(),
    };
    store.put('run', owner, run);
    store.put<Session>('session', owner, {
      id: session,
      projectId: project,
      title: 'Private lifecycle fixture',
      messages: [],
      transcript: [],
      status: 'running',
      activeRunId: run.id,
      createdAt: run.startedAt,
      updatedAt: run.startedAt,
    });
    service.begin(owner, created.id, run.id);
    service.checkpoint(owner, created.id, run.id, {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
    });
    if (unknownBranch) {
      const active = service.goal(owner, session)!,
        journal = new GoalFailureRecoveryJournal(store, () => now),
        quarantines = [
          {
            id: 'original-paid-unknown',
            kind: 'generation' as const,
            toolNames: ['generate_image'],
            requestId: 'original-generation-request',
            receiptRef: 'old-unknown',
            status: 'unknown' as const,
          },
        ];
      const pending = journal.enqueue(owner, active, run.id, {
        kind: 'unknown_operation',
        quarantines,
      });
      now += 1000;
      const claim = journal.claim(owner, active, pending.id);
      journal.reconcile(
        owner,
        active,
        claim.state.claimId!,
        attestGoalRecoveryHostSnapshot({
          version: 1,
          goalId: active.id,
          projectId: project,
          sessionId: session,
          contractHash: active.contractHash!,
          sourceRunId: run.id,
          observedAt: new Date(now).toISOString(),
          sourceVersion: source,
          environmentVersion: environment,
          connectivity: 'available',
          permissions: 'authorized',
          canonicalVerified: true,
          citationsVerified: true,
          quarantines,
        }),
        0,
      );
    }
    for (let i = 0; i < 16; i++) {
      now += 100;
      service.checkpoint(owner, created.id, run.id, {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: { name: 'read_file', argsSha256: source, succeeded: true },
        unresolvedChildren: 1,
        conflictedLeases,
      });
    }
    const goal = service.goal(owner, session)!;
    assert.equal(goal.status, 'blocked');
    assert(goal.runtime?.findings.some((f) => f.code === 'loop_stopped'));
    // These are preserved host records, never treated as proof of quality.
    store.put('subagent-task', owner, { id: 'healthy-child', status: 'running', goalId: goal.id });
    store.put('resource-lease', owner, { id: 'existing-lease', holderId: 'healthy-child' });
    store.put('perception-intent', owner, {
      id: 'old-unknown',
      requestId: 'original-paid-request',
    });
    store.put('perception-response', owner, {
      id: 'old-response',
      text: 'original immutable bytes',
    });
    const finish = (status: 'completed' | 'cancelled' = 'cancelled') => {
      now += 100;
      const ended = { ...run, status, endedAt: new Date(now).toISOString() };
      store.put('run', owner, ended);
      const s = store.get<Session>('session', session, owner)!;
      store.put('session', owner, {
        ...s,
        activeRunId: undefined,
        status,
        updatedAt: ended.endedAt,
      });
      return ended;
    };
    const f = {
      get store() {
        return store;
      },
      service,
      goal,
      run,
      finish,
      // Reproduce the old host's missed finishRun branch, in a temporary DB.
      // All checkpoint/raw records stay intact; no live data is migrated here.
      missOldFinish() {
        finish();
        return store.put('agent-goal', owner, {
          ...goal,
          currentRunId: undefined,
          currentRoundStartedAt: undefined,
          lastRunId: run.id,
          nextRunAt: undefined,
          activeElapsedMs: now - Date.parse(run.startedAt),
          revision: goal.revision + 1,
          updatedAt: new Date(now).toISOString(),
        });
      },
      restart() {
        store.close();
        store = new Store(path);
        return new WorkflowService(store, () => now);
      },
      now: () => now,
    };
    await fn(f);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function originalRows(store: Store) {
  return store.db
    .prepare(
      "SELECT kind,id,owner,data FROM records WHERE kind NOT IN ('agent-goal','goal-loop-review-boundary') ORDER BY kind,id",
    )
    .all();
}
function binding(goal: AgentGoal, parentRunId = 'actual-main') {
  return {
    projectId: project,
    sessionId: session,
    goalId: goal.id,
    contractHash: goal.contractHash!,
    parentRunId,
  };
}

for (const status of ['completed', 'cancelled'] as const)
  test(`a ${status} loop-stopped Main with a healthy child queues a review, retaining the loop and all child/lease/paid evidence`, () =>
    fixture((f) => {
      const run = f.finish(status),
        before = originalRows(f.store);
      const pending = f.service.finishRun(owner, run)!;
      assert.equal(pending.status, 'reviewing');
      assert.equal(pending.supervision?.status, 'pending');
      assert.deepEqual(pending.runtime, f.goal.runtime);
      assert.equal(pending.currentRunId, undefined);
      assert.equal(pending.lastRunId, run.id);
      assert.deepEqual(originalRows(f.store), before);
      assert.equal(f.service.due().length, 0, 'a review does not directly start another Main');
      assert.equal(f.service.guard(owner, pending.id).allowed, false);
      assert.equal(f.service.reviewDue().length, 1);
      const continuation = f.service.loopReviewContinuation(owner, binding(pending));
      assert(continuation, 'only a sealed, committed loop ending may keep an existing child alive');
      assert.equal(continuation.parentRunSha256, goalDigest(run));
      assert.equal(continuation.checkpointId, f.goal.runtime?.checkpointId);
      assert.deepEqual(f.service.parentContinuation(owner, binding(pending)), continuation);
      const { intent } = f.service.startReview(owner, session, pending.revision);
      const changed = f.service.recordReview(owner, session, intent.id, {
        action: 'change_strategy',
        summary: '改用当前入口的真实运行验证，保持原目标与保护。',
        alternatives: ['执行一次已授权运行验证并按真实结果选择下一步，不重复已读区间'],
      });
      assert.equal(changed.status, 'active');
      assert.equal(changed.runtime?.action, 'change_strategy');
      assert.equal(changed.runtime?.noProgressCheckpoints, f.goal.runtime?.noProgressCheckpoints);
      assert.equal(changed.runtime?.staleInvestigationCheckpoints, 16);
      assert.deepEqual(changed.runtime?.readCoverage, f.goal.runtime?.readCoverage);
      assert.equal(changed.runtime?.unresolvedChildren, 1);
      assert.equal(changed.runtime?.conflictedLeases, 0);
      assert.equal(changed.completion, undefined);
      assert.deepEqual(f.service.parentContinuation(owner, binding(changed)), continuation);
      f.service.begin(owner, changed.id, 'new-main');
      assert.deepEqual(
        f.service.parentContinuation(owner, binding(changed)),
        continuation,
        'a legitimate new Main does not invalidate the old healthy child attempt',
      );
      assert.throws(() => f.service.complete(owner, session, []), /共享资源|证据|未核对|运行/);
    }));

test('a native reopen compensates one missed Main ending exactly once without altering any original row or clearing counters', () =>
  fixture((f) => {
    const missed = f.missOldFinish(),
      before = originalRows(f.store);
    assert.equal(f.store.get<Session>('session', session, owner)?.status, 'cancelled');
    let restored = f.restart();
    const pending = restored.goal(owner, session)!;
    assert.equal(pending.status, 'reviewing');
    assert.equal(pending.supervision?.status, 'pending');
    assert.equal(pending.revision, missed.revision + 1);
    assert.deepEqual(pending.runtime, missed.runtime);
    assert.equal(pending.supervision?.reviewsStarted, 0);
    assert.equal(pending.supervision?.totalTokens, 0);
    assert.equal(restored.due().length, 0);
    assert.equal(restored.reviewDue().length, 1);
    const receipt = restored.loopReviewContinuation(owner, binding(pending));
    assert(receipt, 'startup compensation seals its real terminal predecessor too');
    assert.equal(f.store.list('goal-loop-review-boundary', owner).length, 1);
    assert.deepEqual(originalRows(f.store), before);
    restored = f.restart();
    assert.deepEqual(restored.goal(owner, session), pending, 'another restart cannot queue twice');
    assert.deepEqual(restored.loopReviewContinuation(owner, binding(pending)), receipt);
    assert.equal(f.store.list('goal-loop-review-boundary', owner).length, 1);
    assert.deepEqual(originalRows(f.store), before);
  }));

test('the continuation receipt is atomic with the Goal and becomes usable only after the actual terminal Run is committed', () =>
  fixture((f) => {
    const ended: Run = {
      ...f.run,
      status: 'cancelled',
      endedAt: new Date(f.now()).toISOString(),
    };
    f.store.db.exec('BEGIN');
    f.service.finishRun(owner, ended);
    assert.equal(f.service.parentContinuation(owner, binding(f.goal)), undefined);
    f.store.db.exec('ROLLBACK');
    assert.equal(f.store.list('goal-loop-review-boundary', owner).length, 0);
    assert.equal(f.service.goal(owner, session)?.status, 'blocked');
    const run = f.finish();
    f.service.finishRun(owner, run);
    const receipt = f.service.parentContinuation(owner, binding(f.goal))!;
    assert(receipt);
    assert.throws(
      () => f.store.put('goal-loop-review-boundary', owner, { ...receipt, at: ended.startedAt }),
      /immutable/,
    );
    assert.throws(
      () => f.store.remove('goal-loop-review-boundary', receipt.id, owner),
      /immutable/,
    );
    assert.equal(f.service.parentContinuation('foreign-owner', binding(f.goal)), undefined);
    assert.equal(
      f.service.parentContinuation(owner, {
        ...binding(f.goal),
        contractHash: goalDigest('foreign'),
      }),
      undefined,
    );
    f.store.put('run', owner, { ...run, text: 'modified original run' });
    assert.equal(f.service.parentContinuation(owner, binding(f.goal)), undefined);
  }));

test('a new conflict or an explicit user pause immediately fences an existing loop continuation receipt', () =>
  fixture((f) => {
    const pending = f.service.finishRun(owner, f.finish())!;
    assert(f.service.parentContinuation(owner, binding(pending)));
    f.store.put('agent-goal', owner, {
      ...pending,
      runtime: { ...pending.runtime!, conflictedLeases: 1 },
    });
    assert.equal(f.service.parentContinuation(owner, binding(pending)), undefined);
    f.store.put('agent-goal', owner, pending);
    f.service.control(owner, session, 'pause', pending.revision);
    assert.equal(f.service.parentContinuation(owner, binding(pending)), undefined);
  }));

test('pending unknown side effects remain quarantined byte-for-byte when a missed loop review is queued', () =>
  fixture(
    (f) => {
      f.missOldFinish();
      const rows = originalRows(f.store),
        restored = f.restart();
      assert.equal(restored.goal(owner, session)?.status, 'reviewing');
      assert.equal(restored.goal(owner, session)?.runtime?.action, 'blocked');
      assert.equal(restored.failureRecovery(owner, session)?.status, 'active');
      assert.equal(restored.failureRecovery(owner, session)?.quarantines[0].status, 'unknown');
      assert.equal(restored.due().length, 0);
      assert.deepEqual(originalRows(f.store), rows);
    },
    0,
    true,
  ));

test('a foreign Main object cannot route the current loop to a review', () =>
  fixture((f) => {
    const ended = f.finish(),
      saved = f.service.finishRun(owner, { ...ended, projectId: 'foreign-project' })!;
    assert.equal(saved.status, 'blocked');
    assert.equal(f.service.reviewDue().length, 0);
  }));

test('actual conflicting leases keep both finishRun and restart blocked', () =>
  fixture((f) => {
    const ended = f.finish();
    f.service.finishRun(owner, ended);
    const finished = f.service.goal(owner, session)!;
    assert.equal(finished.status, 'blocked');
    assert.equal(finished.runtime?.conflictedLeases, 1);
    assert(
      finished.runtime?.findings.some(
        (v) => v.category === 'collaboration' && v.severity === 'error',
      ),
    );
    const before = originalRows(f.store),
      restored = f.restart();
    assert.deepEqual(restored.goal(owner, session), finished);
    assert.equal(restored.reviewDue().length, 0);
    assert.deepEqual(originalRows(f.store), before);
  }, 1));

for (const action of ['continue', 'needs_user'] as const)
  test(`an already reviewed loop ending (${action}) cannot become a fresh review on restart`, () =>
    fixture((f) => {
      const pending = f.service.finishRun(owner, f.finish())!,
        { intent } = f.service.startReview(owner, session, pending.revision);
      f.service.recordReview(owner, session, intent.id, {
        action,
        summary: '该轮监护已经给出有效结论，保留原结论。',
      });
      const settled = f.service.goal(owner, session)!;
      assert.equal(settled.status, 'blocked');
      const rows = originalRows(f.store),
        restored = f.restart();
      assert.deepEqual(restored.goal(owner, session), settled);
      assert.equal(restored.reviewDue().length, 0);
      assert.deepEqual(originalRows(f.store), rows);
    }));

test('an unknown submitted review never becomes a new review or Main on restart', () =>
  fixture((f) => {
    const pending = f.service.finishRun(owner, f.finish())!,
      { intent } = f.service.startReview(owner, session, pending.revision);
    f.service.failReview(owner, session, intent.id, '实际提交结果待核对', {}, true);
    const original = f.service.goal(owner, session)!,
      rows = originalRows(f.store),
      restored = f.restart();
    assert.deepEqual(restored.goal(owner, session), original);
    assert.equal(restored.reviewDue().length, 0);
    assert.equal(restored.due().length, 0);
    assert.deepEqual(originalRows(f.store), rows);
  }));

for (const name of [
  'paused',
  'credit-unknown',
  'credit-exhausted',
  'held-integrity',
  'held-loop',
  'archived',
  'busy',
  'foreign-run',
  'foreign-session',
  'missing-run',
  'missing-checkpoint',
  'later-main',
  'missing-ended-at',
  'falsy-active-run',
] as const)
  test(`startup compensation refuses ${name} while retaining original evidence`, () =>
    fixture((f) => {
      const missed = f.missOldFinish();
      if (name === 'paused') f.service.control(owner, session, 'pause', missed.revision);
      else if (name === 'credit-unknown' || name === 'credit-exhausted')
        f.store.put('agent-goal', owner, {
          ...missed,
          creditState: { status: name === 'credit-unknown' ? 'unknown' : 'exhausted' },
        });
      else if (name === 'held-integrity' || name === 'held-loop')
        new GoalFailureRecoveryJournal(f.store, f.now).enqueue(owner, missed, f.run.id, {
          kind: name === 'held-loop' ? 'confirmed_loop' : 'integrity_violation',
        });
      else if (name === 'archived' || name === 'busy' || name === 'foreign-session') {
        const s = f.store.get<Session>('session', session, owner)!;
        f.store.put('session', owner, {
          ...s,
          ...(name === 'archived'
            ? { archivedAt: s.updatedAt }
            : name === 'busy'
              ? { activeRunId: 'other-running-main' }
              : { projectId: 'foreign-project' }),
        });
      } else if (name === 'foreign-run')
        f.store.put('run', owner, {
          ...f.store.get<Run>('run', f.run.id, owner)!,
          projectId: 'foreign-project',
        });
      else if (name === 'missing-run') f.store.remove('run', f.run.id, owner);
      else if (name === 'missing-ended-at')
        f.store.put('run', owner, {
          ...f.store.get<Run>('run', f.run.id, owner)!,
          endedAt: undefined,
        });
      else if (name === 'later-main')
        f.store.put('run', owner, {
          ...f.store.get<Run>('run', f.run.id, owner)!,
          id: 'later-main',
          startedAt: new Date(f.now() + 1).toISOString(),
        });
      else if (name === 'falsy-active-run')
        f.store.put('session', owner, {
          ...f.store.get<Session>('session', session, owner)!,
          activeRunId: '',
        });
      else {
        // Immutable checkpoint rows are never removed: a forged cache pointer
        // cannot borrow another checkpoint's valid history.
        f.store.put('agent-goal', owner, {
          ...missed,
          runtime: { ...missed.runtime!, checkpointId: 'nonexistent-checkpoint' },
        });
      }
      const rows = originalRows(f.store),
        restored = f.restart();
      assert.notEqual(restored.goal(owner, session)?.status, 'reviewing');
      assert.equal(restored.reviewDue().length, 0);
      assert.equal(restored.due().length, 0);
      assert.deepEqual(originalRows(f.store), rows);
    }));
