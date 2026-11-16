import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import {
  SUBAGENT_DISPOSITION_KINDS as kinds,
  subagentDispositionInputSchema,
  subagentDispositionWitnessSchema,
  type HostDispositionWitness,
  type SubagentDispositionDecision,
  type SubagentDispositionInput,
  type SubagentDispositionRecord,
  type SubagentDispositionScope,
  type ValidateDispositionWitness,
} from '../packages/shared/subagent-disposition.ts';
import {
  SubagentDispositionService,
  subagentDispositionDigest as digest,
} from '../apps/agent/subagent-disposition.ts';

const copy = <T>(value: T): T => structuredClone(value);
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-disposition-'));
  const path = join(dir, 'fixture.sqlite');
  const stores = new Set<Store>();
  const open = () => {
    const store = new Store(path);
    store.db.exec('PRAGMA busy_timeout=0');
    stores.add(store);
    return store;
  };
  const store = open();
  t.after(async () => {
    for (const current of stores) current.close();
    await rm(dir, { recursive: true, force: true });
  });
  const scope: SubagentDispositionScope = {
    ownerId: 'owner',
    projectId: 'project',
    sessionId: 'session',
    goalId: 'goal',
    contractHash: digest('contract'),
  };
  const task = {
    id: 'task',
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    goalBinding: { goalId: scope.goalId, contractHash: scope.contractHash },
    status: 'reported',
    role: { id: 'framework', kind: 'implementer' },
    branchSha256: digest('private source'),
    changes: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
    pendingExternal: false,
    cancelled: false,
    workerAttached: false,
  };
  store.put('subagent-task', scope.ownerId, task);
  store.put('usage', 'system', { id: 'old-paid-row', status: 'completed', tokens: 321, fee: 7 });
  store.put('subagent-memory-checkpoint', scope.ownerId, {
    id: 'old-memory',
    state: 'keep original',
  });
  store.put('subagent-no-delivery', scope.ownerId, { id: 'other-old-no-delivery', original: true });
  const witness: HostDispositionWitness = {
    version: 1,
    origin: 'host',
    taskId: task.id,
    taskSha256: digest(task),
    privateSourceSha256: task.branchSha256,
    taskStatus: 'reported',
    roleId: task.role.id,
    roleHash: digest(task.role),
    roleKind: 'implementer',
    currentMainRunId: 'main',
    currentMainSourceSha256: digest('main source'),
    manifest: {
      ref: digest('manifest ref'),
      sha256: digest('complete changed-file manifest'),
      totalFiles: 2,
      files: [
        {
          path: 'src/a.ts',
          kind: 'modified',
          beforeSha256: digest('old a'),
          afterSha256: digest('new a'),
        },
        { path: 'src/b.ts', kind: 'added', beforeSha256: null, afterSha256: digest('new b') },
      ],
    },
    // Intentionally partial, covering one of two files. Closing a rejected
    // source attempt does not pretend to approve or fully inspect its quality.
    textPages: [
      {
        ref: digest('page ref'),
        sha256: digest('verified text page'),
        path: 'src/a.ts',
        view: 'diff',
        offset: 0,
        end: 40,
        totalChars: 9000,
        contentStatus: 'text',
      },
    ],
    evidenceRefs: [
      { kind: 'trace-payload', ref: 'trace-page', sha256: digest('owned consumed trace page') },
    ],
    settlementEligible: true,
    coverage: 'source-delivery-decision-only',
    cloudArtifacts: 'not-assessed',
    runtimeAcceptance: 'not-assessed',
    grantsAcceptance: false,
    grantsPermissions: false,
  };
  const approved = new Set([digest(witness)]);
  const allow = (value: HostDispositionWitness) => approved.add(digest(value));
  // Synthetic fixture validator only. Production must replace this with its
  // actual task/Trace/coverage/current-Main/external/lease/permission checks.
  const validate: ValidateDispositionWitness = (actualScope, input, proof) => {
    const current = store.get<typeof task>('subagent-task', task.id, scope.ownerId);
    assert.deepEqual(actualScope, scope, 'synthetic host scope differs');
    assert(current && !current.pendingExternal && !current.cancelled && !current.workerAttached);
    assert.equal(input.taskId, task.id);
    assert.equal(proof.taskSha256, digest(current));
    assert.equal(proof.privateSourceSha256, current.branchSha256);
    assert.equal(proof.taskStatus, current.status);
    assert.equal(proof.roleHash, digest(current.role));
    assert(approved.has(digest(proof)), 'synthetic host did not attest this witness');
    return true;
  };
  const service = new SubagentDispositionService(store, () => '2026-11-05T00:00:00.000Z');
  const artifact = {
    taskId: witness.taskId,
    taskSha256: witness.taskSha256,
    privateSourceSha256: witness.privateSourceSha256,
  };
  const input = (
    decision: SubagentDispositionDecision = 'integrate_requested',
  ): SubagentDispositionInput => ({
    taskId: task.id,
    decision,
    reason: 'The source delivery needs the documented integration decision.',
    ...(decision === 'defer'
      ? { missingEvidence: ['Need an actual source-bound frame proving this integration path.'] }
      : {}),
  });
  const request = (
    decision: SubagentDispositionDecision = 'integrate_requested',
    overrides: Partial<SubagentDispositionRecord> = {},
  ): SubagentDispositionRecord => ({
    callId: 'call',
    input: input(decision),
    witness: copy(witness),
    expectedHeadSha256: null,
    ...overrides,
  });
  const rows = () =>
    store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const original = () =>
    store.db
      .prepare('SELECT kind,id,owner,data FROM records WHERE kind NOT IN (?,?,?) ORDER BY kind,id')
      .all(kinds.receipt, kinds.head, kinds.call);
  const count = () =>
    Number(
      store.db
        .prepare('SELECT count(*) n FROM records WHERE kind IN (?,?,?)')
        .get(kinds.receipt, kinds.head, kinds.call)!.n,
    );
  const close = (current: Store) => {
    current.close();
    stores.delete(current);
  };
  return {
    store,
    scope,
    task,
    artifact,
    witness,
    input,
    request,
    validate,
    service,
    allow,
    rows,
    original,
    count,
    open,
    close,
  };
}

test('model schema accepts only bounded decision data and defer needs concrete missing evidence', () => {
  const base = { taskId: 'task', decision: 'reject', reason: 'Not the needed implementation.' };
  assert(subagentDispositionInputSchema.safeParse(base).success);
  for (const patch of [
    { grantsAcceptance: true },
    { witness: {} },
    { manifestRef: digest('forged') },
    { decision: 'merged' },
    { reason: '' },
    { reason: 'x'.repeat(1201) },
    { decision: 'defer' },
    { decision: 'defer', missingEvidence: [] },
    { decision: 'defer', missingEvidence: ['unknown'] },
  ])
    assert.equal(subagentDispositionInputSchema.safeParse({ ...base, ...patch }).success, false);
});

test('only reject/rework close this source attempt; flags never accept, merge or cancel and old records remain exact', async (t) => {
  for (const decision of ['integrate_requested', 'defer', 'reject', 'rework'] as const) {
    const f = await fixture(t),
      before = f.original();
    const result = f.service.record(f.scope, f.request(decision), f.validate);
    assert.equal(result.closed, ['reject', 'rework'].includes(decision));
    assert.equal(result.replayed, false);
    assert.equal(result.head!.sequence, 1);
    assert.equal(result.coverage, 'source-delivery-decision-only');
    assert.equal(result.cloudArtifacts, 'not-assessed');
    assert.equal(result.runtimeAcceptance, 'not-assessed');
    assert.equal(result.grantsAcceptance, false);
    assert.equal(result.grantsPermissions, false);
    assert.equal(result.receipt!.filesApplied, false);
    assert.equal(result.receipt!.workerCancelled, false);
    assert.equal(result.receipt!.taskStatusChanged, false);
    assert.equal(
      f.store.get<typeof f.task>('subagent-task', f.task.id, f.scope.ownerId)!.status,
      'reported',
    );
    assert.deepEqual(f.original(), before);
    assert.deepEqual(f.service.read(f.scope, f.artifact), {
      attemptId: result.attemptId,
      head: result.head,
      receipt: result.receipt,
      closed: result.closed,
      coverage: result.coverage,
      cloudArtifacts: result.cloudArtifacts,
      runtimeAcceptance: result.runtimeAcceptance,
      grantsAcceptance: false,
      grantsPermissions: false,
    });
  }
});

test('verified nonempty text page plus complete changed metadata permits rejection without claiming all source was read', async (t) => {
  const f = await fixture(t);
  assert(f.witness.textPages[0].end < f.witness.textPages[0].totalChars);
  assert(f.witness.manifest.totalFiles > f.witness.textPages.length);
  assert.equal(f.service.record(f.scope, f.request('reject'), f.validate).closed, true);
});

test('active/cancelled/stale/unknown, non-implementers, empty/binary/unbound text coverage fail closed', async (t) => {
  const f = await fixture(t);
  for (const status of ['queued', 'running', 'cancelled', 'stale', 'unknown']) {
    const witness = { ...f.witness, taskStatus: status } as HostDispositionWitness;
    assert.equal(subagentDispositionWitnessSchema.safeParse(witness).success, false);
    assert.throws(() => f.service.record(f.scope, f.request('reject', { witness }), f.validate));
  }
  for (const mutate of [
    (w: any) => (w.roleKind = 'reviewer'),
    (w: any) => (w.textPages = []),
    (w: any) => (w.textPages[0].contentStatus = 'binary'),
    (w: any) => (w.textPages[0].end = 0),
    (w: any) => (w.textPages[0].path = '../foreign.ts'),
    (w: any) => (w.textPages[0].path = 'src/absent.ts'),
    (w: any) => (w.manifest.files = []),
    (w: any) => (w.manifest.totalFiles = 3),
    (w: any) => (w.grantsAcceptance = true),
    (w: any) => (w.unknownScope = true),
  ]) {
    const witness = copy(f.witness);
    mutate(witness);
    assert.throws(() => f.service.record(f.scope, f.request('reject', { witness }), f.validate));
  }
  assert.equal(f.count(), 0);
});

test('mixed or non-source obligations permit only non-closing defer, never a source settlement shortcut', async (t) => {
  const f = await fixture(t),
    witness = { ...f.witness, settlementEligible: false };
  f.allow(witness);
  for (const decision of ['reject', 'rework', 'integrate_requested'] as const)
    assert.throws(
      () => f.service.record(f.scope, f.request(decision, { witness }), f.validate),
      /Only defer/,
    );
  const result = f.service.record(f.scope, f.request('defer', { witness }), f.validate);
  assert.equal(result.closed, false);
  assert.equal(result.cloudArtifacts, 'not-assessed');
});

test('well-shaped forged references and unknown/cancelled/live host state still need a genuine synchronous validator', async (t) => {
  const f = await fixture(t),
    witness = copy(f.witness);
  witness.evidenceRefs[0].ref = 'forged-owned-looking-ref';
  assert(subagentDispositionWitnessSchema.safeParse(witness).success);
  assert.throws(
    () => f.service.record(f.scope, f.request('reject', { witness }), f.validate),
    /did not attest/,
  );
  for (const patch of [{ pendingExternal: true }, { cancelled: true }, { workerAttached: true }]) {
    f.store.put('subagent-task', f.scope.ownerId, { ...f.task, ...patch });
    assert.throws(() => f.service.record(f.scope, f.request('reject'), f.validate));
  }
  f.store.put('subagent-task', f.scope.ownerId, f.task);
  assert.throws(() => f.service.record(f.scope, f.request(), undefined as any), /validator/);
  assert.throws(
    () => f.service.record(f.scope, f.request(), (() => false) as any),
    /synchronously/,
  );
  assert.throws(
    () => f.service.record(f.scope, f.request(), (async () => true) as any),
    /synchronously/,
  );
  assert.equal(f.count(), 0);
});

test('same Main/callId is idempotent after reopening; a changed input or witness cannot rewrite it', async (t) => {
  const f = await fixture(t),
    request = f.request(),
    first = f.service.record(f.scope, request, f.validate);
  const before = f.rows();
  const secondStore = f.open(),
    second = new SubagentDispositionService(secondStore);
  const replay = second.record(f.scope, request, f.validate);
  assert.equal(replay.replayed, true);
  assert.equal(replay.recordedReceipt.id, first.recordedReceipt.id);
  assert.deepEqual(f.rows(), before);
  for (const input of [
    { ...request.input, reason: 'A different decision reason.' },
    f.input('reject'),
  ])
    assert.throws(() => second.record(f.scope, { ...request, input }, f.validate), /cannot change/);
  const changed = { ...f.witness, currentMainSourceSha256: digest('unrelated Main update') };
  f.allow(changed);
  assert.throws(
    () => second.record(f.scope, { ...request, witness: changed }, f.validate),
    /cannot change/,
  );
  assert.deepEqual(f.rows(), before);
});

test('a closed source attempt survives unrelated Main/manifest changes and cannot be reopened', async (t) => {
  const f = await fixture(t),
    original = f.request('rework');
  const result = f.service.record(f.scope, original, f.validate);
  f.close(f.store);
  const store = f.open(),
    service = new SubagentDispositionService(store);
  assert.equal(service.read(f.scope, f.artifact).closed, true);
  const witness = {
    ...f.witness,
    currentMainRunId: 'later-main',
    currentMainSourceSha256: digest('later source'),
    manifest: {
      ...f.witness.manifest,
      ref: digest('later manifest'),
      sha256: digest('later metadata'),
    },
  };
  // This read is independent of a new Main's witness or run identity.
  assert.equal(service.read(f.scope, f.artifact).receipt!.id, result.receipt!.id);
  assert.throws(
    () =>
      service.record(f.scope, f.request('defer', { callId: 'later-call', witness }), () => true),
    /already closed/,
  );
  assert.equal(service.read(f.scope, f.artifact).head!.sequence, 1);
});

test('foreign owner/project/session/Goal/contract/task or changed full Task/private identity never reuses a closure', async (t) => {
  const f = await fixture(t);
  f.service.record(f.scope, f.request('reject'), f.validate);
  for (const key of ['ownerId', 'projectId', 'sessionId', 'goalId', 'contractHash'] as const) {
    const scope = {
      ...f.scope,
      [key]: key === 'contractHash' ? digest('foreign contract') : 'foreign',
    };
    assert.equal(f.service.read(scope, f.artifact).closed, false);
    assert.throws(() => f.service.record(scope, f.request('reject'), f.validate));
  }
  for (const patch of [
    { taskId: 'different-task' },
    { taskSha256: digest('changed full task') },
    { privateSourceSha256: digest('changed private source') },
  ])
    assert.equal(f.service.read(f.scope, { ...f.artifact, ...patch }).closed, false);
  f.store.put('subagent-task', f.scope.ownerId, {
    ...f.task,
    role: { ...f.task.role, id: 'changed-role' },
  });
  assert.throws(() => f.service.record(f.scope, f.request('reject'), f.validate));
});

test('defer/integrate chains use CAS and same callId may occur in a different Main without colliding', async (t) => {
  const f = await fixture(t),
    first = f.service.record(f.scope, f.request(), f.validate);
  const witness = { ...f.witness, currentMainRunId: 'next-main' };
  f.allow(witness);
  const second = f.service.record(
    f.scope,
    f.request('defer', { witness, expectedHeadSha256: first.head!.sha256 }),
    f.validate,
  );
  assert.equal(second.closed, false);
  assert.equal(second.head!.sequence, 2);
  assert.notEqual(second.receipt!.callKey, first.receipt!.callKey);
  assert.deepEqual(second.receipt!.previous, {
    id: first.receipt!.id,
    sha256: first.receipt!.sha256,
  });
  const third = f.service.record(
    f.scope,
    f.request('reject', { callId: 'close', expectedHeadSha256: second.head!.sha256 }),
    f.validate,
  );
  assert.equal(third.closed, true);
  const oldReplay = f.service.record(f.scope, f.request(), f.validate);
  assert.equal(oldReplay.recordedReceipt.id, first.receipt!.id);
  assert.equal(oldReplay.receipt!.id, third.receipt!.id);
  assert.equal(oldReplay.closed, true);
});

test('two Store connections with the same expected head produce one write and an explicit CAS conflict', async (t) => {
  const f = await fixture(t),
    otherStore = f.open(),
    other = new SubagentDispositionService(otherStore);
  assert.equal(f.service.read(f.scope, f.artifact).head, null);
  assert.equal(other.read(f.scope, f.artifact).head, null);
  const first = f.service.record(f.scope, f.request(), f.validate);
  assert.throws(
    () => other.record(f.scope, f.request('defer', { callId: 'racing-call' }), f.validate),
    /expected SHA/,
  );
  assert.equal(f.count(), 3);
  assert.equal(other.record(f.scope, f.request(), f.validate).replayed, true);
  assert.equal(
    other.record(
      f.scope,
      f.request('defer', { callId: 'next-call', expectedHeadSha256: first.head!.sha256 }),
      f.validate,
    ).head!.sequence,
    2,
  );
});

test('an interleaved second writer cannot enter while the first host witness transaction is held', async (t) => {
  const f = await fixture(t),
    other = new SubagentDispositionService(f.open());
  let conflicts = 0;
  const first = f.service.record(f.scope, f.request(), (...args) => {
    assert.throws(
      () => other.record(f.scope, f.request('defer', { callId: 'concurrent-call' }), f.validate),
      /Another Store/,
    );
    conflicts++;
    return f.validate(...args);
  });
  assert.equal(conflicts, 1);
  assert.equal(first.head!.sequence, 1);
  assert.equal(f.count(), 3);
});

test('failed initial or advancing head writes roll back receipt/head/call together and leave old records exact', async (t) => {
  const f = await fixture(t),
    old = f.original();
  f.store.db.exec(
    `CREATE TRIGGER synthetic_head_insert BEFORE INSERT ON records WHEN NEW.kind='${kinds.head}' BEGIN SELECT RAISE(ABORT,'synthetic head failure'); END;`,
  );
  assert.throws(() => f.service.record(f.scope, f.request(), f.validate), /synthetic head failure/);
  assert.equal(f.count(), 0);
  assert.equal(f.service.read(f.scope, f.artifact).head, null);
  f.store.db.exec('DROP TRIGGER synthetic_head_insert');
  const first = f.service.record(f.scope, f.request(), f.validate),
    saved = f.rows();
  f.store.db.exec(
    `CREATE TRIGGER synthetic_head_update BEFORE UPDATE ON records WHEN OLD.kind='${kinds.head}' BEGIN SELECT RAISE(ABORT,'synthetic CAS failure'); END;`,
  );
  assert.throws(
    () =>
      f.service.record(
        f.scope,
        f.request('defer', { callId: 'advance', expectedHeadSha256: first.head!.sha256 }),
        f.validate,
      ),
    /synthetic CAS failure/,
  );
  assert.deepEqual(f.rows(), saved);
  assert.deepEqual(f.original(), old);
});

test('append-only rows and heads cannot be deleted or upserted through Store', async (t) => {
  const f = await fixture(t),
    r = f.service.record(f.scope, f.request(), f.validate);
  for (const [kind, value] of [
    [kinds.receipt, r.receipt],
    [kinds.call, f.store.get<any>(kinds.call, r.receipt!.callKey)],
    [kinds.head, r.head],
  ] as const) {
    assert.throws(() => f.store.remove(kind, value!.id, f.scope.ownerId), /immutable/);
    if (kind !== kinds.head)
      assert.throws(() => f.store.put(kind, f.scope.ownerId, value!), /immutable/);
  }
});

test('tampered head/receipt/call or missing history is an error, never an empty or settled read', async (t) => {
  for (const defect of [
    'head-hash',
    'receipt-hash',
    'call-hash',
    'missing-head',
    'missing-receipt',
    'missing-call',
    'foreign-head-owner',
  ]) {
    const f = await fixture(t),
      r = f.service.record(f.scope, f.request(), f.validate);
    f.store.db
      .exec(`DROP TRIGGER immutable_subagent_disposition_receipt_update; DROP TRIGGER immutable_subagent_disposition_receipt_delete;
      DROP TRIGGER immutable_subagent_disposition_call_update; DROP TRIGGER immutable_subagent_disposition_call_delete; DROP TRIGGER immutable_subagent_disposition_head_delete;`);
    const kind = defect.includes('receipt')
      ? kinds.receipt
      : defect.includes('call')
        ? kinds.call
        : kinds.head;
    const key =
      kind === kinds.receipt
        ? r.receipt!.id
        : kind === kinds.call
          ? r.receipt!.callKey
          : r.head!.id;
    if (defect.startsWith('missing')) f.store.remove(kind, key, f.scope.ownerId);
    else if (defect === 'foreign-head-owner')
      f.store.db
        .prepare('UPDATE records SET owner=? WHERE kind=? AND id=?')
        .run('foreign', kind, key);
    else {
      const raw = f.store.get<any>(kind, key);
      f.store.put(kind, f.scope.ownerId, { ...raw, sha256: digest('tampered seal') });
    }
    assert.throws(() => f.service.read(f.scope, f.artifact), Error, defect);
  }
});

test('witness mutation/validation errors roll back and a failed nested transaction never rolls back its caller', async (t) => {
  const f = await fixture(t);
  assert.throws(
    () =>
      f.service.record(f.scope, f.request(), (_scope, _input, witness) => {
        (witness.manifest as any).totalFiles = 99;
        return true;
      }),
    /read only|readonly|Cannot assign/,
  );
  assert.equal(f.count(), 0);
  f.store.db.exec('BEGIN IMMEDIATE');
  try {
    f.store.put('caller-state', f.scope.ownerId, {
      id: 'pending',
      value: 'preserve until caller rollback',
    });
    assert.throws(() => f.service.record(f.scope, f.request(), f.validate), /transaction/);
    assert(f.store.get('caller-state', 'pending'));
  } finally {
    f.store.db.exec('ROLLBACK');
  }
  assert.equal(f.store.get('caller-state', 'pending'), undefined);
});
