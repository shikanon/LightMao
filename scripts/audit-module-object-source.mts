import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

// Only builtins and SQLite mode=ro&immutable=1. No product analyzer/verifier.
const {values}=parseArgs({options:{before:{type:'string'},source:{type:'string'},built:{type:'string'},
  original:{type:'string'},subset:{type:'string'},output:{type:'string'}}});
assert(values.before&&values.source&&values.built&&values.original&&values.subset&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const digest=(v:unknown)=>sha(JSON.stringify(v));
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const preserved=new Map<string,string>();
async function original(path:string){
  path=resolve(path);const stat=await lstat(path);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const b=await readFile(path),hash=sha(b);
  if(preserved.has(path))assert.equal(hash,preserved.get(path));else preserved.set(path,hash);
  return b;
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
    const p=get('trace-payload',event.payloadRef);assert.equal(sha(p.text),p.sha256);
    assert.equal(event.payloadSha256,p.sha256);return JSON.parse(p.text);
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
  };
  for(const d of details)tool(d.id);return {list,get,events,details,payload,tool};
}
function wire(w:any){
  assert.equal(sha(w.body),w.sha256);assert.equal(Buffer.byteLength(w.body),w.bytes);return JSON.parse(w.body);
}
const message=(b:any,id:string)=>b.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===id);
function page(source:string){
  const start=source.indexOf('{\n  "ref"'),end=source.indexOf('\n}\n',start)+3;
  assert(start>=0&&end>start);
  const metadata=JSON.parse(source.slice(start,end)),content=source.slice(end);
  assert.equal(content.length,(metadata.nextOffset??metadata.totalChars)-metadata.offset);
  return {metadata,content};
}
function sourceAt(row:any,source:string){
  const lines=source.split('\n');assert(row.line>0&&row.line<=lines.length&&row.column>0);
  return source.slice(lines.slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1);
}
function objectEvidence(row:any,consumer:string,provider:string){
  assert.equal(row.fileSha256,sha(consumer));assert.equal(row.providerSha256,sha(provider));
  assert.equal(row.executionObserved,false);assert.equal(row.acceptance,false);
  const e=row.objectEvidence;assert(e);assert.equal(e.association,'literal-return-source-occurrences-only');
  assert.equal(e.scope,'return literals and local const initializers; nested object literals to depth 3');
  assert(e.returns.length<=4);
  for(const r of e.returns){
    if(r.binding){
      assert(sourceAt(r,provider).startsWith(r.binding.name));
      assert(sourceAt(r.binding,provider).startsWith(r.binding.name));
      const prefix=provider.slice(0,provider.length-sourceAt(r.binding,provider).length);
      assert(/\bconst\s+$/.test(prefix));
    }else assert(sourceAt(r,provider).startsWith('{'));
    assert(r.objects.length<=4);
    for(const [i,o]of r.objects.entries()){
      assert(sourceAt(o,provider).startsWith('{'));assert(o.path.length<=2);assert(o.members.length<=32);
      if(i===0)assert.deepEqual(o.path,[]);
      else{
        assert(o.parent.objectIndex<i);const p=r.objects[o.parent.objectIndex];
        assert.deepEqual(o.path,[...p.path,p.members[o.parent.memberIndex].name]);
      }
      for(const m of o.members){
        // These fixture/original state literals use unquoted identifier keys.
        assert(sourceAt(m,provider).startsWith(m.name));
        if(m.value){assert(m.value.expression.length<=160);
          assert(sourceAt(m.value,provider).startsWith(m.value.expression));}
      }
    }
  }
}
await original(fileURLToPath(import.meta.url));
const cases:any[]=[],firstCalls:any[]=[];let fixtureSources:unknown;
for(const [path,passed,runtime]of [
  [values.before,false,'dist'],[values.source,true,'source'],[values.built,true,'dist'],
]as const){
  const e=JSON.parse((await original(path)).toString());
  assert.equal(e.protocol,'native-module-object-source-v1');assert.equal(e.passed,passed);
  assert.equal(e.runtime,runtime);assert.deepEqual(e.sourceAtStart,e.sourceAtEnd);
  if(fixtureSources)assert.deepEqual(e.fixtureSources,fixtureSources);else fixtureSources=e.fixtureSources;
  assert.equal(e.fixtureAuthored,true);
  for(const k of ['realProviderCalls','generationSubmissions','perceptionSubmissions','evaluatedCaseWrites'])assert.equal(e[k],0);
  for(const k of ['productionBudgetsChanged','grantsAcceptance','fullGoalComplete'])assert.equal(e[k],false);
  if(passed)for(const f of e.sourceAtEnd.filter((f:any)=>runtime==='dist'||!['dist/agent/server.js',
    'dist/api/server.js'].includes(f.path)))assert.equal(sha(await original(f.path)),f.sha256);
  const r=await records(join(e.root,'local.sqlite'),e.owner),cloud=await records(join(e.root,'server.sqlite'),e.owner);
  assert.equal(cloud.list('generation').length,0);assert.equal(cloud.list('perception-job').length,0);
  const bodies=e.wires.map(wire),gateway=e.gatewayWires.map(wire);
  assert.equal(bodies.length,passed?10:3);assert.equal(gateway.length,bodies.length);
  for(const [i,b]of bodies.entries()){
    assert.equal(b.stream,true);assert.deepEqual(b.messages,gateway[i].messages);assert.deepEqual(b.tools,gateway[i].tools);
    const matches=r.events.filter(ev=>ev.kind==='model.http_request'&&
      r.payload(ev).requestBody.sha256===e.gatewayWires[i].sha256&&
      r.payload(ev).requestBody.bytes===e.gatewayWires[i].bytes);
    assert.equal(matches.length,1);
    assert.equal(r.events.filter(ev=>ev.kind==='model.request'&&ev.spanId===matches[0].spanId).length,1);
    const reply=e.wires[i].reply;if(!reply)continue;
    assert.equal(sha(reply.body),reply.sha256);assert.equal(Buffer.byteLength(reply.body),reply.bytes);
    const calls=JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls??[];
    for(const c of calls){const t=r.tool(c.id);assert.equal(t.detail.name,c.function.name);
      assert.deepEqual(t.raw.arguments,JSON.parse(c.function.arguments));}
    if(i<2){if(!firstCalls[i])firstCalls[i]=calls;else assert.deepEqual(calls,firstCalls[i]);}
  }
  const inspect=r.tool('call-inspect'),report=JSON.parse(inspect.result);
  assert.deepEqual(report.diagnostics,[]);assert.equal(report.executed,false);assert.equal(report.emitted,false);
  assert.equal(report.sourceSnapshotSha256,digest(report.files));assert(inspect.detail.summary.length<=1580);
  const shown=text(message(bodies[2],'call-inspect')?.content);
  assert(shown.includes(inspect.detail.summary)&&shown.includes(inspect.detail.id));
  for(const f of report.files){
    const expected=f.path==='src/main.js'?e.fixtureSources.main:
      f.path==='src/state.js'?e.fixtureSources.producer:e.fixtureSources.renderer;
    assert.equal(f.sha256,sha(expected));assert.equal(f.bytes,Buffer.byteLength(expected));
  }
  const inputs:any[]=[];
  for(const job of r.list('playtest')){
    const preview=r.get('game-preview',job.previewId);
    assert.equal(preview.sourceSha256,job.sourceSha256);assert.equal(digest(preview.snapshot.files),job.sourceSha256);
    assert.equal(preview.ownerId,e.owner);assert.equal(preview.projectId,e.project.id);assert.equal(preview.sessionId,e.sessionId);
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
    assert.equal(effect.beforeGameState.visibleAllies,0);
    assert.equal(effect.afterGameState.visibleAllies,job.status==='passed'?2:0);
    assert.equal(job.inputActions,1);assert.equal(job.lastObservedState.presses,1);
    assert.equal(job.lastObservedState.visibleAllies,effect.afterGameState.visibleAllies);
    assert.equal((await original(join(preview.folder,'project/src/main.js'))).toString(),e.fixtureSources.main);
    assert.equal((await original(join(preview.folder,'project/src/state.js'))).toString(),e.fixtureSources.producer);
    assert.equal((await original(join(preview.folder,'project/src/renderer.js'))).toString(),
      job.status==='passed'?e.fixtureSources.fixed:e.fixtureSources.renderer);
    inputs.push({id:job.id,status:job.status,inputActions:1,sourceSha256:job.sourceSha256,
      screenshotSha256:sha(png),visibleAllies:effect.afterGameState.visibleAllies});
  }
  if(!passed){
    assert.deepEqual(e.errors,['actual Main must receive returned object archive availability']);
    assert.equal(report.callObservations.find((o:any)=>o.requested==='createState').objectEvidence,undefined);
    assert(!shown.includes('objectEvidenceInArchive'));assert.equal(inputs.length,1);
  }else{
    assert.deepEqual(e.errors,[]);assert.equal(inputs.length,2);assert.equal(e.pageCount,2);
    assert.notEqual(inputs[0].sourceSha256,inputs[1].sourceSha256);
    assert.notEqual(inputs[0].screenshotSha256,inputs[1].screenshotSha256);
    objectEvidence(report.callObservations.find((o:any)=>o.requested==='createState'),
      e.fixtureSources.main,e.fixtureSources.producer);
    let archived='';
    const pageIds=['call-object-page-0','call-object-page-1'];
    for(const [i,id]of pageIds.entries()){
      const t=r.tool(id);assert.deepEqual(t.raw.arguments,
        {ref:inspect.detail.id,view:'result',...(i?{offset:4000}:{}),limit:4000});
      const p=page(t.result);assert.equal(p.metadata.offset,archived.length);
      assert.equal(p.metadata.nextOffset,i?null:4000);
      assert.equal(p.metadata.archiveSha256,inspect.detail.sha256);
      assert.equal(p.metadata.textSha256,sha(inspect.result));archived+=p.content;
      assert(text(message(bodies[i+3],id).content).includes(t.result));
    }
    assert.equal(archived,inspect.result);assert.equal(e.archiveSha256,sha(archived));
    assert(r.tool('call-read-producer').result.includes(e.fixtureSources.producer.trim()));
    assert(r.tool('call-read-renderer').result.includes(e.fixtureSources.renderer.trim()));
    const consumer=report.callObservations.find((o:any)=>o.requested==='renderState');
    assert.equal(consumer.providerSha256,sha(e.fixtureSources.renderer));
    for(const p of consumer.expressionEvidence.parameterExpressions)
      assert(sourceAt(p,e.fixtureSources.renderer).startsWith(p.expression));
    assert(consumer.expressionEvidence.parameterExpressions.some((p:any)=>p.expression.includes('state.battle.friends')));
    const repair=r.tool('call-repair');
    assert.deepEqual(repair.raw.arguments,{path:'src/renderer.js',expectedSha256:sha(e.fixtureSources.renderer),
      oldText:'state.battle.friends',newText:'state.battle.allies'});
    assert.equal(e.fixtureSources.renderer.replace(repair.raw.arguments.oldText,repair.raw.arguments.newText),e.fixtureSources.fixed);
    const {moduleLinks:_,...written}=JSON.parse(repair.result);
    assert.equal(written.previousSha256,sha(e.fixtureSources.renderer));assert.equal(written.sha256,sha(e.fixtureSources.fixed));
    const mutation=repair.raw.result.details.sourceMutation;
    assert.equal(mutation.ownerId,e.owner);assert.equal(mutation.projectId,e.project.id);
    assert.equal(mutation.sessionId,e.sessionId);assert.equal(mutation.runId,repair.detail.runId);
    assert.equal(mutation.toolArgumentsSha256,digest(repair.raw.arguments));
    assert.equal(mutation.effects[0].outcome,'completed');
    assert.equal(mutation.effects[0].resultSha256,digest({ok:true,value:written}));
    for(const id of ['call-inspect',...pageIds])assert(!message(bodies[6],id));
    const historical=r.tool('call-historical');
    assert.equal(historical.raw.arguments.ref,inspect.detail.id);assert(!message(bodies[7],'call-historical'));
    const current=JSON.parse(r.tool('call-current').result);
    assert.notEqual(current.sourceSnapshotSha256,report.sourceSnapshotSha256);
    objectEvidence(current.callObservations.find((o:any)=>o.requested==='createState'),e.fixtureSources.main,e.fixtureSources.producer);
    assert.equal(current.callObservations.find((o:any)=>o.requested==='renderState').providerSha256,sha(e.fixtureSources.fixed));
    assert.deepEqual(r.tool('call-before-play').raw.arguments,r.tool('call-after-play').raw.arguments);
    assert(text(message(bodies[9],'call-after-play').content).includes(' · passed · 版本 '));
    assert(!message(bodies[9],'call-before-play'));
    assert.equal((await original(join(e.project.root,'src/renderer.js'))).toString(),e.fixtureSources.fixed);
  }
  cases.push({evidence:resolve(path),evidenceSha256:preserved.get(resolve(path)),runtime,passed,
    requests:bodies.length,traceEvents:r.events.length,archives:r.details.length,inputs,
    workerSha256:e.sourceAtStart.find((f:any)=>f.path==='dist/runtime/file-worker.cjs').sha256});
}
assert.notEqual(cases[0].workerSha256,cases[1].workerSha256);
assert.equal(cases[1].workerSha256,cases[2].workerSha256);
const root=resolve(values.original),receipt=JSON.parse((await original(join(root,'receipt.json'))).toString());
const r=await records(join(root,'agent/local.sqlite'),receipt.owner);
assert.equal(digest(receipt.finalSource.files),receipt.finalSource.sha256);
const main=await original(join(receipt.project.root,'src/main.js'));
const producer=await original(join(receipt.project.root,'gameplay/game.js'));
for(const [path,b]of [['src/main.js',main],['gameplay/game.js',producer]]as const)
  assert.equal(sha(b),receipt.finalSource.files.find((f:any)=>f.path===path).sha256);
const subset=JSON.parse((await original(values.subset)).toString());
assert.equal(subset.protocol,'original-module-object-source-subset-v1');
assert.equal(subset.inMemorySourceSubset,true);assert.equal(subset.projectInspection,false);
assert.equal(subset.executed,false);assert.equal(subset.evaluatedCaseWrites,0);
objectEvidence(subset.row,main.toString(),producer.toString());
assert.equal(subset.row.line,172);assert.equal(subset.row.declarationLine,700);
const returned=subset.row.objectEvidence.returns[0];assert.equal(returned.line,740);
assert.equal(returned.binding.line,715);assert.equal(returned.objects[0].line,715);
const names=returned.objects[0].members.map((m:any)=>m.name);
for(const name of ['phase','allies','enemies','cards','damageNumbers','cinematic','result','stats','lineup'])assert(names.includes(name));
assert(producer.toString().includes('resetEntities(state);\n  return state;'));
await assert.rejects(lstat(join(receipt.project.root,'runtime/renderer.js')),{code:'ENOENT'});
const video=await original(join(process.cwd(),'examples/游戏录屏.mp4'));
assert.equal(sha(video),'5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for(const [path,hash]of preserved)assert.equal(sha(await readFile(path)),hash);
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'independent-module-object-source-audit-v1',verified:true,cases,
  originalCase:{mainSha256:sha(main),producerSha256:sha(producer),consumerLine:172,
    producerLines:[700,715,740],members:names,inMemorySourceSubset:true,privateRendererMissingInMain:true,
    sourceMembersVerified:true,runtimeStateAndFullFailureCausality:'unproved'},
  traceEvents:r.events.length+cases.reduce((n,c)=>n+c.traceEvents,0),
  archives:r.details.length+cases.reduce((n,c)=>n+c.archives,0),
  unchangedFiles:[...preserved].map(([path,sha256])=>({path,sha256})),
  realProviderCalls:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
  limitations:[
    'Authored SSE proves source delivery, CAS and actual input; autonomous real-model reasoning is not evaluated.',
    'Literal members and const initializer associations do not prove returned runtime values, absent/required fields or object shape.',
    'Original sources are inspected as a verified in-memory subset; no evaluated-case edits or game code execution occurred.',
    'Renderer helper propagation, complete gameplay, stages, pixels, continuous animation and synchronized full audio remain unproved.',
  ],
},null,2)+'\n',{flag:'wx',mode:0o600});
