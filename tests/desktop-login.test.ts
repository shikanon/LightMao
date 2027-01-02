import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { createApi } from '../apps/api/server.ts';

const { deviceLogin } = createRequire(import.meta.url)('../apps/desktop/device-login.cjs');
const account = { email: 'desktop@example.test', password: randomUUID() };
const challenge = '/api/auth/desktop/challenge';
const refresh = '/api/auth/desktop/refresh';
const credentials = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const deviceId = randomUUID();
  return {
    deviceId,
    privateKey,
    headers: { 'x-lightmao-login-key': deviceId + '.' + publicKey.export({ format: 'jwk' }).x },
  };
};

test('desktop proof binds installation, session, verified time, deadline and single-use nonce across restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-login-'));
  let now = Date.parse('2027-08-31T10:00:00Z');
  const deadline = Date.parse('2028-02-29T10:00:00Z');
  const start = () => createApi({ dataDir, auth: { now: () => now } });
  let server = await start();
  const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
    server.app.inject({ method: 'POST', url, payload, headers });
  try {
    const { privateKey, deviceId, headers } = credentials();
    const result = await post('/api/auth/register', { ...account, name: 'Desktop' }, headers);
    assert.equal(result.statusCode, 200);
    assert.match(String(result.headers['set-cookie']), /Max-Age=0/);
    assert.equal(server.store.list('auth-refresh').length, 0);
    const id = String(result.headers['x-lightmao-login-session']);
    const user = result.json().user;
    const verifiedAt = new Date(now).toISOString();
    await server.app.close();
    now += 100 * 86400000;
    server = await start();
    const proof = (values: unknown[], key = privateKey) => ({
      id,
      signature: sign(null, Buffer.from(JSON.stringify(values)), key).toString('base64url'),
    });
    const issue = async () => {
      const response = await post(challenge, { id });
      assert.equal(response.statusCode, 200);
      const { nonce, expires, verifiedAt: verified } = response.json();
      assert.equal(verifiedAt, verified);
      assert.equal(expires, deadline);
      return ['LightMao/desktop-login/v1', id, deviceId, verified, expires, nonce];
    };
    const values = await issue();
    for (let i = 1; i < values.length; i++) {
      const wrong = [...values];
      wrong[i] = randomUUID();
      assert.equal((await post(refresh, proof(wrong))).statusCode, 401);
    }
    assert.equal((await post(refresh, proof(values, credentials().privateKey))).statusCode, 401);
    now += 60000;
    assert.equal((await post(refresh, proof(values))).statusCode, 401);
    const signed = proof(await issue());
    const responses = await Promise.all([post(refresh, signed), post(refresh, signed)]);
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 401]);
    assert.equal((await post(refresh, signed)).statusCode, 401);
    assert.equal(server.auth.sessions(user.id).length, 1);
    now = deadline - 1;
    const last = await post(refresh, proof(await issue()));
    assert.equal(last.statusCode, 200);
    const outstanding = proof(await issue());
    now++;
    assert.equal((await post(refresh, outstanding)).statusCode, 401);
    assert.equal((await post(challenge, { id })).statusCode, 401);
    assert.throws(() => server.auth.authenticate('Bearer ' + last.json().token), {
      code: 'AUTH_EXPIRED',
    });
  } finally {
    await server.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('main process restores the same session, isolates environments and respects password changes, revocation and local logout', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-restore-'));
  const server = await createApi({ dataDir });
  try {
    await server.auth.createUser('Desktop', account.email, account.password, 'member');
    const base = await server.app.listen({ host: '127.0.0.1', port: 0 });
    // Simulate the OS vault using opaque handles. No filesystem plaintext.
    const vault = new Map<string, string>();
    const storage = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      async encryptStringAsync(value: string) {
        const handle = randomUUID();
        vault.set(handle, value);
        return Buffer.from(handle);
      },
      async decryptStringAsync(handle: Buffer) {
        return { result: vault.get(handle.toString()) };
      },
    };
    const open = () => deviceLogin(dataDir, base, storage);
    const send = (route: string, options: RequestInit) => fetch(base + route, options);
    const post = (route: string, payload = {}, token = ''): Promise<Response> =>
      open().request(
        route,
        {
          method: 'POST',
          headers: new Headers({
            'content-type': 'application/json',
            authorization: 'Bearer ' + token,
          }),
          body: JSON.stringify(payload),
        },
        send,
      );
    const restore = () => post('/api/auth/refresh');
    const login = await post('/api/auth/login', account);
    assert.equal(login.status, 200);
    const id = login.headers.get('x-lightmao-login-session')!;
    assert.ok(id);
    assert.equal((await post('/api/auth/login', { ...account, password: 'wrong' })).status, 401);
    const { token, user } = await (await restore()).json();
    assert.equal(user.email, account.email);
    assert.equal(server.auth.authenticate('Bearer ' + token).token.sessionId, id);
    assert.equal(
      await deviceLogin(dataDir, 'https://other.example', storage).request(
        '/api/auth/refresh',
        { method: 'POST' },
        (route: string) => route,
      ),
      '/api/auth/refresh',
    );
    const password = randomUUID();
    const change = await post(
      '/api/account/password',
      { currentPassword: account.password, password },
      token,
    );
    assert.equal(change.status, 200);
    assert.equal((await post(challenge, { id })).status, 401);
    assert.equal((await restore()).status, 200);
    server.auth.revokeSession(user.id, change.headers.get('x-lightmao-login-session')!);
    assert.equal((await restore()).status, 401);
    assert.equal((await post('/api/auth/login', { ...account, password })).status, 200);
    const current = await (await restore()).json();
    assert.equal((await post('/api/logout', {}, current.token)).status, 200);
    assert.equal((await restore()).status, 401);
    await post('/api/auth/login', { ...account, password });
    await open().forget();
    assert.equal((await restore()).status, 401);
    storage.isAsyncEncryptionAvailable = async () => false;
    const fallback = await post('/api/auth/login', { ...account, password });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.headers.has('x-lightmao-login-session'), false);
    assert.match(fallback.headers.get('set-cookie')!, /HttpOnly/);
  } finally {
    await server.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
