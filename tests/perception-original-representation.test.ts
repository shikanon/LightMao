import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createApi } from '../apps/api/server.ts';
import { perceptionNativeOriginalsMediaType } from '../packages/shared/perception-originals.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
test('native originals use the existing owner-scoped device GET without waiting, repairing or broadening route authority', async t => {
  const root = await mkdtemp('/tmp/lm-perception-representation-');
  const paths = ['apps/api/auth.ts', 'apps/api/perception.ts', 'apps/api/server.ts',
    'packages/shared/perception-originals.ts', 'tests/perception-original-representation.test.ts'];
  const identities = () => Promise.all(paths.map(async path => {
    const bytes = await readFile(new URL('../' + path, import.meta.url));
    return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const beforeFiles = await identities(), reads: any[] = [];
  const api = await createApi({ dataDir: root, demo: true });
  let passed = false, beforeRows: any[] = [], afterRows: any[] = [], owner = '', foreign = '';
  t.after(async () => {
    await writeFile(join(root, 'originals.json'), JSON.stringify({
      protocol: 'perception-original-representation-control-v1', root, passed, owner, foreign,
      beforeFiles, afterFiles: await identities(), reads, beforeRows, afterRows,
      paidCalls: 0, wholeGameVerified: false, grantsAcceptance: false,
    }));
    await api.app.close();
    if (process.env.LIGHTMAO_KEEP_PERCEPTION_REPRESENTATION === '1') console.log('perception-representation=' + root);
    else await rm(root, { recursive: true, force: true });
  });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id;
  const other = (await api.app.inject({ method: 'POST', url: '/api/auth/register', payload: {
    name: 'Isolated foreign owner', email: randomUUID() + '@example.test',
    password: 'explicit-free-fixture-secret',
  } })).json();
  foreign = other.user.id;
  const grant = (await api.app.inject({ method: 'POST', url: '/api/auth/device',
    headers: { authorization: 'Bearer ' + login.token },
    payload: { deviceId: randomUUID(), label: 'Free original representation control' },
  })).json();
  assert.equal(api.store.get<any>('token', sha(grant.token), 'system')?.kind, 'device');
  const seed = (user: string, status: string) => {
    const job = { id: randomUUID(), ownerId: user, projectId: randomUUID(), sessionId: randomUUID(),
      requestId: randomUUID(), purpose: 'vision', status, model: 'explicit-no-provider-call',
      sourceVersion: sha('explicit free source'), createdAt: '2026-11-19T00:00:00Z',
      updatedAt: '2026-11-19T00:00:00Z', inputManifest: [] };
    api.store.put('perception-job', user, job);
    return job;
  };
  const queued = seed(owner, 'queued'), failed = seed(owner, 'failed'), otherJob = seed(foreign, 'queued');
  const foreignUsage = { id: randomUUID(), userId: foreign, perceptionJobId: queued.id, status: 'completed' };
  api.store.put('usage', 'system', foreignUsage);
  api.store.put('perception-job', owner, { ...queued, usageId: foreignUsage.id });
  const rows = () => api.store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE kind LIKE 'perception-%' OR kind='usage' ORDER BY kind,id").all() as any[];
  beforeRows = rows();
  (api.perception as any).schedule = () => assert.fail('Original representation cannot schedule');
  (api.perception as any).wait = () => assert.fail('Original representation cannot wait or repair');
  const read = async (method: any, url: string, native = true) => {
    const response = await api.app.inject({ method, url, headers: { authorization: 'Bearer ' + grant.token,
      ...(native ? { accept: perceptionNativeOriginalsMediaType } : {}) },
    ...(method === 'POST' || method === 'PATCH' ? { payload: {} } : {}) });
    reads.push({ method, path: url, native, status: response.statusCode,
      body: response.body, cache: response.headers['cache-control'] });
    return response;
  };
  for (const job of [queued, failed]) {
    const response = await read('GET', '/api/perception/' + job.id + '?wait=25');
    assert.equal(response.statusCode, 200, response.body); assert.equal(response.headers['cache-control'], 'no-store');
    const packet = response.json();
    assert.equal(packet.protocol, 'perception-native-originals-v1');
    assert.equal(packet.jobId, job.id); assert.equal(packet.responseEnvelope, 'not-archived');
    assert.equal(packet.records.length, 1); assert.equal(packet.records[0].kind, 'perception-job');
    const original = beforeRows.find(row => row.kind === 'perception-job' && row.id === job.id);
    assert.equal(packet.records[0].text, original!.data);
    assert.equal(packet.records[0].sha256, sha(original!.data));
    assert(!packet.records.some((row: any) => row.kind === 'usage'), 'Foreign usage never enters owner job representation');
  }
  const denied = await read('GET', '/api/perception/' + otherJob.id);
  assert.equal(denied.statusCode, 404); assert(!denied.body.includes(otherJob.id));
  assert.equal((await read('GET', '/api/perception/not-an-id')).statusCode, 400);
  for (const [method, url] of [
    ['GET', '/api/perception/' + queued.id + '/originals'],
    ['GET', '/api/perception/' + queued.id + '/extra'],
    ['GET', '/api/account/sessions'],
    ['POST', '/api/perception/' + queued.id],
    ['PATCH', '/api/perception/' + queued.id],
    ['DELETE', '/api/perception/' + queued.id],
  ]) {
    const response = await read(method, url);
    assert.equal(response.statusCode, 403); assert.equal(response.json().code, 'DEVICE_SCOPE_DENIED');
  }
  afterRows = rows(); assert.deepEqual(afterRows, beforeRows);
  assert.deepEqual(await identities(), beforeFiles);
  passed = true;
});
