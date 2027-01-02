const { createHash, createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { hostname } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');

const base = 'https://lightmao.tensorbytes.com/phone/v2/';

function unpack(bytes, key) {
  if (bytes.length < 28 || bytes.length > 100000) throw Error('Invalid request');
  const nonce = bytes.subarray(0, 12);
  const cipher = createDecipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from('LM2/request'));
  cipher.setAuthTag(bytes.subarray(-16));
  const data = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  return { nonce, message: JSON.parse(data.toString()) };
}

function pack(message, key, requestNonce) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.concat([Buffer.from('LM2/response'), requestNonce]));
  return Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(message)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

async function internetPhone(ticket, dispatch, fetcher = fetch, onClose = () => {}) {
  if (typeof ticket !== 'string' || !/^[a-f0-9]{144}$/.test(ticket))
    throw Error('无法取得中继凭证');
  const peer = createHash('sha256').update(ticket).digest('hex');
  const stop = new AbortController();
  const seen = new Map();
  let key = randomBytes(32),
    paired = false,
    online = false,
    timer;
  const expires = () => Date.now() + 12 * 3600000;
  async function request(op, body, id) {
    const headers = { Authorization: 'Bearer ' + ticket };
    if (id) headers['X-Request-Id'] = id;
    const timeout = AbortSignal.timeout(op === 'next' ? 30000 : 10000);
    const response = await fetcher(base + op, {
      method: 'POST',
      redirect: 'error',
      body,
      headers,
      signal: op === 'close' ? timeout : AbortSignal.any([stop.signal, timeout]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) close();
      throw Error('公网中继暂不可用');
    }
    return response;
  }
  function close() {
    if (stop.signal.aborted) return;
    stop.abort();
    onClose();
    clearTimeout(timer);
    key.fill(0);
    seen.clear();
    void request('close').catch(() => {});
  }
  async function processCall(response) {
    const id = response.headers.get('x-request-id');
    if (!/^[0-9a-f]{32}$/.test(id)) throw Error('Invalid relay ID');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (stop.signal.aborted) return;
    let decoded;
    try {
      decoded = unpack(bytes, key);
    } catch {
      // A stale QR or invalid ciphertext cannot authorize a command.
      await request('reply', randomBytes(32), id);
      return;
    }
    const { nonce, message } = decoded;
    const reply = (result) => request('reply', pack(result, key, nonce), id);
    const now = Date.now(),
      tag = nonce.toString('hex');
    for (const [k, until] of seen) if (until < now) seen.delete(k);
    if (!Number.isSafeInteger(message?.time) || Math.abs(now - message.time) > 90000)
      return reply({ error: '手机和电脑时间差过大，请开启自动校时' });
    if (seen.has(tag) || seen.size >= 2000) return reply({ error: '此请求已处理，请刷新查看结果' });
    seen.set(tag, message.time + 90000);
    if (!paired) {
      if (message.action !== 'pair') return reply({ error: '请先配对' });
      const sessionKey = randomBytes(32);
      const until = expires();
      const encrypted = pack(
        { computer: hostname(), key: sessionKey.toString('hex'), until },
        key,
        nonce,
      );
      key.fill(0);
      key = sessionKey;
      paired = true;
      clearTimeout(timer);
      timer = setTimeout(close, until - now);
      await request('reply', encrypted, id);
      return;
    }
    if (message.action === 'disconnect') {
      try {
        await reply({ ok: true });
      } finally {
        close();
      }
      return;
    }
    if (!['projects', 'sessions', 'view', 'create', 'send', 'stop', 'decision', 'preview', 'upload', 'voice', 'cardAttach', 'cardCommand', 'cardQuery', 'cardDetach', 'cardAssistant', 'cardAssistantQuery', 'cardAssistantCancel'].includes(message.action))
      return reply({ error: '不支持的操作' });
    const result = await dispatch(message);
    if (stop.signal.aborted) return;
    // Suppress unchanged snapshots on mobile data.
    if (message.action === 'view' && !result.error) {
      const version = createHash('sha256').update(JSON.stringify(result)).digest('hex');
      if (message.version === version) return reply({ unchanged: true });
      return reply({ ...result, version });
    }
    await reply(result);
  }
  async function listen() {
    let backoff = 500;
    while (!stop.signal.aborted) {
      try {
        const response = await request('next');
        online = true;
        backoff = 500;
        if (response.status === 200) await processCall(response);
      } catch {
        if (stop.signal.aborted) return;
        online = false;
        await delay(backoff, undefined, { signal: stop.signal }).catch(() => {});
        backoff = Math.min(10000, backoff * 2);
      }
    }
  }
  await request('ready');
  online = true;
  timer = setTimeout(close, 180000);
  void listen();
  return {
    close,
    status: () =>
      stop.signal.aborted
        ? {}
        : {
            address: '公网 · 轻喵中继',
            internet: true,
            online,
            paired,
            code: paired ? undefined : ['LM2', peer, key.toString('hex')].join('|'),
          },
  };
}
module.exports = { internetPhone };
