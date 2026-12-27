import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { normalizeContext, type AssistantMessage, type ToolCall } from '@earendil-works/pi-ai';
import { convertResponsesMessages } from '@earendil-works/pi-ai/api/openai-responses-shared';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { Type } from 'typebox';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { createToolCallIdentity } from '../apps/agent/tool-call-identity.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';

const model = gatewayModel('https://offline.invalid');
const call = (id: string, value: string, name = 'lookup'): ToolCall =>
  ({ type: 'toolCall', id, name, arguments: { value } });
function reply(...calls: ToolCall[]): AssistantMessage {
  return {
    role: 'assistant', model: model.id, provider: model.provider, api: model.api,
    content: calls, stopReason: calls.length ? 'toolUse' : 'stop', timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
const ids = (m: AssistantMessage) => m.content.flatMap(p => p.type === 'toolCall' ? [p.id] : []);

test('only conflicting calls change, with no mutation of arguments or shared provider blocks', () => {
  const remapped: string[][] = [];
  const bind = createToolCallIdentity({ onRebind: (...args) => remapped.push(args) });
  const original = Object.freeze({ ...call('id', 'second'), thoughtSignature: 'signature',
    namespace: 'ns', argumentsError: 'original validation error' });
  const message = reply(call('id', 'first'), original, call('', 'third'), call('  ', 'fourth'));
  bind(message);
  const bound = ids(message);
  assert.equal(bound[0], 'id');
  assert.equal(new Set(bound).size, 4);
  assert(bound.slice(1).every(id => /^[a-zA-Z0-9_-]{1,40}$/.test(id)));
  assert.deepEqual(message.content[1], { ...original, id: bound[1] });
  assert.equal(original.id, 'id');
  bind(message);
  assert.deepEqual(ids(message), bound);
  assert.deepEqual(remapped.map(([, old]) => old), ['id', '', '  ']);
  const nextRun = reply(call('id', 'new-run'));
  createToolCallIdentity()(nextRun);
  assert.deepEqual(ids(nextRun), ['id']);
});

test('restored receipts reserve identities, cutoffs allow correction and aborted drafts never dispatch', () => {
  const blocked: string[] = [];
  const bind = createToolCallIdentity({ priorIds: ['old'], onDuplicate: id => blocked.push(id) });
  const partial = reply(call('truncated', 'incomplete'));
  partial.stopReason = 'length';
  bind(partial);
  for (const stopReason of ['aborted', 'error'] as const) {
    const draft = reply(call('ignored', 'not dispatched'));
    draft.stopReason = stopReason;
    bind(draft);
  }
  const retry = reply(call('truncated', 'complete'), call('old', 'new'), call('ignored', 'fresh'));
  bind(retry);
  const [corrected, restored, fresh] = ids(retry);
  assert.notEqual(corrected, 'truncated');
  assert.notEqual(restored, 'old');
  assert.equal(fresh, 'ignored');
  assert.deepEqual(blocked, [restored]);
});

test('Responses replays unique call/output pairs and preserves distinct provider item IDs', () => {
  const responseModel = { ...model, api: 'openai-responses' as const };
  const m = reply(call('shared|fc_a', 'A'), call('shared|fc_b', 'B'),
    call('shared|fc_b', 'C'), call('|fc_d', 'D'));
  m.api = responseModel.api;
  createToolCallIdentity()(m);
  const messages = convertResponsesMessages(responseModel, normalizeContext({ messages: [
    m, ...ids(m).map((toolCallId, i) => ({
      role: 'toolResult' as const, toolCallId, toolName: 'lookup', timestamp: Date.now(),
      content: [{ type: 'text' as const, text: String(i) }], isError: false,
    })),
  ] }), new Set([responseModel.provider]));
  const calls = messages.filter(item => item.type === 'function_call');
  assert.deepEqual(calls.map(item => item.id), ['fc_a', 'fc_b', undefined, 'fc_d']);
  assert.equal(calls[0].call_id, 'shared');
  const pairs = calls.map(item => item.call_id);
  assert(pairs.every(Boolean));
  assert.equal(new Set(pairs).size, 4);
  assert.deepEqual(messages.flatMap(item => item.type === 'function_call_output' ? [item.call_id] : []), pairs);
});

test('Chat SSE keeps interleaved argument fragments separate across indices sharing one ID', async () => {
  const requests: { role: string; tool_call_id?: string; content?: string;
    tool_calls?: { id: string; function: { arguments: string } }[] }[][] = [];
  const localFetch: typeof fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)).messages);
    const frame = (delta: object, finish_reason: string | null = null) =>
      'data: ' + JSON.stringify({ id: 'offline', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    const start = (index: number, value: string) => ({
      index, id: 'shared', type: 'function', function: { name: 'lookup', arguments: '{"value":"' + value },
    });
    const chunks = requests.length === 1 ? [
      frame({ role: 'assistant', tool_calls: [start(0, 'first')] }),
      frame({ tool_calls: [start(1, 'second')] }),
      frame({ tool_calls: [{ index: 1, function: { arguments: '-B"}' } }] }),
      frame({ tool_calls: [{ index: 0, function: { arguments: '-A"}' } }] }),
      frame({}, 'tool_calls'),
    ] : [frame({ role: 'assistant', content: 'done' }, 'stop')];
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of [...chunks, 'data: [DONE]\n\n']) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const stream = arkStream('offline-fixture');
  const bind = createToolCallIdentity();
  const agent = new Agent({
    initialState: { model, tools: [{
      name: 'lookup', label: 'lookup', description: 'In-memory echo',
      parameters: Type.Object({ value: Type.String() }),
      execute: async (_id, args) => ({
        content: [{ type: 'text', text: (args as { value: string }).value }], details: {},
      }),
    }] },
    streamFn: (current, context, options) => stream(current, context, { ...options, fetch: localFetch }),
  });
  agent.subscribe(event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') bind(event.message);
  });
  await agent.prompt('Simulate two lookups.');
  assert.equal(requests.length, 2);
  const calls = requests[1].flatMap(m => m.tool_calls ?? []);
  assert.equal(calls.length, 2, 'Both SSE indices must survive Pi parsing before message_end');
  assert.deepEqual(calls.map(c => JSON.parse(c.function.arguments)), [{ value: 'first-A' }, { value: 'second-B' }]);
  assert.equal(new Set(calls.map(c => c.id)).size, 2);
  const results = requests[1].filter(m => m.role === 'tool');
  assert.deepEqual(results.map(m => m.tool_call_id), calls.map(c => c.id));
  assert.deepEqual(results.map(m => m.content), ['first-A', 'second-B']);
});

test('Pi binds before dispatch, preserving a later failure and the duplicate write veto in the archive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-tool-identity-'));
  const store = new Store(join(dir, 'test.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const scope = { ownerId: 'o', projectId: 'p', sessionId: 's', runId: 'r' };
  const archive = new ToolContextArchive(store);
  const veto = new Set<string>();
  const bind = createToolCallIdentity({ onDuplicate: id => veto.add(id) });
  const executed: string[] = [];
  const tools: AgentTool[] = ['lookup', 'write_file'].map(name => ({
    name, label: name, description: 'In-memory probe', parameters: Type.Object({ value: Type.String() }),
    execute: async (id, args) => {
      if (name === 'write_file' && veto.has(id)) throw Error('duplicate write blocked');
      const value = (args as { value: string }).value;
      executed.push(value);
      if (value === 'failure') throw Error('second failed');
      return { content: [{ type: 'text', text: value }], details: {} };
    },
  }));
  const turns = [
    reply(call('same', 'first')),
    reply(call('same', 'failure'), call('', 'another'), call('same', 'no-write', 'write_file')),
    reply(),
  ];
  const agent = new Agent({
    initialState: { model, tools }, toolExecution: 'parallel',
    streamFn: () => {
      const stream = new AssistantMessageEventStream();
      const message = turns.shift()!;
      stream.push({ type: 'done', reason: message.stopReason === 'stop' ? 'stop' : 'toolUse', message });
      stream.end(message);
      return stream;
    },
    afterToolCall: async ({ toolCall, result, isError }) => {
      const detail = archive.save(scope, toolCall, result, isError, new Date().toISOString());
      return { ...archive.result(detail), isError: detail.isError };
    },
  });
  agent.subscribe(event => {
    if (event.type === 'message_end' && event.message.role === 'assistant') bind(event.message);
  });
  await agent.prompt('local test');
  assert.deepEqual(executed, ['first', 'failure', 'another']);
  assert.equal(archive.list(scope.ownerId, scope.projectId).length, 4);
  for (const purpose of ['main', 'subagent'] as const) {
    const projected = archive.normalize(agent.state.messages, scope, new Set([scope.runId]),
      { purpose, retainReadPages: purpose === 'main', requestProjection: true });
    const calls = projected.flatMap(m => m.role === 'assistant' ? ids(m) : []);
    const results = projected.filter(m => m.role === 'toolResult');
    assert.equal(new Set(calls).size, 4);
    assert.deepEqual(results.map(m => m.toolCallId), calls);
    assert.deepEqual(results.map(m => m.isError), [false, true, false, true]);
    assert.match(JSON.stringify(results[1].content), /second failed/);
    assert.match(JSON.stringify(results[3].content), /duplicate write blocked/);
  }
});
