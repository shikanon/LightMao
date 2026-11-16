import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import {
  DEFAULT_AGENT_MODEL,
  DEFAULT_VISION_MODEL,
  WORKING_CONTEXT_CAP_TOKENS,
  modelDefaults,
  outputTokenBudget,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../packages/shared/model-budget.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

test('working context caps requests without rewriting native model/configuration capabilities', () => {
  const native = modelDefaults(DEFAULT_AGENT_MODEL);
  assert.equal(native.contextWindowTokens, 1_024_000);
  assert.equal(native.maxOutputTokens, 128_000);
  assert.equal(workingContextWindow(DEFAULT_AGENT_MODEL), 258_000);
  assert.equal(workingContextWindow(DEFAULT_AGENT_MODEL, 2_000_000), 258_000);
  assert.equal(workingContextWindow(DEFAULT_VISION_MODEL, 1_024_000), 258_000);
  assert.equal(WORKING_CONTEXT_CAP_TOKENS, 258_000);
  // Existing admin/config validation still describes physical capability.
  assert.equal(outputTokenBudget(1_024_000, 384_000, DEFAULT_AGENT_MODEL), 384_000);
  assert.deepEqual(modelDefaults(DEFAULT_AGENT_MODEL), native);
});

test('smaller explicit windows survive unchanged, including below the former 16384 floor', () => {
  for (const window of [8192, 12_000, 16_384, 32_768, 64_000, 128_000]) {
    assert.equal(workingContextWindow(DEFAULT_AGENT_MODEL, window), window);
    assert.equal(workingContextWindow('small-model-fixture', window), window);
    assert.equal(gatewayModel('http://127.0.0.1', window, 8192).contextWindow, window);
  }
  assert.equal(workingContextWindow('unknown-model-fixture'), 64_000);
  assert.equal(workingContextWindow('unknown-model-fixture', 128_000), 128_000);
  assert.equal(workingContextWindow('unknown-model-fixture', 1_024_000), 258_000);
});

test('invalid working overrides use safe defaults and never turn NaN/infinity into unbounded requests', () => {
  for (const invalid of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
    assert.equal(workingContextWindow('unknown-model-fixture', invalid), 64_000);
    assert.equal(workingContextWindow(DEFAULT_AGENT_MODEL, invalid), 258_000);
    assert.equal(workingOutputTokenBudget(64_000, invalid, 'unknown-model-fixture'), 8192);
  }
});

test('working output leaves request room and respects native/configured output ceilings', () => {
  assert.equal(workingOutputTokenBudget(1_024_000, 128_000, DEFAULT_AGENT_MODEL), 128_000);
  assert.equal(workingOutputTokenBudget(1_024_000, 384_000, DEFAULT_AGENT_MODEL), 249_808);
  assert.equal(workingOutputTokenBudget(32_768, 128_000, DEFAULT_AGENT_MODEL), 24_576);
  assert.equal(workingOutputTokenBudget(8192, 8192, 'small-model-fixture'), 1024);
  assert.equal(workingOutputTokenBudget(1024, 8192, 'tiny-model-fixture'), 1);
  assert.equal(workingOutputTokenBudget(258_000, 1_024_000, DEFAULT_VISION_MODEL), 249_808);
  assert.equal(workingOutputTokenBudget(258_000, 2048, DEFAULT_AGENT_MODEL), 2048);
});

test('gateway SDK model uses the working cap while retaining physical reasoning identity and native defaults', () => {
  const model = gatewayModel('http://127.0.0.1', 1_024_000, 128_000, DEFAULT_AGENT_MODEL);
  assert.equal(model.contextWindow, 258_000);
  assert.equal(model.maxTokens, 128_000);
  assert.equal(model.id, 'doubao');
  assert.equal(model.provider, 'lightmao:' + DEFAULT_AGENT_MODEL);
  assert.equal(model.reasoning, true);
  assert.equal(gatewayModel('http://127.0.0.1').contextWindow, 258_000);
  assert.equal(
    gatewayModel('http://127.0.0.1', undefined, undefined, 'unknown').contextWindow,
    64_000,
  );
  assert.equal(modelDefaults(DEFAULT_AGENT_MODEL).contextWindowTokens, 1_024_000);
});

test('actual Pi/SDK includes current tool schemas in its remaining input/output room without invoking a tool or network', async () => {
  const requests: { max_tokens: number; tools?: unknown[] }[] = [];
  const tool: AgentTool = {
    name: 'observe_fixture',
    label: 'observe_fixture',
    description: 'Current authorized schema',
    parameters: Type.Object({ value: Type.String({ description: 'x'.repeat(7000) }) }),
    execute: async () => {
      throw Error('This synthetic provider never requests tool execution');
    },
  };
  const fakeFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'context-policy-fixture',
        model: 'doubao',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      '\n\n';
    return new Response(
      chunk({ role: 'assistant', content: 'Fixture finished; no acceptance granted.' }, null) +
        chunk({}, 'stop') +
        'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  for (const tools of [[], [tool]]) {
    const agent = new Agent({
      initialState: {
        model: gatewayModel('http://127.0.0.1', 16_384, 8192, 'small-model-fixture'),
        systemPrompt: 'Keep the original goal and all unknowns. No tools need execution.',
        tools,
      },
      streamFn: (model, context, options) =>
        arkStream('fixture-token')(model, context, { ...options, fetch: fakeFetch }),
      identity: { attribution: null },
    });
    await agent.prompt('Return the fixture text only.');
    assert.equal(agent.state.model.contextWindow, 16_384);
  }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_tokens, 8192);
  assert.equal(requests[1].tools?.length, 1);
  assert(requests[1].max_tokens > 0);
  assert(requests[1].max_tokens < requests[0].max_tokens - 2000);
});
