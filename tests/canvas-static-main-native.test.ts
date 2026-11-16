import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,realpath,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApi as sourceApi} from '../apps/api/server.ts';
import {createLocalAgent as sourceAgent} from '../apps/agent/server.ts';
import {encodePng} from '../packages/shared/rgba-png.ts';
import {captureNativeGatewayBodies} from './native-gateway-capture.ts';
import type {Project,Run,SessionView} from '../packages/shared/types.ts';

const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const index=`<!doctype html><meta charset="utf-8"><title>Unpaid static atlas fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script type="module" src="src/main.js"></script>`;
const main=`let atlas;const ctx=document.querySelector('canvas').getContext('2d');let presses=0,drawn=0,frame=-1;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,drawn,frame},actions:[{id:'show',label:'Draw static character',key:'SPACE',holdMs:20}]});}
ctx.fillStyle='#102038';ctx.fillRect(0,0,320,240);
addEventListener('keydown',e=>{if(e.code==='Space'&&e.isTrusted&&!e.repeat){
presses++;if(atlas){frame=atlas.draw(ctx,'hero',{x:88,y:122,width:96,height:96});drawn++;}publish();}});publish();
`;
const fixed=`import {loadCanvasTiles} from '../runtime/tiles/canvas-tiles.mjs';\n${main.replace(
  'let atlas;', 'const atlas=await loadCanvasTiles();')}`;
const rgba=Buffer.alloc(32*16*4);
for(let y=0;y<16;y++)for(let x=0;x<32;x++){
  const at=(y*32+x)*4;
  rgba[at]=x<16?(x<8?240:30):20;rgba[at+1]=x<16?(y<8?180:80):230;
  rgba[at+2]=x<16?40:230;rgba[at+3]=255;
}
const png=encodePng({width:32,height:16,data:rgba});
const manifest=JSON.stringify({
  version:1,pipelineVersion:'game-assets-v1',kind:'sprite_sheet',config:{usage:'tiles'},
  atlases:[{file:'atlas-000.png',sha256:sha(png),width:32,height:16}],
  frames:['hero','icon'].map((name,index)=>({index,name,atlas:'atlas-000.png',
    rect:{x:index*16,y:0,width:16,height:16},pivot:{x:8,y:12}})),
},null,2)+'\n';
const args={mode:'canvas-tiles-runtime',sourcePath:'prepared tiles/manifest.json',
  expectedSourceSha256:sha(manifest),outputDir:'runtime/tiles'};
const monitored=['apps/agent/game-asset-tools.ts','apps/agent/file-worker.ts','apps/agent/source-mutation.ts',
  'apps/agent/sandbox.ts','apps/agent/tool-context.ts','apps/agent/playtest-tools.ts','apps/agent/playtests.ts',
  'apps/desktop/playtest-worker.cjs','packages/shared/model-budget.ts','packages/shared/agent-model-routing.ts',
  'dist/agent/server.js','dist/api/server.js','dist/runtime/file-worker.cjs',
  'tests/canvas-static-main-native.test.ts','apps/agent/game-canvas-tiles-runtime.ts',
  'apps/desktop/playtest-observer-preload.cjs','apps/agent/playtest-blob-source.ts',
  'apps/agent/playtest-rendering-context.ts','packages/shared/system-one.ts','packages/shared/game-development-skills.ts',
  'apps/api/server.ts','apps/agent/perception-tools.ts'];
const sources=async()=>Promise.all(monitored.map(async path=>({path,sha256:sha(await readFile(path))})));

test('ordinary native Main installs static Canvas tiles and draws by name after trusted input',{
  skip:process.platform!=='darwin',timeout:100000,
},async()=>{
  const baseline=process.env.LIGHTMAO_CANVAS_STATIC_BASELINE==='1';
  const blobEvidence=process.env.LIGHTMAO_CANVAS_BLOB_TEST==='1';
  const runtime=process.env.LIGHTMAO_BUILT_CANVAS_STATIC_TEST==='1'?'dist':'source';
  const createApi:typeof sourceApi=runtime==='dist'
    ?(await import(new URL('../dist/api/server.js',import.meta.url).href)).createApi:sourceApi;
  const createLocalAgent:typeof sourceAgent=runtime==='dist'
    ?(await import(new URL('../dist/agent/server.js',import.meta.url).href)).createLocalAgent:sourceAgent;
  const root=await realpath(await mkdtemp('/tmp/lm-canvas-static-main-'));
  const retain=process.env.LIGHTMAO_CANVAS_STATIC_EVIDENCE==='1',before=await sources();
  const wires:any[]=[],errors:string[]=[];
  let passed=false,owner='',project:Project|undefined,session:SessionView|undefined,run:Run|undefined;
  let stage='install',installed:any,initialJob='',finalJob='',drawingPage:any;
  const message=(b:any,id:string)=>{
    const m=b.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===id);
    assert(m,'actual next Main request must retain '+id);return text(m.content);
  };
  const value=(b:any,id:string)=>{
    const t=message(b,id);return JSON.parse(t.slice(t.indexOf('{'),t.lastIndexOf('\n详情引用 ')));
  };
  const play={goal:'Draw the named character after actual input',maxSteps:3,maxDurationSeconds:30,
    audioSampleSeconds:0,actionRules:[{when:[{field:'presses',op:'eq',value:0}],actionId:'show'}],
    stopWhen:{all:[{field:'presses',op:'eq',value:1}]},
    assertions:[{field:'drawn',op:'eq',value:1},{field:'frame',op:'eq',value:0}]};
  const upstream=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const raw=Buffer.concat(chunks).toString(),body=JSON.parse(raw);
      const wire:any={body:raw,sha256:sha(raw),bytes:Buffer.byteLength(raw)};wires.push(wire);
      assert.equal(req.url,'/api/v3/chat/completions');assert.equal(body.stream,true);assert(wires.length<=12);
      let calls:[string,string,object][]=[];
      if(stage==='install'){
        if(['prepare_game_asset','run_browser_playtest','edit_file',...(blobEvidence?['inspect_playtest_capture']:[])].some(name=>
          !body.tools.some((t:any)=>t.function.name===name)))
          calls=[['call-load','load_capabilities',{groups:['image','browser','project',...(blobEvidence?['perception']:[])]}]];
        else{calls=[['call-install','prepare_game_asset',args]];stage='before';}
      }
      else if(stage==='before'){
        const shown=message(body,'call-install');
        if(baseline){assert(shown.includes('[工具失败]'));assert(shown.includes('canvas-tiles-runtime'));stage='done';}
        else{
          installed=value(body,'call-install');
          assert.equal(installed.protocol,'lightmao-canvas-tiles-v1');
          assert.equal(installed.manifestSha256,sha(manifest));assert.deepEqual(installed.names,['hero','icon']);
          assert.equal(installed.grantsAcceptance,false);
          calls=[['call-before-play','run_browser_playtest',play]];stage='read';
        }
      }else if(stage==='read'){
        const shown=message(body,'call-before-play');assert(shown.includes(' · failed · 版本 '));
        initialJob=shown.match(/\n([a-f0-9-]{36}) · failed · 版本 /)![1];
        calls=[['call-read','read_file',{path:'src/main.js',offset:0,limit:4000}]];stage='wire';
      }else if(stage==='wire'){
        const source=message(body,'call-read');assert(source.includes('let atlas;'));
        assert(source.includes(sha(main)));
        calls=[['call-wire','edit_file',{path:'src/main.js',expectedSha256:sha(main),oldText:main,newText:fixed}]];
        stage='replay';
      }else if(stage==='replay'){
        assert.equal(value(body,'call-wire').writeApplied,true);
        calls=[['call-after-play','run_browser_playtest',play]];stage='done';
      }else if(stage==='done'){
        assert.equal(stage,'done');const shown=message(body,'call-after-play');
        assert(shown.includes(' · passed · 版本 '));finalJob=shown.match(/\n([a-f0-9-]{36}) · passed · 版本 /)![1];
        if(blobEvidence){
          calls=[['call-draws','inspect_playtest_capture',{playtestId:finalJob,
            captureKind:'rendering',renderingView:'draws',assetPath:'prepared tiles/atlas-000.png',limit:8}]];
          stage='observed';
        }
      }else{
        assert.equal(stage,'observed');
        drawingPage=value(body,'call-draws');
        assert.equal(drawingPage.status,'available');assert.equal(drawingPage.total,1);
        const draw=drawingPage.rows[0];
        assert.equal(draw.source.status,'snapshot-bound');assert.equal(draw.source.path,'prepared tiles/atlas-000.png');
        assert.equal(draw.source.sha256,sha(png));
        assert.deepEqual(draw.source.blobBytes,{protocol:'observed-png-blob-bytes-v1',sha256:sha(png),bytes:png.length});
        assert.deepEqual(draw.sourceRect,{x:0,y:0,width:16,height:16});
        assert.deepEqual(draw.destRect,{x:40,y:50,width:96,height:96});
        assert.equal(drawingPage.acceptance,false);assert.equal(drawingPage.visibility,'unknown');
      }
      for(const [,name]of calls)assert(body.tools.some((t:any)=>t.function.name===name),name);
      const delta=calls.length?{role:'assistant',tool_calls:calls.map(([id,name,input],n)=>({
        index:n,id,type:'function',function:{name,arguments:JSON.stringify(input)},
      }))}:{role:'assistant',content:'静态素材安装和实际绘制已分别取证；完整游戏未验收。'};
      const frame=(v:object,finish:string|null)=>'data: '+JSON.stringify({
        id:'explicit-unbilled-canvas-static',object:'chat.completion.chunk',
        choices:[{index:0,delta:v,finish_reason:finish}],
      })+'\n\n';
      const reply=frame(delta,null)+frame({},calls.length?'tool_calls':'stop')+'data: [DONE]\n\n';
      wire.reply={body:reply,bytes:Buffer.byteLength(reply),sha256:sha(reply)};
      res.writeHead(200,{'content-type':'text/event-stream'}).end(reply);
    }catch(error){
      errors.push(error instanceof Error?error.message:String(error));
      if(!res.headersSent)res.writeHead(500);res.end('Explicit unpaid static fixture rejected request');
    }
  });
  await new Promise<void>(done=>upstream.listen(0,'127.0.0.1',done));
  const api=await createApi({dataDir:root,demo:true,arkKey:'explicit-unbilled-canvas-static',
    arkBase:`http://127.0.0.1:${(upstream.address()as {port:number}).port}/api/v3`});
  const gatewayWires=captureNativeGatewayBodies(api.app);
  await api.app.listen({host:'127.0.0.1',port:0});
  const local=await createLocalAgent({dataDir:root,tickMs:3600000,apiUrl:api.app.listeningOrigin});
  try{
    const login=(await api.app.inject({method:'POST',url:'/api/auth/demo',payload:{}})).json();
    owner=login.user.id;const headers={authorization:'Bearer '+login.token};
    for(const id of ['workspace','writer','playtest','image-generation',...(blobEvidence?['perception']:[])])assert.equal((await api.app.inject({
      method:'PATCH',url:'/api/plugins/'+id,headers,payload:{installed:true,enabled:true},
    })).statusCode,200);
    await local.app.inject({url:'/local/bootstrap',headers});
    project=(await local.app.inject({method:'POST',url:'/local/projects',headers,
      payload:{name:'Unpaid Canvas static fixture',engine:'Web'}})).json<Project>();
    await mkdir(join(project.root,'src'),{recursive:true});await mkdir(join(project.root,'prepared tiles'),{recursive:true});
    for(const [path,content]of [['index.html',index],['src/main.js',main],['prepared tiles/manifest.json',manifest]])
      await writeFile(join(project.root,path),content);
    await writeFile(join(project.root,'prepared tiles/atlas-000.png'),png);
    session=(await local.app.inject({method:'POST',url:'/local/sessions',headers,
      payload:{projectId:project.id}})).json<SessionView>();
    const started=await local.app.inject({method:'POST',url:`/local/sessions/${session.id}/runs`,headers,
      payload:{prompt:'安装现有静态角色图集，在当前 Canvas 程序接线后使用同样按键验证。',
        mode:'ark',workMode:'act'}});
    assert.equal(started.statusCode,200,started.body);run=started.json<Run>();
    const deadline=Date.now()+65000;
    while(!errors.length&&Date.now()<deadline&&local.store.get<Run>('run',run.id,owner)?.status==='running')
      await delay(25);
    assert.deepEqual(errors,[]);run=local.store.get<Run>('run',run.id,owner)!;
    assert.equal(run.status,'completed',run.error);assert.equal(stage,blobEvidence?'observed':'done');
    const jobs=local.store.list<any>('playtest',owner);
    if(baseline){assert.equal(jobs.length,0);await assert.rejects(readFile(join(project.root,'runtime/tiles/canvas-tiles.mjs')),{code:'ENOENT'});}
    else{
      assert.equal(await readFile(join(project.root,'src/main.js'),'utf8'),fixed);
      assert.equal(sha(await readFile(join(project.root,installed.path))),installed.sha256);
      assert.equal(jobs.length,2);assert.equal(jobs.find(j=>j.id===initialJob).status,'failed');
      const after=jobs.find(j=>j.id===finalJob);assert.equal(after.status,'passed');
      for(const j of jobs){assert.equal(j.inputActions,1);assert.equal(j.lastObservedState.presses,1);}
      const resource=after.resourceLoads.entries.find((r:any)=>r.path==='prepared tiles/atlas-000.png');
      assert(resource);assert.equal(resource.httpStatus,200);assert.equal(resource.sha256,sha(png));assert.equal(resource.bytes,png.length);
      assert.equal(after.lastObservedState.frame,0);assert.equal(after.lastObservedState.drawn,1);
    }
    assert.equal(api.store.list('generation',owner).length,0);
    assert.equal(api.store.list('perception-job',owner).length,0);passed=true;
  }finally{
    const playtests=local.store.list('playtest',owner);
    await local.app.close();await api.app.close();upstream.closeAllConnections();
    await new Promise<void>(done=>upstream.close(()=>done()));
    const after=await sources();
    if(retain){
      const evidence=join(root,'evidence.private.json');
      await writeFile(evidence,JSON.stringify({
        protocol:'native-canvas-static-v1',passed,baseline,runtime,root,owner,project,sessionId:session?.id,
        run,wires,gatewayWires,errors,playtests,installed,initialJob,finalJob,blobEvidence,drawingPage,
        fixtureSources:{index,main,fixed,manifest},png:{sha256:sha(png),bytes:png.length},
        sourceAtStart:before,sourceAtEnd:after,fixtureAuthored:true,
        realProviderCalls:0,generationSubmissions:0,perceptionSubmissions:0,evaluatedCaseWrites:0,
        productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
      },null,2)+'\n',{flag:'wx',mode:0o600});
      console.log(JSON.stringify({evidence,passed,baseline,requests:wires.length,errors}));
    }
    assert.deepEqual(after,before);if(!retain)await rm(root,{recursive:true,force:true});
  }
});
