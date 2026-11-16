import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import {analyzeModuleSnapshots,moduleLinkLimits} from '../apps/agent/module-link-analysis.ts';
import {verifiedModuleLinkReport,moduleLinkContext} from '../apps/agent/module-link-context.ts';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {Store} from '../packages/shared/store.ts';
import {ToolContextArchive} from '../apps/agent/tool-context.ts';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import type {ToolCall} from '@earendil-works/pi-ai';

const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const analyze=(main:string,provider:string,extra:Record<string,string>={})=>
  analyzeModuleSnapshots('main.js',Object.entries({'main.js':main,'producer.js':provider,...extra})
    .map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)})));
const evidence=(r:any)=>r.callObservations?.find((o:any)=>o.requested==='createState')?.objectEvidence;
const provider=`export function createState(){
const state={phase:'ready',battle:{allies:[],enemies:[]},cards:[],score:0};
resetEntities(state);return state;}`;
const main=`import {createState} from './producer.js';const state=createState();`;
const at=(row:any,source:string,value:string)=>{
  const lines=source.split('\n'),start=lines.slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1;
  assert.equal(source.slice(start,start+value.length),value);
};

test('local const returned state and nested literal members preserve original source only',()=>{
  const r=analyze(main,provider),e=evidence(r);assert(e,'returned object evidence must exist');
  assert.equal(e.association,'literal-return-source-occurrences-only');
  assert.equal(e.returns.length,1);const root=e.returns[0];
  assert.equal(root.binding.name,'state');at(root,provider,'state');at(root.binding,provider,'state');
  assert.deepEqual(root.objects.map((o:any)=>o.path),[[],['battle']]);
  assert.deepEqual(root.objects[0].members.map((m:any)=>m.name),['phase','battle','cards','score']);
  assert.deepEqual(root.objects[1].members.map((m:any)=>m.name),['allies','enemies']);
  for(const o of root.objects)for(const m of o.members){
    at(m,provider,m.name);if(m.value)at(m.value,provider,m.value.expression);
  }
  assert.equal(root.objects[0].members[0].value.expression,"'ready'");
  assert.equal(r.callObservations![0].executionObserved,false);
  assert.equal(r.callObservations![0].acceptance,false);assert.deepEqual(r.diagnostics,[]);
  assert(verifiedModuleLinkReport(r));
  const shown=JSON.parse(moduleLinkContext('inspect_module_links',r,1580)!);
  assert(shown.moduleLinks.objectEvidenceInArchive>0);
  assert(shown.moduleLinks.callObservations.every((o:any)=>!o.objectEvidence));
});

test('direct literals, default/reexport functions and returned methods carry object source',()=>{
  for(const p of [
    `export function createState(){return {allies:[]};}`,
    `export const createState=()=>({allies:[]});`,
    `export default function(){const state={allies:[]};return state;}`,
  ]){
    const caller=p.includes('default')?`import createState from './producer.js';createState();`:main;
    const r=analyze(caller,p);assert(r.callObservations?.[0].objectEvidence);
    assert(verifiedModuleLinkReport(r));
  }
  const r=analyze(`import {createState} from './producer.js';const p=createState();p.snapshot();`,
    `export {createState} from './leaf.js';`,{
      'leaf.js':`export function createState(){return {snapshot(){const state={allies:[]};return state;}};}`,
    });
  assert.equal(r.callObservations![0].providerPath,'leaf.js');assert(evidence(r));
  assert(r.returnedMethodObservations?.[0].objectEvidence);assert(verifiedModuleLinkReport(r));
});

test('guards, closure shadows and mutations remain source occurrences without choosing a runtime return',()=>{
  const p=`export function createState(flag){const state={allies:[]};
function inner(){const state={fake:1};return state;}state.extra=1;
if(flag)return {fallback:true};return state;}`;
  const e=evidence(analyze(main,p));assert(e);
  assert.equal(e.returns.length,2);
  assert.deepEqual(e.returns.map((r:any)=>r.objects[0].members.map((m:any)=>m.name)),
    [['fallback'],['allies']]);
  assert.equal(e.returnsOmitted,0);
});

test('mutable, aliased, external, async, generator and with returns never fabricate a state shape',()=>{
  for(const p of [
    `export function createState(){let state={allies:[]};return state;}`,
    `export function createState(){const state={allies:[]},alias=state;return alias;}`,
    `const state={allies:[]};export function createState(){return state;}`,
    `export function createState(){return other();}`,
    `export async function createState(){return {allies:[]};}`,
    `export function* createState(){return {allies:[]};}`,
    `export function createState(){with(other){return {allies:[]};}}`,
    `export const createState=other;`,
  ])assert.equal(evidence(analyze(main,p)),undefined,p);
});

test('spread and computed keys stay omitted; duplicates and accessors are lexical members',()=>{
  const p=`export function createState(){return {
allies:[],...other,[key]:1,allies:later,get enemies(){return [];},set score(v){},cards};}`;
  const r=analyze(main,p),e=evidence(r);assert(e);
  const o=e.returns[0].objects[0];assert.equal(o.membersOmitted,2);
  assert.deepEqual(o.members.map((m:any)=>[m.name,m.kind]),[
    ['allies','property'],['allies','property'],['enemies','getter'],['score','setter'],['cards','shorthand'],
  ]);
  assert.equal(o.members[1].value.expression,'later');assert(verifiedModuleLinkReport(r));
});

test('return, object, depth, member and whole value bounds have explicit source omissions',()=>{
  const p=`export function createState(){
${Array.from({length:6},(_,i)=>`if(f${i})return {root:{a:{b:{c:1}}},x:{},y:{},z:{}};`).join('\n')}
}`;
  const r=analyze(main,p),e=evidence(r);assert(e);
  assert.equal(e.returns.length,4);assert.equal(e.returnsOmitted,2);
  assert(e.returns.every((r:any)=>r.objects.length<=4&&r.objectsOmitted>0));
  assert(e.returns.every((r:any)=>r.objects.every((o:any)=>o.path.length<=2&&o.members.length<=32)));
  assert(verifiedModuleLinkReport(r));
  const many=evidence(analyze(main,
    `export function createState(){return {${Array.from({length:40},(_,n)=>`p${n}:0`).join(',')}};}`));
  assert.equal(many.returns[0].objects[0].members.length,32);
  assert.equal(many.returns[0].objects[0].membersOmitted,8);
  const long=evidence(analyze(main,`export function createState(){return {long:'${'x'.repeat(180)}'};}`));
  assert.equal(long.returns[0].objects[0].members[0].value,undefined);
  assert.equal(long.returns[0].objects[0].members[0].valueOmitted,true);
});

test('nested evidence validation rejects invented associations, inconsistent paths and source claims',()=>{
  const r=analyze(main,provider);assert(evidence(r));
  for(const mutate of [
    (e:any)=>{e.association='runtime-shape';},
    (e:any)=>{e.returns[0].line=0;},
    (e:any)=>{e.returns[0].binding.name='';},
    (e:any)=>{e.returns[0].objects[0].path=['invented'];},
    (e:any)=>{e.returns[0].objects[1].path=['missing'];},
    (e:any)=>{e.returns[0].objects.push(e.returns[0].objects[0]);},
    (e:any)=>{e.returns[0].objects[0].members[0].value.expression='x'.repeat(161);},
    (e:any)=>{e.returns[0].objects[0].members[0].kind='required-field';},
    (e:any)=>{e.returnsOmitted=-1;},
  ]){
    const altered=structuredClone(r);mutate(evidence(altered));
    assert.equal(verifiedModuleLinkReport(altered),undefined);
  }
  const legacy=structuredClone(r);delete legacy.callObservations![0].objectEvidence;
  assert(verifiedModuleLinkReport(legacy));
});

test('object association exhaustion withdraws new groups within the existing combined AST ceiling',()=>{
  const caller=main+'createState();'.repeat(7);
  const count=(text:string)=>{
    let n=0;const visit=(node:ts.Node)=>{n++;ts.forEachChild(node,visit);};
    visit(ts.createSourceFile('f.js',text,ts.ScriptTarget.ESNext,true));return n;
  };
  const zeros=Math.floor((moduleLinkLimits.nodes-count(caller)-count(provider))/(count('0;')-count('')));
  const r=analyze(caller+'0;'.repeat(zeros),provider);
  assert(r.issues.some(i=>i.reason==='module_object_source_budget'));
  assert(r.callObservations?.length);assert(r.callObservations.every(o=>!o.objectEvidence));
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
});

test('existing output ceiling removes whole optional object groups before legacy rows',()=>{
  const p=`export function createState(){return {${Array.from({length:32},(_,i)=>`p${i}:'${'x'.repeat(145)}'`).join(',')}};}`;
  const r=analyze(main+'createState();'.repeat(7),p);
  assert((r.objectEvidenceOmitted??0)>0);
  assert.equal(r.callObservations!.filter(o=>o.objectEvidence).length+r.objectEvidenceOmitted!,8);
  assert.equal(r.callObservations?.length,8);assert.equal(r.complete,false);
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);assert(verifiedModuleLinkReport(r));
});

test('producer, reexport and consumer mutations retire object inspection and both original archive pages',async()=>{
  const root=await mkdtemp('/tmp/lm-object-context-'),store=new Store(join(root,'db'));
  try{
    const archive=new ToolContextArchive(store),messages:AgentMessage[]=[];
    const scope={ownerId:'owner',projectId:'project',sessionId:'session',runId:'run'};
    const r=analyze(main,`export {createState} from './leaf.js';`,{'leaf.js':provider});assert(evidence(r));
    const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
    let ref='';
    for(const [id,name,args]of [
      ['objects','inspect_module_links',{path:'main.js'}],
      ['page','read_tool_result',{}],['tail','read_tool_result',{}],
    ]as const){
      const call:ToolCall={type:'toolCall',id,name,
        arguments:name==='read_tool_result'?{ref,view:'result',offset:id==='tail'?4000:0,limit:4000}:args};
      messages.push({role:'assistant',api:'openai-completions',provider:'fixture',model:'fixture',
        timestamp:1000,content:[call],stopReason:'toolUse',usage});
      const detail=archive.save(scope,call,{content:[{type:'text',text:JSON.stringify(name==='inspect_module_links'?r:{})}],
        details:{}},false,'2026-11-15T00:00:00.000Z');
      if(!ref)ref=detail.id;
      messages.push({role:'toolResult',toolCallId:id,toolName:name,timestamp:1001,
        ...archive.result(detail),isError:false});
    }
    const ids=(versions:Map<string,string>)=>archive.normalize(structuredClone(messages),scope,undefined,
      {purpose:'main',fileVersions:versions}).flatMap(m=>m.role==='toolResult'?[m.toolCallId]:[]);
    const versions=new Map(r.files.map(f=>[f.path,f.sha256]));
    assert.deepEqual(ids(versions),['objects','page','tail']);
    for(const path of ['main.js','producer.js','leaf.js']){
      const changed=new Map(versions);changed.set(path,'0'.repeat(64));assert.deepEqual(ids(changed),[]);
    }
    assert(archive.find(scope.ownerId,scope.projectId,ref).summary.includes('objectEvidenceInArchive'));
  }finally{store.close();await rm(root,{recursive:true,force:true});}
});
