import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { engineRunSchema } from '../apps/agent/engine-runner.ts';
import { sourceMutationDigest as digest } from '../apps/agent/source-mutation.ts';

// Authored native-record fixtures verify freshness and authentication boundaries.
// Actual file workers, engine processes and Main transport are exercised separately.
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const files = [{ path: 'asset.png', bytes: 1, sha256: sha('a') },
  { path: 'module.gd', bytes: 2, sha256: sha('gd') }];
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, total: 0, cacheWrite: 0 } };
const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
async function fixture(fn: (f: ReturnType<typeof setup>) => Promise<void> | void) {
  const root = await mkdtemp('/tmp/lm-godot-diagnostic-freshness-'), store = new Store(join(root, 'db'));
  try { await fn(setup(store)); } finally { store.close(); await rm(root, { recursive: true, force: true }); }
}
function setup(store: Store) {
  const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
  let clock = 5000;
  const append = (id: string, name: string, args: ToolCall['arguments'], result: AgentToolResult<any>,
    isError = false, context = scope) => {
    const c: ToolCall = { type: 'toolCall', id, name, arguments: args };
    const d = archive.save(context, c, result, isError, new Date(clock++).toISOString());
    messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
      timestamp: clock, content: [c], stopReason: 'toolUse', usage } satisfies AssistantMessage,
    { role: 'toolResult', toolCallId: id, toolName: name, timestamp: clock,
      ...archive.result(d), isError: d.isError });
    return d;
  };
  const diagnostic = (action = 'check_script', status = 'completed') => {
    const id = 'job-' + action, args = { action, ...(['check_script', 'script'].includes(action) ? { script: 'module.gd' } : {}) };
    const input = engineRunSchema.parse({ ...args, requestId: `run:diagnostic-${action}` });
    const snapshot = { sha256: digest(files), fileCount: files.length, totalBytes: 3, excludedCount: 0 };
    const job = { id, projectId: scope.projectId, runId: scope.runId, ...input, snapshot, status,
      stage: 'finished', startedAt: new Date(1000).toISOString(), endedAt: new Date(4000).toISOString(),
      version: 'native-record-fixture', executableSha256: sha('executable'), phases: [], artifacts: [],
      diagnostics: status === 'failed' ? ['actual archived diagnostic'] : [], verification: 'process_only' };
    store.put('engine-job', scope.ownerId, { ...job, inputHash: digest(input) });
    store.put('engine-input', scope.ownerId, { id, files, totalBytes: 3, sha256: digest(files), excluded: [], excludedCount: 0 });
    const error = status !== 'completed', unknown = ['cancelled', 'interrupted'].includes(status);
    const d = append('diagnostic-' + action, 'run_godot', args, {
      content: [{ type: 'text', text: JSON.stringify({ ...job, source: 'godot-engine', logRef: id }) }],
      details: error ? { failed: true, outcome: unknown ? 'unknown' : 'failed' } : {},
    }, error);
    return { d, job };
  };
  const mutate = (id = 'mutation', protocol = 'project-file-effects-v1', outcome = 'completed', context = scope,
    at?: number) => {
    if (at !== undefined) clock = at;
    const args = { path: 'asset.png' };
    const receipt = { protocol: 'project-source-mutation-v1', ...context, toolCallId: id,
      toolName: 'import_asset', toolArgumentsSha256: digest(args), effects: [{
        protocol, operation: 'import_asset', outcome, paths: ['asset.png'],
        argumentsSha256: digest(args), resultSha256: sha('actual native response fixture'),
      }] };
    return append(id, 'import_asset', args, { content: [{ type: 'text', text: '{"ok":true}' }],
      details: { sourceMutation: receipt, ...(outcome === 'unknown' ? { outcome: 'unknown' } : {}) } },
    outcome === 'unknown', context);
  };
  const read = async (id: string, args: ToolCall['arguments'], context = scope, visible = new Set([context.runId])) => {
    const result = await archive.reader(context, visible).execute(id, args as any);
    return append(id, 'read_tool_result', args, result, false, context);
  };
  const log = (id: string, jobId: string, context = scope, content = 'raw engine log\n') =>
    append(id, 'read_engine_log', { jobId, offset: 0, limit: 4000 }, {
      content: [{ type: 'text', text: JSON.stringify({ jobId, status: 'completed', text: content,
        offset: 0, nextOffset: null, totalChars: content.length, found: null }) }], details: {},
    }, false, context);
  return { store, archive, messages, append, diagnostic, mutate, read, log,
    normalize: (visible?: Set<string>, versions?: Map<string, string>) =>
      ids(archive.normalize(messages, scope, visible, { purpose: 'main', fileVersions: versions })) };
}

for (const action of ['validate', 'run', 'script', 'check_script']) test(
  `${action} native result and log use the original isolated source across success and failure`, async () => fixture(async f => {
    const { d, job } = f.diagnostic(action, action === 'run' ? 'failed' : 'completed');
    f.log('log', job.id);
    await f.read('before', { ref: d.id, view: 'result', offset: 0, limit: 4000 });
    assert.deepEqual(f.normalize(), [d.toolCallId, 'log', 'before']);
    f.mutate();
    assert.deepEqual(f.normalize(), ['mutation']);
    await f.read('after', { ref: d.id, view: 'archive', offset: 0, limit: 4000 });
    f.log('late-log', job.id);
    assert.deepEqual(f.normalize(), ['mutation']);
    const payload = f.store.get<{ text: string }>('tool-payload', d.id, scope.ownerId)!;
    assert.equal(sha(payload.text), d.sha256);
    assert.equal(JSON.parse(payload.text).isError, action === 'run');
  }));

test('a mutation during engine execution predates the result but still retires its source', async () => fixture(f => {
  f.diagnostic(); f.mutate('during', 'project-file-effects-v1', 'unknown', scope, 3000);
  assert.deepEqual(f.normalize(), ['during']);
}));
test('cancelled and interrupted native diagnostics retain uncertainty and retire only their old source', async () => {
  for (const status of ['cancelled', 'interrupted']) await fixture(f => {
    const { d } = f.diagnostic('check_script', status);
    assert.equal(d.state, 'unknown'); assert(f.normalize().includes(d.toolCallId));
    f.mutate(); assert(!f.normalize().includes(d.toolCallId));
    assert.equal(f.store.get<any>('tool-detail', d.id, scope.ownerId)!.state, 'unknown');
  });
});
test('permission errors, rejected writes, directories and invisible/private mutations do not invent changed source', async () => fixture(f => {
  const { d } = f.diagnostic();
  f.append('permission', 'run_godot', { action: 'validate' },
    { content: [{ type: 'text', text: '{"error":"permission denied"}' }], details: { failed: true } }, true);
  f.append('rejected', 'write_file', { path: 'module.gd', content: 'new' },
    { content: [{ type: 'text', text: 'rejected' }], details: { failed: true } }, true);
  f.mutate('directories', 'project-directory-effects-v1');
  for (const context of [{ ...scope, sessionId: 'other' }, { ...scope, projectId: 'private' },
    { ...scope, runId: 'invisible' }]) {
    const length = f.messages.length;
    f.mutate('foreign-' + JSON.stringify(context), 'project-file-effects-v1', 'completed', context);
    f.messages.splice(length);
  }
  assert(f.normalize().includes(d.toolCallId)); assert(f.normalize().includes('permission'));
  const current = new Map(files.map(f => [f.path, f.sha256]));
  assert(f.normalize(undefined, current).includes(d.toolCallId));
  for (const versions of [new Map(current).set('asset.png', sha('replacement')),
    new Map(current).set('new.gd', sha('new source')), new Map([['module.gd', sha('gd')]])])
    assert(!f.normalize(undefined, versions).includes(d.toolCallId));
}));
test('log pages, query views, explicit nested archives and receipt continuations keep original source lineage', async () => fixture(async f => {
  const { job } = f.diagnostic(); const log = f.log('long-log', job.id, scope, 'raw line\n'.repeat(800));
  const page = await f.read('first', { ref: log.id, view: 'result', offset: 0, limit: 300 });
  const p = JSON.parse(f.store.get<any>('tool-payload', page.id, scope.ownerId)!.text);
  const end = p.result.details.inspection.end;
  await f.read('continuation', { ref: page.id, offset: end });
  await f.read('nested', { ref: page.id, view: 'archive', offset: 0, limit: 4000 });
  await f.read('query', { ref: log.id, view: 'result', query: 'raw line', offset: 0, limit: 350 });
  assert(f.normalize().includes('continuation')); assert(f.normalize().includes('nested'));
  f.mutate();
  assert.deepEqual(f.normalize(), ['mutation']);
}));
test('visible prior-run logs use their engine source time; foreign project logs grant no source observation', async () => fixture(f => {
  const { job } = f.diagnostic();
  f.log('prior-log', job.id, { ...scope, runId: 'next' });
  f.mutate('next-mutation', 'project-file-effects-v1', 'completed', { ...scope, runId: 'next' });
  assert.deepEqual(f.normalize(new Set(['run', 'next'])), ['next-mutation']);
  f.store.put('engine-job', scope.ownerId, { ...job, projectId: 'foreign', inputHash: sha('irrelevant') });
  // A foreign log remains generic historical data, not a current source proof.
  assert(f.normalize(new Set(['run', 'next'])).includes('prior-log'));
}));
test('compaction cannot discard mutation authority or turn an archive reread into a new run', async () => fixture(async f => {
  const { d } = f.diagnostic(); f.mutate();
  f.messages.splice(2);
  await f.read('reread', { ref: d.id, view: 'result', offset: 0, limit: 4000 });
  assert.deepEqual(f.normalize(), []);
}));
test('native input, invocation binding and archive-page tampering fail closed', async () => {
  for (const mode of ['input', 'args', 'diagnostics', 'future', 'page', 'marker', 'cycle']) await fixture(async f => {
    const { d, job } = f.diagnostic();
    if (mode === 'input') {
      const input = f.store.get<any>('engine-input', job.id, scope.ownerId)!;
      f.store.put('engine-input', scope.ownerId, { ...input, files: [...files].reverse() });
    } else if (mode === 'args') {
      const stored = f.store.get<any>('engine-job', job.id, scope.ownerId)!;
      f.store.put('engine-job', scope.ownerId, { ...stored, inputHash: sha('wrong arguments') });
    } else if (mode === 'diagnostics') {
      const raw = JSON.parse(f.store.get<any>('tool-payload', d.id, scope.ownerId)!.text);
      const value = JSON.parse(raw.result.content[0].text);
      raw.result.content[0].text = JSON.stringify({ ...value, diagnostics: ['fabricated compiler observation'] });
      const body = JSON.stringify(raw, null, 2);
      f.store.put('tool-payload', scope.ownerId, { id: d.id, text: body });
      f.store.put('tool-detail', scope.ownerId, { ...d, sha256: sha(body) });
    } else if (mode === 'future') {
      const stored = f.store.get<any>('engine-job', job.id, scope.ownerId)!;
      f.store.put('engine-job', scope.ownerId, { ...stored, startedAt: new Date(7000).toISOString() });
    } else {
      const r = await f.read('reread', { ref: d.id, view: 'result', offset: 0, limit: 4000 });
      const raw = JSON.parse(f.store.get<any>('tool-payload', r.id, scope.ownerId)!.text);
      if (mode === 'page') raw.result.content[0].text += ' fabricated';
      if (mode === 'marker') raw.result.details.inspection.archiveRef = sha('foreign');
      if (mode === 'cycle') raw.arguments.ref = r.id;
      const body = JSON.stringify(raw, null, 2);
      f.store.put('tool-payload', scope.ownerId, { id: r.id, text: body });
      f.store.put('tool-detail', scope.ownerId, { ...r, sha256: sha(body) });
    }
    assert.throws(() => f.normalize(), { statusCode: 404 });
  });
});
