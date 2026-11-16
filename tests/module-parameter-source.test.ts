import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import {analyzeModuleSnapshots,moduleLinkLimits} from '../apps/agent/module-link-analysis.ts';
import {verifiedModuleLinkReport,moduleLinkContext} from '../apps/agent/module-link-context.ts';

const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const analyze=(provider:string,main=`import {render} from './provider.js';render(state);`,extra:Record<string,string>={})=>
  analyzeModuleSnapshots('main.js',Object.entries({'main.js':main,'provider.js':provider,...extra})
    .map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)})));
const evidence=(r:any)=>r.callObservations?.[0]?.parameterEvidence;
const provider=`export function render(state){if(state.phase==='battle')return battle(ctx,state);return 0;}
function battle(ctx,scene){return read(scene.battle);}
const read=(group)=>group['friends']?.length||0;`;
const at=(row:any,source:string,value:string)=>{
  const start=source.split('\n').slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1;
  assert.equal(source.slice(start,start+value.length),value);
};

test('a local two-hop chain preserves changed parameter indices and literal subpaths',()=>{
  const r=analyze(provider),e=evidence(r);assert(e);
  assert.deepEqual(e.reads.map((p:any)=>p.path),[['phase']]);
  assert.equal(e.calls.length,2);const [first,second]=e.calls;
  assert.equal(first.requested,'battle');assert.equal(first.sourceParameterIndex,0);
  assert.equal(first.targetParameterIndex,1);assert.deepEqual(first.sourcePath,[]);
  assert.equal(first.parentCallIndex,undefined);assert.equal(first.argument.expression,'state');
  assert.equal(second.requested,'read');assert.equal(second.sourceParameterIndex,1);
  assert.equal(second.targetParameterIndex,0);assert.deepEqual(second.sourcePath,['battle']);
  assert.equal(second.parentCallIndex,0);assert.deepEqual(second.reads[0].path,['friends','length']);
  assert.equal(second.reads[0].expression,"group['friends']?.length");
  for(const call of e.calls){at(call,provider,call.requested);at(call.argument,provider,call.argument.expression);
    for(const p of call.reads)at(p,provider,p.expression);}
  for(const p of e.reads)at(p,provider,p.expression);
  assert.equal(r.executed,false);assert.equal(r.callObservations![0].executionObserved,false);
  assert.deepEqual(r.diagnostics,[]);assert(verifiedModuleLinkReport(r));
  const compact=JSON.parse(moduleLinkContext('inspect_module_links',r,1580)!);
  assert(compact.moduleLinks.parameterEvidenceInArchive>0);
  assert(compact.moduleLinks.callObservations.every((o:any)=>!o.parameterEvidence));
});

test('returned methods and authenticated reexports retain same-file helper source',()=>{
  const r=analyze(`export {make} from './leaf.js';`,
    `import {make} from './provider.js';const renderer=make();renderer.render(state);`,{
      'leaf.js':`export function make(){function helper(x){return x.stats.score;}
return {render(s){return helper(s);}};}`,
    });
  const row=r.returnedMethodObservations?.[0];assert(row?.parameterEvidence);
  assert.equal(row.providerPath,'leaf.js');assert.equal(row.parameterEvidence.calls[0].requested,'helper');
  assert.deepEqual(row.parameterEvidence.calls[0].reads[0].path,['stats','score']);
  assert(verifiedModuleLinkReport(r));
});

test('multiple argument mappings remain distinct source occurrences, including guards and async helpers',()=>{
  const p=`export function render(s,t){if(false)consume(s,t);return 0;}
async function consume(a,b){return [a.units,b.clock];}`;
  const e=evidence(analyze(p));assert(e);assert.equal(e.calls.length,2);
  assert.deepEqual(e.calls.map((c:any)=>[c.sourceParameterIndex,c.targetParameterIndex]),[[0,0],[1,1]]);
  assert.deepEqual(e.calls.map((c:any)=>c.reads[0].path),[['units'],['clock']]);
  assert(verifiedModuleLinkReport(analyze(p)));
});

test('shadowed parameters and captured closures never invent a root-to-helper path',()=>{
  const p=`export function render(s){function unused(s){return s.fake;}
const callback=()=>s.captured;{const s=other;helper(s);}return s.actual;}
function helper(t){return t.alias;}`;
  const e=evidence(analyze(p));assert(e);assert.deepEqual(e.reads.map((r:any)=>r.path),[['actual']]);
  assert.deepEqual(e.calls,[]);
});

test('aliases, mutable helpers, methods, callbacks, imports and calculated arguments remain unsupported',()=>{
  for(const body of [
    `const alias=s;helper(alias);`, `const alias=helper;alias(s);`, `obj.helper(s);`,
    `helper.call(null,s);`,`helper(s[key]);`,`helper({...s});`,`helper(s||other);`,`schedule(()=>helper(s));`,
    `let mutable=x=>x.hp;mutable(s);`,
  ]){
    const r=analyze(`export function render(s){${body}}function helper(t){return t.hp;}`);
    assert.deepEqual(evidence(r)?.calls??[],[],body);
  }
  const r=analyze(`import {helper} from './leaf.js';export function render(s){helper(s);}`,
    undefined,{'leaf.js':`export function helper(t){return t.hp;}`});
  assert.deepEqual(evidence(r)?.calls??[],[]);
});

test('spread, rest and destructured parameters do not map shifted or transformed arguments',()=>{
  for(const p of [
    `export function render(s){helper(...xs,s);}function helper(a,b){return b.hp;}`,
    `export function render(s){helper(s);}function helper(...args){return args.hp;}`,
    `export function render({s}){helper(s);}function helper(x){return x.hp;}`,
    `export function render(s){helper(s);}function helper({x}){return x.hp;}`,
  ])assert.deepEqual(evidence(analyze(p))?.calls??[],[]);
});

test('maximal paths preserve literal reads; dynamic indices keep only visible literal prefixes',()=>{
  const p=`export function render(s){return [s.a.b.c,s['d'][\`e\`],s.units[i].hp,s?.stats?.score];}`;
  const e=evidence(analyze(p));assert(e);
  assert.deepEqual(e.reads.map((p:any)=>p.path),[['a','b','c'],['d','e'],['units'],['stats','score']]);
  assert(verifiedModuleLinkReport(analyze(p)));
});

test('plain write, update and delete targets are omitted even through source wrappers',()=>{
  const p=`export function render(s){s.a.b=1;(s.c)++;delete s.d;s.e+=2;return s.actual;}`;
  const e=evidence(analyze(p));assert(e);assert.deepEqual(e.reads.map((r:any)=>r.path),[['actual']]);
  const withReport=analyze(`export function render(s){with(obj){helper(s);return s.fake;}}
function helper(t){return t.hp;}`);
  assert.equal(evidence(withReport),undefined);
});

test('call hops, recursion, helper read counts and whole expression length have explicit omissions',()=>{
  const p=`export function render(s){return a(s);}
function a(x){return b(x);}function b(x){return c(x);}function c(x){return d(x);}
function d(x){return x.hp;}`;
  const e=evidence(analyze(p));assert.equal(e.calls.length,3);assert.equal(e.callsOmitted,1);
  assert(verifiedModuleLinkReport(analyze(p)));
  const cycle=evidence(analyze(`export function render(s){return helper(s);}function helper(x){return render(x);}`));
  assert.equal(cycle.calls.length,1);assert.equal(cycle.callsOmitted,1);
  const many=evidence(analyze(`export function render(s){${'helper(s);'.repeat(11)}}
function helper(x){return [${Array.from({length:11},(_,i)=>`x.p${i}`).join(',')}];}`));
  assert.equal(many.calls.length,8);assert.equal(many.callsOmitted,3);
  assert(many.calls.every((c:any)=>c.reads.length===8&&c.readsOmitted===3));
  const long=evidence(analyze(`export function render(s){return [s.a.b.c.d,s['${'x'.repeat(101)}']];}`));
  assert.equal(long.reads.length,0);assert.equal(long.readsOmitted,2);
});

test('strict validation rejects false source claims, indices, parent cycles and duplicate edges',()=>{
  const r=analyze(provider);assert(evidence(r));
  for(const mutate of [
    (e:any)=>{e.association='runtime-dataflow';},
    (e:any)=>{e.reads[0].parameterIndex=7;},
    (e:any)=>{e.reads[0].path=[];},
    (e:any)=>{e.calls[0].sourceParameterIndex=7;},
    (e:any)=>{e.calls[0].targetParameterIndex=7;},
    (e:any)=>{e.calls[1].sourceParameterIndex=0;},
    (e:any)=>{e.calls[1].parentCallIndex=1;},
    (e:any)=>{e.calls[1].reads[0].parameterIndex=1;},
    (e:any)=>{e.calls[1].argument.expression='x'.repeat(161);},
    (e:any)=>{e.calls.push(e.calls[0]);},
    (e:any)=>{e.calls[0].line=0;},
  ]){
    const altered=structuredClone(r);mutate(evidence(altered));assert.equal(verifiedModuleLinkReport(altered),undefined);
  }
  const legacy=structuredClone(r);delete legacy.callObservations![0].parameterEvidence;
  assert(verifiedModuleLinkReport(legacy));
});

test('association exhaustion withdraws the optional group within the combined AST ceiling',()=>{
  const main=`import {render} from './provider.js';${'render();'.repeat(8)}`;
  const p=`export function render(s){return helper(s);}function helper(x){return x.hp;}`;
  const count=(text:string)=>{
    let n=0;const visit=(node:ts.Node)=>{n++;ts.forEachChild(node,visit);};
    visit(ts.createSourceFile('f.js',text,ts.ScriptTarget.ESNext,true));return n;
  };
  const zeros=Math.floor((moduleLinkLimits.nodes-count(main)-count(p)-20)/(count('0;')-count('')));
  const r=analyze(p,main+'0;'.repeat(zeros));
  assert(r.issues.some(i=>i.reason==='module_parameter_source_budget'));
  assert.equal(r.callObservations?.length,8);assert(r.callObservations.every(o=>!o.parameterEvidence));
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
});

test('the original result ceiling drops whole parameter groups and reports the omission count',()=>{
  const p=`export function render(s){${'helper(s);'.repeat(8)}}
function helper(x){return [${Array.from({length:8},(_,i)=>`x['${'p'.repeat(96)+i}']`).join(',')}];}`;
  const r=analyze(p,`import {render} from './provider.js';${'render(state);'.repeat(8)}`);
  assert((r.parameterEvidenceOmitted??0)>0);assert.equal(r.callObservations?.length,8);
  assert.equal(r.callObservations!.filter(o=>o.parameterEvidence).length+r.parameterEvidenceOmitted!,8);
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
});

test('an exact entry call focus retains selected source evidence without changing link checks or snapshots',()=>{
  const main=`import {render} from './provider.js';${'render(state);'.repeat(12)}`;
  const p=provider+`\nexport const other=1;`;
  const files=Object.entries({'main.js':main,'provider.js':p})
    .map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)}));
  const ordinary=analyzeModuleSnapshots('main.js',files);
  const focus={line:1,column:main.lastIndexOf('render(state)')+1};
  const focused=analyzeModuleSnapshots('main.js',files,[],[],focus);
  assert.deepEqual(focused.sourceObservationFocus,focus);assert.equal(focused.callObservations?.length,1);
  assert.equal(focused.callObservations[0].column,focus.column);assert(focused.callObservations[0].parameterEvidence);
  assert.deepEqual(focused.files,ordinary.files);assert.deepEqual(focused.diagnostics,ordinary.diagnostics);
  assert.equal(focused.checkedBindings,ordinary.checkedBindings);assert.equal(focused.staticLinks,ordinary.staticLinks);
  assert.equal(focused.sourceSnapshotSha256,ordinary.sourceSnapshotSha256);assert(verifiedModuleLinkReport(focused));
  const altered=structuredClone(focused);altered.sourceObservationFocus!.column++;
  assert.equal(verifiedModuleLinkReport(altered),undefined);
  const missed=analyzeModuleSnapshots('main.js',files,[],[],{line:2,column:1});
  assert.equal(missed.callObservations,undefined);
  assert(missed.issues.some(i=>i.reason==='source_observation_focus_not_matched'));assert.equal(missed.status,'unknown');
  assert(verifiedModuleLinkReport(missed));
  assert.throws(()=>analyzeModuleSnapshots('main.js',files,[],[],{line:0,column:1}));
});
