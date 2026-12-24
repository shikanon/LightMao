import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Agent } from '@earendil-works/pi-agent-core';
import { arkStream, gatewayRecompositionModel } from '../apps/agent/provider.ts';
import { recompositionPrompt } from '../apps/agent/conversation-context.ts';
import { createApi, type ApiOptions } from '../apps/api/server.ts';
import { DEFAULT_AGENT_MODEL, DEFAULT_VISION_MODEL, maxGoalSummaryVisibleChars } from '../packages/shared/model-budget.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import type { Usage } from '../packages/shared/types.ts';

const endpoint = '/api/v1/context-recomposition/chat/completions';
const upstream = 'https://native-recomposition-fixture.invalid/api/v3';
const sha = (n: number) => n.toString(16).padStart(64, '0');
function payload() {
  return {
    operation: {
      version: 'host-previous-reported-group-v2',
      name: 'recompose_previous_working_memory',
      composition: 'host_preserved_protected_plus_model_rewritten',
      sourceRef: { kind: 'conversation-work', id: sha(1), sha256: sha(2) },
      witness: { attemptId: sha(3), inputArchiveSha256: sha(4), responseArchiveSha256: sha(5) },
      newlyConsumedUnits: 0,
    },
    groups: [
      {
        kind: 'reported',
        sourceRefs: ['p1'],
        maxTextChars: 600,
        originals: [
          { sourceRef: 'p1', text: 'An older reported observation, kept as historical data.' },
        ],
      },
    ],
    citationCatalog: [
      { ref: 'p0', citationRef: sha(6), sourceCount: 1, authority: 'user' },
      { ref: 'p1', citationRef: sha(7), sourceCount: 1, authority: 'data' },
    ],
    sourceParts: [],
    maxChars: 4000,
    protectedRefs: ['p0'],
    rewritableRefs: ['p1'],
    visibleTarget: 3200,
    textTarget: 600,
  };
}
function request(value = payload()) {
  return {
    model: 'doubao',
    messages: [
      {
        role: 'system',
        content:
          'LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_V2\nOnly recompose the supplied historical reported group.',
      },
      { role: 'user', content: JSON.stringify(value) },
    ],
    response_format: { type: 'json_object' },
    reasoning_effort: 'none',
    temperature: 0,
    max_tokens: 8192,
  };
}
async function harness(t: TestContext, options: Partial<ApiOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lm-recomposition-route-'));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'explicit-native-stub-only',
    arkBase: upstream,
    ...options,
  });
  t.after(async () => {
    await api.app.close();
    await rm(root, { recursive: true, force: true });
  });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const headers = { authorization: 'Bearer ' + login.token };
  const calls: Record<string, any>[] = [];
  let nativeMode: 'ok' | 'credit' | 'network' = 'ok';
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(
      String(url),
      upstream + '/chat/completions',
      'Only server-owned upstream routing is used',
    );
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    if (nativeMode === 'network') throw Error('Synthetic native transport failed', { cause: { code: 'ECONNRESET' } });
    if (nativeMode === 'credit')
      return new Response(JSON.stringify({ error: 'Synthetic provider quota exhausted' }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      });
    if (body.stream)
      return new Response(
        'data: {"id":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4,"total_tokens":15}}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '{"items":[]}' } }],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  });
  return {
    api,
    root,
    login,
    headers,
    calls,
    mode: (mode: typeof nativeMode) => {
      nativeMode = mode;
    },
    post: (body: unknown = request(), extraHeaders: Record<string, string> = {}) =>
      api.app.inject({
        method: 'POST',
        url: endpoint,
        headers: { ...headers, ...extraHeaders },
        payload: body as any,
      }),
  };
}

test('actual Pi/arkStream production V2 prompt reaches the strict role through authenticated API injection', async (t) => {
  const f = await harness(t);
  const wire: Record<string, any>[] = [];
  const injectedFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://isolated-api.invalid' + endpoint);
    wire.push(JSON.parse(String(init?.body)));
    const headers = Object.fromEntries(new Headers(init?.headers));
    const reply = await f.api.app.inject({
      method: 'POST',
      url: endpoint,
      headers,
      payload: JSON.parse(String(init?.body)),
    });
    assert.equal(reply.statusCode, 200, reply.body);
    return new Response(reply.body, {
      status: reply.statusCode,
      headers: reply.headers as Record<string, string>,
    });
  };
  const stream = arkStream(f.login.token);
  const agent = new Agent({
    initialState: {
      model: gatewayRecompositionModel('https://isolated-api.invalid', 258000, 8192),
      systemPrompt: recompositionPrompt('host-previous-reported-group-v2'),
      tools: [],
      thinkingLevel: 'off',
    },
    identity: { attribution: null },
    streamFn: (model, context, options) =>
      stream(model, context, { ...options, fetch: injectedFetch }),
    onPayload: (body) => ({
      ...(body as object),
      reasoning_effort: 'none',
      response_format: { type: 'json_object' },
      temperature: 0,
    }),
    finishTurn: () => ({ action: 'end' }),
  });
  await agent.prompt(JSON.stringify(payload()));
  const result = agent.state.messages.at(-1);
  assert(result?.role === 'assistant');
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(result.provider, 'lightmao:' + DEFAULT_VISION_MODEL);
  assert.equal(wire.length, 1);
  assert.equal(wire[0].model, 'doubao');
  assert.equal(wire[0].tools, undefined);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].model, DEFAULT_VISION_MODEL);
  assert.equal(f.calls[0].max_tokens, 8192);
  const usage = f.api.store.list<Usage>('usage');
  assert.equal(usage.length, 1);
  assert.equal(usage[0].status, 'completed');
  assert.equal(usage[0].totalTokens, 15);
});

test('fixed Seed recomposition role shares authenticated chat while leaving Main config and user data unchanged', async (t) => {
  const f = await harness(t);
  const main = f.api.store.get<any>('config', 'model')!;
  f.api.store.put('config', 'system', { ...main, revision: 9 });
  const vision = f.api.store.get<any>('config', 'vision-model')!;
  f.api.store.put('config', 'system', { ...vision, revision: 4 });
  const before = JSON.stringify([
    f.api.store.get('config', 'model'),
    f.api.store.get('config', 'vision-model'),
  ]);
  const boot = (await f.api.app.inject({ url: '/api/bootstrap', headers: f.headers })).json();
  assert.deepEqual(boot.contextRecompositionRole, {
    modelId: DEFAULT_VISION_MODEL,
    contextWindowTokens: 258000,
    maxOutputTokens: 8192,
    route: '/api/v1/context-recomposition',
    enabled: true,
    revision: 13,
    mainRevision: 9,
    visionRevision: 4,
  });
  const account = (
    await f.api.app.inject({ url: '/api/account/bootstrap', headers: f.headers })
  ).json();
  assert.deepEqual(account.contextRecompositionRole, boot.contextRecompositionRole);
  assert.equal(boot.model.modelId, DEFAULT_AGENT_MODEL);
  assert.equal(boot.model.maxOutputTokens, 128000);
  const normal = await f.api.app.inject({
    method: 'POST',
    url: '/api/v1/chat/completions',
    headers: f.headers,
    payload: {
      model: 'doubao',
      messages: [{ role: 'user', content: 'Normal Main request' }],
      max_tokens: 128000,
    },
  });
  assert.equal(normal.statusCode, 200);
  assert.equal(f.calls[0].model, DEFAULT_AGENT_MODEL);
  const role = await f.post(
    { ...request(), max_tokens: 128000 },
    { 'x-lightmao-trace-id': 'role-trace', 'x-lightmao-span-id': 'role-span' },
  );
  assert.equal(role.statusCode, 200, role.body);
  assert.equal(
    decodeURIComponent(String(role.headers['x-lightmao-model-id'])),
    DEFAULT_VISION_MODEL,
  );
  assert.equal(role.headers['x-lightmao-model-revision'], '13');
  assert.equal(role.headers['x-lightmao-model-role'], 'context-recomposition');
  const body = f.calls[1];
  assert.equal(body.model, DEFAULT_VISION_MODEL);
  assert.equal(body.max_tokens, 8192);
  assert.equal(body.thinking.type, 'disabled');
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.tools, undefined);
  assert.equal(body.tool_choice, undefined);
  const usage = f.api.store.get<Usage>('usage', String(role.headers['x-request-id']))!;
  assert.equal(usage.capability, 'chat');
  assert.equal(usage.model, DEFAULT_VISION_MODEL);
  assert.equal(usage.status, 'completed');
  assert.equal(usage.promptTokens, 11);
  assert.equal(usage.completionTokens, 4);
  assert.equal(usage.totalTokens, 15);
  assert.equal(usage.traceId, 'role-trace');
  assert.equal(usage.spanId, 'role-span');
  assert.equal(
    JSON.stringify([f.api.store.get('config', 'model'), f.api.store.get('config', 'vision-model')]),
    before,
  );
  assert.equal(f.api.store.get('config', 'context-recomposition-model'), undefined);
  const device = (
    await f.api.app.inject({
      method: 'POST',
      url: '/api/auth/device',
      headers: f.headers,
      payload: { deviceId: randomUUID(), label: 'Recomposition fixture device' },
    })
  ).json();
  assert.equal(
    (await f.post(request(), { authorization: 'Bearer ' + device.token })).statusCode,
    200,
  );
  assert.equal(
    (
      await f.api.app.inject({
        url: '/api/account/profile',
        headers: { authorization: 'Bearer ' + device.token },
      })
    ).statusCode,
    403,
  );
});

test('role rejects unauthenticated callers, model/URL/tool overrides and non-V2 or new-source payloads before native submission', async (t) => {
  const f = await harness(t);
  assert.equal(
    (await f.api.app.inject({ method: 'POST', url: endpoint, payload: request() })).statusCode,
    401,
  );
  const invalid: unknown[] = [
    { ...request(), model: DEFAULT_VISION_MODEL },
    { ...request(), url: 'https://foreign.invalid' },
    { ...request(), tools: [] },
    { ...request(), tool_choice: 'none' },
    { ...request(), parallel_tool_calls: false },
    { ...request(), reasoning_effort: 'high' },
    { ...request(), temperature: 1 },
    { ...request(), messages: [{ role: 'assistant', content: 'not a previous-only request' }] },
    {
      ...request(),
      messages: [
        { role: 'system', content: 'LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_V2\n' },
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://foreign.invalid' } }],
        },
      ],
    },
  ];
  const version = payload();
  version.operation.version = 'host-previous-only-recomposition-v1';
  invalid.push(request(version));
  const units = payload();
  (units.sourceParts as unknown[]).push({ hash: sha(8) });
  invalid.push(request(units));
  const consumes = payload();
  consumes.operation.newlyConsumedUnits = 1;
  invalid.push(request(consumes));
  const protectedText = payload();
  (protectedText.groups[0].originals as unknown[]).push({
    sourceRef: 'p0',
    text: 'Protected content cannot enter the reported group',
  });
  invalid.push(request(protectedText));
  const dataBody = payload();
  (dataBody.citationCatalog[0] as any).text = 'The catalog is metadata only';
  invalid.push(request(dataBody));
  for (const body of invalid) assert.equal((await f.post(body)).statusCode, 400);
  assert.equal(f.calls.length, 0);
  assert.equal(f.api.store.list('usage').length, 0);
});

test('the gateway accepts the same expanded recomposition budget used by a continuous Goal', async (t) => {
  const f = await harness(t);
  const expanded = payload();
  expanded.maxChars = maxGoalSummaryVisibleChars;
  expanded.visibleTarget = Math.floor(expanded.maxChars * 0.8);
  expanded.groups[0].originals[0].text = 'A reported source statement. '.repeat(33);
  assert.equal((await f.post(request(expanded))).statusCode, 200);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].model, DEFAULT_VISION_MODEL);
  const overflow = { ...expanded, maxChars: expanded.maxChars + 1 };
  assert.equal((await f.post(request(overflow))).statusCode, 400);
  assert.equal(f.calls.length, 1);
});

test('global and vision disable gates apply without changing configuration; role window follows Main/native minimum', async (t) => {
  const f = await harness(t, { contextWindowTokens: 16384, maxOutputTokens: 8192 });
  assert.equal(
    (await f.api.app.inject({ url: '/api/bootstrap', headers: f.headers })).json()
      .contextRecompositionRole.contextWindowTokens,
    16384,
  );
  assert.equal((await f.post()).statusCode, 200);
  assert.equal(f.calls[0].max_tokens, 8192);
  assert.equal((await f.post(request({ ...payload(), maxChars: 12000, visibleTarget: 9600 }))).statusCode, 400);
  assert.equal(f.calls.length, 1);
  const main = f.api.store.get<any>('config', 'model')!;
  f.api.store.put('config', 'system', { ...main, enabled: false });
  assert.equal((await f.post()).statusCode, 403);
  f.api.store.put('config', 'system', main);
  const vision = f.api.store.get<any>('config', 'vision-model')!;
  f.api.store.put('config', 'system', { ...vision, enabled: false });
  assert.equal((await f.post()).statusCode, 403);
  assert.equal(
    (await f.api.app.inject({ url: '/api/bootstrap', headers: f.headers })).json()
      .contextRecompositionRole.enabled,
    false,
  );
  assert.equal(f.calls.length, 1);
});

test('role enforces real wire input room and the native output ceiling before accounting a request', async (t) => {
  const f = await harness(t);
  const large = payload();
  large.rewritableRefs = Array.from({ length: 400 }, (_, i) => 'p' + (i + 1));
  large.groups[0].sourceRefs = large.rewritableRefs;
  large.groups[0].originals = large.rewritableRefs.map((sourceRef) => ({
    sourceRef,
    text: 'x'.repeat(600),
  }));
  large.citationCatalog = [
    large.citationCatalog[0],
    ...large.rewritableRefs.map((ref, i) => ({
      ref,
      citationRef: sha(i + 10),
      sourceCount: 1,
      authority: 'data',
    })),
  ];
  const rejected = await f.post(request(large));
  assert.equal(rejected.statusCode, 413);
  assert.equal(rejected.json().code, 'CONTEXT_INPUT_TOO_LARGE');
  assert.equal(f.calls.length, 0);
  assert.equal(f.api.store.list('usage').length, 0);
  const { max_tokens: _, ...body } = request();
  assert.equal((await f.post({ ...body, max_completion_tokens: 1024000 })).statusCode, 200);
  assert.equal(f.calls[0].max_tokens, 8192);
  assert.equal(f.calls[0].max_completion_tokens, undefined);
  const budget = finalModelRequestBudget(f.calls[0], {
    id: 'doubao',
    provider: 'lightmao:' + DEFAULT_VISION_MODEL,
    api: 'openai-completions',
    contextWindow: 258000,
    maxTokens: 8192,
  });
  assert(budget.inputTokens + f.calls[0].max_tokens + budget.requestReserveTokens <= 258000);
});

test('role shares chat rate limits and preserves native credit/network failures and numeric usage', async (t) => {
  const f = await harness(t);
  f.mode('credit');
  const denied = await f.post();
  assert.equal(denied.statusCode, 402);
  const quota = f.api.store.get<Usage>('usage', String(denied.headers['x-request-id']))!;
  assert.equal(quota.status, 'upstream_402');
  assert.equal(quota.upstreamStatus, 402);
  assert.equal(quota.failureReason, 'upstream_error');
  f.mode('network');
  const network = await f.post();
  assert.equal(network.statusCode, 502);
  assert.equal(f.api.store.get<Usage>('usage', String(network.headers['x-request-id']))!.transportCode, 'ECONNRESET');
  assert(!network.body.includes('ECONNRESET'));
  assert.equal(
    f.api.store.get<Usage>('usage', String(network.headers['x-request-id']))!.failureReason,
    'network_error',
  );
  for (let i = 0; i < 30; i++)
    f.api.store.put('usage', 'system', {
      id: randomUUID(),
      userId: f.login.user.id,
      model: DEFAULT_AGENT_MODEL,
      capability: 'chat',
      status: 'completed',
      durationMs: 1,
      at: new Date().toISOString(),
    });
  const limited = await f.post();
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().code, 'MODEL_RATE_WAIT');
  assert.equal(limited.json().submission, 'not_started');
  assert.equal(f.calls.length, 2);
});
