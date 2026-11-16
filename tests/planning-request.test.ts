import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planningRequestPayload } from '../apps/agent/planning-request.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';

const tool = (name: string) => ({
  type: 'function',
  function: { name, description: 'Host-authorized tool', parameters: { type: 'object' } },
});
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

test('a mandatory refresh selects only the already declared plan function and preserves the canonical request', () => {
  const contract = {
    goalId: 'canonical-goal',
    objective: '按参考制作并真实验收可玩的游戏',
    contractHash: 'a'.repeat(64),
    userConstraints: [
      {
        id: 'constraint',
        text: '保留角色身份和战斗阶段',
        sourceMessageId: 'original-user-message',
      },
    ],
  };
  const payload = freeze({
    model: 'doubao',
    stream: true,
    messages: [
      { role: 'system', content: durableGoalSection(contract) },
      { role: 'user', content: '继续原目标，不改变要求' },
    ],
    tools: [tool('update_plan')],
    tool_choice: 'auto',
    reasoning_effort: 'high',
    thinking: { type: 'enabled', budget_tokens: 4096 },
    parallel_tool_calls: true,
    max_tokens: 128000,
    temperature: 0.4,
    stream_options: { include_usage: true },
  });
  const before = structuredClone(payload);
  const forced = planningRequestPayload(payload, { needsPlanRefresh: true });
  assert(forced);
  assert.notEqual(forced, payload);
  assert.deepEqual(forced, {
    ...before,
    tool_choice: { type: 'function', function: { name: 'update_plan' } },
    reasoning_effort: 'none',
    thinking: { type: 'disabled' },
    parallel_tool_calls: false,
    max_tokens: 8192,
  });
  assert.equal(forced.messages, payload.messages);
  assert.equal(forced.tools, payload.tools);
  assert.deepEqual(payload, before, 'request preparation must not mutate the original body');
  const system = (forced.messages as typeof payload.messages)[0].content;
  const anchor = JSON.parse(system.match(/<lightmao-goal-contract>\s*([\s\S]*?)\s*<\//)![1]);
  assert.deepEqual(anchor, contract, 'Goal identity and complete user constraints stay intact');
});

test('ordinary execution and restored tools are never forced after the host saves the refreshed plan', () => {
  const planOnly = { tools: [tool('update_plan')], tool_choice: 'auto', max_tokens: 128000 };
  assert.equal(planningRequestPayload(planOnly, { needsPlanRefresh: false }), undefined);
  const restored = { ...planOnly, tools: [tool('update_plan'), tool('write_file')] };
  assert.equal(planningRequestPayload(restored, { needsPlanRefresh: false }), undefined);
  assert.equal(
    planningRequestPayload(restored, { needsPlanRefresh: true }),
    undefined,
    'a broader actual tool loadout must never be silently projected by this helper',
  );
  assert.equal(restored.tool_choice, 'auto');
  assert.equal(restored.max_tokens, 128000);
});

test('report handoffs retain priority, their JSON format and their smaller output bound', () => {
  const report = freeze({
    messages: [{ role: 'system', content: 'LIGHTMAO_MAIN_PROGRESS_REPORT_V1' }],
    tools: [],
    max_tokens: 2048,
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  });
  const before = structuredClone(report);
  assert.equal(
    planningRequestPayload(report, { needsPlanRefresh: true, progressReport: true }),
    undefined,
  );
  assert.equal(
    planningRequestPayload(
      { ...report, tools: [tool('update_plan')] },
      { needsPlanRefresh: true, progressReport: true },
    ),
    undefined,
    'report priority also holds if the caller has not yet stripped its tools',
  );
  assert.deepEqual(report, before);
});

test('missing, unrelated and malformed tool declarations cannot trigger or broaden forced selection', () => {
  for (const payload of [
    undefined,
    null,
    [],
    {},
    { tools: [] },
    { tools: [tool('write_file')] },
    { tools: [tool('update_plan'), tool('update_plan')] },
    { tools: [{ name: 'update_plan' }] },
    { tools: [{ type: 'custom', function: { name: 'update_plan' } }] },
    { tools: [{ type: 'function', function: null }] },
    { tools: [null] },
    { tools: 'update_plan' },
  ])
    assert.equal(planningRequestPayload(payload, { needsPlanRefresh: true }), undefined);
});

test('the bounded plan request replaces the alternative output-limit field without mutating it', () => {
  const payload = freeze({ tools: [tool('update_plan')], max_completion_tokens: 128000 });
  const forced = planningRequestPayload(payload, { needsPlanRefresh: true });
  assert(forced);
  assert.equal(forced.max_tokens, 8192);
  assert(!Object.hasOwn(forced, 'max_completion_tokens'));
  assert.equal(payload.max_completion_tokens, 128000);
});
