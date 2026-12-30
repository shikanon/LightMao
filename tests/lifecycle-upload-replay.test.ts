import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import { AssetService, registerAssetRoutes } from '../apps/api/assets.ts';
import { Store } from '../packages/shared/store.ts';
import { uploadGraph, type UploadAction } from './helpers/lifecycle.ts';

function gate<T>() {
  let release!: (value: T) => void;
  const wait = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

const edges = uploadGraph().edges;
assert.ok(edges.length > 0, 'upload model must exercise at least one transition');
const byPath = new Map(edges.map((edge) => [edge.path.join('/'), edge]));
for (const { path } of edges) {
  test('asset lifecycle: ' + path.join(' → '), { timeout: 10000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lm-upload-replay-'));
    const db = new Store(join(root, 'model.sqlite')),
      app = Fastify();
    const owner = randomUUID(),
      id = randomUUID(),
      bytes = Buffer.from('abc');
    const writes: string[] = [];
    let object: Buffer | undefined, pending: Promise<number> | undefined;
    let started = gate<'started'>(),
      finish = gate<UploadAction>();
    t.after(async () => {
      finish.release('noWrite');
      await pending;
      await app.close();
      db.close();
      await rm(root, { recursive: true, force: true });
    });

    // Suspend the real HTTP request at PUT. A deletion can run before a
    // successful commit or a lost response without relying on timeouts.
    const service = new AssetService(db, {
      driver: 'local',
      async put(key, data) {
        writes.push(key);
        started.release('started');
        const outcome = await finish.wait;
        if (outcome !== 'noWrite') object = Buffer.from(data);
        if (outcome !== 'receipt') throw Error('simulated disconnection');
      },
      async get(key) {
        if (!object || key !== owner + '/' + id)
          throw Object.assign(Error('missing object'), { code: 'ENOENT' });
        return object;
      },
      async stream() {
        return assert.fail('unexpected stream');
      },
      async remove() {
        return assert.fail('unexpected remove');
      },
    });
    await app.register(multipart);
    registerAssetRoutes(
      app,
      service,
      () => ({
        id: owner,
        name: 'Test',
        email: 'user@example.test',
        role: 'member',
        status: 'active',
        createdAt: new Date().toISOString(),
      }),
      () => {},
    );
    const created = await app.inject({
      method: 'POST',
      url: '/api/asset-folders',
      payload: { name: 'Target' },
    });
    assert.equal(created.statusCode, 200);
    const folder = created.json<{ id: string }>().id;
    const body = new FormData();
    body.append('folderId', folder);
    body.append('file', new Blob([new Uint8Array(bytes)], { type: 'text/plain' }), 'sample.txt');
    const request = new Request('http://localhost/api/assets', { method: 'POST', body });
    const payload = Buffer.from(await request.arrayBuffer());
    const headers = {
      'content-type': request.headers.get('content-type')!,
      'x-lightmao-upload-intent': id,
    };

    for (const [i, event] of path.entries()) {
      const prefix = path.slice(0, i + 1).join('/');
      const { before, after } = byPath.get(prefix)!;
      const count = writes.length;
      const shouldWrite = event === 'begin' || (event === 'retry' && before.status === 'failed');
      if (event === 'begin' || event === 'retry') {
        started = gate<'started'>();
        finish = gate<UploadAction>();
        pending = app
          .inject({ method: 'POST', url: '/api/assets', headers, payload })
          .then((r) => r.statusCode);
        const result = await Promise.race([started.wait, pending]);
        assert.equal(
          result,
          shouldWrite ? 'started' : before.status === 'ready' ? 200 : 409,
          prefix,
        );
      } else if (event === 'deleteFolder') {
        const r = await app.inject({ method: 'DELETE', url: '/api/asset-folders/' + folder });
        assert.equal(r.statusCode, 200, prefix);
      } else if (event === 'reconcile') {
        const r = await app.inject({ method: 'POST', url: '/api/assets/reconcile' });
        assert.equal(r.statusCode, 200, prefix);
        assert.deepEqual(
          r.json(),
          { ok: true, recoveredToRoot: after.link === 'root' ? 1 : 0 },
          prefix,
        );
      } else {
        finish.release(event);
        assert.equal(await pending, event === 'receipt' ? 200 : 503, prefix);
        pending = undefined;
      }
      assert.deepEqual(writes.slice(count), shouldWrite ? [owner + '/' + id] : [], prefix);
      const assets = service.list(owner),
        asset = assets[0],
        transfer = db.get<{ status: string }>('asset-transfer', id, owner);
      assert.equal(assets.length, after.status === 'ready' ? 1 : 0, prefix);
      if (asset) {
        assert.equal(asset.id, id, prefix);
        assert.equal(asset.folderId, after.link === 'folder' ? folder : undefined, prefix);
        assert.equal(transfer, undefined, prefix);
        assert.deepEqual(await service.read(service.get(owner, id)), bytes, prefix);
      }
      assert.deepEqual(
        {
          status: asset ? 'ready' : (transfer?.status ?? 'new'),
          folder: service.folders(owner).some((f) => f.id === folder),
          object: !!object,
          link: asset ? (asset.folderId ? 'folder' : 'root') : 'none',
        },
        after,
        prefix,
      );
      assert.deepEqual(
        service.usage(owner),
        {
          usedBytes: after.status === 'ready' ? bytes.length : 0,
          reservedBytes:
            after.status === 'uploading' || after.status === 'unknown' ? bytes.length : 0,
        },
        prefix,
      );
    }
  });
}
