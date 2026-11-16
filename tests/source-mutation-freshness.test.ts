import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { sourceMutationDigest } from '../apps/agent/source-mutation.ts';

// Authored receipt fixtures exercise archive authentication and query boundaries;
// actual worker/CAS/Main provenance is tested separately in the native suites.
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
const call = (id: string, name: string, arguments_: ToolCall['arguments'] = {}): ToolCall =>
  ({ type: 'toolCall', id, name, arguments: arguments_ });
async function fixture(fn: (a: ToolContextArchive, s: Store) => void | Promise<void>) {
  const dir = await mkdtemp('/tmp/lm-mutation-freshness-'), s = new Store(join(dir, 'db'));
  try { await fn(new ToolContextArchive(s), s); }
  finally { s.close(); await rm(dir, { recursive: true, force: true }); }
}
function append(a: ToolContextArchive, m: AgentMessage[], c: ToolCall, at = 1000, s = scope) {
  const d = a.save(s, c, { content: [{ type: 'text', text: '[]' }], details: {} }, false,
    new Date(at + 1).toISOString());
  m.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
    timestamp: at, content: [c], stopReason: 'toolUse', usage } satisfies AssistantMessage,
  { role: 'toolResult', toolCallId: c.id, toolName: c.name,
    timestamp: at + 1, ...a.result(d), isError: d.isError });
  return d;
}
function effect(a: ToolContextArchive, options: {
  paths?: string[]; outcome?: 'completed' | 'unknown'; failed?: boolean;
  protocol?: 'project-file-effects-v1' | 'project-directory-effects-v1';
  at?: number; id?: string; scope?: typeof scope;
} = {}) {
  const s = options.scope ?? scope, c = call(options.id ?? 'apply', 'apply_subagent_changes', { taskId: 'explicit-fixture' });
  return a.save(s, c, {
    content: [{ type: 'text', text: options.failed ? 'original tool failure' : '{"status":"fixture-only"}' }],
    details: { ...(options.failed ? { failed: true } : {}), sourceMutation: {
      protocol: 'project-source-mutation-v1', ...s, toolCallId: c.id, toolName: c.name,
      toolArgumentsSha256: sourceMutationDigest(c.arguments), effects: [{
        protocol: options.protocol ?? 'project-file-effects-v1', operation: 'apply_changes', outcome: options.outcome ?? 'completed',
        paths: options.paths ?? ['gameplay/units/index.js', 'runtime/state.json'],
        argumentsSha256: 'a'.repeat(64), resultSha256: options.outcome === 'unknown' ? null : 'b'.repeat(64),
      }],
    } },
  }, options.failed ?? false, new Date(options.at ?? 1005).toISOString());
}

test('ordinary Main retires only affected directory and glob observations using multiple native paths', async () => fixture((a, s) => {
  const m: AgentMessage[] = [];
  append(a, m, call('all', 'inspect_project'));
  append(a, m, call('game', 'list_files', { path: 'gameplay' }));
  append(a, m, call('runtime', 'list_files', { path: 'runtime' }));
  append(a, m, call('other', 'list_files', { path: 'gameplay-other' }));
  append(a, m, call('js', 'search_project', { path: 'gameplay', query: 'Unit', glob: '*.js' }));
  append(a, m, call('css', 'search_project', { path: 'gameplay', query: 'Unit', glob: '*.css' }));
  effect(a);
  const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
  const output = a.normalize(m, scope, new Set(['run']), { purpose: 'main' });
  assert.deepEqual(ids(output), ['other', 'css']);
  assert.deepEqual(a.normalize(output, scope, new Set(['run']), { purpose: 'main' }), output);
  assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
}));

test('native unknown effects retire freshness while retaining the failed tool outcome; reports, running and foreign scopes do not', async () => {
  for (const kind of ['unknown', 'failed-no-effects', 'report', 'running', 'owner', 'project', 'session', 'hidden', 'older'] as const)
    await fixture((a, s) => {
      const m: AgentMessage[] = [];
      append(a, m, call('old', 'list_files', { path: 'gameplay' }));
      let d;
      if (kind === 'running') d = a.begin(scope, call('running', 'apply_subagent_changes'), new Date(1005).toISOString());
      else if (['report', 'failed-no-effects'].includes(kind)) d = a.save(scope, call('report', 'apply_subagent_changes'), {
        content: [{ type: 'text', text: '{"status":"merged","changes":[{"path":"gameplay/units/index.js"}]}' }],
        details: kind === 'failed-no-effects' ? { failed: true } : {},
      }, kind === 'failed-no-effects', new Date(1005).toISOString());
      else d = effect(a, {
        outcome: kind === 'unknown' ? 'unknown' : 'completed', failed: kind === 'unknown',
        at: kind === 'older' ? 900 : 1005, scope: { ...scope,
          ...(kind === 'owner' ? { ownerId: 'foreign' } : {}),
          ...(kind === 'project' ? { projectId: 'foreign' } : {}),
          ...(kind === 'session' ? { sessionId: 'foreign' } : {}),
          ...(kind === 'hidden' ? { runId: 'hidden' } : {}),
        },
      });
      const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
      assert.equal(ids(a.normalize(m, scope, new Set(['run']))).includes('old'), kind !== 'unknown', kind);
      if (kind === 'unknown') assert.equal(a.find(scope.ownerId, scope.projectId, d.id).state, 'failed');
      assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
    });
});

test('native paths keep original archive time across result, archive and continuation reads', async () => {
  for (const view of ['result', 'archive'] as const) await fixture(async (a, s) => {
    const m: AgentMessage[] = [], original = append(a, m, call('old', 'list_files', { path: 'gameplay' }));
    const reader = a.reader(scope, new Set(['run']));
    const read = async (id: string, args: ToolCall['arguments'], at: number) => {
      const c = call(id, 'read_tool_result', args), result = await reader.execute(id, args);
      const d = a.save(scope, c, result, false, new Date(at).toISOString());
      m.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: at, content: [c], stopReason: 'toolUse', usage } satisfies AssistantMessage,
      { role: 'toolResult', toolCallId: id, toolName: c.name, timestamp: at, ...a.result(d), isError: false });
      return d;
    };
    const first = await read('first', { ref: original.id, view, offset: 0, limit: 1 }, 1002);
    effect(a, { at: 1003 });
    await read('later', { ref: original.id, view, limit: 4000 }, 1004);
    if (view === 'result') await read('continued', { ref: first.id, offset: 1, limit: 1 }, 1006);
    const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
    assert.deepEqual(ids(a.normalize(m, { ...scope, runId: 'later' }, new Set(['run', 'later']))), []);
    assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
  });
});

test('indexed native metadata and original payload tampering fail closed', async () => {
  for (const kind of ['payload', 'metadata-paths', 'metadata-operation', 'id', 'ownerId', 'toolCallId', 'arguments'] as const)
    await fixture((a, s) => {
      const m: AgentMessage[] = []; append(a, m, call('old', 'list_files', { path: 'gameplay' }));
      const d = effect(a);
      if (kind === 'payload') {
        const p = s.get<{ id: string; text: string }>('tool-payload', d.id, scope.ownerId)!;
        s.put('tool-payload', scope.ownerId, { ...p, text: p.text + ' ' });
      } else {
        const v = structuredClone(d);
        if (kind === 'metadata-paths') v.sourceMutation!.effects[0].paths.push('gameplay/other.js');
        else if (kind === 'metadata-operation') v.sourceMutation!.effects[0].operation = 'write_file';
        else if (kind === 'arguments') v.sourceMutation!.toolArgumentsSha256 = 'c'.repeat(64);
        else v[kind] = 'wrong';
        s.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
          .run(JSON.stringify(v), 'tool-detail', d.id);
      }
      assert.throws(() => a.normalize(m, scope, new Set(['run'])), { statusCode: 404 }, kind);
    });
});

test('a compacted native mutation remains bounded among unrelated multi-file receipts', async () => fixture((a, s) => {
  const m: AgentMessage[] = [];
  append(a, m, call('old', 'list_files', { path: 'gameplay' }));
  effect(a);
  for (let i = 0; i < 160; i++) effect(a, { id: 'noise-' + i, at: 1010 + i,
    paths: ['gameplay-other/noise-' + i + '.js', 'other/noise-' + i + '.json'] });
  const get = s.get.bind(s), reads: string[] = [];
  s.get = ((kind: string, id: string, owner?: string) => {
    if (kind === 'tool-payload') reads.push(id);
    return get(kind, id, owner);
  }) as typeof s.get;
  s.list = () => { throw Error('unbounded archive enumeration'); };
  assert.deepEqual(ids(a.normalize(m, scope, new Set(['run']))), []);
  assert.equal(new Set(reads).size, 2);
}));

test('directory effects affect ancestor listings without inventing glob matches, module sources or sibling directories', async () => fixture((a, s) => {
  const m: AgentMessage[] = [];
  append(a, m, call('root', 'inspect_project'));
  append(a, m, call('parent', 'list_files', { path: 'gameplay' }));
  append(a, m, call('created', 'list_files', { path: 'gameplay/units' }));
  append(a, m, call('sibling', 'list_files', { path: 'gameplay/other' }));
  append(a, m, call('child', 'list_files', { path: 'gameplay/units/not-created' }));
  append(a, m, call('all-search', 'search_project', { path: 'gameplay', query: 'unit' }));
  append(a, m, call('glob-search', 'search_project', { path: 'gameplay', query: 'unit', glob: '*.js' }));
  effect(a, { protocol: 'project-directory-effects-v1', paths: ['gameplay/units'], outcome: 'unknown', failed: true });
  const before = s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all();
  assert.deepEqual(ids(a.normalize(m, scope, new Set(['run']), { purpose: 'main' })),
    ['sibling', 'child', 'all-search', 'glob-search']);
  assert.deepEqual(s.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all(), before);
}));

test('directory receipts retain original archive time and authenticate their protocol and bounded native paths', async () => {
  for (const kind of ['valid', 'older', 'hidden', 'foreign', 'payload', 'protocol', 'paths', 'arguments'] as const)
    await fixture(async (a, s) => {
      const m: AgentMessage[] = [], old = append(a, m, call('old-dir', 'list_files', { path: 'gameplay' }));
      const d = effect(a, { protocol: 'project-directory-effects-v1', paths: ['gameplay/units'],
        outcome: 'unknown', failed: true, at: kind === 'older' ? 900 : 1005,
        scope: { ...scope, ...(kind === 'hidden' ? { runId: 'hidden' } : {}),
          ...(kind === 'foreign' ? { projectId: 'foreign' } : {}) } });
      const reader = a.reader(scope, new Set(['run']));
      const c = call('reread', 'read_tool_result', { ref: old.id, view: 'archive', limit: 4000 });
      const result = await reader.execute(c.id, c.arguments), page = a.save(scope, c, result, false, new Date(1010).toISOString());
      m.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: 1010, content: [c], stopReason: 'toolUse', usage } satisfies AssistantMessage,
      { role: 'toolResult', toolCallId: c.id, toolName: c.name, timestamp: 1010, ...a.result(page), isError: false });
      if (kind === 'payload') {
        const p = s.get<{ id: string; text: string }>('tool-payload', d.id, scope.ownerId)!;
        s.put('tool-payload', scope.ownerId, { ...p, text: p.text + ' ' });
      } else if (['protocol', 'paths', 'arguments'].includes(kind)) {
        const v = structuredClone(d);
        if (kind === 'protocol') v.sourceMutation!.effects[0].protocol = 'project-file-effects-v1';
        else if (kind === 'paths') v.sourceMutation!.effects[0].paths.push('gameplay/other');
        else v.sourceMutation!.toolArgumentsSha256 = 'c'.repeat(64);
        s.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?').run(JSON.stringify(v), 'tool-detail', d.id);
      }
      if (['payload', 'protocol', 'paths', 'arguments'].includes(kind))
        assert.throws(() => a.normalize(m, scope, new Set(['run'])), { statusCode: 404 }, kind);
      else assert.deepEqual(ids(a.normalize(m, scope, new Set(['run']))),
        kind === 'valid' ? [] : ['old-dir', 'reread'], kind);
    });
});
