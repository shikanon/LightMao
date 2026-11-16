import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { normalizeContext } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { gatewayFetch } from '../apps/agent/gateway-transport.ts';
import {
  MAX_GATEWAY_REQUEST_BYTES,
  freshGatewayRequestInit,
} from '../apps/agent/fresh-gateway-transport.ts';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const path = '/api/v1/chat/completions';
async function harness(
  t: TestContext,
  respond: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
) {
  const sockets = new WeakMap<object, number>();
  let connections = 0;
  const seen: { method?: string; path?: string; socket: number; body: Buffer }[] = [];
  const errors: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method, path: req.url, socket: sockets.get(req.socket)!, body });
      if (req.url === '/health') return void res.end('healthy');
      await respond(req, res, body);
    } catch (error) {
      errors.push(String(error));
      res.destroy();
    }
  });
  server.keepAliveTimeout = 5000;
  server.on('connection', (socket) => sockets.set(socket, ++connections));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const backend = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  return {
    server,
    backend,
    endpoint: backend + path,
    seen,
    errors,
    connections: () => connections,
  };
}
const sse = (text = 'completed') =>
  'data: ' +
  JSON.stringify({
    id: 'synthetic-gateway',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  }) +
  '\n\ndata: ' +
  JSON.stringify({
    id: 'synthetic-gateway',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 50, completion_tokens: 3, total_tokens: 53 },
  }) +
  '\n\ndata: [DONE]\n\n';

test('model POSTs allocate distinct sockets while the same-origin ordinary fetch pool stays alive; bytes/headers/url are preserved', async (t) => {
  const f = await harness(t, async (req, res, body) => {
    assert.equal(req.headers.authorization, 'Bearer synthetic-fixture');
    assert.equal(req.headers['x-lightmao-span-id'], 'synthetic-span');
    res.setHeader('X-Request-ID', 'synthetic-receipt');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ sha256: hash(body) }));
  });
  await (await fetch(f.backend + '/health')).text();
  await delay(20);
  const pooled = f.seen[0].socket;
  const body = JSON.stringify({
    messages: [{ role: 'user', content: '原始中文🙂'.repeat(15000) }],
  });
  const transport = gatewayFetch({ backend: f.backend });
  for (let i = 0; i < 2; i++) {
    const result = await transport(f.endpoint, {
      method: 'POST',
      headers: {
        authorization: 'Bearer synthetic-fixture',
        'x-lightmao-span-id': 'synthetic-span',
        'content-type': 'application/json',
      },
      body,
    });
    assert.equal(result.url, f.endpoint);
    assert.equal(result.redirected, false);
    assert.equal(result.headers.get('x-request-id'), 'synthetic-receipt');
    assert.equal((await result.json()).sha256, hash(body));
  }
  assert.notEqual(f.seen[1].socket, pooled);
  assert.notEqual(f.seen[2].socket, pooled);
  assert.notEqual(f.seen[1].socket, f.seen[2].socket);
  assert(f.seen.slice(1).every((r) => r.body.equals(Buffer.from(body))));
  await (await fetch(f.backend + '/health')).text();
  assert.equal(
    f.seen.at(-1)!.socket,
    pooled,
    'Model isolation must not retire unrelated global-pool sockets',
  );
  assert.deepEqual(f.errors, []);
});

test('a real native parser408 from incomplete headers does not contaminate the next fresh model request', async (t) => {
  const app = Fastify({
    logger: false,
    http: { headersTimeout: 80, connectionsCheckingInterval: 5 },
    keepAliveTimeout: 5000,
  });
  const sockets = new WeakMap<object, number>();
  let connections = 0,
    models = 0;
  app.server.on('connection', (socket) => sockets.set(socket, ++connections));
  app.get('/health', async () => ({ ok: true }));
  app.post(path, async (req) => {
    models++;
    return { socket: sockets.get(req.raw.socket) };
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  const backend = app.listeningOrigin;
  await (await fetch(backend + '/health')).text();
  await delay(10);
  const socket = connect((app.server.address() as { port: number }).port, '127.0.0.1');
  socket.on('error', () => {});
  let raw = '';
  socket.on('data', (chunk) => (raw += chunk.toString()));
  await once(socket, 'connect');
  socket.write('POST ' + path + ' HTTP/1.1\r\nHost: synthetic.local\r\n');
  await once(socket, 'close');
  assert.match(raw, /^HTTP\/1.1 408/);
  assert.equal(
    hash(raw.split('\r\n\r\n')[1]),
    'dd6cf516fd61456bda8100dafbcd311ad46c3459ef69fbeb8549143799a45381',
  );
  assert.equal(models, 0);
  const response = await gatewayFetch({ backend })(backend + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"messages":[]}',
  });
  assert.equal(response.status, 200);
  assert((await response.json()).socket >= 3);
  assert.equal(models, 1);
});

test('actual SDK + Trace observer uses the fresh dispatcher and records the exact sent body without bypassing the observer', async (t) => {
  const f = await harness(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('X-Request-ID', 'sdk-fixture');
    res.end(sse('真实流式正文'));
  });
  await (await fetch(f.backend + '/health')).text();
  await delay(10);
  const dir = await mkdtemp(join(tmpdir(), 'lm-fresh-trace-')),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const traces = new TraceService(store);
  traces.start({ owner: 'owner', project: 'project', session: 'session', run: 'run' });
  const model = gatewayModel(f.backend);
  const result = await traces
    .wrap(
      'owner',
      'run',
      arkStream('synthetic-fixture'),
    )(
      model,
      normalizeContext({
        systemPrompt: '保留Goal与未知费用。',
        messages: [{ role: 'user', content: '继续独立工作。', timestamp: 1 }],
      }),
    )
    .result();
  assert.equal(result.stopReason, 'stop');
  assert.equal(result.content[0].type, 'text');
  const modelRequest = f.seen.find((r) => r.path === path)!;
  assert(modelRequest);
  assert.notEqual(modelRequest.socket, f.seen[0].socket);
  const events = traces.events('owner', 'run').events;
  const request = events.find((e) => e.kind === 'model.request')!;
  assert.deepEqual(
    traces.payloadValue('owner', 'run', request.payloadRef!),
    JSON.parse(modelRequest.body.toString()),
  );
  const observed = events.find((e) => e.kind === 'model.http_request')!;
  const observation = traces.payloadValue('owner', 'run', observed.payloadRef!) as {
    requestBody: { bytes: number; sha256: string };
  };
  assert.equal(observation.requestBody.bytes, modelRequest.body.length);
  assert.equal(observation.requestBody.sha256, hash(modelRequest.body));
  assert.equal(f.seen.filter((r) => r.path === path).length, 1);
});

test('only an explicit canonical429 not_started receipt can wait and issue another fresh POST with the original Request bytes', async (t) => {
  let calls = 0,
    submitted = 0,
    waits = 0;
  const f = await harness(t, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    if (++calls === 1) {
      res.statusCode = 429;
      res.end(
        JSON.stringify({ code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 1 }),
      );
    } else {
      submitted++;
      res.end('{"accepted":true}');
    }
  });
  const body = '{"messages":[{"role":"user","content":"exact original"}]}';
  const request = new Request(f.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    redirect: 'error',
  });
  const response = await gatewayFetch({
    backend: f.backend,
    onWait: () => {
      waits++;
    },
  })(request);
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(waits, 1);
  assert.equal(calls, 2);
  assert.equal(submitted, 1);
  assert.notEqual(f.seen[0].socket, f.seen[1].socket);
  assert(f.seen.every((r) => r.body.equals(Buffer.from(body))));
  assert.equal(await request.text(), body, 'The original replay source remains unconsumed');
});

for (const mode of ['http408', 'disconnect', 'partial-sse'] as const)
  test(`${mode} stays a single SDK attempt, with no new submission or zero-fee inference`, async (t) => {
    let calls = 0;
    const f = await harness(t, (_req, res) => {
      calls++;
      if (mode === 'http408') {
        res.writeHead(408, { 'content-type': 'application/json' });
        res.end('{"error":"Request Timeout","message":"Client Timeout","statusCode":408}');
      } else if (mode === 'disconnect') res.destroy();
      else {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[');
        setImmediate(() => res.destroy());
      }
    });
    const response = arkStream('synthetic-fixture')(
      gatewayModel(f.backend),
      normalizeContext({
        messages: [{ role: 'user', content: 'Single independent decision.', timestamp: 1 }],
      }),
    );
    const result = await response.result();
    assert.equal(result.stopReason, 'error');
    assert.equal(calls, 1);
    assert.equal(f.connections(), 1);
  });

test('SSE is streamed with backpressure and cancellation retires its own socket without replay', async (t) => {
  let sent = 0,
    closed = false;
  const f = await harness(t, async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.on('close', () => {
      closed = true;
    });
    const chunk = Buffer.from('data: ' + 'x'.repeat(65520) + '\n\n');
    for (; sent < 512 && !closed; sent++) {
      if (!res.write(chunk))
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
        });
    }
    if (!closed) res.end();
  });
  const response = await gatewayFetch({ backend: f.backend })(f.endpoint, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(closed, false, 'Headers resolve before the entire response ends');
  await delay(30);
  assert(sent < 512, 'An unread response must propagate backpressure');
  const reader = response.body!.getReader();
  const chunk = await reader.read();
  assert(!chunk.done);
  await reader.cancel();
  for (let i = 0; i < 100 && !closed; i++) await delay(5);
  assert(closed);
  assert.equal(f.seen.length, 1);
});

test('abort before dispatch or during headers/body is immediate and never reconnects', async (t) => {
  let received = 0,
    closed = 0;
  const f = await harness(t, async (req, res) => {
    received++;
    req.socket.on('close', () => closed++);
    if (received === 2) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
    }
  });
  const transport = gatewayFetch({ backend: f.backend });
  const already = new AbortController();
  already.abort();
  await assert.rejects(
    () => transport(f.endpoint, { method: 'POST', body: '{}', signal: already.signal }),
    { name: 'AbortError' },
  );
  assert.equal(f.connections(), 0);
  const waiting = new AbortController();
  const request = transport(f.endpoint, { method: 'POST', body: '{}', signal: waiting.signal });
  while (received < 1) await delay(5);
  waiting.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const streaming = new AbortController();
  const response = await transport(f.endpoint, {
    method: 'POST',
    body: '{}',
    signal: streaming.signal,
  });
  const reader = response.body!.getReader();
  await reader.read();
  streaming.abort();
  await assert.rejects(() => reader.read(), { name: 'AbortError' });
  for (let i = 0; i < 100 && closed < 2; i++) await delay(5);
  assert.equal(closed, 2);
  assert.equal(received, 2);
  assert.equal(f.connections(), 2);
});

test('known over2MiB bodies reject before opening a socket; redirects cannot replay a paid POST elsewhere', async (t) => {
  const f = await harness(t, (_req, res) => {
    res.writeHead(307, { location: '/other' });
    res.end();
  });
  const transport = gatewayFetch({ backend: f.backend });
  await assert.rejects(
    () =>
      transport(f.endpoint, { method: 'POST', body: 'x'.repeat(MAX_GATEWAY_REQUEST_BYTES + 1) }),
    /HTTP envelope/,
  );
  assert.equal(f.connections(), 0);
  await assert.rejects(
    () => transport(f.endpoint, { method: 'POST', body: '{}', redirect: 'error' }),
    /fetch failed/,
  );
  assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0].path, path);
});

test('an oversized streaming body stops on its first connection and cannot be relabeled unsubmitted or resent', async (t) => {
  let entered = 0,
    received = 0;
  const server = createServer((req) => {
    entered++;
    req.on('data', (chunk) => {
      received += chunk.length;
    });
    req.on('error', () => {});
  });
  let connections = 0;
  server.on('connection', () => connections++);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const backend = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(1024 * 1024));
      controller.close();
    },
  });
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', body, duplex: 'half' };
  let attempts = 0,
    waits = 0;
  await assert.rejects(
    () =>
      gatewayFetch({ backend, onAttempt: () => attempts++, onWait: () => waits++ })(
        backend + path,
        init,
      ),
    /fetch failed/,
  );
  await delay(10);
  assert.equal(attempts, 1);
  assert.equal(waits, 0);
  assert(connections <= 1);
  assert(entered <= 1);
  assert(received <= MAX_GATEWAY_REQUEST_BYTES);
});

test('remote HTTPS, non-model URLs, explicit proxy dispatchers and custom fetch functions keep their explicit behavior', async () => {
  const endpoint = new URL('http://127.0.0.1:12345' + path);
  const custom = {
    dispatch: () => {
      throw Error('Explicit custom dispatcher is never replaced');
    },
  };
  const explicit = { method: 'POST', body: '{}', dispatcher: custom, redirect: 'error' as const };
  assert.equal(freshGatewayRequestInit(endpoint, explicit, endpoint), explicit);
  for (const remote of ['https://api.example.test' + path, 'http://api.example.test' + path]) {
    const init = { method: 'POST', body: '{}', redirect: 'error' as const };
    assert.equal(freshGatewayRequestInit(remote, init, new URL(remote)), init);
  }
  const other = { method: 'POST', body: '{}' };
  assert.equal(
    freshGatewayRequestInit('http://127.0.0.1:12345/api/generations', other, endpoint),
    other,
  );
  let calls = 0;
  const fetch = gatewayFetch({
    backend: endpoint.origin,
    fetch: async (input, init) => {
      calls++;
      assert.equal(String(input), endpoint.href);
      assert.equal(init?.body, '{}');
      assert.equal((init as typeof explicit).dispatcher, custom);
      return Response.json({ custom: true });
    },
  });
  assert.equal((await fetch(endpoint, explicit)).status, 200);
  assert.equal(calls, 1);
});
