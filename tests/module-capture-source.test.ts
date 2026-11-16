import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import {analyzeModuleSnapshots,moduleLinkLimits} from '../apps/agent/module-link-analysis.ts';
import {verifiedModuleLinkReport,moduleLinkContext} from '../apps/agent/module-link-context.ts';

const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const main=`import {make} from './provider.js';make(options);`;
const files=(provider:string,entry=main)=>Object.entries({'main.js':entry,'provider.js':provider})
  .map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)}));
const analyze=(provider:string,entry=main)=>analyzeModuleSnapshots('main.js',files(provider,entry));
const binding=(r:ReturnType<typeof analyze>)=>r.callObservations?.[0]?.bindingEvidence?.bindings[0];
const captures=(r:ReturnType<typeof analyze>)=>binding(r)?.capturedReads;
const at=(row:{line:number;column:number},source:string,value:string)=>{
  const start=source.split('\n').slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1;
  assert.equal(source.slice(start,start+value.length),value);
};
const provider=`export function make(options){
const assets=options.assets||fallback();
function draw(ctx){return assets.draw(ctx);}
return {render(ctx){return draw(ctx);}};
}`;

test('factory binding and one nested function captured reads retain original lexical positions',()=>{
  const r=analyze(provider),b=binding(r),c=captures(r);assert(b&&c);
  assert.equal(b.expression,'options.assets||fallback()');assert.deepEqual(b.reads,[]);
  assert.equal(c.association,'nested-function-binding-source-only');
  assert.equal(c.scope,'one lexical function boundary; literal property reads');
  assert.equal(c.reads.length,1);assert.equal(c.reads[0].expression,'assets.draw');
  assert.deepEqual(c.reads[0].path,['draw']);assert.deepEqual(c.reads[0].parameters,['ctx']);
  at(c.reads[0],provider,'assets.draw');
  at({line:c.reads[0].functionLine,column:c.reads[0].functionColumn},provider,'function draw(ctx)');
  assert.equal(r.callObservations![0].executionObserved,false);assert.equal(r.callObservations![0].acceptance,false);
  assert(verifiedModuleLinkReport(r));
  const shown=JSON.parse(moduleLinkContext('inspect_module_links',r,1580)!);
  assert.equal(shown.moduleLinks.capturedBindingGroupsInArchive,1);
  assert(shown.moduleLinks.callObservations.every((r:any)=>!r.bindingEvidence));
});

test('arrows, function expressions and object methods are captured source without invocation inference',()=>{
  const p=`export function make(options){const assets=options.assets;
const unused=()=>assets.a;const f=function(x){return assets.b;};
return {draw(){return assets.c;}};}`;
  const c=captures(analyze(p));assert(c);
  assert.deepEqual(c.reads.map(r=>r.path),[['a'],['b'],['c']]);
  assert.deepEqual(c.reads.map(r=>r.parameters),[[],['x'],[]]);
});

test('same-function reads remain separate and shadowed, two-boundary and predeclaration captures stay unsupported',()=>{
  const p=`export function make(options){function earlier(){return assets.before;}
const assets=options.assets;assets.local;
function outer(){function deeper(){return assets.deep;}return deeper;}
function shadow(assets){return assets.fake;}
const good=()=>assets.actual;return good;}`;
  const r=analyze(p);assert.deepEqual(binding(r)?.reads.map(r=>r.path),[['local']]);
  assert.deepEqual(captures(r)?.reads.map(r=>r.path),[['actual']]);
  for(const p of [
    `export function make(o){let assets=o.assets;const f=()=>assets.draw;return f;}`,
    `export function make(o){const {assets}=o;const f=()=>assets.draw;return f;}`,
    `export function make(o){const assets=o.assets;function f(){function g(){return assets.draw;}return g;}return f;}`,
    `export function make(o){const f=()=>assets.draw;const assets=o.assets;return f;}`,
  ])assert.equal(captures(analyze(p)),undefined,p);
});

test('bounded source-linked capture reservations preserve earlier dependencies and declaration order',()=>{
  const r=analyze(`export function make(o){const canvas=o.canvas;const ctx=canvas.ctx;
const width=o.width;const height=o.height;const base=o.assets;const assets=base;
function draw(){return assets.draw;}return draw;}`);
  const e=r.callObservations![0].bindingEvidence!;assert(e);
  assert.deepEqual(e.bindings.map(b=>b.name),['canvas','ctx','base','assets']);
  assert.equal(e.bindingsOmitted,2);
  assert.equal(e.bindings[3].references[0].bindingIndex,2);
  assert.equal(e.bindings[3].capturedReads?.reads[0].expression,'assets.draw');
  assert(verifiedModuleLinkReport(r));
});

test('maximal literal reads, conditional branches and captured for-of source do not imply resource identity',()=>{
  const p=`export function make(o){const assets=o.assets;
function unused(){if(false)return [assets.a.b,assets['stats'][\`hp\`],assets.parts[i].x,assets?.optional?.draw];}
const units=o.units;for(const unit of units){const cb=()=>unit.image;}return unused;}`;
  const r=analyze(p),c=captures(r);assert(c);
  assert.deepEqual(c.reads.map(r=>r.path),[['a','b'],['stats','hp'],['parts'],['optional','draw']]);
  const e=r.callObservations![0].bindingEvidence!;
  assert.equal(e.bindings[2].kind,'for-of');
  assert.equal(e.bindings[2].capturedReads?.reads[0].expression,'unit.image');
  assert.deepEqual(r.diagnostics,[]);assert.equal(r.executed,false);assert(verifiedModuleLinkReport(r));
});

test('writes, updates, deletes, types and with do not become captured literal reads',()=>{
  const p=`export function make(o){const assets=o.assets;
function draw(){assets.a=1;assets.b++;delete assets.c;with(other){assets.d;}
return assets.good;}return draw;}`;
  const c=captures(analyze(p));assert.deepEqual(c?.reads.map(r=>r.path),[['good']]);
  const typed=analyzeModuleSnapshots('main.ts',[
    ['main.ts','import {make} from "./provider.ts";make({});'],
    ['provider.ts','export function make(o:any){const assets=o.assets;function f(){type T=typeof assets;return assets.draw;}return f;}'],
  ].map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)})));
  assert.deepEqual(captures(typed)?.reads.map(r=>r.path),[['draw']]);
});

test('read, path, parameter and whole-expression limits retain explicit captured omissions',()=>{
  const p=`export function make(o){const assets=o.assets;
function draw(){${Array.from({length:7},(_,i)=>`assets.p${i};`).join('')}
assets.a.b.c.d;assets["${'x'.repeat(150)}"];return 0;}
function wide(${Array.from({length:9},(_,i)=>'p'+i).join(',')}){return assets.wide;}
return draw;}`;
  const c=captures(analyze(p));assert(c);assert.equal(c.reads.length,4);assert.equal(c.readsOmitted,6);
  const only=captures(analyze(`export function make(o){const assets=o.assets;
function draw(){return assets["${'x'.repeat(170)}"];}return draw;}`));
  assert(only);assert.equal(only.reads.length,0);assert.equal(only.readsOmitted,1);
  assert(verifiedModuleLinkReport(analyze(p)));
});

test('strict captured validation rejects invented semantics, duplicate positions and inconsistent function headers',()=>{
  const r=analyze(provider);assert(captures(r));
  for(const mutate of [
    (c:any)=>{c.association='runtime-asset-identity';},
    (c:any)=>{c.scope='any closure';},
    (c:any)=>{c.reads[0].functionLine=0;},
    (c:any)=>{c.reads[0].executionObserved=true;},
    (c:any)=>{c.reads[0].parameters=Array(9).fill('p');},
    (c:any)=>{c.reads.push(c.reads[0]);},
    (c:any)=>{c.reads[0].expression='x'.repeat(161);},
    (c:any)=>{c.reads=[];c.readsOmitted=0;},
    (c:any)=>{const next=structuredClone(c.reads[0]);next.column++;next.parameters=['other'];c.reads.push(next);},
  ]){
    const altered=structuredClone(r);mutate(captures(altered));assert.equal(verifiedModuleLinkReport(altered),undefined);
  }
  const legacy=structuredClone(r);delete binding(legacy)!.capturedReads;assert(verifiedModuleLinkReport(legacy));
});

test('capture association work uses the same combined budget and drops whole binding groups at output ceiling',()=>{
  const p=`export function make(o){const assets=o.assets;function draw(){return assets.draw;}return draw;}`;
  const count=(text:string)=>{
    let n=0;const visit=(node:ts.Node)=>{n++;ts.forEachChild(node,visit);};
    visit(ts.createSourceFile('f.js',text,ts.ScriptTarget.ESNext,true));return n;
  };
  const max=Math.floor((moduleLinkLimits.nodes-count(main)-count(p))/2);
  let exhausted:ReturnType<typeof analyze>|undefined;
  for(let margin=1;margin<32&&!exhausted;margin++){
    const r=analyze(p,main+'0;'.repeat(max-margin));
    if(r.issues.some(i=>i.reason==='module_binding_source_budget'))exhausted=r;
  }
  assert(exhausted);assert.equal(binding(exhausted),undefined);assert(exhausted.callObservations?.[0]);
  assert(verifiedModuleLinkReport(exhausted));
  const many=analyze(`export function make(o){
${Array.from({length:4},(_,i)=>`const a${i}=o.assets;`).join('')}
function draw(){${Array.from({length:4},(_,b)=>Array.from({length:4},(_,i)=>
    `a${b}["${'x'.repeat(95)+i}"];`).join('')).join('')}return draw;}}`,
    `import {make} from './provider.js';${'make(options);'.repeat(8)}`);
  assert((many.bindingEvidenceOmitted??0)>0);
  assert(Buffer.byteLength(JSON.stringify(many))<=moduleLinkLimits.outputBytes);
  assert(verifiedModuleLinkReport(many));
});
