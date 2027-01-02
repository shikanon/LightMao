const { createPrivateKey, generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const { mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { namespace } = require('./backend.cjs');

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const enroll = new Set(['/api/auth/login', '/api/auth/register', '/api/account/password']);

// Main process only. Separate installation IDs and keys for each backend.
function deviceLogin(profile, apiBase, storage) {
  const directory = join(profile, 'device-login', namespace(apiBase));
  const file = join(directory, 'login.bin');
  const forget = () => rm(file, { force: true });
  async function available() {
    return (
      (await storage.isAsyncEncryptionAvailable()) &&
      (process.platform !== 'linux' ||
        !['basic_text', 'unknown'].includes(storage.getSelectedStorageBackend()))
    );
  }
  async function installation() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'installation');
    try {
      await writeFile(path, randomUUID(), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const id = await readFile(path, 'utf8');
    if (!uuid.test(id)) throw Error('Invalid installation');
    return id;
  }
  async function prepare() {
    if (!(await available())) return;
    const deviceId = await installation();
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
      header: deviceId + '.' + publicKey.export({ format: 'jwk' }).x,
      async save(id) {
        const encrypted = await storage.encryptStringAsync(
          JSON.stringify({
            apiBase,
            deviceId,
            id,
            key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
          }),
        );
        const temp = file + '.' + randomUUID();
        try {
          await writeFile(temp, encrypted, { flag: 'wx', mode: 0o600 });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
      },
    };
  }
  async function unlock() {
    const data = await readFile(file);
    if (!(await available())) throw Error('Storage unavailable');
    const saved = JSON.parse((await storage.decryptStringAsync(data)).result);
    if (
      saved.apiBase !== apiBase ||
      !uuid.test(saved.id) ||
      saved.deviceId !== (await installation())
    )
      throw Error('Wrong installation');
    return { id: saved.id, deviceId: saved.deviceId, key: createPrivateKey(saved.key) };
  }
  async function refresh(options, send) {
    let credential;
    try {
      credential = await unlock();
    } catch (error) {
      if (error.code === 'ENOENT') return send('/api/auth/refresh', options);
      return Response.json(
        { error: '无法解锁设备密钥，请重新登录', code: 'AUTH_EXPIRED' },
        { status: 401 },
      );
    }
    const { id, deviceId, key } = credential;
    const post = (action, payload) =>
      send('/api/auth/desktop/' + action, {
        method: 'POST',
        signal: options.signal,
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const challenge = await post('challenge', { id });
    if (!challenge.ok) return challenge;
    const { nonce, verifiedAt, expires } = await challenge.json();
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(nonce) ||
      typeof verifiedAt !== 'string' ||
      !Number.isSafeInteger(expires)
    )
      throw Error('Invalid login challenge');
    const message = JSON.stringify([
      'LightMao/desktop-login/v1',
      id,
      deviceId,
      verifiedAt,
      expires,
      nonce,
    ]);
    const signature = sign(null, Buffer.from(message), key).toString('base64url');
    return post('refresh', { id, signature });
  }
  async function request(route, options, send) {
    if (options.method !== 'POST') return send(route, options);
    if (route === '/api/auth/refresh') return refresh(options, send);
    if (!enroll.has(route)) return send(route, options);
    // Keep ordinary sign-in available on machines without an OS secret store.
    const pending = await prepare().catch(() => undefined);
    if (pending) options.headers.set('x-lightmao-login-key', pending.header);
    const response = await send(route, options);
    if (response.ok) {
      const id = response.headers.get('x-lightmao-login-session');
      // A successful account switch must never restore the previous user.
      await forget();
      if (pending && uuid.test(id))
        await pending
          .save(id)
          .catch(() => console.warn('无法安全保存设备密钥，下次启动需重新登录'));
    }
    return response;
  }
  return { request, forget };
}
module.exports = { deviceLogin };
