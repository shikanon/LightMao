import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { ConversationAttachmentService } from '../apps/agent/conversation-attachments.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import type { TraceService } from '../apps/agent/trace.ts';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { visualCriteria, type PerceptionJob } from '../packages/shared/perception.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type Interception = { status: number; body: unknown } | undefined;
type Adapter = {
  name: string;
  kind: string;
  id: string;
  intent: any;
  job: PerceptionJob;
  invoke: (signal?: AbortSignal) => Promise<any>;
  recovered: () => string | undefined;
};

async function fixture(
  run: (f: {
    api: Awaited<ReturnType<typeof createApi>>;
    store: Store;
    owner: string;
    adapters: Adapter[];
    calls: { method: string; path: string }[];
    intercept: (fn?: (path: string) => Promise<Interception> | Interception) => void;
    reset: (adapter: Adapter) => void;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-perception-recovery-'));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true });
  const store = new Store(join(root, 'local.sqlite'));
  const calls: { method: string; path: string }[] = [];
  let interception: ((path: string) => Promise<Interception> | Interception) | undefined;
  api.app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/perception')) return;
    calls.push({ method: req.method, path: req.url });
    if (req.method !== 'GET') return reply.code(503).send({ error: 'NO_NEW_PAID_REQUESTS' });
    if (req.url.startsWith('/api/perception/by-request?') && interception) {
      const result = await interception(req.url);
      if (result) return reply.code(result.status).send(result.body);
    }
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = login.user.id as string,
    project = 'project-recovery',
    session = 'original-session',
    originalRun = 'original-run',
    sourceVersion = sha('original game source'),
    bytes = encodePng({ width: 1, height: 1, data: new Uint8Array([70, 80, 90, 255]) }),
    referenceBytes = encodePng({ width: 1, height: 1, data: new Uint8Array([20, 30, 40, 255]) });
  const asset = await api.assets.upload(owner, 'actual.png', 'image/png', bytes);
  const referenceAsset = await api.assets.upload(
    owner,
    'reference.png',
    'image/png',
    referenceBytes,
  );
  const executor = {} as IsolatedExecutor;
  const attachment = new ConversationAttachmentService({
    store,
    dataDir: root,
    apiUrl: api.app.listeningOrigin,
    executor,
  });
  const refs = new ReferenceMediaService(
    store,
    root,
    { requireAccess: async () => ({ root }) } as unknown as ProjectService,
    executor,
    api.app.listeningOrigin,
    {} as TraceService,
  );
  const original = (mime: 'image/png', data: Buffer) => ({
    sha256: sha(data),
    bytes: data.length,
    mime,
  });
  const imageProof = {
    version: 'perception-image-transport-v1',
    original: original('image/png', bytes),
    encoded: original('image/png', bytes),
    method: 'original',
    alpha: 'unchanged',
  };
  const manifest = (id: string, data: Buffer, seconds = 0) => ({
    id,
    kind: 'image' as const,
    sha256: sha(data),
    bytes: data.length,
    seconds,
  });
  const base = {
    projectId: project,
    sessionId: session,
    runId: originalRun,
    model: 'offline-fixture',
    purpose: 'vision' as const,
    status: 'completed' as const,
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
    inputSha256: sha('original provider input'),
    sourceVersion,
    inputManifest: [manifest('actual-frame', bytes)],
  };
  const question = 'Compare only the original pair';
  const attachmentId = sha(
    JSON.stringify([
      owner,
      project,
      asset.id,
      asset.sha256,
      question,
      referenceAsset.id,
      referenceAsset.sha256,
      'visible-comparison-v1',
    ]),
  );
  const attachmentIntent = {
    id: attachmentId,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    runId: originalRun,
    assetId: asset.id,
    sourceSha256: asset.sha256,
    referenceAssetId: referenceAsset.id,
    referenceSha256: referenceAsset.sha256,
    requestId: 'attachment:' + attachmentId,
    question,
    state: 'unknown',
    createdAt: base.createdAt,
  };
  const imageId = sha(
    [owner, api.app.listeningOrigin, project, 'capture', sourceVersion].join('\0'),
  );
  const imageIntent = {
    id: imageId,
    projectId: project,
    sessionId: session,
    runId: originalRun,
    sha256: sha(bytes),
    sourceVersion,
    transport: imageProof,
  };
  const reference = {
    id: randomUUID(),
    projectId: project,
    name: 'Reference video',
    mime: 'video/mp4',
    bytes: 10,
    sha256: sha('original reference video'),
    status: 'ready',
    createdAt: base.createdAt,
    frames: [
      { id: 'frame-0', seconds: 0, sha256: sha(referenceBytes), bytes: referenceBytes.length },
    ],
    audios: [],
  };
  store.put('reference-media', owner, reference);
  const playtest = {
    id: randomUUID(),
    projectId: project,
    sourceSha256: sourceVersion,
    status: 'passed',
  };
  const playtests = {
    get: () => playtest,
    verifyVersion: async () => {},
  } as unknown as PlaytestService;
  const scoreId =
    'visual:game-visual-v3:' + sha(reference.sha256 + ':' + sourceVersion + ':' + playtest.id);
  const scoreManifest = [
    manifest('reference-frame-0', referenceBytes),
    manifest('actual-final', bytes, 2),
  ];
  const scoreIntent = {
    id: scoreId,
    projectId: project,
    sessionId: session,
    runId: originalRun,
    sourceVersion,
    referenceVersion: reference.sha256,
    coverage: scoreManifest.map(({ id, seconds }) => ({ id, seconds })),
    imageProvenance: [
      {
        id: 'reference-frame-0',
        seconds: 0,
        ...imageProof,
        original: original('image/png', referenceBytes),
        encoded: original('image/png', referenceBytes),
      },
      { id: 'actual-final', seconds: 2, ...imageProof },
    ],
  };
  const jobs: PerceptionJob[] = [
    {
      ...base,
      id: randomUUID(),
      requestId: attachmentIntent.requestId,
      sourceVersion: asset.sha256,
      referenceVersion: referenceAsset.sha256,
      inputManifest: [
        manifest('reference-attachment-' + referenceAsset.id, referenceBytes),
        manifest('actual-attachment-' + asset.id, bytes),
      ],
    },
    { ...base, id: randomUUID(), requestId: 'image-observation:' + imageId },
    {
      ...base,
      id: randomUUID(),
      requestId: scoreId,
      purpose: 'score',
      referenceVersion: reference.sha256,
      inputManifest: scoreManifest,
      visualScore: 40,
      result: {
        summary: 'Original score on the original source only',
        observations: [],
        unknowns: ['Not current game acceptance'],
        scores: visualCriteria.map(({ id }) => ({
          criterion: id,
          score: 40,
          reason: 'Original pixels',
          evidenceIds: ['actual-final'],
        })),
      },
    },
  ];
  const currentScope = {
    ownerId: owner,
    projectId: project,
    sessionId: 'later-session',
    runId: 'later-run',
    token: login.token,
  };
  const adapters: Adapter[] = [
    {
      name: 'attachment',
      kind: 'attachment-perception-intent',
      id: attachmentId,
      intent: attachmentIntent,
      job: jobs[0],
      invoke: (signal) =>
        attachment.inspect(
          currentScope,
          { assetId: asset.id, referenceAssetId: referenceAsset.id, question },
          signal,
        ),
      recovered: () => store.get<any>('attachment-perception-intent', attachmentId, owner)?.jobId,
    },
    {
      name: 'image',
      kind: 'image-observation-intent',
      id: imageId,
      intent: imageIntent,
      job: jobs[1],
      invoke: (signal) =>
        refs.understandImage(
          owner,
          project,
          'capture',
          sourceVersion,
          bytes,
          'image/png',
          login.token,
          currentScope.sessionId,
          currentScope.runId,
          signal,
        ),
      recovered: () => store.get<any>('image-observation-intent', imageId, owner)?.jobId,
    },
    {
      name: 'score',
      kind: 'visual-assessment-intent',
      id: scoreId,
      intent: scoreIntent,
      job: jobs[2],
      invoke: (signal) =>
        refs.evaluate(
          owner,
          project,
          reference.id,
          playtest.id,
          login.token,
          currentScope.sessionId,
          currentScope.runId,
          playtests,
          signal,
        ),
      recovered: () => store.get<any>('visual-assessment', scoreId, owner)?.jobId,
    },
  ];
  const putJob = (value: PerceptionJob, jobOwner = owner) =>
    api.store.put('perception-job', jobOwner, {
      ...value,
      ownerId: jobOwner,
      key: 'private-existing-intent',
    });
  const reset = (adapter: Adapter) => {
    store.put(adapter.kind, owner, structuredClone(adapter.intent));
    if (adapter.name === 'score') store.remove('visual-assessment', adapter.id, owner);
    putJob(structuredClone(adapter.job));
    calls.length = 0;
    interception = undefined;
  };
  for (const adapter of adapters) reset(adapter);
  for (let i = 0; i < 82; i++)
    putJob({ ...base, id: randomUUID(), requestId: 'newer-terminal-' + i });
  try {
    await run({
      api,
      store,
      owner,
      adapters,
      calls,
      intercept: (fn) => {
        interception = fn;
      },
      reset,
    });
    assert(
      calls.every((call) => call.method === 'GET'),
      'recovery must not submit or revalidate',
    );
    assert.equal(api.store.list('usage', 'system').length, 0, 'no model request or new fee');
  } finally {
    await attachment.close();
    await refs.close();
    await api.app.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('all three recovery adapters query original scope beyond last80 and restore only the original job ID without another POST', async () => {
  await fixture(async (f) => {
    for (const adapter of f.adapters) {
      f.reset(adapter);
      assert(
        !f.api.perception
          .list(f.owner, adapter.job.projectId)
          .some((job) => job.id === adapter.job.id),
      );
      const result = await adapter.invoke();
      assert.equal(result.id, adapter.job.id, adapter.name);
      assert.equal(adapter.recovered(), adapter.job.id);
      const lookup = f.calls.find((call) => call.path.startsWith('/api/perception/by-request?'));
      assert(lookup);
      const params = new URL('http://fixture' + lookup.path).searchParams;
      for (const key of ['projectId', 'sessionId', 'runId', 'requestId'] as const)
        assert.equal(params.get(key), adapter.job[key], key);
      assert(
        !f.calls.some((call) => call.path.startsWith('/api/perception?')),
        'the bounded list is not a receipt source',
      );
      assert.equal(result.sourceVersion, adapter.job.sourceVersion);
    }
  });
});

test('missing, foreign, duplicate, wrong scope/source/reference/pixel hash and unsupported exact receipts never backfill or resubmit', async () => {
  await fixture(async (f) => {
    for (const adapter of f.adapters) {
      const variants: {
        name: string;
        alter?: (job: PerceptionJob) => PerceptionJob;
        missing?: boolean;
        foreign?: boolean;
        duplicate?: boolean;
        intercept?: Interception;
      }[] = [
        { name: 'missing', missing: true },
        { name: 'wrong project', alter: (job) => ({ ...job, projectId: 'other-project' }) },
        { name: 'wrong session', alter: (job) => ({ ...job, sessionId: 'other-session' }) },
        { name: 'wrong run', alter: (job) => ({ ...job, runId: 'other-run' }) },
        { name: 'wrong source', alter: (job) => ({ ...job, sourceVersion: sha('wrong source') }) },
        {
          name: 'wrong reference',
          alter: (job) => ({ ...job, referenceVersion: sha('wrong reference') }),
        },
        { name: 'duplicate', duplicate: true },
        {
          name: 'unsupported',
          intercept: { status: 404, body: { error: 'Older backend has no exact route' } },
        },
        {
          name: 'foreign',
          missing: true,
          foreign: true,
        },
        {
          name: 'untrusted wrong scope',
          intercept: { status: 200, body: { ...adapter.job, projectId: 'unrelated-project' } },
        },
        {
          name: 'untrusted wrong request',
          intercept: { status: 200, body: { ...adapter.job, requestId: 'another-request' } },
        },
        { name: 'malformed receipt', intercept: { status: 200, body: { status: 'completed' } } },
        {
          name: 'query transport failure',
          intercept: { status: 503, body: { error: 'temporary query failure' } },
        },
      ];
      if (adapter.name !== 'attachment')
        variants.push({
          name: 'wrong encoded pixels',
          alter: (job) => ({
            ...job,
            inputManifest: job.inputManifest.map((frame) => ({
              ...frame,
              sha256: sha('wrong pixels'),
            })),
          }),
        });
      for (const variant of variants) {
        f.reset(adapter);
        const before = JSON.stringify(f.store.get(adapter.kind, adapter.id, f.owner));
        if (variant.alter)
          f.api.store.put('perception-job', f.owner, {
            ...variant.alter(adapter.job),
            ownerId: f.owner,
            key: 'original',
          });
        if (variant.missing) f.api.store.remove('perception-job', adapter.job.id, f.owner);
        const duplicateId = randomUUID(),
          foreignOwner = randomUUID();
        if (variant.foreign)
          f.api.store.put('perception-job', foreignOwner, {
            ...adapter.job,
            id: duplicateId,
            ownerId: foreignOwner,
            key: 'foreign-private-key',
          });
        if (variant.duplicate)
          f.api.store.put('perception-job', f.owner, {
            ...adapter.job,
            id: duplicateId,
            ownerId: f.owner,
            key: 'duplicate',
          });
        if (variant.intercept) f.intercept(() => variant.intercept);
        if (adapter.name === 'attachment')
          assert.equal((await adapter.invoke()).status, 'unknown', variant.name);
        else await assert.rejects(adapter.invoke(), /待核对/, variant.name);
        assert.equal(adapter.recovered(), undefined, adapter.name + ':' + variant.name);
        assert.equal(JSON.stringify(f.store.get(adapter.kind, adapter.id, f.owner)), before);
        assert(f.calls.every((call) => call.method === 'GET'));
        f.api.store.remove('perception-job', duplicateId, f.owner);
        f.api.store.remove('perception-job', duplicateId, foreignOwner);
      }
    }
  });
});

test('legacy image and score intents omit unknown run IDs rather than substituting the retrying Main run', async () => {
  await fixture(async (f) => {
    for (const adapter of f.adapters.filter((adapter) => adapter.name !== 'attachment')) {
      f.reset(adapter);
      const { runId: _unknownRun, ...legacy } = adapter.intent;
      f.store.put(adapter.kind, f.owner, legacy);
      assert.equal((await adapter.invoke()).id, adapter.job.id);
      const lookup = f.calls.find((call) => call.path.startsWith('/api/perception/by-request?'))!;
      assert.equal(new URL('http://fixture' + lookup.path).searchParams.has('runId'), false);
    }
  });
});

test('cancellation during exact lookup propagates and a concurrently changed local intent cannot be overwritten by late receipt recovery', async () => {
  await fixture(async (f) => {
    for (const adapter of f.adapters) {
      f.reset(adapter);
      const control = new AbortController();
      f.intercept(() => {
        control.abort(Error('STOP_RECOVERY'));
        return undefined;
      });
      await assert.rejects(adapter.invoke(control.signal), /STOP_RECOVERY/);
      assert.equal(adapter.recovered(), undefined);
      f.reset(adapter);
      const changed = { ...adapter.intent, evidenceChangedDuringLookup: true };
      f.intercept(() => {
        f.store.put(adapter.kind, f.owner, changed);
        return undefined;
      });
      if (adapter.name === 'attachment') assert.equal((await adapter.invoke()).status, 'unknown');
      else await assert.rejects(adapter.invoke(), /待核对/);
      assert.equal(adapter.recovered(), undefined);
      assert.deepEqual(f.store.get(adapter.kind, adapter.id, f.owner), changed);
    }
  });
});

test('a known job ID continues to use only its existing direct GET route', async () => {
  await fixture(async (f) => {
    for (const adapter of f.adapters) {
      f.reset(adapter);
      if (adapter.name === 'score')
        f.store.put('visual-assessment', f.owner, { id: adapter.id, jobId: adapter.job.id });
      else f.store.put(adapter.kind, f.owner, { ...adapter.intent, jobId: adapter.job.id });
      assert.equal((await adapter.invoke()).id, adapter.job.id);
      assert(f.calls.some((call) => call.path.startsWith('/api/perception/' + adapter.job.id)));
      assert(!f.calls.some((call) => call.path.startsWith('/api/perception/by-request?')));
    }
  });
});
