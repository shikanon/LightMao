import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../packages/shared/types.ts';
import type { GoalCheckpoint } from '../packages/shared/long-horizon.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { goalLoopChildTransitionKind, type GoalLoopChildTransition } from '../apps/agent/goal-loop-child-transition.ts';
import { GoalFailureRecoveryJournal, attestGoalRecoveryHostSnapshot } from '../apps/agent/goal-failure-recovery.ts';

const owner = 'loop-transition-owner', project = 'loop-transition-project', session = 'loop-transition-session';
const source = goalDigest('actual unchanged Main source'), environment = goalDigest('host fingerprint');
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => unknown, stop = true) {
  const f = await setup(stop);
  try { await fn(f); } finally { f.store.close(); await rm(f.dir, { recursive: true, force: true }); }
}
async function setup(stop: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-loop-child-transition-'));
  const store = new Store(join(dir, 'private.sqlite'));
  let now = Date.parse('2026-11-13T07:00:00Z');
  const service = new WorkflowService(store, () => now);
  service.create(owner, session, project, '按原目标审阅交付并核验完整游戏', 'ark', { evidencePolicy: 'playtest' });
  const created = service.enableSupervision(owner, session, { intervalRounds: 12 });
  const run: Run = { id: 'actual-running-main', projectId: project, sessionId: session, goalId: created.id,
    mode: 'ark', workMode: 'goal', status: 'running', prompt: created.objective,
    startedAt: new Date(now).toISOString(), text: 'Main is investigating unchanged source' };
  store.put('run', owner, run);
  const chat: Session = { id: session, projectId: project, title: 'Private fixture', messages: [],
    transcript: [], activeRunId: run.id, status: 'running', createdAt: run.startedAt, updatedAt: run.startedAt };
  store.put('session', owner, chat);
  service.begin(owner, created.id, run.id);
  service.checkpoint(owner, created.id, run.id, { phase: 'start', sourceVersion: source, environmentVersion: environment });
  let offset = 0;
  const step = () => {
    now += 100;
    return service.checkpoint(owner, created.id, run.id, { phase: 'tool',
      sourceVersion: source, environmentVersion: environment, unresolvedChildren: 1, conflictedLeases: 0,
      operation: { name: 'read_file', argsSha256: goalDigest({ path: 'same-source', offset: offset++ }),
        resultSha256: source, succeeded: true }, activeErrors: [] });
  };
  for (let i = 0; i < (stop ? 16 : 15); i++) step();
  const binding = { goalId: created.id, projectId: project, sessionId: session, contractHash: created.contractHash!, parentRunId: run.id };
  return { dir, store, service, run, chat, binding, step, now: () => now,
    advance: (milliseconds: number) => { now += milliseconds; },
    goal: () => service.goal(owner, session)!,
    read: () => service.existingChildContinuation(owner, binding),
    rows: () => store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
  };
}

test('the authentic blocked checkpoint keeps only a read-only child boundary while Main remains guarded', () =>
  fixture(f => {
    const before = f.rows(), goal = f.goal(), proof = f.read();
    assert(proof && 'transition' in proof);
    assert.equal(proof.transition.checkpointId, goal.runtime!.checkpointId);
    assert.equal(proof.transition.checkpointSequence, goal.checkpointCount);
    assert.equal(proof.transition.stoppedGoalRevision, goal.revision);
    assert.equal(proof.grantsDelegation, false);
    assert.equal(proof.grantsAcceptance, false);
    assert.equal(f.service.guard(owner, goal.id).allowed, false);
    assert.equal(f.service.due().length, 0);
    assert.equal(f.service.reviewDue().length, 0, 'terminal Main boundary remains necessary');
    assert.deepEqual(f.rows(), before);
    // Run text and tool counts evolve, but immutable execution identity cannot.
    f.store.put('run', owner, { ...f.run, text: 'Main tool result now displayed', toolCount: 17 });
    assert(f.read());
    f.store.put('run', owner, { ...f.run, prompt: 'changed original instruction' });
    assert.equal(f.read(), undefined);
  }));

test('a completed delegation ancestor must belong to the same contract scope and precede the current Main', () =>
  fixture(f => {
    const ancestor: Run = { ...f.run, id: 'completed-ancestor', status: 'completed',
      startedAt: new Date(Date.parse(f.run.startedAt) - 2000).toISOString(),
      endedAt: new Date(Date.parse(f.run.startedAt) - 1000).toISOString() };
    const binding = { ...f.binding, parentRunId: ancestor.id };
    f.store.put('run', owner, ancestor);
    const proof = f.service.existingChildContinuation(owner, binding);
    assert(proof && 'transition' in proof);
    assert.equal(proof.delegationParentRunSha256, goalDigest(ancestor));
    for (const patch of [
      { status: 'cancelled' as const }, { status: 'failed' as const }, { status: 'running' as const },
      { goalId: 'foreign' }, { projectId: 'foreign' }, { sessionId: 'foreign' },
      { mode: 'demo' as const }, { workMode: 'act' as const },
      { endedAt: undefined }, { startedAt: 'invalid' },
      { endedAt: new Date(f.now() + 1).toISOString() },
      { endedAt: new Date(Date.parse(ancestor.startedAt) - 1).toISOString() },
    ]) {
      f.store.put('run', owner, { ...ancestor, ...patch });
      assert.equal(f.service.existingChildContinuation(owner, binding), undefined, JSON.stringify(patch));
    }
  }));

test('checkpoint, stopped Goal and child receipt commit or roll back together', () =>
  fixture(f => {
    assert.equal(f.goal().status, 'active');
    assert.equal(f.read(), undefined);
    const rows = f.rows();
    f.store.db.exec(`CREATE TRIGGER fixture_reject_transition BEFORE INSERT ON records
      WHEN NEW.kind='goal-loop-child-transition' BEGIN SELECT RAISE(ABORT,'fixture transaction rejected'); END;`);
    assert.throws(f.step, /fixture transaction rejected/);
    assert.deepEqual(f.rows(), rows);
    assert.equal(f.store.list(goalLoopChildTransitionKind, owner).length, 0);
    f.store.db.exec('DROP TRIGGER fixture_reject_transition');
    f.step();
    assert(f.read());
  }, false));

test('a mutable blocked cache without a checkpoint transition cannot manufacture proof', () =>
  fixture(f => {
    const active = f.goal();
    f.store.put('agent-goal', owner, { ...active, status: 'blocked',
      runtime: { ...active.runtime!, action: 'blocked',
        findings: [{ category: 'plan_loop', code: 'loop_stopped', severity: 'error', message: 'forged cache' }] } });
    const before = f.rows();
    assert.equal(f.read(), undefined);
    assert.deepEqual(f.rows(), before);
  }, false));

test('immutable receipt and checkpoint refuse normal alteration, and corrupted bytes fail closed without a replacement', () =>
  fixture(f => {
    const receipt = f.store.list<GoalLoopChildTransition>(goalLoopChildTransitionKind, owner)[0];
    const checkpoint = f.store.get<GoalCheckpoint>('goal-checkpoint', receipt.checkpointId, owner)!;
    assert.throws(() => f.store.put(goalLoopChildTransitionKind, owner, { ...receipt, grantsAcceptance: true }), /immutable/);
    assert.throws(() => f.store.remove(goalLoopChildTransitionKind, receipt.id, owner), /immutable/);
    assert.throws(() => f.store.put('goal-checkpoint', owner, { ...checkpoint, at: f.run.startedAt }), /immutable/);
    f.store.db.exec('DROP TRIGGER immutable_goal_loop_child_transition_update');
    f.store.put(goalLoopChildTransitionKind, owner, { ...receipt, checkpointSha256: source });
    const before = f.rows();
    assert.equal(f.read(), undefined);
    assert.deepEqual(f.rows(), before);
  }));

test('a rehashed foreign or altered checkpoint is not the original host boundary', () =>
  fixture(f => {
    const goal = f.goal(), checkpoint = f.store.get<GoalCheckpoint>('goal-checkpoint', goal.runtime!.checkpointId, owner)!;
    f.store.db.exec('DROP TRIGGER immutable_goal_records_update');
    const { sha256: _old, ...body } = checkpoint;
    const changed = { ...body, input: { ...body.input, unresolvedChildren: 2 } };
    f.store.put('goal-checkpoint', owner, { ...changed, sha256: goalDigest(changed) });
    assert.equal(f.read(), undefined);
  }));

for (const condition of ['pause', 'cancelled-session', 'archived', 'foreign-session', 'missing-main',
  'failed-main', 'ended-main', 'foreign-main', 'busy-main', 'changed-goal', 'replaced-goal',
  'changed-runtime', 'runtime-error', 'lease-conflict', 'goal-drift', 'review-started',
  'credit-unknown', 'credit-exhausted', 'permission-unknown', 'permission-denied',
  'held-integrity', 'held-loop'] as const)
  test(`preterminal child continuation refuses ${condition} without clearing the Main stop`, () =>
    fixture(f => {
      const goal = f.goal();
      if (condition === 'pause') f.service.control(owner, session, 'pause', goal.revision);
      else if (condition === 'cancelled-session' || condition === 'archived' || condition === 'foreign-session')
        f.store.put('session', owner, { ...f.chat, ...(condition === 'cancelled-session' ? { status: 'cancelled' }
          : condition === 'archived' ? { archivedAt: f.chat.updatedAt } : { projectId: 'foreign' }) });
      else if (condition === 'missing-main') f.store.remove('run', f.run.id, owner);
      else if (condition === 'failed-main' || condition === 'ended-main' || condition === 'foreign-main')
        f.store.put('run', owner, { ...f.run, ...(condition === 'failed-main' ? { status: 'failed' }
          : condition === 'ended-main' ? { status: 'completed', endedAt: new Date(f.now()).toISOString() }
          : { projectId: 'foreign' }) });
      else if (condition === 'busy-main') f.store.put('run', owner, { ...f.run, id: 'another-running-main' });
      else if (condition === 'changed-goal') f.store.put('agent-goal', owner, { ...goal, contractHash: source });
      else if (condition === 'replaced-goal') f.service.create(owner, session, project, 'another goal', 'ark', {});
      else if (condition === 'review-started') f.store.put('agent-goal', owner, {
        ...goal, supervision: { ...goal.supervision!, status: 'running', currentReviewId: 'another-review' } });
      else if (condition.startsWith('credit-'))
        f.service.recordCreditState(owner, session, goal.revision, { backend: 'http://unbilled.invalid',
          requestId: condition, observedAt: new Date(f.now()).toISOString(),
          status: condition === 'credit-unknown' ? 'unknown' : 'exhausted' });
      else if (condition.startsWith('held-'))
        new GoalFailureRecoveryJournal(f.store, f.now).enqueue(owner, goal, f.run.id,
          { kind: condition === 'held-loop' ? 'confirmed_loop' : 'integrity_violation' });
      else if (condition.startsWith('permission-')) {
        const journal = new GoalFailureRecoveryJournal(f.store, f.now);
        const pending = journal.enqueue(owner, goal, f.run.id, { kind: 'network' });
        if (pending.state.nextCheckAt)
          f.advance(Math.max(0, Date.parse(pending.state.nextCheckAt) - f.now()));
        const claim = journal.claim(owner, goal, pending.id);
        journal.reconcile(owner, goal, claim.state.claimId!, attestGoalRecoveryHostSnapshot({
          version: 1, goalId: goal.id, projectId: project, sessionId: session,
          contractHash: goal.contractHash!, sourceRunId: f.run.id, observedAt: new Date(f.now()).toISOString(),
          sourceVersion: source, environmentVersion: environment, connectivity: 'available',
          permissions: condition === 'permission-unknown' ? 'unknown' : 'denied',
          canonicalVerified: true, citationsVerified: true, quarantines: [],
        }), 0);
        f.step();
      } else {
        const runtime = { ...goal.runtime! };
        if (condition === 'changed-runtime') runtime.sourceVersion = goalDigest('changed');
        if (condition === 'runtime-error') runtime.activeErrors = ['actual runtime error'];
        if (condition === 'lease-conflict') runtime.conflictedLeases = 1;
        if (condition === 'goal-drift') runtime.findings = [...runtime.findings,
          { category: 'goal_drift', code: 'actual_drift', severity: 'error', message: 'actual fault', refs: [] }];
        f.store.put('agent-goal', owner, { ...goal, runtime });
      }
      const before = f.rows();
      assert.equal(f.read(), undefined, condition);
      if (condition === 'changed-goal')
        assert.throws(() => f.service.guard(owner, goal.id), /不可变用户契约/);
      else assert.equal(f.service.guard(owner, goal.id).allowed, false);
      assert.deepEqual(f.rows(), before, 'reading proof must neither repair nor replace damaged evidence');
      assert.equal(f.service.goal(owner, session)?.completion, undefined);
    }, !condition.startsWith('permission-')));
