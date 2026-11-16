import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { analyzeModuleSnapshots, moduleLinkLimits } from '../apps/agent/module-link-analysis.ts';
import { moduleLinkContext, verifiedModuleLinkReport } from '../apps/agent/module-link-context.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall } from '@earendil-works/pi-ai';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const analyze = (main: string, provider: string, extra: Record<string, string> = {}) =>
  analyzeModuleSnapshots('main.js', Object.entries({ 'main.js': main, 'renderer.js': provider, ...extra })
    .map(([path, text]) => ({ path, text, sha256: sha(text), bytes: Buffer.byteLength(text) })));
const provider = `export function createRenderer(options = {}) {
  const canvas = options.canvas;
  if (options.assets) return options.assets;
  function shadow(options) { return options.fake; }
  const later = () => options["width"];
  options.writeOnly = 1;
  return {canvas, later};
}`;

test('actual imported function parameters and property occurrences describe source without a fault verdict', () => {
  const main = 'async function boot(){const rd=await import("./renderer.js");rd.createRenderer(canvas, assets);}';
  const r = analyze(main, provider);
  const o = r.callObservations?.[0];
  assert(o, 'imported function source must be delivered');
  assert.equal(r.status, 'unknown'); assert.deepEqual(r.diagnostics, []);
  assert.equal(o.kind, 'imported_function_source');
  assert.equal(o.requested, 'createRenderer'); assert.equal(o.argumentExpressions, 2);
  assert.equal(o.hasSpreadArgument, false);
  assert.equal(o.path, 'main.js'); assert.equal(o.fileSha256, sha(main));
  assert.equal(o.modulePath, 'renderer.js');
  assert.equal(o.providerPath, 'renderer.js'); assert.equal(o.providerSha256, sha(provider));
  assert.deepEqual(o.parameters, ['options = {}']);
  assert.deepEqual(o.parameterReads.map(r => r.property), ['canvas', 'assets', 'assets', 'width']);
  assert(o.parameterReads.every(r => r.parameterIndex === 0));
  assert.equal(o.executionObserved, false); assert.equal(o.acceptance, false);
  assert(verifiedModuleLinkReport(r));
  const shown = JSON.parse(moduleLinkContext('inspect_module_links', r, 1580)!);
  assert.deepEqual(shown.moduleLinks.callObservations[0].parameters, ['options = {}']);
  assert.equal(shown.moduleLinks.callObservations[0].parameterReads[0].property, 'canvas');
  assert(shown.note.includes('必填'));
});

test('named, default and static namespace calls resolve lexical identity and concrete reexports', () => {
  const main = `import {make as renamed} from "./renderer.js";import defaultMake from "./renderer.js";
import * as ns from "./renderer.js";renamed(...values);defaultMake({});ns.make({});
function shadow(renamed){renamed({});}const alias=renamed;alias({});`;
  const r = analyze(main, 'export {createRenderer as make,createRenderer as default} from "./leaf.js";',
    { 'leaf.js': provider });
  assert.equal(r.callObservations?.length, 3);
  assert.deepEqual(r.callObservations!.map(o => o.access), ['named-import', 'named-import', 'static-namespace']);
  assert(r.callObservations!.every(o => o.providerPath === 'leaf.js' && o.modulePath === 'renderer.js'));
  assert.equal(r.callObservations![0].hasSpreadArgument, true);
  assert(verifiedModuleLinkReport(r));
  for (const def of [
    'export default function(options={}){return options.canvas;}',
    'const make=(options={})=>options.canvas;export {make as default};',
    'export const make=function(options={}){return options.canvas;};export {make as default};',
    'export default ((options={})=>options.canvas);',
  ]) assert.deepEqual(analyze('import make from "./renderer.js";make({});', def)
    .callObservations?.[0].parameters, ['options={}']);
});

test('property reads remain occurrences, with omission counts and original destructured parameter text', () => {
  const r = analyze('import {make} from "./renderer.js";make({});',
    'export function make({canvas,assets}={}, rest = 1){return rest.x;}');
  assert.deepEqual(r.callObservations?.[0].parameters, ['{canvas,assets}={}', 'rest = 1']);
  assert.equal(r.callObservations![0].parameterReads[0].parameterIndex, 1);
  const reads = analyze('import {make} from "./renderer.js";make({});',
    'export function make(options){options.a;options.b;options.c;options.d;options.e;options[key];options.sub.child;}');
  assert.deepEqual(reads.callObservations![0].parameterReads.map(r => r.property), ['a', 'b', 'c', 'd']);
  assert.equal(reads.callObservations![0].parameterReadsOmitted, 2);
  for (const definition of [
    'export function make(' + Array.from({length: 9}, (_, i) => 'p' + i).join(',') + '){}',
    'export function make(p="' + 'x'.repeat(220) + '"){}',
  ]) assert.equal(analyze('import {make} from "./renderer.js";make();', definition).callObservations, undefined);
  const bounded = analyze('import {make} from "./renderer.js";make();',
    'export function make(p){' + 'p.f;'.repeat(21000) + '}');
  assert.equal(bounded.callObservations, undefined);
  assert.equal(bounded.complete, false);
});

test('ambiguous exports and overloads retain unknown function source rather than choosing one signature', () => {
  const r = analyze('import * as ns from "./renderer.js";ns.make();',
    'export * from "./a.js";export * from "./b.js";', {
      'a.js': 'export function make(options){return options.canvas;}',
      'b.js': 'export function make(x,y){}',
    });
  assert.equal(r.callObservations, undefined);
  const text = 'export function make(options:object):void;export function make(options:object){}';
  const typed = analyzeModuleSnapshots('main.ts', [
    ['main.ts', 'import {make} from "./renderer.ts";make({});'], ['renderer.ts', text],
  ].map(([path, text]) => ({path, text, sha256: sha(text), bytes: Buffer.byteLength(text)})));
  assert.equal(typed.callObservations, undefined);
});

test('defining or reexporting source changes retire observations and historical reads in ordinary Main', async () => {
  const dir = await mkdtemp('/tmp/lm-call-context-'), store = new Store(join(dir, 'db'));
  try {
    const archive = new ToolContextArchive(store), messages: AgentMessage[] = [];
    const scope = {ownerId:'owner',projectId:'project',sessionId:'session',runId:'run'};
    const r = analyze('import {make} from "./renderer.js";make({});',
      'export {createRenderer as make} from "./leaf.js";', {'leaf.js':provider});
    const usage = {input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
    let ref = '';
    for (const [id,name,args,value] of [
      ['call-observation','inspect_module_links',{path:'main.js'},r],
      ['historical','read_tool_result',{},{}],
    ] as const) {
      const call: ToolCall = {type:'toolCall',id,name,arguments:name==='read_tool_result'?{ref}:args};
      messages.push({role:'assistant',api:'openai-completions',provider:'fixture',model:'fixture',
        timestamp:1000,content:[call],stopReason:'toolUse',usage});
      const d = archive.save(scope,call,{content:[{type:'text',text:JSON.stringify(value)}],details:{}},false,
        '2026-11-15T00:00:00.000Z');
      if (!ref) ref=d.id;
      messages.push({role:'toolResult',toolCallId:id,toolName:name,timestamp:1001,...archive.result(d),isError:false});
    }
    const ids = (versions: Map<string,string>) => archive.normalize(structuredClone(messages),scope,undefined,
      {purpose:'main',fileVersions:versions}).flatMap(m=>m.role==='toolResult'?[m.toolCallId]:[]);
    const versions = new Map(r.files.map(f=>[f.path,f.sha256]));
    assert.deepEqual(ids(versions), ['call-observation','historical']);
    for (const path of ['main.js','renderer.js','leaf.js']) {
      const altered = new Map(versions); altered.set(path,'0'.repeat(64));
      assert.deepEqual(ids(altered), []);
    }
    assert.equal(archive.find(scope.ownerId,scope.projectId,ref).state,'completed');
  } finally {store.close();await rm(dir,{recursive:true,force:true});}
});

test('unknown and indirect calls cannot fabricate a concrete parameter source', () => {
  const main = 'async function run(){const ns=await import("./renderer.js");ns.make({});}';
  for (const p of [
    'export * from "external";', 'export const make=;', 'module.exports={make(){}};',
    'export let make=(options={})=>options.canvas;',
    'export const make=other;',
    'export function then(resolve){resolve({make(){}});} export function make(options){}',
  ]) assert.equal(analyze(main, p).callObservations, undefined);
  assert.equal(analyze('import * as ns from "./renderer.js";with({ns:{}}){ns.createRenderer({});}',
    provider).callObservations, undefined);
  assert.equal(analyze('async function run(){let ns=await import("./renderer.js");ns.createRenderer({});}',
    provider).callObservations, undefined);
  assert.equal(analyze('import * as ns from "./renderer.js";ns[key]({});ns.createRenderer.call(null,{});',
    provider).callObservations, undefined);
  assert.equal(analyze('import * as ns from "./renderer.js";const instance=ns.createRenderer({});instance.render({});',
    provider).callObservations?.length, 1);
});

test('bounded observations and source identity validation preserve existing report and context limits', () => {
  const r = analyze('import {createRenderer} from "./renderer.js";' + 'createRenderer({});'.repeat(15), provider);
  assert.equal(r.callObservations?.length, 8); assert.equal(r.callObservationsOmitted, 7);
  assert.equal(r.complete, false); assert.equal(r.status, 'unknown');
  assert(Buffer.byteLength(JSON.stringify(r)) <= moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(r));
  for (const change of [
    (o: any) => { o.fileSha256 = '0'.repeat(64); },
    (o: any) => { o.providerSha256 = '0'.repeat(64); },
    (o: any) => { o.modulePath = 'absent.js'; },
    (o: any) => { o.acceptance = true; },
    (o: any) => { o.parameterReads[0].parameterIndex = 100; },
  ]) {
    const altered = structuredClone(r); change(altered.callObservations![0]);
    assert.equal(verifiedModuleLinkReport(altered), undefined);
  }
  const legacy = structuredClone(r); delete legacy.callObservations; delete legacy.callObservationsOmitted;
  assert(verifiedModuleLinkReport(legacy));
  const single = structuredClone(r); delete single.callObservationsOmitted;
  assert.equal(verifiedModuleLinkReport(single), undefined);
  for (const limit of [300, 800, 1580]) {
    const s = moduleLinkContext('inspect_module_links', r, limit);
    if (s) { assert(s.length <= limit); JSON.parse(s); }
  }
});
