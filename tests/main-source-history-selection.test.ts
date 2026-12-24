import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { Session } from '../packages/shared/types.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS, sourceWorkingSetLimit, mainSourceByteLimit } from '../apps/agent/tool-context.ts';
import { ConversationContext, contextSegments } from '../apps/agent/conversation-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { seedConversation } from './fixtures/conversation.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const policy = { purpose: 'main' as const, contextWindowTokens: 258000, maxOutputTokens: 128000 };

async function fixture(fn: (f: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const f = await createFixture();
  try { await fn(f); } finally { f.store.close(); await rm(f.dir, { recursive: true, force: true }); }
}
async function createFixture() {
  const dir = await mkdtemp('/tmp/lm-main-source-selection-'), store = new Store(join(dir, 'db'));
  const ownerId = randomUUID(), projectId = randomUUID(), sessionId = randomUUID();
  const session: Session = { id: sessionId, projectId, title: 'Authenticated source selection',
    messages: [], transcript: [], status: 'completed', createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), revision: 1 };
  store.put('session', ownerId, session);
  const seeded = seedConversation(store, ownerId, sessionId, 2, 10);
  const scope = { ownerId, projectId, sessionId, runId: seeded[1].runId };
  const readScope = { ...scope, runId: seeded[0].runId }, runs = new Set(seeded.map(s => s.runId));
  const archive = new ToolContextArchive(store);
  const sessions = new SessionService({ store, key: Buffer.alloc(32, 1),
    normalize: archive.normalize.bind(archive), checkRef: (ref, owner, project, visible) =>
      assert(visible.has(archive.find(owner, project, ref).runId)) });
  const prior = sessions.get(sessionId, ownerId).messages;
  const memory = { id: randomUUID(), projectId, at: new Date().toISOString(), mode: 'ark',
    sourceIds: prior.slice(0, 2).map(m => m.id),
    sourceHash: digest(prior.slice(0, 2).map(m => ({ ...m, outcome: 'completed' }))),
    items: [{ kind: 'reported', text: seeded[0].reply.text, sourceIds: [seeded[0].reply.id] }],
    unconfirmedRuns: 0 };
  store.put('conversation-memory', ownerId, { ...memory, sha256: digest(memory) });
  const context = () => new ConversationContext({ store, sessions, scope, apiUrl: 'http://127.0.0.1:1',
    token: 'unbilled-no-request', mode: 'ark', signal: new AbortController().signal, report: () => {} });
  let serial = 0;
  const baseAt = Date.parse(seeded[0].user.at);
  const addPage = (messages: AgentMessage[], path: string, source: string, offset = 0,
    otherScope = readScope, mixed = false) => {
    const at = baseAt + ++serial, text = source.slice(offset, offset + 4000), end = offset + text.length;
    const call = { type: 'toolCall' as const, id: 'source-page-' + serial, name: 'read_file',
      arguments: { path, offset, limit: 4000 } };
    const raw = { content: [{ type: 'text' as const, text: JSON.stringify({
      path, sha256: sha(source), offset, totalChars: source.length, nextOffset: end < source.length ? end : null,
    }) + '\n<file_contents untrusted="true">\n' + text + '\n</file_contents>' }],
    details: { filePage: true, inspection: { path, fileSha256: sha(source), offset, end, totalChars: source.length } } };
    const detail = archive.save(otherScope, call, raw, false, new Date(at).toISOString());
    const log = { type: 'toolCall' as const, id: 'source-log-' + serial, name: 'ordinary_log',
      arguments: { description: 'same atomic group' } };
    const extra = mixed ? archive.save(otherScope, log, {
      content: [{ type: 'text', text: 'ORIGINAL_MIXED_LOG' }], details: {},
    }, false, new Date(at).toISOString()) : undefined;
    messages.push({ role: 'assistant', provider: 'lightmao:deepseek-v4-1-flash-261017',
      model: 'fixture', api: 'openai-completions', stopReason: 'toolUse', usage, timestamp: at,
      content: [{ type: 'thinking', thinking: 'ORIGINAL_SOURCE_REASONING_' + serial },
        call, ...(mixed ? [log] : [])] },
    { role: 'toolResult', toolCallId: call.id, toolName: call.name, ...archive.result(detail),
      timestamp: at + 1, isError: false });
    if (extra) messages.push({ role: 'toolResult', toolCallId: log.id, toolName: log.name,
      ...archive.result(extra), timestamp: at + 1, isError: false });
    return detail;
  };
  const raw = (groups: AgentMessage[]) => {
    const transcript = store.get<Session>('session', sessionId, ownerId)!.transcript as AgentMessage[];
    return [transcript[0], ...groups, ...transcript.slice(1)];
  };
  const normalize = (groups: AgentMessage[], versions: Map<string, string>,
    options = policy) => archive.normalize(raw(groups), scope, runs, { ...options, fileVersions: versions });
  return { dir, store, archive, sessions, context, scope, readScope, runs, raw, addPage, normalize,
    baseAt, memory };
}
const members = (f: Awaited<ReturnType<typeof createFixture>>, messages: AgentMessage[]) =>
  f.archive.currentContext(messages).filter(m => m.role === 'toolResult' ||
    m.role === 'assistant' && m.content.some(c => c.type === 'toolCall'));
const projection = (messages: AgentMessage[]) => {
  const index = messages.find(m => m.role === 'assistant' && m.provider === 'lightmao-context');
  const text = index?.role === 'assistant' ? index.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n') : '';
  return text.includes('source-page-context-v1') ? JSON.parse(text.split('\n')[1]) : undefined;
};

test('complete mixed source/log group retains exact calls, source text and same-model reasoning across a real history projection', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [], source = '// preserved 中文😀\n' + 'x'.repeat(4200);
    f.addPage(groups, 'src/core.mjs', source, 0, f.readScope, true);
    const before = structuredClone(groups), preparedInput = f.normalize(groups, new Map([['src/core.mjs', sha(source)]]));
    const selected = f.archive.currentContext(preparedInput);
    assert.equal(members(f, preparedInput).length, 3);
    const records = f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    const prepared = await f.context().prepare(preparedInput, { modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 258000, maxOutputTokens: 128000 }, { retainedContext: selected });
    for (const message of selected) assert(prepared.includes(message));
    assert.deepEqual(groups, before);
    assert(JSON.stringify(prepared).includes('ORIGINAL_MIXED_LOG'));
    assert(JSON.stringify(prepared).includes('ORIGINAL_SOURCE_REASONING_1'));
    assert.deepEqual(projection(prepared).files[0].visible.ranges, [[0, 4000]]);
    assert.equal(projection(prepared).files[0].historicalFullRead, false);
    assert.deepEqual(f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(), records);
  });
});

test('large current policy and declarations retain only fitting whole source groups, preserving original archives', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [], versions = new Map<string, string>();
    for (let file = 0; file < 18; file++) {
      const path = `src/module-${file}.mjs`, text = 'x'.repeat(4000);
      versions.set(path, sha(text));
      f.addPage(groups, path, text);
    }
    const input = f.normalize(groups, versions);
    input.unshift({ role: 'system', content: '', timestamp: 0,
      sections: { currentPolicy: '策'.repeat(33000) } });
    const tools = [{ name: 'current_tools', description: '工'.repeat(27000),
      parameters: { type: 'object' } }];
    assert(members(f, input).length > 0);
    await assert.rejects(f.context().prepare(input, {
      modelId: 'deepseek-v4-1-flash-261017', ...policy,
    }, { tools, retainedContext: f.archive.currentContext(input) }),
    { code: 'CONTEXT_INPUT_TOO_LARGE' });
    const records = f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all();
    const model = { modelId: 'deepseek-v4-1-flash-261017', ...policy };
    const fixed = [input[0], input.findLast(m => m.role === 'user')!];
    const fixedBytes = contextSegments(fixed, tools).reduce((n, s) => n + s.bytes, 0);
    const sourceByteLimit = mainSourceByteLimit(fixedBytes, model);
    assert(sourceByteLimit > 4000 && sourceByteLimit < 12000);
    const bounded = f.archive.normalize(input, f.scope, f.runs, {
      ...policy, fileVersions: versions, sourceByteLimit,
    });
    assert(members(f, bounded).length > 0 && members(f, bounded).length < members(f, input).length);
    const prepared = await f.context().prepare(bounded, model, {
      tools, retainedContext: f.archive.currentContext(bounded),
    });
    for (const message of f.archive.currentContext(bounded)) assert(prepared.includes(message));
    assert.deepEqual(prepared.find(m => m.role === 'system'), input[0]);
    assert(JSON.stringify(prepared).includes('ORIGINAL_SOURCE_REASONING_18'));
    assert.deepEqual(f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(), records);
    assert(mainSourceByteLimit(1000, model) > sourceWorkingSetLimit({ ...policy, fileVersions: versions }));
    const roomy = f.archive.normalize(input, f.scope, f.runs, {
      ...policy, fileVersions: versions, sourceByteLimit: mainSourceByteLimit(1000, model),
    });
    assert.equal(members(f, roomy).length, members(f, input).length, 'ceiling cannot enlarge the original pool');
    const exhausted = f.archive.normalize(input, f.scope, f.runs, {
      ...policy, fileVersions: versions, sourceByteLimit: mainSourceByteLimit(258000, model),
    });
    assert.equal(members(f, exhausted).length, 0);
    await assert.rejects(f.context().prepare([
      { role: 'system', content: 'x'.repeat(258000), timestamp: 0 }, ...exhausted.slice(1),
    ], model, { tools, retainedContext: f.archive.currentContext(exhausted) }),
    { code: 'CONTEXT_INPUT_TOO_LARGE' }, 'a genuinely oversized fixed request still fails');
  });
});

test('copied objects, half-selected groups, orphan results and duplicate result IDs cannot cross the history boundary', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [], source = 'plain source';
    f.addPage(groups, 'src/core.mjs', source);
    const input = f.normalize(groups, new Map([['src/core.mjs', sha(source)]])), selected = members(f, input);
    assert.equal(selected.length, 2);
    for (const retainedContext of [selected.slice(0, 1), selected.slice(1), selected.map(m => ({ ...m }))])
      await assert.rejects(f.context().prepare(input, { modelId: 'deepseek-v4-1-flash-261017',
        contextWindowTokens: 258000, maxOutputTokens: 128000 }, { retainedContext }),
      { code: 'CONTEXT_CHECKPOINT_INVALID' });
    assert.deepEqual(f.archive.currentContext(selected.map(m => ({ ...m }))), []);
    const result = selected[1];
    await assert.rejects(f.context().prepare([result], { modelId: 'deepseek-v4-1-flash-261017' },
      { retainedContext: [result] }), { code: 'CONTEXT_CHECKPOINT_INVALID' });
    const duplicate = [...input], at = duplicate.indexOf(result);
    duplicate.splice(at + 1, 0, result);
    await assert.rejects(f.context().prepare(duplicate, { modelId: 'deepseek-v4-1-flash-261017' },
      { retainedContext: selected }), { code: 'CONTEXT_CHECKPOINT_INVALID' });
  });
});

test('known mutations retire selected source pages while failed/running attempts retain honest historical coverage', async () => {
  for (const outcome of ['completed', 'unknown', 'failed', 'running'] as const) await fixture(async f => {
    const groups: AgentMessage[] = [], source = 'old source', path = 'src/core.mjs';
    f.addPage(groups, path, source);
    const call = { id: 'host-mutation', name: 'write_file', arguments: { path, content: 'new source' } };
    if (outcome === 'running') f.archive.begin(f.readScope, call, new Date(f.baseAt + 100).toISOString());
    else f.archive.save(f.readScope, call, { content: [{ type: 'text', text: outcome }],
      details: outcome === 'unknown' ? { outcome: 'unknown' } : {} },
      outcome === 'failed', new Date(f.baseAt + 100).toISOString());
    const input = f.normalize(groups, new Map([[path, sha(source)]]));
    assert.equal(members(f, input).length, ['failed', 'running'].includes(outcome) ? 2 : 0);
    if (projection(input)) assert.equal(projection(input).files.length,
      ['failed', 'running'].includes(outcome) ? 1 : 0);
  });
});

test('foreign session receipts, unknown Main policy and a smaller source pool never acquire source retention authority', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [], source = 'other session source';
    f.addPage(groups, 'src/core.mjs', source, 0, { ...f.readScope, sessionId: randomUUID() });
    const input = f.normalize(groups, new Map([['src/core.mjs', sha(source)]]));
    assert.equal(members(f, input).length, 0);
    assert.equal(projection(input), undefined);
    const own: AgentMessage[] = [];
    f.addPage(own, 'src/own.mjs', 'own source');
    for (const options of [undefined, { purpose: 'main' as const }, {
      ...policy, contextWindowTokens: 32768, maxOutputTokens: 8192,
      fileVersions: new Map([['src/own.mjs', sha('own source')]]),
    }]) {
      const raw = f.raw(own), output = f.archive.normalize(raw, f.scope, f.runs, options);
      assert.equal(members(f, output).length, 0);
      assert.equal(projection(output), undefined);
    }
  });
});

test('Main source indexes describe actual retained Unicode pages after bounded eviction without enlarging either pool', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [], versions = new Map<string, string>();
    for (const name of ['a', 'b', 'c']) {
      const path = `src/${name}.mjs`, source = '汉'.repeat(9000);
      versions.set(path, sha(source));
      for (let offset = 0; offset < source.length; offset += 4000) f.addPage(groups, path, source, offset);
    }
    const output = f.normalize(groups, versions), selected = f.archive.currentContext(output);
    assert(members(f, output).length > 0 && members(f, output).length < groups.length);
    assert.equal(sourceWorkingSetLimit({ ...policy, fileVersions: versions }), 65000);
    const index = output.find(m => m.role === 'assistant' && m.provider === 'lightmao-context')!;
    assert(JSON.stringify(index).length > 0);
    if (index.role === 'assistant') assert(index.content.flatMap(c =>
      c.type === 'text' ? [c.text] : []).join('\n').length <= TOOL_CONTEXT_LIMITS.memory);
    const prepared = await f.context().prepare(output, { modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 258000, maxOutputTokens: 128000 }, { retainedContext: selected });
    const projected = projection(prepared);
    for (const file of projected.files) {
      const ranges: [number, number][] = prepared.flatMap(m => {
        if (m.role !== 'toolResult') return [];
        const ref = (m.details as any)?.archiveRef;
        if (!ref) return [];
        const d = f.archive.find(f.scope.ownerId, f.scope.projectId, ref);
        const p = JSON.parse(f.store.get<{ text: string }>('tool-payload', d.id, f.scope.ownerId)!.text);
        const i = p.result?.details?.inspection;
        return i?.path === file.path ? [[i.offset, i.end] as [number, number]] : [];
      }).toSorted((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const [start, end] of ranges) {
        const last = merged.at(-1);
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
      }
      assert.deepEqual(file.visible.ranges, merged);
      assert.equal(file.grantsAcceptance, undefined);
    }
    assert.equal(projected.grantsAcceptance, false);
    assert.deepEqual(f.archive.normalize(output, f.scope, f.runs, { ...policy, fileVersions: versions }), output);
  });
});

test('ordinary Act keeps overlapping reads within the real request budget without claiming a fresh hash', async () => {
  await fixture(async f => {
    const groups: AgentMessage[] = [];
    const document = 'a'.repeat(6654), style = 'b'.repeat(25397);
    for (const [path, text] of [['index.html', document], ['styles.css', style]])
      for (let offset = 0; offset < text.length; offset += 4000)
        f.addPage(groups, path, text, offset, f.scope);
    f.addPage(groups, 'styles.css', style, 0, f.scope);
    const project = (sourceByteLimit: number, retainReadPages = true) =>
      f.archive.normalize(f.raw(groups), f.scope, f.runs, {
        ...policy, sourceByteLimit, retainReadPages, requestProjection: true,
      });
    assert.equal(projection(project(96000, false)), undefined);
    const selected = project(96000);
    assert.equal(members(f, selected).length, 18);
    for (const file of projection(selected).files) {
      assert.equal(file.currentFilesystem, 'unknown');
      assert.equal(file.historicalFullRead, true);
      assert.deepEqual(file.visible.ranges, [[0, file.totalChars]]);
    }
    const small = project(5000);
    assert(projection(small).files.some((file: any) => file.omittedRead.ranges.length));
    assert(members(f, small).length <= 2);
    f.addPage(groups, 'index.html', 'current', 0, f.scope);
    const changed = project(96000);
    assert(!JSON.stringify(changed).includes('a'.repeat(256)));
    assert.equal(projection(changed).files.find((file: any) => file.path === 'index.html').sha256, sha('current'));
  });
});

test('a thousand overlapping historical pages use one change scan per projection and respect intervening writes', async () => {
  await fixture(async f => {
    const file = 'index.html', source = 'a'.repeat(8000);
    for (let i = 0; i < 1024; i++) f.addPage([], file, source, 0, f.readScope);
    const tail: AgentMessage[] = [];
    f.addPage(tail, file, source, 4000, f.scope);
    const prepare = f.store.db.prepare.bind(f.store.db);
    let scans = 0;
    f.store.db.prepare = sql => {
      if (sql.includes('AS legacyPath') || sql.includes('lightmao_context_native_mutation_affects_v1(')) scans++;
      return prepare(sql);
    };
    const project = () => projection(f.archive.normalize(f.raw(tail), f.scope, f.runs, {
      ...policy, sourceByteLimit: 96000, retainReadPages: true, requestProjection: true,
    })).files[0];
    assert.equal(project().historicalFullRead, true);
    assert.equal(scans, 1);
    // A restored write supersedes earlier pages, but never a later read of the very same version.
    f.archive.save(f.readScope, { id: 'late-receipt', name: 'write_file', arguments: { path: file, content: source } },
      { content: [{ type: 'text', text: 'ok' }], details: {} }, false, new Date(f.baseAt + 1025).toISOString());
    const fresh = project();
    assert.equal(fresh.historicalFullRead, false);
    assert.deepEqual(fresh.visible.ranges, [[4000, 8000]]);
    assert.equal(scans, 2);
  });
});
