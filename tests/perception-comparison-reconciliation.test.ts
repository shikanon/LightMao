import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import {
  PerceptionIntentReconciler,
  type PerceptionReconciliationInput,
} from '../apps/agent/perception-intent-reconciliation.ts';

const owner = 'comparison-owner';
const project = 'comparison-project';
const session = 'comparison-session';
const run = 'comparison-main-run';
const goalId = 'comparison-goal';
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestId = 'comparison:game-comparison-v1:' + sha('actual-selection');
const jobId = '00000000-0000-4000-8000-000000000044';
const contractHash = sha('canonical-user-contract');
const inputSha = sha('full-original-backend-input');
const sourceSha = sha('actual-game-source');
const referenceSha = sha('selected-reference');

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-comparison-reconciliation-'));
  const dbPath = join(root, 'local.sqlite');
  let store = new Store(dbPath);
  const frames = [
    { id: 'reference-frame-4', seconds: 4, sha256: sha('encoded-reference'), bytes: 120 },
    { id: 'actual-capture-23', seconds: 23, sha256: sha('encoded-actual'), bytes: 140 },
  ];
  // Same shape as ReferenceMediaService.evaluate: the intent precedes POST;
  // lost acknowledgement leaves neither a jobId nor a visual-comparison marker.
  const intent = {
    id: requestId,
    projectId: project,
    sessionId: session,
    runId: run,
    sourceVersion: sourceSha,
    referenceVersion: referenceSha,
    coverage: frames.map(({ id, seconds }) => ({ id, seconds })),
    imageProvenance: frames.map(({ id, seconds, sha256, bytes }) => ({
      id,
      seconds,
      encoded: { sha256, bytes, mime: 'image/jpeg' },
    })),
    inputSha256: inputSha,
    samplingVersion: 'game-comparison-v1',
    analysisFamilyKey: sha('original-playtest-family'),
    diagnosticOnly: true,
    selection: { pairs: [{ referenceFrameId: 'frame-4', actualCaptureId: 'capture-23' }] },
  };
  let job: Record<string, any> = {
    id: jobId,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    runId: run,
    requestId,
    purpose: 'vision',
    status: 'completed',
    inputSha256: inputSha,
    sourceVersion: sourceSha,
    referenceVersion: referenceSha,
    inputManifest: frames.map((frame) => ({ ...frame, kind: 'image' })),
    result: { summary: 'PRIVATE_RESULT_NOT_FOR_STATUS_DTO' },
    model: 'synthetic-uninvoked',
    usageId: 'original-usage-unknown-fee',
  };
  store.put('agent-goal', owner, {
    id: goalId,
    projectId: project,
    sessionId: session,
    contractHash,
  });
  store.put('visual-comparison-intent', owner, intent);
  store.put('usage-fixture', owner, { id: 'original-usage', status: 'unknown', fee: null });
  const calls: string[] = [];
  let failureStatus: number | undefined;
  const input: PerceptionReconciliationInput = {
    goalId,
    contractHash,
    projectId: project,
    sessionId: session,
    sessionsInGoal: new Set([session, 'eligible-child-task']),
    runIds: new Set([run]),
    recentJobs: [],
    get: async (path, signal) => {
      signal.throwIfAborted();
      calls.push(path);
      assert(path.startsWith('/api/perception/'));
      const url = new URL(path, 'http://authenticated-fixture.invalid');
      if (url.pathname === '/api/perception/by-request') {
        for (const [key, value] of Object.entries({
          requestId,
          projectId: project,
          sessionId: session,
          runId: run,
        }))
          assert.equal(url.searchParams.get(key), value);
      } else assert.equal(url.pathname, '/api/perception/' + jobId);
      if (failureStatus)
        throw Object.assign(Error('Synthetic exact GET failed'), { statusCode: failureStatus });
      return structuredClone(job);
    },
  };
  const reconciler = () =>
    new PerceptionIntentReconciler({
      store,
      owner,
      backend: 'http://authenticated-fixture.invalid',
    });
  const snapshot = () =>
    JSON.stringify(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    );
  return {
    get store() {
      return store;
    },
    intent,
    input,
    calls,
    reconciler,
    snapshot,
    get job() {
      return job;
    },
    set job(value: Record<string, any>) {
      job = value;
    },
    set failureStatus(value: number | undefined) {
      failureStatus = value;
    },
    reopen() {
      store.close();
      store = new Store(dbPath);
    },
    async close() {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('lost comparison acknowledgement resolves only the exact original vision request after restart', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot();
    f.reopen();
    const result = await f.reconciler().reconcile(f.input);
    assert.equal(result.pending.length, 0);
    assert.equal(result.receipts.length, 1);
    assert.equal(result.receipts[0].jobId, jobId);
    assert.equal(result.receipts[0].requestId, requestId);
    assert.equal(result.receipts[0].source, 'visual-comparison-intent');
    assert.equal(result.receipts[0].receiptSource, 'exact_request');
    assert.equal(result.receipts[0].inputSha256, inputSha);
    assert.equal(result.lookupCount, 1);
    assert.equal(f.calls.length, 1);
    assert(!JSON.stringify(result).includes('PRIVATE_RESULT_NOT_FOR_STATUS_DTO'));
    assert.equal(
      f.snapshot(),
      before,
      'No original intent, marker, Goal or unknown fee was rewritten',
    );
    assert.equal(f.store.list('visual-comparison', owner).length, 0);
    f.reopen();
    assert.equal((await f.reconciler().reconcile(f.input)).receipts[0].jobId, jobId);
    assert.equal(
      f.calls.length,
      2,
      'A restarted process can GET, never POST, the original request',
    );
    assert.equal(f.snapshot(), before);
  } finally {
    await f.close();
  }
});

for (const [name, patch] of [
  ['foreign-owner', { ownerId: 'foreign-owner' }],
  ['foreign-project', { projectId: 'foreign-project' }],
  ['foreign-session', { sessionId: 'foreign-session' }],
  ['foreign-run', { runId: 'foreign-run' }],
  ['wrong-request', { requestId: 'comparison:game-comparison-v1:' + sha('different-selection') }],
  ['score-instead-of-vision', { purpose: 'score' }],
  ['wrong-reference', { referenceVersion: sha('other-reference') }],
  ['wrong-source', { sourceVersion: sha('other-source') }],
  ['wrong-native-input', { inputSha256: sha('other-native-input') }],
  ['missing-native-input', { inputSha256: undefined }],
] as const)
  test(`comparison ${name} stays unknown and retains every original row`, async () => {
    const f = await fixture();
    try {
      f.job = { ...f.job, ...patch };
      const before = f.snapshot();
      const result = await f.reconciler().reconcile(f.input);
      assert.equal(result.pending.length, 1);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(result.pending[0].reason, 'invalid_receipt');
      assert.equal(f.calls.length, 1);
      assert.equal(f.snapshot(), before);
    } finally {
      await f.close();
    }
  });

for (const field of ['sha256', 'bytes', 'seconds', 'id', 'kind'] as const)
  test(`comparison native manifest ${field} must match encoded original evidence`, async () => {
    const f = await fixture();
    try {
      const manifest = structuredClone(f.job.inputManifest);
      manifest[0][field] =
        field === 'sha256'
          ? sha('other-image')
          : field === 'bytes'
            ? 121
            : field === 'seconds'
              ? 5
              : field === 'id'
                ? 'wrong-frame'
                : 'audio';
      f.job = { ...f.job, inputManifest: manifest };
      const before = f.snapshot(),
        result = await f.reconciler().reconcile(f.input);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(result.pending[0].reason, 'invalid_receipt');
      assert.equal(f.snapshot(), before);
    } finally {
      await f.close();
    }
  });

test('visual-comparison marker binds the original UUID and can supply legacy source/reference identity', async () => {
  const f = await fixture();
  try {
    const { sourceVersion: _source, referenceVersion: _reference, ...legacy } = f.intent;
    f.store.put('visual-comparison-intent', owner, legacy);
    f.store.put('visual-comparison', owner, {
      id: requestId,
      jobId,
      projectId: project,
      sourceSha256: sourceSha,
      referenceSha256: referenceSha,
    });
    let before = f.snapshot();
    assert.equal((await f.reconciler().reconcile(f.input)).pending.length, 0);
    assert.equal(f.calls[0], '/api/perception/' + jobId);
    assert.equal(f.snapshot(), before);
    f.job = { ...f.job, id: '00000000-0000-4000-8000-000000000045' };
    const result = await f.reconciler().reconcile(f.input);
    assert.equal(result.pending[0].reason, 'invalid_receipt');
    assert.equal(result.pending[0].jobId, jobId, 'Late receipt cannot replace the original UUID');
    assert.equal(f.snapshot(), before);
  } finally {
    await f.close();
  }
});

test('conflicting local comparison marker is unknown without selecting or changing it', async () => {
  const f = await fixture();
  try {
    f.store.put('visual-comparison', owner, {
      id: requestId,
      jobId,
      projectId: project,
      sourceSha256: sha('contradicts-original'),
      referenceSha256: referenceSha,
    });
    const before = f.snapshot(),
      result = await f.reconciler().reconcile(f.input);
    assert.equal(result.pending[0].reason, 'invalid_intent');
    assert.equal(f.calls.length, 0);
    assert.equal(f.snapshot(), before);
  } finally {
    await f.close();
  }
});

for (const status of [404, 409, 503])
  test(`comparison exact GET ${status} remains unknown across restart, never not_started`, async () => {
    const f = await fixture();
    try {
      f.failureStatus = status;
      const before = f.snapshot();
      for (let i = 0; i < 2; i++) {
        f.reopen();
        const result = await f.reconciler().reconcile(f.input);
        assert.equal(result.pending[0].status, 'unknown');
        assert.equal(
          result.pending[0].reason,
          status === 404 ? 'not_found' : status === 409 ? 'ambiguous' : 'transport_error',
        );
        assert.equal(result.pending[0].requestId, requestId);
      }
      assert.equal(f.calls.length, 2);
      assert.equal(f.snapshot(), before);
    } finally {
      await f.close();
    }
  });

test('UI omission is not none, and conflicting recent receipts cannot reuse a prior terminal cache', async () => {
  const f = await fixture();
  try {
    const service = f.reconciler(),
      before = f.snapshot();
    assert.equal((await service.reconcile(f.input)).pending.length, 0);
    const result = await service.reconcile({ ...f.input, recentJobs: [f.job, { ...f.job }] });
    assert.equal(result.pending[0].reason, 'conflicting_receipts');
    assert.equal(result.pending[0].status, 'unknown');
    assert.equal((await service.reconcile(f.input)).pending.length, 0);
    assert.equal(
      f.calls.length,
      2,
      'Conflicting list invalidates cache; original request is exact-GET again',
    );
    assert.equal(f.snapshot(), before);
  } finally {
    await f.close();
  }
});

test('comparison with only a session and no original run remains ambiguous, never inferred as a Task', async () => {
  const f = await fixture();
  try {
    const { runId: _run, ...missingRun } = f.intent;
    for (const scopeSession of [session, 'eligible-child-task']) {
      f.store.put('visual-comparison-intent', owner, { ...missingRun, sessionId: scopeSession });
      const before = f.snapshot(),
        result = await f.reconciler().reconcile(f.input);
      assert.equal(result.pending.length, 1);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(result.pending[0].reason, 'ambiguous');
      assert.equal(f.snapshot(), before);
    }
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('a comparison failed label without a native receipt is not proof of non-submission', async () => {
  const f = await fixture();
  try {
    f.store.put('visual-comparison-intent', owner, { ...f.intent, state: 'failed' });
    f.failureStatus = 404;
    const before = f.snapshot();
    const result = await f.reconciler().reconcile(f.input);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0].status, 'unknown');
    assert.equal(result.pending[0].reason, 'not_found');
    assert.equal(f.calls.length, 1);
    assert.equal(f.snapshot(), before);
  } finally {
    await f.close();
  }
});

test('comparison optional native input digest is not fabricated, while present byte evidence remains required', async () => {
  const f = await fixture();
  try {
    const { inputSha256: _input, ...legacy } = f.intent;
    f.store.put('visual-comparison-intent', owner, legacy);
    const before = f.snapshot();
    assert.equal((await f.reconciler().reconcile(f.input)).pending.length, 0);
    assert.equal(f.snapshot(), before);
    f.job = {
      ...f.job,
      inputManifest: [{ ...f.job.inputManifest[0], bytes: 999 }, f.job.inputManifest[1]],
    };
    assert.equal((await f.reconciler().reconcile(f.input)).pending[0].reason, 'invalid_receipt');
  } finally {
    await f.close();
  }
});

test('foreign Goal/contract and malformed comparison identity never become terminal evidence', async () => {
  const f = await fixture();
  try {
    const before = f.snapshot();
    await assert.rejects(
      f.reconciler().reconcile({ ...f.input, contractHash: sha('foreign-contract') }),
      /current Goal contract/,
    );
    await assert.rejects(
      f.reconciler().reconcile({ ...f.input, goalId: 'foreign-goal' }),
      /current Goal contract/,
    );
    assert.equal(f.calls.length, 0);
    assert.equal(f.snapshot(), before);
    f.store.put('visual-comparison-intent', owner, {
      ...f.intent,
      requestId: 'visual:game-visual-v4:' + sha('wrong-family'),
    });
    const result = await f.reconciler().reconcile(f.input);
    assert.equal(result.pending[0].reason, 'invalid_intent');
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});
