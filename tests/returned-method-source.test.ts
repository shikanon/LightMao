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
  analyzeModuleSnapshots('main.js', Object.entries({'main.js':main,'renderer.js':provider,...extra})
    .map(([path,text])=>({path,text,sha256:sha(text),bytes:Buffer.byteLength(text)})));
const provider = `export function make(canvas) {
  function hitTest(x, y) {return x.left + y.top;}
  function render(state, dtMs) {const dt = dtMs / 1000;return state.phase + dt;}
  return {canvas, hitTest, render};
}`;
const observations = (r: ReturnType<typeof analyze>) => r.returnedMethodObservations ?? [];

test('mutable receiver links factory assignment source without claiming the runtime selected it', () => {
  const main = `async function boot(){const rd=await import('./renderer.js');r=rd.make(canvas);}
let r=null;function tap(state,x,y){if(r)r.hitTest(state,x,y);}function frame(s,t){r.render(s,t);}`;
  const r=analyze(main,provider),rows=observations(r);
  assert.equal(rows.length,2,'factory returned method source must be delivered');
  const hit=rows[0];assert.equal(hit.kind,'returned_method_source');
  assert.equal(hit.path,'main.js');assert.equal(hit.fileSha256,sha(main));
  assert.equal(hit.requested,'hitTest');assert.deepEqual(hit.parameters,['x','y']);
  assert.equal(hit.argumentExpressions,3);assert.equal(hit.hasSpreadArgument,false);
  assert.equal(hit.factory.requested,'make');assert.equal(hit.factory.line,1);
  assert.equal(hit.factory.returnLine,4);assert.equal(hit.declarationLine,2);
  assert.equal(hit.association,'factory-assignment-source-only');
  assert.equal(hit.executionObserved,false);assert.equal(hit.acceptance,false);
  assert.equal(hit.providerSha256,sha(provider));
  assert.deepEqual(hit.parameterReads.map((p:any)=>p.property),['left','top']);
  assert.deepEqual(rows[1].parameters,['state','dtMs']);
  assert.equal(rows[1].parameterReads[0].property,'phase');
  assert.deepEqual(r.diagnostics,[]);assert.equal(r.status,'unknown');
  assert(verifiedModuleLinkReport(r));
  const shown=moduleLinkContext('inspect_module_links',r,1580)!;
  assert(shown.length<=1580);const summary=JSON.parse(shown);
  const {expressionEvidence:_,objectEvidence:__,parameterEvidence:___,...header}=hit;
  assert.deepEqual(summary.moduleLinks.returnedMethodObservations[0],header);
  assert(shown.includes('源码关联'));assert(shown.includes('必填'));
});

test('direct and const factory calls preserve reexport and exact member definition', () => {
  const r=analyze(`import {make} from './renderer.js';const r=make(c);r.hitTest(...args);make(c).render(s,t);`,
    "export {make} from './leaf.js';",{'leaf.js':provider});
  const rows=observations(r);assert.equal(rows.length,2);
  assert(rows.every(o=>o.modulePath==='renderer.js'&&o.providerPath==='leaf.js'));
  assert.equal(rows[0].hasSpreadArgument,true);assert.equal(rows[0].argumentExpressions,1);
  assert.equal(rows[1].association,'direct-factory-call-source-only');
  for(const declaration of [
    'export default function(c){return {hitTest(x,y){return x.left;}};}',
    'export const make=(c)=>({hitTest:(x,y)=>x.left});export {make as default};',
    'export default function(c){const h=function(x,y){return x.left;};return {hitTest:h};}',
  ]){
    const a=analyze(`import make from './renderer.js';const r=make(c);r['hitTest'](s,x,y);`,declaration);
    assert.deepEqual(observations(a)[0]?.parameters,['x','y']);
    assert.equal(observations(a)[0]?.parameterReads[0].property,'left');
    assert(verifiedModuleLinkReport(a));
  }
});

test('guarded literal returns and multiple assignments stay separate source occurrences', () => {
  const r=analyze(`import * as rd from './renderer.js';let r=null;
function boot(){r=rd.make(c);r=rd.make(d);}r=other;r.hitTest(s,x,y);`,
    `export function make(c){if(!c)return null;
if(c.a)return {hitTest:(x,y)=>x.a};return {hitTest:(px,py)=>px.b};}`);
  const rows=observations(r);assert.equal(rows.length,4);
  assert.deepEqual(rows.map(o=>o.parameters),[['x','y'],['px','py'],['x','y'],['px','py']]);
  assert(rows.every(o=>o.association==='factory-assignment-source-only'&&o.executionObserved===false));
  assert.notEqual(rows[0].factory.column,rows[2].factory.column);
  assert.notEqual(rows[0].factory.returnColumn,rows[1].factory.returnColumn);
});

test('lexical identity excludes aliases, shadows, calculated methods and with scopes', () => {
  for(const main of [
    `import {make} from './renderer.js';const r=make(c);function f(r){r.hitTest();}`,
    `import {make} from './renderer.js';const r=make(c);const alias=r;alias.hitTest();`,
    `import {make} from './renderer.js';const alias=make;const r=alias(c);r.hitTest();`,
    `import {make} from './renderer.js';const r=make(c);r[key]();r.hitTest.call(null);`,
    `import {make} from './renderer.js';const r=make(c);with({r:{}}){r.hitTest();}`,
    `import {make} from './renderer.js';const r=make(c);function f(){const r={};r.hitTest();}`,
    `import {make} from './renderer.js';const {hitTest}=make(c);hitTest();`,
  ]) assert.deepEqual(observations(analyze(main,provider)),[]);
});

test('unknown return implementations do not manufacture method parameter sources', () => {
  const main=`import {make} from './renderer.js';const r=make(c);r.hitTest(s,x,y);`;
  for(const p of [
    `export function make(){return other;}`,
    `export function make(){const obj={hitTest(x,y){}};return obj;}`,
    `export function make(){function nested(){return {hitTest(x,y){}};}return nested();}`,
    `export function make(){return {...other,hitTest(x,y){}};}`,
    `export function make(){return {hitTest(x,y){},...other};}`,
    `export function make(){return {['hitTest'](x,y){}};}`,
    `export function make(){return {hitTest(x,y){},hitTest(z){}};}`,
    `export function make(){return {get hitTest(){return (x,y)=>x;}};}`,
    `export function make(){let h=(x,y)=>x;return {hitTest:h};}`,
    `function h(x,y){}export function make(){return {hitTest:h};}`,
    `export async function make(){return {hitTest(x,y){}};}`,
    `export function* make(){return {hitTest(x,y){}};}`,
    `export * from 'external';`,
    `export const make=other;`,
    `module.exports={make(){return {hitTest(x,y){}};}};`,
  ]) assert.deepEqual(observations(analyze(main,p)),[],p);
  const dyn=`async function f(){const rd=await import('./renderer.js');const r=rd.make(c);r.hitTest(s,x,y);}`;
  assert.deepEqual(observations(analyze(dyn,provider+'\nexport function then(resolve){}')),[]);
});

test('method parameter text and direct reads obey existing source bounds', () => {
  const r=analyze(`import {make} from './renderer.js';const r=make(c);`+'r.hitTest(s,x,y);'.repeat(15),
    `export function make(){return {hitTest(o){o.a;o.b;o.c;o.d;o.e;function shadow(o){o.fake;}return o.f;}};}`);
  const rows=observations(r);assert.equal(rows.length,8);
  assert.equal(r.returnedMethodObservationsOmitted,7);
  assert.equal(r.complete,false);assert.equal(r.status,'unknown');
  assert.deepEqual(rows[0].parameterReads.map((p:any)=>p.property),['a','b','c','d']);
  assert.equal(rows[0].parameterReadsOmitted,2);
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(r));
  const huge=analyze(`import {make} from './renderer.js';const r=make(c);r.hitTest();`,
    'export function make(){return {hitTest(p){'+'p.f;'.repeat(21000)+'}};}');
  assert.deepEqual(observations(huge),[]);assert.equal(huge.complete,false);
  const combinations=analyze(`import {make} from './renderer.js';let r=null;`+
    'r=make(c);'.repeat(400)+'r.hitTest(s,x,y);'.repeat(400),provider);
  assert.deepEqual(observations(combinations),[]);
  assert.equal(combinations.complete,false);
  assert(combinations.issues.some(i=>i.reason==='returned_method_source_budget'));
});

test('method reports reject source identity or association tampering and preserve legacy reports', () => {
  const r=analyze(`import {make} from './renderer.js';const r=make(c);r.hitTest(s,x,y);`,provider);
  assert.equal(observations(r).length,1);
  for(const mutate of [
    (o:any)=>{o.fileSha256='0'.repeat(64);},
    (o:any)=>{o.providerSha256='0'.repeat(64);},
    (o:any)=>{o.modulePath='missing.js';},
    (o:any)=>{o.factory.line=0;},
    (o:any)=>{o.factory.returnLine=0;},
    (o:any)=>{o.association='proven-runtime-value';},
    (o:any)=>{o.executionObserved=true;},
    (o:any)=>{o.acceptance=true;},
    (o:any)=>{o.parameterReads[0].parameterIndex=7;},
  ]){
    const altered=structuredClone(r);mutate(observations(altered)[0]);
    assert.equal(verifiedModuleLinkReport(altered),undefined);
  }
  const unpaired:any=structuredClone(r);delete unpaired.returnedMethodObservationsOmitted;
  assert.equal(verifiedModuleLinkReport(unpaired),undefined);
  delete unpaired.returnedMethodObservations;assert(verifiedModuleLinkReport(unpaired));
});

test('consumer, reexport and definition changes retire method observations and historical rereads', async () => {
  const dir=await mkdtemp('/tmp/lm-return-context-'),store=new Store(join(dir,'db'));
  try{
    const archive=new ToolContextArchive(store),messages:AgentMessage[]=[];
    const scope={ownerId:'owner',projectId:'project',sessionId:'session',runId:'run'};
    const r=analyze(`import {make} from './renderer.js';const r=make(c);r.hitTest(s,x,y);`,
      "export {make} from './leaf.js';",{'leaf.js':provider});
    assert.equal(observations(r).length,1);
    const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
    let ref='';
    for(const [id,name,args,value]of [
      ['method-observation','inspect_module_links',{path:'main.js'},r],
      ['historical','read_tool_result',{},{}],
    ]as const){
      const call:ToolCall={type:'toolCall',id,name,arguments:name==='read_tool_result'?{ref}:args};
      messages.push({role:'assistant',api:'openai-completions',provider:'fixture',model:'fixture',
        timestamp:1000,content:[call],stopReason:'toolUse',usage});
      const d=archive.save(scope,call,{content:[{type:'text',text:JSON.stringify(value)}],details:{}},false,
        '2026-11-15T00:00:00.000Z');if(!ref)ref=d.id;
      messages.push({role:'toolResult',toolCallId:id,toolName:name,timestamp:1001,...archive.result(d),isError:false});
    }
    const ids=(versions:Map<string,string>)=>archive.normalize(structuredClone(messages),scope,undefined,
      {purpose:'main',fileVersions:versions}).flatMap(m=>m.role==='toolResult'?[m.toolCallId]:[]);
    const versions=new Map(r.files.map(f=>[f.path,f.sha256]));
    assert.deepEqual(ids(versions),['method-observation','historical']);
    for(const path of ['main.js','renderer.js','leaf.js']){
      const changed=new Map(versions);changed.set(path,'0'.repeat(64));assert.deepEqual(ids(changed),[]);
    }
    assert.equal(archive.find(scope.ownerId,scope.projectId,ref).state,'completed');
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
