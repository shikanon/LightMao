import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {analyzeModuleSnapshots} from '../apps/agent/module-link-analysis.ts';

const {values}=parseArgs({options:{original:{type:'string'},renderer:{type:'string'},output:{type:'string'}}});
assert(values.original&&values.renderer&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const root=resolve(values.original),receipt=JSON.parse(await readFile(join(root,'receipt.json'),'utf8'));
assert.equal(sha(JSON.stringify(receipt.finalSource.files)),receipt.finalSource.sha256);
for(const path of ['runtime/renderer.js','runtime/assets.js'])
  await assert.rejects(lstat(join(receipt.project.root,path)),{code:'ENOENT'});
const privateRenderer=resolve(values.renderer);
const files=await Promise.all([
  ['src/main.js',join(receipt.project.root,'src/main.js')],
  ['gameplay/game.js',join(receipt.project.root,'gameplay/game.js')],
  ['runtime/renderer.js',privateRenderer],
  ['runtime/assets.js',join(privateRenderer,'..','assets.js')],
].map(async([path,originalPath])=>{
  const stat=await lstat(originalPath);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const bytes=await readFile(originalPath),hash=sha(bytes);
  const expected=path==='runtime/renderer.js'
    ?'71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69'
    :path==='runtime/assets.js'
      ?'443845c910d430ca5088ebb742f377bfd7389366b541d9a85cdbdf522991601a'
      :receipt.finalSource.files.find((f:any)=>f.path===path)?.sha256;
  assert.equal(hash,expected);
  return {path,originalPath,text:bytes.toString('utf8'),bytes:bytes.length,sha256:hash};
}));
// Only immutable original bytes supplied in memory. Nothing is copied into,
// imported by, or executed in the evaluated project.
const main=files[0].text,lines=main.split('\n'),line=lines.findIndex(l=>l.includes('rd.createRenderer(canvas, assets)'));
const focus={line:line+1,column:lines[line].indexOf('rd.createRenderer(')+1};
const report=analyzeModuleSnapshots('src/main.js',files,[],[],focus);
const row=report.callObservations?.find(o=>o.requested==='createRenderer');assert(row);
const asset=row.bindingEvidence?.bindings.find(b=>b.name==='assets');assert(asset);
const capture=asset.capturedReads?.reads.find(r=>r.expression==='assets.draw');assert(capture);
assert.equal(asset.line,636);assert.equal(capture.line,879);assert.equal(capture.functionLine,877);
assert.deepEqual(capture.parameters,['context','id','x','y','opts']);
for(const f of files)assert.equal(sha(await readFile(f.originalPath)),f.sha256);
for(const path of ['runtime/renderer.js','runtime/assets.js'])
  await assert.rejects(lstat(join(receipt.project.root,path)),{code:'ENOENT'});
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'original-module-capture-source-subset-v1',inMemorySourceSubset:true,projectInspection:false,
  privateCandidatesMissingFromMain:true,originalPaths:files.map(({text:_,...f})=>f),row,report,
  executed:false,evaluatedCaseWrites:0,grantsAcceptance:false,fullGoalComplete:false,
},null,2)+'\n',{flag:'wx',mode:0o600});
