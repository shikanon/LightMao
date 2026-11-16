import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile,lstat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {analyzeModuleSnapshots} from '../apps/agent/module-link-analysis.ts';

const {values}=parseArgs({options:{original:{type:'string'},output:{type:'string'}}});
assert(values.original&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const root=resolve(values.original);
const receipt=JSON.parse(await readFile(join(root,'receipt.json'),'utf8'));
const paths=[
  join(receipt.project.root,'src/main.js'),
  join(root,'agent/collaboration',receipt.owner,
    'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project/runtime/renderer.js'),
];
const files=await Promise.all(paths.map(async path=>{
  const stat=await lstat(path);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const bytes=await readFile(path);return {path,text:bytes.toString('utf8'),bytes:bytes.length,sha256:sha(bytes)};
}));
assert.equal(files[0].sha256,'3568bd8f48923a53324cbe3b542a5036e4cae4a14f126d759dbedb77c09e0c4b');
assert.equal(files[1].sha256,'71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69');
// Deliberately juxtapose two immutable sources in memory. The private renderer
// is absent from Main; this is NOT a project inspection, merge or execution.
const report=analyzeModuleSnapshots('src/main.js',files.map((f,i)=>({
  ...f,path:i?'runtime/renderer.js':'src/main.js',
})));
const row=report.returnedMethodObservations?.find(o=>o.requested==='render');
assert(row?.expressionEvidence);
assert.equal(row.line,213);assert.equal(row.declarationLine,1547);
assert(row.expressionEvidence.arguments[1].bindings.some(b=>b.expression==='acc += dt'));
assert(row.expressionEvidence.arguments[1].bindings.some(b=>
  b.expression==='Math.min(0.05, Math.max(0, (now - last) / 1000))'));
assert(row.expressionEvidence.parameterExpressions.some(p=>p.parameterIndex===1&&
  p.expression==='clamp(num(dtMs, 16), 0, 200) / 1000'));
for(const f of files)assert.equal(sha(await readFile(f.path)),f.sha256);
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'original-module-expression-source-juxtaposition-v1',
  sourceOnly:true,inMemoryJuxtaposition:true,projectInspection:false,
  originalPaths:files.map(({text:_,...f})=>f),row,report,
  executed:false,evaluatedCaseWrites:0,grantsAcceptance:false,fullGoalComplete:false,
},null,2)+'\n',{flag:'wx',mode:0o600});
