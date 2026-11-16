import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'main', runId: 'run' };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall =>
  ({ type: 'toolCall', id, name, arguments: args });
const negative = (): AgentToolResult<Record<string, unknown>> => {
  const observation = { protocol: 'project-directory-observation-v1', path: 'gameplay/units', status: 'missing' };
  return { content: [{ type: 'text', text: JSON.stringify({
    error: '项目目录尚不存在：gameplay/units', code: 'PROJECT_DIRECTORY_MISSING', observation,
  }) }], details: { failed: true, outcome: 'failed', directoryObservation: observation } };
};
const ids = (messages: AgentMessage[]) => messages.flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []);
function append(archive: ToolContextArchive, messages: AgentMessage[], c: ToolCall,
  at: number, result: AgentToolResult<Record<string, unknown>>, isError = false, s = scope) {
  messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
    timestamp: at, content: [c], stopReason: 'toolUse', usage } satisfies AssistantMessage);
  const d = archive.save(s, c, result, isError, new Date(at + 1).toISOString());
  messages.push({ role: 'toolResult', toolCallId: c.id, toolName: c.name,
    timestamp: at + 1, ...archive.result(d), isError: d.isError });
  return d;
}
const observe = (a: ToolContextArchive, m: AgentMessage[], at = 1000) =>
  append(a, m, call('missing', 'list_files', { path: './gameplay//units' }), at, negative(), true);
async function fixture(fn: (a: ToolContextArchive, s: Store) => void | Promise<void>) {
  const dir = await mkdtemp('/tmp/lm-directory-context-'), store = new Store(join(dir, 'db'));
  try { await fn(new ToolContextArchive(store), store); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
const mutation = (a: ToolContextArchive, id = 'write', path = 'gameplay/units/index.js',
  outcome = 'completed', s = scope, at = 1002) => append(a, [],
    call(id, 'write_file', { path, content: 'export const state = "ready";' }), at,
    { content: [{ type: 'text', text: 'Written' }], details: outcome === 'unknown'
      ? { outcome: 'unknown', failed: true } : outcome === 'failed' ? { failed: true } : {} },
    outcome !== 'completed', s);

test('ordinary Main and child retire only matching negative observations without rewriting archives', async () => {
  for (const purpose of [undefined, 'main', 'subagent'] as const) await fixture((a, s) => {
    const messages: AgentMessage[] = [], original = observe(a, messages);
    append(a, messages, call('legacy', 'list_files', { path: 'gameplay/units' }), 1000,
      { content: [{ type: 'text', text: 'ENOENT old legacy text' }], details: { failed: true } }, true);
    append(a, messages, call('empty', 'list_files', { path: 'unrelated' }), 1000,
      { content: [{ type: 'text', text: '[]' }], details: {} });
    const snapshot = structuredClone(messages);
    assert(ids(a.normalize(messages, scope)).includes('missing'));
    mutation(a);
    const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    const output = a.normalize(messages, scope, new Set(['run']), purpose ? { purpose } : undefined);
    assert.deepEqual(ids(output), ['legacy', 'empty']);
    assert.deepEqual(a.normalize(output, scope, new Set(['run']), purpose ? { purpose } : undefined), output);
    assert.equal(a.find(scope.ownerId, scope.projectId, original.id).state, 'failed');
    assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
    assert.deepEqual(messages, snapshot);
  });
});

test('negative freshness uses original time across result/archive rereads, queries and continuation refs', async () => {
  for (const view of ['result', 'archive'] as const) await fixture(async (a, s) => {
    const messages: AgentMessage[] = [], d = observe(a, messages), reader = a.reader(scope, new Set(['run']));
    const first = call('before', 'read_tool_result', { ref: d.id, view, offset: 0, limit: 40 });
    const p = await reader.execute(first.id, first.arguments);
    const beforeRead = append(a, messages, first, 1002, p as AgentToolResult<Record<string, unknown>>);
    mutation(a, 'write', 'gameplay/units/index.js', 'completed', scope, 1004);
    const reread = call('after', 'read_tool_result', { ref: d.id, view, query: 'missing', limit: 100 });
    append(a, messages, reread, 1006, await reader.execute(reread.id, reread.arguments) as AgentToolResult<Record<string, unknown>>);
    if (view === 'result') {
      const continuation = call('continued', 'read_tool_result', { ref: beforeRead.id, offset: 40, limit: 40 });
      append(a, messages, continuation, 1008,
        await reader.execute(continuation.id, continuation.arguments) as AgentToolResult<Record<string, unknown>>);
    }
    const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    assert.deepEqual(ids(a.normalize(messages, { ...scope, runId: 'later' }, new Set(['run', 'later']))), []);
    assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
    assert.equal(a.find(scope.ownerId, scope.projectId, d.id).state, 'failed');
  });
});

test('unknown mutations retire freshness without proving creation; failed, running, foreign and unrelated do not', async () => {
  for (const kind of ['unknown', 'failed', 'running', 'owner', 'project', 'session', 'hidden',
    'unrelated', 'prefix', 'older'] as const) await fixture((a, s) => {
    const messages: AgentMessage[] = []; observe(a, messages);
    const other = { ...scope, ...(kind === 'owner' ? { ownerId: 'foreign' } : {}),
      ...(kind === 'project' ? { projectId: 'foreign' } : {}),
      ...(kind === 'session' ? { sessionId: 'foreign' } : {}),
      ...(kind === 'hidden' ? { runId: 'hidden' } : {}) };
    const path = kind === 'unrelated' ? 'runtime/unit.js' : kind === 'prefix'
      ? 'gameplay/units-other/index.js' : 'gameplay/units/index.js';
    const d = kind === 'running' ? a.begin(other,
      call('write', 'write_file', { path, content: 'w' }), new Date(1002).toISOString())
      : mutation(a, 'write', path, kind === 'unknown' || kind === 'failed' ? kind : 'completed',
        other, kind === 'older' ? 900 : 1002);
    const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    assert.equal(ids(a.normalize(messages, scope, new Set(['run']))).includes('missing'), kind !== 'unknown', kind);
    assert.equal(a.find(other.ownerId, other.projectId, d.id).state, d.state);
    assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
  });
});

test('new native negative receipts fail closed on argument, identity, error and metadata tampering', async () => {
  for (const kind of ['hash', 'path', 'metadata', 'code', 'status', 'id', 'call', 'wire'] as const)
    await fixture((a, s) => {
      const messages: AgentMessage[] = []; const d = observe(a, messages); mutation(a);
      if (['id', 'call'].includes(kind)) s.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
        .run(JSON.stringify({ ...d, [kind === 'id' ? 'id' : 'toolCallId']: 'wrong' }), 'tool-detail', d.id);
      else if (kind === 'wire') (messages[0] as AssistantMessage).content =
        [call('missing', 'list_files', { path: 'other' })];
      else if (kind === 'hash') {
        const p = s.get<{ id: string; text: string }>('tool-payload', d.id, scope.ownerId)!;
        s.put('tool-payload', scope.ownerId, { ...p, text: p.text + ' ' });
      } else {
        const result = negative();
        if (kind === 'metadata') (result.details.directoryObservation as any).path = 'other';
        if (kind === 'status') result.details.outcome = 'unknown';
        if (kind === 'code') (result.content[0] as { text: string }).text =
          (result.content[0] as { text: string }).text.replace('PROJECT_DIRECTORY_MISSING', 'ENOENT');
        const saved = s.get<{ id: string; text: string }>('tool-payload', d.id, scope.ownerId)!;
        const parsed = JSON.parse(saved.text);
        parsed.result = result;
        if (kind === 'path') parsed.arguments.path = 'other';
        const text = JSON.stringify(parsed, null, 2);
        s.put('tool-payload', scope.ownerId, { ...saved, text });
        s.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(JSON.stringify({
          ...d, sha256: createHash('sha256').update(text).digest('hex'),
        }), 'tool-detail', d.id);
      }
      assert.throws(() => a.normalize(messages, scope, new Set(['run'])), { statusCode: 404 }, kind);
    });
});

test('foreign observations cannot gain current-scope freshness from a matching current write', async () => {
  for (const kind of ['session', 'run'] as const) await fixture((a) => {
    const other = { ...scope, ...(kind === 'session' ? { sessionId: 'foreign' } : { runId: 'hidden' }) };
    const messages: AgentMessage[] = [];
    append(a, messages, call('foreign', 'list_files', { path: './gameplay//units' }), 1000, negative(), true, other);
    mutation(a);
    assert.deepEqual(ids(a.normalize(messages, scope, new Set(['run']))), ['foreign']);
  });
});

test('archive page payload and inspection cannot manufacture a fresh or retiring negative receipt', async () => {
  for (const kind of ['text', 'metadata'] as const) await fixture(async (a) => {
    const messages: AgentMessage[] = [], d = observe(a, []);
    mutation(a);
    const c = call('reread', 'read_tool_result', { ref: d.id, view: 'result', limit: 4000 });
    const result = await a.reader(scope, new Set(['run'])).execute(c.id, c.arguments);
    if (kind === 'text') (result.content[0] as { text: string }).text += ' forged';
    else (result.details.inspection as any).fileSha256 = '0'.repeat(64);
    append(a, messages, c, 1004, result as AgentToolResult<Record<string, unknown>>);
    assert.throws(() => a.normalize(messages, scope, new Set(['run'])), { statusCode: 404 });
  });
});
