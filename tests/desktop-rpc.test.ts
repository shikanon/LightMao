import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import { serveDesktopRpc } from '../apps/agent/desktop-rpc.ts';

const require = createRequire(import.meta.url);
const { connectAgent } = require('../apps/desktop/agent-rpc.cjs');
const { installTransport, origin } = require('../apps/desktop/transport.cjs');
const { defaultApiUrl } = require('../apps/desktop/backend.cjs');

test(
  'desktop IPC multiplexes binary, JSON and SSE, cancels readers and handles child exits',
  { timeout: 8000 },
  async () => {
    const app = Fastify();
    await app.register(multipart);
    app.post('/local/upload', async (req, reply) => {
      const file = await req.file();
      return reply.type('application/octet-stream').send(await file!.toBuffer());
    });
    app.post('/local/json', async (req) => ({
      echo: req.body,
      query: req.query,
      auth: req.headers.authorization,
    }));
    const events = new EventEmitter();
    app.get('/local/stream', async (_, reply) => {
      reply.hijack();
      reply.raw.on('close', () => events.emit('closed'));
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      reply.raw.write('data: live\n\n');
    });
    const main = new EventEmitter();
    const port = new EventEmitter();
    const client = connectAgent(
      Object.assign(main, {
        postMessage: (data: unknown) =>
          setImmediate(() => port.emit('message', { data: structuredClone(data) })),
      }),
    );
    await app.ready();
    const dispose = serveDesktopRpc(app, {
      on: port.on.bind(port),
      postMessage: (data) => setImmediate(() => main.emit('message', structuredClone(data))),
    });
    try {
      await client.ready;
      assert.equal(app.server.listening, false);
      const live = await client.request('/local/stream');
      const reader = live.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: live\n\n');
      const form = new FormData();
      const bytes = Buffer.alloc(400000, '蓝色猫耳');
      form.set('file', new Blob([bytes]), 'cat.bin');
      const multipartRequest = new Request('https://desktop.lightmao.invalid/', {
        method: 'POST',
        body: form,
      });
      const [upload, json] = await Promise.all([
        client.request('/local/upload', multipartRequest),
        client.request('/local/json?name=%E7%8C%AB', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
          body: Response.json({ n: 42 }).body,
        }),
      ]);
      assert.deepEqual(Buffer.from(await upload.arrayBuffer()), bytes);
      assert.deepEqual(await json.json(), {
        echo: { n: 42 },
        query: { name: '猫' },
        auth: 'Bearer local',
      });
      const closed = once(events, 'closed');
      await reader.cancel();
      await closed;
      await assert.rejects(client.request('/api/health'));
      const next = await client.request('/local/stream');
      const pending = client.request('/local/stream');
      main.emit('exit');
      await assert.rejects(pending);
      await assert.rejects(next.text());
      await assert.rejects(client.request('/local/stream'));
    } finally {
      dispose();
      await app.close();
    }
  },
);

test('desktop transport isolates cloud and native credentials and rejects foreign origins', async () => {
  let handle!: (request: Request) => Promise<Response>;
  const session = {
    protocol: {
      handle(scheme: string, fn: typeof handle) {
        assert.equal(scheme, 'https');
        handle = fn;
      },
      unhandle() {},
    },
    async fetch(url: string, options: RequestInit) {
      assert.equal(url, 'https://api.lightmao.tensorbytes.com/api/health?check=1');
      assert.equal(new Headers(options.headers).has('cookie'), false);
      return Response.json({ cloud: true });
    },
  };
  const close = installTransport({
    session,
    webRoot: 'dist/web',
    apiBase: defaultApiUrl,
    agentRequest(path: string, options: RequestInit) {
      assert.equal(path, '/local/health');
      assert.equal(new Headers(options.headers).has('x-lightmao-desktop-key'), false);
      return Response.json({ local: true });
    },
  });
  try {
    assert.equal((await handle(new Request('https://foreign.invalid/api/health'))).status, 403);
    assert.equal(
      (await handle(new Request(origin + '/local/health', { headers: { origin: 'null' } }))).status,
      403,
    );
    const local = await handle(
      new Request(origin + '/local/health', { headers: { 'x-lightmao-desktop-key': 'bad' } }),
    );
    assert.deepEqual(await local.json(), { local: true });
    assert.equal((await handle(new Request(origin + '/api/admin/credentials'))).status, 403);
    const cloud = await handle(
      new Request(origin + '/api/health?check=1', { headers: { cookie: 'bad' } }),
    );
    assert.deepEqual(await cloud.json(), { cloud: true });
  } finally {
    close();
  }
});
