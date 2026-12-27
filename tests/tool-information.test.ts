import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { runToolCall, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { taskDetails, systemPermissionIssue } from '../apps/agent/tool-feedback.ts';

const scope = { ownerId: 'u', projectId: 'p', sessionId: 's', runId: 'r' };
const stamp = () => new Date().toISOString();
const output = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-receipt-visibility-'));
  const store = new Store(join(dir, 'store.db'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  return new ToolContextArchive(store);
}

test('bounded excerpts keep the true end even for single-line errors and warning floods', () => {
  for (const source of [
    'start' + 'a'.repeat(5000) + 'END_OF_FAILURE',
    ('warning: ' + 'x'.repeat(260) + '\n').repeat(24) + 'END_OF_FAILURE',
    JSON.stringify({ errors: ['x'.repeat(5000)], exitCode: 17, nextOffset: 431, message: 'END_OF_FAILURE' }),
  ]) {
    const summary = summarizeToolOutput('diagnostic', source, true);
    assert.match(summary, /END_OF_FAILURE/);
    assert.match(summary, /read_tool_result/);
    assert(summary.length <= 1580);
    if (source.startsWith('{')) assert.match(summary, /nextOffset.*431/);
  }
});

test('MCP mixed content preserves text, status, cursor and binary types without projecting blob bytes', () => {
  const structuredContent = { outcome: 'failed', message: 'host denied', nextCursor: 'page-27' };
  const raw = JSON.stringify({ content: [
    { type: 'text', text: 'human-readable error' },
    { type: 'image', mimeType: 'image/png', data: 'Z'.repeat(4000) },
    { type: 'resource', resource: { mimeType: 'audio/wav', blob: 'B'.repeat(4000) } },
  ], structuredContent });
  const summary = summarizeToolOutput('mcp_vendor', raw, true);
  for (const part of ['human-readable error', 'image/png', 'audio/wav', 'page-27', 'host denied'])
    assert(summary.includes(part), part);
  assert.doesNotMatch(summary, /Z{12}|B{12}/);
  assert.deepEqual(taskDetails(structuredContent), { failed: true, outcome: 'failed' });
  assert.equal(systemPermissionIssue('powershell', '{}', { failed: true, code: 'EACCES', status: 'failed' }, true), 'command');
});

test('UTF-16 result pagination preserves astral characters and advances only by delivered text', async t => {
  const archive = await setup(t);
  const source = '甲😀乙😸x🧑🏽‍💻';
  const detail = archive.save(scope, { id: 'a', name: 'example', arguments: {} }, output(source), false, stamp());
  for (const limit of [2, 3, 4, 8]) {
    let received = '', offset: number | null = 0;
    while (offset !== null) {
      const page = archive.read('u', 'p', detail.id, { limit, offset, view: 'result' });
      assert(!/[\uD800-\uDFFF]/u.test(page.text));
      assert(page.text.length && page.text.length <= limit);
      received += page.text;
      offset = page.nextOffset;
    }
    assert.equal(received, source);
  }
  assert.throws(() => archive.read('u', 'p', detail.id, { limit: 1, offset: 1, view: 'result' }), /limit/);
  assert.deepEqual(archive.priorCallIds(scope), ['a']);
  assert.deepEqual(archive.priorCallIds({ ...scope, runId: 'other' }), []);
});

test('an SDK error after execution cannot erase the committed result or masquerade as ordinary success', async t => {
  const archive = await setup(t);
  const call = { name: 'write_file', id: 'write', arguments: { path: 'a' } };
  const committed = archive.save(scope, call, output('committed version v1'), false, stamp());
  const delivery = archive.finishEvent(scope, call, output('bookkeeping unavailable'), true, stamp());
  const text = archive.modelText(delivery);
  assert.match(text, /后处理失败/);
  assert.match(text, /bookkeeping unavailable/);
  assert.match(text, /committed version v1/);
  assert.equal(delivery.sha256, committed.sha256);
  assert.equal(archive.read('u', 'p', committed.id, { view: 'result' }).text, 'committed version v1');
  const empty = archive.save(scope, { ...call, id: 'empty' }, { content: [], details: {} }, false, stamp());
  assert.match(archive.modelText(empty), /未返回正文/);
  const denied = archive.save(scope, { ...call, id: 'denied' }, {
    ...output('未提供工具'), details: { notExecuted: true, code: 'TOOL_UNAVAILABLE', statusCode: 403 },
  }, false, stamp());
  assert.equal(denied.state, 'failed');
  assert.match(archive.modelText(denied), /TOOL_UNAVAILABLE.*403.*未执行/);
  const guard = archive.save(scope, { ...call, id: 'huge' }, output('a'.repeat(20000)), false,
    stamp(), undefined, { maxOutputBytes: 1000 });
  assert.match(archive.modelText(guard), /输出超限/);
  assert.equal(guard.state, 'completed');
});

test('SDK validation and policy denials can be read back via short ref after main and child projection', async t => {
  const archive = await setup(t);
  const runs = new Set([scope.runId]);
  const reader = archive.reader(scope, runs);
  const read: AgentTool = {
    name: 'read_file', label: 'read', description: 'read', parameters: Type.Object({ path: Type.String() }),
    execute: async () => { throw Error('must not dispatch'); },
  };
  const tools = [read, reader];
  for (const block of [true, false]) {
    const messages: AgentMessage[] = [];
    const execute = async (call: ToolCall) => {
      const message: AssistantMessage = {
        role: 'assistant', api: 'openai-completions', provider: 'test', model: 'fixture',
        content: [call], timestamp: Date.now(), stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      archive.begin(scope, call, stamp());
      const done = await runToolCall(call, {
        assistantMessage: message, context: { messages, tools }, tools,
        beforeToolCall: async () => call.name === 'read_file' ? { block: true, reason: 'scope rejected' } : undefined,
        afterToolCall: async ({ toolCall, args, result, isError }) => {
          const detail = archive.save(scope, { ...toolCall, arguments: args }, result, isError, stamp(), toolCall.arguments);
          return { ...archive.result(detail), isError: detail.isError };
        },
      });
      const saved = archive.finishEvent(scope, call, done.result, done.isError, stamp());
      messages.push(message, { role: 'toolResult', toolCallId: call.id, toolName: call.name,
        ...done.result, isError: done.isError, timestamp: Date.now() });
      return saved;
    };
    const failed = await execute({ type: 'toolCall', id: 'call-' + block, name: 'read_file',
      arguments: block ? { path: 'private' } : {} });
    assert.equal(failed.state, 'failed');
    const lookup = await execute({ type: 'toolCall', id: 'lookup-' + block, name: 'read_tool_result',
      arguments: { ref: 'r_' + failed.id.slice(0, 12) } });
    for (const purpose of ['main', 'subagent'] as const) {
      const normalize = (m: AgentMessage[]) => archive.normalize(m, scope, runs,
        { purpose, requestProjection: true, retainReadPages: true, contextWindowTokens: 32768 });
      const result = normalize(normalize(messages)).find(m => m.role === 'toolResult' && m.toolCallId === lookup.toolCallId);
      assert(result?.role === 'toolResult');
      assert.match(JSON.stringify(result.content), block ? /scope rejected/ : /required properties path/);
    }
  }
});
