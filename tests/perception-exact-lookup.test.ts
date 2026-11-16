import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import type { User } from '../packages/shared/types.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const headers = (token: string) => ({ authorization: 'Bearer ' + token });
const url = (query: Record<string, string>) =>
  '/api/perception/by-request?' + new URLSearchParams(query);
const query = {
  requestId: 'image-observation:' + 'a'.repeat(64),
  projectId: 'project-fixture',
  sessionId: 'session-fixture',
  runId: 'run-fixture',
};
const job = (owner: string, fields: Partial<PerceptionJob> = {}) => ({
  id: randomUUID(),
  ownerId: owner,
  key: 'PRIVATE_IDEMPOTENCY_KEY',
  ...query,
  purpose: 'vision' as const,
  status: 'completed' as const,
  model: 'offline-fixture',
  createdAt: '2026-11-04T00:00:00.000Z',
  updatedAt: '2026-11-04T00:00:00.000Z',
  inputSha256: sha('original input bytes'),
  sourceVersion: sha('original project version, not current acceptance'),
  referenceVersion: sha('original reference version'),
  outputSha256: sha('original provider response'),
  inputManifest: [],
  result: { summary: 'Original completed observation', observations: [], unknowns: [] },
  ...fields,
});

async function fixture(
  run: (value: {
    api: Awaited<ReturnType<typeof createApi>>;
    owner: string;
    token: string;
    deviceToken: string;
    snapshot: () => string;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-perception-exact-'));
  const api = await createApi({ dataDir: dir, demo: true });
  const originalFetch = globalThis.fetch;
  let providerRequests = 0;
  globalThis.fetch = async () => {
    providerRequests++;
    throw Error('No network/provider request is permitted in a receipt query');
  };
  try {
    const login = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
    assert.equal(login.statusCode, 200);
    const { user, token } = login.json<{ user: User; token: string }>();
    const device = await api.app.inject({
      method: 'POST',
      url: '/api/auth/device',
      headers: headers(token),
      payload: { deviceId: randomUUID(), label: 'Offline receipt lookup fixture' },
    });
    assert.equal(device.statusCode, 200);
    const snapshot = () =>
      sha(
        JSON.stringify(
          api.store.db
            .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
            .all()
            .map((row) => ({ ...row, data: sha(String(row.data)) })),
        ),
      );
    await run({ api, owner: user.id, token, deviceToken: device.json().token, snapshot });
    assert.equal(providerRequests, 0, 'lookup must never invoke any provider or remote service');
  } finally {
    globalThis.fetch = originalFetch;
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('an authenticated exact lookup recovers an old terminal receipt beyond the UI last80 without changing UI retention or original evidence', async () => {
  await fixture(async ({ api, owner, deviceToken, snapshot }) => {
    const oldest = job(owner);
    api.store.put('perception-job', owner, oldest);
    const waiting = job(owner, { requestId: 'old-unknown', status: 'unknown', result: undefined });
    api.store.put('perception-job', owner, waiting);
    for (let i = 0; i < 82; i++)
      api.store.put('perception-job', owner, job(owner, { requestId: 'newer-' + i }));
    const before = snapshot();
    const list = await api.app.inject({
      url: '/api/perception?' + new URLSearchParams({ projectId: query.projectId }),
      headers: headers(deviceToken),
    });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().length, 81, '80 retained jobs plus the older unknown receipt');
    assert(!list.json<PerceptionJob[]>().some((v) => v.id === oldest.id));
    assert(list.json<PerceptionJob[]>().some((v) => v.id === waiting.id));
    const response = await api.app.inject({ url: url(query), headers: headers(deviceToken) });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(response.json(), api.perception.get(owner, oldest.id));
    assert.equal(response.json().sourceVersion, oldest.sourceVersion);
    assert.equal(response.json().outputSha256, oldest.outputSha256);
    assert(!('ownerId' in response.json()));
    assert(!('key' in response.json()));
    assert(!response.body.includes('PRIVATE_IDEMPOTENCY_KEY'));
    assert.equal(snapshot(), before, 'read routes cannot update jobs, raw archives, usage or auth');
  });
});

test('exact lookup is owner scoped and all supplied project/session/run identifiers must match; foreign existence is indistinguishable from missing', async () => {
  await fixture(async ({ api, owner, token, snapshot }) => {
    const mine = job(owner),
      foreignOwner = randomUUID();
    api.store.put('perception-job', owner, mine);
    api.store.put(
      'perception-job',
      foreignOwner,
      job(foreignOwner, {
        requestId: 'foreign-only',
        result: { summary: 'OTHER_OWNER_SECRET_CANARY', observations: [], unknowns: [] },
      }),
    );
    const before = snapshot();
    assert.equal((await api.app.inject({ url: url(query) })).statusCode, 401);
    const misses = [
      { ...query, requestId: 'never-submitted' },
      { ...query, requestId: 'foreign-only' },
      { ...query, projectId: 'other-project' },
      { ...query, sessionId: 'other-session' },
      { ...query, runId: 'other-run' },
    ];
    const bodies: string[] = [];
    for (const value of misses) {
      const response = await api.app.inject({ url: url(value), headers: headers(token) });
      assert.equal(response.statusCode, 404);
      assert(!response.body.includes('OTHER_OWNER_SECRET_CANARY'));
      assert(!response.body.includes(mine.id));
      bodies.push(response.body);
    }
    assert(bodies.every((v) => v === bodies[0]));
    assert.equal(snapshot(), before, 'missing is never submitted or inferred as completed');
  });
});

test('ambiguous same-owner matches are refused until known scope makes the original receipt unique; legacy scope is not invented', async () => {
  await fixture(async ({ api, owner, token, snapshot }) => {
    const first = job(owner),
      otherSession = job(owner, { sessionId: 'another-session', runId: 'another-run' });
    api.store.put('perception-job', owner, first);
    api.store.put('perception-job', owner, otherSession);
    const legacy = job(owner, {
      requestId: 'legacy-no-session',
      sessionId: undefined,
      runId: undefined,
    });
    api.store.put('perception-job', owner, legacy);
    const before = snapshot();
    const ambiguous = await api.app.inject({
      url: url({ requestId: query.requestId, projectId: query.projectId }),
      headers: headers(token),
    });
    assert.equal(ambiguous.statusCode, 409);
    assert(!ambiguous.body.includes(first.id));
    const exact = await api.app.inject({ url: url(query), headers: headers(token) });
    assert.equal(exact.statusCode, 200);
    assert.equal(exact.json().id, first.id);
    assert.equal(snapshot(), before);
    api.store.put('perception-job', owner, job(owner));
    const duplicateBefore = snapshot();
    assert.equal(
      (await api.app.inject({ url: url(query), headers: headers(token) })).statusCode,
      409,
      'duplicate exact identities are not resolved by recency or a successful status',
    );
    assert.equal(snapshot(), duplicateBefore);
    const legacyResponse = await api.app.inject({
      url: url({ requestId: legacy.requestId, projectId: legacy.projectId }),
      headers: headers(token),
    });
    assert.equal(legacyResponse.statusCode, 200);
    assert.equal(legacyResponse.json().id, legacy.id);
    assert(!('sessionId' in legacyResponse.json()));
    assert.equal(
      (
        await api.app.inject({
          url: url({
            requestId: legacy.requestId,
            projectId: legacy.projectId,
            sessionId: 'guess',
          }),
          headers: headers(token),
        })
      ).statusCode,
      404,
    );
    assert.equal(snapshot(), duplicateBefore);
  });
});

test('queued/running/unknown/interrupted/failed receipts retain their original status and original source; only missing requests return404', async () => {
  await fixture(async ({ api, owner, deviceToken, snapshot }) => {
    for (const status of ['queued', 'running', 'unknown', 'interrupted', 'failed'] as const)
      api.store.put(
        'perception-job',
        owner,
        job(owner, { status, requestId: 'exact-' + status, result: undefined }),
      );
    const before = snapshot();
    for (const status of ['queued', 'running', 'unknown', 'interrupted', 'failed']) {
      const response = await api.app.inject({
        url: url({ ...query, requestId: 'exact-' + status }),
        headers: headers(deviceToken),
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().status, status);
      assert(!('visualScore' in response.json()));
      assert(!('result' in response.json()));
    }
    assert.equal(snapshot(), before, 'lookup does not perform startup recovery or validation');
  });
});

test('lookup validates exact bounded input, rejects duplicate/unknown query fields, and never trims or guesses a request identity', async () => {
  await fixture(async ({ api, owner, token, snapshot }) => {
    const exactId = '  exact:' + 'a'.repeat(172);
    assert.equal(exactId.length, 180);
    api.store.put('perception-job', owner, job(owner, { requestId: exactId }));
    const before = snapshot();
    const malformed = [
      url({ projectId: query.projectId }),
      url({ requestId: query.requestId }),
      url({ ...query, requestId: '' }),
      url({ ...query, requestId: ' '.repeat(3) }),
      url({ ...query, requestId: 'x'.repeat(181) }),
      url({ ...query, projectId: 'x'.repeat(129) }),
      url({ ...query, sessionId: '' }),
      url({ ...query, runId: 'x'.repeat(129) }),
      url({ ...query, requestId: 'bad\u0000request' }),
      url({ ...query, sessionId: 'bad\nvalue' }),
      url({ ...query, ownerId: 'FOREIGN_OWNER_QUERY_CANARY' }),
      url({ ...query, wait: '25' }),
      url(query) + '&requestId=another',
    ];
    for (const value of malformed) {
      const response = await api.app.inject({ url: value, headers: headers(token) });
      assert.equal(response.statusCode, 400, value);
      assert(!response.body.includes('FOREIGN_OWNER_QUERY_CANARY'));
    }
    const exact = await api.app.inject({
      url: url({ ...query, requestId: exactId }),
      headers: headers(token),
    });
    assert.equal(exact.statusCode, 200);
    assert.equal(exact.json().requestId, exactId);
    assert.equal(
      (
        await api.app.inject({
          url: url({ ...query, requestId: exactId.trim() }),
          headers: headers(token),
        })
      ).statusCode,
      404,
    );
    assert.equal(snapshot(), before);
  });
});
