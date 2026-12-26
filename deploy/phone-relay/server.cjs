// Loopback only. nginx authenticates /api/phone/v2/open against the existing API.
// All command and response bodies are opaque end-to-end encrypted bytes.
const { createServer } = require('node:http');
const { createHmac, createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');

const lifetime = 12 * 3600000 + 180000;
function relay(secret) {
  const rooms = new Map();
  let buffered = 0;
  const sign = (data) => createHmac('sha256', secret).update(data).digest();
  function issue() {
    const data = randomBytes(40);
    data.writeBigUInt64BE(BigInt(Date.now() + lifetime));
    return Buffer.concat([data, sign(data)]).toString('hex');
  }
  function verify(ticket) {
    if (!/^[a-f0-9]{144}$/.test(ticket)) return false;
    const bytes = Buffer.from(ticket, 'hex');
    return (
      timingSafeEqual(sign(bytes.subarray(0, 40)), bytes.subarray(40)) &&
      Number(bytes.readBigUInt64BE()) > Date.now()
    );
  }
  function answer(res, code, data) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(code, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/octet-stream',
    });
    res.end(data);
  }
  function drop(key, room) {
    if (room.wait) answer(room.wait, 410);
    if (room.call) answer(room.call.res, 410);
    rooms.delete(key);
  }
  function deliver(room) {
    if (!room.wait || !room.call?.data) return;
    const { id, data } = room.call;
    room.call.data = null; // Never requeue a command on disconnect.
    room.wait.setHeader('X-Request-Id', id);
    answer(room.wait, 200, data);
    room.wait = null;
  }
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      const send = (status, data) => answer(res, status, data);
      if (req.method !== 'POST' || req.headers.origin) return send(404);
      if (req.url === '/api/phone/v2/open') {
        if (rooms.size >= 512) return send(503);
        req.resume();
        res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ticket: issue() }));
      }
      const route = req.url;
      if (!/^\/phone\/v2\/(ready|call|next|reply|close)$/.test(route)) return send(404);
      const value = req.headers.authorization?.match(/^Bearer ([0-9a-f]+)$/)?.[1] || '';
      const peer = route === '/phone/v2/call';
      if (peer ? value.length !== 64 : !verify(value)) return send(401);
      const key = peer ? value : createHash('sha256').update(value).digest('hex');
      let room = rooms.get(key);
      if (!room && !peer && (route.endsWith('/ready') || route.endsWith('/next'))) {
        if (rooms.size >= 512) return send(503);
        room = {};
        rooms.set(key, room);
      }
      if (!room) return send(410);
      if (!peer) room.seen = Date.now();
      if (route.endsWith('/close')) {
        drop(key, room);
        return send(204);
      }
      if (route.endsWith('/ready')) return send(204);
      if (route.endsWith('/next')) {
        if (room.wait) answer(room.wait, 204);
        room.wait = res;
        const timer = setTimeout(() => answer(res, 204), 20000);
        res.on('close', () => {
          clearTimeout(timer);
          if (room.wait === res) room.wait = null;
        });
        return deliver(room);
      }
      if (peer && room.call) return send(409);
      const id = req.headers['x-request-id'];
      if (!peer && (!room.call || room.call.id !== id || room.call.data)) return send(409);
      const limit = peer ? 100000 : 6000000;
      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length < 28 || length > limit) return send(413);
      if (buffered + length > 24 * 1024 * 1024) return send(503);
      buffered += length;
      res.once('close', () => {
        buffered -= length;
      });
      const chunks = [];
      try {
        for await (const chunk of req) chunks.push(chunk);
      } catch {
        return send(400);
      }
      if (rooms.get(key) !== room) return send(410);
      const body = Buffer.concat(chunks);
      if (!peer) {
        if (!room.call || room.call.id !== id) return send(409);
        const target = room.call.res;
        room.call = null;
        answer(target, 200, body);
        return send(204);
      }
      if (room.call) return send(409);
      room.call = { id: randomBytes(16).toString('hex'), data: body, res };
      const timer = setTimeout(() => send(504), 26000);
      res.on('close', () => {
        clearTimeout(timer);
        if (room.call?.res === res) room.call = null;
      });
      deliver(room);
    },
  );
  server.maxConnections = 1200;
  const sweep = setInterval(() => {
    for (const [key, room] of rooms) if (Date.now() - room.seen > 65000) drop(key, room);
  }, 15000);
  sweep.unref();
  server.on('close', () => clearInterval(sweep));
  return server;
}
module.exports = { relay };
if (require.main === module) {
  const path = '/var/lib/lightmao-phone/ticket.key';
  try {
    writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const secret = readFileSync(path);
  if (secret.length !== 32) throw Error('Invalid ticket key');
  relay(secret).listen(4326, '127.0.0.1');
}
