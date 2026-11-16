import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {inflateSync} from 'node:zlib';

// Independent builtins and immutable read-only SQLite. No product verifier,
// analyzer, pixel decoder, context normalizer or fixture assertions imported.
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
    }
    assert.equal(head.sequence,chain.length);assert.equal(head.lastHash,last);
  }
  assert.equal(count,events.length);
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
  const start=source.indexOf('{\n  "ref"'),end=source.indexOf('\n}\n',start)+3;assert(start>=0&&end>start);
  const metadata=JSON.parse(source.slice(start,end)),content=source.slice(end);
  assert.equal(content.length,(metadata.nextOffset??metadata.totalChars)-metadata.offset);
  return {metadata,content};
}
function sourceAt(row:any,source:string){
  const lines=source.split('\n');assert(row.line>0&&row.line<=lines.length&&row.column>0);
  const start=lines.slice(0,row.line-1).reduce((n,s)=>n+s.length+1,0)+row.column-1;
  return source.slice(start);
}
function capture(b:any,source:string){
  assert(sourceAt(b,source).startsWith(b.expression));
  assert(sourceAt({line:b.declarationLine,column:b.declarationColumn},source).startsWith(b.name));
  assert(b.expression.length<=160);assert(b.references.length>0&&b.references.length<=4);
  const c=b.capturedReads;assert(c);
  assert.equal(c.association,'nested-function-binding-source-only');
  assert.equal(c.scope,'one lexical function boundary; literal property reads');
  assert(c.reads.length<=4);
  for(const read of c.reads){
    assert(sourceAt(read,source).startsWith(read.expression));
    assert.equal(read.expression,b.name+'.'+read.path.join('.'));
    const header=sourceAt({line:read.functionLine,column:read.functionColumn},source);
    assert(header.startsWith('function '));assert(read.parameters.length<=8);
    const p=header.slice(header.indexOf('(')+1,header.indexOf(')'));
    assert.deepEqual(p?p.split(',').map((p:string)=>p.trim()):[],read.parameters);
  }
}
function observation(row:any,consumer:string,provider:string,key:string){
  assert.equal(row.fileSha256,sha(consumer));assert.equal(row.providerSha256,sha(provider));
  assert.equal(row.executionObserved,false);assert.equal(row.acceptance,false);
  assert(sourceAt(row,consumer).startsWith('makeRenderer('));
  assert.equal(row.requested,'makeRenderer');
  const e=row.bindingEvidence;assert.equal(e.association,'local-binding-source-occurrences-only');
  const b=e.bindings.find((b:any)=>b.name==='sprites');assert(b);
  assert.equal(b.expression,'options.sprites');assert.equal(b.references[0].parameterIndex,0);
  capture(b,provider);assert.equal(b.capturedReads.reads[0].expression,'sprites.'+key);
}
function pngPixels(bytes:Buffer){
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  let width=0,height=0,channels=0;const chunks:Buffer[]=[];
  for(let at=8;at<bytes.length;){
    const length=bytes.readUInt32BE(at),kind=bytes.toString('ascii',at+4,at+8),data=bytes.subarray(at+8,at+8+length);
    assert(at+12+length<=bytes.length);
    if(kind==='IHDR'){
      width=data.readUInt32BE(0);height=data.readUInt32BE(4);assert.equal(data[8],8);
      assert([2,6].includes(data[9]));channels=data[9]===6?4:3;
      assert.equal(data[10],0);assert.equal(data[11],0);assert.equal(data[12],0);
    }
    if(kind==='IDAT')chunks.push(data);
    at+=length+12;if(kind==='IEND')break;
  }
  assert(width>0&&height>0&&width*height<8*1024*1024);
  const raw=inflateSync(Buffer.concat(chunks)),stride=width*channels;
  assert.equal(raw.length,(stride+1)*height);const data=Buffer.alloc(stride*height);
  const paeth=(a:number,b:number,c:number)=>{
    const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);
    return pa<=pb&&pa<=pc?a:pb<=pc?b:c;
  };
  for(let y=0;y<height;y++){
    const filter=raw[y*(stride+1)];assert(filter<=4);
    for(let x=0;x<stride;x++){
      const left=x>=channels?data[y*stride+x-channels]:0,up=y?data[(y-1)*stride+x]:0;
      const corner=y&&x>=channels?data[(y-1)*stride+x-channels]:0;
      const add=filter===0?0:filter===1?left:filter===2?up:filter===3?Math.floor((left+up)/2):paeth(left,up,corner);
      data[y*stride+x]=(raw[y*(stride+1)+x+1]+add)&255;
    }
  }
  return {width,height,pixel:(x:number,y:number)=>{
    const at=(Math.round(y)*width+Math.round(x))*channels;assert(at>=0&&at+channels<=data.length);
    return [...data.subarray(at,at+3)];
  }};
}
await original(fileURLToPath(import.meta.url));
const cases:any[]=[],firstCalls:any[]=[];let fixtureSources:unknown;
for(const [path,passed,runtime]of [
  [values.before,false,'dist'],[values.source,true,'source'],[values.built,true,'dist'],
]as const){
  const e=JSON.parse((await original(path)).toString());
  assert.equal(e.protocol,'native-module-capture-source-v1');assert.equal(e.passed,passed);
  assert.equal(e.runtime,runtime);assert.deepEqual(e.sourceAtStart,e.sourceAtEnd);
  if(fixtureSources)assert.deepEqual(e.fixtureSources,fixtureSources);else fixtureSources=e.fixtureSources;
  assert.equal(e.fixtureAuthored,true);
  for(const k of ['realProviderCalls','generationSubmissions','perceptionSubmissions','evaluatedCaseWrites'])assert.equal(e[k],0);
  for(const k of ['productionBudgetsChanged','grantsAcceptance','fullGoalComplete'])assert.equal(e[k],false);
  if(passed)for(const f of e.sourceAtEnd)assert.equal(sha(await original(f.path)),f.sha256);
  const r=await records(join(e.root,'local.sqlite'),e.owner),cloud=await records(join(e.root,'server.sqlite'),e.owner);
  assert.equal(cloud.list('generation').length,0);assert.equal(cloud.list('perception-job').length,0);
  const bodies=e.wires.map(wire),gateway=e.gatewayWires.map(wire);
  assert.equal(bodies.length,passed?e.pageCount+8:e.pageCount+3);assert.equal(gateway.length,bodies.length);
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
    // The first input/inspection calls are identical. Later archive refs
    // intentionally differ by run and are authenticated against each case.
    if(i<2){if(!firstCalls[i])firstCalls[i]=calls;else assert.deepEqual(calls,firstCalls[i]);}
  }
  const inspect=r.tool('call-inspect'),report=JSON.parse(inspect.result),shown=text(message(bodies[2],'call-inspect')?.content);
  assert.equal(report.sourceSnapshotSha256,digest(report.files));assert(inspect.detail.summary.length<=1580);
  assert.equal(report.executed,false);assert.equal(report.emitted,false);assert.equal(report.externalReads,false);
  assert(Buffer.byteLength(JSON.stringify(report))<=16384);
  assert.deepEqual(report.sourceObservationFocus,inspect.raw.arguments.sourceObservationFocus);
  assert(shown.includes(inspect.detail.summary)&&shown.includes(inspect.detail.id));
  for(const f of report.files){
    const expected=f.path==='src/main.js'?e.fixtureSources.main:
      f.path==='src/assets.js'?e.fixtureSources.producer:e.fixtureSources.renderer;
    assert.equal(f.sha256,sha(expected));assert.equal(f.bytes,Buffer.byteLength(expected));
  }
  let archived='';const pageIds=Array.from({length:e.pageCount},(_,i)=>'call-capture-page-'+i);
  for(const [i,id]of pageIds.entries()){
    const t=r.tool(id);assert.deepEqual(t.raw.arguments,
      {ref:inspect.detail.id,view:'result',...(i?{offset:archived.length}:{}),limit:4000});
    const p=page(t.result);assert.equal(p.metadata.offset,archived.length);
    assert.equal(p.metadata.archiveSha256,inspect.detail.sha256);assert.equal(p.metadata.textSha256,sha(inspect.result));
    archived+=p.content;assert(text(message(bodies[i+3],id)?.content).includes(t.result));
  }
  assert.equal(archived,inspect.result);assert.equal(e.archiveSha256,sha(archived));assert.equal(e.pageCount,2);
  const inputs:any[]=[];
  for(const job of r.list('playtest')){
    const preview=r.get('game-preview',job.previewId);
    assert.equal(preview.sourceSha256,job.sourceSha256);assert.equal(digest(preview.snapshot.files),job.sourceSha256);
    assert.equal(preview.ownerId,e.owner);assert.equal(preview.projectId,e.project.id);assert.equal(preview.sessionId,e.sessionId);
    for(const f of preview.snapshot.files){
      const b=await original(join(preview.folder,'project',f.path));assert.equal(b.length,f.bytes);assert.equal(sha(b),f.sha256);
    }
    const image=await original(join(preview.folder,'project/assets/hero.png'));
    assert.equal(sha(image),e.png.sha256);assert.equal(image.length,e.png.bytes);
    const resource=job.resourceLoads.entries.find((r:any)=>r.path==='assets/hero.png');assert(resource);
    assert.equal(resource.httpStatus,200);assert.equal(resource.sha256,sha(image));assert.equal(resource.bytes,image.length);
    const folder=join(e.root,'playtests',e.owner,job.id),screenshot=await original(join(folder,'screenshot.png'));
    assert.equal(sha(screenshot),job.screenshotSha256);assert.equal(sha(screenshot),job.runtimeDiagnostics.captureSha256);
    const trace=JSON.parse((await original(join(folder,'trace.json'))).toString());
    const actions=trace.filter((v:any)=>v.executed&&v.executed!=='WAIT');assert.equal(actions.length,1);
    assert.equal(actions[0].executed,'PRESS_KEY');
    const effect=actions[0].after.recentActions.find((v:any)=>
      v.operation==='PRESS_KEY'&&v.afterObservationId===actions[0].after.id);assert(effect);
    assert.equal(effect.beforeGameState.presses,0);assert.equal(effect.afterGameState.presses,1);
    assert.equal(effect.beforeGameState.drawn,0);assert.equal(effect.afterGameState.drawn,job.status==='passed'?1:0);
    assert.equal(job.inputActions,1);assert.equal(job.lastObservedState.drawn,effect.afterGameState.drawn);
    const drawing=actions[0].after.renderingSummary;
    assert.equal(drawing.totalObservedDrawCalls,job.status==='passed'?1:0);
    if(job.status==='passed'){
      assert.equal(drawing.representativeDraws.length,1);const draw=drawing.representativeDraws[0];
      assert.deepEqual(draw.source,{status:'snapshot-bound',path:'assets/hero.png',sha256:sha(image)});
      assert.deepEqual(draw.sourceRect,{x:0,y:0,width:16,height:16});
      assert.deepEqual(draw.destRect,{x:40,y:50,width:96,height:96});
      assert.deepEqual(draw.transform,[1,0,0,1,0,0]);assert.equal(draw.globalAlpha,1);
    }
    const pixels=pngPixels(screenshot),viewport=job.runtimeDiagnostics.viewportReceipt;
    assert.equal(pixels.width,viewport.capture.width);assert.equal(pixels.height,viewport.capture.height);
    const scale=viewport.devicePixelRatio;
    const samples=[[24,16],[72,16],[24,72],[72,80]].map(([x,y])=>pixels.pixel((8+40+x)*scale,(8+50+y)*scale));
    if(job.status==='passed'){
      // Relative quadrant contrasts survive desktop color-profile conversion.
      assert(samples[0][0]-samples[1][0]>80);assert(samples[2][0]-samples[3][0]>80);
      assert(samples[0][1]-samples[2][1]>40);assert(samples[1][1]-samples[3][1]>40);
    }else for(const s of samples)assert.deepEqual(s,samples[0]);
    for(const [path,content]of [['src/main.js',e.fixtureSources.main],['src/assets.js',e.fixtureSources.producer],
      ['src/renderer.js',job.status==='passed'?e.fixtureSources.fixed:e.fixtureSources.renderer]])
      assert.equal((await original(join(preview.folder,'project',path))).toString(),content);
    inputs.push({id:job.id,status:job.status,inputActions:1,sourceSha256:job.sourceSha256,
      screenshotSha256:sha(screenshot),drawCalls:drawing.totalObservedDrawCalls,quadrantSamples:samples});
  }
  const row=report.callObservations.find((o:any)=>o.requested==='makeRenderer');
  if(!passed){
    assert.deepEqual(e.errors,['actual Main must receive the nested asset read in original archive pages']);
    assert.equal(row.bindingEvidence.bindings[0].capturedReads,undefined);assert.equal(inputs.length,1);
  }else{
    assert.deepEqual(e.errors,[]);assert.equal(inputs.length,2);observation(row,e.fixtureSources.main,e.fixtureSources.renderer,'heroIcon');
    assert(shown.includes('capturedBindingGroupsInArchive'));
    assert.notEqual(inputs[0].sourceSha256,inputs[1].sourceSha256);assert.notEqual(inputs[0].screenshotSha256,inputs[1].screenshotSha256);
    const n=e.pageCount,repair=r.tool('call-repair');
    assert(r.tool('call-read-producer').result.includes(e.fixtureSources.producer.trim()));
    assert(r.tool('call-read-renderer').result.includes(e.fixtureSources.renderer.trim()));
    assert(text(message(bodies[n+3],'call-read-renderer').content).includes(sha(e.fixtureSources.renderer)));
    assert.deepEqual(repair.raw.arguments,{path:'src/renderer.js',expectedSha256:sha(e.fixtureSources.renderer),
      oldText:'sprites.heroIcon',newText:'sprites.hero'});
    assert.equal(e.fixtureSources.renderer.replace(repair.raw.arguments.oldText,repair.raw.arguments.newText),e.fixtureSources.fixed);
    const {moduleLinks:_,...written}=JSON.parse(repair.result);
    assert.equal(written.previousSha256,sha(e.fixtureSources.renderer));assert.equal(written.sha256,sha(e.fixtureSources.fixed));
    const mutation=repair.raw.result.details.sourceMutation;assert.equal(mutation.ownerId,e.owner);
    assert.equal(mutation.projectId,e.project.id);assert.equal(mutation.sessionId,e.sessionId);
    assert.equal(mutation.toolArgumentsSha256,digest(repair.raw.arguments));
    assert.equal(mutation.effects[0].outcome,'completed');assert.equal(mutation.effects[0].resultSha256,digest({ok:true,value:written}));
    for(const id of ['call-inspect',...pageIds])assert(!message(bodies[n+4],id));
    assert.equal(r.tool('call-historical').raw.arguments.ref,inspect.detail.id);assert(!message(bodies[n+5],'call-historical'));
    const current=JSON.parse(r.tool('call-current').result);assert.notEqual(current.sourceSnapshotSha256,report.sourceSnapshotSha256);
    observation(current.callObservations[0],e.fixtureSources.main,e.fixtureSources.fixed,'hero');
    assert.deepEqual(r.tool('call-before-play').raw.arguments,r.tool('call-after-play').raw.arguments);
    assert(text(message(bodies[n+7],'call-after-play').content).includes(' · passed · 版本 '));assert(!message(bodies[n+7],'call-before-play'));
    assert.equal((await original(join(e.project.root,'src/renderer.js'))).toString(),e.fixtureSources.fixed);
  }
  cases.push({evidence:resolve(path),evidenceSha256:preserved.get(resolve(path)),runtime,passed,
    requests:bodies.length,traceEvents:r.events.length,archives:r.details.length,inputs,
    workerSha256:e.sourceAtStart.find((f:any)=>f.path==='dist/runtime/file-worker.cjs').sha256});
}
assert.notEqual(cases[0].workerSha256,cases[1].workerSha256);assert.equal(cases[1].workerSha256,cases[2].workerSha256);
const root=resolve(values.original),receipt=JSON.parse((await original(join(root,'receipt.json'))).toString());
const r=await records(join(root,'agent/local.sqlite'),receipt.owner);assert.equal(digest(receipt.finalSource.files),receipt.finalSource.sha256);
const subset=JSON.parse((await original(values.subset)).toString());assert.equal(subset.protocol,'original-module-capture-source-subset-v1');
assert.equal(subset.inMemorySourceSubset,true);assert.equal(subset.projectInspection,false);
assert.equal(subset.privateCandidatesMissingFromMain,true);assert.equal(subset.executed,false);assert.equal(subset.evaluatedCaseWrites,0);
const sources=new Map<string,Buffer>();
for(const f of subset.originalPaths){const bytes=await original(f.originalPath);assert.equal(sha(bytes),f.sha256);sources.set(f.path,bytes);}
for(const path of ['src/main.js','gameplay/game.js'])
  assert.equal(sha(sources.get(path)!),receipt.finalSource.files.find((f:any)=>f.path===path).sha256);
const archives:any[]=[];
for(const path of ['runtime/renderer.js','runtime/assets.js']){
  const bytes=sources.get(path)!;
  const matches=r.details.map(d=>r.tool(d.id)).filter(t=>t.detail.name==='write_file'&&
    t.raw.arguments.path===path&&t.raw.arguments.content===bytes.toString());
  assert.equal(matches.length,1);archives.push({path,ref:matches[0].detail.id,sha256:sha(bytes)});
  await assert.rejects(lstat(join(receipt.project.root,path)),{code:'ENOENT'});
  assert(!receipt.finalSource.files.some((f:any)=>f.path===path));
}
const row=subset.row;assert.equal(row.line,171);assert.equal(row.declarationLine,625);assert.equal(row.executionObserved,false);
assert.equal(row.fileSha256,sha(sources.get('src/main.js')!));assert.equal(row.providerSha256,sha(sources.get('runtime/renderer.js')!));
const b=row.bindingEvidence.bindings.find((b:any)=>b.name==='assets');capture(b,sources.get('runtime/renderer.js')!.toString());
assert.equal(b.line,636);assert.equal(b.capturedReads.reads[0].line,879);assert.equal(b.capturedReads.reads[0].functionLine,877);
assert.equal(b.capturedReads.readsOmitted,1);assert.equal(row.bindingEvidence.bindingsOmitted,2);
assert.equal(subset.report.sourceSnapshotSha256,digest(subset.report.files));
assert.equal(Buffer.byteLength(JSON.stringify(subset.report)),13819);
assert.equal(sha(await original(join(process.cwd(),'examples/游戏录屏.mp4'))),
  '5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for(const [path,hash]of preserved)assert.equal(sha(await readFile(path)),hash);
await writeFile(resolve(values.output),JSON.stringify({
  protocol:'independent-module-capture-source-audit-v1',verified:true,cases,
  originalCase:{archives,consumerLine:171,definitionLine:625,assetInitializerLine:636,
    capturedReads:b.capturedReads,bindingRowsOmitted:2,reportBytes:13819,
    inMemorySourceSubset:true,privateCandidatesMissingInMain:true,runtimeStateAndFullFailureCausality:'unproved'},
  traceEvents:r.events.length+cases.reduce((n,c)=>n+c.traceEvents,0),
  archives:r.details.length+cases.reduce((n,c)=>n+c.archives,0),
  unchangedFiles:[...preserved].map(([path,sha256])=>({path,sha256})),
  realProviderCalls:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
  limitations:[
    'Authored SSE proves original source delivery, CAS, actual input and fixture PNG drawing, not autonomous real-model reasoning.',
    'Captured reads record a lexical symbol across one function boundary, not invocation, aliases, values, resource identity or runtime visibility.',
    'Only a bounded four-row source-linked subset is retained; omitted and unsupported descendants are not claimed to be enumerated.',
    'The original private renderer and asset library remain absent, unmerged and unexecuted in evaluated Main.',
    'Complete gameplay, stages, matching reference pixels, continuous animation, all audio and synchronization remain unproved.',
  ],
},null,2)+'\n',{flag:'wx',mode:0o600});
