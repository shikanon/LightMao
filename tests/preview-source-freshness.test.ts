import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { previewSourceReceipt } from '../apps/agent/preview-diagnostic-source.ts';

// Authored-record authentication/selection boundaries. Actual Main, file worker,
// preview HTTP and Electron input evidence has a separate native test.
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const files = [{ path: 'asset.png', bytes: 1, sha256: sha('a') },
  { path: 'index.html', bytes: 4, sha256: sha('html') }];
const snapshot = { files, totalBytes: 5, sha256: digest(files), excluded: [], excludedCount: 0 };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, total: 0, cacheWrite: 0 } };
const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
async function fixture(fn: (f: ReturnType<typeof setup>) => Promise<void> | void) {
  const root = await mkdtemp('/tmp/lm-preview-source-boundary-'), store = new Store(join(root, 'db'));
  try { await fn(setup(store)); } finally { store.close(); await rm(root, { recursive: true, force: true }); }
}
function setup(store: Store) {
  const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
  let clock = 5000;
  const append = (id: string, name: string, args: ToolCall['arguments'], result: AgentToolResult<any>,
    isError = false, context = scope) => {
    const call: ToolCall = { type: 'toolCall', id, name, arguments: args };
    const detail = archive.save(context, call, result, isError, new Date(clock++).toISOString());
    messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
      timestamp: clock, content: [call], stopReason: 'toolUse', usage } satisfies AssistantMessage,
    { role: 'toolResult', toolCallId: id, toolName: name, timestamp: clock,
      ...archive.result(detail), isError: detail.isError });
    return detail;
  };
  const preview: any = { id: 'preview', projectId: scope.projectId, entry: 'index.html',
    sourceSha256: snapshot.sha256, sessionId: scope.sessionId, runId: scope.runId,
    purpose: 'agent', url: 'http://127.0.0.1:9000/token/index.html',
    createdAt: new Date(2000).toISOString(), expiresAt: new Date(1000000).toISOString(),
    lastUsedAt: new Date(2500).toISOString(), active: true, busy: false, canClose: true };
  const capture = (id = 'preview-call', context = scope, observed = 1000, marker = true) => {
    const value = { ...preview, runId: context.runId };
    store.put('game-preview', scope.ownerId, { ...value, ownerId: scope.ownerId, snapshot: structuredClone(snapshot) });
    const receipt = previewSourceReceipt(context, id, {}, value, new Date(observed).toISOString());
    return append(id, 'start_game_preview', {}, { content: [{ type: 'text', text: JSON.stringify(value) }],
      details: marker ? { previewSource: receipt } : {} }, false, context);
  };
  const mutate = (id = 'mutation', context = scope, at?: number, directory = false) => {
    if (at !== undefined) clock = at;
    const args = { path: 'asset.png' };
    return append(id, 'import_asset', args, { content: [{ type: 'text', text: '{"ok":true}' }],
      details: { sourceMutation: { protocol: 'project-source-mutation-v1', ...context, toolCallId: id,
        toolName: 'import_asset', toolArgumentsSha256: digest(args), effects: [{
          protocol: directory ? 'project-directory-effects-v1' : 'project-file-effects-v1',
          operation: 'import_asset', outcome: 'completed', paths: ['asset.png'],
          argumentsSha256: digest(args), resultSha256: sha('native response'),
        }] } } }, false, context);
  };
  const read = async (id: string, args: ToolCall['arguments']) =>
    append(id, 'read_tool_result', args, await archive.reader(scope, new Set(['run', 'next'])).execute(id, args as any));
  const rewrite = (id: string, change: (p: any) => void) => {
    const d = store.list<any>('tool-detail', scope.ownerId).find(d => d.toolCallId === id)!;
    const p = JSON.parse(store.get<any>('tool-payload', d.id, scope.ownerId)!.text); change(p);
    const body = JSON.stringify(p, null, 2);
    store.put('tool-payload', scope.ownerId, { id: d.id, text: body });
    store.put('tool-detail', scope.ownerId, { ...d, sha256: sha(body) });
  };
  return { store, archive, messages, append, capture, mutate, read, rewrite,
    normalize: (versions?: Map<string, string>, visible?: Set<string>) =>
      ids(archive.normalize(messages, scope, visible, { purpose: 'main', fileVersions: versions })) };
}

test('current native preview receipt retires on actual file change, including a change during capture', async () => {
  for (const at of [undefined, 1200]) await fixture(f => {
    f.capture(); assert.deepEqual(f.normalize(), ['preview-call']); f.mutate('mutation', scope, at);
    assert.deepEqual(f.normalize(), ['mutation']);
  });
});
test('complete host manifest catches binary replacement, creation and deletion', async () => fixture(f => {
  f.capture(); const versions = new Map(files.map(f => [f.path, f.sha256]));
  assert.deepEqual(f.normalize(versions), ['preview-call']);
  for (const current of [new Map(versions).set('asset.png', sha('new')),
    new Map(versions).set('new.png', sha('new')), new Map([['index.html', sha('html')]])])
    assert.deepEqual(f.normalize(current), []);
}));
test('same-source server reuse gets a new invocation bound without renewing older receipts', async () => fixture(f => {
  f.capture('old'); f.mutate();
  f.capture('reused', scope, 5002);
  assert.deepEqual(f.normalize(new Map(files.map(f => [f.path, f.sha256]))), ['mutation', 'reused']);
}));
test('later preview touches, close and next-run reuse do not forge or destroy the original source', async () => fixture(f => {
  f.capture();
  const row = f.store.get<any>('game-preview', 'preview', scope.ownerId)!;
  f.store.put('game-preview', scope.ownerId, { ...row, runId: 'next',
    active: false, busy: true, canClose: false, lastUsedAt: new Date(9000).toISOString(),
    expiresAt: new Date(10000).toISOString(), url: 'http://127.0.0.1:9999/new/index.html' });
  assert.deepEqual(f.normalize(undefined, new Set(['run', 'next'])), ['preview-call']);
  f.mutate('next-mutation', { ...scope, runId: 'next' });
  assert.deepEqual(f.normalize(undefined, new Set(['run', 'next'])), ['next-mutation']);
}));
test('denied writes, directory effects and invisible/private mutations preserve the source receipt', async () => fixture(f => {
  f.capture(); f.mutate('directory', scope, undefined, true);
  f.append('denied', 'write_file', { path: 'index.html', content: 'new' },
    { content: [{ type: 'text', text: 'denied' }], details: { failed: true } }, true);
  for (const context of [{ ...scope, sessionId: 'other' }, { ...scope, projectId: 'private' },
    { ...scope, runId: 'invisible' }]) {
    const length = f.messages.length; f.mutate('foreign-' + JSON.stringify(context), context);
    f.messages.splice(length);
  }
  assert(f.normalize().includes('preview-call'));
}));
test('result, query, continuation and nested archive reads retain the original invocation source', async () => fixture(async f => {
  const d = f.capture();
  const page = await f.read('page', { ref: d.id, view: 'result', limit: 100 });
  const p = JSON.parse(f.store.get<any>('tool-payload', page.id, scope.ownerId)!.text);
  await f.read('continuation', { ref: page.id, offset: p.result.details.inspection.end });
  await f.read('nested', { ref: page.id, view: 'archive', limit: 4000 });
  await f.read('query', { ref: d.id, view: 'archive', query: 'sourceSha256', limit: 300 });
  assert(f.normalize().includes('continuation')); assert(f.normalize().includes('nested'));
  f.mutate(); assert.deepEqual(f.normalize(), ['mutation']);
  await f.read('late', { ref: d.id, view: 'result', limit: 4000 });
  assert.deepEqual(f.normalize(), ['mutation']);
}));
test('a compacted transcript still sees its original archived mutation before a late preview read', async () => fixture(async f => {
  const d = f.capture(); f.mutate(); f.messages.splice(2);
  await f.read('late', { ref: d.id, view: 'archive', limit: 4000 });
  assert.deepEqual(f.normalize(), []);
}));
test('explicit historical game reads and legacy/source-free failures stay history', async () => fixture(f => {
  f.capture('legacy', scope, 1000, false);
  f.append('denied-preview', 'start_game_preview', {},
    { content: [{ type: 'text', text: '{"error":"denied"}' }], details: { failed: true } }, true);
  f.append('history', 'read_game_version', { playtestId: 'old', path: 'index.html' },
    { content: [{ type: 'text', text: '{"referenceOnly":true,"acceptance":false}' }], details: {} });
  f.mutate(); assert.deepEqual(f.normalize(), ['legacy', 'denied-preview', 'history', 'mutation']);
}));
test('native metadata cannot opt an unrelated tool into preview freshness', async () => fixture(f => {
  const d = f.capture();
  const p = JSON.parse(f.store.get<any>('tool-payload', d.id, scope.ownerId)!.text);
  f.append('mcp', 'mcp_custom_preview', {}, p.result); f.messages.splice(0, 2); f.mutate();
  assert.deepEqual(f.normalize(), ['mcp', 'mutation']);
}));
test('preview provenance, full source and archive page contradictions fail closed', async () => {
  for (const mode of ['owner', 'session', 'run', 'call', 'time', 'args', 'result', 'json', 'array', 'manifest',
    'bytes', 'order', 'entry', 'stored-owner', 'page', 'continuation']) await fixture(async f => {
    const d = f.capture();
    if (['manifest', 'bytes', 'order', 'entry', 'stored-owner'].includes(mode)) {
      const row = f.store.get<any>('game-preview', 'preview', scope.ownerId)!;
      if (mode === 'manifest') row.snapshot.sha256 = sha('foreign');
      if (mode === 'bytes') row.snapshot.totalBytes++;
      if (mode === 'order') row.snapshot.files.reverse();
      if (mode === 'entry') row.entry = 'other.html';
      if (mode === 'stored-owner') row.ownerId = 'foreign';
      f.store.put('game-preview', scope.ownerId, row);
    } else if (mode === 'page' || mode === 'continuation') {
      const page = await f.read('page', { ref: d.id, view: 'result', limit: 100 });
      if (mode === 'page') f.rewrite('page', p => { p.result.content[0].text += 'fabricated'; });
      else {
        const p = JSON.parse(f.store.get<any>('tool-payload', page.id, scope.ownerId)!.text);
        await f.read('next', { ref: page.id, offset: p.result.details.inspection.end });
        f.rewrite('next', p => { p.result.details.inspection.archiveRef = sha('foreign'); });
      }
    } else f.rewrite('preview-call', p => {
      const r = p.result.details.previewSource;
      if (mode === 'owner') r.ownerId = 'foreign';
      if (mode === 'session') r.sessionId = 'foreign';
      if (mode === 'run') r.runId = 'foreign';
      if (mode === 'call') r.toolCallId = 'foreign';
      if (mode === 'time') r.observedAt = new Date(9000).toISOString();
      if (mode === 'args') r.toolArgumentsSha256 = sha('foreign');
      if (mode === 'json') p.result.content[0].text = '{broken';
      if (mode === 'array') p.result.content[0].text = '[]';
      if (mode === 'result') {
        const v = JSON.parse(p.result.content[0].text); v.sourceSha256 = sha('foreign');
        p.result.content[0].text = JSON.stringify(v);
      }
    });
    assert.throws(() => f.normalize(), { statusCode: 404 }, mode);
  });
});
