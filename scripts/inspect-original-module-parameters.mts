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
await assert.rejects(lstat(join(receipt.project.root,'runtime/renderer.js')),{code:'ENOENT'});
const files=await Promise.all([
  ['src/main.js',join(receipt.project.root,'src/main.js')],
  ['gameplay/game.js',join(receipt.project.root,'gameplay/game.js')],
  ['runtime/renderer.js',resolve(values.renderer)],
].map(async([path,originalPath])=>{
  const stat=await lstat(originalPath);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const bytes=await readFile(originalPath),hash=sha(bytes);
  if(path==='runtime/renderer.js')assert.equal(hash,'71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69');
  else assert.equal(hash,receipt.finalSource.files.find((f:any)=>f.path===path)?.sha256);
  return {path,originalPath,text:bytes.toString('utf8'),bytes:bytes.length,sha256:hash};
}));
// Private candidate source is supplied only in memory under its requested
// module path. It is never written to the evaluated Main workspace or run.
const ordinary=analyzeModuleSnapshots('src/main.js',files);
const focus={line:213,column:9};
const report=analyzeModuleSnapshots('src/main.js',files,[],[],focus);
const row=report.returnedMethodObservations?.find(o=>o.requested==='render');
assert(row?.parameterEvidence);assert.equal(row.declarationLine,1547);
assert.equal(ordinary.returnedMethodObservations?.find(o=>o.requested==='render')?.parameterEvidence,undefined);
assert((ordinary.parameterEvidenceOmitted??0)>0);
for(const name of ['renderLineup','renderTransition','renderBattle','renderResult','drawUltCutIn'])
  assert(row.parameterEvidence.calls.some(c=>c.requested===name));
for(const f of files)assert.equal(sha(await readFile(f.originalPath)),f.sha256);
await assert.rejects(lstat(join(receipt.project.root,'runtime/renderer.js')),{code:'ENOENT'});
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'original-module-parameter-source-subset-v1',inMemorySourceSubset:true,projectInspection:false,
  privateCandidateMissingFromMain:true,originalPaths:files.map(({text:_,...f})=>f),
  row,report,ordinary:{bytes:Buffer.byteLength(JSON.stringify(ordinary)),
    parameterEvidenceOmitted:ordinary.parameterEvidenceOmitted,rendererParameterEvidenceMissing:true},
  executed:false,evaluatedCaseWrites:0,grantsAcceptance:false,fullGoalComplete:false,
},null,2)+'\n',{flag:'wx',mode:0o600});
