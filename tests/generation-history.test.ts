import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import type { GenerationJob } from '../packages/shared/types.ts';
import type { GenerationHistoryPage } from '../packages/shared/generation-history.ts';
import { allGenerationHistory } from '../apps/agent/generation-history.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-generation-history-'));
  let mediaPosts = 0;
  const options = { dataDir: dir, demo: true, generationPollMs: 60000 };
  let api = await createApi(options);
  const count = () =>
    api.app.addHook('onRequest', (req, _reply, done) => {
      if (req.method === 'POST' && req.url.startsWith('/api/generations')) mediaPosts++;
      done();
    });
  count();
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const second = (
    await api.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'History second owner',
        email: 'history-' + randomUUID() + '@example.test',
        password: 'private-fixture-password-not-real',
      },
    })
  ).json();
  const headers = { authorization: 'Bearer ' + login.token };
  const otherHeaders = { authorization: 'Bearer ' + second.token };
  const projectId = randomUUID(),
    sessionId = randomUUID(),
    secondSessionId = randomUUID();
  t.after(async () => {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const seed = (overrides: Partial<GenerationJob> & { ownerId?: string } = {}) => {
    const ownerId = overrides.ownerId ?? login.user.id;
    const args = {
      requestId: randomUUID() + ':original-submit',
      projectId,
      sessionId,
      kind: 'image',
      name: 'Historical character',
      prompt: 'PRIVATE_PROMPT_NOT_IN_HISTORY',
      duration: 4,
      ratio: '1:1',
    };
    const row = {
      id: randomUUID(),
      projectId: args.projectId,
      sessionId: args.sessionId,
      kind: args.kind,
      name: args.name,
      requestId: args.requestId,
      ownerId,
      model: 'fixture-only-no-model-call',
      status: 'completed',
      createdAt: '2026-11-04T00:00:00.000Z',
      updatedAt: '2026-11-04T00:00:00.000Z',
      input: args,
      inputHash: hash(JSON.stringify(args)),
      assetId: randomUUID(),
      sourceUrl: 'https://private.invalid/source?Signature=PRIVATE_SOURCE_URL',
      ...overrides,
    };
    return api.store.put('generation', ownerId, row) as unknown as GenerationJob & {
      ownerId: string;
    };
  };
  const get = async (path: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const response = await api.app.inject({ method: 'GET', url: path, headers });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  return {
    dir,
    get api() {
      return api;
    },
    get mediaPosts() {
      return mediaPosts;
    },
    login,
    second,
    headers,
    otherHeaders,
    projectId,
    sessionId,
    secondSessionId,
    seed,
    get,
    async reopen() {
      await api.app.close();
      api = await createApi(options);
      count();
    },
  };
}
const query = (projectId: string, values: Record<string, string | number | undefined> = {}) => {
  const q = new URLSearchParams({ projectId });
  for (const [key, value] of Object.entries(values))
    if (value !== undefined) q.set(key, String(value));
  return '/api/generations/history?' + q;
};

test('real owner/project history finds more than 50 terminal jobs and preserves optional session/kind filters without a submit', async (t) => {
  const f = await fixture(t);
  const expected = Array.from({ length: 157 }, (_, i) =>
    f.seed({
      kind: i % 2 ? 'image' : 'video',
      sessionId: i % 3 ? f.sessionId : f.secondSessionId,
      status: i % 7 ? 'completed' : 'failed',
    }),
  );
  f.seed({ projectId: randomUUID() });
  const foreign = f.seed({ ownerId: f.second.user.id, projectId: f.projectId });
  const legacy = await f.api.app.inject({
    method: 'GET',
    url: '/api/generations',
    headers: f.headers,
  });
  assert.equal(legacy.json<GenerationJob[]>().length, 50);
  const originalRows = JSON.stringify(f.api.store.list('generation'));
  const jobs = await allGenerationHistory({ projectId: f.projectId, get: f.get });
  assert.deepEqual(
    jobs.map((job) => job.id),
    expected.map((job) => job.id).reverse(),
  );
  assert.ok(jobs.some((job) => job.id === expected[0].id));
  assert.ok(jobs.every((job) => job.id !== foreign.id));
  const selected = await allGenerationHistory({
    projectId: f.projectId,
    sessionId: f.sessionId,
    kind: 'video',
    get: f.get,
  });
  assert.deepEqual(
    selected.map((job) => job.id),
    expected
      .filter((job) => job.sessionId === f.sessionId && job.kind === 'video')
      .map((job) => job.id)
      .reverse(),
  );
  assert.equal(JSON.stringify(f.api.store.list('generation')), originalRows);
  assert.equal(f.mediaPosts, 0);
  assert.equal(f.api.store.list('usage').length, 0);
  assert.doesNotMatch(
    JSON.stringify(jobs),
    /PRIVATE_PROMPT_NOT_IN_HISTORY|PRIVATE_SOURCE_URL|inputHash|assetId|ownerId/u,
  );
});

test('rowid snapshot excludes new inserts, retains updates at original positions, and cursors survive API/Store reopen', async (t) => {
  const f = await fixture(t);
  const rows = Array.from({ length: 31 }, (_, i) =>
    f.seed({ status: i === 0 ? 'running' : 'completed' }),
  );
  const first = (await f.get(query(f.projectId, { limit: 7 }))) as GenerationHistoryPage;
  assert.equal(first.items.length, 7);
  assert.equal(first.complete, false);
  const newRow = f.seed();
  const oldStored = f.api.store.get<{ id: string; status: string; updatedAt: string }>(
    'generation',
    rows[0].id,
    f.login.user.id,
  )!;
  const originalRowid = f.api.store.db
    .prepare('SELECT rowid FROM records WHERE kind=? AND id=?')
    .get('generation', rows[0].id) as { rowid: number };
  f.api.store.put('generation', f.login.user.id, {
    ...oldStored,
    status: 'completed',
    updatedAt: '2026-11-04T01:00:00.000Z',
  });
  assert.deepEqual(
    f.api.store.db
      .prepare('SELECT rowid FROM records WHERE kind=? AND id=?')
      .get('generation', rows[0].id),
    originalRowid,
  );
  const oldKey = await readFile(join(f.dir, 'generation-history-cursor.key'));
  await f.reopen();
  assert.deepEqual(await readFile(join(f.dir, 'generation-history-cursor.key')), oldKey);
  const ids = first.items.map((job) => job.id);
  let cursor = first.nextCursor;
  let observedUpdated = false;
  while (cursor) {
    const page = (await f.get(query(f.projectId, { limit: 5, cursor }))) as GenerationHistoryPage;
    assert.equal(page.snapshotRowid, first.snapshotRowid);
    ids.push(...page.items.map((job) => job.id));
    observedUpdated ||= page.items.some(
      (job) => job.id === rows[0].id && job.status === 'completed',
    );
    cursor = page.nextCursor;
  }
  assert.deepEqual(ids, rows.map((row) => row.id).reverse());
  assert.equal(new Set(ids).size, rows.length);
  assert.ok(!ids.includes(newRow.id));
  assert.equal(observedUpdated, true);
  assert.equal(
    (await allGenerationHistory({ projectId: f.projectId, get: f.get })).length,
    rows.length + 1,
  );
  assert.equal(f.mediaPosts, 0);
});

test('authenticated signed cursors cannot cross owners/projects/session/kind or accept altered bounds and malformed inputs', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) f.seed();
  const first = (await f.get(
    query(f.projectId, { limit: 1, sessionId: f.sessionId, kind: 'image' }),
  )) as GenerationHistoryPage;
  assert.ok(first.nextCursor);
  const cursor = first.nextCursor!;
  for (const values of [
    { projectId: randomUUID(), sessionId: f.sessionId, kind: 'image' },
    { projectId: f.projectId, sessionId: f.secondSessionId, kind: 'image' },
    { projectId: f.projectId, sessionId: f.sessionId, kind: 'video' },
    { projectId: f.projectId },
  ]) {
    const response = await f.api.app.inject({
      method: 'GET',
      url: query(values.projectId, { ...values, cursor }),
      headers: f.headers,
    });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.equal(
    (
      await f.api.app.inject({
        method: 'GET',
        url: query(f.projectId, { cursor, sessionId: f.sessionId, kind: 'image' }),
        headers: f.otherHeaders,
      })
    ).statusCode,
    400,
  );
  const [body, signature] = cursor.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString());
  const fixtureKey = await readFile(join(f.dir, 'generation-history-cursor.key'));
  const signed = (value: unknown) => {
    const body = Buffer.from(JSON.stringify(value)).toString('base64url');
    return body + '.' + createHmac('sha256', fixtureKey).update(body).digest('hex');
  };
  for (const invalid of [
    'not-base64',
    '{}',
    cursor + '.extra',
    body + '.' + '0'.repeat(64),
    Buffer.from(JSON.stringify({ ...decoded, snapshot: decoded.snapshot + 100 })).toString(
      'base64url',
    ) +
      '.' +
      signature,
    Buffer.from(JSON.stringify(decoded)).toString('base64url'),
    signed({ ...decoded, before: 0 }),
    signed({ ...decoded, before: decoded.snapshot + 1 }),
    signed({ ...decoded, snapshot: -1 }),
    signed({ ...decoded, unrecognized: true }),
  ]) {
    const response = await f.api.app.inject({
      method: 'GET',
      url: query(f.projectId, { cursor: invalid, sessionId: f.sessionId, kind: 'image' }),
      headers: f.headers,
    });
    assert.equal(response.statusCode, 400, response.body);
  }
  for (const values of [
    { limit: 0 },
    { limit: 101 },
    { limit: 'NaN' },
    { limit: 1.5 },
    { kind: 'music' },
    { sessionId: 'not-uuid' },
    { ownerId: f.second.user.id },
  ])
    assert.equal(
      (
        await f.api.app.inject({
          method: 'GET',
          url: query(f.projectId, values),
          headers: f.headers,
        })
      ).statusCode,
      400,
    );
  assert.equal(
    (await f.api.app.inject({ method: 'GET', url: query(f.projectId) })).statusCode,
    401,
  );
  const empty = (await f.get(query(randomUUID()))) as GenerationHistoryPage;
  assert.equal(empty.complete, true);
  assert.equal(empty.nextCursor, null);
  assert.deepEqual(empty.items, []);
  assert.equal(f.mediaPosts, 0);
});

test('exact request lookup reads an original receipt outside the UI window, rejects ambiguous/foreign rows and never resubmits', async (t) => {
  const f = await fixture(t);
  const original = f.seed({
    requestId: randomUUID() + ':same-original-request',
    status: 'unknown',
    upstreamTaskId: 'original-provider-task',
  });
  for (let i = 0; i < 83; i++) f.seed();
  const sameForeignRequest = f.seed({
    ownerId: f.second.user.id,
    requestId: original.requestId,
    status: 'failed',
  });
  const path = '/api/generations/by-request/' + encodeURIComponent(original.requestId);
  const snapshot = JSON.stringify(f.api.store.list('generation'));
  const receipt = await f.api.app.inject({ method: 'GET', url: path, headers: f.headers });
  assert.equal(receipt.statusCode, 200, receipt.body);
  assert.equal(receipt.json<GenerationJob>().id, original.id);
  assert.equal(receipt.json<GenerationJob>().status, 'unknown');
  assert.equal(receipt.json<GenerationJob>().upstreamTaskId, 'original-provider-task');
  const foreign = await f.api.app.inject({ method: 'GET', url: path, headers: f.otherHeaders });
  assert.equal(foreign.statusCode, 200);
  assert.equal(foreign.json<GenerationJob>().id, sameForeignRequest.id);
  const missing = await f.api.app.inject({
    method: 'GET',
    url: '/api/generations/by-request/' + randomUUID(),
    headers: f.headers,
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(
    (
      await f.api.app.inject({
        method: 'GET',
        url: '/api/generations/by-request/' + encodeURIComponent('bad/request'),
        headers: f.headers,
      })
    ).statusCode,
    400,
  );
  assert.equal(JSON.stringify(f.api.store.list('generation')), snapshot);
  f.seed({ requestId: original.requestId, projectId: randomUUID() });
  assert.equal(
    (await f.api.app.inject({ method: 'GET', url: path, headers: f.headers })).statusCode,
    409,
  );
  assert.equal(f.mediaPosts, 0);
  assert.equal(f.api.store.list('usage').length, 0);
});

test('canonical database identity mismatch is rejected instead of returning duplicate/foreign-looking IDs', async (t) => {
  const f = await fixture(t);
  const job = f.seed();
  const raw = f.api.store.get<Record<string, unknown>>('generation', job.id, f.login.user.id)!;
  f.api.store.db
    .prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
    .run(JSON.stringify({ ...raw, id: randomUUID() }), 'generation', job.id, f.login.user.id);
  assert.equal(
    (await f.api.app.inject({ method: 'GET', url: query(f.projectId), headers: f.headers }))
      .statusCode,
    409,
  );
  assert.equal(
    (
      await f.api.app.inject({
        method: 'GET',
        url: '/api/generations/by-request/' + encodeURIComponent(job.requestId),
        headers: f.headers,
      })
    ).statusCode,
    409,
  );
  assert.equal(f.mediaPosts, 0);
});
