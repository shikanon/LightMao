import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { normalizeContext } from '@earendil-works/pi-ai';
import { gatewayFetch, type GatewayTransportHooks } from '../apps/agent/gateway-transport.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

const backend = 'http://127.0.0.1:12345';
const endpoint = backend + '/api/v1/chat/completions';
const queued = () =>
  Response.json(
    { code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 60_000 },
    { status: 429 },
  );
async function until(check: () => boolean) {
  for (let i = 0; i < 30 && !check(); i++) await flush();
  assert(check(), 'Synthetic fetch/stream phase should finish without real sleeping');
}
function deadline(controller: AbortController) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const phases: string[] = [];
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const hooks: GatewayTransportHooks = {
    onAttempt: () => {
      clear();
      phases.push('attempt');
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 45_000);
    },
    onWait: (receipt) => {
      assert.equal(receipt.submission, 'not_started');
      clear();
      phases.push('wait');
    },
  };
  return { hooks, clear, phases, timedOut: () => timedOut };
}

test(
  'a verified60s pre-submission wait consumes none of the45s active model deadline',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const clock = deadline(controller);
    t.after(() => {
      clock.clear();
      controller.abort();
    });
    let calls = 0;
    const transport = gatewayFetch({
      backend,
      signal: controller.signal,
      ...clock.hooks,
      fetch: async () => (++calls === 1 ? queued() : Response.json({ accepted: true })),
    });
    const request = transport(endpoint, {
      method: 'POST',
      body: '{"messages":[]}',
      signal: controller.signal,
    });
    await until(() => clock.phases.includes('wait'));
    assert.deepEqual(clock.phases, ['attempt', 'wait']);
    t.mock.timers.tick(45_000);
    await flush();
    assert.equal(controller.signal.aborted, false);
    assert.equal(calls, 1);
    t.mock.timers.tick(15_000);
    const response = await request;
    clock.clear();
    assert.equal(response.status, 200);
    assert.deepEqual(clock.phases, ['attempt', 'wait', 'attempt']);
    assert.equal(calls, 2);
    assert.equal(clock.timedOut(), false);
  },
);

test(
  'the next ambiguous/submitted dispatch gets its own45s timeout and a lost response never starts another attempt',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const clock = deadline(controller);
    t.after(() => {
      clock.clear();
      controller.abort();
    });
    let calls = 0;
    const transport = gatewayFetch({
      backend,
      signal: controller.signal,
      ...clock.hooks,
      fetch: async (_input, init) => {
        if (++calls === 1) return queued();
        return new Promise<Response>((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
            once: true,
          }),
        );
      },
    });
    const request = transport(endpoint, { signal: controller.signal });
    const rejected = assert.rejects(request, { name: 'AbortError' });
    await until(() => clock.phases.includes('wait'));
    t.mock.timers.tick(60_000);
    await until(() => calls === 2);
    t.mock.timers.tick(44_999);
    assert.equal(controller.signal.aborted, false);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(clock.timedOut(), true);
    assert.equal(calls, 2);
    assert.deepEqual(clock.phases, ['attempt', 'wait', 'attempt']);
  },
);

test('untrusted/body-only receipts, upstream429 and transport errors never report a safe wait or replay', async () => {
  for (const [url, status, receipt] of [
    [endpoint, 429, { code: 'UPSTREAM_ERROR', submission: 'unknown', retryAfterMs: 1 }],
    [endpoint, 429, { code: 'MODEL_RATE_WAIT', submission: 'unknown', retryAfterMs: 1 }],
    [endpoint, 400, { code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 1 }],
    [
      backend + '/api/generations',
      429,
      { code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 1 },
    ],
    [endpoint, 429, { code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: '1' }],
    [endpoint, 429, { code: 'MODEL_RATE_WAIT', submission: 'not_started', retryAfterMs: 60_001 }],
  ] as const) {
    let calls = 0,
      attempts = 0,
      waits = 0;
    const response = await gatewayFetch({
      backend,
      onAttempt: () => {
        attempts++;
      },
      onWait: () => {
        waits++;
      },
      fetch: async () => {
        calls++;
        return Response.json(receipt, { status });
      },
    })(url);
    assert.equal(response.status, status);
    assert.equal(calls, 1);
    assert.equal(attempts, 1);
    assert.equal(waits, 0);
  }
  let attempts = 0,
    waits = 0;
  await assert.rejects(
    gatewayFetch({
      backend,
      onAttempt: () => {
        attempts++;
      },
      onWait: () => {
        waits++;
      },
      fetch: async () => {
        throw Error('Unknown transport after dispatch');
      },
    })(endpoint),
    /Unknown transport/,
  );
  assert.equal(attempts, 1);
  assert.equal(waits, 0);
});

test('parent cancellation during a verified wait is immediate and cannot dispatch again', async () => {
  const controller = new AbortController();
  let attempts = 0,
    waits = 0,
    calls = 0;
  const request = gatewayFetch({
    backend,
    signal: controller.signal,
    onAttempt: () => {
      attempts++;
    },
    onWait: () => {
      waits++;
      controller.abort();
    },
    fetch: async () => {
      calls++;
      return queued();
    },
  })(endpoint, { signal: controller.signal });
  await assert.rejects(request, { name: 'AbortError' });
  assert.equal(attempts, 1);
  assert.equal(waits, 1);
  assert.equal(calls, 1);
  const already = new AbortController();
  already.abort();
  await assert.rejects(
    gatewayFetch({
      backend,
      onAttempt: () => {
        attempts++;
      },
      fetch: async () => {
        calls++;
        return queued();
      },
    })(endpoint, { signal: already.signal }),
    { name: 'AbortError' },
  );
  assert.equal(attempts, 1);
  assert.equal(calls, 1);
});

test(
  'actual SDK receives host-only timing hooks through arkStream and preserves one unchanged body across verified gateway waiting',
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const controller = new AbortController();
    const clock = deadline(controller);
    t.after(() => {
      clock.clear();
      controller.abort();
    });
    const bodies: string[] = [];
    const context = normalizeContext({
      systemPrompt: 'Keep original Goal and unknown receipts.',
      messages: [{ role: 'user', content: 'New independent work.', timestamp: 1 }],
    });
    const response = arkStream('fixture-token', clock.hooks)(gatewayModel(backend), context, {
      signal: controller.signal,
      fetch: async (_input, init) => {
        bodies.push(String(init?.body));
        if (bodies.length === 1) return queued();
        return new Response(
          'data: ' +
            JSON.stringify({
              id: 'queue-fixture',
              model: 'doubao',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'Done; no acceptance granted.' },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\ndata: ' +
            JSON.stringify({
              id: 'queue-fixture',
              model: 'doubao',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            }) +
            '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    await until(() => clock.phases.includes('wait'));
    t.mock.timers.tick(60_000);
    const result = await response.result();
    clock.clear();
    assert.equal(result.stopReason, 'stop');
    assert.equal(clock.timedOut(), false);
    assert.deepEqual(clock.phases, ['attempt', 'wait', 'attempt']);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    assert(!bodies[0].includes('onAttempt'));
    assert(!bodies[0].includes('onWait'));
  },
);
