import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  analyzeModuleSnapshots, moduleLinkLimits, type ModuleSnapshot,
} from '../apps/agent/module-link-analysis.ts';
import { inspectProjectModuleLinks } from '../apps/agent/project-module-links.ts';
import { projectPath } from '../apps/agent/sandbox.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { verifiedModuleLinkReport } from '../apps/agent/module-link-context.ts';

const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const snapshot = (path: string, text: string): ModuleSnapshot =>
  ({ path, text, bytes: Buffer.byteLength(text), sha256: sha(text) });
const analyze = (sources: Record<string, string>, entry = 'main.js') =>
  analyzeModuleSnapshots(entry, Object.entries(sources).map(([path, text]) => snapshot(path, text)));

test('private named exports preserve 2614/2305 and bound both files, without compiler fix advice or source execution', () => {
  const main = 'import {resolveDeploy} from "./battle.js";',
    battle = 'function resolveDeploy(){}; export function createBattle(){}; export default {};\n' +
      'throw Error("source must never execute"); globalThis.__moduleExecuted = true;';
  const report = analyze({ 'main.js': main, 'battle.js': battle });
  assert.equal(report.status, 'faults');
  assert.equal(report.complete, true);
  assert.equal(report.checkedBindings, 1);
  const fault = report.diagnostics[0];
  assert.equal(fault.code, 2614);
  assert.equal(fault.requested, 'resolveDeploy');
  assert.deepEqual(fault.publicNames, ['createBattle', 'default']);
  assert.equal(fault.fileSha256, sha(main));
  assert.equal(fault.providerSha256, sha(battle));
  assert.equal(fault.line, 1);
  assert.equal(fault.column, 9);
  assert(!/Did you mean|import .*default|instead/u.test(fault.message));
  assert.equal((globalThis as Record<string, unknown>).__moduleExecuted, undefined);
  assert.deepEqual([report.executed, report.emitted, report.externalReads], [false, false, false]);
  const noDefault = analyze({ 'main.js': main, 'battle.js': 'export const UNIT_DEFS = {};' });
  assert.equal(noDefault.diagnostics[0].code, 2305);
  assert.notEqual(noDefault.sourceSnapshotSha256, report.sourceSnapshotSha256);
});

test('missing default and default wildcard exclusion are checked separately from named values', () => {
  const direct = analyze({
    'main.js': 'import missing from "./battle.js";',
    'battle.js': 'export const value = 1;',
  });
  assert.equal(direct.diagnostics[0].kind, 'missing_default_export');
  assert.equal(direct.diagnostics[0].code, 1192);
  const star = analyze({
    'main.js': 'import missing from "./barrel.js";',
    'barrel.js': 'export * from "./battle.js";',
    'battle.js': 'export default {}; export const value = 1;',
  });
  assert.equal(star.diagnostics[0].kind, 'missing_default_export');
  assert.deepEqual(star.diagnostics[0].publicNames, ['value']);
});

test('local aliases, imported aliases, named default reexports and namespace exports resolve to public bindings', () => {
  const report = analyze({
    'main.js': 'import { publicName, unit, namespace } from "./barrel.js";',
    'barrel.js': 'import { value as local } from "./battle.js"; export {local as publicName};' +
      'export {default as unit} from "./battle.js"; export * as namespace from "./battle.js";',
    'battle.js': 'const privateValue=1; export {privateValue as value}; export default {};',
  });
  assert.equal(report.complete, true);
  assert.equal(report.status, 'no_confirmed_fault');
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.checkedBindings, 5);
});

test('wildcard diamonds preserve binding identity, cycles converge, and distinct bindings remain ambiguous', () => {
  const sources = {
    'main.js': 'import {value, absent} from "./a.js";',
    'a.js': 'export * from "./b.js"; export * from "./c.js";',
    'b.js': 'export * from "./a.js"; export * from "./leaf.js";',
    'c.js': 'export * from "./leaf.js";',
    'leaf.js': 'export const value=1;',
  };
  const diamond = analyze(sources);
  assert.equal(diamond.complete, true);
  assert.deepEqual(diamond.diagnostics.map((d) => d.requested), ['absent']);
  const conflict = analyze({ ...sources, 'c.js': 'export const value=2;' });
  assert.deepEqual(conflict.diagnostics.map((d) => [d.requested, d.kind]), [
    ['value', 'ambiguous_export'], ['absent', 'missing_named_export'],
  ]);
  const cyclicAlias = analyze({
    'main.js': 'import { value } from "./a.js";',
    'a.js': 'export { value } from "./b.js";',
    'b.js': 'export { value } from "./a.js";',
  });
  assert.equal(cyclicAlias.status, 'unknown');
  assert(cyclicAlias.issues.some((i) => i.reason === 'unresolved_named_reexport'));
  assert.deepEqual(cyclicAlias.diagnostics, []);
  const defaultAlias = analyze({
    'main.js': 'import { same } from "./barrel.js";',
    'barrel.js': 'export * from "./a.js"; export * from "./b.js";',
    'a.js': 'export { default as same } from "./leaf.js";',
    'b.js': 'export { original as same } from "./leaf.js";',
    'leaf.js': 'export default function original(){}; export { original };',
  });
  assert.equal(defaultAlias.complete, true);
  assert.deepEqual(defaultAlias.diagnostics, []);
});

test('type-only imports/exports and ambient declarations do not invent runtime exports', () => {
  const report = analyze({
    'main.ts': 'import type { Shape } from "./not-read.ts";' +
      'import { type Shape, run, absent } from "./types.ts";',
    'types.ts': 'export interface Shape {} export function run() {}' +
      'export type { run as hidden }; export declare const ambient: number;',
  }, 'main.ts');
  assert.equal(report.complete, true);
  assert(report.typeOnlyBindingsIgnored >= 3);
  assert.deepEqual(report.diagnostics.map((d) => d.requested), ['absent']);
  assert.deepEqual(report.diagnostics[0].publicNames, ['run']);
  const interfaceDefault = analyze({
    'main.ts': 'import { hidden, ambient } from "./types.ts";',
    'types.ts': 'export default interface Shape{}; export declare const ambient: number;' +
      'export function run(){}; export type {run as hidden};',
  }, 'main.ts');
  assert.deepEqual(interfaceDefault.diagnostics.map((d) => d.requested), ['hidden', 'ambient']);
  assert.deepEqual(interfaceDefault.diagnostics[0].publicNames, ['run']);
});

test('a faulty reexport itself is diagnosed, while an unresolved public surface cannot prove missing names downstream', () => {
  const report = analyze({
    'main.js': 'import { absent } from "./barrel.js";',
    'barrel.js': 'export {absent} from "./battle.js";',
    'battle.js': 'export const present = 1;',
  });
  assert.equal(report.complete, false);
  assert.deepEqual(report.diagnostics.map((d) => d.path), ['barrel.js']);
});

test('external wildcard, CommonJS, dynamic and bundler-dependent links retain unknown coverage without hiding independent confirmed faults', () => {
  for (const provider of [
    'export * from "external";',
    'module.exports = { missing: 1 };',
    'module["exports"] = { missing: 1 };',
    'exports["missing"] = 1;',
    'Object.assign(exports, {missing: 1});',
    'const value=require("external");',
    'export {missing} from "./unavailable.js";',
    'export * from "./extensionless";',
    'export * from "./assets.css";',
    'export const broken = ;',
  ]) {
    const report = analyze({ 'main.js': 'import {missing} from "./provider.js";', 'provider.js': provider });
    assert.equal(report.complete, false, provider);
    assert.equal(report.status, 'unknown', provider);
    assert.deepEqual(report.diagnostics, [], provider);
  }
  const independent = analyze({
    'main.js': 'import "external"; import("./dynamic.js"); import {missing} from "./safe.js";',
    'safe.js': 'export const present=1;',
  });
  assert.equal(independent.status, 'faults');
  assert.equal(independent.complete, false);
  assert.equal(independent.diagnostics[0].requested, 'missing');
  assert(independent.issues.some((i) => i.reason === 'dynamic_import_not_checked'));
});

test('limits and snapshot tampering are explicit; truncated diagnostics never imply complete coverage', () => {
  const main = Array.from({ length: 300 }, (_, i) =>
    `import { absent${i} } from "./safe.js";`).join('\n');
  const limited = analyze({ 'main.js': main, 'safe.js': 'export const present=1;' });
  assert.equal(limited.complete, false);
  assert.equal(limited.status, 'unknown');
  assert(limited.issues.some((i) => i.reason === 'link_budget'));
  const many = analyze({
    'main.js': Array.from({ length: 12 }, (_, i) => `import { absent${i} } from "./safe.js";`).join('\n'),
    'safe.js': 'export const present=1;',
  });
  assert.equal(many.diagnostics.length, 8);
  assert.equal(many.diagnosticsOmitted, 4);
  assert.equal(many.complete, false);
  assert(Buffer.byteLength(JSON.stringify(many)) <= moduleLinkLimits.outputBytes);
  assert.throws(() => analyzeModuleSnapshots('main.js', [
    { ...snapshot('main.js', 'export const x=1;'), sha256: '0'.repeat(64) },
  ]), /identity/);
});

test('AST and serialized evidence budgets remain bounded, keeping the first fault and its source identities', () => {
  const astLimited = analyze({ 'main.js': '1;'.repeat(42000) });
  assert.equal(astLimited.complete, false);
  assert.equal(astLimited.status, 'unknown');
  assert(astLimited.issues.some((row) => row.reason === 'ast_node_budget'));
  const files: ModuleSnapshot[] = [];
  const paths = Array.from({ length: 23 }, (_, i) => 'd'.repeat(370) + `/provider${i.toString().padStart(2, '0')}.js`);
  files.push(snapshot('main.js', paths.map((path) => `import { MISSING } from "./${path}";`).join('\n')));
  for (const path of paths) files.push(snapshot(path, Array.from({ length: 16 }, (_, i) =>
    `export const public${i}_${'x'.repeat(700)}=1;`).join('\n')));
  const report = analyzeModuleSnapshots('main.js', files);
  assert.equal(report.status, 'faults');
  assert.equal(report.complete, false);
  assert(report.filesOmitted > 0);
  assert(report.diagnosticsOmitted > 0);
  assert.equal(report.diagnostics[0].requested, 'MISSING');
  assert(report.files.some((row) => row.path === report.diagnostics[0].providerPath));
  assert(report.files.some((row) => row.path === 'main.js'));
  assert(Buffer.byteLength(JSON.stringify(report)) <= moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(report));
  const shown = JSON.parse(summarizeToolOutput('inspect_module_links', JSON.stringify(report), false));
  assert.equal(shown.moduleLinks.diagnostics[0].requested, 'MISSING');
  assert.equal(shown.moduleLinks.diagnostics[0].providerSha256, report.diagnostics[0].providerSha256);
});

async function fixture(fn: (root: string, inspect: (path: string) => ReturnType<typeof inspectProjectModuleLinks>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'lm-module-links-'));
  try { await fn(root, (path) => inspectProjectModuleLinks({ path }, { path: (value) => projectPath(root, value) })); }
  finally { await rm(root, { recursive: true, force: true }); }
}
async function save(root: string, path: string, text: string | Uint8Array) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

test('readonly loader uses exact UTF-8 bytes, relative parent links and bounded closure without reading unrelated files', () => fixture(async (root, inspect) => {
  const text = '\uFEFFimport {运行} from "../shared/模块.ts";\n';
  await save(root, 'src/main.ts', text);
  await save(root, 'shared/模块.ts', 'export function 运行(){}');
  await save(root, 'unrelated.js', 'throw Error("not a dependency");');
  const report = await inspect('src/main.ts');
  assert.equal(report.complete, true);
  assert.deepEqual(report.files.map((file) => file.path).sort(), ['shared/模块.ts', 'src/main.ts']);
  assert.equal(report.files.find((file) => file.path === 'src/main.ts')!.sha256, sha(await readFile(join(root, 'src/main.ts'))));
  await save(root, 'main.js', Array.from({ length: 30 }, (_, i) => `import "./dep${i}.js";`).join('\n'));
  for (let i = 0; i < 30; i++) await save(root, `dep${i}.js`, 'export const value=1;');
  const partial = await inspect('main.js');
  assert.equal(partial.files.length, 24);
  assert.equal(partial.complete, false);
  assert(partial.issues.some((i) => i.reason === 'file_budget'));
}));

test('loader refuses protected, escaping, symlink/hardlink and invalid-UTF8 sources', () => fixture(async (root, inspect) => {
  await save(root, 'main.js', 'export const value=1;');
  await save(root, 'docs/password.md', 'private fixture');
  for (const path of ['../outside.js', '/tmp/outside.js', 'docs/password.md', '.hidden.js', 'bad\npath.js'])
    await assert.rejects(inspect(path));
  for (const specifier of ['./docs/password.md', '../outside.js']) {
    await save(root, 'entry.js', `import ${JSON.stringify(specifier)};`);
    await assert.rejects(inspect('entry.js'), /许可|路径|范围/);
  }
  await symlink(join(root, 'main.js'), join(root, 'sym.js'));
  await assert.rejects(inspect('sym.js'), /符号链接/);
  await link(join(root, 'main.js'), join(root, 'hard.js'));
  await assert.rejects(inspect('hard.js'), /单链接/);
  await save(root, 'invalid.js', new Uint8Array([0xff, 0xfe, 0]));
  await assert.rejects(inspect('invalid.js'), /UTF-8/);
}));

test('oversized entry/dependency and total closure bytes remain unknown or unread without loading over the budget', () => fixture(async (root, inspect) => {
  await save(root, 'main.js', 'import "./large.js";');
  await save(root, 'large.js', '// ' + 'x'.repeat(moduleLinkLimits.fileBytes));
  const partial = await inspect('main.js');
  assert.equal(partial.complete, false);
  assert(partial.issues.some((i) => i.reason === 'file_byte_budget'));
  assert.deepEqual(partial.files.map((row) => row.path), ['main.js']);
  await assert.rejects(inspect('large.js'), /入口未在预算/);
  await save(root, 'main.js', Array.from({ length: 12 }, (_, i) => `import "./large${i}.js";`).join('\n'));
  for (let i = 0; i < 12; i++) await save(root, `large${i}.js`, '// ' + 'x'.repeat(100000));
  const closure = await inspect('main.js');
  assert.equal(closure.complete, false);
  assert(closure.issues.some((i) => i.reason === 'source_byte_budget'));
  assert(closure.files.reduce((total, row) => total + row.bytes, 0) <= moduleLinkLimits.sourceBytes);
}));

test('source replacement and newly created missing dependencies invalidate the report before return', () => fixture(async (root) => {
  await save(root, 'main.js', 'import {value} from "./dep.js";');
  await save(root, 'dep.js', 'export const value=1;');
  let reads = 0;
  await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' }, {
    path: async (path) => {
      if (path === 'main.js' && ++reads === 3)
        await writeFile(join(root, 'main.js'), 'import {changed} from "./dep.js";');
      return projectPath(root, path);
    },
  }), /变化/);
  await save(root, 'main.js', 'import {value} from "./missing.js";');
  let rootChecks = 0;
  await assert.rejects(inspectProjectModuleLinks({ path: 'main.js' }, {
    path: async (path) => {
      if (path === '.' && ++rootChecks === 2)
        await writeFile(join(root, 'missing.js'), 'export const value=1;');
      return projectPath(root, path);
    },
  }), /变化|出现/);
}));
