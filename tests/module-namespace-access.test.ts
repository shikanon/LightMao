import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { analyzeModuleSnapshots, moduleLinkLimits } from '../apps/agent/module-link-analysis.ts';
import { verifiedModuleLinkReport, moduleLinkContext } from '../apps/agent/module-link-context.ts';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const analyze = (main: string, provider = 'export function createAssetLibrary(){}; export default {};',
  others: Record<string, string> = {}) => analyzeModuleSnapshots('main.js',
  Object.entries({ 'main.js': main, 'assets.js': provider, ...others }).map(([path, text]) =>
    ({ path, text, sha256: sha(text), bytes: Buffer.byteLength(text) })));

test('guarded awaited namespace reads preserve absent own names without declaring a runtime fault', () => {
  const main = 'async function boot(){const as=await import("./assets.js");' +
    'return typeof as.loadAssets==="function"?as.loadAssets():null;}';
  const r = analyze(main);
  assert.equal(r.status, 'unknown'); assert.equal(r.complete, false);
  assert.deepEqual(r.diagnostics, []);
  assert.equal(r.namespaceObservations?.length, 2);
  for (const o of r.namespaceObservations!) {
    assert.equal(o.requested, 'loadAssets'); assert.equal(o.path, 'main.js');
    assert.equal(o.providerPath, 'assets.js'); assert.equal(o.fileSha256, sha(main));
    assert.deepEqual(o.publicNames, ['createAssetLibrary', 'default']);
    assert.equal(o.executionObserved, false); assert.equal(o.acceptance, false);
    assert.equal(o.access, 'awaited-literal-import');
  }
  assert(verifiedModuleLinkReport(r));
  const shown = JSON.parse(moduleLinkContext('inspect_module_links', r, 1580)!);
  assert.equal(shown.moduleLinks.namespaceObservations[0].requested, 'loadAssets');
  assert(shown.note.includes('保护条件'));
  assert.equal(analyze(main, 'export function loadAssets(){}').namespaceObservations, undefined);
});

test('namespace observations use lexical symbols, exact string keys and direct awaits only', () => {
  const r = analyze([
    'import * as ns from "./assets.js"; ns["missing"]; ns.createAssetLibrary;',
    'function nested(ns){ns.shadowed;}',
    'const lazy=import("./assets.js"); lazy.promiseField;',
    'async function run(){const ns=await import("./assets.js"); ns?.optional;',
    'const alias=ns; alias.notTracked; let mutable=await import("./assets.js"); mutable.changed;',
    '(await import("./assets.js"))[`direct`]; ns[key];}',
    'function local(){const ns={local:1};ns.notAModule;}',
    'ns.writeOnly=1; delete ns.deleted; ns.incremented++;',
  ].join('\n'));
  assert.deepEqual(r.namespaceObservations?.map(o => o.requested), ['missing', 'optional', 'direct']);
  assert.equal(r.namespaceObservations![0].access, 'static-namespace');
  assert.equal(r.namespaceObservations![0].line, 1);
  assert.equal(r.namespaceObservations![1].line, 4);
  const types = analyzeModuleSnapshots('main.ts', [{
    path: 'main.ts', text: 'import type * as ns from "./assets.js"; ns.absent;',
    bytes: 52, sha256: sha('import type * as ns from "./assets.js"; ns.absent;'),
  }].map(f => ({ ...f, bytes: Buffer.byteLength(f.text) })));
  assert.equal(types.namespaceObservations, undefined);
});

test('unknown surfaces, CommonJS and awaited thenable namespaces cannot invent absence', () => {
  for (const provider of [
    'export * from "external";', 'export const broken=;', 'module.exports={};',
    'export {missing} from "./unread.js";',
  ]) assert.equal(analyze('import * as ns from "./assets.js"; ns.absent;', provider)
    .namespaceObservations, undefined);
  assert.equal(analyze('async function run(){const ns=await import("./assets.js");ns.absent;}',
    'export function then(resolve){resolve({absent:1});}').namespaceObservations, undefined);
  assert.equal(analyze('import * as ns from "./assets.js"; ns.absent;',
    'export function then(resolve){}').namespaceObservations?.[0].requested, 'absent');
  assert.equal(analyze('import * as ns from "./assets.js"; with({ns:{absent:1}}){ns.absent;}')
    .namespaceObservations, undefined);
});

test('star ambiguity means no namespace property while explicit export and diamond remain present', () => {
  const main = 'import * as ns from "./assets.js"; ns.same;';
  const conflict = analyze(main, 'export * from "./a.js";export * from "./b.js";',
    { 'a.js': 'export const same=1;', 'b.js': 'export const same=2;' });
  assert.equal(conflict.status, 'no_confirmed_fault');
  assert.equal(conflict.namespaceObservations?.[0].requested, 'same');
  assert.deepEqual(conflict.namespaceObservations![0].publicNames, []);
  assert.equal(analyze(main, 'export * from "./a.js";export * from "./b.js";export {same} from "./a.js";',
    { 'a.js': 'export const same=1;', 'b.js': 'export const same=2;' }).namespaceObservations, undefined);
});

test('namespace metadata and omitted rows respect original bounds and source authentication', () => {
  const r = analyze('import * as ns from "./assets.js";' +
    Array.from({ length: 16 }, (_, i) => `ns.absent${i};`).join(''));
  assert.equal(r.namespaceObservations?.length, 8);
  assert.equal(r.namespaceObservationsOmitted, 8);
  assert.equal(r.complete, false); assert.equal(r.status, 'unknown');
  assert(Buffer.byteLength(JSON.stringify(r)) <= moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(r));
  for (const edit of [
    (o: any) => { o.providerSha256 = '0'.repeat(64); },
    (o: any) => { o.fileSha256 = '0'.repeat(64); },
    (o: any) => { o.acceptance = true; },
    (o: any) => { o.executionObserved = true; },
    (o: any) => { o.publicNames.push(o.requested); },
  ]) {
    const altered = structuredClone(r); edit(altered.namespaceObservations![0]);
    assert.equal(verifiedModuleLinkReport(altered), undefined);
  }
  const oneField = structuredClone(r); delete oneField.namespaceObservationsOmitted;
  assert.equal(verifiedModuleLinkReport(oneField), undefined);
  const legacy = structuredClone(r); delete legacy.namespaceObservations;
  delete legacy.namespaceObservationsOmitted; assert(verifiedModuleLinkReport(legacy));
  for (const limit of [300, 800, 1580]) {
    const summary = moduleLinkContext('inspect_module_links', r, limit);
    if (summary) { assert(summary.length <= limit); JSON.parse(summary); }
  }
});
