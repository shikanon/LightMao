import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { allGenerationHistory } from '../apps/agent/generation-history.ts';
import type { GenerationJob } from '../packages/shared/types.ts';

test('real device credential may GET the exact original generation request and complete history, while foreign and unrelated nested routes remain denied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-generation-device-'));
  const api = await createApi({ dataDir: dir, demo: true, generationPollMs: 60000 });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const other = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Other owner',
          email: randomUUID() + '@example.test',
          password: 'private-fixture-not-a-real-password',
        },
      })
    ).json();
    const granted = await api.app.inject({
      method: 'POST',
      url: '/api/auth/device',
      headers: { authorization: 'Bearer ' + login.token },
      payload: { deviceId: randomUUID(), label: 'Generation history fixture device' },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    const device = granted.json();
    const tokenId = createHash('sha256').update(device.token).digest('hex');
    assert.equal(api.store.get<{ kind: string }>('token', tokenId, 'system')?.kind, 'device');
    const headers = { authorization: 'Bearer ' + device.token };
    const projectId = randomUUID(),
      sessionId = randomUUID();
    const seed = (ownerId: string, requestId = randomUUID() + ':original-model-call') =>
      api.store.put('generation', ownerId, {
        id: randomUUID(),
        ownerId,
        projectId,
        sessionId,
        requestId,
        kind: 'image',
        name: 'Original old character',
        model: 'fixture-not-invoked',
        status: 'completed',
        createdAt: '2026-11-04T00:00:00.000Z',
        updatedAt: '2026-11-04T00:00:00.000Z',
        upstreamTaskId: 'original-provider-id',
        input: { prompt: 'PRIVATE_PROMPT_MUST_NOT_ESCAPE' },
        inputHash: 'private-input-fingerprint',
        assetId: randomUUID(),
      });
    const old = seed(login.user.id);
    for (let i = 0; i < 74; i++) seed(login.user.id);
    const foreign = seed(other.user.id);
    const generationBefore = JSON.stringify(api.store.list('generation'));
    const usageBefore = JSON.stringify(api.store.list('usage'));
    const exact = '/api/generations/by-request/' + encodeURIComponent(old.requestId);
    assert.ok(exact.includes('%3A'), 'actual clients URL-encode request namespace colons');
    const response = await api.app.inject({ method: 'GET', url: exact, headers });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.json<GenerationJob>().id, old.id);
    assert.equal(response.json<GenerationJob>().requestId, old.requestId);
    assert.equal(response.json<GenerationJob>().upstreamTaskId, 'original-provider-id');
    assert.doesNotMatch(response.body, /PRIVATE_PROMPT_MUST_NOT_ESCAPE|inputHash|assetId|ownerId/u);
    const memberResponse = await api.app.inject({
      method: 'GET',
      url: '/api/generations/by-request/' + encodeURIComponent(foreign.requestId),
      headers,
    });
    assert.equal(memberResponse.statusCode, 404);
    assert.ok(!memberResponse.body.includes(foreign.id));
    assert.equal(
      (await api.app.inject({ method: 'GET', url: '/api/generations/' + foreign.id, headers }))
        .statusCode,
      404,
    );
    const jobs = await allGenerationHistory({
      projectId,
      get: async (path) => {
        const res = await api.app.inject({ method: 'GET', url: path, headers });
        assert.equal(res.statusCode, 200, res.body);
        return res.json();
      },
    });
    assert.equal(jobs.length, 75);
    assert.ok(jobs.some((job) => job.id === old.id));
    assert.ok(jobs.every((job) => job.id !== foreign.id));
    for (const [method, url] of [
      ['GET', '/api/generations/by-request/' + old.requestId + '/extra'],
      ['GET', '/api/generations/other/nested'],
      ['GET', '/api/generations/history/extra'],
      ['GET', '/api/account/sessions'],
      ['POST', exact],
      ['PATCH', exact],
      ['DELETE', exact],
      ['POST', '/api/generations/by-request/' + old.requestId + '/reconcile'],
    ] as const) {
      const denied = await api.app.inject({
        method,
        url,
        headers,
        ...(method === 'POST' || method === 'PATCH' ? { payload: {} } : {}),
      });
      assert.equal(denied.statusCode, 403, method + ' ' + url + ': ' + denied.body);
      assert.equal(denied.json().code, 'DEVICE_SCOPE_DENIED');
    }
    assert.equal(JSON.stringify(api.store.list('generation')), generationBefore);
    assert.equal(JSON.stringify(api.store.list('usage')), usageBefore);
    // No media create/poll/reconcile route or provider was called. Auth-device
    // provisioning is a separate web credential operation above.
    assert.equal(api.store.list('usage').length, 0);
    const revoked = await api.app.inject({
      method: 'DELETE',
      url: '/api/account/devices/' + device.grant.id,
      headers: { authorization: 'Bearer ' + other.token },
    });
    assert.equal(revoked.statusCode, 404, 'other owner cannot revoke this device');
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
