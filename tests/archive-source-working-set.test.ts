import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive, sourceWorkingSetLimit } from '../apps/agent/tool-context.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'child', runId: 'attempt' };
const policy = { purpose: 'subagent' as const, contextWindowTokens: 258000, maxOutputTokens: 128000 };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const body = 'FIRST_SOURCE_PAGE\n' + 'a'.repeat(7000) + '汉'.repeat(4000) + 'c'.repeat(4000);
const legacy = (text: string) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(text, null, 2) }],
  details: { inspection: { path: 'docs/contract.json', fileSha256: sha(text),
    offset: 0, end: text.length, totalChars: text.length } },
});
async function fixture(run: (archive: ToolContextArchive, store: Store) => Promise<void>) {
  const dir = await mkdtemp('/tmp/lm-archive-source-boundary-');
  const store = new Store(join(dir, 'db'));
  try { await run(new ToolContextArchive(store), store); }
  finally { store.close(); await rm(dir, { recursive: true, force: true }); }
}
function add(
  archive: ToolContextArchive, messages: AgentMessage[], call: ToolCall,
  result: any, at: number, callScope = scope, isError = false, thinking?: string,
) {
  const detail = archive.save(callScope, call, result, isError, new Date(at).toISOString());
  const assistant: AssistantMessage = {
    role: 'assistant', provider: thinking ? 'lightmao:deepseek-v4-1-flash-261017' : 'fixture',
    api: 'openai-completions', model: 'fixture', timestamp: at, stopReason: 'toolUse', usage,
    content: [...(thinking ? [{ type: 'thinking' as const, thinking }] : []), call],
  };
  messages.push(assistant, { role: 'toolResult', toolCallId: call.id, toolName: call.name,
    ...archive.result(detail), timestamp: at + 1, isError });
  return detail;
}
function original(archive: ToolContextArchive, text = body, at = 1000, callScope = scope) {
  return archive.save(callScope,
    { id: 'original-' + at, name: 'read_file', arguments: { path: 'docs/contract.json' } },
    legacy(text), false, new Date(at).toISOString());
}
async function read(
  archive: ToolContextArchive, messages: AgentMessage[], ref: string,
  offset: number, at: number, options: Record<string, unknown> = {},
) {
  const args = { ref, offset, limit: 4000, view: 'result', ...options };
  const result = await archive.reader(scope, new Set([scope.runId])).execute('read-' + at, args);
  return add(archive, messages, { type: 'toolCall', id: 'read-' + at,
    name: 'read_tool_result', arguments: args }, result, at);
}
const resultIds = (messages: AgentMessage[]) => messages.flatMap(m =>
  m.role === 'toolResult' ? [m.toolCallId] : []);
const normalize = (archive: ToolContextArchive, messages: AgentMessage[]) =>
  archive.normalize(messages, scope, new Set([scope.runId]), policy);

test('only current host-tagged separate reads survive as ordinary pages, never as project source', async () => {
  await fixture(async archive => {
    const messages: AgentMessage[] = [];
    const main = { ...policy, purpose: 'main' as const, requestProjection: true, retainReadPages: true };
    const visible = new Set([scope.runId]);
    for (const [id, flags] of [
      ['outside', { externalFile: true }], ['notes', { projectContextFile: true }], ['untagged', {}],
    ] as const) {
      const path = id === 'notes' ? '.lightmao/MEMORY.md' : 'D:\\data\\sample.txt';
      const detail = add(archive, messages, { type: 'toolCall', id, name: 'read_file', arguments: { path } }, {
        content: [{ type: 'text', text: JSON.stringify({ path }) +
          '\n<file_contents untrusted="true">\n{"externalFile":true}\n</file_contents>' }],
        details: { filePage: true, ...flags },
      }, 1000);
      if (id === 'outside') await read(archive, messages, detail.id, 0, 2000);
    }
    const result = archive.normalize(messages, scope, visible, main);
    assert.deepEqual(resultIds(result), ['outside', 'read-2000', 'notes']);
    assert.doesNotMatch(JSON.stringify(result), /source-page-context-v1/);
    const later = archive.normalize(messages, { ...scope, runId: 'later' }, new Set([...visible, 'later']), main);
    assert.deepEqual(resultIds(later), []);
  });
});

test('a complete escaped contract read shares the unchanged source pool; logs remain separately bounded and receipts survive restore', async () => {
  await fixture(async (archive, store) => {
    const source = original(archive), messages: AgentMessage[] = [];
    for (let offset = 0; offset < JSON.stringify(body).length; offset += 4000)
      await read(archive, messages, source.id, offset, 2000 + offset);
    for (let i = 0; i < 20; i++)
      add(archive, messages, { type: 'toolCall', id: 'log-' + i, name: 'ordinary_log',
        arguments: { offset: i } }, { content: [{ type: 'text', text: 'OLD_LOG_' + i + 'l'.repeat(1700) }],
        details: {} }, 20000 + i);
    const before = store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    assert.equal(sourceWorkingSetLimit(policy), 32500);
    const compacted = normalize(archive, messages);
    for (let offset = 0; offset < JSON.stringify(body).length; offset += 4000)
      assert(resultIds(compacted).includes('read-' + (2000 + offset)));
    assert(!resultIds(compacted).includes('log-0'));
    assert(JSON.stringify(compacted).includes('FIRST_SOURCE_PAGE'));
    assert.deepEqual(normalize(archive, compacted), compacted);
    assert.deepEqual(store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(), before);
    const small = archive.normalize(messages, scope, new Set([scope.runId]), {
      ...policy, contextWindowTokens: 32768, maxOutputTokens: 8192,
    });
    assert(resultIds(small).filter(id => id.startsWith('read-')).length < 4);
  });
});

test('archive duplicates cannot evict another page; native file offsets and escaped result offsets never deduplicate each other', async () => {
  await fixture(async archive => {
    const text = 'native 中文\n' + 'a'.repeat(3000), source = original(archive, text),
      messages: AgentMessage[] = [];
    const nativeText = text.slice(0, 2000);
    const header = { path: 'docs/contract.json', sha256: sha(text), offset: 0,
      nextOffset: 2000, totalChars: text.length };
    add(archive, messages, { type: 'toolCall', id: 'native', name: 'read_file',
      arguments: { path: header.path, offset: 0, limit: 2000 } }, {
      content: [{ type: 'text', text: JSON.stringify(header) +
        '\n<file_contents untrusted="true">\n' + nativeText + '\n</file_contents>' }],
      details: { filePage: true, inspection: { path: header.path, fileSha256: header.sha256,
        offset: 0, end: 2000, totalChars: text.length } },
    }, 1100);
    await read(archive, messages, source.id, 0, 2000, { limit: 2000 });
    for (let i = 0; i < 10; i++)
      await read(archive, messages, source.id, 0, 3000 + i, { limit: 2000 });
    const compacted = normalize(archive, messages);
    assert.deepEqual(resultIds(compacted), ['native', 'read-3009']);
    const whole = await read(archive, messages, source.id, 0, 5000, { limit: 4000 });
    assert.equal(resultIds(normalize(archive, messages)).filter(id => id.startsWith('read-')).length, 1);
    assert.equal(resultIds(normalize(archive, messages)).at(-1), whole.toolCallId);
  });
});

test('archive rereads never revive a pre-write source version even when the mutation is absent from the restored transcript', async () => {
  for (const outcome of ['completed', 'unknown', 'failed', 'running'] as const)
    await fixture(async archive => {
      const source = original(archive, 'old version'), messages: AgentMessage[] = [];
      const call = { id: 'mutation', name: 'write_file', arguments: {
        path: 'docs/contract.json', content: 'new version',
      } };
      if (outcome === 'running') archive.begin(scope, call, new Date(2000).toISOString());
      else archive.save(scope, call, { content: [{ type: 'text', text: outcome }],
        details: outcome === 'unknown' ? { outcome: 'unknown' } : {} },
      outcome === 'failed', new Date(2000).toISOString());
      await read(archive, messages, source.id, 0, 3000);
      const compacted = normalize(archive, messages);
      assert.equal(resultIds(compacted).length, ['failed', 'running'].includes(outcome) ? 1 : 0);
      const current = original(archive, 'new version', 4000);
      await read(archive, messages, current.id, 0, 5000);
      assert(resultIds(normalize(archive, messages)).includes('read-5000'));
    });
});

test('current host hashes and newer original observations retire old archives; archive-view and result-view coordinates remain independent', async () => {
  await fixture(async archive => {
    const source = original(archive, 'old source'), messages: AgentMessage[] = [];
    await read(archive, messages, source.id, 0, 2000);
    assert.equal(resultIds(archive.normalize(messages, scope, new Set([scope.runId]), {
      ...policy, fileVersions: new Map([['docs/contract.json', sha('new source')]]),
    })).length, 0);
    const newer = original(archive, 'new source', 3000);
    await read(archive, messages, newer.id, 0, 4000);
    await read(archive, messages, newer.id, 0, 5000, { view: 'archive' });
    const compacted = normalize(archive, messages);
    assert.deepEqual(resultIds(compacted), ['read-4000', 'read-5000']);
    assert.deepEqual(normalize(archive, compacted), compacted);
  });
});

test('exact continuation and query pages bind to their original source; missing queries and malformed pages cannot become source evidence', async () => {
  await fixture(async archive => {
    const source = original(archive, 'first\n' + 'x'.repeat(5000) + 'needle\n' + 'y'.repeat(1000)),
      messages: AgentMessage[] = [];
    const first = await read(archive, messages, source.id, 0, 2000);
    await read(archive, messages, first.id, 4000, 3000, { view: undefined });
    await read(archive, messages, source.id, 0, 4000, { query: 'needle', limit: 100 });
    await read(archive, messages, source.id, 0, 5000, { query: 'does-not-exist' });
    const compacted = normalize(archive, messages);
    assert(resultIds(compacted).includes('read-2000'));
    assert(resultIds(compacted).includes('read-3000'));
    assert(resultIds(compacted).includes('read-4000'));
    assert(!resultIds(compacted).includes('read-5000'));
    const raw = await archive.reader(scope).execute('bad-page', { ref: source.id, limit: 100 });
    (raw.details as any).inspection.end++;
    add(archive, messages, { type: 'toolCall', id: 'bad-page', name: 'read_tool_result',
      arguments: { ref: source.id, limit: 100 } }, raw, 6000);
    assert(!resultIds(normalize(archive, messages)).includes('bad-page'));
  });
});

test('foreign sessions and runs, corrupt payloads and false file hashes cannot acquire the source pool', async () => {
  for (const kind of ['session', 'run', 'payload', 'file-hash'] as const)
    await fixture(async (archive, store) => {
      const sourceScope = kind === 'session' ? { ...scope, sessionId: 'other' } :
        kind === 'run' ? { ...scope, runId: 'other' } : scope;
      const source = original(archive, 'bounded source', 1000, sourceScope);
      const messages: AgentMessage[] = [];
      if (kind === 'payload') {
        const raw = store.get<any>('tool-payload', source.id, scope.ownerId);
        store.put('tool-payload', scope.ownerId, { ...raw, text: raw.text + ' ' });
        await assert.rejects(read(archive, messages, source.id, 0, 2000), /执行详情不存在/);
      } else if (kind === 'run')
        await assert.rejects(read(archive, messages, source.id, 0, 2000), /执行详情不存在/);
      else if (kind === 'session') {
        await read(archive, messages, source.id, 0, 2000);
        assert.throws(() => normalize(archive, messages), /执行详情不存在/);
      } else {
        const raw = legacy('bounded source');
        raw.details.inspection.fileSha256 = 'a'.repeat(64);
        const bad = archive.save(scope, { id: 'false-source', name: 'read_file',
          arguments: { path: 'docs/contract.json' } }, raw, false, new Date(1100).toISOString());
        await read(archive, messages, bad.id, 0, 2000);
        assert.equal(resultIds(normalize(archive, messages)).length, 0);
      }
    });
});

test('oversized reasoning and mixed ordinary results evict whole groups without altering their immutable raw receipts', async () => {
  await fixture(async (archive, store) => {
    const source = original(archive, 'small source'), messages: AgentMessage[] = [];
    const args = { ref: source.id, offset: 0, limit: 4000, view: 'result' };
    const raw = await archive.reader(scope).execute('reasoning', args);
    const detail = add(archive, messages, { type: 'toolCall', id: 'reasoning',
      name: 'read_tool_result', arguments: args }, raw, 2000, scope, false, 'private'.repeat(8000));
    const payload = store.get<any>('tool-payload', detail.id, scope.ownerId);
    assert.equal(resultIds(normalize(archive, messages)).length, 0);
    assert.deepEqual(store.get<any>('tool-payload', detail.id, scope.ownerId), payload);
    const sourceCall = { type: 'toolCall' as const, id: 'mixed-source', name: 'read_tool_result', arguments: args };
    const logCall = { type: 'toolCall' as const, id: 'mixed-log', name: 'ordinary_log', arguments: {} };
    const group: AgentMessage[] = [];
    add(archive, group, sourceCall, raw, 3000);
    add(archive, group, logCall, { content: [{ type: 'text', text: 'x'.repeat(2000) }], details: {} }, 3001);
    const assistant = group[0] as AssistantMessage;
    assistant.content.push(logCall, { type: 'thinking', thinking: 'mixed private'.repeat(1500) });
    assistant.provider = 'lightmao:deepseek-v4-1-flash-261017';
    messages.push(assistant, group[1], group[3]);
    assert.equal(resultIds(normalize(archive, messages)).length, 0);
  });
});
