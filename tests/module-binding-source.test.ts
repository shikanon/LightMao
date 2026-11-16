import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import ts from 'typescript';
import {analyzeModuleSnapshots,moduleLinkLimits} from '../apps/agent/module-link-analysis.ts';
import {verifiedModuleLinkReport,moduleLinkContext} from '../apps/agent/module-link-context.ts';

const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const main=`import {render} from './provider.js';render(state);`;
const files=(provider:string,entry=main)=>Object.entries({'main.js':entry,'provider.js':provider})
  .map(([path,text])=>({path,text,bytes:Buffer.byteLength(text),sha256:sha(text)}));
const analyze=(provider:string,entry=main)=>analyzeModuleSnapshots('main.js',files(provider,entry));
const evidence=(r:ReturnType<typeof analyze>)=>r.callObservations?.[0]?.bindingEvidence;
const at=(row:{line:number;column:number},source:string,value:string)=>{
  const start=source.split('\n').slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1;
  assert.equal(source.slice(start,start+value.length),value);
};
const provider=`export function render(s){
const units=Array.isArray(s.units)?s.units:[];
for(const unit of units){if(unit.alive)draw(ctx,unit);}
}
function draw(unused,entity){return entity.health;}`;

test('conditional initializers, for-of references and direct helper arguments remain original source occurrences',()=>{
  const r=analyze(provider),e=evidence(r);assert(e);assert.equal(e.bindings.length,2);
  const [units,unit]=e.bindings;
  assert.equal(units.expression,'Array.isArray(s.units)?s.units:[]');
  assert.deepEqual(units.references.map(r=>r.parameterIndex),[0,0]);
  assert.equal(unit.kind,'for-of');assert.equal(unit.expression,'units');
  assert.equal(unit.references[0].bindingIndex,0);assert.equal(unit.references[0].parameterIndex,undefined);
  assert.deepEqual(unit.reads.map(r=>r.path),[['alive']]);
  const call=e.calls[0];assert.equal(call.requested,'draw');assert.equal(call.bindingIndex,1);
  assert.equal(call.targetParameterIndex,1);assert.equal(call.argument.expression,'unit');
  assert.deepEqual(call.reads.map(r=>r.path),[['health']]);
  for(const b of e.bindings){at(b,provider,b.expression);
    at({line:b.declarationLine,column:b.declarationColumn},provider,b.name);
    for(const ref of b.references)at(ref,provider,ref.name);
    for(const read of b.reads)at(read,provider,read.expression);}
  at(call,provider,call.requested);at(call.argument,provider,call.argument.expression);
  for(const read of call.reads)at(read,provider,read.expression);
  assert.equal(r.executed,false);assert.equal(r.callObservations![0].executionObserved,false);
  assert(verifiedModuleLinkReport(r));
  const compact=JSON.parse(moduleLinkContext('inspect_module_links',r,1580)!);
  assert.equal(compact.moduleLinks.bindingEvidenceInArchive,1);
  assert(compact.moduleLinks.callObservations.every((r:any)=>!r.bindingEvidence));
});

test('original-style indexed conditional initializers retain local scale and position reads',()=>{
  const p=`export function render(state){
for(let i=0;i<4;i++){const unit=state&&Array.isArray(state.enemies)?state.enemies[i]:null;
const scale=num(unit&&unit.scale,1);const x=num(unit&&unit.x,0);const y=num(unit&&unit.y,0);
draw(unit&&unit.sprite);}}function draw(entity){return entity.id;}`;
  const e=evidence(analyze(p));assert(e);
  assert.deepEqual(e.bindings.map(b=>b.name),['unit','scale','x','y']);
  assert.equal(e.bindings[0].expression,'state&&Array.isArray(state.enemies)?state.enemies[i]:null');
  assert.deepEqual(e.bindings[0].reads.map(r=>r.path),[['scale'],['x'],['y'],['sprite']]);
  assert(e.bindings.slice(1).every(b=>b.references[0].bindingIndex===0));
  assert.equal(e.calls.length,0,'calculated argument does not become a direct binding argument');
});

test('nested parameter helpers restrict binding evidence to the exact associated target parameter',()=>{
  const p=`export function render(state){return battle(ctx,state);}
function battle(unused,scene){const ignore=unused.fake;const units=scene.units;
for(const unit of units)draw(unit);}function draw(unit){return unit.hp;}`;
  const r=analyze(p);assert.equal(evidence(r),undefined);
  const call=r.callObservations![0].parameterEvidence!.calls[0],e=call.bindingEvidence;assert(e);
  assert.equal(call.targetParameterIndex,1);assert.deepEqual(e.bindings.map(b=>b.name),['units','unit']);
  assert.deepEqual(e.bindings[0].references.map(r=>r.parameterIndex),[1]);
  assert.equal(e.calls[0].reads[0].expression,'unit.hp');assert(verifiedModuleLinkReport(r));
});

test('shadowed, captured, mutable, destructured, forward and type-only bindings do not fabricate links',()=>{
  for(const p of [
    `export function render(s){let unit=s.units;draw(unit);}function draw(x){return x.hp;}`,
    `export function render(s){const {unit}=s;draw(unit);}function draw(x){return x.hp;}`,
    `export function render(s){const cb=()=>s.units;return cb;}`,
    `export function render(s){function cb(){const unit=s.units;return unit.hp;}return cb;}`,
    `export function render(s){const unit=later;const later=s.units;return unit.hp;}`,
    `export function render(s){const unit=other;{const s=other;const shadow=s.units;}return unit.hp;}`,
    `export function render(s){const unit=other as typeof s;return unit.hp;}`,
  ]){
    const e=evidence(analyze(p));
    assert(!(e?.bindings.some(b=>['unit','shadow','cb'].includes(b.name))),p);
  }
  const e=evidence(analyze(`export function render(s){const unit=s.units;const cb=()=>unit.fake;return unit.actual;}`));
  assert.deepEqual(e?.bindings[0].reads.map(r=>r.path),[['actual']]);
});

test('guards, arbitrary initializer calculations and source mutations remain lexical without reaching-value claims',()=>{
  const p=`export function render(s){if(false){const unit=transform(s)||other;
unit.health=0;unit.hp++;delete unit.dead;return unit.visible;}}`;
  const r=analyze(p),e=evidence(r);assert(e);assert.equal(e.bindings[0].expression,'transform(s)||other');
  assert.deepEqual(e.bindings[0].reads.map(r=>r.path),[['visible']]);assert.deepEqual(r.diagnostics,[]);
  assert.equal(r.callObservations![0].acceptance,false);assert(verifiedModuleLinkReport(r));
});

test('one direct identifier helper hop excludes aliases, dispatch, spread, callbacks and imported helpers',()=>{
  for(const call of ['obj.draw(unit);','draw.call(null,unit);','draw(...xs,unit);',
    'const alias=draw;alias(unit);','draw(unit||other);','queue(()=>draw(unit));']){
    const e=evidence(analyze(`export function render(s){const unit=s.unit;${call}}
function draw(x){return x.hp;}`));assert(e);assert.equal(e.calls.length,0,call);
  }
  const p=`export function render(s){const unit=s.unit;draw(unit);}
function draw(x){again(x);return x.hp;}function again(x){return x.hidden;}`;
  const e=evidence(analyze(p));assert(e);assert.equal(e.calls.length,1);
  assert(!JSON.stringify(e).includes('hidden'));
  for(const declaration of ['let draw=x=>x.hp;','const draw=(...x)=>x.hp;',
    'const draw=({x})=>x.hp;','import {draw} from "./external.js";']){
    const e=evidence(analyze(`${declaration}export function render(s){const unit=s.unit;draw(unit);}`));
    assert.equal(e?.calls.length,0,declaration);
  }
});

test('literal paths preserve maximal supported reads and dynamic indices retain only a visible prefix',()=>{
  const p=`export function render(s){const unit=s.unit;
return [unit.a.b,unit['stats'][\`hp\`],unit.parts[i].x,unit?.optional?.visible];}`;
  const e=evidence(analyze(p));assert(e);
  assert.deepEqual(e.bindings[0].reads.map(r=>r.path),[['a','b'],['stats','hp'],['parts'],['optional','visible']]);
});

test('row, reference, read, call, path and expression bounds have explicit whole-source omissions',()=>{
  const p=`export function render(s){const unit=[${Array(7).fill('s').join(',')}];
${Array.from({length:7},(_,i)=>`unit.p${i};draw(unit);`).join('')}
${Array.from({length:6},(_,i)=>`const v${i}=s;`).join('')}}
function draw(x){return [${Array.from({length:7},(_,i)=>`x.p${i}`).join(',')}];}`;
  const e=evidence(analyze(p));assert(e);assert.equal(e.bindings.length,4);
  assert.equal(e.bindingsOmitted,3);assert.equal(e.bindings[0].references.length,4);
  assert.equal(e.bindings[0].referencesOmitted,3);assert.equal(e.bindings[0].reads.length,4);
  assert.equal(e.bindings[0].readsOmitted,3);assert.equal(e.calls.length,4);assert.equal(e.callsOmitted,3);
  assert(e.calls.every(c=>c.reads.length===4&&c.readsOmitted===3));
  const long=evidence(analyze(`export function render(s){const unit=s;unit.a.b.c.d;
const long=[s,"${'x'.repeat(180)}"];}`));assert(long);
  assert.equal(long.bindingsOmitted,1);assert.equal(long.bindings[0].readsOmitted,1);
  assert(verifiedModuleLinkReport(analyze(p)));
});

test('strict validation rejects false semantics, cross-scope indices and duplicate source occurrences',()=>{
  const r=analyze(provider);assert(evidence(r));
  for(const mutate of [
    (e:any)=>{e.association='runtime-alias';},
    (e:any)=>{e.bindings[0].references[0].parameterIndex=7;},
    (e:any)=>{e.bindings[0].references[0].bindingIndex=0;},
    (e:any)=>{delete e.bindings[1].references[0].bindingIndex;},
    (e:any)=>{e.bindings[1].references[0].bindingIndex=1;},
    (e:any)=>{e.bindings[1].references[0].name='other';},
    (e:any)=>{e.bindings[1].references.push(e.bindings[1].references[0]);},
    (e:any)=>{e.calls[0].bindingIndex=3;},
    (e:any)=>{e.calls[0].reads[0].parameterIndex=0;},
    (e:any)=>{e.calls.push(e.calls[0]);},
    (e:any)=>{e.bindings[0].expression='x'.repeat(161);},
    (e:any)=>{e.bindings.push(e.bindings[0]);},
  ]){
    const altered=structuredClone(r);mutate(evidence(altered));assert.equal(verifiedModuleLinkReport(altered),undefined);
  }
  const legacy=structuredClone(r);delete legacy.callObservations![0].bindingEvidence;
  assert(verifiedModuleLinkReport(legacy));
});

test('binding evidence is dropped before older optional groups within the unchanged result ceiling',()=>{
  const p=`export function render(s){const unit=s;
${Array.from({length:4},(_,i)=>`unit['${'x'.repeat(95)+i}'];draw(unit);`).join('')}}
function draw(x){return [${Array.from({length:4},(_,i)=>`x['${'x'.repeat(95)+i}']`).join(',')}];}`;
  const r=analyze(p,`import {render} from './provider.js';${'render(state);'.repeat(8)}`);
  assert((r.bindingEvidenceOmitted??0)>0);
  assert(Buffer.byteLength(JSON.stringify(r))<=moduleLinkLimits.outputBytes);
  assert.equal(r.callObservations!.filter(o=>o.bindingEvidence).length+r.bindingEvidenceOmitted!,8);
  assert.equal(r.complete,false);assert(verifiedModuleLinkReport(r));
});

test('combined work exhaustion withdraws only new binding groups and reports unknown scope',()=>{
  const p=`export function render(s){const unit=s.unit;return unit.hp;}`;
  const count=(text:string)=>{
    let n=0;const visit=(node:ts.Node)=>{n++;ts.forEachChild(node,visit);};
    visit(ts.createSourceFile('f.js',text,ts.ScriptTarget.ESNext,true));return n;
  };
  const max=Math.floor((moduleLinkLimits.nodes-count(main)-count(p))/2);
  let exhausted:ReturnType<typeof analyze>|undefined;
  for(let margin=1;margin<24&&!exhausted;margin++){
    const r=analyze(p,main+'0;'.repeat(max-margin));
    if(r.issues.some(i=>i.reason==='module_binding_source_budget'))exhausted=r;
  }
  assert(exhausted);assert.equal(evidence(exhausted),undefined);
  assert(exhausted.callObservations?.[0]?.parameterEvidence);
  assert.equal(exhausted.complete,false);assert(verifiedModuleLinkReport(exhausted));
});
