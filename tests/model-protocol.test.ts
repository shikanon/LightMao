import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { Type } from 'typebox';
import {
  GLM_5_4_MODEL_ID as glm,
  KIMI_K3_1_PRO_MODEL_ID as kimi,
  ModelProtocolError,
  canReplayModelReasoning,
  kimiReasoningEffort,
  modelMaxTokensField,
  modelProtocolPayload,
  modelProtocolProfile,
  preservesLightmaoReasoning,
} from '../packages/shared/model-protocol.ts';

const deepseek = 'deepseek-v4-1-flash-261017';
const seed = 'doubao-seed-evolving';

test('exact Kimi profile separates combined-parameter limit from physical capability', () => {
  const profile = modelProtocolProfile(kimi)!;
  assert.equal(profile.reasoning, true);
  assert.equal(profile.alwaysThinking, true);
  assert.equal(profile.defaultReasoningEffort, 'max');
  assert.equal(profile.minimumReasoningEffort, 'low');
  assert.equal(profile.maxCombinedOutputTokens, 65536);
  assert.equal(profile.outputBudgetSemantics, 'reasoning-and-answer');
  assert.equal(profile.imageInput, 'base64-only');
  assert(Object.isFrozen(profile));
  assert.equal(modelMaxTokensField(kimi), 'max_completion_tokens');
  for (const other of [deepseek, seed, 'kimi', kimi + '-future', kimi.toUpperCase(), undefined]) {
    assert.equal(modelProtocolProfile(other), undefined);
    assert.equal(modelMaxTokensField(other), 'max_tokens');
  }
});

test('DeepSeek, Seed and unknown protocols retain the original object and serialized bytes', () => {
  const payload = Object.freeze({
    model: 'doubao',
    messages: [{ role: 'user', content: 'Original goal and constraints.' }],
    max_tokens: 128000,
    reasoning_effort: 'none',
    thinking: { type: 'disabled' },
    tool_choice: { type: 'function', function: { name: 'update_plan' } },
    temperature: 0.2,
    top_p: 0.7,
  });
  const before = JSON.stringify(payload);
  for (const id of [deepseek, seed, 'unknown', kimi + '-future', 'lightmao:' + kimi]) {
    assert.equal(modelProtocolPayload(id, payload, { combinedOutputTokens: 1 }), payload);
    assert.equal(JSON.stringify(payload), before);
  }
});

test('Kimi maps host minimum effort to low without claiming thinking can be disabled', () => {
  for (const effort of ['off', 'none', 'minimal', 'low', 'medium'])
    assert.equal(kimiReasoningEffort(effort), 'low');
  assert.equal(kimiReasoningEffort('high'), 'high');
  for (const effort of ['xhigh', 'max']) assert.equal(kimiReasoningEffort(effort), 'max');
  assert.equal(kimiReasoningEffort(undefined), undefined);
  for (const invalid of [null, 0, true, 'ultra', 'disabled', 'LOW'])
    assert.throws(() => kimiReasoningEffort(invalid), ModelProtocolError);
});

test('GLM keeps native thinking on and preserves the host tool choice at low effort', () => {
  const choice = { type: 'function', function: { name: 'update_plan' } };
  const payload = {
    max_completion_tokens: 8192,
    thinking: { type: 'disabled' },
    tool_choice: choice,
  };
  const low = modelProtocolPayload(glm, { ...payload, reasoning_effort: 'none' });
  assert.equal(low.reasoning_effort, 'low');
  assert(!Object.hasOwn(low, 'thinking'));
  assert.equal(low.tool_choice, choice);
  assert.equal(low.max_completion_tokens, 8192);
  assert.equal(
    modelProtocolPayload(glm, { ...payload, reasoning_effort: 'medium' }).reasoning_effort,
    'high',
  );
  assert(!Object.hasOwn(modelProtocolPayload(glm, payload), 'reasoning_effort'));
  assert.throws(
    () => modelProtocolPayload(glm, { ...payload, max_completion_tokens: 128001 }),
    ModelProtocolError,
  );
});

test('host planning/disposition payload uses a declared combined budget and keeps original data', () => {
  const messages = Object.freeze([
    Object.freeze({
      role: 'system',
      content: 'Goal/constraints stay byte-exact; unknown fees remain unknown.',
    }),
    Object.freeze({ role: 'user', content: 'Make a plan, not an acceptance claim.' }),
  ]);
  const tools = Object.freeze([
    Object.freeze({
      type: 'function',
      function: { name: 'update_plan', parameters: { type: 'object' } },
    }),
  ]);
  const payload = Object.freeze({
    model: 'doubao',
    messages,
    tools,
    max_tokens: 8192,
    max_completion_tokens: 32768,
    reasoning_effort: 'none',
    thinking: { type: 'disabled' },
    tool_choice: { type: 'function', function: { name: 'update_plan' } },
    parallel_tool_calls: false,
    temperature: 0,
    top_p: 1,
    frequency_penalty: 1,
    presence_penalty: 2,
  });
  const before = JSON.stringify(payload);
  const result = modelProtocolPayload(kimi, payload, { combinedOutputTokens: 8192 });
  assert.equal(result.max_completion_tokens, 8192);
  assert(!Object.hasOwn(result, 'max_tokens'));
  assert(!Object.hasOwn(result, 'thinking'));
  assert.equal(result.reasoning_effort, 'low');
  assert.equal(result.temperature, 1);
  assert.equal(result.top_p, 0.95);
  assert.equal(result.frequency_penalty, 0);
  assert.equal(result.presence_penalty, 0);
  assert.equal(result.tool_choice, 'auto');
  assert.equal(result.parallel_tool_calls, false);
  assert.equal(result.model, 'doubao', 'Only the host chooses the physical route');
  assert.equal(result.messages, messages);
  assert.equal(result.tools, tools);
  assert.equal(JSON.stringify(payload), before);
});

test('native combined budget is preserved and does not expand to the catalog answer limit', () => {
  for (const budget of [1, 2048, 8192, 32768, 65536]) {
    const result = modelProtocolPayload(kimi, { max_completion_tokens: budget });
    assert.equal(result.max_completion_tokens, budget);
    assert(!Object.hasOwn(result, 'max_tokens'));
    assert(!Object.hasOwn(result, 'reasoning_effort'), 'Omission retains the native default');
  }
});

test('invalid or absent combined budgets fail locally rather than guessing max_tokens semantics', () => {
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, 65537, 128000, '8192']) {
    assert.throws(
      () => modelProtocolPayload(kimi, { max_completion_tokens: value }),
      ModelProtocolError,
    );
    if (value !== undefined)
      assert.throws(
        () =>
          modelProtocolPayload(
            kimi,
            { max_completion_tokens: 8192 },
            {
              combinedOutputTokens: value as number,
            },
          ),
        ModelProtocolError,
      );
  }
  for (const payload of [{ max_tokens: 8192 }, { max_tokens: 8192, max_completion_tokens: 8192 }])
    assert.throws(() => modelProtocolPayload(kimi, payload), ModelProtocolError);
});

test('disabled-only host request uses minimum thinking while malformed effort is rejected', () => {
  assert.equal(
    modelProtocolPayload(kimi, { max_completion_tokens: 2048, thinking: { type: 'disabled' } })
      .reasoning_effort,
    'low',
  );
  assert.throws(
    () => modelProtocolPayload(kimi, { max_completion_tokens: 2048, reasoning_effort: null }),
    ModelProtocolError,
  );
});

test('tool choice adaptation keeps auto/none, relaxes only the incompatible force, and never executes', () => {
  for (const choice of ['auto', 'none', undefined]) {
    const result = modelProtocolPayload(kimi, { max_completion_tokens: 4096, tool_choice: choice });
    assert.equal(result.tool_choice, choice);
  }
  assert.equal(
    modelProtocolPayload(kimi, { max_completion_tokens: 4096, tool_choice: 'required' })
      .tool_choice,
    'auto',
  );
  for (const choice of ['something-else', { type: 'function', function: { name: '' } }, {}, null])
    assert.throws(
      () =>
        modelProtocolPayload(kimi, {
          max_completion_tokens: 4096,
          tool_choice: choice,
        }),
      ModelProtocolError,
    );
});

test('reasoning replay eligibility and physical identity remain distinct strict checks', () => {
  const identity = { provider: 'lightmao:' + kimi, api: 'openai-completions', model: 'doubao' };
  assert(preservesLightmaoReasoning(identity.provider));
  assert(preservesLightmaoReasoning('lightmao:' + deepseek));
  const glmIdentity = { ...identity, provider: 'lightmao:' + glm };
  assert(canReplayModelReasoning(glmIdentity, { ...glmIdentity }));
  assert(!canReplayModelReasoning(glmIdentity, identity));
  for (const provider of [
    'lightmao:' + seed,
    'moonshot',
    kimi,
    'lightmao:' + kimi + '-future',
    null,
  ])
    assert.equal(preservesLightmaoReasoning(provider), false);
  assert(canReplayModelReasoning(identity, { ...identity }));
  for (const changed of [
    { provider: 'lightmao:' + deepseek },
    { provider: 'lightmao:' + kimi + '-future' },
    { api: 'other-api' },
    { model: 'other-alias' },
  ])
    assert.equal(canReplayModelReasoning(identity, { ...identity, ...changed }), false);
  assert.equal(canReplayModelReasoning({ ...identity, api: '' }, { ...identity, api: '' }), false);
  assert.equal(
    canReplayModelReasoning({ ...identity, model: '' }, { ...identity, model: '' }),
    false,
  );
});

test('same-model message envelope stays untouched by parameter conversion', () => {
  const messages = [
    {
      role: 'assistant',
      content: null,
      reasoning_content: 'synthetic-private-data',
      encrypted_content: 'opaque-synthetic-envelope',
      tool_calls: [{ id: 'call-1' }],
    },
  ];
  const original = JSON.stringify(messages);
  assert.equal(
    modelProtocolPayload(kimi, { messages, max_completion_tokens: 8192 }).messages,
    messages,
  );
  assert.equal(JSON.stringify(messages), original);
});

test('actual Pi/SDK tool round preserves same-Kimi reasoning and drops it on a physical-model switch', async () => {
  const requests: Record<string, any>[] = [];
  let executed = 0;
  const tool: AgentTool = {
    name: 'observe_fixture',
    label: 'Observe fixture',
    description: 'Return only synthetic data.',
    parameters: Type.Object({}),
    execute: async () => {
      executed++;
      return { content: [{ type: 'text', text: 'synthetic-tool-result' }], details: {} };
    },
  };
  const fixtureModel = (physical: string): Model<'openai-completions'> => ({
    id: 'doubao',
    name: 'Protocol fixture',
    api: 'openai-completions',
    provider: 'lightmao:' + physical,
    baseUrl: 'http://protocol-fixture.invalid/v1',
    reasoning: true,
    input: ['text'],
    contextWindow: 258000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      maxTokensField: modelMaxTokensField(physical),
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
    },
  });
  const fetchFixture: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    const first = requests.length === 1;
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'protocol-fixture',
        model: body.model,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }],
      }) +
      '\n\n';
    const delta = first
      ? {
          role: 'assistant',
          reasoning_content: 'private-kimi-fixture',
          tool_calls: [
            {
              index: 0,
              id: 'fixture-call',
              type: 'function',
              function: { name: tool.name, arguments: '{}' },
            },
          ],
        }
      : { role: 'assistant', content: 'Synthetic observation only; no acceptance.' };
    return new Response(
      chunk(delta, null) + chunk({}, first ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const agent = new Agent({
    initialState: {
      model: fixtureModel(kimi),
      tools: [tool],
      systemPrompt: 'Keep the original goal, constraints and unknown external effects.',
    },
    identity: { attribution: null },
    streamFn: (model, context, options) =>
      streamSimple(model as Model<'openai-completions'>, context, {
        ...options,
        apiKey: 'synthetic-not-a-credential',
        fetch: fetchFixture,
        maxRetries: 0,
        reasoning: 'low',
        onPayload: (payload) =>
          modelProtocolPayload(
            model.provider.slice('lightmao:'.length),
            payload as Record<string, unknown>,
            { combinedOutputTokens: 8192 },
          ),
      }),
  });
  await agent.prompt('Use the authorized synthetic observation.');
  assert.equal(executed, 1);
  assert.equal(requests.length, 2);
  for (const body of requests) {
    assert.equal(body.max_completion_tokens, 8192);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.thinking, undefined);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.tools[0].function.name, tool.name);
  }
  const replay = requests[1].messages.find((message: any) => message.role === 'assistant');
  assert.equal(replay.reasoning_content, 'private-kimi-fixture');
  assert.equal(replay.tool_calls[0].id, 'fixture-call');
  assert(
    requests[1].messages.some(
      (message: any) =>
        message.role === 'tool' &&
        message.tool_call_id === 'fixture-call' &&
        message.content.includes('synthetic-tool-result'),
    ),
  );
  const originalTranscript = JSON.stringify(agent.state.messages);
  agent.state.model = fixtureModel(deepseek);
  await agent.prompt(
    'Report only the existing synthetic observation under the new physical model.',
  );
  assert.equal(requests.length, 3);
  assert.equal(requests[2].max_tokens, 8192);
  assert.equal(requests[2].max_completion_tokens, undefined);
  assert(!JSON.stringify(requests[2]).includes('private-kimi-fixture'));
  assert(originalTranscript.includes('private-kimi-fixture'));
  assert(
    JSON.stringify(agent.state.messages).includes('private-kimi-fixture'),
    'SDK projection must not edit the original source transcript',
  );
  assert.equal(executed, 1);
});
