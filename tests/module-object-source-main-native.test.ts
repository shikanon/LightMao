import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,realpath,mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApi as sourceApi} from '../apps/api/server.ts';
import {createLocalAgent as sourceAgent} from '../apps/agent/server.ts';
import {captureNativeGatewayBodies} from './native-gateway-capture.ts';
import type {Project,Run,SessionView} from '../packages/shared/types.ts';

const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const index=`<!doctype html><meta charset="utf-8"><title>Unpaid returned state source fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script type="module" src="src/main.js"></script>`;
const main=`import {createState} from './state.js';import {renderState} from './renderer.js';
const state=createState(),canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
let presses=0,visibleAllies=0;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,visibleAllies},actions:[{id:'show',label:'Show allies',key:'SPACE',holdMs:20}]});
ctx.fillStyle=visibleAllies===2?'#209058':'#902038';ctx.fillRect(0,0,320,240);}
addEventListener('keydown',e=>{if(e.code==='Space'&&e.isTrusted&&!e.repeat){
presses++;visibleAllies=renderState(state);publish();}});publish();
`;
const producer=`export function createState(){
const state={phase:'battle',battle:{allies:[{hp:100},{hp:80}],enemies:[]},score:0};
return state;
}
`;
const renderer=`export function renderState(state){return state.battle.friends?.length||0;}\n`;
const oldText='state.battle.friends',newText='state.battle.allies',fixed=renderer.replace(oldText,newText);
const monitored=['apps/agent/module-link-analysis.ts','apps/agent/module-call-source.ts',
  'apps/agent/module-return-source.ts','apps/agent/module-link-context.ts','apps/agent/project-module-links.ts',
  'apps/agent/sandbox.ts','apps/agent/tool-context.ts','apps/agent/playtest-tools.ts','apps/agent/playtests.ts',
  'apps/desktop/playtest-worker.cjs','packages/shared/model-budget.ts',
  'dist/agent/server.js','dist/api/server.js','dist/runtime/file-worker.cjs',
  'tests/module-object-source-main-native.test.ts'];
const sources=async()=>Promise.all([...monitored,...await readFile(
  new URL('../apps/agent/module-object-source.ts',import.meta.url)).then(()=>['apps/agent/module-object-source.ts'],()=>[])]
  .map(async path=>({path,sha256:sha(await readFile(path))})));

test('ordinary native Main reads returned state literals and repairs a consumer before identical input',{
  skip:process.platform!=='darwin',timeout:100000,
},async()=>{
  const runtime=process.env.LIGHTMAO_BUILT_OBJECT_SOURCE_TEST==='1'?'dist':'source';
  const createApi:typeof sourceApi=runtime==='dist'
    ?(await import(new URL('../dist/api/server.js',import.meta.url).href)).createApi:sourceApi;
  const createLocalAgent:typeof sourceAgent=runtime==='dist'
    ?(await import(new URL('../dist/agent/server.js',import.meta.url).href)).createLocalAgent:sourceAgent;
  const root=await realpath(await mkdtemp('/tmp/lm-object-main-'));
  const retain=process.env.LIGHTMAO_OBJECT_SOURCE_EVIDENCE==='1',before=await sources();
  const wires:any[]=[],errors:string[]=[];
  let passed=false,owner='',project:Project|undefined,session:SessionView|undefined,run:Run|undefined;
  let originalRef='',originalJob='',stage='before',pageId='',archive='',pageCount=0;
  const message=(b:any,id:string)=>{
    const m=b.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===id);
    assert(m,'actual next Main request must retain '+id);return text(m.content);
  };
  const value=(b:any,id:string)=>{
    const t=message(b,id);return JSON.parse(t.slice(t.indexOf('{'),t.lastIndexOf('\n详情引用 ')));
  };
  const page=(b:any,id:string)=>{
    const shown=message(b,id),start=shown.indexOf('{\n  "ref"'),end=shown.indexOf('\n}\n',start)+3;
    assert(start>=0&&end>start);const metadata=JSON.parse(shown.slice(start,end));
    const footer=shown.lastIndexOf('\n详情引用 '),content=shown.slice(end,footer<0?undefined:footer);
    assert.equal(content.length,(metadata.nextOffset??metadata.totalChars)-metadata.offset);
    return {metadata,content};
  };
  const play={goal:'Show the two produced allies after actual input',maxSteps:3,maxDurationSeconds:30,
    audioSampleSeconds:0,actionRules:[{when:[{field:'presses',op:'eq',value:0}],actionId:'show'}],
    stopWhen:{all:[{field:'presses',op:'eq',value:1}]},
    assertions:[{field:'visibleAllies',op:'eq',value:2}]};
  const upstream=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const raw=Buffer.concat(chunks).toString(),body=JSON.parse(raw);
      const wire:any={body:raw,sha256:sha(raw),bytes:Buffer.byteLength(raw)};wires.push(wire);
      assert.equal(req.url,'/api/v3/chat/completions');assert.equal(body.stream,true);assert(wires.length<=14);
      let calls:[string,string,object][]=[];
      if(stage==='before'){calls=[['call-before-play','run_browser_playtest',play]];stage='inspect';}
      else if(stage==='inspect'){
        const shown=message(body,'call-before-play');assert(shown.includes(' · failed · 版本 '));
        originalJob=shown.match(/\n([a-f0-9-]{36}) · failed · 版本 /)![1];
        calls=[['call-inspect','inspect_module_links',{path:'src/main.js'}]];stage='original';
      }else if(stage==='original'){
        const r=value(body,'call-inspect').moduleLinks;
        assert(r.objectEvidenceInArchive>0,'actual Main must receive returned object archive availability');
        originalRef=message(body,'call-inspect').match(/\n详情引用 ([a-f0-9]{64})/)![1];
        pageId='call-object-page-0';calls=[[pageId,'read_tool_result',{ref:originalRef,view:'result',limit:4000}]];
        stage='pages';
      }else if(stage==='pages'){
        const p=page(body,pageId);assert.equal(p.metadata.offset,archive.length);archive+=p.content;pageCount++;
        if(p.metadata.nextOffset!==null){
          pageId='call-object-page-'+pageCount;
          calls=[[pageId,'read_tool_result',{ref:originalRef,view:'result',offset:p.metadata.nextOffset,limit:4000}]];
        }else{
          const r=JSON.parse(archive),o=r.callObservations.find((o:any)=>o.requested==='createState');
          assert.equal(o.providerSha256,sha(producer));assert.equal(o.fileSha256,sha(main));
          const e=o.objectEvidence;assert.equal(e.association,'literal-return-source-occurrences-only');
          assert.equal(e.returns[0].binding.name,'state');
          const battle=e.returns[0].objects.find((o:any)=>o.path.join('.')==='battle');
          assert.deepEqual(battle.members.map((m:any)=>m.name),['allies','enemies']);
          assert.equal(battle.members[0].value.expression,'[{hp:100},{hp:80}]');
          assert.equal(o.executionObserved,false);assert.equal(o.acceptance,false);
          const consumer=r.callObservations.find((o:any)=>o.requested==='renderState');
          assert.equal(consumer.providerSha256,sha(renderer));
          assert(consumer.expressionEvidence.parameterExpressions.some((p:any)=>p.expression.includes(oldText)));
          calls=[['call-read-producer','read_file',{path:'src/state.js',offset:0,limit:4000}],
            ['call-read-renderer','read_file',{path:'src/renderer.js',offset:0,limit:4000}]];
          stage='repair';
        }
      }else if(stage==='repair'){
        const source=message(body,'call-read-renderer'),definition=message(body,'call-read-producer');
        const fileSha=source.match(/SHA ([a-f0-9]{64})/)?.[1]||
          source.match(/"sha256":"([a-f0-9]{64})"/)?.[1]||'';
        assert.equal(fileSha,sha(renderer));assert(source.includes(oldText));assert(definition.includes('allies:'));
        calls=[['call-repair','edit_file',{path:'src/renderer.js',expectedSha256:fileSha,oldText,newText}]];
        stage='historical';
      }else if(stage==='historical'){
        assert.equal(value(body,'call-repair').writeApplied,true);
        assert(!body.messages.some((m:any)=>m.role==='tool'&&
          (m.tool_call_id==='call-inspect'||m.tool_call_id.startsWith('call-object-page-'))));
        calls=[['call-historical','read_tool_result',{ref:originalRef,view:'result',limit:4000}]];
        stage='current';
      }else if(stage==='current'){
        assert(!body.messages.some((m:any)=>m.role==='tool'&&m.tool_call_id==='call-historical'));
        calls=[['call-current','inspect_module_links',{path:'src/main.js'}]];stage='replay';
      }else if(stage==='replay'){
        const r=value(body,'call-current').moduleLinks;
        assert(r.objectEvidenceInArchive>0);assert.notEqual(r.sourceSnapshotSha256,JSON.parse(archive).sourceSnapshotSha256);
        calls=[['call-after-play','run_browser_playtest',play]];stage='done';
      }else{
        assert.equal(stage,'done');assert(message(body,'call-after-play').includes(' · passed · 版本 '));
        assert(!body.messages.some((m:any)=>m.role==='tool'&&m.tool_call_id==='call-before-play'));
      }
      for(const [,name]of calls)assert(body.tools.some((t:any)=>t.function.name===name),name);
      const delta=calls.length?{role:'assistant',tool_calls:calls.map(([id,name,args],n)=>({
        index:n,id,type:'function',function:{name,arguments:JSON.stringify(args)},
      }))}:{role:'assistant',content:'按返回对象原文修复消费字段并通过相同真实输入；完整游戏未验收。'};
      const frame=(v:object,finish:string|null)=>'data: '+JSON.stringify({
        id:'explicit-unbilled-object-source',object:'chat.completion.chunk',
        choices:[{index:0,delta:v,finish_reason:finish}],
      })+'\n\n';
      const reply=frame(delta,null)+frame({},calls.length?'tool_calls':'stop')+'data: [DONE]\n\n';
      wire.reply={body:reply,bytes:Buffer.byteLength(reply),sha256:sha(reply)};
      res.writeHead(200,{'content-type':'text/event-stream'}).end(reply);
    }catch(error){
      errors.push(error instanceof Error?error.message:String(error));
      if(!res.headersSent)res.writeHead(500);res.end('Explicit unbilled object fixture rejected request');
    }
  });
  await new Promise<void>(done=>upstream.listen(0,'127.0.0.1',done));
  const api=await createApi({dataDir:root,demo:true,arkKey:'explicit-unbilled-object-source',
    arkBase:`http://127.0.0.1:${(upstream.address()as {port:number}).port}/api/v3`});
  const gatewayWires=captureNativeGatewayBodies(api.app);
  await api.app.listen({host:'127.0.0.1',port:0});
  const local=await createLocalAgent({dataDir:root,tickMs:3600000,apiUrl:api.app.listeningOrigin});
  try{
    const login=(await api.app.inject({method:'POST',url:'/api/auth/demo',payload:{}})).json();
    owner=login.user.id;const headers={authorization:'Bearer '+login.token};
    for(const id of ['workspace','writer','playtest'])assert.equal((await api.app.inject({
      method:'PATCH',url:'/api/plugins/'+id,headers,payload:{installed:true,enabled:true},
    })).statusCode,200);
    await local.app.inject({url:'/local/bootstrap',headers});
    project=(await local.app.inject({method:'POST',url:'/local/projects',headers,
      payload:{name:'Unpaid returned state source fixture',engine:'Web'}})).json<Project>();
    await mkdir(join(project.root,'src'),{recursive:true});
    for(const [path,content]of [['index.html',index],['src/main.js',main],['src/state.js',producer],['src/renderer.js',renderer]])
      await writeFile(join(project.root,path),content);
    session=(await local.app.inject({method:'POST',url:'/local/sessions',headers,
      payload:{projectId:project.id}})).json<SessionView>();
    const started=await local.app.inject({method:'POST',url:`/local/sessions/${session.id}/runs`,headers,
      payload:{prompt:'试玩现有 JavaScript 程序，读取状态工厂返回对象和渲染消费表达式的原始源码，修复字段并重放相同按键。',
        mode:'ark',workMode:'act'}});
    assert.equal(started.statusCode,200,started.body);run=started.json<Run>();
    const deadline=Date.now()+65000;
    while(!errors.length&&Date.now()<deadline&&local.store.get<Run>('run',run.id,owner)?.status==='running')
      await delay(25);
    assert.deepEqual(errors,[]);run=local.store.get<Run>('run',run.id,owner)!;
    assert.equal(run.status,'completed',run.error);assert.equal(stage,'done');assert(pageCount>=2);
    assert.equal(await readFile(join(project.root,'src/renderer.js'),'utf8'),fixed);
    const jobs=local.store.list<any>('playtest',owner);assert.equal(jobs.length,2);
    assert.equal(jobs.find(j=>j.id===originalJob).status,'failed');
    assert.equal(jobs.find(j=>j.id!==originalJob).status,'passed');
    for(const j of jobs){assert.equal(j.inputActions,1);assert.equal(j.lastObservedState.presses,1);}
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
        protocol:'native-module-object-source-v1',passed,runtime,root,owner,project,sessionId:session?.id,
        run,wires,gatewayWires,errors,playtests,originalRef,originalJob,pageCount,archiveSha256:sha(archive),
        fixtureSources:{index,main,producer,renderer,fixed},sourceAtStart:before,sourceAtEnd:after,
        fixtureAuthored:true,realProviderCalls:0,generationSubmissions:0,perceptionSubmissions:0,
        evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,fullGoalComplete:false,
      },null,2)+'\n',{flag:'wx',mode:0o600});
      console.log(JSON.stringify({evidence,passed,requests:wires.length,errors}));
    }
    assert.deepEqual(after,before);if(!retain)await rm(root,{recursive:true,force:true});
  }
});
