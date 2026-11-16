import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Independent builtins only; no product reports/verifiers or writable Store.
const {values}=parseArgs({options:{before:{type:'string'},after:{type:'string'},built:{type:'string'},
  'legacy-worker':{type:'string'},original:{type:'string'},output:{type:'string'}}});
assert(values.before&&values.after&&values.built&&values.original&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const digest=(v:unknown)=>sha(JSON.stringify(v));
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const preserved=new Map<string,string>();
async function original(path:string){
  path=resolve(path);const stat=await lstat(path);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const b=await readFile(path),hash=sha(b);
  if(preserved.has(path))assert.equal(hash,preserved.get(path));else preserved.set(path,hash);return b;
}
async function records(path:string,owner:string){
  await original(path);assert.equal((await readFile(path+'-wal').catch(()=>Buffer.alloc(0))).length,0);
  const p=spawnSync('python3',['-c',[
    'import sqlite3,pathlib,json,sys',
    'db=sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)',
    'kinds=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","generation","perception-job")',
    'q="SELECT kind,id,data FROM records WHERE owner=? AND kind IN ("+",".join("?" for _ in kinds)+") ORDER BY rowid"',
    'print(json.dumps(db.execute(q,(sys.argv[2],*kinds)).fetchall(),ensure_ascii=False))',
    'db.close()',
  ].join('\n'),path,owner],{encoding:'utf8',maxBuffer:128*1024*1024});
  assert.equal(p.status,0,p.stderr);
  const rows=JSON.parse(p.stdout).map(([kind,id,data]:string[])=>({kind,id,value:JSON.parse(data)}));
  const list=(kind:string):any[]=>rows.filter((r:any)=>r.kind===kind).map((r:any)=>r.value);
  const get=(kind:string,id:string):any=>{
    const found=rows.filter((r:any)=>r.kind===kind&&r.id===id);assert.equal(found.length,1,kind+':'+id);
    assert.equal(found[0].value.id,id);return found[0].value;
  };
  const events=list('trace-event'),details=list('tool-detail');
  const payload=(event:any)=>{
    const p=get('trace-payload',event.payloadRef);
    assert.equal(sha(p.text),p.sha256);assert.equal(event.payloadSha256,p.sha256);return JSON.parse(p.text);
  };
  let count=0;
  for(const head of list('trace-head')){
    const chain=events.filter(e=>e.traceId===head.id).sort((a,b)=>a.sequence-b.sequence);let last='';
    for(const [i,e]of chain.entries()){
      const {hash,...body}=e;assert.equal(hash,digest(body));assert.equal(e.previousHash,last);
      assert.equal(e.sequence,i+1);last=hash;count++;if(e.payloadRef)payload(e);
    }assert.equal(head.sequence,chain.length);assert.equal(head.lastHash,last);
  }assert.equal(count,events.length);
  const tool=(id:string)=>{
    const found=details.filter(d=>d.id===id||d.toolCallId===id);assert.equal(found.length,1,id);
    const d=found[0],p=get('tool-payload',d.id);
    assert.equal(d.id,sha(`${d.projectId}\0${d.runId}\0${d.toolCallId}`));
    assert.equal(sha(p.text),d.sha256);assert.equal(p.text.length,d.payloadChars);
    const raw=JSON.parse(p.text);assert.equal(raw.isError,d.isError);
    assert.equal(events.filter(e=>e.kind==='tool.finished'&&e.toolDetailRef===d.id).length,1);
    return {detail:d,raw,result:text(raw.result.content)};
  };for(const d of details)tool(d.id);return {list,get,events,details,payload,tool};
}
function wire(w:any){
  assert.equal(sha(w.body),w.sha256);assert.equal(Buffer.byteLength(w.body),w.bytes);return JSON.parse(w.body);
}
const message=(b:any,id:string)=>b.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===id);
await original(fileURLToPath(import.meta.url));
const cases:any[]=[],prefixCalls:any[]=[];let fixtureSources:unknown;
for(const [path,passed,runtime]of [
  [values.before,false,'dist'],
  ...(values['legacy-worker']?[[values['legacy-worker'],false,'source'] as const]:[]),
  [values.after,true,'source'],[values.built,true,'dist'],
] as const){
  const e=JSON.parse((await original(path)).toString());
  assert.equal(e.protocol,'native-returned-method-source-v1');assert.equal(e.passed,passed);
  assert.equal(e.runtime,runtime);assert.deepEqual(e.sourceAtStart,e.sourceAtEnd);
  if(fixtureSources)assert.deepEqual(e.fixtureSources,fixtureSources);else fixtureSources=e.fixtureSources;
  assert.equal(e.fixtureAuthored,true);
  for(const k of ['realProviderCalls','generationSubmissions','perceptionSubmissions','evaluatedCaseWrites'])
    assert.equal(e[k],0);
  for(const k of ['productionBudgetsChanged','grantsAcceptance','fullGoalComplete'])assert.equal(e[k],false);
  // Source service uses the standalone packaged file worker. The complete
  // build later replaces API/agent bundles, so only that build's hashes are
  // current; source-service runtime identities are authenticated as recorded.
  if(runtime==='dist'&&passed)for(const f of e.sourceAtEnd)assert.equal(sha(await original(f.path)),f.sha256);
  if(passed){
    assert(e.sourceAtStart.some((f:any)=>f.path==='apps/agent/module-return-source.ts'));
    for(const f of e.sourceAtEnd.filter((f:any)=>f.path.startsWith('apps/')||f.path.startsWith('packages/')||
      f.path.startsWith('tests/')||f.path==='dist/runtime/file-worker.cjs'))
      assert.equal(sha(await original(f.path)),f.sha256);
  }
  const r=await records(join(e.root,'local.sqlite'),e.owner),cloud=await records(join(e.root,'server.sqlite'),e.owner);
  assert.equal(cloud.list('generation').length,0);assert.equal(cloud.list('perception-job').length,0);
  const bodies=e.wires.map(wire),gateway=e.gatewayWires.map(wire);
  assert.equal(bodies.length,passed?8:3);assert.equal(gateway.length,bodies.length);
  for(const [i,b]of bodies.entries()){
    assert.equal(b.stream,true);assert.deepEqual(b.messages,gateway[i].messages);assert.deepEqual(b.tools,gateway[i].tools);
    const matches=r.events.filter(ev=>ev.kind==='model.http_request'&&
      r.payload(ev).requestBody.sha256===e.gatewayWires[i].sha256&&
      r.payload(ev).requestBody.bytes===e.gatewayWires[i].bytes);
    assert.equal(matches.length,1);
    assert.equal(r.events.filter(ev=>ev.kind==='model.request'&&ev.spanId===matches[0].spanId).length,1);
    const reply=e.wires[i].reply;
    if(reply){
      assert.equal(sha(reply.body),reply.sha256);assert.equal(Buffer.byteLength(reply.body),reply.bytes);
      const calls=JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls??[];
      for(const c of calls){const t=r.tool(c.id);assert.equal(t.detail.name,c.function.name);
        assert.deepEqual(t.raw.arguments,JSON.parse(c.function.arguments));}
      if(i<2){if(!prefixCalls[i])prefixCalls[i]=calls;else assert.deepEqual(calls,prefixCalls[i]);}
    }
  }
  const inspect=r.tool('call-inspect'),report=JSON.parse(inspect.result);
  assert.equal(report.status,'unknown');assert.deepEqual(report.diagnostics,[]);
  assert.equal(report.sourceSnapshotSha256,digest(report.files));
  for(const f of report.files){
    const expected=f.path==='src/main.js'?e.fixtureSources.main:e.fixtureSources.provider;
    assert.equal(f.sha256,sha(expected));assert.equal(f.bytes,Buffer.byteLength(expected));
  }
  assert(inspect.detail.summary.length<=1580);
  const shown=text(message(bodies[2],'call-inspect')?.content);
  assert(shown.includes(inspect.detail.summary)&&shown.includes(inspect.detail.id));
  const inputs:any[]=[];
  for(const job of r.list('playtest')){
    const preview=r.get('game-preview',job.previewId);
    assert.equal(preview.sourceSha256,job.sourceSha256);assert.equal(digest(preview.snapshot.files),job.sourceSha256);
    assert.equal(preview.ownerId,e.owner);assert.equal(preview.projectId,e.project.id);
    assert.equal(preview.sessionId,e.sessionId);
    for(const f of preview.snapshot.files){
      const b=await original(join(preview.folder,'project',f.path));assert.equal(b.length,f.bytes);assert.equal(sha(b),f.sha256);
    }
    const folder=join(e.root,'playtests',e.owner,job.id),png=await original(join(folder,'screenshot.png'));
    assert.equal(sha(png),job.screenshotSha256);assert.equal(sha(png),job.runtimeDiagnostics.captureSha256);
    const trace=JSON.parse((await original(join(folder,'trace.json'))).toString());
    const actions=trace.filter((v:any)=>v.executed&&v.executed!=='WAIT');
    assert.equal(actions.length,1);assert.equal(actions[0].executed,'PRESS_KEY');
    const effect=actions[0].after.recentActions.find((v:any)=>
      v.operation==='PRESS_KEY'&&v.afterObservationId===actions[0].after.id);
    assert(effect);assert.equal(effect.beforeGameState.presses,0);assert.equal(effect.afterGameState.presses,1);
    assert.equal(effect.beforeGameState.hitReady,false);assert.equal(effect.afterGameState.hitReady,job.status==='passed');
    assert.equal(job.inputActions,1);assert.equal(job.lastObservedState.presses,1);
    assert.equal(job.assertions[0].observed,job.status==='passed');
    assert.equal(job.lastObservedState.hitReady,job.status==='passed');
    const expected=job.status==='passed'?e.fixtureSources.fixed:e.fixtureSources.main;
    assert.equal((await original(join(preview.folder,'project/src/main.js'))).toString(),expected);
    assert.equal((await original(join(preview.folder,'project/src/renderer.js'))).toString(),e.fixtureSources.provider);
    inputs.push({id:job.id,status:job.status,inputActions:1,sourceSha256:job.sourceSha256,
      screenshotSha256:sha(png),assertion:job.assertions[0].observed});
  }
  if(!passed){
    assert.deepEqual(e.errors,['actual Main request must contain returned method parameter source']);
    assert.equal(report.returnedMethodObservations,undefined);assert(!shown.includes('"returned_method_source"'));
    assert.equal(inputs.length,1);
  }else{
    assert.deepEqual(e.errors,[]);assert.equal(inputs.length,2);
    assert.notEqual(inputs[0].sourceSha256,inputs[1].sourceSha256);
    assert.notEqual(inputs[0].screenshotSha256,inputs[1].screenshotSha256);
    assert.equal(report.returnedMethodObservations.length,1);
    const o=report.returnedMethodObservations[0];
    assert.equal(o.requested,'hitTest');assert.equal(o.providerPath,'src/renderer.js');
    assert.equal(o.modulePath,'src/renderer.js');assert.equal(o.fileSha256,sha(e.fixtureSources.main));
    assert.equal(o.providerSha256,sha(e.fixtureSources.provider));assert.deepEqual(o.parameters,['x','y']);
    assert.equal(o.line,9);assert.equal(o.declarationLine,2);
    assert.equal(o.factory.requested,'createRenderer');assert.equal(o.factory.line,3);
    assert.equal(o.factory.returnLine,3);assert.equal(o.association,'factory-assignment-source-only');
    assert.deepEqual(o.parameterReads,[]);assert.equal(o.argumentExpressions,3);
    assert.equal(o.executionObserved,false);assert.equal(o.acceptance,false);
    assert(shown.includes('"parameters":["x","y"]')&&shown.includes('"factory-assignment-source-only"'));
    const page=r.tool('call-read');
    assert.equal(page.raw.arguments.path,'src/main.js');assert(page.result.includes(e.fixtureSources.main.trim()));
    const repair=r.tool('call-repair');assert.equal(repair.raw.arguments.expectedSha256,sha(e.fixtureSources.main));
    assert.equal(repair.raw.arguments.oldText,'renderer.hitTest(state, 30, 40)');
    assert.equal(repair.raw.arguments.newText,'renderer.hitTest(30, 40)');
    assert.equal(e.fixtureSources.main.replace(repair.raw.arguments.oldText,repair.raw.arguments.newText),e.fixtureSources.fixed);
    const {moduleLinks:_,...written}=JSON.parse(repair.result);
    assert.equal(written.previousSha256,sha(e.fixtureSources.main));assert.equal(written.sha256,sha(e.fixtureSources.fixed));
    const mutation=repair.raw.result.details.sourceMutation;
    assert.equal(mutation.ownerId,e.owner);assert.equal(mutation.projectId,e.project.id);
    assert.equal(mutation.sessionId,e.sessionId);assert.equal(mutation.runId,repair.detail.runId);
    assert.equal(mutation.toolArgumentsSha256,digest(repair.raw.arguments));
    assert.equal(mutation.effects[0].outcome,'completed');
    assert.equal(mutation.effects[0].resultSha256,digest({ok:true,value:written}));
    assert.deepEqual(mutation.effects[0].paths,['src/main.js']);assert(!message(bodies[4],'call-inspect'));
    const historical=r.tool('call-historical');
    assert.equal(historical.raw.arguments.ref,inspect.detail.id);assert(historical.result.includes('returned_method_source'));
    assert(!message(bodies[5],'call-historical'));
    const current=JSON.parse(r.tool('call-current').result);
    assert.equal(current.returnedMethodObservations[0].fileSha256,sha(e.fixtureSources.fixed));
    assert.equal(current.returnedMethodObservations[0].argumentExpressions,2);assert(message(bodies[6],'call-current'));
    assert.deepEqual(r.tool('call-before-play').raw.arguments,r.tool('call-after-play').raw.arguments);
    assert(text(message(bodies[7],'call-after-play').content).includes(' · passed · 版本 '));
    assert(!message(bodies[7],'call-before-play'));
    assert.equal((await original(join(e.project.root,'src/main.js'))).toString(),e.fixtureSources.fixed);
  }
  cases.push({evidence:resolve(path),evidenceSha256:preserved.get(resolve(path)),runtime,passed,
    requests:bodies.length,traceEvents:r.events.length,archives:r.details.length,inputs,
    workerSha256:e.sourceAtStart.find((f:any)=>f.path==='dist/runtime/file-worker.cjs').sha256});
}
if(values['legacy-worker']){
  assert.equal(cases[0].workerSha256,cases[1].workerSha256);
  assert.notEqual(cases[1].workerSha256,cases[2].workerSha256);
  assert.equal(cases[2].workerSha256,cases[3].workerSha256);
}
const root=resolve(values.original),receipt=JSON.parse((await original(join(root,'receipt.json'))).toString());
const r=await records(join(root,'agent/local.sqlite'),receipt.owner);
assert.equal(digest(receipt.finalSource.files),receipt.finalSource.sha256);
const main=await original(join(receipt.project.root,'src/main.js')),lines=main.toString().split('\n');
assert.equal(sha(main),receipt.finalSource.files.find((f:any)=>f.path==='src/main.js').sha256);
assert.equal(lines[105].trim(),'const hit = renderer.hitTest(state, x, y);');
assert.equal(lines[170].trim(),'renderer = rd.createRenderer(canvas, assets);');
assert.equal(lines[212].trim(),'renderer.render(st, acc);');
assert.equal(lines[205].trim(),'const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));');
assert.equal(lines[207].trim(),'acc += dt;');
const provider=await original(join(root,'agent/collaboration',receipt.owner,
  'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project/runtime/renderer.js')),definition=provider.toString().split('\n');
assert.equal(definition[706].trim(),'function hitTest(x, y) {');
assert.equal(definition[1546].trim(),'function render(state, dtMs) {');
assert.equal(definition[1549].trim(),'const dt = clamp(num(dtMs, 16), 0, 200) / 1000;');
assert.equal(definition[1657].trim(),'render,');assert.equal(definition[1661].trim(),'hitTest,');
const writes=r.details.filter(d=>d.name==='write_file').map(d=>r.tool(d.id))
  .filter(t=>t.raw.arguments.path==='runtime/renderer.js'&&sha(t.raw.arguments.content??'')===sha(provider));
assert(writes.length>0);
await assert.rejects(lstat(join(receipt.project.root,'runtime/renderer.js')),{code:'ENOENT'});
const originalCase={mainSha256:sha(main),privateRendererSha256:sha(provider),originalWriteRefs:writes.map(t=>t.detail.id),
  factoryAssignmentLine:171,methodCallLines:[106,213],methodDeclarationLines:[707,1547],
  returnMemberLines:[1662,1658],consumerSecondsLines:[206,208],providerConversionLine:1550,
  privateRendererMissingInMain:true,runtimeEffectAndFullFailureCausality:'unproved',
  traceEvents:r.events.length,archives:r.details.length};
for(const [path,hash]of preserved)assert.equal(sha(await readFile(path)),hash);
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'independent-returned-method-source-audit-v1',verified:true,cases,originalCase,
  traceEvents:r.events.length+cases.reduce((n,c)=>n+c.traceEvents,0),
  archives:r.details.length+cases.reduce((n,c)=>n+c.archives,0),
  unchangedFiles:[...preserved].map(([path,sha256])=>({path,sha256})),
  realProviderCalls:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
  limitations:[
    'Authored SSE proves source delivery, CAS and actual input; autonomous real-model reasoning is not evaluated.',
    'Factory assignment and return members are source occurrences, not reaching values, required fields or runtime API proofs.',
    'The original private renderer remains unmerged; original execution and overall failure causality are unproved.',
    'Baseline and final fixtures share source and first two tool calls; baseline stops at request three.',
    'Source service also requires the standalone built file worker; runtime identities are recorded separately.',
    'Historical and current inspections occupy separate turns; atomic multi-tool retirement is unchanged.',
    'Complete gameplay, stages, pixels, continuous animation and synchronized full audio remain unproved.',
  ],
},null,2)+'\n',{flag:'wx',mode:0o600});
