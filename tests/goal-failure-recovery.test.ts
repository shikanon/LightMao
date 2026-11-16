import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import {
  goalFailureFromRun,
  goalFailureFromRecoveryCheck,
} from '../apps/agent/goal-recovery-host.ts';
import {
  GOAL_FAILURE_RECOVERY_KIND,
  attestGoalRecoveryHostSnapshot,
  failureRecoveryBackoffMs,
  readGoalFailureRecoveryJournal,
  type GoalFailureInput,
  type GoalFailureRecoveryRecord,
  type GoalOperationQuarantine,
  type GoalRecoveryHostSnapshot,
} from '../apps/agent/goal-failure-recovery.ts';
import type { Run } from '../packages/shared/types.ts';

const owner = 'recovery-owner',
  project = 'recovery-project',
  session = 'recovery-session';
const source = goalDigest('actual source fixture'),
  environment = goalDigest('actual host fixture');
const scope = (runId: string) => ({
  ownerId: owner,
  projectId: project,
  sessionId: session,
  runId,
});
const steps = [
  {
    id: 'work',
    text: '保持原约束并核对当前状态后继续',
    status: 'in_progress',
    acceptance: '实际当前文件及运行证据',
  },
];
type Fixture = Awaited<ReturnType<typeof createFixture>>;
async function createFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-failure-recovery-'));
  const db = join(dir, 'private.sqlite');
  let store = new Store(db),
    now = Date.parse('2026-11-05T12:00:00.000Z');
  let service = new WorkflowService(store, () => now);
  return {
    dir,
    db,
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    reopen() {
      store.close();
      store = new Store(db);
      service = new WorkflowService(store, () => now);
      return service;
    },
    async close() {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
async function fixture(fn: (f: Fixture) => void | Promise<void>) {
  const f = await createFixture();
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}
function create(f: Fixture) {
  const goal = f.service.create(
    owner,
    session,
    project,
    '持续完成原始目标并以实际证据验收',
    'ark',
    { maxRounds: 1, maxMinutes: 1, evidencePolicy: 'artifact' },
  );
  f.service.plan(owner, session, project, { steps });
  return f.service.goal(owner, session)!;
}
function main(f: Fixture, id: string): Run {
  const g = f.service.goal(owner, session)!;
  return {
    id,
    goalId: g.id,
    projectId: project,
    sessionId: session,
    mode: 'ark',
    workMode: 'goal',
    prompt: g.objective,
    text: '真实已收到的主干；原失败不得改写',
    startedAt: new Date(f.clock()).toISOString(),
    status: 'running',
    toolCount: 1,
  };
}
function start(f: Fixture, id = 'main-1') {
  const run = main(f, id);
  f.store.put('run', owner, run);
  f.service.begin(owner, run.goalId!, run.id);
  f.service.checkpoint(owner, run.goalId!, run.id, {
    phase: 'start',
    sourceVersion: source,
    environmentVersion: environment,
  });
  return run;
}
function finishFailure(f: Fixture, run: Run, input: GoalFailureInput = { kind: 'network' }) {
  const failed: Run = {
    ...run,
    status: 'interrupted',
    error: run.error || 'fixture: received network failure',
    endedAt: new Date(f.clock()).toISOString(),
  };
  f.store.put('run', owner, failed);
  return f.service.finishRun(owner, failed, input)!;
}
function journal(f: Fixture) {
  return f.store.list<GoalFailureRecoveryRecord>(GOAL_FAILURE_RECOVERY_KIND, owner);
}
function claim(f: Fixture) {
  const waiting = f.service.failureRecovery(owner, session)!;
  const next = waiting.nextCheckAt ? Date.parse(waiting.nextCheckAt) : f.clock();
  f.advance(Math.max(0, next - f.clock()));
  const due = f.service.failureRecoveryDue().find((v) => v.sessionId === session);
  assert(due, 'only an actually due host reconciliation may be claimed');
  return f.service.claimFailureRecovery(owner, session, due.goalRevision, due.eventId);
}
type Claim = ReturnType<typeof claim>;
// Host-only test fixture: these tests exercise the durable policy, not remote
// provider/permission authentication (the server adapter owns those GET checks).
function snapshot(f: Fixture, c: Claim, overrides: Partial<GoalRecoveryHostSnapshot> = {}) {
  const g = f.service.goal(owner, session)!;
  return attestGoalRecoveryHostSnapshot({
    version: 1,
    goalId: g.id,
    projectId: project,
    sessionId: session,
    contractHash: g.contractHash!,
    sourceRunId: c.sourceRunId,
    observedAt: new Date(f.clock()).toISOString(),
    sourceVersion: source,
    environmentVersion: environment,
    connectivity: 'available',
    permissions: 'authorized',
    canonicalVerified: true,
    citationsVerified: true,
    quarantines: c.quarantines,
    ...overrides,
  });
}
function reconcile(f: Fixture, c: Claim, overrides: Partial<GoalRecoveryHostSnapshot> = {}) {
  return f.service.reconcileFailureRecovery(
    owner,
    session,
    f.service.goal(owner, session)!.revision,
    c.claimId,
    snapshot(f, c, overrides),
  );
}
function guard(f: Fixture, name: string, path?: string, extras = {}) {
  const args = path ? { path } : {};
  return f.service.guard(owner, f.service.goal(owner, session)!.id, {
    name,
    args,
    argsSha256: goalDigest(args),
    ...extras,
  });
}
function replan(f: Fixture) {
  const goal = f.service.goal(owner, session)!;
  f.service.plan(owner, session, project, { steps, contractHash: goal.contractHash });
}

function legacyStoppedMain(f: Fixture) {
  create(f);
  f.service.enableSupervision(owner, session);
  const run = start(f),
    before = f.service.goal(owner, session)!;
  const stopped = {
    ...run,
    status: 'interrupted' as const,
    endedAt: new Date(f.clock()).toISOString(),
    error: 'ECONNRESET from the older host',
  };
  f.store.put('run', owner, stopped);
  const goal = f.store.put('agent-goal', owner, {
    ...before,
    status: 'interrupted' as const,
    lastRunId: run.id,
    currentRunId: undefined,
    currentRoundStartedAt: undefined,
    nextRunAt: undefined,
    reason: 'Original older-host failure; preserve it.',
  });
  const originalSession = {
    id: session,
    projectId: project,
    title: 'Owned legacy Goal',
    messages: [],
    transcript: [],
    status: 'interrupted',
    workMode: 'goal',
    createdAt: run.startedAt,
    updatedAt: stopped.endedAt,
  };
  f.store.put('session', owner, originalSession);
  return { goal, run: stopped, session: originalSession };
}

test('network failure persists original results and GET backoff; >32 failed health checks have no cumulative retry ceiling and launch no Main', () =>
  fixture((f) => {
    create(f);
    const run = start(f);
    const stopped = finishFailure(f, run),
      rawRun = f.store.get('run', run.id, owner);
    f.store.put('provider-usage-fixture', owner, {
      id: 'paid-once',
      status: 'unknown',
      tokens: 71,
      requestId: 'original-request',
    });
    const originalUsage = f.store.get('provider-usage-fixture', 'paid-once', owner);
    assert.equal(stopped.status, 'interrupted');
    assert.equal(f.service.due().length, 0);
    assert.equal(f.service.failureRecoveryDue().length, 0);
    assert.equal(f.service.failureRecovery(owner, session)?.readonly, true);
    for (let i = 0; i < 35; i++) {
      const c = claim(f),
        unchanged = reconcile(f, c, { connectivity: 'unavailable' });
      assert.equal(unchanged.status, 'interrupted');
      assert.equal(unchanged.rounds, 1);
      assert.equal(f.service.due().length, 0);
      assert.equal(f.service.failureRecovery(owner, session)?.attempts, i + 1);
      assert.equal(
        f.service.failureRecoveryDue().length,
        0,
        'unhealthy GET only sleeps; it never issues a model retry',
      );
    }
    assert.equal(failureRecoveryBackoffMs(35), 300000);
    const c = claim(f),
      ready = reconcile(f, c);
    assert.equal(ready.status, 'active');
    assert.equal(ready.rounds, 1);
    assert.equal(
      ready.creditState,
      undefined,
      'no quota service is not an invented available balance',
    );
    assert.deepEqual(f.store.get('run', run.id, owner), rawRun);
    assert.deepEqual(f.store.get('provider-usage-fixture', 'paid-once', owner), originalUsage);
    assert.equal(f.store.list<Run>('run', owner).length, 1);
    const next = main(f, 'new-independent-main');
    f.store.put('run', owner, next);
    f.service.begin(owner, ready.id, next.id);
    f.service.finishRun(owner, { ...next, status: 'completed' });
    assert.equal(f.service.goal(owner, session)?.rounds, 2);
    assert.equal(f.service.failureRecovery(owner, session)?.status, 'settled');
    assert.notEqual(f.service.goal(owner, session)?.status, 'completed');
  }));

test('host restart queues reconciliation without forging old Run terminal state; claim leases survive restart and late/duplicate results do not fork work', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      old = f.store.get('run', run.id, owner);
    f.reopen();
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    assert.deepEqual(f.store.get('run', run.id, owner), old);
    const count = journal(f).length,
      revision = f.service.goal(owner, session)!.revision;
    f.reopen();
    assert.equal(journal(f).length, count);
    assert.equal(f.service.goal(owner, session)!.revision, revision);
    const first = claim(f);
    f.reopen();
    assert.equal(f.service.failureRecoveryDue().length, 0);
    f.advance(120001);
    const due = f.service.failureRecoveryDue()[0];
    assert(due);
    const next = f.service.claimFailureRecovery(owner, session, due.goalRevision, due.eventId);
    assert.notEqual(next.claimId, first.claimId);
    assert.throws(() => reconcile(f, first), /领取|变化/);
    const host = snapshot(f, next),
      ready = f.service.reconcileFailureRecovery(owner, session, revision, next.claimId, host);
    assert.equal(ready.status, 'active');
    assert.equal(ready.runtime?.action, 'rebase');
    const size = journal(f).length;
    assert.deepEqual(
      f.service.reconcileFailureRecovery(owner, session, revision, next.claimId, host),
      JSON.parse(JSON.stringify(ready)),
    );
    assert.equal(
      journal(f).length,
      size,
      'duplicate reconciliation does not append or increment Goal',
    );
    assert.equal(
      f.store.list<Run>('run', owner).length,
      1,
      'no effect/run is replayed by the policy',
    );
  }));

test('fresh environment forces administrative replan while preserving loop, failure and real read coverage debt', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      archive = new ToolContextArchive(f.store);
    const inspection = {
      path: 'module.ts',
      fileSha256: goalDigest('original file'),
      offset: 0,
      end: 40,
      totalChars: 40,
    };
    const detail = archive.save(
      scope(run.id),
      { id: 'actual-read', name: 'read_file', arguments: { path: 'module.ts' } },
      { content: [{ type: 'text', text: 'original file' }], details: { inspection } },
      false,
      new Date(f.clock()).toISOString(),
    );
    f.service.checkpoint(owner, run.goalId!, run.id, {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'read_file',
        argsSha256: goalDigest('read'),
        resultSha256: detail.sha256,
        succeeded: true,
      },
      inspection: { ...inspection, archiveRef: detail.id },
      verifiedEvidence: [{ kind: 'file', ref: 'old-evidence', sha256: source }],
    });
    f.service.checkpoint(owner, run.goalId!, run.id, {
      phase: 'tool',
      sourceVersion: source,
      environmentVersion: environment,
      operation: {
        name: 'read_file',
        argsSha256: goalDigest('failed-read'),
        succeeded: false,
        error: 'fixture failure',
      },
    });
    const debt = f.service.goal(owner, session)!.runtime!;
    assert.equal(debt.repeatedFailure, 1);
    assert(debt.noProgressCheckpoints > 0);
    assert(debt.readCoverage?.length);
    finishFailure(f, run, { kind: 'environment_drift' });
    const c = claim(f),
      ready = reconcile(f, c, {
        sourceVersion: goalDigest('fresh source'),
        environmentVersion: goalDigest('new host binary'),
      });
    assert.equal(ready.runtime?.action, 'rebase');
    assert.equal(ready.runtime?.sourceVersion, goalDigest('fresh source'));
    for (const key of [
      'noProgressCheckpoints',
      'repeatedFailure',
      'cycle',
      'observedResults',
      'readCoverage',
      'executionResults',
    ] as const)
      assert.deepEqual(ready.runtime?.[key], debt[key], key + ' must not reset');
    assert.deepEqual(ready.runtime?.verifiedEvidence, []);
    assert(f.service.runtimePolicy(owner, session)?.failureRecovery?.needsPlanRefresh);
    assert.deepEqual(
      f.service.projectTools(owner, session, [{ name: 'update_plan' }, { name: 'edit_file' }]),
      [{ name: 'update_plan' }],
    );
    assert.equal(
      guard(f, 'update_plan').allowed,
      true,
      'mandatory rebase is not rejected as an old plan-only loop',
    );
    assert.equal(guard(f, 'edit_file', 'module.ts').allowed, false);
    replan(f);
    assert.equal(f.service.runtimePolicy(owner, session)?.failureRecovery?.needsPlanRefresh, false);
    assert.equal(
      f.service.goal(owner, session)?.runtime?.noProgressCheckpoints,
      debt.noProgressCheckpoints,
    );
    assert(
      f.service
        .projectTools(owner, session, [{ name: 'update_plan' }, { name: 'edit_file' }])
        .some((t) => t.name === 'edit_file'),
    );
  }));

test('a real awaiting write archive isolates the original path across tool names and failures; independent work and exact receipt reads remain available', () =>
  fixture(async (f) => {
    create(f);
    const run = start(f),
      archive = new ToolContextArchive(f.store);
    const detail = archive.begin(
      scope(run.id),
      {
        id: 'unknown-write',
        name: 'write_file',
        arguments: { path: 'uncertain.txt', content: 'one effect only' },
      },
      new Date(f.clock()).toISOString(),
    );
    const filename = join(f.dir, 'uncertain.txt');
    await writeFile(filename, 'one effect only');
    const original = f.store.get('tool-payload', detail.id, owner),
      originalDetail = f.store.get('tool-detail', detail.id, owner);
    const generation: GoalOperationQuarantine = {
      id: 'paid:request-1',
      kind: 'generation',
      toolNames: ['generate_image'],
      requestId: 'request-1',
      intentKey: 'same-material',
      status: 'unknown',
      receiptRef: 'original-charge-receipt',
    };
    finishFailure(f, run, { kind: 'unknown_operation', quarantines: [generation] });
    const c = claim(f);
    assert.equal(c.quarantines.length, 2);
    const active = reconcile(f, c);
    assert.equal(active.status, 'active');
    assert.equal(guard(f, 'read_file', 'uncertain.txt').allowed, true);
    assert.equal(guard(f, 'get_media_job').allowed, true);
    assert.equal(guard(f, 'write_file', 'uncertain.txt').allowed, false);
    assert.equal(guard(f, 'edit_file', './uncertain.txt').allowed, false);
    assert.equal(guard(f, 'import_generated_asset', 'uncertain.txt').allowed, false);
    assert.equal(
      f.service.guard(owner, run.goalId!, {
        name: 'prepare_game_asset',
        args: { outputDir: '.' },
        argsSha256: goalDigest({ outputDir: '.' }),
      }).allowed,
      false,
    );
    assert.equal(guard(f, 'write_file', 'independent.txt').allowed, true);
    assert.equal(
      guard(f, 'run_command', 'independent.txt').allowed,
      false,
      'a model-supplied path does not constrain an opaque command',
    );
    assert.equal(
      guard(f, 'generate_image', undefined, { requestId: 'changed-id', intentKey: 'changed-name' })
        .allowed,
      false,
    );
    const names = f.service
      .projectTools(owner, session, [
        { name: 'write_file' },
        { name: 'generate_image' },
        { name: 'get_media_job' },
      ])
      .map((v) => v.name);
    assert.deepEqual(names, ['write_file', 'get_media_job']);
    assert.throws(() => f.service.complete(owner, session, [], active.contractHash), /隔离|未知/);
    // A new failed run is a new incident, not permission to forget the old effect.
    const next = main(f, 'independent-main');
    f.store.put('run', owner, next);
    f.service.begin(owner, active.id, next.id);
    finishFailure(f, next, { kind: 'network' });
    assert.equal(f.service.failureRecovery(owner, session)?.quarantinesCount, 2);
    const second = claim(f);
    assert.throws(() => reconcile(f, second, { quarantines: [] }), /终态回执/);
    assert.throws(
      () =>
        reconcile(f, second, {
          quarantines: second.quarantines.map((q) =>
            q.id === generation.id ? { ...q, requestId: 'new-id' } : q,
          ),
        }),
      /身份|隔离/,
    );
    const proof = second.quarantines.map((q) => ({
      id: q.id,
      status: 'failed' as const,
      receiptRef: 'auth-get-' + q.id,
      receiptSha256: goalDigest('authenticated fixture response:' + q.id),
      ...(q.requestId ? { requestId: q.requestId } : {}),
    }));
    reconcile(f, second, { quarantines: [], resolvedOperations: proof });
    assert.equal(f.service.failureRecovery(owner, session)?.quarantinesCount, 0);
    assert.deepEqual(f.store.get('tool-payload', detail.id, owner), original);
    assert.deepEqual(f.store.get('tool-detail', detail.id, owner), originalDetail);
    assert.equal(await readFile(filename, 'utf8'), 'one effect only');
  }));

test('new contracts carry sealed old unknowns atomically and a new contract hash cannot launder isolation', () =>
  fixture((f) => {
    create(f);
    const run = start(f);
    const q: GoalOperationQuarantine = {
      id: 'old-write',
      kind: 'tool',
      toolNames: ['edit_file'],
      paths: ['src/locked.ts'],
      status: 'unknown',
    };
    finishFailure(f, run, { kind: 'unknown_operation', quarantines: [q] });
    const old = journal(f),
      oldHead = old.at(-1)!,
      oldContract = f.service.goal(owner, session)!.contractHash;
    const amended = f.service.amend(
      owner,
      session,
      '还必须保留用户明确的新约束',
      'new-user-message',
    );
    assert.notEqual(amended.contractHash, oldContract);
    const inherited = f.service.failureRecovery(owner, session)!;
    assert.equal(inherited.quarantinesCount, 1);
    assert.deepEqual(inherited.inheritedFrom, {
      eventId: oldHead.id,
      sha256: oldHead.sha256,
      contractHash: oldContract,
    });
    assert.deepEqual(journal(f).slice(0, old.length), old);
    const c = claim(f);
    assert.throws(() => reconcile(f, c, { quarantines: [] }), /终态回执/);
    const active = reconcile(f, c);
    assert.equal(active.status, 'active');
    assert.equal(active.runtime?.action, 'rebase');
    replan(f);
    assert.equal(guard(f, 'write_file', 'src/locked.ts').allowed, false);
    assert.equal(guard(f, 'write_file', 'src/new.ts').allowed, true);
    assert.equal(active.userConstraints?.at(-1)?.text, '还必须保留用户明确的新约束');
    assert.throws(
      () =>
        f.store.put(GOAL_FAILURE_RECOVERY_KIND, owner, {
          ...oldHead,
          state: { ...oldHead.state, quarantines: [] },
        }),
      /immutable/,
    );
    assert.throws(() => f.store.remove(GOAL_FAILURE_RECOVERY_KIND, oldHead.id, owner), /immutable/);
  }));

test('user pause/cancel wins over claims, restarts and late snapshots; explicit resume rechecks retained unknowns', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      q: GoalOperationQuarantine = {
        id: 'external-summary',
        kind: 'external',
        toolNames: ['__context_summary_original__'],
        status: 'unknown',
      };
    finishFailure(f, run, { kind: 'unknown_operation', quarantines: [q] });
    const c = claim(f),
      beforePause = snapshot(f, c),
      g = f.service.goal(owner, session)!;
    const paused = f.service.control(owner, session, 'pause', g.revision);
    assert.equal(paused.status, 'paused');
    assert.equal(f.service.failureRecoveryDue().length, 0);
    assert.throws(
      () => f.service.reconcileFailureRecovery(owner, session, g.revision, c.claimId, beforePause),
      /变化|保护/,
    );
    f.reopen();
    f.advance(3600000);
    assert.equal(f.service.goal(owner, session)?.status, 'paused');
    assert.equal(f.service.failureRecoveryDue().length, 0);
    const amended = f.service.amend(owner, session, '仍保留原暂停，不隐式恢复');
    assert.equal(amended.status, 'paused');
    assert.equal(f.service.failureRecoveryDue().length, 0);
    const continued = f.service.control(owner, session, 'resume', amended.revision);
    assert.equal(continued.status, 'interrupted');
    const again = claim(f);
    reconcile(f, again);
    replan(f);
    assert.equal(f.service.failureRecovery(owner, session)?.quarantinesCount, 1);
    const next = main(f, 'user-cancelled');
    f.store.put('run', owner, next);
    f.service.begin(owner, continued.id, next.id);
    f.service.finishRun(owner, { ...next, status: 'cancelled', error: 'user stop' });
    assert.equal(f.service.goal(owner, session)?.status, 'paused');
    assert.equal(f.service.failureRecoveryDue().length, 0);
  }));

test('snapshots require a fresh in-process host attestation and exact owner/project/session/Goal/source contract', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    const c = claim(f),
      revision = f.service.goal(owner, session)!.revision;
    const host = snapshot(f, c);
    assert.throws(
      () =>
        f.service.reconcileFailureRecovery(
          owner,
          session,
          revision,
          c.claimId,
          structuredClone(host),
        ),
      /宿主核对/,
    );
    for (const overrides of [
      { projectId: 'foreign' },
      { sessionId: 'other-session' },
      { goalId: 'other-goal' },
      { contractHash: goalDigest('foreign contract') },
      { sourceRunId: 'foreign-run' },
      { observedAt: new Date(f.clock() - 180000).toISOString() },
    ])
      assert.throws(() => reconcile(f, c, overrides), /scope|新鲜性/);
    host.sourceVersion = goalDigest('mutated after branding');
    assert.throws(
      () => f.service.reconcileFailureRecovery(owner, session, revision, c.claimId, host),
      /宿主核对/,
    );
    assert.throws(
      () => f.service.claimFailureRecovery('foreign-owner', session, revision, c.eventId),
      /不存在/,
    );
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
  }));

test('unverified context defers without inventing tamper; proven integrity/confirmed-loop holds do not auto continue', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    let c = claim(f);
    reconcile(f, c, { canonicalVerified: false, citationsVerified: false });
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    assert.equal(f.service.failureRecovery(owner, session)?.status, 'waiting');
    c = claim(f);
    f.service.deferFailureRecovery(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
      c.claimId,
      { kind: 'integrity_violation', evidenceRefs: ['actual-tamper-receipt'] },
    );
    assert.equal(f.service.failureRecovery(owner, session)?.status, 'held');
    f.advance(86400000);
    assert.equal(f.service.failureRecoveryDue().length, 0);
    assert.equal(f.service.due().length, 0);
    assert.equal(guard(f, 'read_file', 'module.ts').allowed, false);
    assert.throws(
      () =>
        f.service.scheduleFailureRecovery(
          owner,
          session,
          f.service.goal(owner, session)!.revision,
          { kind: 'network' },
        ),
      /完整性|循环/,
    );
    assert.throws(
      () =>
        f.service.claimFailureRecovery(
          owner,
          session,
          f.service.goal(owner, session)!.revision,
          f.service.failureRecovery(owner, session)!.eventId,
        ),
      /保护|退避/,
    );
    let g = f.service.goal(owner, session)!;
    g = f.service.control(owner, session, 'pause', g.revision);
    const amended = f.service.amend(owner, session, '新约束不解除已确认的完整性保护');
    assert.equal(amended.status, 'paused');
    assert.equal(f.service.failureRecovery(owner, session)?.holdKind, 'integrity_violation');
    assert.throws(
      () => f.service.control(owner, session, 'resume', amended.revision),
      /完整性|循环/,
    );
    assert.equal(f.service.failureRecoveryDue().length, 0);
  }));

test('cancelled recovery checks back off, retain unknown operations and can verify later', () =>
  fixture((f) => {
    create(f);
    const q: GoalOperationQuarantine = {
      id: 'generation:unknown',
      kind: 'generation',
      toolNames: ['generate_image'],
      status: 'unknown',
      requestId: 'original-request',
    };
    finishFailure(f, start(f), { kind: 'host_restart', quarantines: [q] });
    const c = claim(f);
    f.service.deferFailureRecovery(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
      c.claimId,
      goalFailureFromRecoveryCheck({
        code: 'GOAL_RECOVERY_CONTEXT_DEFERRED',
        classification: 'cancelled',
      }),
    );
    const waiting = journal(f).at(-1)!;
    assert.equal(waiting.state.status, 'waiting');
    assert.equal(waiting.state.holdKind, undefined);
    assert.deepEqual(waiting.state.quarantines, [q]);
    assert.equal(f.service.failureRecoveryDue().length, 0);
    const nextClaim = claim(f);
    assert.equal(reconcile(f, nextClaim).status, 'active');
    assert.deepEqual(journal(f).at(-1)!.state.quarantines, [q]);
    assert.equal(
      goalFailureFromRecoveryCheck({
        code: 'GOAL_RECOVERY_CONTEXT_INVALID',
        classification: 'run_trace_chain_invalid',
      }).kind,
      'integrity_violation',
    );
  }));

for (const kind of ['integrity_violation', 'confirmed_loop'] as const)
  test(`startup preserves a ${kind} hold after a healthy handoff without misreporting contract damage`, () =>
    fixture((f) => {
      create(f);
      const q: GoalOperationQuarantine = {
        id: 'generation:unknown',
        kind: 'generation',
        toolNames: ['generate_image'],
        status: 'unknown',
        requestId: 'original-request',
      };
      finishFailure(f, start(f), { kind: 'host_restart', quarantines: [q] });
      assert.equal(reconcile(f, claim(f)).status, 'active');
      const c = claim(f);
      f.service.deferFailureRecovery(
        owner,
        session,
        f.service.goal(owner, session)!.revision,
        c.claimId,
        { kind },
      );
      const goal = f.service.goal(owner, session)!;
      assert.equal(goal.status, 'active');
      const history = JSON.stringify(journal(f));
      f.reopen();
      const stopped = f.service.goal(owner, session)!;
      assert.equal(stopped.status, 'blocked');
      assert.match(stopped.reason!, kind === 'confirmed_loop' ? /无效循环保护/ : /恢复完整性保护/);
      assert.doesNotMatch(stopped.reason!, /契约校验失败/);
      assert.equal(stopped.contractHash, goal.contractHash);
      assert.equal(JSON.stringify(journal(f)), history);
      assert.equal(f.service.failureRecoveryDue().length, 0);
      assert.equal(f.service.due().length, 0);
      assert.throws(() => f.service.begin(owner, goal.id, 'not-started'), /不能开始/);
      f.reopen();
      assert.deepEqual(f.service.goal(owner, session), stopped);
      const paused = f.service.control(owner, session, 'pause', stopped.revision);
      f.reopen();
      assert.deepEqual(f.service.goal(owner, session), JSON.parse(JSON.stringify(paused)));
      assert.equal(f.service.failureRecovery(owner, session)?.holdKind, kind);
    }));

test('real pending permission and explicit unknown/exhausted credit never become available by a recovery snapshot', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    f.store.put('capability-request', owner, {
      id: 'permission-1',
      sessionId: session,
      pluginId: 'required-plugin',
      state: 'pending',
    });
    let c = claim(f);
    reconcile(f, c);
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    f.store.put('capability-request', owner, {
      id: 'permission-1',
      sessionId: session,
      pluginId: 'required-plugin',
      state: 'cancelled',
    });
    let g = f.service.goal(owner, session)!;
    g = f.service.recordCreditState(owner, session, g.revision, {
      status: 'unknown',
      backend: 'http://fixture.invalid',
      requestId: 'credit-1',
      observedAt: new Date(f.clock()).toISOString(),
    });
    c = claim(f);
    reconcile(f, c, { creditStatus: 'available' });
    assert.equal(f.service.goal(owner, session)?.creditState?.status, 'unknown');
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    f.advance(1);
    g = f.service.goal(owner, session)!;
    f.service.recordCreditState(owner, session, g.revision, {
      status: 'exhausted',
      backend: 'http://fixture.invalid',
      requestId: 'credit-2',
      observedAt: new Date(f.clock()).toISOString(),
      remaining: 0,
    });
    c = claim(f);
    reconcile(f, c, { creditStatus: 'available' });
    assert.equal(f.service.goal(owner, session)?.status, 'credit_limited');
    f.advance(1);
    g = f.service.goal(owner, session)!;
    f.service.recordCreditState(owner, session, g.revision, {
      status: 'available',
      backend: 'http://fixture.invalid',
      requestId: 'credit-3',
      observedAt: new Date(f.clock()).toISOString(),
      remaining: 9,
    });
    c = claim(f);
    const ready = reconcile(f, c);
    assert.equal(ready.status, 'active');
    assert.equal(ready.creditState?.requestId, 'credit-3');
  }));

test('preflight before any Main uses explicit initial-goal provenance; a missing Run cannot be disguised as initial after execution', () =>
  fixture((f) => {
    let g = create(f);
    g = f.service.scheduleFailureRecovery(owner, session, g.revision, {
      kind: 'network',
      evidenceRefs: ['bootstrap-unavailable'],
    });
    const c = claim(f);
    assert.equal(c.sourceRunId, g.id);
    assert.equal(c.sourceKind, 'initial-goal');
    reconcile(f, c);
    const run = start(f);
    finishFailure(f, run);
    const next = claim(f);
    assert.equal(next.sourceRunId, run.id);
    assert.equal(next.sourceKind, 'run');
    assert.throws(() => reconcile(f, next, { sourceRunId: g.id }), /scope/);
  }));

test('health-check deferral needs no fabricated source SHA and its append-only provenance survives a restart', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    const c = claim(f),
      before = f.service.goal(owner, session)!;
    const deferred = f.service.deferFailureRecovery(owner, session, before.revision, c.claimId, {
      kind: 'network',
      evidenceRefs: ['authenticated-get-connect-failed'],
    });
    assert.equal(deferred?.status, 'waiting');
    assert.equal(f.service.goal(owner, session)?.revision, before.revision);
    const latest = journal(f).at(-1)!;
    assert.equal(latest.observation, undefined);
    assert.equal(latest.checkFailure?.evidenceRefs?.[0], 'authenticated-get-connect-failed');
    f.reopen();
    assert.deepEqual(journal(f).at(-1), latest);
    assert.throws(
      () =>
        f.service.deferFailureRecovery(owner, session, before.revision, c.claimId, {
          kind: 'network',
        }),
      /领取|变化/,
    );
    assert.equal(f.service.failureRecoveryDue().length, 0);
  }));

test('failure journaling joins the caller-owned Session finish transaction without committing it or losing its rollback', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      before = f.service.goal(owner, session)!;
    f.store.db.exec('BEGIN IMMEDIATE');
    finishFailure(f, run);
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    assert.equal(journal(f).length, 1);
    f.store.db.exec('ROLLBACK');
    assert.deepEqual(f.service.goal(owner, session), before);
    assert.equal(journal(f).length, 0);
    assert.equal(f.store.get<Run>('run', run.id, owner)?.status, 'running');
    f.store.db.exec('BEGIN IMMEDIATE');
    finishFailure(f, run);
    f.store.db.exec('COMMIT');
    assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
    assert.equal(journal(f).length, 1);
    assert.equal(f.store.get<Run>('run', run.id, owner)?.status, 'interrupted');
  }));

test('same pending receipt polls do not repeatedly invalidate the plan or mint new coordination strategy keys', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      q: GoalOperationQuarantine = {
        id: 'summary-original',
        kind: 'external',
        toolNames: ['__context_summary_original__'],
        status: 'unknown',
        receiptRef: 'original-input',
      };
    finishFailure(f, run, { kind: 'host_restart', quarantines: [q] });
    const first = claim(f);
    reconcile(f, first);
    replan(f);
    const before = f.service.goal(owner, session)!,
      key = f.service.failureRecovery(owner, session)!.causalRecoveryKey;
    const next = claim(f);
    reconcile(f, next, {
      quarantines: [{ ...q, receiptRef: 'new-read-only-get-archive' }],
      observationRefs: ['another-get-result'],
    });
    assert.equal(f.service.failureRecovery(owner, session)!.causalRecoveryKey, key);
    assert.equal(f.service.failureRecovery(owner, session)!.needsPlanRefresh, false);
    assert.equal(
      f.service.goal(owner, session)!.revision,
      before.revision,
      'same poll is not another host rebase',
    );
    const count = journal(f).length;
    f.service.scheduleFailureRecovery(owner, session, before.revision, {
      kind: 'unknown_operation',
      quarantines: [{ ...q, receiptRef: 'newer-get' }],
    });
    assert.equal(
      journal(f).length,
      count,
      'new receipt archive ID cannot issue another recovery vote',
    );
  }));

test('the Main projection is byte bounded with explicit omissions while the complete isolation set stays durable', () =>
  fixture((f) => {
    create(f);
    const run = start(f);
    const quarantines: GoalOperationQuarantine[] = Array.from({ length: 40 }, (_, i) => ({
      id: 'a-unknown-' + i,
      kind: 'external',
      toolNames: ['私'.repeat(200)],
      receiptRef: '证'.repeat(220),
      status: 'unknown',
    }));
    quarantines.push({
      id: 'context-summary-barrier:' + session,
      kind: 'external',
      toolNames: ['__context_summary_original__'],
      status: 'unknown',
    });
    finishFailure(f, run, {
      kind: 'unknown_operation',
      quarantines,
      evidenceRefs: Array.from({ length: 64 }, (_, i) => '证'.repeat(220) + i),
    });
    const view = f.service.failureRecovery(owner, session)!;
    assert(Buffer.byteLength(JSON.stringify(view), 'utf8') <= 8192);
    assert.equal(view.quarantinesCount, 41);
    assert.equal(view.hasContextSummaryBarrier, true);
    assert(
      !view.quarantines.some((q) => q.id === 'context-summary-barrier:' + session),
      'a hidden later quarantine cannot hide the full-state policy flag',
    );
    assert(view.omittedQuarantines > 0);
    assert(view.omittedEvidenceRefs > 0);
    assert.equal(journal(f).at(-1)!.state.quarantines.length, 41);
    assert.equal(journal(f).at(-1)!.state.failure.evidenceRefs?.length, 64);
    assert.equal(
      f.service.failureRecoveryCoversExternal(owner, session, [
        'context-summary-barrier:' + session,
      ]),
      false,
      'waiting is not an active isolation witness',
    );
    reconcile(f, claim(f));
    assert.equal(
      f.service.failureRecoveryCoversExternal(owner, session, [
        'context-summary-barrier:' + session,
      ]),
      true,
      'full-state membership is independent of omitted display rows',
    );
    assert.equal(f.service.failureRecoveryCoversExternal(owner, session, ['foreign-job']), false);
    assert.equal(
      f.service.failureRecoveryCoversExternal('foreign-owner', session, [
        'context-summary-barrier:' + session,
      ]),
      false,
    );
  }));

test('receipt watching does not misclassify a host-observed independent edit as another external environment drift', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      q: GoalOperationQuarantine = {
        id: 'unrelated-pending',
        kind: 'external',
        toolNames: ['__context_summary_original__'],
        status: 'unknown',
      };
    finishFailure(f, run, { kind: 'network', quarantines: [q] });
    assert.equal(
      f.service.failureRecovery(owner, session)?.hasContextSummaryBarrier,
      false,
      'a different arbitrary quarantine ID cannot claim the summary lane',
    );
    reconcile(f, claim(f));
    const next = main(f, 'independent-write');
    f.store.put('run', owner, next);
    f.service.begin(owner, next.goalId!, next.id);
    const newSource = goalDigest('actual new independent source'),
      proof = {
        kind: 'file' as const,
        ref: 'new-source-file',
        sha256: newSource,
        sourceVersion: newSource,
        environmentVersion: environment,
      };
    f.service.checkpoint(owner, next.goalId!, next.id, {
      phase: 'tool',
      sourceVersion: newSource,
      environmentVersion: environment,
      operation: {
        name: 'write_file',
        argsSha256: goalDigest('independent write'),
        resultSha256: newSource,
        succeeded: true,
      },
      verifiedEvidence: [proof],
    });
    f.service.finishRun(owner, { ...next, status: 'completed' });
    const before = f.service.goal(owner, session)!;
    assert(before.runtime!.verifiedEvidence.length);
    reconcile(f, claim(f), { sourceVersion: newSource });
    const after = f.service.goal(owner, session)!;
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.runtime!.verifiedEvidence, before.runtime!.verifiedEvidence);
    assert.equal(f.service.failureRecovery(owner, session)?.needsPlanRefresh, false);
  }));

test('a failed GET while an otherwise active Goal watches an unknown branch blocks new model starts until the host is healthy again', () =>
  fixture((f) => {
    create(f);
    const run = start(f),
      q: GoalOperationQuarantine = {
        id: 'pending-image',
        kind: 'generation',
        toolNames: ['generate_image'],
        status: 'unknown',
        requestId: 'original-image',
      };
    finishFailure(f, run, { kind: 'network', quarantines: [q] });
    reconcile(f, claim(f));
    assert.equal(f.service.due().length, 1);
    const watching = claim(f);
    f.service.deferFailureRecovery(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
      watching.claimId,
      { kind: 'network', evidenceRefs: ['health-get-disconnected'] },
    );
    assert.equal(f.service.goal(owner, session)?.status, 'active');
    assert.equal(
      f.service.due().length,
      0,
      'the pending Main scheduler must not outrun a failed health check',
    );
    assert.throws(
      () => f.service.begin(owner, run.goalId!, 'not-authorized-to-start'),
      /核对|退避/,
    );
    assert.equal(f.service.failureRecoveryDue().length, 0);
    reconcile(f, claim(f));
    assert.equal(f.service.due().length, 1);
    assert.equal(f.service.goal(owner, session)?.rounds, 1);
  }));

test('journal tampering, completed Goals and genuinely blocked runtime never yield automatic recovery work', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    const head = journal(f).at(-1)!;
    f.store.db.exec('DROP TRIGGER immutable_goal_failure_recovery_update');
    f.store.put(GOAL_FAILURE_RECOVERY_KIND, owner, {
      ...head,
      state: { ...head.state, quarantines: [], reason: 'tampered' },
    });
    assert.throws(() => f.service.failureRecovery(owner, session), /完整性/);
    f.advance(3600000);
    assert.deepEqual(f.service.failureRecoveryDue(), []);
    // These scope/status guards are tested independently of a corrupt history.
    const other = f.service.create(owner, 'finished-session', project, '另一独立目标', 'ark', {});
    f.store.put('agent-goal', owner, { ...other, status: 'completed' });
    const final = f.store.get('agent-goal', other.id, owner);
    f.reopen();
    assert.deepEqual(f.store.get('agent-goal', other.id, owner), final);
    const third = f.service.create(
      owner,
      'loop-session',
      project,
      '真实循环需原监护纠正',
      'ark',
      {},
    );
    f.store.put('agent-goal', owner, { ...third, status: 'blocked' });
    assert.throws(
      () =>
        f.service.scheduleFailureRecovery(owner, 'loop-session', third.revision, {
          kind: 'network',
        }),
      /保护/,
    );
    assert(!f.service.failureRecoveryDue().some((v) => v.goalId === third.id));
  }));

test('the exported journal reader performs the complete chain check under SQLite query_only without schema/cache writes', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    const expected = journal(f).at(-1)!;
    const before = f.store.db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
    f.store.db.exec('PRAGMA query_only=ON');
    try {
      assert.deepEqual(
        readGoalFailureRecoveryJournal(f.store, owner, f.service.goal(owner, session)!),
        expected,
      );
      assert.equal(
        readGoalFailureRecoveryJournal(f.store, 'foreign', f.service.goal(owner, session)!),
        undefined,
      );
      assert.deepEqual(
        f.store.db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(),
        before,
      );
    } finally {
      f.store.db.exec('PRAGMA query_only=OFF');
    }
  }));

test('an unknown submitted independent review keeps its native record/usage and schedules a fresh Main, without replaying or adopting that review', () =>
  fixture((f) => {
    create(f);
    f.service.enableSupervision(owner, session);
    const run = start(f);
    f.store.put('run', owner, {
      ...run,
      status: 'completed',
      endedAt: new Date(f.clock()).toISOString(),
    });
    f.service.finishRun(owner, { ...run, status: 'completed' });
    const { intent } = f.service.startReview(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
    );
    const interrupted = f.service.failReview(
      owner,
      session,
      intent.id,
      'independent response was not received',
      { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
      true,
    );
    assert.equal(interrupted.status, 'interrupted');
    assert.equal(interrupted.supervision?.status, 'unknown');
    const record = f.store.get('goal-review-result', intent.id, owner),
      originalIntent = f.store.get('goal-review-intent', intent.id, owner);
    const c = claim(f);
    assert.deepEqual(
      c.quarantines.map((q) => q.toolNames),
      [['__goal_review_original__']],
    );
    const active = reconcile(f, c);
    assert.equal(active.status, 'active');
    assert.equal(active.supervision?.candidate, undefined);
    assert.equal(active.supervision?.totalTokens, 55);
    assert.equal(guard(f, 'write_file', 'independent.ts').allowed, true);
    assert.throws(() => f.service.complete(owner, session, [], active.contractHash), /未决|未知/);
    // A late response accounts real usage but cannot retroactively apply an old
    // reviewer decision or resolve an unknown receipt by assertion.
    f.service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: 'late native result' },
      { totalTokens: 80 },
    );
    assert.equal(f.service.goal(owner, session)?.status, 'active');
    assert.equal(f.service.goal(owner, session)?.supervision?.totalTokens, 80);
    assert.deepEqual(f.store.get('goal-review-result', intent.id, owner), record);
    assert.deepEqual(f.store.get('goal-review-intent', intent.id, owner), originalIntent);
    assert.equal(f.service.failureRecovery(owner, session)?.quarantinesCount, 1);
    assert.equal(
      f.store.list('goal-review-intent', owner).length,
      1,
      'no provider review is resubmitted by reconciliation',
    );
  }));

test('a late unknown review after user pause records charges without adding an automatic recovery incident', () =>
  fixture((f) => {
    create(f);
    f.service.enableSupervision(owner, session);
    const run = start(f);
    f.service.finishRun(owner, { ...run, status: 'completed' });
    const { intent } = f.service.startReview(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
    );
    f.service.control(owner, session, 'pause', f.service.goal(owner, session)!.revision);
    f.service.failReview(
      owner,
      session,
      intent.id,
      'late abort/unknown',
      { totalTokens: 41 },
      true,
    );
    assert.equal(f.service.goal(owner, session)?.status, 'paused');
    assert.equal(journal(f).length, 0);
    f.advance(86400000);
    assert.deepEqual(f.service.failureRecoveryDue(), []);
    assert.equal(f.service.goal(owner, session)?.supervision?.totalTokens, 41);
  }));

test('new Main UUIDs and failure-event IDs alone cannot mint fresh coordination recovery facts', () =>
  fixture((f) => {
    create(f);
    finishFailure(f, start(f));
    reconcile(f, claim(f));
    const key = f.service.failureRecovery(owner, session)!.causalRecoveryKey;
    const second = main(f, 'different-new-run-id');
    f.store.put('run', owner, second);
    f.service.begin(owner, second.goalId!, second.id);
    finishFailure(f, second, { kind: 'network', evidenceRefs: ['new-error-archive-id'] });
    reconcile(f, claim(f));
    assert.equal(f.service.failureRecovery(owner, session)!.causalRecoveryKey, key);
    assert.equal(f.service.goal(owner, session)?.rounds, 2);
  }));

test('every completed recovery Main with unresolved branches requires a new bound prefix before the next Main starts', () =>
  fixture((f) => {
    create(f);
    const failed = start(f),
      q: GoalOperationQuarantine = {
        id: 'old-summary',
        kind: 'external',
        toolNames: ['__context_summary_original__'],
        status: 'unknown',
      };
    finishFailure(f, failed, { kind: 'network', quarantines: [q] });
    let c = claim(f);
    reconcile(f, c);
    const key = f.service.failureRecovery(owner, session)!.causalRecoveryKey;
    for (let i = 0; i < 2; i++) {
      const run = main(f, 'new-completed-main-' + i);
      f.store.put('run', owner, run);
      f.service.begin(owner, run.goalId!, run.id);
      f.store.put('run', owner, {
        ...run,
        status: 'completed',
        endedAt: new Date(f.clock()).toISOString(),
      });
      f.service.finishRun(owner, { ...run, status: 'completed' });
      assert.equal(f.service.goal(owner, session)?.status, 'active');
      assert.equal(f.service.failureRecovery(owner, session)?.status, 'waiting');
      assert.equal(f.service.failureRecovery(owner, session)?.sourceRunId, run.id);
      assert.equal(f.service.due().length, 0);
      assert.throws(() => f.service.begin(owner, run.goalId!, 'stale-context-main'), /核对|退避/);
      c = claim(f);
      assert.equal(c.sourceRunId, run.id);
      reconcile(f, c, { observationRefs: ['new-complete-prefix-proof-' + i] });
      assert.equal(f.service.failureRecovery(owner, session)?.status, 'active');
      assert.equal(f.service.failureRecovery(owner, session)?.causalRecoveryKey, key);
      assert.equal(f.service.goal(owner, session)?.rounds, i + 2);
    }
  }));

for (const error of ['ECONNRESET fixture', 'HTTP 503 upstream service unavailable'])
  test(`healthy bootstrap cannot reset repeated ${error} model-failure backoff across new Run IDs`, () =>
    fixture((f) => {
      const first = create(f),
        input = goalFailureFromRun({ status: 'failed', error });
      f.service.scheduleFailureRecovery(owner, session, first.revision, input);
      for (let i = 0; i < 12; i++) {
        const state = f.service.failureRecovery(owner, session)!;
        assert.equal(Date.parse(state.nextCheckAt!) - f.clock(), failureRecoveryBackoffMs(i + 1));
        assert.equal(f.service.due().length, 0);
        const c = claim(f);
        reconcile(f, c);
        const run = { ...main(f, 'same-cause-new-main-' + i), error };
        f.store.put('run', owner, run);
        f.service.begin(owner, first.id, run.id);
        finishFailure(f, run, input);
        assert.equal(f.service.goal(owner, session)?.rounds, i + 1);
      }
      assert.equal(f.service.failureRecovery(owner, session)?.attempts, 12);
      assert.equal(journal(f).filter((r) => r.event === 'incident').length, 13);
      const c = claim(f);
      reconcile(f, c, { sourceVersion: goalDigest('new verified version') });
      assert.equal(
        f.service.failureRecovery(owner, session)?.attempts,
        0,
        'a genuine known source change may reset only the backoff streak',
      );
      const changed = { ...main(f, 'new-source-model-failure'), error };
      f.store.put('run', owner, changed);
      f.service.begin(owner, first.id, changed.id);
      finishFailure(f, changed, input);
      assert.equal(
        Date.parse(f.service.failureRecovery(owner, session)!.nextCheckAt!) - f.clock(),
        1000,
      );
      reconcile(f, claim(f), { sourceVersion: goalDigest('new verified version') });
      const normal = main(f, 'normal-success');
      f.store.put('run', owner, normal);
      f.service.begin(owner, first.id, normal.id);
      f.service.finishRun(owner, { ...normal, status: 'completed' });
      assert.equal(f.service.failureRecovery(owner, session)?.attempts, 0);
      assert.equal(
        journal(f).filter((r) => r.event === 'incident').length,
        14,
        'the old failures remain append-only',
      );
    }));

test('reviewing plus waiting can obtain a fresh prefix without bypassing independent review, then reseals its feedback before Main', () =>
  fixture((f) => {
    create(f);
    f.service.enableSupervision(owner, session);
    const failed = start(f),
      q: GoalOperationQuarantine = {
        id: 'summary-still-unknown',
        kind: 'external',
        toolNames: ['__context_summary_original__'],
        status: 'unknown',
      };
    finishFailure(f, failed, { kind: 'network', quarantines: [q] });
    reconcile(f, claim(f));
    const normal = main(f, 'normal-main-before-review');
    f.store.put('run', owner, normal);
    f.service.begin(owner, normal.goalId!, normal.id);
    f.service.finishRun(owner, { ...normal, status: 'completed' });
    assert.equal(f.service.goal(owner, session)?.status, 'reviewing');
    assert.equal(f.service.failureRecovery(owner, session)?.status, 'waiting');
    const due = f.service.failureRecoveryDue()[0];
    assert(due);
    assert.equal(due.mode, 'reconcile-only');
    reconcile(f, claim(f));
    assert.equal(f.service.goal(owner, session)?.status, 'reviewing');
    assert.equal(f.service.goal(owner, session)?.supervision?.status, 'pending');
    assert.equal(f.service.due().length, 0);
    assert.equal(f.service.reviewDue().length, 1);
    const { intent } = f.service.startReview(
      owner,
      session,
      f.service.goal(owner, session)!.revision,
    );
    f.service.recordReview(owner, session, intent.id, {
      action: 'continue',
      summary: '继续主干已授权工作',
    });
    assert.equal(f.service.goal(owner, session)?.status, 'active');
    assert.equal(f.service.failureRecovery(owner, session)?.status, 'waiting');
    assert.equal(f.service.due().length, 0);
    assert.throws(
      () => f.service.begin(owner, normal.goalId!, 'before-feedback-seal'),
      /核对|退避/,
    );
    reconcile(f, claim(f));
    assert.equal(f.service.due().length, 1);
    assert.equal(f.store.list('goal-review-intent', owner).length, 1);
    assert.equal(f.service.goal(owner, session)?.rounds, 2);
  }));

for (const status of ['failed', 'interrupted'] as const)
  test(`legacy continuous ${status} Main is admitted once from its original idle Session, preserving raw failure and requiring fresh verification`, () =>
    fixture((f) => {
      const legacy = legacyStoppedMain(f);
      f.store.put('run', owner, { ...legacy.run, status });
      const originalRun = f.store.get('run', legacy.run.id, owner),
        originalSession = f.store.get('session', session, owner);
      const before = f.service.goal(owner, session)!;
      assert.equal(journal(f).length, 0);
      f.reopen();
      const admitted = f.service.goal(owner, session)!;
      assert.equal(admitted.status, 'interrupted');
      assert.equal(admitted.rounds, before.rounds);
      assert.equal(admitted.revision, before.revision + 1);
      assert.equal(admitted.contractHash, before.contractHash);
      assert.deepEqual(admitted.runtime, before.runtime);
      assert.deepEqual(f.store.get('run', legacy.run.id, owner), originalRun);
      assert.deepEqual(f.store.get('session', session, owner), originalSession);
      assert.equal(journal(f).length, 1);
      assert.equal(journal(f)[0].state.failure.kind, 'network');
      assert.equal(journal(f)[0].state.sourceRunId, legacy.run.id);
      const seal = journal(f)[0];
      f.reopen();
      assert.deepEqual(journal(f), [seal]);
      const c = claim(f);
      reconcile(f, c, { citationsVerified: false });
      assert.equal(f.service.goal(owner, session)?.status, 'interrupted');
      assert.equal(f.service.due().length, 0);
    }));

test('legacy admission never revives completed-review unknowns, user stops, foreign/missing sources or unavailable authority', async (t) => {
  const cases: Record<string, (f: Fixture, legacy: ReturnType<typeof legacyStoppedMain>) => void> =
    {
      completed_main_unknown_review(f, l) {
        f.store.put('run', owner, { ...l.run, status: 'completed' });
        f.store.put('agent-goal', owner, {
          ...l.goal,
          supervision: { ...l.goal.supervision!, status: 'unknown' },
        });
      },
      user_cancel(f, l) {
        f.store.put('run', owner, { ...l.run, status: 'cancelled' });
      },
      user_pause(f, l) {
        f.store.put('agent-goal', owner, { ...l.goal, status: 'paused' });
      },
      completed_goal(f, l) {
        f.store.put('agent-goal', owner, { ...l.goal, status: 'completed' });
      },
      actual_loop(f, l) {
        f.store.put('agent-goal', owner, {
          ...l.goal,
          status: 'blocked',
          runtime: { ...l.goal.runtime!, action: 'blocked' },
        });
      },
      old_noncontinuous_policy(f, l) {
        f.store.put('agent-goal', owner, { ...l.goal, executionPolicy: undefined });
      },
      archived(f, l) {
        f.store.put('session', owner, {
          ...l.session,
          archivedAt: new Date(f.clock()).toISOString(),
        });
      },
      active_session(f, l) {
        f.store.put('session', owner, { ...l.session, activeRunId: 'another-real-main' });
      },
      cancelled_session(f, l) {
        f.store.put('session', owner, { ...l.session, status: 'cancelled' });
      },
      missing_session(f) {
        f.store.remove('session', session, owner);
      },
      foreign_session(f, l) {
        f.store.put('session', owner, { ...l.session, projectId: 'foreign-project' });
      },
      foreign_owner(f, l) {
        f.store.remove('session', session, owner);
        f.store.put('session', 'foreign-owner', l.session);
      },
      foreign_run_project(f, l) {
        f.store.put('run', owner, { ...l.run, projectId: 'foreign-project' });
      },
      foreign_run_session(f, l) {
        f.store.put('run', owner, { ...l.run, sessionId: 'foreign-session' });
      },
      foreign_run_goal(f, l) {
        f.store.put('run', owner, { ...l.run, goalId: 'foreign-goal' });
      },
      foreign_run_mode(f, l) {
        f.store.put('run', owner, { ...l.run, mode: 'demo' });
      },
      missing_ended_at(f, l) {
        f.store.put('run', owner, { ...l.run, endedAt: undefined });
      },
      invalid_ended_at(f, l) {
        f.store.put('run', owner, { ...l.run, endedAt: 'not-a-terminal-time' });
      },
      pending_credit(f) {
        const g = f.service.goal(owner, session)!;
        f.service.recordCreditState(owner, session, g.revision, {
          status: 'unknown',
          backend: 'http://fixture.invalid',
          requestId: 'credit-unknown',
          observedAt: new Date(f.clock()).toISOString(),
        });
      },
      exhausted_credit(f) {
        const g = f.service.goal(owner, session)!;
        f.service.recordCreditState(owner, session, g.revision, {
          status: 'exhausted',
          backend: 'http://fixture.invalid',
          requestId: 'credit-empty',
          observedAt: new Date(f.clock()).toISOString(),
          remaining: 0,
        });
      },
    };
  for (const [name, mutate] of Object.entries(cases))
    await t.test(name, () =>
      fixture((f) => {
        const legacy = legacyStoppedMain(f);
        mutate(f, legacy);
        const before = f.service.goal(owner, session),
          run = f.store.get('run', legacy.run.id, owner);
        f.reopen();
        assert.equal(journal(f).length, 0);
        assert.deepEqual(f.service.goal(owner, session), before);
        assert.deepEqual(f.store.get('run', legacy.run.id, owner), run);
        assert.deepEqual(f.service.failureRecoveryDue(), []);
        assert.equal(f.service.due().length, 0);
      }),
    );
});
