import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall, AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';

const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'child', runId: 'run' };
const policy = { purpose: 'subagent' as const, contextWindowTokens: 1024000, maxOutputTokens: 128000 };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function append(
  archive: ToolContextArchive, messages: AgentMessage[], calls: ToolCall[], at: number,
  callScope = scope, outcome: 'completed' | 'failed' | 'unknown' = 'completed',
) {
  messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
    timestamp: at, content: calls, stopReason: 'toolUse', usage } satisfies AssistantMessage);
  return calls.map(call => {
    const detail = archive.save(callScope, call, {
      content: [{ type: 'text', text: call.name === 'write_file' ? 'Written' : '[]' }],
      details: outcome === 'unknown' ? { outcome: 'unknown' } : {},
    }, outcome !== 'completed', new Date(at + 1).toISOString());
    messages.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name,
      timestamp: at + 1, ...archive.result(detail), isError: detail.isError });
    return detail;
  });
}
const call = (id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall =>
  ({ type: 'toolCall', id, name, arguments: args });
const ids = (messages: AgentMessage[]) => messages.flatMap(m =>
  m.role === 'toolResult' ? [m.toolCallId] : []);
async function fixture(fn: (archive: ToolContextArchive, store: Store) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-source-observation-')), store = new Store(join(dir, 'db'));
  try { fn(new ToolContextArchive(store), store); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}

test('over-budget writes retire affected old directory/search groups even in a restored compacted tail', async () => {
  await fixture((archive, store) => {
    const messages: AgentMessage[] = [];
    append(archive, messages, [call('inspect-old', 'inspect_project')], 1000);
    append(archive, messages, [call('root-old', 'list_files', { path: '.' })], 1002);
    append(archive, messages, [call('game-old', 'list_files', { path: 'gameplay' })], 1004);
    append(archive, messages, [call('search-old', 'search_project', { query: 'Unit', path: 'gameplay', glob: '*.js' })], 1006);
    append(archive, messages, [call('other', 'list_files', { path: 'runtime' })], 1008);
    append(archive, messages, [call('glob-other', 'search_project', { query: 'Unit', path: 'gameplay', glob: '*.css' })], 1010);
    const write = call('write', 'write_file', { path: './gameplay//units.js', content: 'u'.repeat(18000) });
    append(archive, messages, [write], 1012);
    append(archive, messages, [call('newer', 'list_files', { path: 'gameplay' })], 1014);
    const original = structuredClone(messages);
    const before = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    const oldPolicy = archive.normalize(messages, scope, new Set([scope.runId]));
    assert(ids(oldPolicy).includes('game-old'), 'ordinary policy is unchanged');
    assert(!ids(oldPolicy).includes('write'), 'the original large call actually exceeds the tool pool');
    const restored = oldPolicy.filter(m => m.role !== 'assistant' || m.provider !== 'lightmao-context');
    for (const input of [messages, restored]) {
      const output = archive.normalize(input, scope, new Set([scope.runId]), policy);
      assert.deepEqual(ids(output), ['other', 'glob-other', 'newer']);
      assert.deepEqual(archive.normalize(output, scope, new Set([scope.runId]), policy), output);
      assert(JSON.stringify(output).includes('write_file'), 'original mutation remains discoverable in archive memory');
    }
    assert.deepEqual(messages, original);
    assert.deepEqual(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
    assert.equal(TOOL_CONTEXT_LIMITS.toolHistory, 12000);
  });
});

test('unknown mutations retire freshness without becoming successful; failed/running/foreign mutations do not', async () => {
  for (const outcome of ['unknown', 'failed', 'running', 'other-owner', 'other-project', 'other-session', 'hidden-run'] as const) {
    await fixture((archive, store) => {
      const messages: AgentMessage[] = [];
      append(archive, messages, [call('old', 'list_files', { path: 'gameplay' })], 1000);
      const mutationScope = { ...scope,
        ...(outcome === 'other-owner' ? { ownerId: 'foreign' } : {}),
        ...(outcome === 'other-project' ? { projectId: 'foreign' } : {}),
        ...(outcome === 'other-session' ? { sessionId: 'foreign' } : {}),
        ...(outcome === 'hidden-run' ? { runId: 'hidden' } : {}),
      };
      const write = call('write', 'edit_file', { path: 'gameplay/units.js', oldText: 'old', newText: 'new' });
      const detail = outcome === 'running'
        ? archive.begin(mutationScope, write, new Date(1002).toISOString())
        : append(archive, [], [write], 1002, mutationScope, outcome === 'unknown' || outcome === 'failed' ? outcome : 'completed')[0];
      const before = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
      const output = archive.normalize(messages, scope, new Set([scope.runId]), policy);
      assert.equal(ids(output).includes('old'), outcome !== 'unknown', outcome);
      assert.equal(archive.find(mutationScope.ownerId, mutationScope.projectId, detail.id).state, detail.state);
      assert.deepEqual(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
    });
  }
});

test('mixed provider call groups are retired atomically and archive mutations survive a later visible run', async () => {
  await fixture((archive, store) => {
    const messages: AgentMessage[] = [];
    append(archive, messages, [call('stale', 'list_files'), call('log', 'read_engine_log')], 1000);
    append(archive, [], [call('write', 'write_file', { path: 'units.js', content: 'small' })], 1002);
    const later = { ...scope, runId: 'later' };
    const before = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    const output = archive.normalize(messages, later, new Set(['run', 'later']), policy);
    assert.deepEqual(ids(output), []);
    assert.deepEqual(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
  });
});

test('selected archive mutation identities and original payload hashes fail closed', async () => {
  for (const field of ['payload', 'id', 'runId', 'toolCallId', 'ownerId'] as const) {
    await fixture((archive, store) => {
      const messages: AgentMessage[] = [];
      append(archive, messages, [call('old', 'list_files')], 1000);
      const detail = append(archive, [], [call('write', 'write_file', { path: 'units.js', content: 'small' })], 1002)[0];
      if (field === 'payload') {
        const payload = store.get<{ id: string; text: string }>('tool-payload', detail.id, scope.ownerId)!;
        store.put('tool-payload', scope.ownerId, { ...payload, text: payload.text.replace('small', 'other') });
      } else store.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
        .run(JSON.stringify({ ...detail, [field]: field === 'runId' ? 'later' : 'wrong' }), 'tool-detail', detail.id);
      const visible = new Set(['run', 'later']);
      assert.throws(() => archive.normalize(messages, scope, visible, policy), { statusCode: 404 }, field);
    });
  }
});

test('archive freshness reads only one relevant mutation payload amid many unrelated writes', async () => {
  await fixture((archive, store) => {
    const messages: AgentMessage[] = [];
    append(archive, messages, [call('old', 'list_files', { path: 'gameplay' })], 1000);
    append(archive, [], [call('relevant', 'write_file', { path: 'gameplay/units.js', content: 'small' })], 1002);
    for (let i = 0; i < 160; i++) append(archive, [], [
      call('noise-' + i, 'write_file', { path: 'gameplay-other/file-' + i + '.js', content: 'n'.repeat(5000) }),
    ], 1010 + i);
    const get = store.get.bind(store), reads: string[] = [];
    store.get = ((kind: string, id: string, owner?: string) => {
      if (kind === 'tool-payload') reads.push(id);
      return get(kind, id, owner);
    }) as typeof store.get;
    store.list = () => { throw Error('unbounded history read'); };
    const output = archive.normalize(messages, scope, new Set(['run']), policy);
    assert.deepEqual(ids(output), []);
    assert.equal(new Set(reads).size, 2, 'only the observation and matching mutation payload are loaded');
    assert.equal(reads.filter(id => id === reads.at(-1)).length, 1, 'the relevant mutation is read once');
  });
});

test('host-attested Main freshness retires old listings but small ordinary Main keeps its existing policy', async () => {
  await fixture((archive) => {
    const messages: AgentMessage[] = [];
    append(archive, messages, [call('old', 'list_files')], 1000);
    append(archive, [], [call('write', 'write_file', { path: 'units.js', content: 'small' })], 1002);
    assert.deepEqual(ids(archive.normalize(messages, scope)), ['old']);
    assert.deepEqual(ids(archive.normalize(messages, scope, new Set(['run']), {
      ...policy, purpose: 'main', fileVersions: new Map([['units.js', sha('small')]]),
    })), []);
  });
});
