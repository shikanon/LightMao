import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import {
  PerceptionIntentReconciler,
  perceptionRecoveryRows,
  type PerceptionReconciliationInput,
} from '../apps/agent/perception-intent-reconciliation.ts';
import { collectGoalRecoveryQuarantines, collectGoalRecoveryResolutions } from '../apps/agent/goal-recovery-host.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
test('attachment WAV completions settle Goal dependencies only for the original audio manifest', async () =>
  fixture(0, async (f) => {
    const id = sha('submitted attachment audio');
    const clip = {
      id: 'actual-attachment-' + randomUUID(),
      seconds: 0,
      durationSeconds: 20,
      bytes: 1_920_044,
      sha256: sha('original WAV'),
    };
    const requestId = 'attachment:' + id;
    const job = {
      id: randomUUID(), ownerId: f.owner, projectId: project, sessionId: session, runId: run,
      requestId, purpose: 'audio', status: 'completed', inputSha256: sha('audio request'),
      sourceVersion: clip.sha256,
      inputManifest: [{ ...clip, kind: 'audio' }],
    };
    f.store.put('attachment-perception-intent', f.owner, {
      id, projectId: project, sessionId: session, runId: run, requestId, state: 'submitted',
      ownerId: f.owner, jobId: job.id, sourceSha256: clip.sha256, sampledAudios: [clip],
    });
    const before = f.snapshot();
    const read = async (candidate: unknown) => f.reconciler.reconcile({
      ...f.input, recentJobs: [candidate], get: async () => assert.fail('no remote lookup needed'),
    });
    const prior = await read({ ...job, purpose: 'vision' });
    const quarantines = collectGoalRecoveryQuarantines({
      ownerId: f.owner, projectIds: new Set([project]), runIds: new Set([run]),
      external: perceptionRecoveryRows(prior.receipts), tools: [],
    });
    assert.deepEqual(quarantines.map(({ id }) => id), ['perception:' + requestId]);
    const completed = await read(job);
    assert.equal(completed.pending.length, 0);
    assert.equal(completed.receipts[0]?.jobId, job.id);
    assert.equal(completed.receipts[0]?.status, 'completed');
    assert.equal(completed.receipts[0]?.receiptSource, 'recent_list');
    const settled = collectGoalRecoveryResolutions(quarantines, perceptionRecoveryRows(completed.receipts), []);
    assert.deepEqual(settled.map(({ id, status }) => [id, status]), [['perception:' + requestId, 'completed']]);
    for (const mismatch of [
      { ...job, purpose: 'vision' },
      { ...job, inputManifest: [{ ...clip, kind: 'audio', sha256: sha('different bytes') }] },
      { ...job, inputManifest: [{ ...clip, kind: 'audio', durationSeconds: 19.99 }] },
      { ...job, inputManifest: [{ ...clip, kind: 'audio', seconds: 1 }] },
      { ...job, referenceVersion: sha('unexpected reference') },
    ]) {
      const unresolved = await read(mismatch);
      assert.equal(unresolved.pending[0]?.reason, 'identity_mismatch');
      assert.deepEqual(collectGoalRecoveryResolutions(quarantines, perceptionRecoveryRows(unresolved.receipts), []), []);
    }
    assert.equal(f.snapshot(), before);
    assert.equal(f.calls.length, 0);
  }));

test('short original-video observations wake the Goal only with exact timestamped frame receipts and never resubmit', async () =>
  fixture(0, async (f) => {
    const id = sha('reference-window'),
      source = sha('original-video');
    const frames = [1, 1.1, 1.2].map((seconds, i) => ({
      seconds,
      requestedSeconds: seconds,
      sha256: sha('frame-' + i),
      bytes: 123 + i,
    }));
    const job: PerceptionJob = {
      id: randomUUID(),
      requestId: 'reference-window:' + id,
      projectId: project,
      sessionId: session,
      runId: run,
      purpose: 'vision',
      model: 'uninvoked-fixture',
      status: 'completed',
      inputSha256: sha('window-input'),
      sourceVersion: source,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      inputManifest: frames.map((frame, i) => ({
        ...frame,
        id: 'reference-motion-' + i,
        kind: 'image' as const,
      })),
    };
    const intent = {
      id,
      ownerId: f.owner,
      projectId: project,
      sessionId: session,
      runId: run,
      referenceId: randomUUID(),
      requestId: job.requestId,
      purpose: 'vision',
      sourceVersion: source,
      jobId: job.id,
      sample: {
        pipelineVersion: 'attachment-video-visible-v1',
        sourceSha256: source,
        decoderSha256: sha('decoder'),
        width: 160,
        height: 96,
        durationSeconds: 3,
        samplesOnly: true,
        audioAnalyzed: false,
        window: {
          startSeconds: 1,
          durationSeconds: 0.5,
          frameCount: 3,
          focus: 'body and independent effects',
        },
        frames,
      },
    };
    f.store.put('reference-window-observation-intent', f.owner, intent);
    f.api.store.put('perception-job', f.owner, { ...job, ownerId: f.owner, key: sha(job.id) });
    const before = f.snapshot();
    const result = await f.reconciler.reconcile(f.input);
    assert.equal(result.receipts.length, 1);
    assert.equal(result.pending.length, 0);
    assert.equal(
      f.snapshot(),
      before,
      'read-only completion observation leaves original records intact',
    );
    intent.sample.frames[0].sha256 = sha('changed-frame');
    f.store.put('reference-window-observation-intent', f.owner, intent);
    const mismatch = await f.reconciler.reconcile(f.input);
    assert.equal(
      mismatch.pending.length,
      1,
      'a mismatched frame cannot satisfy external-work completion',
    );
    assert(f.calls.every((c) => c.method === 'GET'));
  }));
const project = 'project',
  session = 'session',
  run = 'owned-goal-run';
async function fixture(count: number, fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup(count);
  try {
    await fn(f);
  } finally {
    await f.close();
  }
}
async function setup(count: number) {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-reconcile-')),
    store = new Store(join(root, 'local.sqlite'));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'private-uninvoked-model-canary',
  });
  const calls: { method: string; path: string }[] = [];
  let delayMs = 0,
    active = 0,
    highWater = 0;
  api.app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/perception')) return;
    calls.push({ method: req.method, path: req.url });
    active++;
    highWater = Math.max(highWater, active);
    if (delayMs) await delay(delayMs);
    active--;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
  const auth = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json(),
    owner: string = auth.user.id;
  const workflow = new WorkflowService(store),
    goal = workflow.create(
      owner,
      session,
      project,
      'Continue the owned task and preserve real receipts.',
      'ark',
      {},
    );
  const jobs: PerceptionJob[] = [],
    intents: {
      kind: string;
      value: { id: string; sessionId: string; [field: string]: unknown };
    }[] = [];
  for (let i = 0; i < count; i++) {
    const kind = [
      'attachment-perception-intent',
      'image-observation-intent',
      'visual-assessment-intent',
    ][i % 3];
    const id = kind === 'visual-assessment-intent' ? 'visual:game-visual-v3:' + sha(i) : sha(i);
    const requestId =
      kind === 'attachment-perception-intent'
        ? 'attachment:' + id
        : kind === 'image-observation-intent'
          ? 'image-observation:' + id
          : id;
    const source = sha('source-' + i),
      reference = sha('reference-' + i);
    const job: PerceptionJob = {
      id: randomUUID(),
      requestId,
      projectId: project,
      sessionId: session,
      runId: run,
      purpose: kind === 'visual-assessment-intent' ? 'score' : 'vision',
      model: 'uninvoked-fixture',
      status: i % 5 === 0 ? 'failed' : 'completed',
      inputSha256: sha('actual-input-' + i),
      sourceVersion: source,
      referenceVersion: reference,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      inputManifest: [],
      result: {
        summary: 'PRIVATE_RAW_RESULT_CANARY',
        observations: [],
        unknowns: ['PRIVATE_UNKNOWN_CANARY'],
      },
      error: 'PRIVATE_ERROR_BODY_CANARY',
    };
    api.store.put('perception-job', owner, {
      ...job,
      ownerId: owner,
      key: sha(owner + ':' + requestId),
    });
    jobs.push(job);
    const value = {
      id,
      sessionId: session,
      ...(kind === 'visual-assessment-intent' ? {} : { projectId: project }),
      ...(kind === 'attachment-perception-intent'
        ? {
            ownerId: owner,
            runId: run,
            requestId,
            jobId: job.id,
            sourceSha256: source,
            referenceSha256: reference,
            state: 'submitted',
            question: 'PRIVATE_QUESTION_CANARY',
          }
        : kind === 'image-observation-intent'
          ? {
              sourceVersion: source,
              sha256: sha('image-' + i),
              ...(i > 1 ? { jobId: job.id } : {}),
            }
          : {}),
    };
    store.put(kind, owner, value);
    intents.push({ kind, value });
    if (kind === 'visual-assessment-intent')
      store.put('visual-assessment', owner, {
        id,
        projectId: project,
        jobId: job.id,
        sourceSha256: source,
        referenceSha256: reference,
        privateBody: 'PRIVATE_LOCAL_ASSESSMENT_CANARY',
      });
  }
  const get = async (path: string, signal: AbortSignal) => {
    const response = await fetch(base + path, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + auth.token },
      signal,
      redirect: 'error',
    });
    if (!response.ok)
      throw Object.assign(Error('Private fixture GET failed'), { statusCode: response.status });
    return response.json();
  };
  const input: PerceptionReconciliationInput = {
    goalId: goal.id,
    contractHash: goal.contractHash!,
    projectId: project,
    sessionId: session,
    sessionsInGoal: new Set([session]),
    runIds: new Set([run]),
    recentJobs: [],
    get,
  };
  const reconciler = new PerceptionIntentReconciler({
    store,
    owner,
    backend: base,
    concurrency: 2,
  });
  const snapshot = () =>
    JSON.stringify({
      local: store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      backend: api.store.db
        .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
        .all(),
    });
  return {
    root,
    store,
    api,
    owner,
    base,
    auth,
    workflow,
    goal,
    jobs,
    intents,
    input,
    reconciler,
    calls,
    get,
    snapshot,
    setDelay(ms: number) {
      delayMs = ms;
      highWater = 0;
    },
    highWater: () => highWater,
    async close() {
      await api.app.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('83 authentic terminal jobs reconcile past the UI80 boundary by exact GET, preserve all records, and cache only settled identities', async () =>
  fixture(83, async (f) => {
    const recent = (await f.get(
      '/api/perception?projectId=project',
      new AbortController().signal,
    )) as PerceptionJob[];
    assert.equal(recent.length, 80);
    const before = f.snapshot(),
      start = f.calls.length;
    const result = await f.reconciler.reconcile({ ...f.input, recentJobs: recent });
    assert.equal(result.receipts.length, 83);
    assert.equal(result.pending.length, 0);
    assert.equal(result.lookupCount, 3);
    const lookups = f.calls.slice(start);
    assert.equal(lookups.filter((c) => c.path.startsWith('/api/perception/by-request?')).length, 1);
    assert.equal(
      lookups.filter(
        (c) =>
          c.path === '/api/perception/' + f.jobs[0].id ||
          c.path === '/api/perception/' + f.jobs[2].id,
      ).length,
      2,
    );
    assert(lookups.every((c) => c.method === 'GET'));
    const requestLookup = new URL(
      lookups.find((c) => c.path.startsWith('/api/perception/by-request?'))!.path,
      f.base,
    );
    assert.equal(requestLookup.searchParams.get('requestId'), f.jobs[1].requestId);
    assert.equal(requestLookup.searchParams.get('projectId'), project);
    assert.equal(requestLookup.searchParams.get('sessionId'), session);
    assert.equal(
      requestLookup.searchParams.has('runId'),
      false,
      'An absent local runId must not be invented',
    );
    const second = await f.reconciler.reconcile({ ...f.input, recentJobs: [] });
    assert.equal(second.lookupCount, 0);
    assert.equal(second.cacheHits, 83);
    assert.equal(second.pending.length, 0);
    assert(second.receipts.every((r) => r.cachedTerminal && r.inputSha256 && r.observedAt));
    const output = JSON.stringify(result) + JSON.stringify(second);
    for (const secret of [
      'PRIVATE_RAW_RESULT_CANARY',
      'PRIVATE_UNKNOWN_CANARY',
      'PRIVATE_ERROR_BODY_CANARY',
      'PRIVATE_QUESTION_CANARY',
      'PRIVATE_LOCAL_ASSESSMENT_CANARY',
      authToken(f),
    ])
      assert(!output.includes(secret));
    assert.equal(f.snapshot(), before, 'No intent, job, usage or quality record may be rewritten');
    assert.equal(f.api.store.list('usage').length, 0);
  }));
function authToken(f: { auth: { token: string } }) {
  return f.auth.token;
}

test('a singleton in the UI80 list cannot hide an older duplicate request and settle a no-jobId intent', async () =>
  fixture(83, async (f) => {
    const original = f.api.store.get<Record<string, unknown>>(
      'perception-job',
      f.jobs[1].id,
      f.owner,
    )!;
    const duplicateId = randomUUID();
    f.api.store.put('perception-job', f.owner, {
      ...original,
      id: duplicateId,
      createdAt: new Date(Date.now() + 1000).toISOString(),
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });
    const recent = (await f.get(
      '/api/perception?projectId=project',
      new AbortController().signal,
    )) as PerceptionJob[];
    assert.equal(recent.length, 80);
    const visible = recent.filter((job) => job.requestId === f.jobs[1].requestId);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].id, duplicateId);
    const before = f.snapshot(),
      result = await f.reconciler.reconcile({ ...f.input, recentJobs: recent });
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0].requestId, f.jobs[1].requestId);
    assert.equal(result.pending[0].status, 'unknown');
    assert.equal(result.pending[0].reason, 'ambiguous');
    assert(f.calls.some((call) => call.path.startsWith('/api/perception/by-request?')));
    assert(f.calls.every((call) => call.method === 'GET'));
    assert.equal(f.snapshot(), before);
    assert.equal(f.api.store.list('usage').length, 0);
  }));

test('real nonterminal statuses remain pending and fresh contradictions invalidate terminal cache without quality inference', async () =>
  fixture(4, async (f) => {
    const statuses = ['queued', 'running', 'unknown', 'interrupted'] as const;
    const recent = f.jobs.map((job, i) => ({ ...job, status: statuses[i] }));
    for (const job of recent) {
      const stored = f.api.store.get<Record<string, unknown>>('perception-job', job.id, f.owner)!;
      f.api.store.put('perception-job', f.owner, { ...stored, id: job.id, status: job.status });
    }
    const pending = await f.reconciler.reconcile({ ...f.input, recentJobs: recent });
    assert.equal(pending.pending.length, statuses.length);
    for (const [index, job] of f.jobs.entries())
      assert.equal(
        pending.pending.find((receipt) => receipt.requestId === job.requestId)!.status,
        statuses[index],
      );
    assert.equal(pending.lookupCount, 1, 'A no-jobId receipt needs an exact uniqueness check');
    for (const job of f.jobs) {
      const stored = f.api.store.get<Record<string, unknown>>('perception-job', job.id, f.owner)!;
      f.api.store.put('perception-job', f.owner, { ...stored, id: job.id, status: job.status });
    }
    const settled = await f.reconciler.reconcile({ ...f.input, recentJobs: f.jobs });
    assert.equal(settled.pending.length, 0);
    const contradiction = await f.reconciler.reconcile({
      ...f.input,
      recentJobs: [{ ...f.jobs[0], status: 'unknown' }, ...f.jobs.slice(1)],
    });
    assert.equal(contradiction.pending.length, 1);
    assert.equal(contradiction.pending[0].status, 'unknown');
    assert(!contradiction.pending[0].cachedTerminal);
    const again = await f.reconciler.reconcile({ ...f.input, recentJobs: [] });
    assert.equal(again.lookupCount, 1, 'Only the nonterminal identity loses its cache');
  }));

test('404, conflicts, mismatched identities, foreign owners, malformed receipts and transport errors stay unknown with no fallback POST', async () =>
  fixture(1, async (f) => {
    const variants: unknown[] = [
      { ...f.jobs[0], ownerId: 'foreign-owner' },
      { ...f.jobs[0], id: randomUUID() },
      { ...f.jobs[0], projectId: 'foreign-project' },
      { ...f.jobs[0], sessionId: 'foreign-session' },
      { ...f.jobs[0], runId: 'foreign-run' },
      { ...f.jobs[0], requestId: 'foreign-request' },
      { ...f.jobs[0], purpose: 'audio' },
      { ...f.jobs[0], sourceVersion: sha('different') },
      { ...f.jobs[0], referenceVersion: sha('different') },
      { ...f.jobs[0], inputSha256: 'not-a-hash' },
      { ...f.jobs[0], status: 'success' },
      [f.jobs[0]],
    ];
    const before = f.snapshot();
    for (const value of variants) {
      let calls = 0;
      const reconciler = new PerceptionIntentReconciler({
        store: f.store,
        owner: f.owner,
        backend: f.base,
      });
      const result = await reconciler.reconcile({
        ...f.input,
        get: async () => {
          calls++;
          return value;
        },
      });
      assert.equal(calls, 1);
      assert.equal(result.pending.length, 1);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(result.pending[0].reason, 'invalid_receipt');
    }
    for (const statusCode of [404, 409, 401, 500]) {
      let calls = 0;
      const result = await f.reconciler.reconcile({
        ...f.input,
        get: async () => {
          calls++;
          throw Object.assign(Error('PRIVATE_TRANSPORT_ERROR'), { statusCode });
        },
      });
      assert.equal(calls, 1);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(
        result.pending[0].reason,
        statusCode === 404 ? 'not_found' : statusCode === 409 ? 'ambiguous' : 'transport_error',
      );
      assert(!JSON.stringify(result).includes('PRIVATE_TRANSPORT_ERROR'));
    }
    const conflict = await f.reconciler.reconcile({
      ...f.input,
      recentJobs: [f.jobs[0], { ...f.jobs[0], id: randomUUID() }],
    });
    assert.equal(conflict.lookupCount, 0);
    assert.equal(conflict.pending[0].reason, 'conflicting_receipts');
    assert.equal(f.snapshot(), before);
  }));

test('owner/current contract and existing project/session/run boundaries are checked before reading, including honest root-project limits', async () =>
  fixture(3, async (f) => {
    const before = f.snapshot();
    await assert.rejects(
      () => f.reconciler.reconcile({ ...f.input, contractHash: sha('foreign-contract') }),
      /current Goal contract/,
    );
    const foreign = new PerceptionIntentReconciler({
      store: f.store,
      owner: 'foreign',
      backend: f.base,
    });
    await assert.rejects(() => foreign.reconcile(f.input), /owned current Goal/);
    assert.equal(f.calls.length, 0);
    const otherKind = 'image-observation-intent';
    f.store.put(otherKind, f.owner, {
      id: sha('private-child'),
      projectId: 'private-child-project',
      sessionId: 'child',
      jobId: randomUUID(),
    });
    f.store.put(otherKind, f.owner, {
      id: sha('foreign-session'),
      projectId: project,
      sessionId: 'foreign-session',
      jobId: randomUUID(),
    });
    f.store.put('attachment-perception-intent', f.owner, {
      id: sha('foreign-run'),
      projectId: project,
      sessionId: session,
      runId: 'foreign-run',
      jobId: randomUUID(),
    });
    const result = await f.reconciler.reconcile({
      ...f.input,
      sessionsInGoal: new Set([session, 'child']),
      recentJobs: f.jobs,
    });
    assert.equal(result.receipts.length, 3);
    assert.equal(result.pending.length, 0);
    assert.equal(result.lookupCount, 1, 'Only the owned no-jobId intent needs exact lookup');
    assert.equal(f.api.store.list('usage').length, 0);
    assert(before.includes('perception-job'));
  }));

test('known allowed child sessions and no-jobId intents use all known exact scope; missing/foreign runs never become settled', async () =>
  fixture(2, async (f) => {
    const value = f.intents[1].value,
      child = 'eligible-child',
      childRun = 'eligible-child-run';
    f.store.put(f.intents[1].kind, f.owner, { ...value, sessionId: child, runId: childRun });
    const row = f.api.store.get<Record<string, unknown>>('perception-job', f.jobs[1].id, f.owner)!;
    f.api.store.put('perception-job', f.owner, {
      ...row,
      id: f.jobs[1].id,
      sessionId: child,
      runId: childRun,
    });
    const input = {
      ...f.input,
      sessionsInGoal: new Set([session, child]),
      runIds: new Set([run, childRun]),
    };
    const result = await f.reconciler.reconcile(input);
    assert.equal(result.pending.length, 0);
    const exact = new URL(
      f.calls.find((c) => c.path.startsWith('/api/perception/by-request?'))!.path,
      f.base,
    );
    assert.equal(exact.searchParams.get('sessionId'), child);
    assert.equal(exact.searchParams.get('runId'), childRun);
    const changed = await f.reconciler.reconcile({ ...input, runIds: new Set([run]) });
    assert.equal(
      changed.receipts.length,
      1,
      'The local intent is outside this explicitly narrowed run boundary',
    );
  }));

test('concurrency is bounded across overlapping reconciliations and cancellation stops queued reads with no poisoned retry state', async () =>
  fixture(10, async (f) => {
    f.setDelay(30);
    const [a, b] = await Promise.all([
      f.reconciler.reconcile(f.input),
      f.reconciler.reconcile(f.input),
    ]);
    assert.equal(a.pending.length + b.pending.length, 0);
    assert(f.highWater() <= 2);
    const fresh = new PerceptionIntentReconciler({
      store: f.store,
      owner: f.owner,
      backend: f.base,
      concurrency: 2,
    });
    f.calls.length = 0;
    f.setDelay(100);
    const abort = new AbortController(),
      pending = fresh.reconcile({ ...f.input, signal: abort.signal });
    for (let i = 0; i < 100 && f.calls.length < 2; i++) await delay(2);
    abort.abort(new DOMException('Fixture cancelled', 'AbortError'));
    await assert.rejects(() => pending, { name: 'AbortError' });
    assert(f.calls.length <= 2, 'No next queued intent may start after cancellation');
    f.setDelay(0);
    const resumed = await fresh.reconcile({ ...f.input, recentJobs: f.jobs });
    assert.equal(resumed.pending.length, 0);
    assert(f.calls.every((c) => c.method === 'GET'));
  }));

test('terminal cache never crosses backend/owner/contract or changed intent identity; a restart performs fresh GETs without resubmission', async () =>
  fixture(3, async (f) => {
    await f.reconciler.reconcile({ ...f.input, recentJobs: f.jobs });
    const first = f.intents[0];
    f.store.put(first.kind, f.owner, { ...first.value, jobId: randomUUID() });
    const changed = await f.reconciler.reconcile(f.input);
    assert.equal(changed.lookupCount, 1);
    assert.equal(changed.pending[0].status, 'unknown');
    f.store.put(first.kind, f.owner, { ...first.value, id: first.value.id });
    const restarted = new PerceptionIntentReconciler({
      store: f.store,
      owner: f.owner,
      backend: f.base,
    });
    const result = await restarted.reconcile(f.input);
    assert.equal(result.lookupCount, 3);
    assert.equal(result.cacheHits, 0);
    assert.equal(result.pending.length, 0);
    const otherBackend = new PerceptionIntentReconciler({
      store: f.store,
      owner: f.owner,
      backend: f.base + '/other-authenticated-endpoint',
    });
    assert.equal((await otherBackend.reconcile(f.input)).lookupCount, 3);
    assert(f.calls.every((c) => c.method === 'GET'));
  }));

test('an intent changing during GET stays unknown rather than applying a receipt to a new local input', async () =>
  fixture(1, async (f) => {
    const beforeGoal = f.store.get('agent-goal', f.goal.id, f.owner);
    const result = await f.reconciler.reconcile({
      ...f.input,
      get: async (path, signal) => {
        const value = await f.get(path, signal),
          intent = f.intents[0];
        f.store.put(intent.kind, f.owner, {
          ...intent.value,
          sourceSha256: sha('changed-source-during-read'),
        });
        return value;
      },
    });
    assert.equal(result.pending[0].status, 'unknown');
    assert.equal(result.pending[0].reason, 'intent_changed');
    assert.deepEqual(f.store.get('agent-goal', f.goal.id, f.owner), beforeGoal);
    assert.equal(f.api.store.list('usage').length, 0);
  }));

test('a lost submission with no jobId and no authenticated request receipt remains unknown; a known pre-submission failure is not silently rewritten', async () =>
  fixture(0, async (f) => {
    const failed = {
      id: sha('known-4xx'),
      projectId: project,
      sessionId: session,
      runId: run,
      requestId: 'attachment:' + sha('known-4xx'),
      state: 'failed',
    };
    const unknown = {
      id: sha('lost-submit'),
      projectId: project,
      sessionId: session,
      runId: run,
      requestId: 'attachment:' + sha('lost-submit'),
      state: 'unknown',
    };
    f.store.put('attachment-perception-intent', f.owner, failed);
    f.store.put('attachment-perception-intent', f.owner, unknown);
    const before = f.snapshot(),
      result = await f.reconciler.reconcile(f.input);
    assert.equal(result.receipts.length, 1);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0].requestId, unknown.requestId);
    assert.equal(result.pending[0].status, 'unknown');
    assert.equal(result.pending[0].reason, 'not_found');
    assert.equal(result.lookupCount, 1);
    assert.equal(f.calls.length, 1);
    assert(f.calls[0].path.startsWith('/api/perception/by-request?'));
    assert.equal(f.snapshot(), before);
    assert.equal(f.api.store.list('usage').length, 0);
  }));

test('a concurrent exact backfill of the same authenticated job is settled without replacing the original model input', async () =>
  fixture(2, async (f) => {
    const target = f.intents[1];
    const result = await f.reconciler.reconcile({
      ...f.input,
      get: async (path, signal) => {
        const job = (await f.get(path, signal)) as PerceptionJob;
        if (job.requestId === f.jobs[1].requestId)
          f.store.put(target.kind, f.owner, { ...target.value, jobId: job.id, state: 'submitted' });
        return job;
      },
    });
    assert.equal(result.pending.length, 0);
    assert.equal(
      result.receipts.find((receipt) => receipt.requestId === f.jobs[1].requestId)!.jobId,
      f.jobs[1].id,
    );
    const again = await f.reconciler.reconcile(f.input);
    assert.equal(again.lookupCount, 0);
    assert.equal(again.cacheHits, 2);
    const current = f.store.get<Record<string, unknown>>(target.kind, target.value.id, f.owner)!;
    for (const [key, value] of Object.entries(target.value)) assert.deepEqual(current[key], value);
    assert.equal(f.api.store.list('usage').length, 0);
    assert(f.calls.every((c) => c.method === 'GET'));
  }));

function seedAudio(f: Awaited<ReturnType<typeof setup>>, withJobId = true) {
  // The host sampler verifies and seals the WAV before creating the intent.
  // This reconciler consumes its metadata, not page counters or generated audio.
  const wav = Buffer.alloc(46);
  wav.write('RIFF');
  wav.writeUInt32LE(38, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(2, 40);
  const wavSha = createHash('sha256').update(wav).digest('hex');
  const id = sha(['audio', f.owner, project, session, run, wavSha]);
  const audio = {
    id: 'actual-audio',
    sha256: wavSha,
    bytes: wav.length,
    mime: 'audio/wav',
    offsetSeconds: 12.5,
    durationSeconds: 1 / 24000,
    playtestId: randomUUID(),
    clipId: 'audio-0',
    manifestSha256: sha('sealed-host-sample-manifest'),
  };
  const job: PerceptionJob = {
    id: randomUUID(),
    projectId: project,
    sessionId: session,
    runId: run,
    requestId: 'playtest-audio-observation:' + id,
    purpose: 'audio',
    model: 'uninvoked-audio-fixture',
    status: 'completed',
    sourceVersion: sha('audio-source'),
    inputSha256: sha('native-audio-input-including-question-and-scoped-metadata'),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    inputManifest: [
      {
        id: audio.id,
        kind: 'audio',
        sha256: wavSha,
        bytes: wav.length,
        seconds: audio.offsetSeconds,
        durationSeconds: audio.durationSeconds,
      },
    ],
    result: { summary: 'PRIVATE_AUDIO_TRANSCRIPT', observations: [], unknowns: [] },
  };
  const intent = {
    id,
    ownerId: f.owner,
    projectId: project,
    sessionId: session,
    runId: run,
    sourceVersion: job.sourceVersion!,
    sha256: wavSha,
    purpose: 'audio',
    requestId: job.requestId,
    state: withJobId ? 'submitted' : 'unknown',
    ...(withJobId ? { jobId: job.id } : {}),
    audio,
  };
  const kind = 'playtest-audio-observation-intent';
  f.store.put(kind, f.owner, intent);
  f.api.store.put('perception-job', f.owner, {
    ...job,
    ownerId: f.owner,
    key: sha(f.owner + ':' + job.requestId),
  });
  return { intent, job, kind };
}

test('an audio job omitted by the UI80 list uses exact GET and survives a reopened Store with the original UUID and WAV identity', async () =>
  fixture(0, async (f) => {
    const audio = seedAudio(f);
    // The UI list is ordered by insertion, so insert genuinely newer jobs
    // after this sealed audio submission rather than changing its timestamps.
    for (let i = 0; i < 81; i++)
      f.api.store.put('perception-job', f.owner, {
        ...audio.job,
        id: randomUUID(),
        ownerId: f.owner,
        requestId: 'newer-audio-fixture:' + i,
        key: sha(['newer-audio-fixture', i]),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    const recent = (await f.get(
      '/api/perception?projectId=project',
      new AbortController().signal,
    )) as PerceptionJob[];
    assert.equal(recent.length, 80);
    assert(!recent.some((job) => job.id === audio.job.id));
    const before = f.snapshot();
    const result = await f.reconciler.reconcile({ ...f.input, recentJobs: recent });
    const receipt = result.receipts.find((value) => value.source === audio.kind)!;
    assert.equal(receipt.jobId, audio.job.id);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.receiptSource, 'exact_job');
    assert.equal(receipt.inputSha256, audio.job.inputSha256);
    assert.notEqual(
      receipt.inputSha256,
      audio.intent.sha256,
      'Native input hash is not the WAV hash',
    );
    assert(f.calls.some((call) => call.path === '/api/perception/' + audio.job.id));
    const reopened = new Store(join(f.root, 'local.sqlite'));
    try {
      const restarted = new PerceptionIntentReconciler({
        store: reopened,
        owner: f.owner,
        backend: f.base,
      });
      const restored = await restarted.reconcile(f.input);
      const original = restored.receipts.find((value) => value.source === audio.kind)!;
      assert.equal(original.jobId, audio.job.id);
      assert.equal(original.receiptSource, 'exact_job');
      assert.equal(original.cachedTerminal, false);
      assert.equal(restored.cacheHits, 0);
    } finally {
      reopened.close();
    }
    assert.equal(f.snapshot(), before, 'Original queued/unknown records and usage stay untouched');
    assert(f.calls.every((call) => call.method === 'GET'));
    assert.equal(f.api.store.list('usage').length, 0);
    assert(!JSON.stringify(result).includes('PRIVATE_AUDIO_TRANSCRIPT'));
    assert(
      !('visualScore' in receipt),
      'An audio receipt cannot become current-source visual quality',
    );
  }));

test('a lost audio submission uses its explicit scoped request ID; 404 and transport uncertainty never authorize POST or zero-fee claims', async () =>
  fixture(0, async (f) => {
    const audio = seedAudio(f, false),
      before = f.snapshot();
    for (const statusCode of [404, 409, 503]) {
      let reads = 0;
      const result = await f.reconciler.reconcile({
        ...f.input,
        get: async (path) => {
          reads++;
          const query = new URL(path, f.base);
          assert.equal(query.pathname, '/api/perception/by-request');
          for (const [key, expected] of Object.entries({
            requestId: audio.intent.requestId,
            projectId: project,
            sessionId: session,
            runId: run,
          }))
            assert.equal(query.searchParams.get(key), expected);
          throw Object.assign(Error('PRIVATE_UNKNOWN_SUBMISSION'), { statusCode });
        },
      });
      assert.equal(reads, 1);
      assert.equal(result.pending[0].status, 'unknown');
      assert.equal(result.pending[0].jobId, undefined);
      assert.equal(result.pending[0].cachedTerminal, false);
      assert(!JSON.stringify(result).includes('PRIVATE_UNKNOWN_SUBMISSION'));
      assert(!/"(?:fee|cost|acceptance|zeroFee)":/.test(JSON.stringify(result)));
    }
    const restarted = new PerceptionIntentReconciler({
      store: f.store,
      owner: f.owner,
      backend: f.base,
    });
    const restored = await restarted.reconcile(f.input);
    assert.equal(restored.receipts[0].jobId, audio.job.id);
    assert.equal(restored.receipts[0].receiptSource, 'exact_request');
    assert.equal(restored.pending.length, 0);
    assert.equal(
      f.snapshot(),
      before,
      'A GET must not backfill or rewrite the original submission intent',
    );
    assert(f.calls.every((call) => call.method === 'GET'));
  }));

test('audio receipt purpose, owner, source, session, run, request, native input hash and exact WAV manifest must all agree', async () =>
  fixture(0, async (f) => {
    const audio = seedAudio(f);
    const frame = audio.job.inputManifest[0];
    const variants: unknown[] = [
      { ...audio.job, purpose: 'vision' },
      { ...audio.job, purpose: 'score' },
      { ...audio.job, ownerId: 'foreign-owner' },
      { ...audio.job, projectId: 'foreign-project' },
      { ...audio.job, sessionId: 'foreign-session' },
      { ...audio.job, runId: 'foreign-run' },
      { ...audio.job, requestId: 'image-observation:' + audio.intent.id },
      { ...audio.job, id: randomUUID() },
      { ...audio.job, sourceVersion: sha('other-source') },
      { ...audio.job, referenceVersion: sha('unrequested-reference') },
      { ...audio.job, inputSha256: audio.intent.id.slice(1) },
      { ...audio.job, inputManifest: undefined },
      { ...audio.job, inputManifest: [] },
      { ...audio.job, inputManifest: [frame, frame] },
      ...Object.entries({
        id: 'other-audio',
        kind: 'image',
        sha256: sha('other-bytes'),
        bytes: frame.bytes + 2,
        seconds: frame.seconds + 1,
        durationSeconds: frame.durationSeconds! + 1,
      }).map(([field, value]) => ({ ...audio.job, inputManifest: [{ ...frame, [field]: value }] })),
    ];
    const before = f.snapshot();
    for (const job of variants) {
      const reconciler = new PerceptionIntentReconciler({
        store: f.store,
        owner: f.owner,
        backend: f.base,
      });
      const result = await reconciler.reconcile({ ...f.input, get: async () => job });
      assert.equal(result.pending.length, 1, JSON.stringify(job));
      assert.equal(result.pending[0].reason, 'invalid_receipt');
      assert.equal(result.pending[0].status, 'unknown');
    }
    assert.equal(f.snapshot(), before);
  }));

test('audio intent requires explicit immutable host identity and the fixed audio request namespace before any GET', async () =>
  fixture(0, async (f) => {
    const audio = seedAudio(f);
    const invalid = [
      { ...audio.intent, ownerId: 'foreign-owner' },
      { ...audio.intent, ownerId: undefined },
      { ...audio.intent, projectId: undefined },
      { ...audio.intent, runId: undefined },
      { ...audio.intent, purpose: 'vision' },
      { ...audio.intent, requestId: undefined },
      { ...audio.intent, requestId: 'image-observation:' + audio.intent.id },
      { ...audio.intent, sourceVersion: undefined },
      { ...audio.intent, sha256: sha('changed-file') },
      { ...audio.intent, audio: { ...audio.intent.audio, mime: 'audio/mp3' } },
    ];
    for (const intent of invalid) {
      f.store.put(audio.kind, f.owner, intent);
      let reads = 0;
      const result = await f.reconciler.reconcile({
        ...f.input,
        get: async () => {
          reads++;
          return audio.job;
        },
      });
      assert.equal(reads, 0);
      assert.equal(result.pending[0].reason, 'invalid_intent');
    }
    f.store.put(audio.kind, f.owner, audio.intent);
    for (const patch of [
      { projectId: 'foreign-project' },
      { sessionId: 'foreign-session' },
      { runId: 'foreign-run' },
    ]) {
      f.store.put(audio.kind, f.owner, { ...audio.intent, ...patch });
      assert.equal((await f.reconciler.reconcile(f.input)).receipts.length, 0);
    }
    f.store.put(audio.kind, f.owner, audio.intent);
    await assert.rejects(
      () => f.reconciler.reconcile({ ...f.input, goalId: randomUUID() }),
      /current Goal contract/,
    );
    await assert.rejects(
      () => f.reconciler.reconcile({ ...f.input, contractHash: sha('foreign-contract') }),
      /current Goal contract/,
    );
    assert.equal(f.calls.length, 0);
  }));

test('a cached audio job cannot accept the same UUID/input hash as vision, nor a changed WAV intent during GET', async () =>
  fixture(0, async (f) => {
    const audio = seedAudio(f);
    const first = await f.reconciler.reconcile(f.input);
    assert.equal(first.pending.length, 0);
    assert.equal((await f.reconciler.reconcile(f.input)).cacheHits, 1);
    const wrongPurpose = await f.reconciler.reconcile({
      ...f.input,
      recentJobs: [{ ...audio.job, purpose: 'vision' }],
    });
    assert.equal(wrongPurpose.pending[0].reason, 'identity_mismatch');
    assert.equal(wrongPurpose.cacheHits, 0);
    const changed = await f.reconciler.reconcile({
      ...f.input,
      get: async () => {
        f.store.put(audio.kind, f.owner, {
          ...audio.intent,
          audio: { ...audio.intent.audio, bytes: audio.intent.audio.bytes + 2 },
        });
        return audio.job;
      },
    });
    assert.equal(changed.pending[0].reason, 'intent_changed');
    assert.equal(changed.pending[0].status, 'unknown');
    assert.equal(f.api.store.list('usage').length, 0);
  }));
