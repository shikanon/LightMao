import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDecipheriv } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockApi } from '../scripts/mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type {
  DeviceAuthorization,
  LocalBootstrap,
  LocalAuthorization,
  Run,
  User,
} from '../packages/shared/types.ts';

test('device credentials survive restart and require explicit renewal after revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lightmao-task-auth-'));
  let time = Date.now();
  const api = await createMockApi({
    dataDir: root,
    demo: true,
    auth: { now: () => time, accessTtlMs: 1000 },
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`;
  let local = await createLocalAgent({ dataDir: root, apiUrl: base, tickMs: 60000 });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  let localBase = `http://127.0.0.1:${(local.app.server.address() as { port: number }).port}`;
  async function call<T>(
    path: string,
    token = '',
    body?: unknown,
    method?: string,
    cookie?: string,
  ): Promise<{ data: T; cookie: string }> {
    const response = await fetch((path.startsWith('/local/') ? localBase : base) + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok)
      throw Object.assign(new Error(result.error), { status: response.status, code: result.code });
    return { data: result as T, cookie: (response.headers.get('set-cookie') || '').split(';')[0] };
  }
  async function settle(id: string, owner: string) {
    for (let i = 0; i < 100; i++) {
      const run = local.store.get<Run>('run', id, owner)!;
      if (run.status !== 'running') return run;
      await delay(20);
    }
    throw new Error('Task did not settle');
  }
  let targetCalls = 0;
  const other = createServer((_, res) => {
    targetCalls++;
    res.end('{}');
  });
  try {
    const first = await call<{ token: string; user: User }>('/api/auth/demo', '', {}),
      a = first.data;
    const observer = await call<{ token: string; user: User }>('/api/auth/demo', '', {});
    const project = (await call<LocalBootstrap>('/local/bootstrap', a.token)).data.projects[0];
    await call('/local/authorization', a.token, {});
    const credential = local.store.get<{ encrypted: string; grant: DeviceAuthorization }>(
      'backend-credential',
      a.user.id,
      a.user.id,
    )!;
    const key = await readFile(join(root, 'device.key')),
      buffer = Buffer.from(credential.encrypted, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
    decipher.setAuthTag(buffer.subarray(12, 28));
    const deviceToken = Buffer.concat([
      decipher.update(buffer.subarray(28)),
      decipher.final(),
    ]).toString();
    assert(!JSON.stringify(local.store.list('backend-credential')).includes(deviceToken));
    await assert.rejects(() => call('/local/bootstrap', deviceToken), {
      status: 403,
      code: 'DEVICE_SCOPE_DENIED',
    });
    const catalog = await call<{ id: string }[]>('/api/skill-market', deviceToken);
    assert(catalog.data.length);
    const packagePath = '/api/skill-market/' + catalog.data[0].id + '/missing-version';
    await assert.rejects(() => call(packagePath, deviceToken), { status: 404 });
    for (const [path, method] of [
      ['/api/skill-market', 'POST'],
      [packagePath, 'PATCH'],
      [packagePath + '/other', 'GET'],
      ['/api/skill-market/private', 'GET'],
    ]) {
      await assert.rejects(() => call(path, deviceToken, undefined, method), {
        status: 403,
        code: 'DEVICE_SCOPE_DENIED',
      });
    }
    assert(!JSON.stringify(local.store.list('credential')).includes(a.token));
    if (process.platform !== 'win32') assert.equal((await stat(join(root, 'device.key'))).mode & 0o777, 0o600);
    const status = (await call<LocalAuthorization>('/local/authorization', a.token)).data;
    assert.equal(status.status, 'ready');
    assert(!JSON.stringify(status).includes(credential.encrypted));
    time += 1001;
    await assert.rejects(() => call('/api/me', a.token), { status: 401 });
    const refreshed = await call<{ token: string }>(
      '/api/auth/refresh',
      '',
      {},
      undefined,
      first.cookie,
    );
    await call('/api/logout', refreshed.data.token, {});
    const owner = (
      await call<{ token: string }>('/api/auth/refresh', '', {}, undefined, observer.cookie)
    ).data;
    await call(`/api/account/devices/${credential.grant.id}`, owner.token, undefined, 'DELETE');
    assert.equal((await call<LocalAuthorization>('/local/authorization', owner.token)).data.status, 'required');
    const session = (
      await call<{ id: string }>('/local/sessions', owner.token, { projectId: project.id })
    ).data;
    const attempt = (
      await call<Run>(`/local/sessions/${session.id}/runs`, owner.token, {
        prompt: '不应恢复被撤销授权',
        mode: 'ark',
      })
    ).data;
    assert.equal((await settle(attempt.id, a.user.id)).status, 'failed');
    assert(
      (await call<DeviceAuthorization[]>('/api/account/devices', owner.token)).data.find(
        (d) => d.id === credential.grant.id,
      )?.revokedAt,
    );
    const authorized = await call<LocalAuthorization>('/local/authorization', owner.token, {});
    assert.equal(authorized.data.status, 'ready');
    await local.app.close();
    local = await createLocalAgent({ dataDir: root, apiUrl: base, tickMs: 60000 });
    await local.app.listen({ host: '127.0.0.1', port: 0 });
    localBase = `http://127.0.0.1:${(local.app.server.address() as { port: number }).port}`;
    assert.equal(
      (await call<LocalAuthorization>('/local/authorization', owner.token)).data.deviceId,
      status.deviceId,
    );
    await local.app.close();
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    local = await createLocalAgent({
      dataDir: root,
      apiUrl: `http://127.0.0.1:${(other.address() as { port: number }).port}`,
      tickMs: 60000,
    });
    await local.tick();
    assert.equal(targetCalls, 0, 'credentials for one backend must never be forwarded to another');
  } finally {
    await local.app.close();
    await api.app.close();
    if (other.listening) await new Promise<void>((r) => other.close(() => r()));
    await rm(root, { recursive: true, force: true });
  }
});
