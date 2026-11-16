import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import { startSubagentRequest } from '../apps/agent/subagent-request-start.ts';
import { assertSubagentTranscriptBoundary } from '../apps/agent/subagent-recovery.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

const model = gatewayModel('http://127.0.0.1');
const initial = '全局任务中的角色：original-role\n完整原目标：' +
  '原始玩法、角色身份、连续动作、完整音轨及同步。'.repeat(180) +
  '\nORIGINAL_TASK_TERMINAL';
const input: AgentMessage = { role: 'user', timestamp: 1,
  content: [{ type: 'text', text: initial }] };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (stopReason: 'stop' | 'error' | 'aborted' | 'length' | 'toolUse',
  content: any[] = [{ type: 'text', text: 'Original observation; complete game remains unverified.' }]): AgentMessage =>
  ({ role: 'assistant', api: model.api, provider: model.provider, model: model.id,
    timestamp: 2, usage, stopReason, content });
const sourcePair: AgentMessage[] = [
  assistant('toolUse', [{ type: 'toolCall', id: 'original-source-read', name: 'read_file',
    arguments: { path: 'runtime/palette.js' } }]),
  { role: 'toolResult', toolCallId: 'original-source-read', toolName: 'read_file',
    timestamp: 3, isError: false, content: [{ type: 'text',
      text: 'ORIGINAL_SOURCE_RECEIPT: export const palette="two";' }] },
];
const contentText = (value: any): string => typeof value === 'string' ? value :
  Array.isArray(value) ? value.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';

function nativeAgent(messages: readonly AgentMessage[] = []) {
  const wires: any[] = [];
  const agent = new Agent({
    initialState: { model, systemPrompt: 'Current host policy; original specification remains mandatory.',
      messages: structuredClone([...messages]), tools: [] },
    streamFn: (selected, context, options) => arkStream('unbilled-native-request-start')(
      selected, context, { ...options, fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)); wires.push(body);
        const delta = { role: 'assistant', content: 'Continue original work; no tool executed.' };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n';
        return new Response(frame(delta, null) + frame({}, 'stop') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      } }),
  });
  return { agent, wires };
}
function assertOriginalOnce(wire: any, withSource = false) {
  const userText = wire.messages.filter((message: any) => message.role === 'user')
    .map((message: any) => contentText(message.content)).join('\n');
  assert.equal(userText.split('全局任务中的角色：').length - 1, 1,
    'Actual native request must not accumulate another complete initial assignment');
  assert(userText.includes(initial), 'Every original constraint and its terminal remain complete');
  if (withSource) {
    assert.equal(wire.messages.filter((message: any) => message.role === 'tool' &&
      message.tool_call_id === 'original-source-read').length, 1);
    assert(JSON.stringify(wire.messages).includes('ORIGINAL_SOURCE_RECEIPT'));
    const calls = wire.messages.flatMap((message: any) => message.tool_calls ?? []);
    assert.equal(calls.filter((call: any) => call.id === 'original-source-read').length, 1,
      'The complete original call/result pair remains historical, with no additional execution');
  }
}

for (const restored of [undefined, [], [{ role: 'system', content: 'Historical policy',
  timestamp: 0 } satisfies AgentMessage]])
  test('fresh or empty native transcript receives the complete initial assignment: ' +
    (restored === undefined ? 'fresh' : restored.length ? 'system only' : 'empty'), async () => {
    const { agent, wires } = nativeAgent(restored);
    await startSubagentRequest(agent, initial, restored);
    assert.equal(wires.length, 1); assertOriginalOnce(wires[0]);
    assert.equal(agent.state.messages.at(-1)?.role, 'assistant');
  });

for (const messages of [[input], [input, ...sourcePair]])
  test('native continuation uses the actual ' + messages.at(-1)!.role +
    ' boundary without appending the assignment', async () => {
    assertSubagentTranscriptBoundary(messages);
    const raw = JSON.stringify(messages), { agent, wires } = nativeAgent(messages);
    await startSubagentRequest(agent, initial, messages);
    assert.equal(wires.length, 1); assertOriginalOnce(wires[0], messages.length > 1);
    assert.equal(JSON.stringify(messages), raw, 'Original authenticated transcript stays exact');
    assert.equal(agent.state.messages.filter(message => message.role === 'user').length, 1);
  });

for (const reason of ['stop', 'error', 'aborted', 'length'] as const)
  test('native assistant ' + reason + ' boundary receives a short current continuation', async () => {
    const messages = [input, ...sourcePair, assistant(reason)];
    assertSubagentTranscriptBoundary(messages);
    const raw = JSON.stringify(messages), { agent, wires } = nativeAgent(messages);
    await startSubagentRequest(agent, initial, messages);
    assert.equal(wires.length, 1); assertOriginalOnce(wires[0], true);
    const lastUser = wires[0].messages.findLast((message: any) => message.role === 'user');
    assert(contentText(lastUser.content).includes('role_task_context'));
    assert(Buffer.byteLength(contentText(lastUser.content)) < 512);
    assert.equal(JSON.stringify(messages), raw);
  });

test('three native restorations retain one complete assignment and the original source pair', async () => {
  let messages: AgentMessage[] = [input, ...sourcePair];
  for (let episode = 0; episode < 3; episode++) {
    assertSubagentTranscriptBoundary(messages);
    const raw = JSON.stringify(messages), { agent, wires } = nativeAgent(messages);
    await startSubagentRequest(agent, initial, messages);
    assert.equal(wires.length, 1); assertOriginalOnce(wires[0], true);
    assert.equal(JSON.stringify(messages), raw);
    messages = structuredClone(agent.state.messages.filter(message => message.role !== 'system'));
  }
  assert.equal(messages.filter(message => message.role === 'user' &&
    contentText(message.content) === initial).length, 1);
});
