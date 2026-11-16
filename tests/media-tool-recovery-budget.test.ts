import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { GenerationBudget } from '../apps/agent/generation-budget.ts';
import { Store } from '../packages/shared/store.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob } from '../packages/shared/types.ts';

type MediaOptions = Parameters<typeof createMediaTools>[0];
type Row = { owner: string; job: GenerationJob & { prompt?: string } };
type Request = { method: string; path: string; body?: Record<string, unknown> };
const owner = 'media-fixture-owner-a';
const token = 'media-fixture-token-a';
const assetBytes = Buffer.from('fixture-asset-bytes');
const assetHash = createHash('sha256').update(assetBytes).digest('hex');
const toolsAllowed = [
  'generate_image',
  'decompose_reference_image',
  'generate_video',
  'get_media_job',
  'wait_media_job',
  'import_generated_asset',
];

function job(overrides: Partial<GenerationJob> = {}): GenerationJob {
  const at = new Date().toISOString();
  return {
    id: randomUUID(),
    projectId: randomUUID(),
    sessionId: randomUUID(),
    kind: 'image',
    name: 'fixture task',
    model: 'fixture-no-provider',
    status: 'completed',
    requestId: randomUUID() + ':submitted-call',
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

function gate() {
  let release!: () => void;
  return {
    waiting: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}

async function fixture(
  fn: (context: {
    rows: Row[];
    calls: Request[];
    reports: GenerationJob[];
    imports: Record<string, unknown>[];
    options: MediaOptions;
    make: (overrides?: Partial<MediaOptions>) => ReturnType<typeof createMediaTools>;
    setCreate: (
      handler: (body: Record<string, unknown>) => Promise<{ status?: number; value: unknown }>,
    ) => void;
  }) => Promise<void>,
) {
  const rows: Row[] = [],
    calls: Request[] = [],
    reports: GenerationJob[] = [],
    imports: Record<string, unknown>[] = [],
    errors: string[] = [];
  let create:
    ((body: Record<string, unknown>) => Promise<{ status?: number; value: unknown }>) | undefined;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, 'http://127.0.0.1');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      calls.push({ method: request.method!, path: request.url!, ...(body ? { body } : {}) });
      response.setHeader('content-type', 'application/json');
      // This HTTP fixture represents the existing authenticated backend boundary:
      // callers receive only their owner-scoped rows, then local tools must apply
      // their own project/session/run restrictions and compact the returned data.
      const actor = request.headers.authorization === 'Bearer ' + token ? owner : undefined;
      if (!actor) {
        response.writeHead(401).end(JSON.stringify({ error: 'fixture auth denied' }));
        return;
      }
      const visible = rows.filter((row) => row.owner === actor);
      if (request.method === 'GET' && url.pathname === '/api/generations') {
        const session = url.searchParams.get('sessionId');
        response.end(
          JSON.stringify(
            visible
              .filter((row) => !session || row.job.sessionId === session)
              .map((row) => row.job),
          ),
        );
        return;
      }
      if (request.method === 'POST' && url.pathname === '/api/generations') {
        assert(body);
        if (create) {
          const reply = await create(body);
          response.writeHead(reply.status ?? 202).end(JSON.stringify(reply.value));
          return;
        }
        const submitted = job({
          projectId: body.projectId as string,
          sessionId: body.sessionId as string,
          requestId: body.requestId as string,
          kind: body.kind as 'image' | 'video',
          name: body.name as string,
          status: 'created',
        });
        rows.push({ owner, job: submitted });
        response.writeHead(202).end(JSON.stringify(submitted));
        return;
      }
      const generation = /^\/api\/generations\/([^/]+)$/.exec(url.pathname);
      if (request.method === 'GET' && generation) {
        const found = visible.find((row) => row.job.id === generation[1]);
        response
          .writeHead(found ? 200 : 404)
          .end(JSON.stringify(found?.job || { error: 'fixture job missing' }));
        return;
      }
      const asset = /^\/api\/assets\/([^/]+)\/download$/.exec(url.pathname);
      if (
        request.method === 'GET' &&
        asset &&
        visible.some(
          (row) =>
            row.job.asset?.id === asset[1] ||
            row.job.layers?.some((layer) => layer.asset.id === asset[1]),
        )
      ) {
        response.setHeader('content-type', 'image/png');
        response.end(assetBytes);
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: 'fixture route missing' }));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ error: 'fixture rejected request' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const runId = randomUUID();
  const options: MediaOptions = {
    apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token,
    projectId: randomUUID(),
    sessionId: randomUUID(),
    runId,
    allowed: toolsAllowed,
    runIds: new Set([runId]),
    budgetRunIds: new Set([runId]),
    generationBudget: { image: 1, video: 1 },
    assetIds: new Set(),
    root: '/tmp/lightmao-media-tool-fixture-no-real-writes',
    executor: {
      file: async (
        _root: string,
        writable: boolean,
        operation: string,
        args: Record<string, unknown>,
      ) => {
        assert.equal(writable, true);
        assert.equal(operation, 'import_asset');
        imports.push(args);
        return { path: args.path, sha256: args.sha256, imported: true };
      },
    } as unknown as IsolatedExecutor,
    report: (value) => reports.push(value),
  };
  try {
    await fn({
      rows,
      calls,
      reports,
      imports,
      options,
      make: (overrides = {}) => createMediaTools({ ...options, ...overrides }),
      setCreate: (handler) => {
        create = handler;
      },
    });
    assert.deepEqual(errors, []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function execute(
  tools: ReturnType<typeof createMediaTools>,
  name: string,
  args: Record<string, unknown>,
  id = randomUUID(),
) {
  const tool = tools.find((value) => value.name === name)!;
  assert(tool, 'tool missing: ' + name);
  const result = await tool.execute(id, args);
  assert.equal(result.content[0].type, 'text');
  return {
    body: JSON.parse((result.content[0] as { text: string }).text),
    failed: (result.details as { failed?: boolean }).failed === true,
  };
}

const posts = (calls: Request[]) => calls.filter((request) => request.method === 'POST');
const generation = { name: '角色', prompt: 'Generate one fixture character.' };

test('a video resolves a scoped completed PNG layer into the exact first-frame asset before submitting', async () =>
  fixture(async ({ rows, calls, options, make }) => {
    const layer = { id: randomUUID(), mime: 'image/png', sha256: assetHash, size: assetBytes.length,
      name: 'anchor.png', createdAt: new Date().toISOString(), projectId: options.projectId };
    const layerJob = job({
      projectId: options.projectId, sessionId: options.sessionId, layers: [{ zIndex: 2, asset: layer }],
    });
    const foreign = job({ projectId: options.projectId, layers: layerJob.layers });
    const unfinished = job({ projectId: options.projectId, sessionId: options.sessionId,
      status: 'running', layers: layerJob.layers });
    rows.push(...[layerJob, foreign, unfinished].map((job) => ({ owner, job })));
    const tools = make({ requireReferenceAsset: true });
    const anchor = { jobId: layerJob.id, layerZIndex: 2 };
    for (const input of [
      { referenceLayer: { ...anchor, jobId: foreign.id } },
      { referenceLayer: { ...anchor, jobId: unfinished.id } },
      { referenceLayer: { ...anchor, layerZIndex: 1 } },
      { referenceLayer: { ...anchor, assetId: randomUUID() } },
      { referenceLayer: { ...anchor, sha256: '0'.repeat(64) } },
      { referenceLayer: anchor, referenceAssetId: randomUUID() },
    ]) {
      const result = await execute(tools, 'generate_video', { ...generation, ...input });
      assert.equal(result.failed, true);
      assert.equal(result.body.outcome, 'not_submitted');
    }
    assert.deepEqual(posts(calls), []);
    const review = await execute(make({ requireReferenceAsset: true, reviewPrompt: async (input) => {
      assert.equal(input.referenceAssetId, layer.id);
      return { decision: 'aligned' };
    } }), 'generate_video', { ...generation, referenceLayer: anchor });
    assert.equal(review.failed, true);
    assert.match(review.body.error, /图层字节不一致/u);
    assert.deepEqual(posts(calls), []);

    const motionTools = make({ requireReferenceAsset: true, requireLayerAnchorIdentity: true });
    const missingIdentity = await execute(motionTools, 'generate_video', { ...generation, referenceLayer: anchor });
    assert(missingIdentity.failed);
    assert.equal(missingIdentity.body.outcome, 'not_submitted');
    assert.deepEqual(posts(calls), []);
    const success = await execute(motionTools, 'generate_video', {
      ...generation, referenceLayer: { ...anchor, assetId: layer.id, sha256: layer.sha256 },
    });
    assert.equal(success.failed, false, JSON.stringify(success.body));
    assert.deepEqual(success.body.resolvedReferenceLayer, { ...anchor, assetId: layer.id, sha256: layer.sha256 });
    assert.equal(posts(calls).length, 1);
    assert.equal(posts(calls)[0].body?.referenceAssetId, layer.id);
    assert.equal(posts(calls)[0].body?.referenceLayer, undefined);
  }));

test('reference decomposition uses the attested reference and exposes/imports the exact selected transparent layer', async () =>
  fixture(async ({ rows, calls, imports, options, make }) => {
    const reference = randomUUID(),
      referenceId = randomUUID();
    const denied = await execute(make(), 'decompose_reference_image', {
      ...generation,
      referenceAssetId: reference,
    });
    assert(denied.failed);
    assert.equal(
      posts(calls).length,
      0,
      'an arbitrary account asset is not permission to use it as a model reference',
    );
    const tools = make({
      authorizeReferenceAsset: (id) => id === reference,
      nativeLayerSource: (id) =>
        id === reference
          ? {
              assetId: id,
              sha256: assetHash,
              referenceId,
              frameId: 'frame-2',
              seconds: 30.5,
              crop: null,
              frameSize: { width: 720, height: 1558 },
            }
          : undefined,
    });
    const invalidSize = await execute(tools, 'decompose_reference_image', {
      ...generation,
      referenceAssetId: reference,
      size: '1536x2048',
    });
    assert(invalidSize.failed);
    assert.match(invalidSize.body.error, /图层拆分的size/u);
    assert.equal(posts(calls).length, 0);
    assert.equal(
      (
        await execute(tools, 'decompose_reference_image', {
          ...generation,
          referenceAssetId: reference,
          size: 'auto',
        })
      ).failed,
      false,
    );
    assert.equal(posts(calls)[0].body?.layerDecomposition, true);
    assert.equal(posts(calls)[0].body?.kind, 'image');
    assert.equal(posts(calls)[0].body?.size, 'auto');
    const value = rows[0].job;
    value.status = 'completed';
    value.sourceReferenceAssetId = reference;
    value.sourceReferenceSha256 = assetHash;
    value.asset = {
      id: randomUUID(),
      name: 'background.png',
      mime: 'image/png',
      size: assetBytes.length,
      sha256: assetHash,
      createdAt: new Date().toISOString(),
    };
    value.layers = [
      { zIndex: 0, size: '720x1558', asset: value.asset },
      {
        zIndex: 1,
        name: 'actual-reference-hero',
        size: '65x80',
        boundingBox: { absolute: [100, 200, 164, 280] },
        asset: { ...value.asset, id: randomUUID(), name: 'hero.png' },
      },
    ];
    const read = await execute(tools, 'get_media_job', { jobId: value.id });
    assert.deepEqual(read.body.layers[1].boundingBox.absolute, [100, 200, 164, 280]);
    assert.equal(read.body.layerPlacement.space, 'native-reference-frame');
    assert.equal(read.body.layerPlacement.referenceFrame.referenceId, referenceId);
    assert.deepEqual(read.body.layerPlacement.rows[1].drawRect, [100, 200, 64, 80]);
    const wider = await execute(tools, 'get_media_job', {
      jobId: value.id,
      placementViewport: { width: 1440, height: 1558 },
    });
    assert.deepEqual(wider.body.layerPlacement.rows[1].drawRect, [460, 200, 64, 80]);
    const imported = await execute(tools, 'import_generated_asset', {
      jobId: value.id,
      path: 'assets/hero.png',
      layerZIndex: 1,
    });
    assert.equal(imported.failed, false);
    assert.equal(imported.body.assetId, value.layers[1].asset.id);
    assert.equal(imported.body.layer.zIndex, 1);
    assert.equal(imported.body.layer.baseSize, '720x1558');
    assert.equal(imported.body.layer.size, '65x80');
    assert.equal(imported.body.sourceReferenceAssetId, reference);
    assert.equal(imported.body.sourceReferenceSha256, assetHash);
    assert.equal(imported.body.sourceKind, 'model-generated-layer');
    assert.equal(imported.body.originalReference, false);
    assert.deepEqual(imported.body.layer.boundingBox.absolute, [100, 200, 164, 280]);
    assert.deepEqual(imported.body.layer.placement, {
      space: 'native-reference-frame',
      viewport: { width: 720, height: 1558 },
      drawRect: [100, 200, 64, 80],
    });
    assert.equal(imports.length, 1);
    const wrong = await execute(tools, 'import_generated_asset', {
      jobId: value.id,
      path: 'assets/wrong.png',
      layerZIndex: 16,
    });
    assert(wrong.failed);
    assert.equal(imports.length, 1);
    assert.equal(
      posts(calls).length,
      1,
      'reading and importing layers do not issue more generation requests',
    );
  }));

test('parallel main and asset workers share one Goal allowance, while media ownership remains in the parent project', async () =>
  fixture(async ({ calls, options, make }) => {
    const ledger = new GenerationBudget();
    const child = randomUUID();
    const shared = new Set([options.runId, child]);
    const main = make({ budgetLedger: ledger, budgetRunIds: () => shared });
    const artist = make({
      projectId: randomUUID(),
      cloudProjectId: options.projectId,
      runId: child,
      sessionId: child,
      budgetRunIds: () => shared,
      budgetLedger: ledger,
    });
    const results = await Promise.all([
      execute(main, 'generate_image', generation),
      execute(artist, 'generate_image', generation),
    ]);
    assert.equal(results.filter((r) => !r.failed).length, 1);
    assert.equal(
      posts(calls).length,
      1,
      'concurrent workers must not independently admit the same last slot',
    );
    assert.equal(posts(calls)[0].body?.projectId, options.projectId);
  }));

test('an uncertain POST remains reserved across a local restart even before its backend receipt becomes visible', async () =>
  fixture(async ({ calls, make, setCreate }) => {
    const directory = await mkdtemp(join(tmpdir(), 'lightmao-shared-media-budget-'));
    let store = new Store(join(directory, 'budget.sqlite'));
    try {
      setCreate(async () => ({
        status: 502,
        value: { error: 'fixture unknown; no visible receipt yet' },
      }));
      const first = make({ budgetLedger: new GenerationBudget('goal', store, owner) });
      assert.equal((await execute(first, 'generate_image', generation)).failed, true);
      store.close();
      store = new Store(join(directory, 'budget.sqlite'));
      const recovered = make({ budgetLedger: new GenerationBudget('goal', store, owner) });
      const denied = await execute(recovered, 'generate_image', generation);
      assert.equal(denied.failed, true);
      assert.equal(denied.body.code, 'MEDIA_INTENT_ALREADY_RECORDED');
      assert.equal(denied.body.outcome, 'unknown');
      assert.equal(
        posts(calls).length,
        1,
        'unknown submissions cannot regain the last shared slot after restart',
      );
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }));

test('media recovery lists exact existing IDs with authenticated owner and local project/session/run filtering, without prompts or creation', async () =>
  fixture(async ({ rows, calls, options, make }) => {
    const ancestor = randomUUID();
    const direct = job({
      projectId: options.projectId,
      sessionId: options.sessionId,
      requestId: options.runId + ':a',
      asset: {
        id: randomUUID(),
        name: '角色.png',
        mime: 'image/png',
        size: assetBytes.length,
        sha256: assetHash,
        createdAt: new Date().toISOString(),
      },
    });
    const inherited = job({ projectId: options.projectId, requestId: ancestor + ':b' });
    const foreignProject = job({ sessionId: options.sessionId, requestId: options.runId + ':c' });
    const foreignSession = job({ projectId: options.projectId });
    const foreignOwner = job({
      projectId: options.projectId,
      sessionId: options.sessionId,
      requestId: options.runId + ':d',
    });
    const promptCanary = 'PRIVATE_PROMPT_' + randomUUID();
    rows.push(
      ...[direct, inherited, foreignProject, foreignSession].map((value) => ({
        owner,
        job: { ...value, prompt: promptCanary },
      })),
      { owner: 'other-owner', job: foreignOwner },
    );
    const tools = make({ runIds: new Set([options.runId, ancestor]) });
    const listed = await execute(tools, 'get_media_job', {});
    assert.equal(listed.failed, false);
    assert.equal(listed.body.total, 2);
    assert.deepEqual(
      new Set(listed.body.jobs.map((value: { jobId: string }) => value.jobId)),
      new Set([direct.id, inherited.id]),
    );
    const directRow = listed.body.jobs.find(
      (value: { jobId: string }) => value.jobId === direct.id,
    );
    assert.equal(directRow.assetId, direct.asset!.id);
    assert.notEqual(directRow.jobId, directRow.assetId);
    assert(!JSON.stringify(listed.body).includes(promptCanary));
    for (const hidden of [foreignProject, foreignSession, foreignOwner])
      assert(!JSON.stringify(listed.body).includes(hidden.id));
    assert.equal(posts(calls).length, 0);
    assert.deepEqual(
      calls.map((request) => request.path),
      ['/api/generations'],
    );
    const beforeWait = calls.length;
    const waitWithoutId = await execute(tools, 'wait_media_job', {});
    assert.equal(waitWithoutId.failed, true);
    assert.match(waitWithoutId.body.error, /jobId/);
    assert.equal(
      calls.length,
      beforeWait,
      'missing IDs must fail locally without guessing a job or creating one',
    );
    for (const rejected of [
      foreignProject.id,
      foreignSession.id,
      foreignOwner.id,
      direct.asset!.id,
    ]) {
      const result = await execute(tools, 'get_media_job', { jobId: rejected });
      assert.equal(result.failed, true);
      assert.equal(result.body.jobId, undefined);
    }
    assert.equal(posts(calls).length, 0);
  }));

for (const status of ['unknown', 'failed'] as const)
  test(`an already submitted ${status} task consumes its Goal budget and cannot cause another POST`, async () =>
    fixture(async ({ rows, calls, options, make }) => {
      const priorRun = randomUUID();
      const prior = job({
        projectId: options.projectId,
        sessionId: options.sessionId,
        requestId: priorRun + ':old-submit',
        status,
      });
      rows.push({ owner, job: prior });
      const tools = make({ budgetRunIds: new Set([priorRun, options.runId]) });
      const denied = await execute(tools, 'generate_image', generation);
      assert.equal(denied.failed, true);
      assert.match(denied.body.error, /额度|预算/);
      assert.equal(posts(calls).length, 0);
      assert.equal(rows.length, 1);
    }));

test(
  'in-flight generation reservations prevent a second concurrent POST when the budget permits only one',
  { timeout: 5000 },
  async () =>
    fixture(async ({ rows, calls, options, make, setCreate }) => {
      const held = gate();
      let entered = false;
      setCreate(async (body) => {
        entered = true;
        await held.waiting;
        const value = job({
          projectId: options.projectId,
          sessionId: options.sessionId,
          requestId: body.requestId as string,
          status: 'queued',
        });
        rows.push({ owner, job: value });
        return { value };
      });
      const tools = make();
      const first = execute(tools, 'generate_image', generation);
      try {
        const deadline = Date.now() + 2000;
        while (!entered && Date.now() < deadline) await delay(5);
        assert(entered, 'first submission did not reach the controlled in-flight interval');
        const second = await execute(tools, 'generate_image', generation);
        assert.equal(second.failed, true);
        assert.equal(posts(calls).length, 1);
        held.release();
        const submitted = await first;
        assert.equal(submitted.failed, false);
        assert.equal(submitted.body.status, 'queued');
        assert.equal(posts(calls).length, 1);
      } finally {
        held.release();
        await first;
      }
    }),
);

test(
  'a backend receipt and its still-active local reservation count as one request rather than consuming the budget twice',
  { timeout: 5000 },
  async () =>
    fixture(async ({ rows, calls, options, make, setCreate }) => {
      const held = gate();
      let journaled = false;
      setCreate(async (body) => {
        const value = job({
          projectId: options.projectId,
          sessionId: options.sessionId,
          requestId: body.requestId as string,
          status: 'queued',
        });
        rows.push({ owner, job: value });
        if (!journaled) {
          journaled = true;
          await held.waiting;
        }
        return { value };
      });
      const tools = make({ generationBudget: { image: 2, video: 0 } });
      const first = execute(tools, 'generate_image', generation);
      try {
        const deadline = Date.now() + 2000;
        while (!journaled && Date.now() < deadline) await delay(5);
        assert(
          journaled,
          'the first request must have a durable receipt before its response settles',
        );
        const second = await execute(tools, 'generate_image', generation);
        assert.equal(second.failed, false, 'the first request must not consume two budget slots');
        assert.equal(posts(calls).length, 2);
        held.release();
        assert.equal((await first).failed, false);
        const third = await execute(tools, 'generate_image', generation);
        assert.equal(third.failed, true);
        assert.equal(posts(calls).length, 2, 'the two distinct requests exhaust the allowance');
      } finally {
        held.release();
        await first;
      }
    }),
);

test('a new tool instance recovers an unknown submission from backend receipts without resubmitting or resetting the budget', async () =>
  fixture(async ({ rows, calls, options, make, setCreate }) => {
    let submitted!: GenerationJob;
    setCreate(async (body) => {
      submitted = job({
        projectId: options.projectId,
        sessionId: options.sessionId,
        requestId: body.requestId as string,
        status: 'unknown',
      });
      rows.push({ owner, job: submitted });
      return { status: 502, value: { error: 'fixture submission outcome unknown' } };
    });
    const firstTools = make();
    assert.equal((await execute(firstTools, 'generate_image', generation)).failed, true);
    assert.equal(posts(calls).length, 1);
    const nextRun = randomUUID();
    const restored = make({
      runId: nextRun,
      runIds: new Set([options.runId, nextRun]),
      budgetRunIds: new Set([options.runId, nextRun]),
    });
    const listed = await execute(restored, 'get_media_job', {});
    assert.equal(listed.body.jobs[0].jobId, submitted.id);
    assert.equal(listed.body.jobs[0].status, 'unknown');
    const denied = await execute(restored, 'generate_image', generation);
    assert.equal(denied.failed, true);
    assert.match(denied.body.error, /额度|预算/);
    assert.equal(posts(calls).length, 1, 'recovery must not replay the uncertain submission');
    for (const name of ['get_media_job', 'wait_media_job']) {
      const read = await execute(restored, name, {
        jobId: submitted.id,
        ...(name === 'wait_media_job' ? { seconds: 1 } : {}),
      });
      assert.equal(read.body.jobId, submitted.id);
      assert.equal(read.body.status, 'unknown');
      assert.equal(
        read.body.error,
        undefined,
        'querying an uncertain task remains available even when generation is blocked',
      );
    }
    assert.equal(posts(calls).length, 1);
  }));

test('jobs from other Goal run scopes or another media kind do not consume the current image allowance', async () =>
  fixture(async ({ rows, calls, options, make }) => {
    rows.push(
      {
        owner,
        job: job({ projectId: options.projectId, sessionId: options.sessionId, status: 'unknown' }),
      },
      {
        owner,
        job: job({
          projectId: options.projectId,
          sessionId: options.sessionId,
          requestId: options.runId + ':video',
          kind: 'video',
          status: 'running',
        }),
      },
      {
        owner,
        job: job({
          sessionId: options.sessionId,
          requestId: options.runId + ':different-project',
          status: 'failed',
        }),
      },
    );
    const value = await execute(make(), 'generate_image', generation);
    assert.equal(value.failed, false);
    assert.equal(posts(calls).length, 1);
  }));

test('a full or zero generation allowance leaves completed-task reads, waits, and verified-byte import available', async () =>
  fixture(async ({ rows, calls, imports, options, make }) => {
    const completed = job({
      projectId: options.projectId,
      sessionId: options.sessionId,
      requestId: options.runId + ':completed',
      asset: {
        id: randomUUID(),
        name: '角色.png',
        mime: 'image/png',
        size: assetBytes.length,
        sha256: assetHash,
        createdAt: new Date().toISOString(),
      },
    });
    rows.push({ owner, job: completed });
    const tools = make({ generationBudget: { image: 0, video: 0 } });
    for (const kind of ['image', 'video']) {
      const denied = await execute(tools, 'generate_' + kind, generation);
      assert.equal(denied.failed, true);
    }
    for (const name of ['get_media_job', 'wait_media_job']) {
      const read = await execute(tools, name, {
        jobId: completed.id,
        ...(name === 'wait_media_job' ? { seconds: 1 } : {}),
      });
      assert.equal(read.failed, false);
      assert.equal(read.body.jobId, completed.id);
      assert.equal(read.body.asset.id, completed.asset!.id);
    }
    const imported = await execute(tools, 'import_generated_asset', {
      jobId: completed.id,
      path: 'assets/character.png',
    });
    assert.equal(imported.failed, false);
    assert.equal(imported.body.imported, true);
    assert.equal(imported.body.originalReference, false);
    assert.equal(imports.length, 1);
    assert.equal(imports[0].sha256, assetHash);
    assert.equal(
      Buffer.from(imports[0].base64 as string, 'base64').toString(),
      assetBytes.toString(),
    );
    assert.equal(posts(calls).length, 0);
  }));
