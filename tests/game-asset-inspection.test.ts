import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createApi } from '../apps/api/server.ts';
import { createGameAssetInspectionTools } from '../apps/agent/game-asset-tools.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type { Asset, GenerationJob } from '../packages/shared/types.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';

class PixelStorage implements ObjectStorage {
  readonly driver = 'oss';
  objects = new Map<string, Buffer>();
  writes = 0;
  reads = 0;
  corrupt = false;
  async put(key: string, bytes: Buffer) {
    this.writes++;
    this.objects.set(key, Buffer.from(bytes));
  }
  async get(key: string) {
    this.reads++;
    const bytes = this.objects.get(key);
    if (!bytes)
      throw Object.assign(Error('absent fixture object'), { code: 'NoSuchKey', status: 404 });
    return this.corrupt ? Buffer.concat([bytes, Buffer.from([1])]) : bytes;
  }
  async stream(key: string) {
    return Readable.from(await this.get(key));
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}
const unpack = (value: any) =>
  JSON.parse(value.content.find((part: any) => part.type === 'text').text);

test(
  'authenticated read-only pixel tool checks actual backend PNG bytes and scope without model/import/project writes',
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lightmao-pixel-inspection-')),
      storage = new PixelStorage();
    const api = await createApi({ dataDir: directory, demo: true, objectStorage: storage });
    const requests: { method: string; url: string }[] = [];
    let track = false;
    api.app.addHook('onRequest', async (req) => {
      if (track) requests.push({ method: req.method, url: req.url });
    });
    try {
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const device = (
        await api.app.inject({
          method: 'POST',
          url: '/api/auth/device',
          headers: { authorization: 'Bearer ' + login.token },
          payload: { deviceId: randomUUID(), label: 'read-only pixel QA' },
        })
      ).json();
      assert.equal(typeof device.token, 'string');
      const bob = (
        await api.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            name: 'Pixel Bob',
            email: 'pixel-bob@example.test',
            password: 'Pixel-fixture-only-pass-2026',
          },
        })
      ).json();
      const data = new Uint8Array(32 * 32 * 4);
      for (let y = 0; y < 32; y++)
        for (let x = 0; x < 32; x++) {
          const index = Math.floor(y / 16) * 2 + Math.floor(x / 16),
            lx = x % 16,
            ly = y % 16;
          data.set(
            index === 0 || index === 3
              ? [60, 180, 230, lx >= 5 && lx <= 10 && ly >= 4 && ly <= 11 ? 255 : 0]
              : [230, 160, 80, 0],
            (y * 32 + x) * 4,
          );
        }
      const png = encodePng({ width: 32, height: 32, data }),
        owner = login.user.id;
      const asset = await api.assets.upload(owner, 'actual-vfx.png', 'image/png', png);
      const selected = await api.assets.upload(owner, 'selected.png', 'image/png', png);
      const reference = await api.assets.upload(owner, 'reference-native.png', 'image/png', png);
      const otherSession = await api.assets.upload(owner, 'other-session.png', 'image/png', png);
      const otherProject = await api.assets.upload(owner, 'other-project.png', 'image/png', png);
      const notComplete = await api.assets.upload(owner, 'not-completed.png', 'image/png', png);
      const otherOwner = await api.assets.upload(
        bob.user.id,
        'private-other-owner.png',
        'image/png',
        png,
      );
      const jpeg = await api.assets.upload(
        owner,
        'not-a-png.jpg',
        'image/jpeg',
        Buffer.from('fixture jpeg not decoded'),
      );
      const project = randomUUID(),
        session = randomUUID(),
        run = randomUUID(),
        childRun = randomUUID();
      const job = (image: Asset, overrides: Partial<GenerationJob> = {}) => {
        const at = new Date().toISOString();
        const row: GenerationJob = {
          id: randomUUID(),
          projectId: project,
          sessionId: session,
          requestId: run + ':fixture',
          kind: 'image',
          name: 'fixture completed without provider',
          model: 'local-fixture',
          status: 'completed',
          asset: image,
          createdAt: at,
          updatedAt: at,
          ...overrides,
        };
        api.store.put('generation', owner, row);
        return row;
      };
      const layered = job(selected, {
        sessionId: randomUUID(),
        requestId: childRun + ':layer',
        layers: [{ zIndex: 1, name: 'vfx-layer', asset }],
      });
      const foreignSessionJob = job(otherSession, {
        sessionId: randomUUID(),
        requestId: randomUUID() + ':foreign',
      });
      const foreignProjectJob = job(otherProject, { projectId: randomUUID() });
      const pendingJob = job(notComplete, { status: 'ingesting' });
      const options = {
        apiUrl: api.app.listeningOrigin,
        token: device.token,
        projectId: randomUUID(),
        cloudProjectId: project,
        sessionId: session,
        runIds: () => new Set([run, childRun]),
        assetIds: new Set([selected.id, jpeg.id]),
        authorizeReferenceAsset: (id: string) => id === reference.id,
      };
      const make = (overrides: Partial<typeof options> = {}) =>
        createGameAssetInspectionTools({ ...options, ...overrides })[0];
      const inspect = async (input: unknown, tool = make()) => {
        const value = await tool.execute(
          randomUUID(),
          input as never,
          new AbortController().signal,
        );
        return { value, result: unpack(value) };
      };
      const input = {
        assetId: asset.id,
        columns: 2,
        rows: 2,
        names: ['sword', 'lightning', 'meteor', 'shield'],
      };
      const writes = storage.writes;
      track = true;
      const { value, result } = await inspect(input);
      assert.equal(result.inspected, true);
      assert.equal(result.source.sha256, createHash('sha256').update(png).digest('hex'));
      assert.equal(result.source.bytes, png.length);
      assert.deepEqual([result.source.width, result.source.height], [32, 32]);
      assert.deepEqual(result.source.binding, {
        kind: 'completed-session-generation',
        jobId: layered.id,
        layerZIndex: 1,
      });
      assert.equal(result.qa.visibilityPassed, false);
      assert.deepEqual(
        result.qa.unexpectedEmptyTiles.map((tile: any) => [
          tile.index,
          tile.name,
          tile.hiddenRgbPixels,
        ]),
        [
          [1, 'lightning', 256],
          [2, 'meteor', 256],
        ],
      );
      assert.equal(value.details.failed, true);
      assert.equal(result.qa.engineAcceptance, 'not_run');
      assert.equal(result.qa.visualAcceptance, 'not_assessed');
      assert.equal(
        result.png,
        undefined,
        'Tool returns data, never inline pixels or provider URLs',
      );
      const { assetId: _assetId, ...grid } = input;
      const beforeExact = requests.length;
      const byLayer = await inspect({ ...grid, jobId: layered.id, layerZIndex: 1 });
      assert.equal(byLayer.result.inspected, true);
      assert.deepEqual(byLayer.result.source, result.source);
      assert.deepEqual(byLayer.result.qa, result.qa);
      assert.deepEqual(
        requests.slice(beforeExact).map((request) => request.url),
        [
          `/api/generations/${layered.id}`,
          `/api/assets/${asset.id}/preview`,
          `/api/assets/${asset.id}/download`,
        ],
      );
      const exactReads = storage.reads;
      for (const denied of [foreignSessionJob, foreignProjectJob, pendingJob]) {
        const rejected = await inspect({ jobId: denied.id });
        assert.equal(rejected.result.inspected, false);
        assert.match(rejected.result.error, /不属于|尚未完成/);
      }
      const absentLayer = await inspect({ jobId: layered.id, layerZIndex: 16 });
      assert.equal(absentLayer.result.inspected, false);
      assert.match(absentLayer.result.error, /唯一匹配/);
      assert.equal(storage.reads, exactReads, 'Invalid layer or scope never downloads a PNG');
      const reads = storage.reads;
      for (const denied of [otherSession.id, otherProject.id, notComplete.id]) {
        const rejected = await inspect({ ...input, assetId: denied });
        assert.equal(rejected.result.inspected, false);
        assert.match(rejected.result.error, /不属于/);
      }
      assert.equal(storage.reads, reads, 'Foreign scope rejected before object download');
      const chosen = await inspect({ ...input, assetId: selected.id });
      assert.equal(chosen.result.source.binding.kind, 'selected-attachment');
      const derived = await inspect({ ...input, assetId: reference.id });
      assert.equal(derived.result.source.binding.kind, 'selected-reference-export');
      const foreign = await inspect(
        { ...input, assetId: otherOwner.id },
        make({ assetIds: new Set([otherOwner.id]) }),
      );
      assert.equal(
        foreign.result.inspected,
        false,
        'An explicit local selection cannot bypass backend owner auth',
      );
      assert.match(foreign.result.error, /HTTP (403|404)/);
      const beforeUnsupported = storage.reads;
      const unsupported = await inspect({ assetId: jpeg.id });
      assert.equal(unsupported.result.inspected, false);
      assert.match(unsupported.result.error, /unknown/);
      assert.equal(
        storage.reads,
        beforeUnsupported,
        'Non-PNG alpha is unknown without downloading it',
      );
      storage.corrupt = true;
      const corrupted = await inspect({ ...input, assetId: selected.id });
      assert.equal(corrupted.result.inspected, false);
      assert.match(corrupted.result.error, /字节数或SHA256/);
      storage.corrupt = false;
      api.store.put('generation', owner, {
        ...layered,
        layers: [{ zIndex: 1, asset: { ...asset, sha256: '0'.repeat(64) } }],
      });
      const beforeMismatch = storage.reads;
      const changed = await inspect(input);
      assert.equal(changed.result.inspected, false);
      assert.match(changed.result.error, /生成任务记录不一致/);
      assert.equal(storage.reads, beforeMismatch);
      const beforeInvalid = requests.length;
      assert.equal(
        (await inspect({ ...input, url: 'https://external.invalid/never-fetch.png' })).result
          .inspected,
        false,
      );
      assert.equal((await inspect({ ...input, assetId: '../path.png' })).result.inspected, false);
      assert.equal((await inspect({ ...input, jobId: layered.id })).result.inspected, false);
      assert.equal((await inspect({ ...input, layerZIndex: 1 })).result.inspected, false);
      assert.equal(requests.length, beforeInvalid, 'Invalid paths or URLs cause no HTTP request');
      assert.equal(storage.writes, writes, 'Inspection never uploads or changes source objects');
      assert(
        requests.every((req) => req.method === 'GET'),
        'No model generation, media submit, import or upload endpoints called',
      );
      assert(
        requests.every(
          (req) =>
            req.url === '/api/generations' ||
            /^\/api\/generations\/[a-f0-9-]+$/.test(req.url) ||
            /^\/api\/assets\/[a-f0-9-]+\/(preview|download)$/.test(req.url),
        ),
      );
      assert.deepEqual(createGameAssetInspectionTools({ ...options, allowed: [] }), []);
    } finally {
      track = false;
      await api.app.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
