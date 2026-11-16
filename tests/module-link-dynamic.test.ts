import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  analyzeModuleSnapshots, moduleDependencies, moduleLinkLimits, type ModuleSnapshot,
} from '../apps/agent/module-link-analysis.ts';
import { inspectProjectModuleLinks } from '../apps/agent/project-module-links.ts';
import { projectPath } from '../apps/agent/sandbox.ts';
import { ToolContextArchive, summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { verifiedModuleLinkReport } from '../apps/agent/module-link-context.ts';
import { Store } from '../packages/shared/store.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const source = (path: string, text: string): ModuleSnapshot =>
  ({ path, text, sha256: sha(text), bytes: Buffer.byteLength(text) });
async function fixture(fn: (root: string, inspect: (path: string) => ReturnType<typeof inspectProjectModuleLinks>) => Promise<void>) {
  const root = await mkdtemp('/tmp/lm-dynamic-boundary-');
  try { await fn(root, path => inspectProjectModuleLinks({ path }, { path: p => projectPath(root, p) })); }
  finally { await rm(root, { recursive: true, force: true }); }
}
async function save(root: string, path: string, text: string | Uint8Array) {
  await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text);
}

test('literal call targets include nested functions and constant templates; calculated targets, import types and comments do not become reads', () => {
  const text = [
    'import "./first.js"; export * from "./second.js";',
    '// import("./comment.js");',
    'type Shape = import("./type-only.ts").Shape;',
    'const fake = "import(\\"./quoted.js\\")";',
    'async function boot(){await import("./dynamic.js", {with:{type:"json"}});}',
    'const lazy = () => import(`./template.js`);',
    'import("./" + name); import(path); import(`./${name}.js`);',
  ].join('\n');
  assert.deepEqual(moduleDependencies({ path: 'main.ts', text }), [
    './first.js', './second.js', './dynamic.js', './template.js',
  ]);
  const report = analyzeModuleSnapshots('main.ts', [
    source('main.ts', text), source('first.js', ''), source('second.js', ''),
  ]);
  assert.equal(report.status, 'unknown'); assert.equal(report.complete, false);
  assert(!report.issues.some(i => i.reason === 'missing_relative_file'),
    'a snapshot without a host absence check cannot prove a file is missing');
  assert.deepEqual(report.issues.filter(i => i.reason === 'dynamic_import_not_checked')
    .map(i => i.specifier), ['./dynamic.js', './template.js', undefined]);
});

test('literal dynamic targets reuse exact verified bytes and static closure without executing boot or inventing namespace export checks', () => fixture(async (root, inspect) => {
  const main = 'export async function boot() { return (await import("../runtime/模块.js")).absent; }\n';
  await save(root, 'src/main.js', main);
  await save(root, 'runtime/模块.js', 'export { value } from "./leaf.js";\nthrow Error("never execute");');
  await save(root, 'runtime/leaf.js', 'export const value=1; globalThis.__dynamicExecuted=true;');
  await save(root, 'unrelated.js', 'throw Error("unrelated");');
  const report = await inspect('src/main.js');
  assert.equal(report.status, 'unknown'); assert.equal(report.complete, false);
  assert.equal(report.staticLinks, 1); assert.equal(report.checkedBindings, 1);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.files.map(f => f.path).sort(), ['runtime/leaf.js', 'runtime/模块.js', 'src/main.js']);
  for (const f of report.files) assert.equal(f.sha256, sha(await readFile(join(root, f.path))));
  assert.equal((globalThis as any).__dynamicExecuted, undefined);
  assert.deepEqual([report.executed, report.emitted, report.externalReads], [false, false, false]);
  assert(verifiedModuleLinkReport(report));
  await save(root, 'runtime/模块.js', 'import { absent } from "./leaf.js"; export const value=1;');
  const broken = await inspect('src/main.js');
  assert.equal(broken.status, 'faults'); assert.equal(broken.complete, false);
  assert.equal(broken.diagnostics[0].path, 'runtime/模块.js');
  assert.equal(broken.diagnostics[0].requested, 'absent');
}));

test('missing local literal imports produce revalidated absence paths and compact literal specifiers, retaining dynamic unknown semantics', () => fixture(async (root, inspect) => {
  const main = 'const boot=()=>import(`./missing/nested.js`);';
  await save(root, 'main.js', main);
  const report = await inspect('main.js');
  assert.equal(report.status, 'unknown'); assert.equal(report.complete, false);
  assert.equal(report.staticLinks, 0); assert.equal(report.checkedBindings, 0);
  assert.deepEqual(report.issues, [
    { path: 'missing/nested.js', reason: 'missing_relative_file' },
    { path: 'main.js', reason: 'dynamic_import_not_checked', specifier: './missing/nested.js' },
  ]);
  const shown = JSON.parse(summarizeToolOutput('inspect_module_links', JSON.stringify(report), false));
  assert.deepEqual(shown.moduleLinks.scopeIssues, report.issues);
  assert.equal(shown.moduleLinks.scopeIssuesInArchive, 0);
  assert.equal(shown.moduleLinks.sourceSnapshotSha256, sha(JSON.stringify(report.files)));
  assert.equal(report.files[0].sha256, sha(main));
}));

test('literal dynamics preserve protected/escaping paths and symlink/hardlink/UTF-8 policy; external and bundler targets stay unread', () => fixture(async (root, inspect) => {
  for (const specifier of ['./docs/password.md', '../outside.js', './.hidden.js']) {
    await save(root, 'main.js', `import(${JSON.stringify(specifier)});`);
    await assert.rejects(inspect('main.js'), /许可|路径|范围/);
  }
  await save(root, 'plain.js', 'export const value=1;');
  await symlink(join(root, 'plain.js'), join(root, 'sym.js'));
  await link(join(root, 'plain.js'), join(root, 'hard.js'));
  await save(root, 'invalid.js', new Uint8Array([0xff, 0xfe]));
  for (const [path, expected] of [['sym.js', /符号链接/], ['hard.js', /单链接/], ['invalid.js', /UTF-8/]] as const) {
    await save(root, 'main.js', `import("./${path}");`);
    await assert.rejects(inspect('main.js'), expected);
  }
  const unsafe = ['https://example.invalid/x.js', '/outside.js', 'package',
    './plain.js?raw', './plain.js#part', './styles.css', './extensionless', './back\\slash.js'];
  await save(root, 'main.js', unsafe.map(p => `import(${JSON.stringify(p)});`).join('\n'));
  const report = await inspect('main.js');
  assert.equal(report.status, 'unknown');
  assert.deepEqual(report.files.map(f => f.path), ['main.js']);
  assert(!report.issues.some(i => i.reason === 'missing_relative_file'));
}));

test('dynamic collection shares link/node/file/byte bounds and cannot claim an unread module is absent', () => fixture(async (root, inspect) => {
  const many = Array.from({ length: 300 }, (_, n) => `import("./${n}.js");`).join('\n');
  await save(root, 'main.js', many);
  const limited = await inspect('main.js');
  assert.equal(limited.complete, false); assert(limited.issues.some(i => i.reason === 'link_budget'));
  assert(Buffer.byteLength(JSON.stringify(limited)) <= moduleLinkLimits.outputBytes);
  const budget = { nodes: moduleLinkLimits.nodes - 1, limited: false };
  assert.deepEqual(moduleDependencies({ path: 'main.js', text: '1; import("./beyond.js");' }, budget), []);
  assert.equal(budget.limited, true);
  await save(root, 'main.js', '1;'.repeat(41000) + 'import("./beyond.js");');
  const ast = await inspect('main.js');
  assert(ast.issues.some(i => i.reason === 'ast_node_budget'));
  assert(!ast.issues.some(i => i.reason === 'missing_relative_file'));
  await save(root, 'main.js', 'import("./large.js");');
  await save(root, 'large.js', '// ' + 'x'.repeat(moduleLinkLimits.fileBytes));
  const large = await inspect('main.js');
  assert(large.issues.some(i => i.path === 'large.js' && i.reason === 'file_byte_budget'));
  assert(!large.issues.some(i => i.reason === 'missing_relative_file'));
  await save(root, 'main.js', Array.from({ length: 30 }, (_, n) => `import("./dep${n}.js");`).join('\n'));
  for (let n = 0; n < 30; n++) await save(root, `dep${n}.js`, 'export const value=1;');
  const files = await inspect('main.js');
  assert.equal(files.files.length, 24); assert(files.issues.some(i => i.reason === 'file_budget'));
  assert(verifiedModuleLinkReport(files));
}));

test('literal dynamics cannot evade the combined static and dynamic link bound', () => {
  const main = Array.from({ length: 255 }, () => 'import "./safe.js";').join('\n') +
    '\nimport("./safe.js"); import("./safe.js"); import { absent } from "./safe.js";';
  const report = analyzeModuleSnapshots('main.js', [source('main.js', main), source('safe.js', 'export const value=1;')]);
  assert.equal(report.staticLinks, 256); assert.equal(report.complete, false);
  assert(report.issues.some(i => i.reason === 'link_budget'));
  assert.deepEqual(report.diagnostics, []);
});

test('newly created missing dynamic files and present target replacement invalidate the inspection before return', () => fixture(async (root) => {
  await save(root, 'main.js', 'import("./missing.js");');
  let roots = 0;
  await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' }, {
    path: async p => {
      if (p === '.' && ++roots === 2) await writeFile(join(root, 'missing.js'), 'export const value=1;');
      return projectPath(root, p);
    },
  }), /变化|出现/);
  await save(root, 'main.js', 'import("./present.js");');
  await save(root, 'present.js', 'export const value=1;');
  let reads = 0;
  await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' }, {
    path: async p => {
      if (p === 'present.js' && ++reads === 3) await writeFile(join(root, 'present.js'), 'export const value=2;');
      return projectPath(root, p);
    },
  }), /变化|替换/);
}));

test('a host-observed dynamic provider creation retires original absence and archive rereads without changing stored evidence', async () => {
  const root = await mkdtemp('/tmp/lm-dynamic-retirement-'), store = new Store(join(root, 'db'));
  try {
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const original = analyzeModuleSnapshots('main.js', [source('main.js', 'import("./missing.js");')],
      [{ path: 'missing.js', reason: 'missing_relative_file' }]);
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const append = (id: string, name: string, args: any, value: any, at: number) => {
      const call = { type: 'toolCall' as const, id, name, arguments: args };
      messages.push({ role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture',
        content: [call], stopReason: 'toolUse', timestamp: at,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
      const detail = archive.save(scope, call, { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
        false, new Date(at + 1).toISOString());
      messages.push({ role: 'toolResult', toolCallId: id, toolName: name, timestamp: at + 1,
        ...archive.result(detail), isError: false }); return detail;
    };
    const observed = append('dynamic-absence', 'inspect_module_links', { path: 'main.js' }, original, 1000);
    append('dynamic-reread', 'read_tool_result', { ref: observed.id }, { historical: true }, 1002);
    const versions = new Map(original.files.map(f => [f.path, f.sha256]));
    const ids = () => archive.normalize(structuredClone(messages), scope, undefined,
      { purpose: 'main', fileVersions: versions }).flatMap(m => m.role === 'toolResult' ? [m.toolCallId] : []);
    assert(ids().includes('dynamic-absence')); assert(ids().includes('dynamic-reread'));
    versions.set('missing.js', sha('export const value=1;'));
    assert(!ids().includes('dynamic-absence')); assert(!ids().includes('dynamic-reread'));
    assert.equal(archive.find(scope.ownerId, scope.projectId, observed.id).sha256, observed.sha256);
    assert.equal(store.list('tool-detail', scope.ownerId).length, 2);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
