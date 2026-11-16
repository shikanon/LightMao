import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { analyzeModuleSnapshots, moduleLinkLimits } from '../apps/agent/module-link-analysis.ts';
import { verifiedModuleLinkReport, moduleLinkContext } from '../apps/agent/module-link-context.ts';
import ts from 'typescript';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall } from '@earendil-works/pi-ai';

const sha = (s:string) => createHash('sha256').update(s).digest('hex');
const analyze = (main:string, provider:string, extra:Record<string,string>={}) =>
  analyzeModuleSnapshots('main.js',Object.entries({'main.js':main,'renderer.js':provider,...extra})
    .map(([path,text])=>({path,text,sha256:sha(text),bytes:Buffer.byteLength(text)})));
const main = `import {make} from './renderer.js';
let renderer=null,acc=0,last=0;
function boot(){renderer=make(canvas);}boot();
function frame(now){const dt=(now-last)/1000;last=now;acc+=dt;renderer.render(state,acc);}`;
const provider = `export function make(canvas){
  function render(state,dtMs){const dt=clamp(num(dtMs,16),0,200)/1000;return state.phase+dt;}
  return {render};
}`;
const evidence=(r:any)=>r.returnedMethodObservations?.[0]?.expressionEvidence;

test('factory method evidence preserves argument, accumulation and conversion source without units',()=>{
  const r=analyze(main,provider),e=evidence(r);
  assert(e,'original argument/expression evidence must exist');
  assert.equal(e.association,'lexical-source-occurrences-only');
  assert.deepEqual(e.arguments.map((a:any)=>a.expression),['state','acc']);
  const acc=e.arguments[1];
  assert(acc.bindings.some((b:any)=>b.name==='acc'&&b.kind==='initializer'&&b.expression==='0'));
  assert(acc.bindings.some((b:any)=>b.name==='acc'&&b.kind==='assignment'&&b.expression==='acc+=dt'));
  assert(acc.bindings.some((b:any)=>b.name==='dt'&&b.expression==='(now-last)/1000'));
  assert(e.parameterExpressions.some((p:any)=>p.parameterIndex===1&&
    p.expression==='clamp(num(dtMs,16),0,200)/1000'));
  assert(verifiedModuleLinkReport(r));assert.equal(r.executed,false);
  assert.equal(r.returnedMethodObservations![0].executionObserved,false);
  const shown=JSON.parse(moduleLinkContext('inspect_module_links',r,1580)!);
  assert(shown.moduleLinks.expressionEvidenceInArchive>0);
  assert.equal(shown.moduleLinks.returnedMethodObservations[0]?.expressionEvidence,undefined);
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);
});

test('named, namespace and reexported direct functions preserve the same expression sources',()=>{
  for(const caller of [
    `import {tick} from './renderer.js';const seconds=16/1000;tick(seconds);`,
    `import * as rd from './renderer.js';const seconds=16/1000;rd.tick(seconds);`,
    `async function f(){const rd=await import('./renderer.js');const seconds=16/1000;rd.tick(seconds);}`,
  ]){
    const r=analyze(caller,`export {tick} from './leaf.js';`,
      {'leaf.js':`export function tick(dtMs){return dtMs/1000;}`});
    const o:any=r.callObservations?.[0],e=o?.expressionEvidence;
    assert(e);assert.equal(o.providerPath,'leaf.js');assert.equal(o.modulePath,'renderer.js');
    assert.equal(e.arguments[0].bindings[0].expression,'16/1000');
    assert.equal(e.parameterExpressions[0].expression,'dtMs/1000');
    assert(verifiedModuleLinkReport(r));
  }
});

test('branch writes and closed-over lexical references are occurrences, shadows are separate',()=>{
  const r=analyze(`import {tick} from './renderer.js';let t=0;
if(flag)t=100;else t=200;function shadow(){const t=999;tick(t);}tick(t);`,
    `export function tick(dtMs){function inner(){return dtMs/1000;}function shadow(dtMs){return dtMs/7;}return inner();}`);
  const rows:any[]=r.callObservations??[];
  assert.equal(rows.length,2);
  assert.deepEqual(rows[0].expressionEvidence.arguments[0].bindings.map((b:any)=>b.expression),['999']);
  assert.deepEqual(rows[1].expressionEvidence.arguments[0].bindings.map((b:any)=>b.expression),['0','t=100','t=200']);
  assert.deepEqual(rows[0].expressionEvidence.parameterExpressions.map((p:any)=>p.expression),['dtMs/1000']);
  assert(rows.every(o=>o.expressionEvidence.association==='lexical-source-occurrences-only'));
});

test('value references exclude property keys, declaration names, types and simple assignment targets',()=>{
  const r=analyze(`import {tick} from './renderer.js';const t=99;const v={t:1};tick(v.t);tick(...args);`,
    `export function tick(dtMs){const o={dtMs:1};o.dtMs;dtMs=1;return 1;}`);
  const rows:any[]=r.callObservations??[];
  assert.deepEqual(rows[0].expressionEvidence.arguments[0].bindings,[]);
  assert.deepEqual(rows[0].expressionEvidence.parameterExpressions,[]);
  assert.equal(rows[1].hasSpreadArgument,true);
  assert.equal(rows[1].expressionEvidence.arguments[0].expression,'...args');
  const typed=analyzeModuleSnapshots('main.ts',Object.entries({
    'main.ts':`import {tick} from './renderer.ts';tick(5);`,
    'renderer.ts':`export function tick(dtMs:number){const o:typeof dtMs={dtMs:1} as any;return o;}`,
  }).map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)})));
  assert.deepEqual((typed.callObservations?.[0]as any).expressionEvidence.parameterExpressions,[]);
});

test('expressions are whole and bounded and missing text is explicitly counted',()=>{
  const r=analyze(`import {tick} from './renderer.js';let a=0;`+
    'a+=1;'.repeat(10)+`tick(a,2,3,4,5,${'1+'.repeat(100)}1);`,
    `export function tick(p){p/1;p/2;p/3;p/4;p/5;p/6;}`);
  const e:any=(r.callObservations?.[0]as any)?.expressionEvidence;assert(e);
  assert.equal(e.arguments.length,4);assert.equal(e.argumentsOmitted,2);
  assert.equal(e.arguments[0].bindings.length,4);assert(e.arguments[0].bindingsOmitted>=7);
  assert.equal(e.parameterExpressions.length,4);assert.equal(e.parameterExpressionsOmitted,2);
  assert(verifiedModuleLinkReport(r));
  const long=analyze(`import {tick} from './renderer.js';tick('${'x'.repeat(170)}');`,
    `export function tick(p){return '${'x'.repeat(160)}'+p;}`);
  const le:any=(long.callObservations?.[0]as any).expressionEvidence;
  assert.deepEqual(le.arguments,[]);assert.equal(le.argumentsOmitted,1);
  assert.deepEqual(le.parameterExpressions,[]);assert.equal(le.parameterExpressionsOmitted,1);
  const lots=analyze(`import {tick} from './renderer.js';`+'tick(1,2,3,4);'.repeat(40),
    `export function tick(p){return p/1000;}`);
  assert(Buffer.byteLength(JSON.stringify(lots))<=moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(lots));
});

test('unresolved imports and with scopes cannot fabricate expression provenance',()=>{
  for(const p of [`export const tick=other;`,`module.exports={tick(p){return p/1000;}};`,`export * from 'other';`])
    assert.deepEqual(analyze(`import {tick} from './renderer.js';tick(t);`,p).callObservations,undefined);
  const r=analyze(`import {tick} from './renderer.js';let t=0;with(other){t=999;}tick(t);`,
    `export function tick(p){with(other){p/3;}return p/1000;}`);
  const e:any=(r.callObservations?.[0]as any).expressionEvidence;
  assert.deepEqual(e.arguments[0].bindings.map((b:any)=>b.expression),['0']);
  assert.deepEqual(e.parameterExpressions.map((p:any)=>p.expression),['p/1000']);
});

test('nested evidence validates index, bounds, literal source association and legacy compatibility',()=>{
  const r=analyze(main,provider);assert(evidence(r));
  for(const mutate of [
    (e:any)=>{e.association='actual-values';},
    (e:any)=>{e.arguments[0].index=20;},
    (e:any)=>{e.arguments.push(e.arguments[0]);},
    (e:any)=>{e.arguments[0].expression='x'.repeat(161);},
    (e:any)=>{e.arguments[1].bindings[0].line=0;},
    (e:any)=>{e.arguments[1].bindings[0].kind='reaching-write';},
    (e:any)=>{e.parameterExpressions[0].parameterIndex=7;},
    (e:any)=>{e.parameterExpressionsOmitted=-1;},
  ]){
    const changed=structuredClone(r);mutate(evidence(changed));
    assert.equal(verifiedModuleLinkReport(changed),undefined);
  }
  const legacy=structuredClone(r);
  for(const row of [...legacy.callObservations??[],...legacy.returnedMethodObservations??[]])
    delete (row as any).expressionEvidence;
  assert(verifiedModuleLinkReport(legacy));
});

test('expression exhaustion withdraws optional evidence within the existing combined AST budget',()=>{
  const prefix=`import {tick} from './renderer.js';let a=0;a+=1;`+'tick(a);'.repeat(8);
  const provider=`export function tick(p){return p/1000;}`;
  const count=(text:string)=>{
    let n=0;const visit=(node:ts.Node)=>{n++;ts.forEachChild(node,visit);};
    visit(ts.createSourceFile('f.js',text,ts.ScriptTarget.ESNext,true));return n;
  };
  const zeros=Math.floor((moduleLinkLimits.nodes-count(prefix)-count(provider))/(count('0;')-count('')));
  const r=analyze(prefix+'0;'.repeat(zeros),provider);
  assert(r.issues.some(i=>i.reason==='expression_source_budget'));
  assert(r.callObservations?.length);assert(r.callObservations.every(o=>!o.expressionEvidence));
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
});

test('output ceiling removes expression groups with exact group omission count before legacy rows',()=>{
  const r=analyze(`import {tick} from './renderer.js';const a='${'x'.repeat(145)}';`+'tick(a,a,a,a);'.repeat(8),
    `export function tick(p){`+['1','2','3','4'].map(n=>`p+'${n.repeat(140)}';`).join('')+`}`);
  assert((r.expressionEvidenceOmitted??0)>0);
  assert.equal((r.callObservations??[]).filter(o=>o.expressionEvidence).length+r.expressionEvidenceOmitted!,8);
  assert.equal(r.callObservations?.length,8);
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);
});

test('expression archives and their explicit rereads retire on consumer, provider and reexport mutations',async()=>{
  const root=await mkdtemp('/tmp/lm-expression-context-'),store=new Store(join(root,'db'));
  try{
    const archive=new ToolContextArchive(store),messages:AgentMessage[]=[];
    const scope={ownerId:'owner',projectId:'project',sessionId:'session',runId:'run'};
    const r=analyze(main,`export {make} from './leaf.js';`,{'leaf.js':provider});
    assert(evidence(r));const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
    let ref='';
    for(const [id,name,args,value]of [
      ['expressions','inspect_module_links',{path:'main.js'},r],
      ['reread','read_tool_result',{},{}],
    ]as const){
      const call:ToolCall={type:'toolCall',id,name,arguments:name==='read_tool_result'?{ref,view:'result',limit:4000}:args};
      messages.push({role:'assistant',api:'openai-completions',provider:'fixture',model:'fixture',
        timestamp:1000,content:[call],stopReason:'toolUse',usage});
      const detail=archive.save(scope,call,{content:[{type:'text',text:JSON.stringify(value)}],details:{}},false,
        '2026-11-15T00:00:00.000Z');if(!ref)ref=detail.id;
      messages.push({role:'toolResult',toolCallId:id,toolName:name,timestamp:1001,...archive.result(detail),isError:false});
    }
    const ids=(versions:Map<string,string>)=>archive.normalize(structuredClone(messages),scope,undefined,
      {purpose:'main',fileVersions:versions}).flatMap(m=>m.role==='toolResult'?[m.toolCallId]:[]);
    const versions=new Map(r.files.map(f=>[f.path,f.sha256]));
    assert.deepEqual(ids(versions),['expressions','reread']);
    for(const path of ['main.js','renderer.js','leaf.js']){
      const changed=new Map(versions);changed.set(path,'0'.repeat(64));assert.deepEqual(ids(changed),[]);
    }
    assert(archive.find(scope.ownerId,scope.projectId,ref).summary.includes('expressionEvidenceInArchive'));
  }finally{store.close();await rm(root,{recursive:true,force:true});}
});
