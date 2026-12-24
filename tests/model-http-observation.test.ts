import { test } from 'node:test';
import Fastify from 'fastify';
import { transportCode } from '../packages/shared/transport-code.ts';
import { installRuntimeDiagnostics } from '../apps/agent/runtime-diagnostics.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeContext, type Context } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Store } from '../packages/shared/store.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import {
  observeModelHttp,
  MODEL_HTTP_OBSERVATION_LIMITS,
  type ModelHttpObservation,
} from '../apps/agent/model-http-observation.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

test('HTTP error metadata retains the unconsumed original response and bounded receipt, without URL credentials or arbitrary body/header text', async () => {
  const secret = 'fixture-private-value';
  const raw = JSON.stringify({
    code: 'MODEL_CAPACITY_WAIT',
    submission: 'not_started',
    retryAfterMs: 10,
    error: secret,
  });
  const response = new Response(raw, {
    status: 429,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': 'original-request',
      'set-cookie': secret,
      connection: 'close',
    },
  });
  const events: ModelHttpObservation[] = [];
  const input = 'https://user:password@example.test/api/v1/chat/completions?key=' + secret;
  const controller = new AbortController();
  const init = {
    method: 'POST',
    headers: { authorization: secret },
    body: '{}',
    signal: controller.signal,
  };
  let calls = 0;
  const observed = observeModelHttp({
    observe: (value) => events.push(value),
    fetch: async (url, args) => {
      calls++;
      assert.equal(url, input);
      assert.equal(args, init);
      return response;
    },
  });
  assert.equal(await observed(input, init), response);
  assert.equal(calls, 1, 'Observation must never authorize or issue a retry');
  assert.equal(response.bodyUsed, false);
  assert.equal(await response.text(), raw);
  assert.equal(events.length, 2);
  assert.equal(events[0].requestBody?.bytes, 2);
  assert.equal(events[0].requestBody?.sha256, hash('{}'));
  const event = events.find((e) => e.phase === 'http_response')!;
  assert.equal(event.status, 429);
  assert.equal(event.headers?.requestId, 'original-request');
  assert.equal(event.body?.sha256, hash(raw));
  assert.equal(event.body?.complete, true);
  assert.deepEqual(event.body?.receipt, {
    code: 'MODEL_CAPACITY_WAIT',
    submission: 'not_started',
    retryAfterMs: 10,
  });
  assert.equal(event.feeState, 'unverified');
  assert.equal(event.grantsRetry, false);
  assert.equal(event.grantsAcceptance, false);
  const saved = JSON.stringify(events);
  for (const value of [secret, 'password', 'set-cookie', 'authorization', '?key='])
    assert(!saved.includes(value));
  assert.deepEqual(event.endpoint, { origin: 'https://example.test', route: 'chat_completions' });
});

test('large and stalled error bodies have explicit partial proofs and never stall the original SDK response', async () => {
  for (const mode of ['large', 'stalled'] as const) {
    let control: ReadableStreamDefaultController<Uint8Array> | undefined;
    const raw = 'private-server-body-'.repeat(1000);
    const body =
      mode === 'large'
        ? raw
        : new ReadableStream<Uint8Array>({
            start(c) {
              control = c;
            },
          });
    const response = new Response(body, { status: 503 });
    const events: ModelHttpObservation[] = [];
    const observed = observeModelHttp({
      fetch: async () => response,
      observe: (v) => events.push(v),
    });
    const started = Date.now();
    const result = await observed('http://example.test/api/v1/chat/completions');
    assert(Date.now() - started < 3000);
    assert.equal(result, response);
    assert.equal(result.bodyUsed, false);
    const event = events.find((e) => e.phase === 'http_response')!;
    assert.equal(event.body?.complete, false);
    assert.equal(event.body?.sha256, undefined);
    assert(event.body?.prefixSha256);
    assert((event.body?.observedBytes || 0) <= MODEL_HTTP_OBSERVATION_LIMITS.bytes);
    assert.equal(event.body?.stoppedBy, mode === 'large' ? 'bytes' : 'deadline');
    control?.close();
    assert.equal(await result.text(), mode === 'large' ? raw : '');
  }
});

test('transport rejection is observed once, preserves the actual thrown error and never treats abort or no response as no fee', async () => {
  const error = Object.assign(new TypeError('Do not copy private transport text'), {
    cause: { code: 'ECONNRESET' },
  });
  const controller = new AbortController();
  controller.abort();
  const events: ModelHttpObservation[] = [];
  let calls = 0;
  const observed = observeModelHttp({
    fetch: async () => {
      calls++;
      throw error;
    },
    observe: (v) => events.push(v),
  });
  await assert.rejects(
    observed('http://example.test', { signal: controller.signal }),
    (e) => e === error,
  );
  assert.equal(calls, 1);
  assert.equal(events.length, 2);
  assert.equal(events[1].phase, 'fetch_error');
  assert(Number.isFinite(events[1].durationMs));
  assert.deepEqual(events[1].error, { name: 'TypeError', code: 'ECONNRESET', aborted: true });
  assert.equal(events[1].feeState, 'unverified');
  assert.equal(events[1].grantsRetry, false);
  assert(!JSON.stringify(events).includes('private transport text'));
});

for (const status of [408, 502, 200]) {
  test(`actual Pi SDK HTTP${status} has an owner-scoped immutable boundary event even when the SDK success hook cannot run`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lightmao-http-trace-'));
    const store = new Store(join(dir, 'local.sqlite'));
    const trace = new TraceService(store);
    const requests: {
      authorization: string | undefined;
      trace: string | undefined;
      span: string | undefined;
      body: string;
    }[] = [];
    const body = JSON.stringify({ error: status === 408 ? 'Request Timeout' : 'upstream failure' });
    const server = createServer(async (req, res) => {
      let data = '';
      for await (const part of req) data += part;
      requests.push({
        authorization: req.headers.authorization,
        trace: req.headers['x-lightmao-trace-id'] as string,
        span: req.headers['x-lightmao-span-id'] as string,
        body: data,
      });
      res.statusCode = status;
      if (status === 200) {
        res.setHeader('content-type', 'text/event-stream');
        res.setHeader('x-request-id', 'successful-request');
        res.end(
          'data: {"id":"fixture","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"known result"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\ndata: [DONE]\n\n',
        );
      } else {
        res.setHeader('content-type', 'application/json');
        if (status === 502) res.setHeader('x-request-id', 'backend-admission-request');
        res.end(body);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      trace.start({ owner: 'owner', project: 'project', session: 'session', run: 'run' });
      let successHooks = 0,
        customFetchCalls = 0;
      const model = gatewayModel(
        `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        64000,
        4096,
      );
      const privateThinking = 'fixture-private-reasoning-'.repeat(300);
      const context: Context = {
        messages: [
          { role: 'user', content: 'Only exercise the local HTTP fixture.', timestamp: Date.now() },
        ],
      };
      if (status === 408) {
        context.tools = [
          {
            name: 'observe',
            description: 'Local fixture observation',
            parameters: Type.Object({}),
          },
        ];
        context.messages.push(
          {
            role: 'assistant',
            api: 'openai-completions',
            model: model.id,
            provider: model.provider,
            timestamp: Date.now(),
            stopReason: 'toolUse',
            content: [
              {
                type: 'thinking',
                thinking: privateThinking,
                thinkingSignature: 'reasoning_content',
              },
              { type: 'toolCall', id: 'fixture-observe', name: 'observe', arguments: {} },
            ],
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          },
          {
            role: 'toolResult',
            toolCallId: 'fixture-observe',
            toolName: 'observe',
            isError: false,
            content: [{ type: 'text', text: 'Observed in the local fixture.' }],
            timestamp: Date.now(),
          },
        );
      }
      const result = await trace
        .wrap('owner', 'run', arkStream('fixture-bearer-only'))(model, normalizeContext(context), {
          fetch: async (input, init) => {
            customFetchCalls++;
            return fetch(input, init);
          },
          onResponse: () => {
            successHooks++;
          },
        })
        .result();
      assert.equal(customFetchCalls, 1);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].trace, 'run');
      assert(requests[0].span);
      assert.equal(requests[0].authorization, 'Bearer fixture-bearer-only');
      const page = trace.page('owner', 'run', 0, 100);
      assert.equal(page.integrity, true);
      const requestEvents = page.events.filter((e) => e.kind === 'model.http_request');
      assert.equal(requestEvents.length, 1);
      const sent = JSON.parse(trace.read('owner', 'run', requestEvents[0].payloadRef!).text);
      assert.equal(sent.requestBody.sha256, hash(requests[0].body));
      assert.equal(sent.requestBody.bytes, Buffer.byteLength(requests[0].body));
      assert.equal(sent.requestBody.scope, 'fetch_input_body_only_not_headers_or_wire');
      if (status === 408) {
        assert(
          requests[0].body.includes(privateThinking),
          'The actual SDK must replay its same-model reasoning',
        );
        const archived = page.events.find((e) => e.kind === 'model.request')!;
        assert(!trace.read('owner', 'run', archived.payloadRef!).text.includes(privateThinking));
        assert(!JSON.stringify(sent).includes(privateThinking));
      }
      const boundaries = page.events.filter((e) => e.kind === 'model.http_response');
      assert.equal(boundaries.length, status === 200 ? 0 : 1);
      assert.equal(successHooks, status === 200 ? 1 : 0);
      assert.equal(result.stopReason, status === 200 ? 'stop' : 'error');
      if (status !== 200) {
        const event = boundaries[0],
          proof = JSON.parse(trace.read('owner', 'run', event.payloadRef!).text);
        assert.equal(event.spanId, requests[0].span);
        assert.equal(proof.status, status);
        assert.equal(
          proof.headers.requestId,
          status === 502 ? 'backend-admission-request' : undefined,
        );
        assert.equal(proof.body.sha256, hash(body));
        assert.equal(proof.feeState, 'unverified');
        assert.equal(proof.grantsRetry, false);
        assert(!JSON.stringify(proof).includes('fixture-bearer-only'));
        assert.throws(() => trace.read('other', 'run', event.payloadRef!), /不存在/);
        assert.throws(() => store.remove('trace-event', event.id, 'owner'), /immutable/);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      trace.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('agent diagnostics correlate local and backend failures without logging URLs or exception text', async () => {
  const app = Fastify();
  const events: object[] = [];
  const observe = installRuntimeDiagnostics(app, event => events.push(event));
  const failure = new Error('private transport details', {
    cause: new Error('private host', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
  });
  assert.equal(transportCode(failure), 'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(transportCode({ name: 'TimeoutError', code: 23 }), 'TimeoutError');
  assert.equal(transportCode({ code: 'private' }), undefined);
  app.get('/sessions/:session', async (req, reply) => {
    observe('/api/account/local-session', performance.now(), undefined, failure, req.id);
    return reply.code(503).send({ error: 'private body' });
  });
  try {
    const res = await app.inject('/sessions/private-id?key=private-key');
    assert.equal(res.statusCode, 503);
    assert.equal(events.length, 3);
    assert.deepEqual(events[0], { stage: 'agent_ready' });
    assert.equal((events[1] as { requestId: string }).requestId, (events[2] as { requestId: string }).requestId);
    const log = JSON.stringify(events);
    assert.match(log, /UND_ERR_CONNECT_TIMEOUT/);
    assert.match(log, /local_http/);
    assert.match(log, /sessions\/:session/);
    assert.doesNotMatch(log, /private/);
  } finally {
    await app.close();
  }
});
