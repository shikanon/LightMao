import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { Agent } from '@earendil-works/pi-agent-core';
import { gatewayFetch } from '../apps/agent/gateway-transport.ts';
import { arkStream, gatewayModel, gatewayRecompositionModel } from '../apps/agent/provider.ts';

const path = '/api/v1/context-recomposition/chat/completions' as const;
type RequestReceipt = { url: string; body: string; connection: Socket; connectionHeader?: string };

async function backend(
  t: TestContext,
  respond: (request: IncomingMessage, response: ServerResponse, index: number) => void,
) {
  const receipts: RequestReceipt[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    receipts.push({
      url: request.url!,
      body: Buffer.concat(chunks).toString('utf8'),
      connection: request.socket,
      connectionHeader: request.headers.connection,
    });
    respond(request, response, receipts.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { origin: 'http://127.0.0.1:' + address.port, receipts };
}

function stream(response: ServerResponse) {
  const chunk = (delta: object, finish: string | null, usage?: object) =>
    'data: ' +
    JSON.stringify({
      id: 'fake-seed',
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    }) +
    '\n\n';
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'x-lightmao-model-id': 'doubao-seed-evolving',
    'x-lightmao-model-revision': '1',
  });
  response.end(
    chunk(
      {
        role: 'assistant',
        content: JSON.stringify({
          items: [{ kind: 'reported', text: 'Synthetic reports only.', sourceRefs: ['p1'] }],
        }),
      },
      null,
    ) +
      chunk({}, 'stop', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }) +
      'data: [DONE]\n\n',
  );
}

test('real Pi role request waits only on known not_started and resends identical bytes on a fresh local connection', async (t) => {
  const f = await backend(t, (_request, response, index) => {
    if (index === 1) {
      response.writeHead(429, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ code: 'MODEL_CAPACITY_WAIT', submission: 'not_started', retryAfterMs: 1 }),
      );
    } else stream(response);
  });
  const model = gatewayRecompositionModel(f.origin, 258_000, 8192),
    main = gatewayModel(f.origin, 1_024_000, 128_000, 'deepseek-v4-1-flash-261017');
  assert.equal(model.provider, 'lightmao:doubao-seed-evolving');
  assert.equal(model.baseUrl, f.origin + '/api/v1/context-recomposition');
  assert.equal(model.reasoning, false);
  assert.equal(main.provider, 'lightmao:deepseek-v4-1-flash-261017');
  assert.equal(main.baseUrl, f.origin + '/api/v1');
  assert.equal(main.reasoning, true);
  let attempts = 0,
    waits = 0;
  const headers: string[] = [];
  const agent = new Agent({
    initialState: { model, tools: [], systemPrompt: 'SYNTHETIC_NARROW_ROLE', thinkingLevel: 'off' },
    streamFn: arkStream('fixture-token-only', {
      onAttempt: () => attempts++,
      onWait: () => waits++,
    }),
    identity: { attribution: null },
    onPayload: (payload) => ({
      ...(payload as object),
      reasoning_effort: 'none',
      response_format: { type: 'json_object' },
    }),
    onResponse: (response) => {
      headers.push(response.headers['x-lightmao-model-id']);
    },
    finishTurn: () => ({ action: 'end' }),
  });
  await agent.prompt('  {"groups":[{"text":"原始数据\\nexact"}]}  ');
  assert.equal(agent.state.messages.at(-1)?.role, 'assistant');
  const last = agent.state.messages.at(-1);
  assert(last?.role === 'assistant');
  assert.equal(last.stopReason, 'stop');
  assert.equal(last.provider, model.provider);
  assert.equal(attempts, 2);
  assert.equal(waits, 1);
  assert.equal(f.receipts.length, 2);
  assert(f.receipts.every((receipt) => receipt.url === path));
  assert.equal(
    f.receipts[0].body,
    f.receipts[1].body,
    'No payload reserialization on capacity wait',
  );
  assert.notEqual(
    f.receipts[0].connection,
    f.receipts[1].connection,
    'A new TCP socket is actually used',
  );
  assert(f.receipts.every((receipt) => receipt.connectionHeader === 'close'));
  assert(headers.includes('doubao-seed-evolving'));
  const payload = JSON.parse(f.receipts[0].body);
  assert.equal(payload.reasoning_effort, 'none');
  assert.deepEqual(payload.response_format, { type: 'json_object' });
});

test('role ingress408, a lost response and an ordinary upstream429 are returned once without retry', async (t) => {
  for (const outcome of ['native408', 'lost-response', 'upstream429'] as const) {
    await t.test(outcome, async (t) => {
      const f = await backend(t, (request, response) => {
        if (outcome === 'lost-response') return request.socket.destroy();
        response.writeHead(outcome === 'native408' ? 408 : 429, {
          'content-type': 'application/json',
        });
        response.end(JSON.stringify({ error: outcome, code: 'provider_rate_limit' }));
      });
      let waits = 0;
      const agent = new Agent({
        initialState: {
          model: gatewayRecompositionModel(f.origin, 258_000, 8192),
          tools: [],
          thinkingLevel: 'off',
        },
        streamFn: arkStream('fixture-token-only', { onWait: () => waits++ }),
        identity: { attribution: null },
        finishTurn: () => ({ action: 'end' }),
      });
      let thrown: unknown;
      try {
        await agent.prompt('Synthetic bounded request');
      } catch (error) {
        thrown = error;
      }
      const last = agent.state.messages.at(-1);
      assert(thrown || (last?.role === 'assistant' && last.stopReason === 'error'));
      assert.equal(f.receipts.length, 1);
      assert.equal(f.receipts[0].url, path);
      assert.equal(waits, 0);
    });
  }
});

test('a typed not_started body on the standard route or a query variant cannot authorize role-endpoint retries', async (t) => {
  const f = await backend(t, (_request, response) => {
    response.writeHead(429, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 1 }),
    );
  });
  let waits = 0;
  const transport = gatewayFetch({
    backend: f.origin,
    completionPath: path,
    onWait: () => waits++,
  });
  for (const wrong of ['/api/v1/chat/completions', path + '?other=1']) {
    const before = f.receipts.length;
    const response = await transport(f.origin + wrong, { method: 'POST', body: '{"exact":true}' });
    assert.equal(response.status, 429);
    await response.text();
    assert.equal(f.receipts.length, before + 1);
  }
  assert.equal(waits, 0);
});
