import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { AssetService } from '../apps/api/assets.ts';
import { LocalObjectStorage } from '../apps/api/object-storage.ts';
import {
  GenerationService,
  generationInput,
  registerGenerationRoutes,
} from '../apps/api/generations.ts';
import type { GenerationJob, User } from '../packages/shared/types.ts';

const owner = 'private-generation-receipt-owner';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPmcAAAAASUVORK5CYII=',
  'base64',
);
const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const input = () => ({
  requestId: randomUUID(),
  projectId: randomUUID(),
  sessionId: randomUUID(),
  kind: 'image' as const,
  name: 'Reference character',
  prompt: 'Preserve the exact selected character',
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-generation-receipts-'));
  const store = new Store(join(dir, 'private.sqlite'));
  const objects = new LocalObjectStorage(join(dir, 'objects'));
  const assets = new AssetService(store, objects);
  const calls: { path: string; method: string; body?: any }[] = [];
  const provider = createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    calls.push({
      path: req.url!,
      method: req.method!,
      ...(text ? { body: JSON.parse(text) } : {}),
    });
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          req.url === '/images/generations'
            ? { data: [{ b64_json: png.toString('base64') }] }
            : { id: 'fixture-video-original' },
        ),
      );
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const service = new GenerationService(store, assets, {
    dataDir: dir,
    pollMs: 60000,
    arkKey: 'private-fixture-no-paid-model',
    arkBase: `http://127.0.0.1:${(provider.address() as { port: number }).port}`,
  });
  const app = Fastify({ logger: false });
  registerGenerationRoutes(app, service, () => ({ id: owner }) as User);
  const seed = (status: GenerationJob['status'], at = new Date().toISOString()) => {
    const args = generationInput.parse(input());
    return store.put('generation', owner, {
      ...args,
      id: randomUUID(),
      ownerId: owner,
      model: 'fixture',
      status,
      createdAt: at,
      updatedAt: at,
      input: args,
      inputHash: hash(JSON.stringify(args)),
      assetId: randomUUID(),
    });
  };
  return {
    store,
    assets,
    calls,
    app,
    service,
    seed,
    async close() {
      await app.close();
      provider.closeAllConnections();
      await new Promise<void>((done) => provider.close(() => done()));
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('real generation create route attests pre-save capacity refusal with the exact request ID and no upstream POST', async () => {
  const f = await setup();
  try {
    const first = f.seed('queued');
    f.seed('running');
    const args = input();
    const rejected = await f.app.inject({ method: 'POST', url: '/api/generations', payload: args });
    assert.equal(rejected.statusCode, 429, rejected.body);
    assert.deepEqual(rejected.json(), {
      error: '最多同时运行两个媒体生成任务；等待空闲席位，本请求尚未创建任务',
      code: 'MEDIA_CAPACITY_WAIT',
      submission: 'not_started',
      requestId: args.requestId,
      retryAfterMs: 1000,
    });
    assert.equal(rejected.headers['cache-control'], 'no-store');
    assert.equal(rejected.headers['retry-after'], '1');
    assert.equal(f.store.list('generation', owner).length, 2);
    const existing = await f.app.inject({
      method: 'POST',
      url: '/api/generations',
      payload: first.input,
    });
    assert.equal(existing.statusCode, 202, existing.body);
    assert.equal(
      existing.json().id,
      first.id,
      'existing same request ID is still readable at capacity',
    );
    await delay(10);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('real generation rate gate marks not_started only before a row exists, preserving all prior charges', async () => {
  const f = await setup();
  try {
    for (let n = 0; n < 10; n++) f.seed('completed');
    const args = input();
    const rejected = await f.app.inject({ method: 'POST', url: '/api/generations', payload: args });
    assert.equal(rejected.statusCode, 429, rejected.body);
    const receipt = rejected.json();
    assert.equal(receipt.code, 'MEDIA_RATE_WAIT');
    assert.equal(receipt.submission, 'not_started');
    assert.equal(receipt.requestId, args.requestId);
    assert(
      Number.isInteger(receipt.retryAfterMs) &&
        receipt.retryAfterMs >= 1 &&
        receipt.retryAfterMs <= 60000,
    );
    assert.equal(f.store.list('generation', owner).length, 10);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

async function state(service: GenerationService, id: string, wanted: GenerationJob['status']) {
  for (let n = 0; n < 150; n++) {
    const result = service.get(owner, id);
    if (result.status === wanted) return result;
    await delay(10);
  }
  assert.fail('generation never entered ' + wanted + ': ' + JSON.stringify(service.get(owner, id)));
}

test('regular image and video generation persist and return the verified actual reference identity and SHA', async () => {
  const f = await setup();
  try {
    const reference = await f.assets.upload(owner, 'selected-reference.png', 'image/png', png);
    for (const kind of ['image', 'video'] as const) {
      const args = { ...input(), kind, referenceAssetId: reference.id };
      const created = await f.app.inject({
        method: 'POST',
        url: '/api/generations',
        payload: args,
      });
      assert.equal(created.statusCode, 202, created.body);
      assert.equal(created.json().sourceReferenceAssetId, reference.id);
      const job = await state(
        f.service,
        created.json().id,
        kind === 'image' ? 'completed' : 'queued',
      );
      assert.equal(job.sourceReferenceAssetId, reference.id);
      assert.equal(job.sourceReferenceSha256, hash(png));
      const returned = (
        await f.app.inject({ method: 'GET', url: '/api/generations/' + job.id })
      ).json();
      assert.equal(returned.sourceReferenceAssetId, reference.id);
      assert.equal(returned.sourceReferenceSha256, reference.sha256);
      const stored = f.store.get<GenerationJob>('generation', job.id, owner)!;
      assert.equal(stored.sourceReferenceSha256, reference.sha256);
    }
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].body.image, 'data:image/png;base64,' + png.toString('base64'));
    assert.equal(
      f.calls[1].body.content[1].image_url.url,
      'data:image/png;base64,' + png.toString('base64'),
    );
  } finally {
    await f.close();
  }
});

test('reference metadata alone cannot attest a SHA: corrupt actual bytes fail before any provider submission', async () => {
  const f = await setup();
  try {
    const reference = await f.assets.upload(owner, 'selected-reference.png', 'image/png', png);
    const originalRead = f.assets.read.bind(f.assets);
    f.assets.read = async (asset) => {
      const actual = await originalRead(asset);
      if (asset.id !== reference.id) return actual;
      const corrupt = Buffer.from(actual);
      corrupt[20] ^= 1;
      return corrupt;
    };
    const created = f.service.create(owner, { ...input(), referenceAssetId: reference.id });
    const failed = await state(f.service, created.id, 'failed');
    assert.equal(failed.sourceReferenceAssetId, reference.id);
    assert.equal(failed.sourceReferenceSha256, undefined);
    assert.match(failed.error!, /哈希或长度/u);
    assert.equal(f.calls.length, 0);
    const usage = f.store.get<{ status: string }>('usage', created.id)!;
    assert.equal(usage.status, 'failed');
  } finally {
    await f.close();
  }
});
