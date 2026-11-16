import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gatewayFetch } from '../apps/agent/gateway-transport.ts';
const backend = 'http://127.0.0.1:12345',
  endpoint = backend + '/api/v1/chat/completions';
test('explicit authenticated-gateway pre-submission waits can exceed former step thresholds and preserve a replayable request body', async () => {
  let calls = 0,
    waits = 0;
  const request = new Request(endpoint, { method: 'POST', body: '{"stream":true}' });
  const transport = gatewayFetch({
    backend,
    onWait: () => {
      waits++;
    },
    fetch: (async (input) => {
      assert.equal(await (input as Request).text(), '{"stream":true}');
      return ++calls <= 70
        ? Response.json(
            { code: 'MODEL_CAPACITY_WAIT', submission: 'not_started', retryAfterMs: 1 },
            { status: 429 },
          )
        : Response.json({ accepted: true });
    }) as typeof fetch,
  });
  assert.equal((await transport(request)).status, 200);
  assert.equal(calls, 71);
  assert.equal(waits, 70);
});
test('upstream throttling, unknown outcomes, non-gateway paths and network errors are not automatically replayed', async () => {
  for (const [url, receipt] of [
    [endpoint, { code: 'UPSTREAM_ERROR', submission: 'unknown', retryAfterMs: 1 }],
    [endpoint, { code: 'MODEL_CAPACITY_WAIT', submission: 'submitted', retryAfterMs: 1 }],
    [
      backend + '/api/generations',
      { code: 'MODEL_CAPACITY_WAIT', submission: 'not_started', retryAfterMs: 1 },
    ],
  ] as const) {
    let calls = 0;
    const response = await gatewayFetch({
      backend,
      fetch: (async () => {
        calls++;
        return Response.json(receipt, { status: 429 });
      }) as typeof fetch,
    })(url);
    assert.equal(response.status, 429);
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(
    gatewayFetch({
      backend,
      fetch: (async () => {
        calls++;
        throw Error('connection lost after send');
      }) as typeof fetch,
    })(endpoint),
    /connection lost/,
  );
  assert.equal(calls, 1);
});
test('cancelling a capacity wait does not submit another request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const promise = gatewayFetch({
    backend,
    signal: controller.signal,
    onWait: () => controller.abort(),
    fetch: (async () => {
      calls++;
      return Response.json(
        {
          code: 'MODEL_RATE_WAIT',
          submission: 'not_started',
          retryAfterMs: 10000,
        },
        { status: 429 },
      );
    }) as typeof fetch,
  })(endpoint);
  await assert.rejects(promise, { name: 'AbortError' });
  assert.equal(calls, 1);
});
