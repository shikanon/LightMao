import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import type { User } from '../packages/shared/types.ts';
import { perceptionInput } from '../packages/shared/perception.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import {
  PerceptionService,
  perceptionQueueProtocol,
  registerPerceptionRoutes,
} from '../apps/api/perception.ts';

const digest = (v: unknown) =>
  createHash('sha256')
    .update(typeof v === 'string' ? v : JSON.stringify(v))
    .digest('hex');
const image = encodePng({ width: 1, height: 1, data: new Uint8Array([30, 60, 90, 255]) }).toString(
  'base64',
);
const input = (owner: string, id: string) => ({
  requestId: id,
  projectId: 'project',
  sessionId: 'session',
  runId: 'run-' + owner,
  purpose: 'vision' as const,
  question: owner + '/' + id,
  frames: [{ id: 'actual-frame', seconds: 0, mime: 'image/png' as const, data: image }],
});
async function until(check: () => boolean, message: string) {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= end) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function fixture(t: TestContext, queueLimits?: { owner: number; global: number }) {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-perception-queue-')),
    store = new Store(join(root, 'isolated.sqlite'));
  const calls: { key: string; model: string; response: ServerResponse; finished: boolean }[] = [];
  const current = new Map<string, number>();
  let active = 0,
    maxActive = 0,
    maxOwner = 0;
  const upstream = createServer(async (req, response) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const wire = JSON.parse(text),
      content = wire.messages[1].content.find((c: any) => c.type === 'text'),
      key = JSON.parse(content.text).question as string,
      owner = key.split('/')[0]!;
    const call = { key, model: wire.model, response, finished: false };
    calls.push(call);
    current.set(owner, (current.get(owner) || 0) + 1);
    active++;
    maxActive = Math.max(maxActive, active);
    maxOwner = Math.max(maxOwner, current.get(owner)!);
    const finished = () => {
      if (call.finished) return;
      call.finished = true;
      active--;
      current.set(owner, current.get(owner)! - 1);
    };
    response.on('finish', finished);
    response.on('close', finished);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const permissions = new Set(['alice', 'bob', 'charlie', 'dana']);
  const options = {
    arkKey: 'fixture-not-a-live-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    authorize: (owner: string) => {
      if (!permissions.has(owner)) throw Error('Fixture permission revoked');
    },
    queueLimits,
  };
  const services: PerceptionService[] = [];
  const make = (override: Partial<typeof options> = {}) => {
    const service = new PerceptionService(store, { ...options, ...override });
    services.push(service);
    return service;
  };
  let service = make();
  const app = Fastify();
  registerPerceptionRoutes(
    app,
    service,
    (request) =>
      ({
        id: String((request as { headers: Record<string, string> }).headers['x-owner'] || 'alice'),
      }) as User,
  );
  const post = async (owner: string, id: string, extra = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/perception',
      headers: { 'x-owner': owner },
      payload: { ...input(owner, id), ...extra },
    });
  const release = (key: string) => {
    const call = calls.find((call) => call.key === key && !call.finished);
    assert(call, 'Expected an actual held native request: ' + key);
    call.response.setHeader('content-type', 'application/json');
    call.response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                summary: 'Actual local fixture image received',
                observations: [
                  { evidenceId: 'actual-frame', text: 'Bound image bytes received', confidence: 1 },
                ],
                unknowns: [],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 9, total_tokens: 16 },
      }),
    );
  };
  const count = (key: string) => calls.filter((call) => call.key === key).length;
  t.after(async () => {
    await Promise.allSettled(services.map((service) => service.close()));
    await app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    store,
    service,
    app,
    post,
    release,
    count,
    calls,
    permissions,
    options,
    make,
    bounds: () => ({ maxActive, maxOwner }),
    reopen: () => {
      service = make();
      return service;
    },
  };
}

test('real API accepts the third owner request as durable 202 queued and submits it once after a slot is released', async (t) => {
  const f = await fixture(t);
  const a = (await f.post('alice', 'a')).json(),
    b = (await f.post('alice', 'b')).json();
  await until(() => f.calls.length === 2, 'Two native slots should be occupied');
  const response = await f.post('alice', 'c');
  assert.equal(response.statusCode, 202);
  const c = response.json();
  assert.equal(c.status, 'queued');
  assert.equal(c.queueProtocol, perceptionQueueProtocol);
  assert.equal(c.nativeSubmission, 'not_started');
  assert.equal(f.count('alice/c'), 0);
  assert.equal(f.store.get('perception-request', c.id, 'alice'), undefined);
  assert.equal(c.usageId, undefined);
  const originalInput = JSON.stringify(f.store.get('perception-input', c.id, 'alice'));
  const duplicate = await f.post('alice', 'c');
  assert.equal(duplicate.statusCode, 202);
  assert.equal(duplicate.json().id, c.id);
  assert.equal((await f.post('alice', 'c', { question: 'Changed bytes' })).statusCode, 409);
  f.release('alice/a');
  await until(
    () => f.count('alice/c') === 1,
    'Queued third request should acquire the released slot',
  );
  f.release('alice/c');
  f.release('alice/b');
  await until(
    () => f.service.get('alice', c.id).status === 'completed',
    'Third job should complete',
  );
  assert.equal(f.service.get('alice', a.id).status, 'completed');
  assert.equal(f.service.get('alice', b.id).status, 'completed');
  assert.equal(f.service.get('alice', c.id).nativeSubmission, undefined);
  assert.equal(JSON.stringify(f.store.get('perception-input', c.id, 'alice')), originalInput);
  assert.equal(f.count('alice/c'), 1);
  assert.deepEqual(f.bounds(), { maxActive: 2, maxOwner: 2 });
  assert(f.calls.every((call) => call.model === 'doubao-seed-evolving'));
});

test('global four and owner two remain native limits; FIFO skips a saturated owner without starving another owner', async (t) => {
  const f = await fixture(t);
  for (const owner of ['alice', 'bob']) for (const id of ['a', 'b']) await f.post(owner, id);
  await until(() => f.calls.length === 4, 'Global slots should fill');
  await f.post('alice', 'c');
  await f.post('bob', 'c');
  await f.post('charlie', 'a');
  assert.equal(f.calls.length, 4);
  f.release('bob/a');
  await until(() => f.count('bob/c') === 1, 'Earliest eligible owner should dispatch');
  assert.equal(f.count('alice/c'), 0);
  assert.equal(f.count('charlie/a'), 0);
  f.release('alice/a');
  await until(() => f.count('alice/c') === 1, 'Oldest owner waiting job should not starve');
  f.release('bob/b');
  await until(
    () => f.count('charlie/a') === 1,
    'Another owner should receive the next global slot',
  );
  assert.deepEqual(f.bounds(), { maxActive: 4, maxOwner: 2 });
});

test('queue full is typed not_started only for the exact uncommitted request; prior and conflicting IDs are not relabelled', async (t) => {
  const f = await fixture(t, { owner: 1, global: 2 });
  for (const owner of ['alice', 'bob']) for (const id of ['a', 'b']) await f.post(owner, id);
  await until(() => f.calls.length === 4, 'Global slots should fill');
  const queued = (await f.post('alice', 'c')).json();
  const fullOwner = await f.post('alice', 'd');
  assert.equal(fullOwner.statusCode, 429);
  assert.deepEqual(
    { ...fullOwner.json<Record<string, unknown>>(), error: undefined },
    {
      error: undefined,
      outcome: 'not_started',
      code: 'PERCEPTION_QUEUE_FULL',
      requestId: 'd',
      inputSha256: digest({ ...perceptionInput.parse(input('alice', 'd')), requestId: undefined }),
    },
  );
  assert.throws(
    () => f.service.byRequest('alice', { requestId: 'd', projectId: 'project' }),
    /不存在/,
  );
  await f.post('bob', 'c');
  const fullGlobal = await f.post('charlie', 'a');
  assert.equal(fullGlobal.statusCode, 429);
  assert.equal(fullGlobal.json().outcome, 'not_started');
  assert.equal((await f.post('alice', 'c')).json().id, queued.id);
  const conflict = await f.post('alice', 'c', { question: 'Different semantic request' });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().outcome, undefined);
  assert.equal(f.calls.length, 4);
});

test('production defaults bound waiting to eight per owner and thirty-two globally without increasing native concurrency', async (t) => {
  const f = await fixture(t);
  for (const owner of ['alice', 'bob']) for (const id of ['a', 'b']) await f.post(owner, id);
  await until(() => f.calls.length === 4, 'Global native slots should fill');
  for (const owner of ['alice', 'bob', 'charlie', 'dana'])
    for (let i = 0; i < 8; i++) {
      const response = await f.post(owner, 'waiting-' + i);
      assert.equal(response.statusCode, 202);
      assert.equal(response.json().status, 'queued');
      assert.equal(response.json().nativeSubmission, 'not_started');
    }
  const ownerFull = await f.post('alice', 'ninth-waiting');
  assert.equal(ownerFull.statusCode, 429);
  assert.equal(ownerFull.json().code, 'PERCEPTION_QUEUE_FULL');
  f.permissions.add('erin');
  const globalFull = await f.post('erin', 'thirty-third-waiting');
  assert.equal(globalFull.statusCode, 429);
  assert.equal(globalFull.json().outcome, 'not_started');
  assert.equal(globalFull.json().requestId, 'thirty-third-waiting');
  assert.equal(
    f.store.list<any>('perception-job').filter((job) => job.status === 'queued').length,
    32,
  );
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.bounds(), { maxActive: 4, maxOwner: 2 });
});

test('close starts no waiting work; normal restart resumes only the proven queue and retains old unknown request/usage bytes', async (t) => {
  const f = await fixture(t);
  await f.post('alice', 'a');
  await f.post('alice', 'b');
  await until(() => f.calls.length === 2, 'Active requests should begin');
  const c = (await f.post('alice', 'c')).json();
  const inputBefore = JSON.stringify(f.store.get('perception-input', c.id, 'alice')),
    queueBefore = JSON.stringify(f.store.get('perception-queue', c.id, 'alice'));
  await f.service.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.calls.length, 2);
  assert.equal(f.service.get('alice', c.id).status, 'queued');
  assert.equal(f.service.get('alice', c.id).nativeSubmission, 'not_started');
  const originals = ['perception-request', 'perception-response', 'usage'].map((kind) =>
    JSON.stringify(f.store.list(kind)),
  );
  const resumed = f.reopen();
  await until(() => f.count('alice/c') === 1, 'Proven waiting request should resume once');
  f.release('alice/c');
  await until(
    () => resumed.get('alice', c.id).status === 'completed',
    'Recovered request should complete',
  );
  assert.equal(JSON.stringify(f.store.get('perception-input', c.id, 'alice')), inputBefore);
  assert.equal(JSON.stringify(f.store.get('perception-queue', c.id, 'alice')), queueBefore);
  for (const [i, kind] of ['perception-request', 'perception-response', 'usage'].entries()) {
    const old = JSON.parse(originals[i]!);
    for (const row of old) assert.deepEqual(f.store.get(kind, row.id), row);
  }
  assert.equal(f.count('alice/a'), 1);
  assert.equal(f.count('alice/b'), 1);
  assert.equal(f.count('alice/c'), 1);
});

test('explicit owner cancellation is a durable failed/not_started waiting terminal; running, unknown and other-owner requests are not cancelled', async (t) => {
  const f = await fixture(t);
  const a = (await f.post('alice', 'a')).json();
  await f.post('alice', 'b');
  await until(() => f.calls.length === 2, 'Native slots should fill');
  const c = (await f.post('alice', 'c')).json();
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/perception/' + c.id + '/cancel',
        headers: { 'x-owner': 'bob' },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await f.app.inject({ method: 'POST', url: '/api/perception/' + a.id + '/cancel' })).statusCode,
    409,
  );
  const cancelled = await f.app.inject({
    method: 'POST',
    url: '/api/perception/' + c.id + '/cancel',
  });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().status, 'failed');
  assert.equal(cancelled.json().queueProtocol, perceptionQueueProtocol);
  assert.equal(cancelled.json().nativeSubmission, 'not_started');
  const original = JSON.stringify(f.store.get('perception-job', c.id, 'alice'));
  await f.service.close();
  const resumed = f.reopen();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.count('alice/c'), 0);
  assert.equal(resumed.get('alice', c.id).status, 'failed');
  assert.equal(JSON.stringify(f.store.get('perception-job', c.id, 'alice')), original);
  assert.throws(() => resumed.cancel('alice', a.id), /未知请求/);
});

for (const change of [
  'permission',
  'model',
  'revision',
  'disabled',
  'endpoint',
  'input',
  'missing-input',
  'request',
  'response',
  'output',
  'usage',
  'legacy',
] as const)
  test(`restart refuses ${change} drift instead of dispatching or relabelling a native/legacy obligation`, async (t) => {
    const f = await fixture(t);
    await f.post('alice', 'a');
    await f.post('alice', 'b');
    await until(() => f.calls.length === 2, 'Native slots should fill');
    const c = (await f.post('alice', 'c')).json();
    await f.service.close();
    const original = f.store.get<any>('perception-job', c.id, 'alice');
    if (change === 'permission') f.permissions.delete('alice');
    if (['model', 'revision', 'disabled'].includes(change)) {
      const config = f.store.get<any>('config', 'vision-model');
      f.store.put('config', 'system', {
        ...config,
        ...(change === 'model'
          ? { modelId: 'another-model' }
          : change === 'revision'
            ? { revision: 1 }
            : { enabled: false }),
      });
    }
    if (change === 'input') {
      const row = f.store.get<any>('perception-input', c.id, 'alice');
      f.store.put('perception-input', 'alice', {
        ...row,
        input: { ...row.input, question: 'Tampered input' },
      });
    }
    if (change === 'missing-input') f.store.remove('perception-input', c.id, 'alice');
    if (['request', 'response', 'output'].includes(change))
      f.store.put('perception-' + change, 'alice', {
        id: c.id,
        text: 'Original native evidence must remain',
      });
    if (change === 'usage')
      f.store.put('usage', 'system', {
        id: 'orphan-native-usage',
        perceptionJobId: c.id,
        status: 'unknown',
      });
    if (change === 'legacy')
      f.store.put('perception-job', 'alice', {
        ...original,
        queueProtocol: undefined,
        nativeSubmission: undefined,
      });
    const preserved = [
      'perception-request',
      'perception-response',
      'perception-output',
      'usage',
    ].map((kind) => JSON.stringify(f.store.list(kind)));
    const resumed = f.make(change === 'endpoint' ? { arkBase: 'http://127.0.0.1:1/changed' } : {});
    await until(
      () => resumed.get('alice', c.id).status !== 'queued',
      'Invalid queue must settle without native dispatch',
    );
    assert.equal(f.count('alice/c'), 0);
    const job = resumed.get('alice', c.id);
    if (['permission', 'model', 'revision', 'disabled', 'endpoint'].includes(change)) {
      assert.equal(job.status, 'failed');
      assert.equal(job.nativeSubmission, 'not_started');
    } else {
      assert.equal(job.nativeSubmission, undefined);
      assert.equal(
        job.status,
        ['request', 'response', 'output', 'usage'].includes(change) ? 'unknown' : 'interrupted',
      );
    }
    for (const [i, kind] of [
      'perception-request',
      'perception-response',
      'perception-output',
      'usage',
    ].entries())
      assert.equal(JSON.stringify(f.store.list(kind)), preserved[i]);
  });

test('two restart schedulers cannot claim or POST the same durable waiting request twice', async (t) => {
  const f = await fixture(t);
  await f.post('alice', 'a');
  await f.post('alice', 'b');
  await until(() => f.calls.length === 2, 'Native slots should fill');
  const c = (await f.post('alice', 'c')).json();
  await f.service.close();
  const one = f.make(),
    two = f.make();
  await until(() => f.count('alice/c') === 1, 'One scheduler should claim the waiting request');
  f.release('alice/c');
  await until(
    () => one.get('alice', c.id).status === 'completed',
    'Only one native response should complete',
  );
  assert.equal(two.get('alice', c.id).status, 'completed');
  assert.equal(f.count('alice/c'), 1);
});

for (const change of ['permission', 'revision'] as const)
  test(`dispatch rechecks fresh ${change} after waiting, without a restart or any native submission`, async (t) => {
    const f = await fixture(t);
    await f.post('alice', 'a');
    await f.post('alice', 'b');
    await until(() => f.calls.length === 2, 'Native slots should fill');
    const c = (await f.post('alice', 'c')).json();
    if (change === 'permission') f.permissions.delete('alice');
    else {
      const model = f.store.get<any>('config', 'vision-model');
      f.store.put('config', 'system', { ...model, revision: 1 });
    }
    f.release('alice/a');
    await until(
      () => f.service.get('alice', c.id).status === 'failed',
      'Waiting must not retain stale permission or route',
    );
    const stopped = f.service.get('alice', c.id);
    assert.equal(stopped.nativeSubmission, 'not_started');
    assert.equal(stopped.queueProtocol, perceptionQueueProtocol);
    assert.equal(stopped.usageId, undefined);
    assert.equal(f.store.get('perception-request', c.id, 'alice'), undefined);
    assert.equal(f.count('alice/c'), 0);
  });
