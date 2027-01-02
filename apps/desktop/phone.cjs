const { createServer } = require('node:https');
const { randomBytes, generateKeyPair, X509Certificate } = require('node:crypto');
const { promisify } = require('node:util');
const { networkInterfaces, hostname } = require('node:os');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

// Only a version and an opaque path segment are allowed. The renderer owns the origin.
function validAndroidPreview(path) {
  if (typeof path !== 'string') return false;
  const match = /^(\d{1,8}\.\d{1,8}\.\d{1,8})\/[a-f0-9]{32}$/.exec(path);
  return !!match && match[1].localeCompare('0.2.4', 'en', { numeric: true }) > 0;
}

function checkoutPreview(root) {
  try {
    return readFileSync(join(root, '.lightmao', 'android-preview.txt'), 'utf8').trim();
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Cannot read Android preview configuration');
  }
}

// Ordinary builds must not inherit a developer's local preview setting.
function androidPreviewForBuild(root, args) {
  if (!args.includes('--android-preview')) return undefined;
  const path = checkoutPreview(root);
  if (!validAndroidPreview(path))
    throw Error('请在 .lightmao/android-preview.txt 配置有效的 Android 预览版路径');
  return path;
}

function androidPreviewArgs(packaged, root, bundledPreview) {
  const path = packaged ? bundledPreview : checkoutPreview(root);
  return validAndroidPreview(path) ? ['--lightmao-android-preview=' + path] : [];
}

function addresses() {
  const local = Object.values(networkInterfaces())
    .flat()
    .filter(
      (a) =>
        a.family === 'IPv4' &&
        !a.internal &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address),
    );
  return [...new Set([...local.map((a) => a.address), '127.0.0.1'])];
}

// A fresh identity for each pairing. The QR carries the exact certificate pin.
async function identity(host) {
  const forge = require('node-forge');
  const keys = await promisify(generateKeyPair)('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const c = forge.pki.createCertificate();
  c.publicKey = forge.pki.publicKeyFromPem(keys.publicKey);
  c.serialNumber = '01' + randomBytes(15).toString('hex');
  c.validity.notBefore = new Date(Date.now() - 300000);
  c.validity.notAfter = new Date(Date.now() + 86400000);
  c.setSubject([{ name: 'commonName', value: host }]);
  c.setIssuer(c.subject.attributes);
  c.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: host }] }]);
  c.sign(forge.pki.privateKeyFromPem(keys.privateKey), forge.md.sha256.create());
  return { cert: forge.pki.certificateToPem(c), key: keys.privateKey };
}

async function startPhone(host, dispatch, onClose = () => {}) {
  if (!addresses().includes(host)) throw Error('请选择本机局域网地址');
  const tls = await identity(host);
  const pin = new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '').toLowerCase();
  let invite = randomBytes(24).toString('hex');
  let token,
    timer,
    closed = false,
    busy = false;
  const sockets = new Set();
  function close() {
    closed = true;
    onClose();
    invite = token = undefined;
    clearTimeout(timer);
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  const server = createServer(
    {
      ...tls,
      minVersion: 'TLSv1.2',
      requestTimeout: 10000,
      headersTimeout: 10000,
      handshakeTimeout: 8000,
    },
    async (req, res) => {
      function send(code, body = {}) {
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      }
      if (
        closed ||
        req.method !== 'POST' ||
        req.url !== '/v1' ||
        req.headers.origin ||
        req.headers['content-type'] !== 'application/json'
      )
        return send(404);
      const auth = req.headers.authorization;
      const pairing = invite && auth === 'Bearer ' + invite;
      if (!pairing && (!token || auth !== 'Bearer ' + token)) return send(401);
      let message;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 100000) return send(413);
          chunks.push(chunk);
        }
        message = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        return send(400);
      }
      if (closed) return;
      if (pairing) {
        // Recheck after reading the body in case another client paired first.
        if (!invite || message?.action !== 'pair') return send(401);
        invite = undefined;
        token = randomBytes(32).toString('hex');
        clearTimeout(timer);
        timer = setTimeout(close, 12 * 3600000);
        return send(200, { token, computer: hostname() });
      }
      if (message?.action === 'disconnect') {
        res.once('finish', close);
        return send(200);
      }
      if (!['projects', 'sessions', 'create', 'view', 'send', 'stop', 'decision', 'preview', 'upload', 'voice', 'cardAttach', 'cardCommand', 'cardQuery', 'cardDetach', 'cardAssistant', 'cardAssistantQuery', 'cardAssistantCancel'].includes(message?.action))
        return send(400, { error: '不支持的操作' });
      if (busy) return send(409, { error: '上一项请求仍在处理' });
      busy = true;
      try {
        const result = await dispatch(message);
        send(result.error ? 400 : 200, result);
      } catch {
        send(503, { error: '电脑端未响应，请检查会话状态' });
      } finally {
        busy = false;
      }
    },
  );
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.maxConnections = 16;
  server.setTimeout(30000);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  timer = setTimeout(close, 180000);
  const address = host + ':' + server.address().port;
  return {
    close,
    status: () =>
      closed
        ? {}
        : {
            address,
            paired: !!token,
            code: invite && ['LM1', address, pin, invite].join('|'),
          },
  };
}

function registerPhone({ ipcMain, win, trusted, apiBase, powerMonitor, cardControl = false }) {
  // Never accept the internal route or the one-shot stop grant from the network.
  let route = randomBytes(16).toString('hex'), grantUntil = 0, locked = false;
  function revoke() {
    route = randomBytes(16).toString('hex');
    grantUntil = 0;
  }
  let assistantRoute;
  const dictation = require('./phone-voice.cjs').phoneVoice(dispatch, apiBase);
  function closeAssistant() {
    const previous = assistantRoute;
    assistantRoute = undefined;
    dictation.close();
    if (previous && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:phone-assistant-closed', previous);
  }
  function suspend() { revoke(); closeAssistant(); }
  const lock = () => { locked = true; suspend(); };
  const unlock = () => { locked = false; };
  powerMonitor?.on('lock-screen', lock);
  powerMonitor?.on('unlock-screen', unlock);
  powerMonitor?.on('suspend', suspend);
  let current,
    pending,
    generation = 0;
  function stop() {
    generation++;
    suspend();
    current?.close();
    current = undefined;
    pending?.finish({ error: '连接已关闭' });
  }
  function dispatch(message) {
    return new Promise((resolve) => {
      const id = randomBytes(16).toString('hex');
      const timer = setTimeout(
        () => pending?.finish({ error: '电脑端超时，请检查会话状态' }),
        20000,
      );
      pending = {
        id,
        finish(result) {
          clearTimeout(timer);
          pending = undefined;
          resolve(result);
        },
      };
      win.webContents.send('lightmao:phone-command', id, message);
    });
  }
  ipcMain.on('lightmao:phone-result', (event, id, result) => {
    trusted(event);
    if (pending && pending.id === id) pending.finish(result);
  });
  ipcMain.handle('lightmao:phone', async (event, command, host, ticket) => {
    trusted(event);
    if (command === 'stop' || command === 'start') stop();
    if (command === 'start') {
      const version = generation;
      const voice = require('./phone-voice.cjs').phoneVoice(dispatch, apiBase);
      const handle = async message => {
        if (version !== generation) return { error: '手机连接已过期' };
        if (message.action === 'projects') {
          const result = await dispatch({ action:'projects' });
          return { ...result, ...(assistantRoute && !locked && { cardAssistant:1 }) };
        }
        const dictate = message.action === 'voice' && message.mode === 'cardDictate';
        if (dictate || message.action.startsWith('cardAssistant')) {
          const session = assistantRoute;
          if (!session || locked) return { error:'请在电脑端开启手机卡片个人助手' };
          if (message.action === 'cardAssistantCancel') {
            closeAssistant();
            assistantRoute = randomBytes(16).toString('hex');
            return { ok:true };
          }
          const result = dictate
            ? await dictation.handle({ ...message, mode:'dictate' })
            : await dispatch({ ...message, cardRoute:session });
          if (session !== assistantRoute || version !== generation)
            return { error:'卡片个人助手已关闭' };
          return result;
        }
        if (message.action === 'voice') return voice.handle(message);
        if (!message.action.startsWith('card') &&
            !(message.action === 'view' && message.cardCtx !== undefined)) return dispatch(message);
        if (locked) return { error: '电脑已锁定，卡片共享已暂停' };
        const request = { ...message, cardRoute: route, stopApproved: false };
        if (message.action === 'cardAttach') {
          request.stopApproved = cardControl && Date.now() < grantUntil;
          grantUntil = 0;
          route = request.cardRoute = randomBytes(16).toString('hex');
        }
        return dispatch(request);
      };
      const closed = () => { voice.close(); if (version === generation) suspend(); };
      const bridge =
        host === 'internet'
          ? await require('./phone-internet.cjs').internetPhone(ticket, handle, fetch, closed)
          : await startPhone(host, handle, closed);
      if (version !== generation) bridge.close();
      else current = bridge;
    }
    if (command === 'card-grant' && cardControl && !locked && current?.status().paired)
      grantUntil = Date.now() + 60000;
    if (command === 'card-revoke') revoke();
    if (command === 'assistant-on' && !locked && current?.status().paired)
      assistantRoute ??= randomBytes(16).toString('hex');
    if (command === 'assistant-off') closeAssistant();
    return { addresses: addresses(), ...current?.status(), cardControl,
      cardAssistant: !!assistantRoute, cardGrant: Date.now() < grantUntil };
  });
  win.webContents.on('did-start-navigation', (_, details) => {
    if (details.isMainFrame && !details.isSameDocument) stop();
  });
  win.webContents.on('render-process-gone', stop);
  win.webContents.once('destroyed', () => {
    powerMonitor?.off('lock-screen', lock);
    powerMonitor?.off('unlock-screen', unlock);
    powerMonitor?.off('suspend', suspend);
    stop();
  });
}
module.exports = { registerPhone, startPhone, androidPreviewArgs, androidPreviewForBuild };
