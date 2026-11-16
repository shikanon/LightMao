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
  attestGoalRecoveryHostSnapshot,
  type GoalFailureInput,
} from '../apps/agent/goal-failure-recovery.ts';

const owner = 'parent-continuation-owner',
  project = 'parent-continuation-project',
  session = 'parent-continuation-session',
  source = goalDigest('actual unchanged source'),
  environment = goalDigest('actual host version');
async function fixture(
  fn: (f: {
    store: Store;
    service: WorkflowService;
    run: Run;
    goal: AgentGoal;
    finish: (
      kind?: GoalFailureInput['kind'],
      status?: 'failed' | 'interrupted' | 'cancelled',
    ) => AgentGoal;
    binding: {
      projectId: string;
      sessionId: string;
      goalId: string;
      contractHash: string;
      parentRunId: string;
    };
    reconcile: () => AgentGoal;
    clock: () => number;
  }) => void | Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-parent-continuation-')),
    store = new Store(join(dir, 'private.sqlite'));
  let now = Date.parse('2026-11-05T16:00:00.000Z');
  const service = new WorkflowService(store, () => now);
  try {
    service.create(owner, session, project, '完成既有目标，保留真实失败及未知回执', 'ark', {
      evidencePolicy: 'playtest',
    });
    const goal = service.enableSupervision(owner, session),
      run: Run = {
        id: 'original-main',
        goalId: goal.id,
        projectId: project,
        sessionId: session,
        mode: 'ark',
        workMode: 'goal',
        status: 'running',
        startedAt: new Date(now).toISOString(),
        prompt: goal.objective,
        text: '原Main真实已收到的正文；未完成目标。',
      };
    store.put('run', owner, run);
    store.put<Session>('session', owner, {
      id: session,
      projectId: project,
      title: 'Scoped private child',
      messages: [],
      transcript: [],
      activeRunId: run.id,
      status: 'running',
      createdAt: run.startedAt,
      updatedAt: run.startedAt,
    });
    store.put('subagent-task', owner, {
      id: 'healthy-child',
      parentRunId: run.id,
      status: 'running',
    });
    store.put('original-paid-response', owner, { id: 'paid-raw', text: 'original raw receipt' });
    service.begin(owner, goal.id, run.id);
    service.checkpoint(owner, goal.id, run.id, {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
      unresolvedChildren: 1,
      conflictedLeases: 0,
    });
    const binding = {
      projectId: project,
      sessionId: session,
      goalId: goal.id,
      contractHash: goal.contractHash!,
      parentRunId: run.id,
    };
    const finish = (
      kind: GoalFailureInput['kind'] = 'network',
      status: 'failed' | 'interrupted' | 'cancelled' = 'failed',
    ) => {
      now += 1000;
      const terminal: Run = {
        ...run,
        status,
        endedAt: new Date(now).toISOString(),
        error: 'Actual host fixture: request failed, original transport receipt preserved',
      };
      // Match SessionService.finish: callback first, then terminal Run/Session,
      // all in the same transaction. Never grant from an uncommitted argument.
      store.db.exec('BEGIN');
      const stopped = service.finishRun(owner, terminal, {
        kind,
        quarantines: [
          {
            id: 'original-unknown-generation',
            kind: 'generation',
            toolNames: ['generate_image'],
            requestId: 'original-paid-request',
            status: 'unknown',
          },
        ],
      })!;
      assert.equal(service.parentContinuation(owner, binding), undefined);
      store.put('run', owner, terminal);
      store.put('session', owner, {
        ...store.get<Session>('session', session, owner)!,
        activeRunId: undefined,
        status,
        updatedAt: terminal.endedAt!,
      });
      store.db.exec('COMMIT');
      return stopped;
    };
    const reconcile = () => {
      const waiting = service.failureRecovery(owner, session)!;
      now = Math.max(now, Date.parse(waiting.nextCheckAt!));
      const due = service.failureRecoveryDue()[0];
      assert(due);
      const claim = service.claimFailureRecovery(owner, session, due.goalRevision, due.eventId),
        current = service.goal(owner, session)!;
      return service.reconcileFailureRecovery(
        owner,
        session,
        current.revision,
        claim.claimId,
        attestGoalRecoveryHostSnapshot({
          version: 1,
          goalId: current.id,
          projectId: project,
          sessionId: session,
          contractHash: current.contractHash!,
          sourceRunId: claim.sourceRunId,
          observedAt: new Date(now).toISOString(),
          sourceVersion: source,
          environmentVersion: goalDigest('fresh host after independent authenticated checks'),
          connectivity: 'available',
          permissions: 'authorized',
          canonicalVerified: true,
          citationsVerified: true,
          quarantines: claim.quarantines,
        }),
      );
    };
    await fn({ store, service, run, goal, finish, binding, reconcile, clock: () => now });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function completedAncestor(f: { store: Store; run: Run; clock: () => number }) {
  const ancestor: Run = {
    ...f.run,
    id: 'earlier-completed-delegation',
    status: 'completed',
    startedAt: new Date(f.clock() - 20000).toISOString(),
    endedAt: new Date(f.clock() - 10000).toISOString(),
    text: 'Earlier Main handoff, no goal completion claim.',
  };
  f.store.put('run', owner, ancestor);
  return ancestor;
}

test('an existing child of a completed Main can bridge a later independently sealed recoverable failure, without any writes or new delegation', () =>
  fixture((f) => {
    const ancestor = completedAncestor(f);
    const binding = { ...f.binding, parentRunId: ancestor.id };
    assert.equal(
      f.service.existingChildContinuation(owner, binding),
      undefined,
      'no failure boundary is manufactured',
    );
    f.finish('network', 'failed');
    const rows = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const receipt = f.service.existingChildContinuation(owner, binding);
    assert(receipt && 'recoveryBoundary' in receipt);
    assert.equal(receipt.delegationParentRunId, ancestor.id);
    assert.equal(receipt.delegationParentRunSha256, goalDigest(ancestor));
    assert.equal(receipt.recoveryBoundary.parentRunId, f.run.id);
    assert.equal(receipt.grantsDelegation, false);
    assert.equal(receipt.grantsAcceptance, false);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), rows);
  }));

test('the completed-parent bridge refuses wrong scopes, unordered or cancelled parents, unsealed failures and a later user pause', () =>
  fixture((f) => {
    const ancestor = completedAncestor(f),
      binding = { ...f.binding, parentRunId: ancestor.id };
    const stopped = f.finish('network', 'failed');
    assert(f.service.existingChildContinuation(owner, binding));
    for (const patch of [
      { status: 'cancelled' as const },
      { sessionId: 'foreign-session' },
      { goalId: 'foreign-goal' },
      { projectId: 'foreign-project' },
      { endedAt: new Date(f.clock() + 1).toISOString() },
      { startedAt: 'invalid' },
      { workMode: 'act' as const },
    ]) {
      f.store.put('run', owner, { ...ancestor, ...patch });
      assert.equal(
        f.service.existingChildContinuation(owner, binding),
        undefined,
        JSON.stringify(patch),
      );
    }
    f.store.put('run', owner, ancestor);
    assert.equal(f.service.existingChildContinuation('foreign-owner', binding), undefined);
    assert.equal(
      f.service.existingChildContinuation(owner, { ...binding, contractHash: source }),
      undefined,
    );
    const failed = f.store.get<Run>('run', f.run.id, owner)!;
    f.store.put('run', owner, {
      ...failed,
      text: 'Modified terminal source invalidates its seal.',
    });
    assert.equal(f.service.existingChildContinuation(owner, binding), undefined);
    f.store.put('run', owner, failed);
    f.service.control(owner, session, 'pause', stopped.revision);
    assert.equal(f.service.existingChildContinuation(owner, binding), undefined);
  }));

for (const status of ['failed', 'interrupted'] as const)
  test(`a real ${status} Main has a read-only continuation receipt for an existing child across waiting, fresh rebase and a new Main`, () =>
    fixture((f) => {
      const stopped = f.finish('network', status),
        terminal = f.store.get<Run>('run', f.run.id, owner)!,
        paid = f.store.get('original-paid-response', 'paid-raw', owner),
        receipt = f.service.parentContinuation(owner, f.binding);
      assert(receipt && 'recoveryEventId' in receipt);
      assert.equal(stopped.status, 'interrupted');
      assert.equal(receipt.parentRunSha256, goalDigest(terminal));
      const rows = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
      assert.deepEqual(f.service.parentContinuation(owner, f.binding), receipt);
      assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), rows);
      assert.equal(f.service.failureRecovery(owner, session)?.quarantines[0].status, 'unknown');
      const fresh = f.reconcile();
      assert.equal(fresh.status, 'active');
      assert.equal(fresh.runtime?.action, 'rebase');
      assert.deepEqual(f.service.parentContinuation(owner, f.binding), receipt);
      f.service.begin(owner, fresh.id, 'new-independent-main');
      assert.deepEqual(f.service.parentContinuation(owner, f.binding), receipt);
      assert.equal(f.service.goal(owner, session)?.currentRunId, 'new-independent-main');
      assert.equal(f.store.get<Run>('run', f.run.id, owner)?.status, status);
      assert.deepEqual(f.store.get('run', f.run.id, owner), terminal);
      assert.deepEqual(f.store.get('original-paid-response', 'paid-raw', owner), paid);
      assert.equal(
        f.store.get<{ status: string }>('subagent-task', 'healthy-child', owner)?.status,
        'running',
      );
      assert.equal(f.service.goal(owner, session)?.completion, undefined);
    }));

test('a host restart preserves the already sealed failed-parent permission without manufacturing another boundary', () =>
  fixture((f) => {
    f.finish('host_restart', 'interrupted');
    const receipt = f.service.parentContinuation(owner, f.binding);
    assert(receipt);
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
      restarted = new WorkflowService(f.store, f.clock);
    assert.deepEqual(restarted.parentContinuation(owner, f.binding), receipt);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
    assert.equal(f.store.list('goal-recovery-parent-boundary', owner).length, 1);
  }));

for (const kind of [
  'permission_denied',
  'credit_exhausted',
  'integrity_violation',
  'confirmed_loop',
] as const)
  test(`a real ${kind} cannot mint a recoverable-parent continuation`, () =>
    fixture((f) => {
      f.finish(kind);
      assert.equal(f.store.list('goal-recovery-parent-boundary', owner).length, 0);
      assert.equal(f.service.parentContinuation(owner, f.binding), undefined);
    }));

test('explicit user cancellation never mints a network continuation and a later pause revokes an existing one', () =>
  fixture((f) => {
    const stopped = f.finish('network', 'cancelled');
    assert.equal(stopped.status, 'paused');
    assert.equal(f.service.parentContinuation(owner, f.binding), undefined);
    assert.equal(f.store.list('goal-recovery-parent-boundary', owner).length, 0);
  }));

for (const name of [
  'pause',
  'credit-unknown',
  'credit-exhausted',
  'conflict',
  'foreign-owner',
  'foreign-project',
  'foreign-contract',
  'modified-run',
  'denied-on-recheck',
] as const)
  test(`a previously valid failed-parent receipt is denied after ${name}`, () =>
    fixture((f) => {
      const stopped = f.finish();
      assert(f.service.parentContinuation(owner, f.binding));
      if (name === 'pause') f.service.control(owner, session, 'pause', stopped.revision);
      else if (name === 'credit-unknown' || name === 'credit-exhausted')
        f.service.recordCreditState(owner, session, stopped.revision, {
          status: name === 'credit-unknown' ? 'unknown' : 'exhausted',
          backend: 'https://authenticated-fixture.invalid',
          requestId: name,
          observedAt: new Date(f.clock()).toISOString(),
        });
      else if (name === 'conflict')
        f.store.put('agent-goal', owner, {
          ...stopped,
          runtime: { ...stopped.runtime!, conflictedLeases: 1 },
        });
      else if (name === 'modified-run')
        f.store.put('run', owner, {
          ...f.store.get<Run>('run', f.run.id, owner)!,
          text: 'altered original',
        });
      else if (name === 'denied-on-recheck') {
        const waiting = f.service.failureRecovery(owner, session)!;
        // No time-based retries or model calls: claim at its exact due time.
        const later = new WorkflowService(f.store, () => Date.parse(waiting.nextCheckAt!)),
          due = later.failureRecoveryDue()[0],
          claim = later.claimFailureRecovery(owner, session, due.goalRevision, due.eventId);
        later.deferFailureRecovery(owner, session, stopped.revision, claim.claimId, {
          kind: 'permission_denied',
        });
      }
      const caller = name === 'foreign-owner' ? 'foreign-owner' : owner,
        binding = {
          ...f.binding,
          ...(name === 'foreign-project'
            ? { projectId: 'foreign' }
            : name === 'foreign-contract'
              ? { contractHash: goalDigest('foreign') }
              : {}),
        };
      assert.equal(f.service.parentContinuation(caller, binding), undefined);
    }));

test('recovery boundary records are immutable and malformed historical parents cannot be retroactively authorized', () =>
  fixture((f) => {
    f.finish();
    const receipt = f.service.parentContinuation(owner, f.binding)!;
    assert.throws(
      () =>
        f.store.put('goal-recovery-parent-boundary', owner, {
          ...receipt,
          parentRunSha256: source,
        }),
      /immutable/,
    );
    assert.throws(
      () => f.store.remove('goal-recovery-parent-boundary', receipt.id, owner),
      /immutable/,
    );
    assert.equal(
      f.service.parentContinuation(owner, {
        ...f.binding,
        parentRunId: 'historical-unsealed-main',
      }),
      undefined,
    );
  }));
