import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {inflateSync} from 'node:zlib';

// System libraries only. No production loader, pixel decoder, verifier or test
// assertions are imported. All SQLite reads are immutable and read-only.
const {values}=parseArgs({options:{before:{type:'string'},source:{type:'string'},built:{type:'string'},
  original:{type:'string'},output:{type:'string'}}});
assert(values.before&&values.source&&values.built&&values.original&&values.output);
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const digest=(v:unknown)=>sha(JSON.stringify(v));
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const preserved=new Map<string,string>();
async function read(path:string){
  path=resolve(path);const stat=await lstat(path);
  assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
  const bytes=await readFile(path),hash=sha(bytes);
  if(preserved.has(path))assert.equal(hash,preserved.get(path));else preserved.set(path,hash);
  return bytes;
}
async function records(path:string,owner:string){
  await read(path);assert.equal((await readFile(path+'-wal').catch(()=>Buffer.alloc(0))).length,0);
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
  const payload=(e:any)=>{
    const p=get('trace-payload',e.payloadRef);assert.equal(sha(p.text),p.sha256);
    assert.equal(e.payloadSha256,p.sha256);return JSON.parse(p.text);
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
    const detail=found[0],p=get('tool-payload',detail.id);
    assert.equal(detail.id,sha(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`));
    assert.equal(sha(p.text),detail.sha256);assert.equal(p.text.length,detail.payloadChars);
    const raw=JSON.parse(p.text);assert.equal(raw.isError,detail.isError);
    assert.equal(events.filter(e=>e.kind==='tool.finished'&&e.toolDetailRef===detail.id).length,1);
    return {detail,raw,result:text(raw.result.content)};
  };
  for(const d of details)tool(d.id);return {list,get,events,details,payload,tool};
}
function wire(w:any){
  assert.equal(sha(w.body),w.sha256);assert.equal(Buffer.byteLength(w.body),w.bytes);return JSON.parse(w.body);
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
    if(kind==='IDAT')chunks.push(data);at+=length+12;if(kind==='IEND')break;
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
await read(fileURLToPath(import.meta.url));
const cases:any[]=[],firstCalls:any[]=[];let fixtureSources:unknown;
for(const [path,baseline,runtime]of [
  [values.before,true,'dist'],[values.source,false,'source'],[values.built,false,'dist'],
]as const){
  const e=JSON.parse((await read(path)).toString());
  assert.equal(e.protocol,'native-canvas-static-v1');assert.equal(e.passed,true);
  assert.equal(e.baseline,baseline);assert.equal(e.runtime,runtime);assert.deepEqual(e.sourceAtStart,e.sourceAtEnd);
  if(fixtureSources)assert.deepEqual(e.fixtureSources,fixtureSources);else fixtureSources=e.fixtureSources;
  assert.equal(e.fixtureAuthored,true);assert.deepEqual(e.errors,[]);
  for(const k of ['realProviderCalls','generationSubmissions','perceptionSubmissions','evaluatedCaseWrites'])assert.equal(e[k],0);
  for(const k of ['productionBudgetsChanged','grantsAcceptance','fullGoalComplete'])assert.equal(e[k],false);
  if(!baseline)for(const f of e.sourceAtEnd)assert.equal(sha(await read(f.path)),f.sha256);
  const r=await records(join(e.root,'local.sqlite'),e.owner),cloud=await records(join(e.root,'server.sqlite'),e.owner);
  assert.equal(cloud.list('generation').length,0);assert.equal(cloud.list('perception-job').length,0);
  const bodies=e.wires.map(wire),gateway=e.gatewayWires.map(wire);
  assert.equal(bodies.length,baseline?3:7);assert.equal(gateway.length,bodies.length);
  for(const [i,b]of bodies.entries()){
    assert.equal(b.stream,true);assert.deepEqual(b.messages,gateway[i].messages);assert.deepEqual(b.tools,gateway[i].tools);
    const matches=r.events.filter(ev=>ev.kind==='model.http_request'&&
      r.payload(ev).requestBody.sha256===e.gatewayWires[i].sha256&&r.payload(ev).requestBody.bytes===e.gatewayWires[i].bytes);
    assert.equal(matches.length,1);
    assert.equal(r.events.filter(ev=>ev.kind==='model.request'&&ev.spanId===matches[0].spanId).length,1);
    const reply=e.wires[i].reply;assert(reply);assert.equal(sha(reply.body),reply.sha256);assert.equal(Buffer.byteLength(reply.body),reply.bytes);
    const calls=JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls??[];
    for(const c of calls){
      const t=r.tool(c.id);assert.equal(t.detail.name,c.function.name);assert.deepEqual(t.raw.arguments,JSON.parse(c.function.arguments));
      const m=bodies[i+1]?.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===c.id);
      assert(m,'next ordinary Main request contains original tool result');
      assert(text(m.content).includes(t.detail.summary));assert(text(m.content).includes(t.detail.id));
    }
    if(i<2){if(!firstCalls[i])firstCalls[i]=calls;else assert.deepEqual(calls,firstCalls[i]);}
  }
  const install=r.tool('call-install'),m=JSON.parse(e.fixtureSources.manifest);
  assert.deepEqual(install.raw.arguments,{mode:'canvas-tiles-runtime',sourcePath:'prepared tiles/manifest.json',
    expectedSourceSha256:sha(e.fixtureSources.manifest),outputDir:'runtime/tiles'});
  assert.equal((await read(join(e.project.root,'prepared tiles/manifest.json'))).toString(),e.fixtureSources.manifest);
  const png=await read(join(e.project.root,'prepared tiles/atlas-000.png'));
  assert.equal(sha(png),e.png.sha256);assert.equal(png.length,e.png.bytes);assert.equal(m.atlases[0].sha256,sha(png));
  const sourcePixels=pngPixels(png);assert.equal(sourcePixels.width,32);assert.equal(sourcePixels.height,16);
  const inputs=[];
  if(baseline){
    assert.equal(install.detail.isError,true);assert(install.result.includes('canvas-tiles-runtime'));
    assert.equal(r.list('playtest').length,0);
    await assert.rejects(lstat(join(e.project.root,'runtime/tiles/canvas-tiles.mjs')),{code:'ENOENT'});
    assert.equal((await read(join(e.project.root,'src/main.js'))).toString(),e.fixtureSources.main);
    // This baseline has the old release tool schema. The rebuilt worker is
    // present but not dispatched; do not call it an unchanged full runtime.
    assert(!r.events.some(ev=>ev.kind==='process.started'&&r.payload(ev).operation==='install_canvas_tiles'));
  }else{
    assert.equal(install.detail.isError,false);const installed=JSON.parse(install.result);assert.deepEqual(installed,e.installed);
    assert.equal(installed.protocol,'lightmao-canvas-tiles-v1');assert.equal(installed.usage,'tiles');
    assert.deepEqual(installed.names,['hero','icon']);assert.deepEqual(installed.unavailableNames,[]);
    assert.equal(installed.tileAvailability,'no-tile-binding');assert.equal(installed.grantsAcceptance,false);
    const module=await read(join(e.project.root,installed.path));assert.equal(sha(module),installed.sha256);
    assert.equal(module.length,installed.bytes);assert.equal(installed.manifestSha256,sha(e.fixtureSources.manifest));
    const effects=install.raw.result.details.sourceMutation.effects;
    assert(effects.some((effect:any)=>effect.operation==='install_canvas_tiles'&&effect.outcome==='completed'&&
      effect.paths.includes(installed.path)&&effect.argumentsSha256===digest(install.raw.arguments)));
    const edited=r.tool('call-wire');assert.deepEqual(edited.raw.arguments,{
      path:'src/main.js',expectedSha256:sha(e.fixtureSources.main),oldText:e.fixtureSources.main,newText:e.fixtureSources.fixed,
    });
    assert.equal(edited.detail.isError,false);assert.equal((await read(join(e.project.root,'src/main.js'))).toString(),e.fixtureSources.fixed);
    assert.deepEqual(r.tool('call-before-play').raw.arguments,r.tool('call-after-play').raw.arguments);
    assert.equal(r.list('playtest').length,2);
    for(const id of [e.initialJob,e.finalJob]){
      const job=r.get('playtest',id),preview=r.get('game-preview',job.previewId),after=id===e.finalJob;
      assert.equal(job.status,after?'passed':'failed');assert.equal(job.sourceSha256,digest(preview.snapshot.files));
      assert.equal(preview.ownerId,e.owner);assert.equal(preview.projectId,e.project.id);assert.equal(preview.sessionId,e.sessionId);
      for(const f of preview.snapshot.files){
        const b=await read(join(preview.folder,'project',f.path));assert.equal(sha(b),f.sha256);assert.equal(b.length,f.bytes);
      }
      assert.equal((await read(join(preview.folder,'project/src/main.js'))).toString(),after?e.fixtureSources.fixed:e.fixtureSources.main);
      const folder=join(e.root,'playtests',e.owner,id),trace=JSON.parse((await read(join(folder,'trace.json'))).toString());
      const actions=trace.filter((v:any)=>v.executed&&v.executed!=='WAIT');assert.equal(actions.length,1);
      assert.equal(actions[0].executed,'PRESS_KEY');
      const effect=actions[0].after.recentActions.find((v:any)=>v.operation==='PRESS_KEY'&&v.afterObservationId===actions[0].after.id);
      assert(effect);assert.equal(effect.beforeGameState.presses,0);assert.equal(effect.afterGameState.presses,1);
      assert.equal(effect.beforeGameState.drawn,0);assert.equal(effect.afterGameState.drawn,after?1:0);
      assert.equal(effect.afterGameState.frame,after?0:-1);assert.equal(job.inputActions,1);
      const draw=actions[0].after.renderingSummary;assert.equal(draw.totalObservedDrawCalls,after?1:0);
      if(after){
        const resource=job.resourceLoads.entries.find((r:any)=>r.path==='prepared tiles/atlas-000.png');
        assert(resource);assert.equal(resource.httpStatus,200);assert.equal(resource.sha256,sha(png));assert.equal(resource.bytes,png.length);
        assert.equal(resource.requests,1);assert.equal(draw.representativeDraws.length,1);
        const d=draw.representativeDraws[0];assert.deepEqual(d.source,{status:'unknown',reason:'blob'});
        assert.deepEqual(d.sourceRect,{x:0,y:0,width:16,height:16});
        assert.deepEqual(d.destRect,{x:40,y:50,width:96,height:96});assert.deepEqual(d.transform,[1,0,0,1,0,0]);
        assert.equal(d.globalAlpha,1);assert.equal(d.composite,'source-over');assert.equal(draw.acceptance,false);
      }
      const screenshot=await read(join(folder,'screenshot.png'));assert.equal(sha(screenshot),job.screenshotSha256);
      assert.equal(sha(screenshot),job.runtimeDiagnostics.captureSha256);
      const pixels=pngPixels(screenshot),viewport=job.runtimeDiagnostics.viewportReceipt,scale=viewport.devicePixelRatio;
      assert.equal(pixels.width,viewport.capture.width);assert.equal(pixels.height,viewport.capture.height);
      const samples=[[24,16],[72,16],[24,72],[72,80]].map(([x,y])=>pixels.pixel((8+40+x)*scale,(8+50+y)*scale));
      if(after){
        assert(samples[0][0]-samples[1][0]>80);assert(samples[2][0]-samples[3][0]>80);
        assert(samples[0][1]-samples[2][1]>40);assert(samples[1][1]-samples[3][1]>40);
      }else for(const sample of samples)assert.deepEqual(sample,samples[0]);
      inputs.push({id,sourceSha256:job.sourceSha256,status:job.status,inputActions:1,
        drawCalls:draw.totalObservedDrawCalls,screenshotSha256:sha(screenshot),quadrantSamples:samples});
    }
  }
  cases.push({evidence:resolve(path),evidenceSha256:sha(await read(path)),runtime,baseline,
    requests:bodies.length,traceEvents:r.events.length,archives:r.details.length,inputs,
    installedModuleSha256:e.installed?.sha256,releaseSchemaSha256:e.sourceAtStart.find((f:any)=>f.path==='dist/agent/server.js').sha256});
}
assert.notEqual(cases[0].releaseSchemaSha256,cases[2].releaseSchemaSha256);
assert.equal(cases[1].installedModuleSha256,cases[2].installedModuleSha256);
assert.equal(cases[1].inputs[1].sourceSha256,cases[2].inputs[1].sourceSha256);
const root=resolve(values.original),receipt=JSON.parse((await read(join(root,'receipt.json'))).toString());
assert.equal(digest(receipt.finalSource.files),receipt.finalSource.sha256);
const originalRecords=await records(join(root,'agent/local.sqlite'),receipt.owner);
for(const f of receipt.finalSource.files){
  const bytes=await read(join(receipt.project.root,f.path));assert.equal(sha(bytes),f.sha256);assert.equal(bytes.length,f.bytes);
}
const privateRoot=join(root,'agent/collaboration',receipt.owner,'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project');
for(const [path,expected]of [
  ['runtime/renderer.js','71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69'],
  ['runtime/assets.js','443845c910d430ca5088ebb742f377bfd7389366b541d9a85cdbdf522991601a'],
]as const){
  const bytes=await read(join(privateRoot,path));assert.equal(sha(bytes),expected);
  await assert.rejects(lstat(join(receipt.project.root,path)),{code:'ENOENT'});
  assert(originalRecords.details.some(d=>{
    if(d.name!=='write_file')return false;
    const args=originalRecords.tool(d.id).raw.arguments;
    return args.path===path&&args.content===bytes.toString('utf8');
  }));
}
const recording=await read('examples/游戏录屏.mp4');
assert.equal(sha(recording),'5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for(const [path,hash]of preserved)assert.equal(sha(await readFile(path)),hash);
const result={
  protocol:'independent-canvas-static-main-audit-v1',verified:true,cases,
  originalCase:{root,finalSourceSha256:receipt.finalSource.sha256,files:receipt.finalSource.files.length,
    originalTraceEvents:originalRecords.events.length,originalArchives:originalRecords.details.length,
    privateRendererAndAssetsUnmerged:true,recordingSha256:sha(recording)},
  traceEvents:cases.reduce((n,c)=>n+c.traceEvents,0)+originalRecords.events.length,
  archives:cases.reduce((n,c)=>n+c.archives,0)+originalRecords.details.length,
  unchangedFiles:[...preserved].map(([path,sha256])=>({path,sha256})),
  realProviderCalls:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
  limitations:[
    'Fixture-authored SSE does not verify real-model planning or autonomous recreation.',
    'The baseline verifies the old release schema rejection before worker dispatch, not an unchanged complete worker bundle.',
    'Blob Canvas sources remain unknown; HTTP identities, draw geometry and independently decoded screenshot quadrants are separate evidence.',
    'The native fixture manifest has no tileBinding; partial-tile boundaries are tested separately.',
    'No full-game gameplay, stages, fidelity, continuous animation or synchronized audio acceptance.',
  ],
};
await writeFile(resolve(values.output),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(JSON.stringify({output:resolve(values.output),sha256:sha(JSON.stringify(result,null,2)+'\n'),
  traceEvents:result.traceEvents,archives:result.archives,unchangedFiles:preserved.size,fullGoalComplete:false}));
