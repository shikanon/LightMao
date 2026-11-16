import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeContext, type AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { REQUEST_CONTEXT_RESERVE_TOKENS } from '../packages/shared/model-budget.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { TraceService } from '../apps/agent/trace.ts';
import {
  finalModelRequestBudget,
  finalModelRequestPayload,
} from '../apps/agent/model-request-budget.ts';

const prior = (model = gatewayModel('http://127.0.0.1')): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'Prior answer; original result still unverified.' }],
  provider: model.provider,
  api: model.api,
  model: model.id,
  stopReason: 'stop',
  timestamp: 2,
  usage: {
    input: 45_000,
    output: 500,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 45_500,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const tool = {
  type: 'function',
  function: {
    name: 'observe',
    description: 'Current tool',
    parameters: { type: 'object', properties: {} },
  },
};
const body = () => ({
  model: 'doubao',
  messages: [
    { role: 'system', content: 'Keep original Goal and unknowns.' },
    { role: 'user', content: 'Continue.' },
  ],
  tools: [tool],
  max_tokens: 128_000,
});
const sse = () =>
  new Response(
    'data: ' +
      JSON.stringify({
        id: 'budget-fixture',
        model: 'doubao',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: 'Fixture complete; no acceptance granted.' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\ndata: ' +
      JSON.stringify({
        id: 'budget-fixture',
        model: 'doubao',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }) +
      '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

test('final output is bounded after host overrides, preserves messages/tools, and supports either output spelling', () => {
  const model = gatewayModel('http://127.0.0.1', 32_768, 128_000);
  const payload = {
    ...body(),
    messages: [
      { role: 'system', content: 'Goal unchanged.' },
      { role: 'user', content: 'x'.repeat(23_000) },
    ],
    max_tokens: 128_000,
  };
  const before = JSON.stringify(payload);
  const budget = finalModelRequestBudget(payload, model);
  const guarded = finalModelRequestPayload(payload, model);
  assert.equal(budget.preciseTokenizer, false);
  assert.equal(budget.estimateSource, 'unobserved_utf8_upper');
  assert.equal(budget.requestReserveTokens, REQUEST_CONTEXT_RESERVE_TOKENS);
  assert.equal(budget.currentTools, 1);
  assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 32_768);
  assert(budget.outputTokens > 0 && budget.outputTokens < 8192);
  assert.equal(guarded.messages, payload.messages);
  assert.equal(guarded.tools, payload.tools);
  assert.equal(JSON.stringify(payload), before);
  assert.deepEqual(finalModelRequestPayload(guarded, model), guarded);
  const { max_tokens: _limit, ...rest } = payload;
  const alternative = finalModelRequestPayload({ ...rest, max_completion_tokens: 128_000 }, model);
  assert.equal(alternative.max_completion_tokens, guarded.max_tokens);
  assert(!Object.hasOwn(alternative, 'max_tokens'));
});

test('fixed system, current tools and current input reject locally when they cannot fit; no input is truncated', () => {
  const model = gatewayModel('http://127.0.0.1', 32_768, 8192);
  for (const payload of [
    { ...body(), messages: [{ role: 'system', content: 's'.repeat(40_000) }] },
    {
      ...body(),
      tools: [
        { type: 'function', function: { ...tool.function, description: 't'.repeat(40_000) } },
      ],
    },
    { ...body(), messages: [{ role: 'user', content: 'u'.repeat(40_000) }] },
  ]) {
    const raw = JSON.stringify(payload);
    assert.throws(
      () => finalModelRequestPayload(payload, model),
      (error: any) =>
        error.code === 'CONTEXT_INPUT_TOO_LARGE' &&
        error.submission === 'not_started' &&
        error.noAutomaticRetry === true,
    );
    assert.equal(JSON.stringify(payload), raw);
  }
  assert.throws(() => finalModelRequestPayload({ ...body(), max_completion_tokens: 1 }, model));
});

test('same-physical observed SDK usage calibrates large unchanged history plus actual additions, not full UTF8 bytes', () => {
  const model = gatewayModel('http://127.0.0.1');
  const context = normalizeContext({
    systemPrompt: 'Keep Goal.',
    tools: [
      {
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
      },
    ],
    messages: [
      { role: 'user', content: 'old'.repeat(200_000), timestamp: 1 },
      prior(model),
      { role: 'user', content: 'Recent verified observation.', timestamp: 3 },
    ],
  });
  const payload = {
    ...body(),
    messages: [
      { role: 'system', content: 'Keep Goal.' },
      { role: 'user', content: 'old'.repeat(200_000) },
      { role: 'assistant', content: 'Prior answer.' },
      { role: 'user', content: 'Recent verified observation.' },
    ],
  };
  const budget = finalModelRequestBudget(payload, model, context, { baselinePayload: payload });
  assert.equal(budget.estimateSource, 'sdk_usage_plus_additions');
  assert(budget.inputTokens >= 45_500 && budget.inputTokens < 48_000);
  assert.equal(budget.outputTokens, 128_000);
  assert.equal(
    finalModelRequestPayload(payload, model, context, { baselinePayload: payload }).max_tokens,
    128_000,
  );
  assert.throws(() => finalModelRequestPayload(payload, model));
  const changed = {
    ...payload,
    messages: [...payload.messages, { role: 'user', content: 'new'.repeat(100_000) }],
  };
  assert.throws(() =>
    finalModelRequestPayload(changed, model, context, { baselinePayload: payload }),
  );
});

test('foreign/error usage never calibrates, while new host tools and rewritten old-timestamp policy are charged', () => {
  const model = gatewayModel('http://127.0.0.1');
  for (const last of [
    { ...prior(model), provider: 'lightmao:another-model' },
    { ...prior(model), stopReason: 'error' as const },
  ]) {
    const context = normalizeContext({
      messages: [{ role: 'user', content: 'old'.repeat(200_000), timestamp: 1 }, last],
    });
    const payload = { ...body(), messages: [{ role: 'user', content: 'old'.repeat(200_000) }] };
    assert.throws(() =>
      finalModelRequestPayload(payload, model, context, { baselinePayload: payload }),
    );
  }
  const context = normalizeContext({ systemPrompt: 'p'.repeat(300_000), messages: [prior(model)] });
  const payload = {
    ...body(),
    messages: [
      { role: 'system', content: 'p'.repeat(300_000) },
      { role: 'assistant', content: 'Previous small policy.' },
    ],
  };
  // The new policy already existed before onPayload and retained timestamp0.
  assert.throws(() =>
    finalModelRequestPayload(payload, model, context, { baselinePayload: payload }),
  );
  const small = normalizeContext({ systemPrompt: 'Small fixed policy.', messages: [prior(model)] });
  const hugeTools = {
    ...body(),
    tools: [
      { type: 'function', function: { ...tool.function, description: 'new tool'.repeat(40_000) } },
    ],
  };
  assert.throws(() =>
    finalModelRequestPayload(hugeTools, model, small, { baselinePayload: hugeTools }),
  );
  const foldedTool = {
    name: 'observe',
    description: 'folded'.repeat(60_000),
    parameters: tool.function.parameters,
  };
  const folded = normalizeContext({
    systemPrompt: 'Small fixed policy.',
    tools: [foldedTool],
    messages: [prior(model)],
  });
  const foldedWire = { ...body(), tools: [{ type: 'function', function: foldedTool }] };
  // Current definitions can be folded into a leading timestamp0 tool set, so
  // equality with tools before lastUsage does not prove the old request saw them.
  assert.throws(() =>
    finalModelRequestPayload(foldedWire, model, folded, { baselinePayload: foldedWire }),
  );
});

test('actual SDK/Trace wire stays identical after planning/disposition/progress output overrides, within the working window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-final-budget-'));
  const store = new Store(join(dir, 'fixture.sqlite'));
  const traces = new TraceService(store);
  try {
    for (const [name, limit] of [
      ['update_plan', 8192],
      ['record_subagent_disposition', 8192],
      ['progress_report', 2048],
    ] as const) {
      traces.start({ owner: 'owner', project: 'project', session: 'session', run: name });
      const model = gatewayModel('http://127.0.0.1', 32_768, 128_000);
      const context = normalizeContext({
        systemPrompt: 'Keep Goal and permissions.',
        tools: [
          {
            name,
            description: 'Current declared function',
            parameters: { type: 'object', properties: {} },
          },
        ],
        messages: [{ role: 'user', content: 'x'.repeat(23_000), timestamp: 1 }],
      });
      let wire: any;
      const response = traces.wrap('owner', name, arkStream('fixture-token'))(model, context, {
        onPayload: (payload) => ({
          ...(payload as object),
          max_tokens: limit,
          ...(name === 'progress_report'
            ? { response_format: { type: 'json_object' } }
            : {
                tool_choice: { type: 'function', function: { name } },
                parallel_tool_calls: false,
              }),
        }),
        fetch: async (_input, init) => {
          assert.equal(wire, undefined, 'No retry');
          wire = JSON.parse(String(init?.body));
          return sse();
        },
      });
      const result = await response.result();
      assert.equal(result.stopReason, 'stop');
      assert(wire.max_tokens > 0 && wire.max_tokens <= limit);
      assert.equal(wire.tools.length, 1);
      const events = traces.page('owner', name, 0, 100).events;
      const request = events.find((event) => event.kind === 'model.request')!;
      const saved = traces.payloadValue('owner', name, request.payloadRef!);
      assert.deepEqual(saved, wire);
      const budgetEvent = events.find((event) => event.kind === 'context.budget')!;
      const budget = traces.payloadValue('owner', name, budgetEvent.payloadRef!) as {
        inputTokens: number;
        outputTokens: number;
        requestReserveTokens: number;
      };
      assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 32_768);
    }
  } finally {
    traces.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('actual SDK preserves128k output for calibrated history under258k and never mutates/replays the raw history', async () => {
  const model = gatewayModel('http://127.0.0.1');
  const context = normalizeContext({
    systemPrompt: 'Canonical Goal remains unchanged.',
    messages: [
      { role: 'user', content: 'old'.repeat(200_000), timestamp: 1 },
      prior(model),
      { role: 'user', content: 'New independent work only.', timestamp: 3 },
    ],
  });
  const original = JSON.stringify(context);
  let calls = 0;
  const response = arkStream('fixture-token')(model, context, {
    fetch: async (_input, init) => {
      calls++;
      const wire = JSON.parse(String(init?.body));
      assert.equal(wire.max_tokens, 128_000);
      assert(JSON.stringify(wire.messages).includes('old'.repeat(200_000)));
      return sse();
    },
  });
  assert.equal((await response.result()).stopReason, 'stop');
  assert.equal(calls, 1);
  assert.equal(model.contextWindow, 258_000);
  assert.equal(JSON.stringify(context), original);
});

test('provider rejects oversized post-host payload before fetch and never retries unknown transport', async () => {
  const model = gatewayModel('http://127.0.0.1', 32_768, 8192);
  const context = normalizeContext({
    systemPrompt: 'Small policy.',
    messages: [{ role: 'user', content: 'New work.', timestamp: 1 }],
  });
  let calls = 0;
  const blocked = arkStream('fixture-token')(model, context, {
    onPayload: (payload) => ({
      ...(payload as object),
      messages: [{ role: 'system', content: 'x'.repeat(50_000) }],
    }),
    fetch: async () => {
      calls++;
      return sse();
    },
  });
  assert.equal((await blocked.result()).stopReason, 'error');
  assert.equal(calls, 0);
  const unknown = arkStream('fixture-token')(model, context, {
    fetch: async () => {
      calls++;
      throw Error('Synthetic unknown transport receipt');
    },
  });
  assert.equal((await unknown.result()).stopReason, 'error');
  assert.equal(calls, 1);
});
