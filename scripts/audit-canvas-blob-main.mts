import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {lstat,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {inflateSync} from 'node:zlib';

// Independent system-library reader. No production service, decoder or test
// assertions are imported, and SQLite is opened read-only and immutable.
const {values}=parseArgs({options:{source:{type:'string'},built:{type:'string'},
  native:{type:'string'},original:{type:'string'},output:{type:'string'}}});
assert(values.source&&values.built&&values.native&&values.original&&values.output);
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
    'kinds=("trace-head","trace-event","trace-payload","tool-detail","tool-payload","playtest","game-preview","run","generation","perception-job","skill")',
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
    const at=(y*width+x)*channels;assert(at>=0&&at+channels<=data.length);
    return [...data.subarray(at,at+channels),...(channels===3?[255]:[])];
  }};
}
await read(fileURLToPath(import.meta.url));
const cases:any[]=[];let fixtureSources:unknown;
for(const [path,runtime]of [[values.source,'source'],[values.built,'dist']]as const){
  const e=JSON.parse((await read(path)).toString());
  assert.equal(e.protocol,'native-canvas-static-v1');assert.equal(e.passed,true);
  assert.equal(e.baseline,false);assert.equal(e.blobEvidence,true);assert.equal(e.runtime,runtime);
  assert.deepEqual(e.sourceAtStart,e.sourceAtEnd);
  for(const f of e.sourceAtEnd)assert.equal(sha(await read(f.path)),f.sha256);
  if(fixtureSources)assert.deepEqual(e.fixtureSources,fixtureSources);else fixtureSources=e.fixtureSources;
  assert.equal(e.fixtureAuthored,true);assert.deepEqual(e.errors,[]);
  for(const k of ['realProviderCalls','generationSubmissions','perceptionSubmissions','evaluatedCaseWrites'])assert.equal(e[k],0);
  for(const k of ['productionBudgetsChanged','grantsAcceptance','fullGoalComplete'])assert.equal(e[k],false);
  const r=await records(join(e.root,'local.sqlite'),e.owner),cloud=await records(join(e.root,'server.sqlite'),e.owner);
  assert.equal(cloud.list('generation').length,0);assert.equal(cloud.list('perception-job').length,0);
  const bodies=e.wires.map(wire),gateway=e.gatewayWires.map(wire);
  assert.equal(bodies.length,8);assert.equal(gateway.length,8);
  for(const [i,b]of bodies.entries()){
    assert.equal(b.stream,true);assert.deepEqual(b.messages,gateway[i].messages);assert.deepEqual(b.tools,gateway[i].tools);
    const matches=r.events.filter(ev=>ev.kind==='model.http_request'&&
      r.payload(ev).requestBody.sha256===e.gatewayWires[i].sha256&&r.payload(ev).requestBody.bytes===e.gatewayWires[i].bytes);
    assert.equal(matches.length,1);
    assert.equal(r.events.filter(ev=>ev.kind==='model.request'&&ev.spanId===matches[0].spanId).length,1);
    const reply=e.wires[i].reply;assert(reply);assert.equal(sha(reply.body),reply.sha256);assert.equal(Buffer.byteLength(reply.body),reply.bytes);
    const calls=JSON.parse(reply.body.split('\n\n')[0].slice(6)).choices[0].delta.tool_calls??[];
    for(const c of calls){
      assert(b.tools.some((t:any)=>t.function.name===c.function.name));
      const t=r.tool(c.id);assert.equal(t.detail.name,c.function.name);assert.deepEqual(t.raw.arguments,JSON.parse(c.function.arguments));
      const m=bodies[i+1]?.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===c.id);
      assert(m);assert(text(m.content).includes(t.detail.summary));assert(text(m.content).includes(t.detail.id));
    }
  }
  const png=await read(join(e.project.root,'prepared tiles/atlas-000.png'));
  assert.equal(sha(png),e.png.sha256);assert.equal(png.length,e.png.bytes);
  assert.equal(pngPixels(png).width,32);assert.equal(pngPixels(png).height,16);
  const install=r.tool('call-install');
  assert.deepEqual(install.raw.arguments,{mode:'canvas-tiles-runtime',sourcePath:'prepared tiles/manifest.json',
    expectedSourceSha256:sha(e.fixtureSources.manifest),outputDir:'runtime/tiles'});
  assert.equal(install.detail.isError,false);assert.deepEqual(JSON.parse(install.result),e.installed);
  assert.equal(e.installed.protocol,'lightmao-canvas-tiles-v1');assert.equal(e.installed.grantsAcceptance,false);
  assert(install.raw.result.details.sourceMutation.effects.some((effect:any)=>
    effect.operation==='install_canvas_tiles'&&effect.outcome==='completed'&&
    effect.paths.includes(e.installed.path)&&effect.argumentsSha256===digest(install.raw.arguments)));
  assert.equal(sha(await read(join(e.project.root,e.installed.path))),e.installed.sha256);
  assert.equal(e.installed.manifestSha256,sha(e.fixtureSources.manifest));
  const edited=r.tool('call-wire');assert.equal(edited.detail.isError,false);
  assert.deepEqual(edited.raw.arguments,{path:'src/main.js',expectedSha256:sha(e.fixtureSources.main),
    oldText:e.fixtureSources.main,newText:e.fixtureSources.fixed});
  const editResult=JSON.parse(edited.result);
  assert.equal(editResult.previousSha256,sha(e.fixtureSources.main));
  assert.equal(editResult.sha256,sha(e.fixtureSources.fixed));
  assert(edited.raw.result.details.sourceMutation.effects.some((effect:any)=>
    effect.operation==='edit_file'&&effect.outcome==='completed'&&
    effect.paths.includes('src/main.js')&&effect.argumentsSha256===digest(edited.raw.arguments)));
  assert(r.tool('call-read').result.includes(sha(e.fixtureSources.main)));
  assert.equal((await read(join(e.project.root,'src/main.js'))).toString(),e.fixtureSources.fixed);
  assert.deepEqual(r.tool('call-before-play').raw.arguments,r.tool('call-after-play').raw.arguments);
  const inspect=r.tool('call-draws');
  assert.deepEqual(inspect.raw.arguments,{playtestId:e.finalJob,captureKind:'rendering',
    renderingView:'draws',assetPath:'prepared tiles/atlas-000.png',limit:8});
  const page=JSON.parse(inspect.result);assert.deepEqual(page,e.drawingPage);
  const next=text(bodies.at(-1).messages.find((m:any)=>m.tool_call_id==='call-draws').content);
  assert(next.includes(inspect.result),'actual next Main retains the complete original rendering page');
  assert.equal(page.status,'available');assert.equal(page.total,1);assert.equal(page.returned,1);
  assert.equal(page.complete,true);assert.equal(page.nextCursor,null);assert.equal(page.acceptance,false);
  const inputs=[];
  for(const id of [e.initialJob,e.finalJob]){
    const job=r.get('playtest',id),preview=r.get('game-preview',job.previewId),after=id===e.finalJob;
    assert.equal(job.status,after?'passed':'failed');assert.equal(job.sourceSha256,digest(preview.snapshot.files));
    assert.equal(preview.ownerId,e.owner);assert.equal(preview.projectId,e.project.id);assert.equal(preview.sessionId,e.sessionId);
    for(const f of preview.snapshot.files){
      const bytes=await read(join(preview.folder,'project',f.path));assert.equal(sha(bytes),f.sha256);assert.equal(bytes.length,f.bytes);
    }
    const folder=join(e.root,'playtests',e.owner,id),trace=JSON.parse((await read(join(folder,'trace.json'))).toString());
    const actions=trace.filter((v:any)=>v.executed&&v.executed!=='WAIT');assert.equal(actions.length,1);
    assert.equal(actions[0].executed,'PRESS_KEY');assert.equal(job.inputActions,1);
    const effect=actions[0].after.recentActions.find((v:any)=>v.operation==='PRESS_KEY'&&v.afterObservationId===actions[0].after.id);
    assert(effect);assert.equal(effect.beforeGameState.presses,0);assert.equal(effect.afterGameState.presses,1);
    assert.equal(effect.beforeGameState.drawn,0);assert.equal(effect.afterGameState.drawn,after?1:0);
    const screenshot=await read(join(folder,'screenshot.png'));assert.equal(sha(screenshot),job.screenshotSha256);
    if(after){
      const resource=job.resourceLoads.entries.find((row:any)=>row.path==='prepared tiles/atlas-000.png');
      assert.equal(resource.httpStatus,200);assert.equal(resource.requests,1);assert.equal(resource.sha256,sha(png));assert.equal(resource.bytes,png.length);
      const receipt=job.renderingCaptures.find((row:any)=>row.captureId==='final');
      const bytes=await read(join(folder,receipt.evidenceRef));assert.equal(sha(bytes),receipt.evidenceSha256);assert.equal(bytes.length,receipt.evidenceBytes);
      const archive=JSON.parse(bytes.toString()),draw=archive.sample.drawCalls[0];
      assert.equal(archive.sample.drawCalls.length,1);assert.equal(archive.pixelsSha256,sha(screenshot));
      assert.equal(page.evidenceSha256,sha(bytes));assert.equal(page.sourceSha256,job.sourceSha256);
      assert.deepEqual(draw.asset,{status:'snapshot-bound',path:resource.path,sha256:sha(png),bytes:png.length});
      assert.deepEqual(draw.source,{kind:'image',localPath:resource.path,
        blobBytes:{protocol:'observed-png-blob-bytes-v1',sha256:sha(png),bytes:png.length}});
      assert.deepEqual(draw.intrinsic,{width:32,height:16});
      assert.deepEqual(draw.sourceRect,{x:0,y:0,width:16,height:16});assert.deepEqual(draw.destRect,{x:40,y:50,width:96,height:96});
      assert.deepEqual(draw.transform,[1,0,0,1,0,0]);assert.equal(draw.globalAlpha,1);assert.equal(draw.composite,'source-over');
      assert.deepEqual(page.rows[0].source.blobBytes,draw.source.blobBytes);
      assert.equal(page.rows[0].source.sha256,draw.asset.sha256);
      assert.equal(page.visibility,'unknown');
    }
    inputs.push({id,sourceSha256:job.sourceSha256,status:job.status,inputActions:1,
      drawn:effect.afterGameState.drawn,screenshotSha256:sha(screenshot)});
  }
  cases.push({evidence:resolve(path),evidenceSha256:sha(await read(path)),runtime,requests:8,
    traceEvents:r.events.length,archives:r.details.length,inputs,
    drawingEvidenceSha256:page.evidenceSha256,sourceIdentity:page.rows[0].source});
}
const native=JSON.parse((await read(join(values.native,'blob-provenance-native.json'))).toString());
assert.equal(native.native,true);assert.equal(native.fixtureAuthored,true);
assert.deepEqual(native.sourceAtStart,native.sourceAtEnd);
for(const f of native.sourceAtEnd)assert.equal(sha(await read(f.path)),f.sha256);
assert.deepEqual(native.gameState,{ready:true,reads:0,sizeReads:0,digestReads:0,invalid:true});
assert.equal(native.requests.filter((name:string)=>name==='asset name.png').length,2);
assert.equal(native.requests.filter((name:string)=>name==='changed.png').length,2);
const observed=await read(join(values.native,'blob-provenance-native.png'));
const control=await read(join(values.native,'blob-provenance-control.png'));
assert.equal(sha(observed),native.pngSha256);assert.equal(sha(control),native.controlPngSha256);
const a=pngPixels(observed),b=pngPixels(control),dpr=native.observedViewport.devicePixelRatio;
assert.equal(dpr,native.controlViewport.devicePixelRatio);
assert.equal(a.width,320*dpr);assert.equal(a.height,240*dpr);
for(let y=0;y<240*dpr;y++)for(let x=0;x<320*dpr;x++)assert.deepEqual(a.pixel(x,y),b.pixel(x,y));
assert.equal(native.observed.sample.drawCalls.length,5);
assert.equal(native.evidence.drawCalls[0].asset.status,'snapshot-bound');
assert.deepEqual(native.evidence.drawCalls[2].asset,{status:'unknown',reason:'BLOB_BYTES_NOT_IN_SNAPSHOT'});
assert.deepEqual(native.evidence.drawCalls[3].asset,{status:'unknown',reason:'non-file-source'});
assert.deepEqual(native.evidence.drawCalls[4].asset,{status:'unknown',reason:'blob'});
const originalRoot=resolve(values.original),receipt=JSON.parse((await read(join(originalRoot,'receipt.json'))).toString());
assert.equal(digest(receipt.finalSource.files),receipt.finalSource.sha256);
const original=await records(join(originalRoot,'agent/local.sqlite'),receipt.owner);
for(const f of receipt.finalSource.files){
  const bytes=await read(join(receipt.project.root,f.path));assert.equal(sha(bytes),f.sha256);assert.equal(bytes.length,f.bytes);
}
const privateRoot=join(originalRoot,'agent/collaboration',receipt.owner,'b190c1c9-e30d-497d-8fd9-feb0f6a8562e/project');
for(const [path,expected]of [
  ['runtime/renderer.js','71e23f07abffa798f3cb6ce1836e1849b60e23e7af062731b9a922f255c48c69'],
  ['runtime/assets.js','443845c910d430ca5088ebb742f377bfd7389366b541d9a85cdbdf522991601a'],
]as const){
  const bytes=await read(join(privateRoot,path));assert.equal(sha(bytes),expected);
  await assert.rejects(lstat(join(receipt.project.root,path)),{code:'ENOENT'});
  assert(original.details.some(d=>d.name==='write_file'&&original.tool(d.id).raw.arguments.path===path&&
    original.tool(d.id).raw.arguments.content===bytes.toString('utf8')));
}
const oldReportBytes=await read('docs/canvas-static-main-final-audit-20261115.json');
assert.equal(sha(oldReportBytes),'8c485f3227fea3e9cc75211806ebe82ee8c2ff91204c9a80c6b3c8ef7abf3b6b');
const oldReport=JSON.parse(oldReportBytes.toString());
for(const f of oldReport.unchangedFiles.filter((f:any)=>f.path.includes(originalRoot)||
  /\/packages\/shared\/(?:model-budget|agent-model-routing)\.ts$/u.test(f.path)))
  assert.equal(sha(await read(f.path)),f.sha256);
const oldRoot='/private/tmp/lm-canvas-static-main-BBWJpL';
const oldEvidence=JSON.parse((await read(join(oldRoot,'evidence.private.json'))).toString());
const oldCloud=await records(join(oldRoot,'server.sqlite'),oldEvidence.owner);
const oldSkill=oldCloud.list('skill').find(s=>s.slug==='game-architecture');
assert.equal(sha(oldSkill.content),'926740a6f3057d77fd2983858a61d2733c39079d7d4a598f8f5da88e88283e68');
assert.equal((await read('tests/fixtures/game-architecture-pre-blob.md')).toString().trimEnd(),oldSkill.content);
const recording=await read('examples/游戏录屏.mp4');
assert.equal(sha(recording),'5f6dc41f09315012bdfa5db7ebf7b60297c342e3c871215a23d92ff3b9ca5b29');
for(const [path,expected]of preserved)assert.equal(sha(await readFile(path)),expected);
const result={protocol:'independent-canvas-blob-main-audit-v1',verified:true,cases,
  native:{directory:resolve(values.native),targetPixelComparison:'320x240 CSS region equal RGBA',
    pngSha256:sha(observed),controlPngSha256:sha(control),drawCalls:5},
  originalCase:{root:originalRoot,finalSourceSha256:receipt.finalSource.sha256,
    files:receipt.finalSource.files.length,privateRendererAndAssetsUnmerged:true,recordingSha256:sha(recording)},
  traceEvents:cases.reduce((n,c)=>n+c.traceEvents,0)+original.events.length,
  archives:cases.reduce((n,c)=>n+c.archives,0)+original.details.length,
  unchangedFiles:[...preserved].map(([path,sha256])=>({path,sha256})),
  realProviderCalls:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
  limitations:['Fixture-authored SSE verifies tool transport, not real-model autonomous planning.',
    'Blob byte identity establishes a sampled PNG source only; duplicate identities and unsupported sources stay unknown.',
    'Pixel equality compares the observer to a control renderer, not the supplied game recording.',
    'No full-game gameplay, stages, fidelity, continuous animation or synchronized audio acceptance.']};
const resultText=JSON.stringify(result,null,2)+'\n';
await writeFile(resolve(values.output),resultText,{flag:'wx',mode:0o600});
console.log(JSON.stringify({output:resolve(values.output),sha256:sha(resultText),
  traceEvents:result.traceEvents,archives:result.archives,unchangedFiles:preserved.size,fullGoalComplete:false}));
