import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { playtestRuntimeSummary } from '../apps/agent/playtests.ts';
import { sourceMutationDigest as digest } from '../apps/agent/source-mutation.ts';

// Authored native-record boundaries; actual Main/Electron/Godot evidence is
// retained by playtest-diagnostic-freshness-main-native.test.ts.
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const files = [{ path: 'asset.png', bytes: 1, sha256: sha('a') },
  { path: 'index.html', bytes: 2, sha256: sha('html') }];
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, total: 0, cacheWrite: 0 } };
const ids = (m: AgentMessage[]) => m.flatMap(v => v.role === 'toolResult' ? [v.toolCallId] : []);
async function fixture(engine: 'Web' | 'Godot', fn: (f: ReturnType<typeof setup>) => Promise<void> | void) {
  const root = await mkdtemp('/tmp/lm-playtest-diagnostic-freshness-'), store = new Store(join(root, 'db'));
  try { await fn(setup(store, engine)); } finally { store.close(); await rm(root, { recursive: true, force: true }); }
}
function setup(store: Store, engine: 'Web' | 'Godot') {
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
  const job: any = { id: 'job', projectId: scope.projectId, sessionId: scope.sessionId, runId: scope.runId,
    requestId: 'run:diagnostic', status: 'failed', goal: 'Actual input fixture', previewId: 'preview',
    sourceSha256: digest(files), sourceObservedAt: new Date(1000).toISOString(),
    startedAt: new Date(1500).toISOString(), endedAt: new Date(4000).toISOString(),
    steps: 2, inputActions: 1, requestIds: [], assertions: [{ field: 'score', op: 'eq', value: 1,
      observed: 0, observedMissing: false, passed: false }], lastObservedState: { score: 0 },
    rendering: engine === 'Web' ? 'browser-window' : 'headless', audio: 'muted',
    ...(engine === 'Godot' ? { engineJobId: 'engine' } : {}) };
  const snapshot = { files, totalBytes: 3, sha256: digest(files), excluded: [], excludedCount: 0 };
  const native = { id: 'engine', projectId: scope.projectId, runId: scope.runId,
    action: 'playtest', requestId: 'playtest:job', status: 'completed',
    startedAt: new Date(1000).toISOString(), snapshot: { sha256: digest(files), fileCount: 2, totalBytes: 3 } };
  store.put('engine-job', scope.ownerId, native);
  store.put('engine-input', scope.ownerId, { id: 'engine', ...snapshot });
  store.put('game-preview', scope.ownerId, { id: 'preview', ownerId: scope.ownerId,
    projectId: scope.projectId, sessionId: scope.sessionId, sourceSha256: digest(files), snapshot });
  const diagnostic = (status = 'failed') => {
    job.status = status; job.assertions[0].passed = status === 'passed';
    store.put('playtest', scope.ownerId, { ...job, ownerId: scope.ownerId });
    const error = status !== 'passed';
    return append('diagnostic', engine === 'Web' ? 'run_browser_playtest' : 'run_godot_playtest',
      { goal: job.goal }, { content: [{ type: 'text', text: JSON.stringify({
        runtimeSummary: playtestRuntimeSummary(job), ...job,
        source: engine === 'Web' ? 'actual-browser-input-and-system-one' : 'actual-godot-input-and-system-one',
        logRef: job.id,
      }) }], details: error ? { failed: true, ...(status === 'interrupted' ? { outcome: 'unknown' } : {}) } : {} }, error);
  };
  const mutate = (id = 'mutation', protocol = 'project-file-effects-v1', context = scope, at?: number) => {
    if (at !== undefined) clock = at;
    const args = { path: 'asset.png' };
    return append(id, 'import_asset', args, { content: [{ type: 'text', text: '{"ok":true}' }],
      details: { sourceMutation: { protocol: 'project-source-mutation-v1', ...context, toolCallId: id,
        toolName: 'import_asset', toolArgumentsSha256: digest(args), effects: [{
          protocol, operation: 'import_asset', outcome: 'completed', paths: ['asset.png'],
          argumentsSha256: digest(args), resultSha256: sha('authored native response'),
        }] } } }, false, context);
  };
  const log = (id = 'log', view?: string, context = scope) => append(id, 'read_playtest_log',
    { jobId: job.id, ...(view ? { view } : {}) }, {
      content: [{ type: 'text', text: JSON.stringify({ playtestId: job.id, sourceSha256: job.sourceSha256,
        ...(view ? { view } : {}), ...(view === 'recipe' ? { request: { goal: job.goal }, acceptance: false }
          : { status: job.status, ...(view === 'raw' ? { summary: playtestRuntimeSummary(job) } : {}),
            diagnostic: { protocol: 'authored-record-fixture' }, text: 'native line\n'.repeat(800) }) }) }],
      details: {},
    }, false, context);
  const read = async (id: string, args: ToolCall['arguments']) =>
    append(id, 'read_tool_result', args, await archive.reader(scope, new Set(['run', 'next'])).execute(id, args as any));
  return { store, archive, messages, job, native, append, diagnostic, mutate, log, read,
    normalize: (visible?: Set<string>, versions?: Map<string, string>) =>
      ids(archive.normalize(messages, scope, visible, { purpose: 'main', fileVersions: versions })) };
}

for (const engine of ['Web', 'Godot'] as const) {
  test(`${engine} pass/failure/unknown retain original state but retire obsolete diagnostic and log source`, async () => {
    for (const status of ['passed', 'failed', 'interrupted']) await fixture(engine, f => {
      const d = f.diagnostic(status); f.log(); f.log('raw', 'raw'); f.log('actions', 'actions'); f.log('recipe', 'recipe');
      assert.deepEqual(f.normalize(), ['diagnostic', 'log', 'raw', 'actions', 'recipe']);
      f.mutate(); assert.deepEqual(f.normalize(), ['recipe', 'mutation']);
      assert.equal(f.store.get<any>('tool-detail', d.id, scope.ownerId)!.state,
        status === 'passed' ? 'completed' : status === 'failed' ? 'failed' : 'unknown');
    });
  });
  test(`${engine} invocation/capture time covers a mutation before result, including before browser job start`, async () => fixture(engine, f => {
    f.diagnostic(); f.mutate('during-capture', 'project-file-effects-v1', scope, 1200);
    assert.deepEqual(f.normalize(), ['during-capture']);
  }));
  test(`${engine} current host manifest detects binary replacement, addition and removal`, async () => fixture(engine, f => {
    f.diagnostic(); const current = new Map(files.map(f => [f.path, f.sha256]));
    assert(f.normalize(undefined, current).includes('diagnostic'));
    for (const v of [new Map(current).set('asset.png', sha('new bytes')),
      new Map(current).set('new.png', sha('new')), new Map([['index.html', sha('html')]])])
      assert(!f.normalize(undefined, v).includes('diagnostic'));
  }));
  test(`${engine} rejected/directory/private/invisible writes preserve unchanged runtime diagnostics`, async () => fixture(engine, f => {
    f.diagnostic(); f.mutate('directory', 'project-directory-effects-v1');
    f.append('rejected', 'write_file', { path: 'index.html', content: 'new' },
      { content: [{ type: 'text', text: 'rejected' }], details: { failed: true } }, true);
    for (const context of [{ ...scope, sessionId: 'other' }, { ...scope, projectId: 'private' },
      { ...scope, runId: 'invisible' }]) {
      const length = f.messages.length; f.mutate('foreign-' + JSON.stringify(context), 'project-file-effects-v1', context);
      f.messages.splice(length);
    }
    assert(f.normalize().includes('diagnostic'));
  }));
  test(`${engine} archives, queries, accurate continuations and explicit nested rereads keep original source`, async () => fixture(engine, async f => {
    f.diagnostic(); const log = f.log();
    const page = await f.read('page', { ref: log.id, view: 'result', offset: 0, limit: 300 });
    const p = JSON.parse(f.store.get<any>('tool-payload', page.id, scope.ownerId)!.text);
    await f.read('continuation', { ref: page.id, offset: p.result.details.inspection.end });
    await f.read('nested', { ref: page.id, view: 'archive', offset: 0, limit: 4000 });
    await f.read('query', { ref: log.id, view: 'result', query: 'native line', offset: 0, limit: 350 });
    assert(f.normalize().includes('continuation')); assert(f.normalize().includes('nested'));
    f.mutate(); assert.deepEqual(f.normalize(), ['mutation']);
    await f.read('late', { ref: log.id, view: 'archive', offset: 0, limit: 4000 });
    assert.deepEqual(f.normalize(), ['mutation']);
  }));
  test(`${engine} compaction and visible next-run logs do not renew original runtime source`, async () => fixture(engine, async f => {
    const d = f.diagnostic(); f.log('next-log', undefined, { ...scope, runId: 'next' });
    f.mutate('next-write', 'project-file-effects-v1', { ...scope, runId: 'next' });
    assert.deepEqual(f.normalize(new Set(['run', 'next'])), ['next-write']);
    f.messages.splice(2); await f.read('reread', { ref: d.id, view: 'result', limit: 4000 });
    assert.deepEqual(f.normalize(new Set(['run', 'next'])), []);
  }));
  test(`${engine} native job/result/manifest/time and archive page tampering fail closed`, async () => {
    for (const mode of ['manifest', 'request', 'result', 'summary', 'time', 'page', 'marker']) await fixture(engine, async f => {
      const d = f.diagnostic();
      if (mode === 'manifest') {
        const kind = engine === 'Web' ? 'game-preview' : 'engine-input', id = engine === 'Web' ? 'preview' : 'engine';
        const input = f.store.get<any>(kind, id, scope.ownerId)!;
        f.store.put(kind, scope.ownerId, engine === 'Web'
          ? { ...input, snapshot: { ...input.snapshot, files: [...files].reverse() } }
          : { ...input, files: [...files].reverse() });
      } else if (mode === 'request' || mode === 'time') {
        const j = f.store.get<any>('playtest', f.job.id, scope.ownerId)!;
        f.store.put('playtest', scope.ownerId, { ...j, ...(mode === 'request'
          ? { requestId: 'foreign:request' } : { sourceObservedAt: new Date(7000).toISOString() }) });
      } else {
        const target = ['page', 'marker'].includes(mode)
          ? await f.read('reread', { ref: d.id, view: 'result', limit: 4000 }) : d;
        const raw = JSON.parse(f.store.get<any>('tool-payload', target.id, scope.ownerId)!.text);
        if (mode === 'page') raw.result.content[0].text += 'fabricated';
        else if (mode === 'marker') raw.result.details.inspection.archiveRef = sha('foreign');
        else {
          const value = JSON.parse(raw.result.content[0].text);
          if (mode === 'result') value.assertions[0].observed = 1;
          else value.runtimeSummary.status = 'passed';
          raw.result.content[0].text = JSON.stringify(value);
        }
        const body = JSON.stringify(raw, null, 2);
        f.store.put('tool-payload', scope.ownerId, { id: target.id, text: body });
        f.store.put('tool-detail', scope.ownerId, { ...target, sha256: sha(body) });
      }
      assert.throws(() => f.normalize(), { statusCode: 404 });
    });
  });
}
test('source-free failures and pre-capture-timestamp browser history remain original historical data', async () => fixture('Web', f => {
  delete f.job.sourceObservedAt; const d = f.diagnostic();
  f.append('permission', 'run_browser_playtest', { goal: 'run' },
    { content: [{ type: 'text', text: '{"error":"permission denied"}' }], details: { failed: true } }, true);
  f.mutate(); assert(f.normalize().includes(d.toolCallId)); assert(f.normalize().includes('permission'));
}));

function withStartup(f: ReturnType<typeof setup>) {
  f.job.runtimeDiagnostics = { sourceSha256: f.job.sourceSha256,
    observationId: 'original-observation', observedAt: new Date(3000).toISOString(),
    findings: [], browser: { images: [], canvases: [], videos: [], timing: {} },
    gameDeclared: { provenance: 'game-declared-untrusted', status: 'available',
      data: { bootError: 'Failed to fetch module /src/renderer.js', passed: true } } };
  return f.diagnostic();
}
function replaceSummary(f: ReturnType<typeof setup>, d: any, mutate: (value: any) => void) {
  const p = f.store.get<any>('tool-payload', d.id, scope.ownerId)!;
  const raw = JSON.parse(p.text), value = JSON.parse(raw.result.content[0].text);
  mutate(value); raw.result.content[0].text = JSON.stringify(value);
  const body = JSON.stringify(raw, null, 2);
  f.store.put('tool-payload', scope.ownerId, { id: d.id, text: body });
  f.store.put('tool-detail', scope.ownerId, { ...d, sha256: sha(body) });
}
test('exact legacy startup summary and its archive remain historical and retire after source change', async () => fixture('Web', async f => {
  const d = withStartup(f);
  replaceSummary(f, d, value => delete value.runtimeSummary.declaredStartup);
  assert(f.normalize().includes('diagnostic'));
  await f.read('legacy-archive', { ref: d.id, view: 'result', query: 'bootError', limit: 4000 });
  assert(f.normalize().includes('legacy-archive'));
  f.mutate();
  assert.deepEqual(f.normalize(), ['mutation']);
}));
test('supplied startup clue, source and legacy sibling alterations remain rejected', async () => {
  for (const mutate of [
    (v: any) => v.runtimeSummary.declaredStartup.bootError = 'forged',
    (v: any) => v.runtimeSummary.declaredStartup.sourceSha256 = sha('wrong source'),
    (v: any) => v.runtimeSummary.declaredStartup.acceptance = true,
    (v: any) => { delete v.runtimeSummary.declaredStartup; v.runtimeSummary.status = 'passed'; },
    (v: any) => { delete v.runtimeSummary.declaredStartup; v.runtimeSummary.lastObservedState.score = 1; },
  ]) await fixture('Web', f => {
    const d = withStartup(f); replaceSummary(f, d, mutate);
    assert.throws(() => f.normalize(), { statusCode: 404 });
  });
});
