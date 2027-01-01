import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';
import { AssetService } from '../apps/api/assets.ts';
import type { Asset, AssetFolder, CloudBootstrap } from '../packages/shared/types.ts';

class TestStorage implements ObjectStorage {
  readonly driver = 'oss';
  objects = new Map<string, Buffer>();
  writes = 0;
  uncertain = false;
  async put(key: string, data: Buffer) {
    this.writes++;
    await delay(10);
    this.objects.set(key, data);
    if (this.uncertain) throw new Error('lost response after commit');
  }
  async get(key: string) {
    const data = this.objects.get(key);
    if (!data) throw Object.assign(new Error('not found'), { code: 'NoSuchKey', status: 404 });
    return data;
  }
  async stream(key: string) {
    return Readable.from(await this.get(key));
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}
test('conversation uploads retain one owner-bound intent across explicit retries and reconcile unknown storage outcomes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-conversation-upload-')),
    storage = new TestStorage();
  const api = await createApi({ dataDir: dir, demo: true, objectStorage: storage });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const base = api.app.listeningOrigin;
  const alice = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const bob = await api.auth.createUser(
    'Upload Bob',
    'upload-bob@example.test',
    'Upload-test-pass-2026',
    'member',
  );
  const bobLogin = (
    await api.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: bob.email, password: 'Upload-test-pass-2026' },
    })
  ).json();
  const upload = async (
    intent: string,
    token = alice.token,
    name = 'proof.txt',
    mime = 'text/plain',
    text = 'actual-file',
  ) => {
    const body = new FormData();
    body.append('file', new Blob([text], { type: mime }), name);
    return fetch(base + '/api/assets', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-lightmao-upload-intent': intent },
      body,
    });
  };
  try {
    const intent = randomUUID(),
      first = await upload(intent),
      before = storage.writes;
    assert.equal(first.status, 200);
    assert.equal(((await first.json()) as Asset).id, intent);
    assert.equal((await upload(intent)).status, 200);
    assert.equal(storage.writes, before);
    assert.equal((await upload(intent, alice.token, 'changed.txt')).status, 409);
    assert.equal((await upload(intent, alice.token, 'proof.txt', 'application/json')).status, 409);
    assert.equal(
      (await upload(intent, alice.token, 'proof.txt', 'text/plain', 'different')).status,
      409,
    );
    assert.equal((await upload(intent, bobLogin.token)).status, 409);
    assert.equal(storage.writes, before);
    const unknown = randomUUID();
    storage.uncertain = true;
    assert.equal((await upload(unknown)).status, 503);
    const writes = storage.writes;
    assert.equal((await upload(unknown)).status, 409);
    assert.equal(storage.writes, writes);
    storage.uncertain = false;
    const reconcile = await api.app.inject({
      method: 'POST',
      url: '/api/assets/reconcile',
      headers: { authorization: 'Bearer ' + alice.token },
      payload: {},
    });
    assert.equal(reconcile.statusCode, 200);
    assert.equal((await upload(unknown)).status, 200);
    assert.equal(storage.writes, writes);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cloud library lifecycle: folder isolation, move, authenticated media, trash, restore and purge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-assets-')),
    storage = new TestStorage();
  const server = await createApi({ dataDir: dir, demo: true, objectStorage: storage });
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(server.app.server.address() as { port: number }).port}`;
  const call = async <T>(path: string, token = '', body?: unknown, method?: string): Promise<T> => {
    const r = await fetch(base + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? (body instanceof FormData ? body : JSON.stringify(body)) : undefined,
    });
    const data = await r.json();
    if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status });
    return data as T;
  };
  try {
    const alice = await call<{ token: string }>('/api/auth/demo', '', {});
    const bob = await call<{ token: string }>('/api/auth/register', '', {
      name: 'Bob',
      email: 'bob@example.test',
      password: 'test-password-12345',
    });
    const root = await call<AssetFolder>('/api/asset-folders', alice.token, { name: '关卡' });
    const child = await call<AssetFolder>('/api/asset-folders', alice.token, {
      name: '参考',
      parentId: root.id,
    });
    await assert.rejects(
      () => call(`/api/asset-folders/${root.id}`, alice.token, { parentId: child.id }, 'PATCH'),
      { status: 409 },
    );
    await assert.rejects(
      () => call('/api/asset-folders', bob.token, { name: 'escape', parentId: root.id }),
      { status: 404 },
    );
    const data = new FormData();
    data.append('folderId', child.id);
    data.append('file', new Blob(['preview-fixture'], { type: 'image/png' }), 'test.png');
    const asset = await call<Asset>('/api/assets', alice.token, data);
    assert.equal(asset.folderId, child.id);
    assert(!('object' in asset));
    const raw = await fetch(`${base}/api/assets/${asset.id}/content`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(raw.headers.get('content-type'), 'image/png');
    assert.equal(await raw.text(), 'preview-fixture');
    await assert.rejects(() => call(`/api/assets/${asset.id}/preview`, bob.token), { status: 404 });
    await assert.rejects(() => call(`/api/assets/${asset.id}`, bob.token, {}, 'PATCH'), {
      status: 404,
    });
    await assert.rejects(
      () => call(`/api/assets/${asset.id}`, alice.token, { folderId: 'missing' }, 'PATCH'),
      { status: 404 },
    );
    await call(
      `/api/assets/${asset.id}`,
      alice.token,
      { name: 'renamed.png', folderId: null },
      'PATCH',
    );
    let bootstrap = await call<CloudBootstrap>('/api/bootstrap', alice.token);
    assert.equal(bootstrap.storage?.driver, 'oss');
    assert.equal(bootstrap.assets.find((a) => a.id === asset.id)?.folderId, undefined);
    await call(`/api/assets/${asset.id}`, alice.token, undefined, 'DELETE');
    await assert.rejects(() => call(`/api/assets/${asset.id}/preview`, alice.token), {
      status: 404,
    });
    assert((await call<Asset[]>('/api/assets/trash', alice.token)).some((a) => a.id === asset.id));
    await assert.rejects(() => call(`/api/assets/${asset.id}/restore`, bob.token, {}), {
      status: 404,
    });
    await call(`/api/assets/${asset.id}/restore`, alice.token, {});
    const download = await fetch(`${base}/api/assets/${asset.id}/download`, {
      headers: { Authorization: `Bearer ${alice.token}` },
    });
    assert.equal(await download.text(), 'preview-fixture');
    await call(`/api/assets/${asset.id}`, alice.token, undefined, 'DELETE');
    const count = storage.objects.size;
    await call(`/api/assets/${asset.id}/purge`, alice.token, undefined, 'DELETE');
    assert.equal(storage.objects.size, count - 1);
    bootstrap = await call<CloudBootstrap>('/api/bootstrap', alice.token);
    assert(!bootstrap.assets.some((a) => a.id === asset.id));
    await call(`/api/asset-folders/${child.id}`, alice.token, undefined, 'DELETE');
    await call(`/api/asset-folders/${root.id}`, alice.token, undefined, 'DELETE');
  } finally {
    await server.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ambiguous object upload is reconciled by hash without repeating a PUT; quota is serialized', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-storage-')),
    storage = new TestStorage();
  const server = await createApi({ dataDir: dir, objectStorage: storage });
  try {
    storage.uncertain = true;
    await assert.rejects(
      () => server.assets.upload('alice', 'pending.md', 'text/plain', Buffer.from('written once')),
      { statusCode: 503 },
    );
    const writes = storage.writes;
    const recovered = new AssetService(server.store, server.assets.local, storage);
    await recovered.reconcile('alice');
    assert.equal(storage.writes, writes);
    assert.equal(recovered.list('alice').length, 1);
    assert.equal(server.store.list('asset-transfer', 'alice').length, 0);
    await assert.rejects(
      () => recovered.upload('missing', 'not-written.md', 'text/plain', Buffer.from('missing')),
      { statusCode: 503 },
    );
    storage.objects.clear();
    const beforeReconcile = storage.writes;
    await recovered.reconcile('missing');
    assert.equal(storage.writes, beforeReconcile);
    assert.equal(
      server.store.list<{ status: string }>('asset-transfer', 'missing')[0].status,
      'failed',
    );
    storage.uncertain = false;
    server.store.put('asset', 'quota-user', {
      id: 'filler',
      name: 'reserved',
      size: recovered.quotaBytes - 15,
    });
    const before = storage.writes;
    const uploads = await Promise.allSettled(
      [1, 2].map((n) =>
        recovered.upload('quota-user', `file-${n}.txt`, 'text/plain', Buffer.alloc(10)),
      ),
    );
    assert.equal(uploads.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(storage.writes, before + 1);
  } finally {
    await server.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('directory deletion before a receipt and before recovery leaves a readable root asset', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-asset-directory-'));
  const storage = new TestStorage();
  const api = await createApi({ dataDir: dir, demo: true, objectStorage: storage });
  t.after(async () => {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { user, token } = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = user.id,
    headers = { authorization: 'Bearer ' + token };
  const original = storage.put.bind(storage),
    initialWrites = storage.writes;
  for (const lost of [false, true]) {
    const folder = (
      await api.app.inject({
        method: 'POST',
        url: '/api/asset-folders',
        headers,
        payload: { name: 'before-upload' },
      })
    ).json();
    const id = randomUUID(),
      bytes = Buffer.from('fixture');
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const released = new Promise<void>((resolve) => {
      finish = resolve;
    });
    storage.put = async (key, data) => {
      start();
      await released;
      await original(key, data);
    };
    storage.uncertain = lost;
    const upload = api.assets.upload(owner, 'test.txt', 'text/plain', bytes, folder.id, id);
    await started;
    assert.equal(api.assets.info(owner).reservedBytes, bytes.length);
    if (lost) {
      finish();
      await assert.rejects(upload, { statusCode: 503 });
    }
    const deletion = await api.app.inject({
      method: 'DELETE',
      url: '/api/asset-folders/' + folder.id,
      headers,
    });
    finish();
    assert.equal(deletion.statusCode, 200);
    if (lost) {
      const result = await api.app.inject({
        method: 'POST',
        url: '/api/assets/reconcile',
        headers,
        payload: {},
      });
      assert.equal(result.json().recoveredToRoot, 1);
    } else assert.equal((await upload).folderId, undefined);
    const asset = api.assets.get(owner, id);
    assert.equal(asset.folderId, undefined);
    assert.deepEqual(await api.assets.read(asset), bytes);
    assert.equal(api.assets.info(owner).reservedBytes, 0);
    // A stale row from the previous release should be repaired once across restarts.
    api.store.put('asset', owner, { ...asset, folderId: folder.id });
    for (let i = 0; i < 2; i++) {
      const recovered = new AssetService(api.store, api.assets.local, storage);
      assert.equal(recovered.get(owner, id).folderId, undefined);
    }
  }
  assert.equal(storage.writes, initialWrites + 2);
});

test('only authoritative absence releases reservation and permits a matching, single retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-asset-retry-'));
  const storage = new TestStorage();
  const api = await createApi({ dataDir: dir, objectStorage: storage, assetQuotaBytes: 5 });
  t.after(async () => {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const id = randomUUID(),
    owner = randomUUID(),
    bytes = Buffer.from('hello');
  const send = (data = bytes, folderId?: string) =>
    api.assets.upload(owner, 'sample.txt', 'text/plain', data, folderId, id);
  const get = storage.get.bind(storage);
  storage.uncertain = true;
  await assert.rejects(send(), { statusCode: 503 });
  storage.uncertain = false;
  storage.objects.clear();
  storage.get = async () => {
    throw Object.assign(Error('temporary'), { status: 404 });
  };
  await api.assets.reconcile(owner);
  assert.deepEqual(api.assets.usage(owner), { usedBytes: 0, reservedBytes: 5 });
  await assert.rejects(send(), { statusCode: 409 });
  await assert.rejects(api.assets.upload(owner, 'other.txt', 'text/plain', bytes), {
    statusCode: 413,
    availableBytes: 0,
  });
  assert.equal(storage.writes, 1);
  storage.get = get;
  await api.assets.reconcile(owner, id);
  assert.deepEqual(api.assets.usage(owner), { usedBytes: 0, reservedBytes: 0 });
  await assert.rejects(send(Buffer.from('other')), { statusCode: 409 });
  await assert.rejects(send(bytes, randomUUID()), { statusCode: 409 });
  await assert.rejects(api.assets.upload('bob', 'sample.txt', 'text/plain', bytes, undefined, id), {
    statusCode: 409,
  });
  assert.equal(storage.writes, 1);
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.id, id);
  assert.equal(b.id, id);
  assert.equal(storage.writes, 2);
  assert.deepEqual(api.assets.usage(owner), { usedBytes: 5, reservedBytes: 0 });
});

test('personal OSS billing samples only confirmed objects, settles once across restarts and retains fractional costs', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-storage-bill-'));
  const storage = new TestStorage();
  const hour = 3600000;
  let clock = Date.parse('2027-01-01T00:00:00+08:00');
  const options = {
    dataDir,
    objectStorage: storage,
    billing: { freeMonthlyTokens: 10, clock: () => clock },
  };
  let service = await createApi(options);
  t.after(async () => {
    await service.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const owner = 'alice';
  const bill = () => service.assets.info(owner).billing!;
  const put = (driver: 'oss' | 'local', size: number) => {
    const id = randomUUID();
    service.store.put('asset', owner, {
      id,
      name: 'old.txt',
      size,
      object: { driver, key: owner + '/' + id },
      createdAt: '2021-01-01',
    });
    return id;
  };
  const id = put('oss', 1024 ** 3);
  put('local', 16);
  await service.app.close();
  service = await createApi(options);
  assert.equal(bill().bytes, 1024 ** 3);
  assert.equal(bill().monthYuan, 0);
  clock += hour * 720;
  await service.app.close();
  service = await createApi(options);
  assert.equal(bill().monthYuan, 0.12);
  assert.equal(bill().deductedFood, 2.4);
  assert.equal(bill().unpaidFood, 0);
  assert.equal(service.assets.info('other').billing?.deductedFood, 0);
  const asset = service.assets.get(owner, id);
  service.store.put('asset', owner, { ...asset, deletedAt: new Date(clock).toISOString() });
  clock += hour;
  await service.assets.purge(owner, id);
  assert.equal(bill().bytes, 0);
  const final = bill().deductedFood;
  assert(Math.abs(final - 2.4 - 2.4 / 720) < 1e-12);
  clock += hour;
  assert.equal(bill().deductedFood, final);
  storage.uncertain = true;
  await assert.rejects(service.assets.upload(owner, 'a.mp3', 'audio/mpeg', Buffer.from('x')), {
    statusCode: 503,
  });
  clock += hour;
  assert.equal(bill().deductedFood, final);
  assert.equal(bill().bytes, 0);
  await service.assets.reconcile(owner);
  assert.equal(bill().bytes, 1);
  clock += hour;
  assert(bill().deductedFood > final);
  assert.equal(service.assets.info(owner).usedBytes, 17);
  const prior = bill().deductedFood;
  assert.equal(bill().deductedFood, prior);
});

test('storage debt survives purge and is collected exactly once, local and unmetered storage stay free', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lm-debt-'));
  const storage = new TestStorage();
  let clock = Date.parse('2027-03-31T10:00:00+08:00');
  const owner = 'reader';
  const options = {
    dataDir,
    objectStorage: storage,
    billing: { clock: () => clock, freeMonthlyTokens: 1 },
  };
  const service = await createApi(options);
  t.after(async () => {
    await service.app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { store, assets } = service;
  const id = randomUUID();
  // Account with 100 GB of existing storage.
  store.put('asset', owner, {
    id,
    size: 100 * 1024 ** 3,
    object: { driver: 'oss', key: owner + '/' + id },
    deletedAt: '2027-01-01',
  });
  const { BillingService } = await import('../apps/api/billing.ts');
  const billing = new BillingService(store, options.billing);
  const meter = billing.enableStorage();
  clock += 3600000 * 6;
  meter.settleAll();
  assert.equal(assets.info(owner).billing?.unpaidFood, 1);
  assert.equal(billing.overview(owner).remainingTokens, 0);
  await assert.rejects(assets.upload(owner, 'x.txt', 'text/plain', Buffer.from('x')), {
    statusCode: 402,
  });
  assert.equal(storage.writes, 0);
  await assets.purge(owner, id);
  assert.equal(assets.info(owner).billing?.bytes, 0);
  store.put('billing-grant', owner, {
    id: 'recharge',
    kind: 'recharge',
    name: '充值',
    tokens: 2,
    remaining: 2,
    startsAt: new Date(clock).toISOString(),
  });
  assert.equal(billing.overview(owner).remainingTokens, 1);
  meter.settleAll();
  assert.equal(assets.info(owner).billing?.deductedFood, 2);
  assert.equal(assets.info(owner).billing?.unpaidFood, 0);
  const a = await assets.upload(
    owner,
    'fx.wav',
    'audio/wav',
    Buffer.from('audio'),
    undefined,
    undefined,
    { soundKind: 'sfx' },
  );
  assert.equal(a.soundKind, 'sfx');
  clock += 3600000 * 10;
  meter.settleAll();
  assert.equal(store.list('storage-month', owner).length, 2);
  assert.equal(
    store.get<{ byteHours: string }>('storage-month', owner + ':2027-04-01', owner)?.byteHours,
    '10',
  );
  assert.equal(assets.info(owner).billing!.monthYuan, 120 / (100 * 720 * 1024 ** 3));
  const local = await createApi({ dataDir: join(dataDir, 'local'), billing: options.billing });
  const unlimited = await createApi({
    dataDir: join(dataDir, 'unlimited'),
    objectStorage: storage,
  });
  try {
    await local.assets.upload(owner, 'x.txt', 'text/plain', Buffer.from('ok'));
    await unlimited.assets.upload(owner, 'x.txt', 'text/plain', Buffer.from('ok'));
    clock += 3600000 * 2;
    assert.equal(local.assets.info(owner).billing, undefined);
    assert.equal(unlimited.assets.info(owner).billing?.metered, false);
    assert.equal(unlimited.assets.info(owner).billing?.monthYuan, 0);
  } finally {
    await local.app.close();
    await unlimited.app.close();
  }
});
