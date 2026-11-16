import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@earendil-works/pi-agent-core';
import { createApi, type ApiOptions } from '../apps/api/server.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import type { Usage } from '../packages/shared/types.ts';

const key = 'fixture-ark-provider-diagnostics-never-real-692731';
const otherSecret = 'fixture-provider-bearer-never-real';
const hidden = 'fixture-arbitrary-debug-must-not-be-published';
const nativeRequest = 'native-parameter-error-request';
const request = {
  model: 'doubao',
  messages: [{ role: 'user', content: 'Independent local HTTP fixture.' }],
  stream: true,
};

async function fixture(
  respond: (response: ServerResponse, body: Record<string, unknown>) => void | Promise<void>,
  options: Partial<ApiOptions> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-api-provider-diagnostics-'));
  const requests: Record<string, unknown>[] = [];
  const upstream = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as Record<string, unknown>;
    requests.push(body);
    await respond(res, body);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: key,
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    modelTimeoutMs: 1000,
    ...options,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const auth = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const headers = { authorization: 'Bearer ' + auth.token };
  return {
    api,
    auth,
    headers,
    requests,
    url: api.app.listeningOrigin,
    chat: () =>
      api.app.inject({
        method: 'POST',
        url: '/api/v1/chat/completions',
        headers,
        payload: request,
      }),
    async close() {
      api.app.server.closeAllConnections();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const streamDone =
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":12,"total_tokens":23}}\n\ndata: [DONE]\n\n';
async function settledUsage(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const deadline = Date.now() + 3000;
  let usage: Usage | undefined;
  while (Date.now() < deadline) {
    usage = f.api.store.get<Usage>('usage', id, 'system');
    if (usage && usage.status !== 'running') return usage;
    await delay(5);
  }
  assert.fail('The original model request did not settle: ' + JSON.stringify(usage));
}

test('a real proxy stream keeps producing beyond the configured deadline and preserves exact completion usage without retry', async () => {
  const timeout = 250;
  const f = await fixture(
    async (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.flushHeaders();
      for (let i = 0; i < 8 && !response.destroyed; i++) {
        response.write(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: i % 2 ? { content: 'piece-' + i } : { reasoning_content: 'thinking-' + i },
                },
              ],
            }) +
            '\n\n',
        );
        await delay(80);
      }
      if (!response.destroyed) response.end(streamDone);
    },
    { modelTimeoutMs: timeout },
  );
  try {
    const response = await fetch(f.url + '/api/v1/chat/completions', {
      method: 'POST',
      headers: { ...f.headers, 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    assert.equal(response.status, 200);
    const id = response.headers.get('x-request-id')!;
    const text = await response.text();
    assert(text.includes('piece-7'));
    assert(text.endsWith('data: [DONE]\n\n'));
    const usage = await settledUsage(f, id);
    assert.equal(usage.status, 'completed');
    assert.equal(usage.failureReason, undefined);
    assert(
      usage.durationMs! > timeout * 2,
      'continuous output must outlive the old total deadline',
    );
    assert.equal(usage.promptTokens, 11);
    assert.equal(usage.completionTokens, 12);
    assert.equal(usage.totalTokens, 23);
    assert.equal(f.requests.length, 1);
  } finally {
    await f.close();
  }
});

for (const cancelled of [false, true])
  test(
    'a real active stream ' +
      (cancelled ? 'honors client cancellation' : 'still times out when the upstream stalls') +
      ' and releases its model seat without replay',
    async () => {
      let responsive = false;
      const f = await fixture(
        (response) => {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('data: {"choices":[{"delta":{"content":"original-partial"}}]}\n\n');
          if (responsive) response.end(streamDone);
        },
        { modelTimeoutMs: cancelled ? 1000 : 150 },
      );
      try {
        const response = await fetch(f.url + '/api/v1/chat/completions', {
          method: 'POST',
          headers: { ...f.headers, 'content-type': 'application/json' },
          body: JSON.stringify(request),
        });
        const id = response.headers.get('x-request-id')!;
        if (cancelled) {
          const reader = response.body!.getReader();
          const first = await reader.read();
          assert(!first.done);
          await reader.cancel();
        } else await assert.rejects(response.text());
        const usage = await settledUsage(f, id);
        assert.equal(usage.status, cancelled ? 'cancelled' : 'failed');
        assert.equal(usage.failureReason, cancelled ? 'client_cancelled' : 'timeout');
        assert.equal(usage.totalTokens, undefined, 'partial output does not certify billing');
        assert.equal(f.requests.length, 1, 'the gateway must never retry the stalled request');
        responsive = true;
        const next = await f.chat();
        assert.equal(next.statusCode, 200);
        assert(next.body.includes('[DONE]'));
        assert.equal(
          f.requests.length,
          2,
          'only this explicit independent request uses the released seat',
        );
        assert.equal(
          (await settledUsage(f, id)).failureReason,
          usage.failureReason,
          'later activity cannot rewrite the old result',
        );
      } finally {
        await f.close();
      }
    },
  );

test('a streaming request with no upstream headers retains its bounded timeout and original failure record', async () => {
  const f = await fixture(() => {}, { modelTimeoutMs: 100 });
  try {
    const response = await f.chat();
    assert.equal(response.statusCode, 502);
    const usage = await settledUsage(f, response.json().requestId);
    assert.equal(usage.status, 'failed');
    assert.equal(usage.failureReason, 'timeout');
    assert.equal(usage.totalTokens, undefined);
    assert.equal(f.requests.length, 1);
  } finally {
    await f.close();
  }
});

function failedUsage(api: Awaited<ReturnType<typeof fixture>>['api'], id?: string) {
  const usages = api.store.list<Usage>('usage').filter((usage) => usage.capability === 'chat');
  assert.equal(usages.length, 1, 'one dispatch must retain exactly one native usage record');
  const usage = usages[0];
  if (id) assert.equal(usage.id, id);
  assert.equal(usage.status, 'upstream_400');
  assert.equal(usage.upstreamStatus, 400);
  assert.equal(usage.failureReason, 'upstream_error');
  assert.equal(usage.promptTokens, undefined);
  assert.equal(usage.completionTokens, undefined);
  assert.equal(usage.totalTokens, undefined, 'rejection does not certify zero billed tokens');
  return usage;
}

function noSecrets(text: string) {
  for (const value of [
    key,
    otherSecret,
    hidden,
    encodeURIComponent(key),
    Buffer.from(key).toString('base64'),
    Buffer.from(key).toString('base64url'),
    'private.example.test',
    'signed-url-secret',
    'U0VDUkVUX0FVRElPX0JZVEVT',
    'Bearer ',
  ])
    assert(!text.includes(value), 'diagnostic must omit credentials, opaque data and URLs');
}

test('real createApi → Pi/SDK keeps the safe HTTP400 parameter cause without retrying', async () => {
  const f = await fixture((response) => {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          code: 'InvalidParameter.ToolChoice',
          param: 'tool_choice',
          message: 'The tool_choice object is unsupported in thinking mode.',
        },
        request_id: nativeRequest,
      }),
    );
  });
  try {
    let responseStatus: number | undefined;
    let responseHeaders: Headers | undefined;
    let apiError: { error: string; requestId: string } | undefined;
    const agent = new Agent({
      initialState: {
        systemPrompt: 'Run the local diagnostic fixture.',
        model: gatewayModel(f.url),
      },
      streamFn: (model, context, options) =>
        arkStream(f.auth.token)(model, context, {
          ...options,
          fetch: async (input, init) => {
            const response = await fetch(input, init);
            responseStatus = response.status;
            responseHeaders = response.headers;
            apiError = await response.clone().json();
            return response;
          },
        }),
    });
    await agent.prompt('Send this new independent request once.');
    const result = agent.state.messages.at(-1);
    assert.equal(result?.role, 'assistant');
    assert(result?.role === 'assistant');
    assert.equal(result.stopReason, 'error');
    assert.match(result.errorMessage!, /InvalidParameter.ToolChoice/);
    assert.match(result.errorMessage!, /tool_choice/);
    assert.match(result.errorMessage!, /unsupported in thinking mode/);
    assert.match(result.errorMessage!, /native-parameter-error-request/);
    assert.equal(responseStatus, 400);
    assert(apiError);
    assert.equal(responseHeaders!.get('x-request-id'), apiError.requestId);
    assert.equal(
      decodeURIComponent(responseHeaders!.get('x-lightmao-model-id')!),
      f.requests[0].model,
    );
    assert.match(responseHeaders!.get('x-lightmao-model-revision')!, /^\d+$/);
    assert.equal(f.requests.length, 1, 'the SDK and gateway must not retry an upstream400');
    failedUsage(f.api, apiError.requestId);
  } finally {
    await f.close();
  }
});

test('only bounded provider fields survive secrets, signed URLs, data URIs and nested debug objects', async () => {
  const f = await fixture((response) => {
    response.writeHead(400, {
      'content-type': 'application/json',
      'x-request-id': 'upstream-header-request',
      'set-cookie': hidden,
    });
    response.end(
      JSON.stringify({
        error: {
          code: 'InvalidParameter.Size',
          param: 'size',
          type: 'invalid_request_error',
          message: `Unsupported dimensions 720x1558. Bearer ${otherSecret}; key=${key}; encoded=${Buffer.from(key).toString('base64')}; source=https://private.example.test/image?token=${key}&Signature=signed-url-secret; audio=data:audio/wav;base64,U0VDUkVUX0FVRElPX0JZVEVT`,
          api_key: key,
          raw: hidden,
        },
        debug: { prompt: hidden, authorization: 'Bearer ' + key },
      }),
    );
  });
  try {
    const result = await f.chat();
    assert.equal(result.statusCode, 400);
    const body = result.json();
    assert.match(body.error, /InvalidParameter.Size/);
    assert.match(body.error, /720x1558/);
    assert.match(body.error, /"param":"size"/);
    assert.match(body.error, /upstream-header-request/);
    assert(Buffer.byteLength(result.body) < 4000);
    noSecrets(result.body);
    noSecrets(JSON.stringify(f.api.store.list<Usage>('usage')));
    failedUsage(f.api, body.requestId);
    assert.equal(f.requests.length, 1);
  } finally {
    await f.close();
  }
});

for (const [name, contentType, body] of [
  ['HTML', 'text/html', '<html><body>private-html-not-a-diagnostic</body></html>'],
  ['truncated JSON', 'application/json', '{"error":{"message":"partial-private-body'],
  ['empty body', 'application/json', ''],
] as const)
  test(`${name} is omitted while original HTTP400 and native request headers remain`, async () => {
    const f = await fixture((response) => {
      response.writeHead(400, { 'content-type': contentType, 'x-request-id': nativeRequest });
      response.end(body);
    });
    try {
      const result = await f.chat();
      assert.equal(result.statusCode, 400);
      assert.match(result.json().error, /omitted_unreadable_or_over_limit/);
      assert.match(result.json().error, /native-parameter-error-request/);
      assert(!result.body.includes('private-html-not-a-diagnostic'));
      assert(!result.body.includes('partial-private-body'));
      assert(!result.body.includes('<html>'));
      assert(result.headers['x-lightmao-model-id']);
      failedUsage(f.api, result.json().requestId);
      assert.equal(f.requests.length, 1);
    } finally {
      await f.close();
    }
  });

test('over16KiB diagnostic cancels an open body rather than waiting or echoing its prefix', async () => {
  let closed!: () => void;
  const bodyClosed = new Promise<void>((resolve) => (closed = resolve));
  const f = await fixture((response) => {
    response.on('close', closed);
    response.writeHead(400, { 'content-type': 'application/json', 'x-request-id': nativeRequest });
    response.write('{"error":{"message":"private-oversized-prefix-' + 'x'.repeat(17000));
    // The response deliberately remains open after exceeding the diagnostic bound.
  });
  try {
    const result = await f.chat();
    assert.equal(result.statusCode, 400);
    assert.match(result.json().error, /omitted_unreadable_or_over_limit/);
    assert(!result.body.includes('private-oversized-prefix'));
    assert(Buffer.byteLength(result.body) < 2000);
    await bodyClosed;
    failedUsage(f.api, result.json().requestId);
    assert.equal(f.requests.length, 1);
  } finally {
    await f.close();
  }
});

test('unauthenticated requests do not contact the provider or create usage', async () => {
  const f = await fixture(() => assert.fail('unauthenticated request reached upstream'));
  try {
    const result = await f.api.app.inject({
      method: 'POST',
      url: '/api/v1/chat/completions',
      headers: { authorization: 'Bearer fixture-invalid-token' },
      payload: request,
    });
    assert.equal(result.statusCode, 401);
    assert.equal(f.requests.length, 0);
    assert.equal(f.api.store.list('usage').length, 0);
  } finally {
    await f.close();
  }
});

for (const cancelled of [false, true])
  test(`diagnostic-body ${cancelled ? 'client cancellation' : 'timeout'} retains the original failure class and never retries`, async () => {
    let opened!: () => void;
    const bodyOpened = new Promise<void>((resolve) => (opened = resolve));
    const f = await fixture(
      (response) => {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.write('{"error":{"message":"incomplete');
        opened();
      },
      { modelTimeoutMs: cancelled ? 5000 : 100 },
    );
    try {
      const controller = new AbortController();
      const pending = fetch(f.url + '/api/v1/chat/completions', {
        method: 'POST',
        headers: { ...f.headers, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      // Attach the rejection handler before triggering the native socket cancellation.
      const outcome = pending.then(
        (response) => response,
        () => undefined,
      );
      await bodyOpened;
      if (cancelled) controller.abort();
      const response = await outcome;
      if (cancelled) assert.equal(response, undefined);
      else {
        assert.equal(response?.status, 502);
        assert(!JSON.stringify(await response!.json()).includes('incomplete'));
      }
      let usage: Usage | undefined;
      for (let index = 0; index < 100; index++) {
        usage = f.api.store.list<Usage>('usage').find((value) => value.capability === 'chat');
        if (usage && usage.status !== 'running' && usage.status !== 'upstream_400') break;
        await delay(5);
      }
      assert.equal(usage?.status, cancelled ? 'cancelled' : 'failed');
      assert.equal(usage?.failureReason, cancelled ? 'client_cancelled' : 'timeout');
      assert.equal(usage?.upstreamStatus, 400, 'the received HTTP status remains native metadata');
      assert.equal(usage?.totalTokens, undefined);
      assert.equal(f.requests.length, 1);
    } finally {
      await f.close();
    }
  });
