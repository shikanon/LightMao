import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {analyzeModuleSnapshots} from '../apps/agent/module-link-analysis.ts';

const {values}=parseArgs({options:{original:{type:'string'},output:{type:'string'}}});
assert(values.original&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const root=resolve(values.original),receipt=JSON.parse(await readFile(join(root,'receipt.json'),'utf8'));
assert.equal(sha(JSON.stringify(receipt.finalSource.files)),receipt.finalSource.sha256);
const files=await Promise.all(['src/main.js','gameplay/game.js'].map(async path=>{
  const originalPath=join(receipt.project.root,path),stat=await lstat(originalPath);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const bytes=await readFile(originalPath);
  assert.equal(sha(bytes),receipt.finalSource.files.find((f:any)=>f.path===path)?.sha256);
  return {path,originalPath,text:bytes.toString('utf8'),bytes:bytes.length,sha256:sha(bytes)};
}));
// Verified original source subset in memory; no project or benchmark edits,
// no merging the absent private renderer and no execution of game code.
const report=analyzeModuleSnapshots('src/main.js',files);
const row=report.callObservations?.find(o=>o.requested==='createGameState');assert(row?.objectEvidence);
assert.equal(row.line,172);assert.equal(row.declarationLine,700);
const returned=row.objectEvidence.returns[0];assert.equal(returned.line,740);
assert.equal(returned.binding?.name,'state');assert.equal(returned.objects[0].line,715);
const names=returned.objects[0].members.map(m=>m.name);
for(const name of ['phase','allies','enemies','cards','damageNumbers','cinematic','result','stats','lineup'])
  assert(names.includes(name));
assert.equal(returned.objects[0].members.find(m=>m.name==='allies')?.value?.expression,'[]');
assert.equal(returned.objects[0].members.find(m=>m.name==='stats')?.value?.expression,'createStats()');
for(const f of files)assert.equal(sha(await readFile(f.originalPath)),f.sha256);
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'original-module-object-source-subset-v1',sourceOnly:true,inMemorySourceSubset:true,
  projectInspection:false,originalPaths:files.map(({text:_,...f})=>f),row,report,
  executed:false,evaluatedCaseWrites:0,grantsAcceptance:false,fullGoalComplete:false,
},null,2)+'\n',{flag:'wx',mode:0o600});
