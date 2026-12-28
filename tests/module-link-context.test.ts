import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { analyzeModuleSnapshots } from '../apps/agent/module-link-analysis.ts';
import { verifiedModuleLinkReport } from '../apps/agent/module-link-context.ts';
import { ToolContextArchive, summarizeToolOutput, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import type { ToolDetail } from '../packages/shared/types.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const report = () => analyzeModuleSnapshots('main.js', [
  ['main.js', 'import { secret } from "./provider.js";'],
  ['provider.js', 'function secret(){}; export const publicValue=1; export default {};'],
].map(([path, text]) => ({ path, text, bytes: Buffer.byteLength(text), sha256: hash(text) })));
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const missingReport = () => {
  const text = 'import { run } from "./dependency.js";';
  return analyzeModuleSnapshots('main.js', [
    { path: 'main.js', text, sha256: hash(text), bytes: Buffer.byteLength(text) },
  ], [{ path: 'dependency.js', reason: 'missing_relative_file' }]);
};

test('compact unknown scope retains whole missing paths and specifiers with exact archive omission counts', () => {
  const original = missingReport();
  const shown = JSON.parse(summarizeToolOutput('inspect_module_links', JSON.stringify(original), false));
  assert.equal(shown.moduleLinks.status, 'unknown');
  assert.equal(shown.moduleLinks.complete, false);
  assert.deepEqual(shown.moduleLinks.scopeIssues, original.issues);
  assert.equal(shown.moduleLinks.scopeIssuesInArchive, 0);
  const mixed = report();
  mixed.complete = false;
  mixed.issues = [{ path: 'dependency.js', reason: 'missing_relative_file' },
    { path: 'x'.repeat(390) + '.js', reason: 'file_byte_budget' },
    { path: 'provider.js', reason: 'dynamic_import_not_checked', specifier: './dynamic.js' }];
  const compact = JSON.parse(summarizeToolOutput('inspect_module_links', JSON.stringify(mixed), false));
  assert.equal(compact.moduleLinks.status, 'faults');
  assert.equal(compact.moduleLinks.diagnostics[0].requested, 'secret');
  assert(compact.moduleLinks.scopeIssues.some((row: any) => row.path === 'dependency.js'));
  for (const row of compact.moduleLinks.scopeIssues) assert(mixed.issues.some(original => JSON.stringify(row) === JSON.stringify(original)));
  assert.equal(compact.moduleLinks.scopeIssuesInArchive, mixed.issues.length - compact.moduleLinks.scopeIssues.length);
  assert(JSON.stringify(compact).length <= TOOL_CONTEXT_LIMITS.result - 220);
});

test('a fresh host map retires missing-file observations and archive rereads after a dependency appears without a Main text write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-module-missing-map-')), store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const original = missingReport();
    const append = (id: string, name: string, args: ToolCall['arguments'], value: unknown, at: number) => {
      const call = { type: 'toolCall' as const, id, name, arguments: args };
      messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: at, content: [call], stopReason: 'toolUse', usage } satisfies AssistantMessage);
      const detail = archive.save(scope, call, {
        content: [{ type: 'text', text: JSON.stringify(value) }], details: {},
      }, false, new Date(at + 1).toISOString());
      messages.push({ role: 'toolResult', toolCallId: id, toolName: name, timestamp: at + 1,
        ...archive.result(detail), isError: false });
      return detail;
    };
    const observed = append('missing-map-observation', 'inspect_module_links', { path: 'main.js' }, original, 1000);
    append('missing-map-reread', 'read_tool_result', { ref: observed.id }, { historical: true }, 1002);
    const ids = (versions: Map<string, string>) => archive.normalize(structuredClone(messages), scope,
      undefined, { purpose: 'main', fileVersions: versions })
      .flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []);
    const versions = new Map(original.files.map(f => [f.path, f.sha256]));
    assert(ids(versions).includes('missing-map-observation'));
    assert(ids(versions).includes('missing-map-reread'));
    versions.set('dependency.js', hash('export function run(){}'));
    assert(!ids(versions).includes('missing-map-observation'));
    assert(!ids(versions).includes('missing-map-reread'));
    assert.equal(store.list<ToolDetail>('tool-detail', scope.ownerId).filter(d => d.name === 'write_file').length, 0);
    assert.equal(archive.find(scope.ownerId, scope.projectId, observed.id).sha256, observed.sha256);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('compact model results retain write success, actual missing name/code and both source hashes', () => {
  const original = report(), raw = JSON.stringify({ path: 'main.js', bytes: 100, moduleLinks: original });
  const summary = summarizeToolOutput('write_file', raw, false);
  const shown = JSON.parse(summary);
  assert.equal(shown.writeApplied, true);
  assert.equal(shown.moduleLinks.status, 'faults');
  assert.equal(shown.moduleLinks.diagnostics[0].requested, 'secret');
  assert.equal(shown.moduleLinks.diagnostics[0].code, 2614);
  assert.equal(shown.moduleLinks.diagnostics[0].fileSha256, original.diagnostics[0].fileSha256);
  assert.equal(shown.moduleLinks.diagnostics[0].providerSha256, original.diagnostics[0].providerSha256);
  assert(summary.length <= TOOL_CONTEXT_LIMITS.result - 220);
  assert.equal(verifiedModuleLinkReport({ ...original, sourceSnapshotSha256: '0'.repeat(64) }), undefined);
  assert.equal(verifiedModuleLinkReport({ ...original, complete: true, issuesOmitted: 1 }), undefined);
  assert.equal(verifiedModuleLinkReport({ ...original, diagnostics: [{ ...original.diagnostics[0], providerSha256: '0'.repeat(64) }] }), undefined);
});

test('a diagnostic exception/cancellation preserves the completed write; unauthorized reader is not called implicitly', async () => {
  for (const reader of [true, false]) {
    const calls: { writable: boolean; operation: string }[] = [];
    const executor = { file: async (_root: string, writable: boolean, operation: string) => {
      calls.push({ writable, operation });
      if (operation === 'inspect_module_links') throw Object.assign(Error('fixture timeout'), { code: 'TOOL_TIMEOUT' });
      return { path: 'main.js', bytes: 20 };
    } } as unknown as IsolatedExecutor;
    const tools = createProjectTools('/fixture', [
      'write_file', ...(reader ? ['inspect_module_links'] : []),
    ], executor);
    const write = await tools.find((tool) => tool.name === 'write_file')!.execute('write', {
      path: 'main.js', content: 'export const value=1;',
    });
    assert.notEqual(write.details.failed, true);
    const raw = JSON.parse(write.content[0].type === 'text' ? write.content[0].text : '');
    assert.equal(raw.path, 'main.js');
    assert.equal(raw.bytes, 20);
    if (reader) {
      assert.equal(raw.moduleLinks.status, 'unknown');
      assert.equal(raw.moduleLinks.reason, 'TOOL_TIMEOUT');
      assert.equal(JSON.parse(summarizeToolOutput('write_file', JSON.stringify(raw), false)).writeApplied, true);
    } else assert.equal(raw.moduleLinks, undefined);
    assert.deepEqual(calls, [{ writable: true, operation: 'write_file' },
      ...(reader ? [{ writable: false, operation: 'inspect_module_links' }] : [])]);
  }
  const pool = createProjectTools('/fixture', ['inspect_module_links'], {} as IsolatedExecutor);
  const readOnly = capabilityLoader(pool, '只读核对项目代码', false, undefined, { gameTeamActive: false });
  assert(!readOnly.select().some(t => t.name === 'inspect_module_links'));
  await readOnly.select().find(t => t.name === 'load_capabilities')!.execute('links', {tools:['inspect_module_links']});
  assert(readOnly.select().some(t => t.name === 'inspect_module_links'));
  assert(capabilityLoader(pool, '只读核对项目代码', true, undefined, {gameTeamActive:true})
    .select().some(t=>t.name==='inspect_module_links'));
  assert(!pool.some((t) => t.name === 'write_file'));
  let inspected = false;
  const revoked = createProjectTools('/fixture', ['write_file', 'inspect_module_links'], {
    file: async (_root: string, _writable: boolean, operation: string) => {
      if (operation === 'inspect_module_links') inspected = true;
      return { path: 'main.js', bytes: 1 };
    },
  } as unknown as IsolatedExecutor, async () => { throw Error('reader revoked after write'); });
  const receipt = await revoked.find((t) => t.name === 'write_file')!.execute('revoked', {
    path: 'main.js', content: 'export const value=1;',
  });
  assert.notEqual(receipt.details.failed, true);
  assert.equal(inspected, false);
  const abort = new AbortController();
  const cancelled = createProjectTools('/fixture', ['write_file', 'inspect_module_links'], {
    file: async (_root: string, _writable: boolean, operation: string) => {
      if (operation === 'write_file') {
        abort.abort();
        return { path: 'main.js', bytes: 1 };
      }
      abort.signal.throwIfAborted();
    },
  } as unknown as IsolatedExecutor);
  const applied = await cancelled.find((t) => t.name === 'write_file')!.execute('cancelled-after-write', {
    path: 'main.js', content: 'export const value=1;',
  }, abort.signal);
  assert.notEqual(applied.details.failed, true);
  const cancelledValue = JSON.parse(applied.content[0].type === 'text' ? applied.content[0].text : '');
  assert.equal(cancelledValue.path, 'main.js');
  assert.equal(cancelledValue.moduleLinks.reason, 'inspection_cancelled');
});

test('module diagnostics and their archive rereads retire after mutations even in ordinary Main without expanded source pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-module-context-')), store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const append = (id: string, name: string, args: ToolCall['arguments'], value: unknown, at: number,
      outcome: 'completed' | 'failed' | 'unknown' = 'completed', callScope = scope) => {
      const call = { type: 'toolCall' as const, id, name, arguments: args };
      messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        timestamp: at, content: [call], stopReason: 'toolUse', usage } satisfies AssistantMessage);
      const detail = archive.save(callScope, call, {
        content: [{ type: 'text', text: JSON.stringify(value) }],
        details: outcome === 'unknown' ? { outcome: 'unknown' } : {},
      }, outcome === 'failed', new Date(at + 1).toISOString());
      messages.push({ role: 'toolResult', toolCallId: id, toolName: name, timestamp: at + 1,
        ...archive.result(detail), isError: detail.isError });
      return detail;
    };
    const observed = append('diagnostic', 'inspect_module_links', { path: 'main.js' }, report(), 1000);
    append('failed', 'edit_file', { path: 'provider.js' }, 'anchor absent', 1002, 'failed');
    const ids = (m: AgentMessage[]) => m.flatMap((v) => v.role === 'toolResult' ? [v.toolCallId] : []);
    assert(ids(archive.normalize(messages, scope)).includes('diagnostic'));
    const original = structuredClone(messages);
    const fresh = new Map(report().files.map((file) => [file.path, file.sha256]));
    assert(ids(archive.normalize(original, scope, undefined, { purpose: 'main', fileVersions: fresh })).includes('diagnostic'));
    fresh.set('provider.js', '0'.repeat(64));
    assert(!ids(archive.normalize(original, scope, undefined, { purpose: 'main', fileVersions: fresh })).includes('diagnostic'));
    append('mutate', 'write_file', { path: 'new-dependency.js' }, { path: 'new-dependency.js' }, 1004, 'unknown');
    append('reread', 'read_tool_result', { ref: observed.id }, { historical: true }, 1006);
    const output = archive.normalize(messages, scope);
    assert(!ids(output).includes('diagnostic'));
    assert(!ids(output).includes('reread'));
    assert.equal(archive.find(scope.ownerId, scope.projectId, observed.id).state, 'completed');
    const raw = store.get<{ text: string }>('tool-payload', observed.id, scope.ownerId)!;
    assert.equal(hash(raw.text), observed.sha256);
    assert.deepEqual(JSON.parse(raw.text).result.content[0].text, JSON.stringify(report()));
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
