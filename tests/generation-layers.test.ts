import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { generationInput } from '../apps/api/generations.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { GenerationBudget } from '../apps/agent/generation-budget.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import { encodePng, decodePng } from '../packages/shared/rgba-png.ts';
import { layerResponseSchema } from '../packages/shared/generation-layers.ts';
import { isLayerBackgroundMetadataFailure } from '../packages/shared/generation-layers.ts';
import { z } from 'zod';

const png = (width: number, height: number, transparent = false) => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      data.set(
        [
          78,
          151,
          206,
          transparent && (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) ? 0 : 255,
        ],
        at,
      );
    }
  return encodePng({ width, height, data });
};
class Storage implements ObjectStorage {
  readonly driver = 'oss';
  objects = new Map<string, Buffer>();
  writes = 0;
  failWrite = 0;
  async put(key: string, bytes: Buffer) {
    this.writes++;
    this.objects.set(key, Buffer.from(bytes));
    if (this.writes === this.failWrite) throw Error('fixture lost PUT response after commit');
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) throw Object.assign(Error('missing'), { status: 404, code: 'NoSuchKey' });
    return bytes;
  }
  async stream(key: string) {
    return Readable.from(await this.get(key));
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'lm-generation-layers-')),
    storage = new Storage(),
    images = [png(512, 512), png(65, 65, true), png(32, 40, true)];
  const state = {
    posts: 0,
    downloads: [0, 0, 0],
    failDownload: -1,
    badAlpha: false,
    badMetadata: false,
    base64: false,
    backgroundMetadata: false,
    body: undefined as any,
  };
  const upstream = createServer(async (req, res) => {
    if (req.method === 'POST') {
      state.posts++;
      let body = '';
      for await (const chunk of req) body += chunk;
      state.body = JSON.parse(body);
      const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
      const layers = [
        { z_index: 0, size: '512x512', output_format: 'png' },
        {
          z_index: 1,
          size: '65x65',
          output_format: 'png',
          name: 'character',
          description: 'actual separated character pixels',
          bounding_box: { absolute: [100, 110, 164, 174], normalized: [195, 215, 320, 340] },
        },
        {
          z_index: 2,
          size: '32x40',
          output_format: 'png',
          name: 'icon',
          bounding_box: {
            absolute: state.badMetadata ? [300, 200, 600, 260] : [300, 200, 340, 260],
            normalized: [586, 391, 664, 508],
          },
        },
      ].map((layer) => ({
        ...layer,
        ...(state.backgroundMetadata
          ? { background: layer.z_index === 0 ? 'opaque' : 'transparent' }
          : {}),
        ...(state.base64
          ? { b64_json: images[layer.z_index].toString('base64') }
          : { url: url + '/artifacts/' + layer.z_index + '.png' }),
      }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          model: 'doubao-seedream-5-0-pro-260628',
          created: 1784696685,
          data: [layers[2], layers[0], layers[1]],
          usage: { input_images: 1, generated_images: 3, output_tokens: 111, total_tokens: 111 },
        }),
      );
      return;
    }
    const z = Number(req.url?.match(/\/artifacts\/(\d)\.png$/)?.[1]);
    if (Number.isInteger(z) && z >= 0 && z < 3) {
      state.downloads[z]++;
      assert.equal(
        req.headers.authorization,
        undefined,
        'provider credentials cannot leak into artifact downloads',
      );
      if (state.failDownload === z) res.writeHead(503).end('temporarily unavailable');
      else
        res
          .writeHead(200, { 'content-type': 'image/png' })
          .end(state.badAlpha && z === 1 ? png(65, 65) : images[z]);
    } else res.writeHead(404).end();
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const options = {
    dataDir: root,
    demo: true,
    arkKey: 'no-paid-local-layer-fixture',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    generationPollMs: 20,
    objectStorage: storage,
  };
  let api = await createApi(options);
  const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json(),
    owner = login.user.id;
  const reference = await api.assets.upload(owner, 'reference.png', 'image/png', images[0]);
  const input = {
    requestId: randomUUID(),
    kind: 'image' as const,
    projectId: randomUUID(),
    sessionId: randomUUID(),
    name: 'Separated assets',
    prompt: 'Separate exact character and icon from the supplied reference',
    referenceAssetId: reference.id,
    layerDecomposition: true,
    size: '2K',
  };
  return {
    state,
    storage,
    images,
    input,
    owner,
    reference,
    headers: { authorization: 'Bearer ' + login.token },
    initialWrites: storage.writes,
    api: () => api,
    async restart() {
      await api.app.close();
      api = await createApi(options);
    },
    async close() {
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
async function settled(
  f: Awaited<ReturnType<typeof setup>>,
  id: string,
  status: GenerationJob['status'],
) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const job = f.api().generations.get(f.owner, id);
    if (job.status === status) return job;
    if (job.status === 'failed' && status !== 'failed') throw Error(job.error);
    await delay(15);
  }
  throw Error('Expected ' + status + ': ' + JSON.stringify(f.api().generations.get(f.owner, id)));
}

test('a reference Goal checks same-byte layers before submission and can refine the original or use a different crop', { timeout: 20000 }, async () => {
  const f = await setup();
  try {
    const url = await f.api().app.listen({ port: 0, host: '127.0.0.1' });
    const alias = await f.api().assets.upload(f.owner, 'same.png', 'image/png', f.images[0]);
    const different = await f.api().assets.upload(f.owner, 'different.png', 'image/png', png(512, 512, true));
    const references = new Map([f.reference, alias, different].map((asset) => [asset.id, asset]));
    const referenceId = randomUUID(), mainRun = randomUUID(), childRun = randomUUID();
    const ledger = new GenerationBudget();
    const make = (runId: string, sessionId: string, runIds: Set<string>, budgetLedger = ledger) =>
      createMediaTools({
        apiUrl: url,
        token: f.headers.authorization.slice('Bearer '.length),
        projectId: f.input.projectId,
        sessionId,
        runId,
        runIds,
        budgetLedger,
        allowed: ['decompose_reference_image', 'get_media_job'],
        generationHistory: true,
        requireReferenceAsset: true,
        assetIds: new Set(references.keys()),
        nativeLayerSource: (assetId) => {
          const asset = references.get(assetId);
          if (!asset) return;
          const later = assetId === different.id;
          return {
            assetId,
            sha256: asset.sha256,
            referenceId,
            frameId: later ? 'frame-2' : 'frame-0',
            seconds: later ? 8 : 0,
            crop: null,
          };
        },
        report: () => {},
        root: '/unused',
        executor: {} as IsolatedExecutor,
      }).find((tool) => tool.name === 'decompose_reference_image')!;
    const runIds = new Set([mainRun, childRun]);
    const main = make(mainRun, f.input.sessionId, runIds);
    const child = make(childRun, randomUUID(), runIds);
    const generate = async (tool: typeof main, overrides: Record<string, unknown> = {}) => {
      const out = await tool.execute(randomUUID(), {
        name: f.input.name,
        prompt: f.input.prompt,
        referenceAssetId: f.reference.id,
        size: 'auto',
        ...overrides,
      });
      assert.equal(out.content[0].type, 'text');
      return JSON.parse(out.content[0].text);
    };
    const [started, racing] = await Promise.all([
      generate(main),
      generate(child, { referenceAssetId: alias.id }),
    ]);
    assert.equal(racing.code, 'MEDIA_LAYER_SOURCE_IN_FLIGHT');
    const first = await settled(f, started.jobId, 'completed');
    const repeated = await generate(child, { referenceAssetId: alias.id, name: 'Different label' });
    assert.equal(repeated.code, 'MEDIA_LAYER_SOURCE_HAS_JOB');
    assert.equal(repeated.outcome, 'not_submitted');
    assert.equal(repeated.jobId, first.id);
    assert.equal(repeated.referenceFrame.seconds, 0);
    assert.equal(repeated.referenceFrame.sha256, f.reference.sha256);
    assert.deepEqual(repeated.read.parameters, { jobId: first.id });
    assert.equal((await generate(child, { refineLayerJobId: first.id })).outcome, 'not_submitted');
    assert.equal(f.state.posts, 1);

    const refined = await generate(child, {
      referenceAssetId: alias.id,
      refineLayerJobId: first.id,
      prompt: 'Separate the intact character with the previously omitted icon layer.',
    });
    await settled(f, refined.jobId, 'completed');
    const nextStage = await generate(main, { referenceAssetId: different.id });
    await settled(f, nextStage.jobId, 'completed');
    assert.equal(nextStage.referenceFrame.seconds, 8);

    const freshRun = randomUUID();
    const otherGoal = make(freshRun, f.input.sessionId, new Set([freshRun]), new GenerationBudget());
    const independent = await generate(otherGoal);
    await settled(f, independent.jobId, 'completed');
    assert.equal(f.state.posts, 4);
    const filtered = f.api().generations.history(f.owner, {
      projectId: f.input.projectId,
      kind: 'image',
      layerSourceSha256: f.reference.sha256,
    });
    assert.deepEqual(filtered.items.map((job) => job.id), [independent.jobId, refined.jobId, first.id]);
    assert(!filtered.items.some((job) => job.id === nextStage.jobId));
  } finally {
    await f.close();
  }
});

test('layer response schema bounds every layer and rejects errors, duplicate indices, out-of-bounds or contradictory positions', () => {
  const base = {
      z_index: 0,
      size: '512x512',
      output_format: 'png',
      url: 'https://image.volces.com/base.png',
    },
    foreground = {
      z_index: 1,
      size: '65x65',
      output_format: 'png',
      url: 'https://image.volces.com/character.png',
      bounding_box: { absolute: [100, 110, 164, 174], normalized: [195, 215, 320, 340] },
    };
  assert(
    layerResponseSchema.safeParse({ data: [base, foreground] }).success,
    'layer pixels may differ from its placement rectangle',
  );
  for (const data of [
    [base, { ...foreground, z_index: 0 }],
    [base, { ...foreground, bounding_box: undefined }],
    [base, { ...foreground, error: { code: 'failed' } }],
    [base, { ...foreground, bounding_box: { absolute: [100, 110, 600, 174] } }],
    [
      base,
      {
        ...foreground,
        bounding_box: { absolute: [100, 110, 164, 174], normalized: [0, 0, 1000, 1000] },
      },
    ],
    Array.from({ length: 18 }, (_, i) => ({ ...foreground, z_index: i })),
  ])
    assert(!layerResponseSchema.safeParse({ data }).success);
});

// Restore the exact kind of pre-upgrade failure envelope after one real accepted
// fake-provider POST. No pixel cache or asset was created by that old parser.
// The original provider response and completed usage are never changed.
function legacyBackgroundError(raw: unknown) {
  const old = z
    .object({
      data: z.array(
        z
          .object({
            url: z.string().optional(),
            b64_json: z.string().optional(),
            size: z.string(),
            output_format: z.enum(['png', 'jpeg']),
            z_index: z.number(),
            name: z.string().optional(),
            description: z.string().optional(),
            bounding_box: z.unknown().optional(),
          })
          .strict(),
      ),
    })
    .safeParse(raw);
  assert(!old.success);
  return old.error.message.slice(0, 1600);
}
async function legacyFailure(f: Awaited<ReturnType<typeof setup>>) {
  f.state.backgroundMetadata = true;
  f.state.failDownload = 0;
  const response = await f
    .api()
    .app.inject({ method: 'POST', url: '/api/generations', headers: f.headers, payload: f.input });
  assert.equal(response.statusCode, 202, response.body);
  const id = response.json<GenerationJob>().id;
  await settled(f, id, 'unknown');
  const current = f.api().store.get<any>('generation', id, f.owner),
    error = legacyBackgroundError(current.layerResponse);
  assert(isLayerBackgroundMetadataFailure(current.layerResponse, error));
  assert(current.layerResults.every((l: any) => !l.resultPath && !l.uploadAttempted));
  const old = { ...current, status: 'failed', error };
  delete old.layerResults;
  f.api().store.put('generation', f.owner, old);
  const usageRaw = (
    f
      .api()
      .store.db.prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
      .get(id) as { data: string }
  ).data;
  assert.equal(JSON.parse(usageRaw).status, 'completed');
  await f.restart();
  f.state.failDownload = -1;
  return { id, original: old, usageRaw };
}
function usageBytes(f: Awaited<ReturnType<typeof setup>>, id: string) {
  return (
    f
      .api()
      .store.db.prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
      .get(id) as { data: string }
  ).data;
}

test(
  'completed legacy background-metadata failure recovers its original job over authenticated HTTP once with immutable original usage',
  { timeout: 20000 },
  async () => {
    const f = await setup();
    try {
      const old = await legacyFailure(f),
        observed = await f
          .api()
          .app.inject({ url: '/api/generations/' + old.id, headers: f.headers });
      assert.equal(observed.statusCode, 200, observed.body);
      const available = observed.json<GenerationJob>();
      assert.equal(available.recovery?.state, 'available');
      assert.equal(available.recovery?.noNewGeneration, true);
      assert.equal(
        available.promptSha256,
        createHash('sha256').update(f.input.prompt).digest('hex'),
      );
      assert(!observed.body.includes(f.input.prompt));
      assert(!observed.body.includes('/artifacts/'));
      assert(
        f
          .api()
          .generations.list(f.owner)
          .find((j) => j.id === old.id)?.recovery?.available,
      );
      assert(
        f
          .api()
          .generations.history(f.owner, { projectId: f.input.projectId })
          .items.find((j) => j.id === old.id)?.recovery?.available,
      );
      const responses = await Promise.all(
        [1, 2].map(() =>
          f.api().app.inject({
            method: 'POST',
            url: '/api/generations/' + old.id + '/reconcile',
            headers: f.headers,
          }),
        ),
      );
      for (const r of responses) assert.equal(r.statusCode, 200, r.body);
      const recovered = responses[0].json<GenerationJob>();
      assert.equal(recovered.id, old.id);
      assert.equal(recovered.status, 'completed', recovered.error);
      assert.equal(recovered.recovery?.state, 'completed');
      assert.equal(recovered.recovery?.available, false);
      assert.equal(recovered.layers?.length, 3);
      assert.equal(f.state.posts, 1);
      assert.equal(f.api().store.list('usage').length, 1);
      assert.equal(
        usageBytes(f, old.id),
        old.usageRaw,
        'not even duration may rewrite the paid receipt',
      );
      const intent = f
        .api()
        .store.get<any>('generation-layer-recovery-intent', recovered.recovery!.intentId!, f.owner);
      assert.deepEqual(intent.original, old.original);
      assert.equal(intent.originalUsage, old.usageRaw);
      assert.deepEqual(intent.original.layerResponse, old.original.layerResponse);
      assert.equal(f.api().store.list('generation-layer-recovery-result', f.owner).length, 1);
      assert.throws(
        () =>
          f
            .api()
            .store.put('generation-layer-recovery-intent', f.owner, { ...intent, at: 'rewrite' }),
        /immutable/,
      );
      assert.throws(
        () => f.api().store.remove('generation-layer-recovery-intent', intent.id, f.owner),
        /immutable/,
      );
      await f.restart();
      const repeated = await f.api().generations.reconcile(f.owner, old.id);
      assert.equal(repeated.status, 'completed');
      assert.equal(f.state.posts, 1);
      assert.equal(f.api().store.list('generation-layer-recovery-result', f.owner).length, 1);
      assert.equal(usageBytes(f, old.id), old.usageRaw);
      const other = (
        await f.api().app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            name: 'Other layer owner',
            email: randomUUID() + '@example.test',
            password: 'synthetic-private-fixture-password',
          },
        })
      ).json();
      const denied = await f.api().app.inject({
        method: 'POST',
        url: '/api/generations/' + old.id + '/reconcile',
        headers: { authorization: 'Bearer ' + other.token },
      });
      assert.equal(denied.statusCode, 404);
    } finally {
      await f.close();
    }
  },
);

for (const partial of ['download', 'asset-response'] as const)
  test(
    `legacy recovery ${partial} survives restart on the same raw/cache/upload intents without another provider POST`,
    { timeout: 20000 },
    async () => {
      const f = await setup();
      try {
        const old = await legacyFailure(f);
        if (partial === 'download') f.state.failDownload = 1;
        else f.storage.failWrite = f.storage.writes + 2;
        const first = await f.api().generations.reconcile(f.owner, old.id);
        assert.equal(first.status, 'unknown');
        assert.equal(first.layers, undefined);
        assert.equal(first.recovery?.state, 'unknown');
        assert.equal(first.recovery?.available, true);
        const intentId = first.recovery!.intentId,
          before = f.storage.writes,
          downloads = [...f.state.downloads];
        assert.equal(usageBytes(f, old.id), old.usageRaw);
        await f.restart();
        f.state.failDownload = -1;
        const recovered = await f.api().generations.reconcile(f.owner, old.id);
        assert.equal(recovered.status, 'completed', recovered.error);
        assert.equal(recovered.recovery!.intentId, intentId);
        assert.equal(f.state.posts, 1);
        assert.equal(usageBytes(f, old.id), old.usageRaw);
        assert.equal(f.api().store.list('usage').length, 1);
        assert.equal(f.api().store.list('generation-layer-recovery-intent', f.owner).length, 1);
        assert.equal(f.api().store.list('generation-layer-recovery-result', f.owner).length, 2);
        if (partial === 'asset-response') {
          assert.equal(
            f.storage.writes,
            before + 1,
            'a committed or uncertain layer must not upload twice',
          );
          assert.deepEqual(
            f.state.downloads,
            downloads,
            'existing cache must not be downloaded again',
          );
        }
      } finally {
        await f.close();
      }
    },
  );

test(
  'a falsely declared transparent recovered PNG still fails real alpha QA and can never reopen that known failure',
  { timeout: 20000 },
  async () => {
    const f = await setup();
    try {
      const old = await legacyFailure(f);
      f.state.badAlpha = true;
      const failed = await f.api().generations.reconcile(f.owner, old.id);
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /真实透明像素/);
      assert.equal(failed.recovery?.available, false);
      assert.equal(f.storage.writes, f.initialWrites);
      const downloads = [...f.state.downloads];
      await f.restart();
      f.state.badAlpha = false;
      const result = await f.api().generations.reconcile(f.owner, old.id);
      assert.equal(result.status, 'failed');
      assert.deepEqual(f.state.downloads, downloads);
      assert.equal(f.state.posts, 1);
      assert.equal(usageBytes(f, old.id), old.usageRaw);
    } finally {
      await f.close();
    }
  },
);

for (const invalid of [
  'url',
  'bbox',
  'raw-sha',
  'other-failure',
  'unknown-usage',
  'background',
  'unknown-field',
] as const)
  test(`legacy recovery cannot reopen ${invalid}`, { timeout: 15000 }, async () => {
    const f = await setup();
    try {
      const old = await legacyFailure(f),
        j = f.api().store.get<any>('generation', old.id, f.owner);
      if (invalid === 'url')
        j.layerResponse.data[0].url = 'https://untrusted.example.test/private.png';
      if (invalid === 'bbox')
        j.layerResponse.data.find((x: any) => x.z_index === 1).bounding_box.absolute[2] = 700;
      if (invalid === 'background') j.layerResponse.data[0].background = 'cutout';
      if (invalid === 'unknown-field') j.layerResponse.data[0].accept_me = true;
      if (['url', 'bbox', 'background', 'unknown-field'].includes(invalid)) {
        j.layerResponseSha256 = createHash('sha256')
          .update(JSON.stringify(j.layerResponse))
          .digest('hex');
        j.error = legacyBackgroundError(j.layerResponse);
      }
      if (invalid === 'raw-sha') j.layerResponseSha256 = 'f'.repeat(64);
      if (invalid === 'other-failure') j.error = '前景图层缺少真实透明像素或有效前景';
      if (invalid === 'unknown-usage')
        f.api().store.put('usage', 'system', { ...JSON.parse(old.usageRaw), status: 'unknown' });
      f.api().store.put('generation', f.owner, j);
      const before = JSON.stringify(f.api().store.get('generation', old.id, f.owner)),
        downloads = [...f.state.downloads],
        usage = usageBytes(f, old.id);
      assert.equal(f.api().generations.get(f.owner, old.id).recovery, undefined);
      const result = await f.api().generations.reconcile(f.owner, old.id);
      assert.equal(result.status, 'failed');
      assert.equal(JSON.stringify(f.api().store.get('generation', old.id, f.owner)), before);
      assert.deepEqual(f.state.downloads, downloads);
      assert.equal(f.state.posts, 1);
      assert.equal(usageBytes(f, old.id), usage);
      assert.equal(f.api().store.list('generation-layer-recovery-intent', f.owner).length, 0);
    } finally {
      await f.close();
    }
  });

for (const base64 of [false, true])
  test(
    `actual multi-layer ${base64 ? 'Base64' : 'URL'} response preserves placement, PNG alpha, immutable bytes and one provider usage`,
    { timeout: 20000 },
    async () => {
      const f = await setup();
      f.state.base64 = base64;
      try {
        const size = base64 ? '1.5K' : 'auto',
          input = { ...f.input, size },
          start = f.api().generations.create(f.owner, input),
          job = await settled(f, start.id, 'completed');
        assert.equal(f.state.posts, 1);
        assert.equal(f.state.body.layer_decomposition, true);
        assert.equal(f.state.body.size, size);
        assert.equal(f.state.body.response_format, 'url');
        assert.equal(f.state.body.background, undefined);
        assert.equal(f.state.body.image, 'data:image/png;base64,' + f.images[0].toString('base64'));
        assert.deepEqual(
          job.layers!.map((layer) => layer.zIndex),
          [0, 1, 2],
        );
        assert.equal(job.asset!.id, job.layers![0].asset.id);
        assert.equal(job.sourceReferenceAssetId, f.reference.id);
        assert.equal(job.sourceReferenceSha256, f.reference.sha256);
        assert.deepEqual(job.layers![1].boundingBox!.absolute, [100, 110, 164, 174]);
        assert.equal(job.layers![1].size, '65x65');
        assert.equal(job.layers![1].name, 'character');
        assert.equal(job.layers![1].description, 'actual separated character pixels');
        for (const layer of job.layers!) {
          const bytes = await f.api().assets.read(f.api().assets.get(f.owner, layer.asset.id));
          assert.deepEqual(bytes, f.images[layer.zIndex]);
          assert.equal(layer.asset.sha256, createHash('sha256').update(bytes).digest('hex'));
          if (layer.zIndex) {
            const image = decodePng(bytes);
            assert.equal(image.data[3], 0);
            assert.equal(image.data[(3 * image.width + 3) * 4 + 3], 255);
          }
        }
        const usage = f.api().store.get<any>('usage', job.id);
        assert.equal(usage.status, 'completed');
        assert.equal(usage.totalTokens, 111);
        assert.equal(usage.charge.food, 9);
        assert.equal(usage.completionTokens, 111);
        const stored = f.api().store.get<any>('generation', job.id, f.owner);
        assert(stored.layerResponseSha256);
        assert.equal(stored.layerResponse.usage.generated_images, 3);
        for (const forbidden of [
          'layerResponse',
          'layerResults',
          'generation-cache',
          'artifacts/',
          'b64_json',
          'no-paid-local-layer-fixture',
        ])
          assert(!JSON.stringify(job).includes(forbidden));
        assert.equal(f.api().generations.create(f.owner, input).id, job.id);
        await f.restart();
        await delay(40);
        assert.equal(f.state.posts, 1);
        assert.deepEqual(f.api().generations.get(f.owner, job.id).layers, job.layers);
      } finally {
        await f.close();
      }
    },
  );

test(
  'a changed original raw response after partial legacy recovery cannot bypass the immutable intent',
  { timeout: 20000 },
  async () => {
    const f = await setup();
    try {
      const old = await legacyFailure(f);
      f.state.failDownload = 1;
      const unknown = await f.api().generations.reconcile(f.owner, old.id);
      assert.equal(unknown.status, 'unknown');
      const originalIntent = JSON.stringify(
        f.api().store.get('generation-layer-recovery-intent', unknown.recovery!.intentId!, f.owner),
      );
      const job = f.api().store.get<any>('generation', old.id, f.owner);
      job.layerResponse.data[0].description = 'changed after original paid response';
      job.layerResponseSha256 = createHash('sha256')
        .update(JSON.stringify(job.layerResponse))
        .digest('hex');
      f.api().store.put('generation', f.owner, job);
      const downloads = [...f.state.downloads],
        results = f.api().store.list('generation-layer-recovery-result', f.owner).length;
      const denied = await f.api().app.inject({
        method: 'POST',
        url: '/api/generations/' + old.id + '/reconcile',
        headers: f.headers,
      });
      assert.equal(denied.statusCode, 409, denied.body);
      assert.deepEqual(f.state.downloads, downloads);
      assert.equal(f.state.posts, 1);
      assert.equal(f.api().store.list('generation-layer-recovery-result', f.owner).length, results);
      assert.equal(
        JSON.stringify(
          f
            .api()
            .store.get('generation-layer-recovery-intent', unknown.recovery!.intentId!, f.owner),
        ),
        originalIntent,
      );
      assert.equal(usageBytes(f, old.id), old.usageRaw);
    } finally {
      await f.close();
    }
  },
);

test(
  'known provider layer URLs survive partial download and restart; reconciliation never submits a second paid task',
  { timeout: 20000 },
  async () => {
    const f = await setup();
    f.state.failDownload = 2;
    try {
      const start = f.api().generations.create(f.owner, f.input),
        unknown = await settled(f, start.id, 'unknown');
      assert.equal(unknown.asset, undefined);
      assert.equal(unknown.layers, undefined);
      assert.equal(
        f.storage.writes,
        f.initialWrites,
        'no asset is uploaded until all actual layers validate',
      );
      assert.deepEqual(f.state.downloads, [1, 1, 1]);
      const billing = f.api().store.get<any>('usage', start.id);
      f.api().store.put('usage', 'system', {
        ...billing,
        status: 'running',
        totalTokens: undefined,
        completionTokens: undefined,
      });
      await f.restart();
      assert.equal(
        f.api().generations.create(f.owner, { ...f.input, requestId: randomUUID() }).id,
        start.id,
      );
      f.state.failDownload = -1;
      const recovered = await f.api().generations.reconcile(f.owner, start.id);
      assert.equal(recovered.status, 'completed', recovered.error);
      assert.equal(f.state.posts, 1);
      assert.deepEqual(f.state.downloads, [1, 1, 2]);
      assert.equal(recovered.layers!.length, 3);
      assert.equal(f.api().store.list('usage').length, 1);
      assert.equal(
        f.api().store.get<any>('usage', start.id).totalTokens,
        111,
        'billing is rehydrated from the saved provider receipt',
      );
      assert.equal(f.api().store.get<any>('usage', start.id).charge.food, 9);
    } finally {
      await f.close();
    }
  },
);

test(
  'partial cloud ingest resumes same layer intents after restart and never republishes known or uncertain layers',
  { timeout: 20000 },
  async () => {
    const f = await setup();
    f.storage.failWrite = f.storage.writes + 2;
    try {
      const start = f.api().generations.create(f.owner, f.input),
        unknown = await settled(f, start.id, 'unknown');
      assert.equal(unknown.asset, undefined);
      assert.equal(unknown.layers, undefined);
      const before = f.storage.writes;
      assert.equal(before, f.initialWrites + 2);
      await f.restart();
      const recovered = await f.api().generations.reconcile(f.owner, start.id);
      assert.equal(recovered.status, 'completed', recovered.error);
      assert.equal(f.state.posts, 1);
      assert.equal(
        f.storage.writes,
        before + 1,
        'only the not-yet-attempted final layer may write',
      );
      assert.deepEqual(f.state.downloads, [1, 1, 1]);
      assert.equal(recovered.layers!.length, 3);
    } finally {
      await f.close();
    }
  },
);

test(
  'a definite pre-PUT quota rejection may resume from validated layer cache after space is available',
  { timeout: 15000 },
  async () => {
    const f = await setup();
    try {
      (f.api().assets as any).quotaBytes = f.api().assets.info(f.owner).usedBytes! + 1;
      const start = f.api().generations.create(f.owner, f.input),
        unknown = await settled(f, start.id, 'unknown');
      assert.equal(unknown.asset, undefined);
      assert.equal(f.storage.writes, f.initialWrites);
      (f.api().assets as any).quotaBytes = 200 * 1024 * 1024;
      const recovered = await f.api().generations.reconcile(f.owner, start.id);
      assert.equal(recovered.status, 'completed', recovered.error);
      assert.equal(f.state.posts, 1);
      assert.deepEqual(f.state.downloads, [1, 1, 1]);
    } finally {
      await f.close();
    }
  },
);

for (const invalid of ['alpha', 'metadata'] as const)
  test(
    `one invalid ${invalid} layer prevents whole-job completion and any asset publication`,
    { timeout: 20000 },
    async () => {
      const f = await setup();
      f.state.badAlpha = invalid === 'alpha';
      f.state.badMetadata = invalid === 'metadata';
      try {
        const start = f.api().generations.create(f.owner, f.input),
          failed = await settled(f, start.id, 'failed');
        assert.equal(failed.asset, undefined);
        assert.equal(failed.layers, undefined);
        assert.equal(f.storage.writes, f.initialWrites);
        assert.equal(f.state.posts, 1);
        assert(failed.error?.length);
        await f.restart();
        await f.api().generations.reconcile(f.owner, start.id);
        assert.equal(f.state.posts, 1);
      } finally {
        await f.close();
      }
    },
  );

test(
  'unsupported model, wrong kind/template and invalid sizes reject before a provider POST; legacy input hashes gain no default key',
  { timeout: 15000 },
  async () => {
    const f = await setup();
    try {
      const { layerDecomposition: _, ...legacy } = f.input;
      assert(!Object.hasOwn(generationInput.parse(legacy), 'layerDecomposition'));
      const explicit = { ...f.input, size: '1536x2048' };
      const rejected = await f.api().app.inject({
        method: 'POST',
        url: '/api/generations',
        headers: f.headers,
        payload: explicit,
      });
      assert.equal(rejected.statusCode, 400);
      assert.match(rejected.json().error, /图层拆分的size/u);
      assert.throws(
        () => f.api().generations.create(f.owner, { ...legacy, size: 'auto' }),
        /size需为/u,
      );
      assert.equal(generationInput.parse({ ...legacy, size: explicit.size }).size, explicit.size);
      assert.equal(f.api().store.list('generation', f.owner).length, 0);
      for (const input of [
        { ...f.input, kind: 'video' },
        { ...f.input, referenceAssetId: undefined },
        { ...f.input, background: 'transparent' },
      ])
        assert.throws(() => f.api().generations.create(f.owner, input));
      f.api().store.put('config', 'system', {
        id: 'image-model',
        enabled: true,
        modelId: 'unsupported-model',
      });
      assert.throws(() => f.api().generations.create(f.owner, f.input), /不支持/);
      assert.equal(f.state.posts, 0);
      f.api().store.put('config', 'system', {
        id: 'image-model',
        enabled: true,
        modelId: 'doubao-seedream-5-0-pro-260628',
      });
      const small = await f.api().assets.upload(f.owner, 'too-small.png', 'image/png', png(32, 32));
      const start = f.api().generations.create(f.owner, { ...f.input, referenceAssetId: small.id });
      const failed = await settled(f, start.id, 'failed');
      assert.match(failed.error!, /实际像素/);
      assert.equal(f.state.posts, 0);

      const oldInput = generationInput.parse(explicit);
      const old = f.api().store.get<GenerationJob>('generation', start.id, f.owner)!;
      f.api().store.put('generation', f.owner, {
        ...old,
        status: 'created',
        requestId: oldInput.requestId,
        input: oldInput,
        inputHash: createHash('sha256').update(JSON.stringify(oldInput)).digest('hex'),
        error: undefined,
      });
      assert.equal(f.api().generations.create(f.owner, explicit).id, old.id);
      await f.restart();
      const stopped = await settled(f, old.id, 'failed');
      assert.match(stopped.error!, /图层拆分的size/u);
      assert.equal(f.state.posts, 0);
    } finally {
      await f.close();
    }
  },
);
