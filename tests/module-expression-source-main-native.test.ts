import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, writeFile, realpath, mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createApi as sourceApi} from '../apps/api/server.ts';
import {createLocalAgent as sourceAgent} from '../apps/agent/server.ts';
import {captureNativeGatewayBodies} from './native-gateway-capture.ts';
import type {Project, Run, SessionView} from '../packages/shared/types.ts';

const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const text=(v:any):string=>typeof v==='string'?v:Array.isArray(v)
  ?v.filter(p=>p.type==='text').map(p=>text(p.text)).join('\n'):'';
const index=`<!doctype html><meta charset="utf-8"><title>Unpaid expression source fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script type="module" src="src/main.js"></script>`;
const main=`const rd=await import('./renderer.js');
const canvas=document.querySelector('canvas');let renderer=null,acc=0,last=0;
function boot(){renderer=rd.make(canvas);}boot();
let presses=0,renderStep=0;const state={phase:'ready'},ctx=canvas.getContext('2d');
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,renderStep},actions:[{id:'step',label:'Step',key:'SPACE',holdMs:20}]});
ctx.fillStyle=renderStep>=0.015&&renderStep<=0.017?'#209058':'#902038';ctx.fillRect(0,0,320,240);}
function frame(now){const dt=(now-last)/1000;last=now;acc+=dt;renderStep=renderer.render(state,acc);}
addEventListener('keydown',e=>{if(e.code==='Space'&&e.isTrusted&&!e.repeat){
presses++;frame(last+16);publish();}});publish();
`;
const provider=`export function make(canvas){
function render(state,dtMs){const dt=Math.max(0,Math.min(dtMs,200))/1000;return dt;}
return {canvas,render};
}
`;
const oldText='renderer.render(state,acc)',newText='renderer.render(state,dt*1000)';
const fixed=main.replace(oldText,newText);
const monitored=['apps/agent/module-link-analysis.ts','apps/agent/module-call-source.ts',
  'apps/agent/module-return-source.ts','apps/agent/module-link-context.ts','apps/agent/project-module-links.ts',
  'apps/agent/sandbox.ts','apps/agent/tool-context.ts','apps/agent/playtest-tools.ts','apps/agent/playtests.ts',
  'apps/desktop/playtest-worker.cjs','packages/shared/model-budget.ts',
  'dist/agent/server.js','dist/api/server.js','dist/runtime/file-worker.cjs',
  'tests/module-expression-source-main-native.test.ts'];
const sources=async()=>Promise.all([...monitored,...await readFile(
  new URL('../apps/agent/module-expression-source.ts',import.meta.url)).then(()=>['apps/agent/module-expression-source.ts'],()=>[])]
  .map(async path=>({path,sha256:sha(await readFile(path))})));

test('ordinary native Main reads original expressions and repairs conversion before identical input',{
  skip:process.platform!=='darwin',timeout:100000,
},async()=>{
  const runtime=process.env.LIGHTMAO_BUILT_EXPRESSION_SOURCE_TEST==='1'?'dist':'source';
  const createApi:typeof sourceApi=runtime==='dist'
    ?(await import(new URL('../dist/api/server.js',import.meta.url).href)).createApi:sourceApi;
  const createLocalAgent:typeof sourceAgent=runtime==='dist'
    ?(await import(new URL('../dist/agent/server.js',import.meta.url).href)).createLocalAgent:sourceAgent;
  const root=await realpath(await mkdtemp('/tmp/lm-expression-main-'));
  const retain=process.env.LIGHTMAO_EXPRESSION_SOURCE_EVIDENCE==='1',before=await sources();
  const wires:any[]=[],errors:string[]=[];
  let passed=false,owner='',project:Project|undefined,session:SessionView|undefined,run:Run|undefined;
  let originalRef='',originalJob='';
  const message=(b:any,id:string)=>{
    const m=b.messages.find((m:any)=>m.role==='tool'&&m.tool_call_id===id);
    assert(m,'actual next Main request must retain '+id);return text(m.content);
  };
  const value=(b:any,id:string)=>{
    const t=message(b,id);return JSON.parse(t.slice(t.indexOf('{'),t.lastIndexOf('\n详情引用 ')));
  };
  const page=(b:any,id:string)=>{
    const shown=message(b,id),start=shown.indexOf('{\n  "ref"'),end=shown.indexOf('\n}\n',start)+3;
    assert(start>=0&&end>start);
    const metadata=JSON.parse(shown.slice(start,end));
    const footer=shown.lastIndexOf('\n详情引用 ');
    const content=shown.slice(end,footer<0?undefined:footer);
    assert.equal(content.length,(metadata.nextOffset??metadata.totalChars)-metadata.offset);
    return {metadata,content};
  };
  let expressionPrefix='';
  const play={goal:'Verify actual returned renderer step conversion',maxSteps:3,maxDurationSeconds:30,
    audioSampleSeconds:0,actionRules:[{when:[{field:'presses',op:'eq',value:0}],actionId:'step'}],
    stopWhen:{all:[{field:'presses',op:'eq',value:1}]},
    assertions:[{field:'renderStep',op:'gte',value:0.015},{field:'renderStep',op:'lte',value:0.017}]};
  const upstream=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
      const raw=Buffer.concat(chunks).toString(),body=JSON.parse(raw),count=wires.length+1;
      const wire:any={body:raw,sha256:sha(raw),bytes:Buffer.byteLength(raw)};wires.push(wire);
      assert.equal(req.url,'/api/v3/chat/completions');assert.equal(body.stream,true);
      let calls:[string,string,object][]=[];
      if(count===1)calls=[['call-before-play','run_browser_playtest',play]];
      else if(count===2){
        const shown=message(body,'call-before-play');assert(shown.includes(' · failed · 版本 '));
        originalJob=shown.match(/\n([a-f0-9-]{36}) · failed · 版本 /)![1];
        calls=[['call-inspect','inspect_module_links',{path:'src/main.js'}]];
      }else if(count===3){
        const r=value(body,'call-inspect').moduleLinks;
        assert(r.expressionEvidenceInArchive>0,'actual Main must receive expression archive availability');
        const o=r.returnedMethodObservations[0];assert.equal(o.requested,'render');
        assert.deepEqual(o.parameters,['state','dtMs']);assert.equal(o.executionObserved,false);
        assert.equal(o.providerSha256,sha(provider));assert.equal(o.fileSha256,sha(main));
        originalRef=message(body,'call-inspect').match(/\n详情引用 ([a-f0-9]{64})/)![1];
        calls=[['call-expressions','read_tool_result',{ref:originalRef,view:'result',limit:4000}]];
      }else if(count===4){
        const p=page(body,'call-expressions');assert.equal(p.metadata.offset,0);
        assert.equal(p.metadata.nextOffset,4000);expressionPrefix=p.content;
        calls=[['call-expression-tail','read_tool_result',{
          ref:originalRef,view:'result',offset:p.metadata.nextOffset,limit:4000}]];
      }else if(count===5){
        const p=page(body,'call-expression-tail');assert.equal(p.metadata.offset,4000);
        assert.equal(p.metadata.nextOffset,null);
        const r=JSON.parse(expressionPrefix+p.content),e=r.returnedMethodObservations[0].expressionEvidence;
        assert.equal(e.association,'lexical-source-occurrences-only');
        assert.equal(e.arguments[1].expression,'acc');
        assert(e.arguments[1].bindings.some((b:any)=>b.expression==='acc+=dt'));
        assert(e.arguments[1].bindings.some((b:any)=>b.expression==='(now-last)/1000'));
        assert(e.parameterExpressions.some((p:any)=>p.parameterIndex===1&&
          p.expression==='Math.max(0,Math.min(dtMs,200))/1000'));
        calls=[['call-read-main','read_file',{path:'src/main.js',offset:0,limit:4000}],
          ['call-read-provider','read_file',{path:'src/renderer.js',offset:0,limit:4000}]];
      }else if(count===6){
        const page=message(body,'call-read-main'),definition=message(body,'call-read-provider');
        const fileSha=page.match(/SHA ([a-f0-9]{64})/)?.[1]||
          page.match(/"sha256":"([a-f0-9]{64})"/)?.[1]||'';
        assert.equal(fileSha,sha(main));assert(page.includes(oldText));
        assert(definition.includes('Math.max(0,Math.min(dtMs,200))/1000'));
        calls=[['call-repair','edit_file',{path:'src/main.js',expectedSha256:fileSha,oldText,newText}]];
      }else if(count===7){
        assert.equal(value(body,'call-repair').writeApplied,true);
        assert(!body.messages.some((m:any)=>m.role==='tool'&&
          ['call-inspect','call-expressions','call-expression-tail'].includes(m.tool_call_id)));
        calls=[['call-historical','read_tool_result',{ref:originalRef,view:'result',limit:4000}]];
      }else if(count===8){
        assert(!body.messages.some((m:any)=>m.role==='tool'&&m.tool_call_id==='call-historical'));
        calls=[['call-current','inspect_module_links',{path:'src/main.js'}]];
      }else if(count===9){
        const r=value(body,'call-current').moduleLinks,o=r.returnedMethodObservations[0];
        assert(r.expressionEvidenceInArchive>0);assert.equal(o.fileSha256,sha(fixed));
        assert.equal(o.providerSha256,sha(provider));calls=[['call-after-play','run_browser_playtest',play]];
      }else{
        assert.equal(count,10);assert(message(body,'call-after-play').includes(' · passed · 版本 '));
        assert(!body.messages.some((m:any)=>m.role==='tool'&&m.tool_call_id==='call-before-play'));
      }
      for(const [,name]of calls)assert(body.tools.some((t:any)=>t.function.name===name),name);
      const delta=calls.length?{role:'assistant',tool_calls:calls.map(([id,name,args],n)=>({
        index:n,id,type:'function',function:{name,arguments:JSON.stringify(args)},
      }))}:{role:'assistant',content:'按原始表达式修复转换并通过相同真实输入；完整游戏未验收。'};
      const frame=(v:object,finish:string|null)=>'data: '+JSON.stringify({
        id:'explicit-unbilled-expression-source',object:'chat.completion.chunk',
        choices:[{index:0,delta:v,finish_reason:finish}],
      })+'\n\n';
      const reply=frame(delta,null)+frame({},calls.length?'tool_calls':'stop')+'data: [DONE]\n\n';
      wire.reply={body:reply,bytes:Buffer.byteLength(reply),sha256:sha(reply)};
      res.writeHead(200,{'content-type':'text/event-stream'}).end(reply);
    }catch(error){
      errors.push(error instanceof Error?error.message:String(error));
      if(!res.headersSent)res.writeHead(500);res.end('Explicit unbilled expression fixture rejected request');
    }
  });
  await new Promise<void>(done=>upstream.listen(0,'127.0.0.1',done));
  const api=await createApi({dataDir:root,demo:true,arkKey:'explicit-unbilled-expression-source',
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
      payload:{name:'Unpaid expression source fixture',engine:'Web'}})).json<Project>();
    await mkdir(join(project.root,'src'),{recursive:true});
    for(const [path,content]of [['index.html',index],['src/main.js',main],['src/renderer.js',provider]])
      await writeFile(join(project.root,path),content);
    session=(await local.app.inject({method:'POST',url:'/local/sessions',headers,
      payload:{projectId:project.id}})).json<SessionView>();
    const started=await local.app.inject({method:'POST',url:`/local/sessions/${session.id}/runs`,headers,
      payload:{prompt:'试玩现有 JavaScript 程序，读取工厂返回方法参数与表达式源码及变量赋值来源，修复转换并重放相同按键。',
        mode:'ark',workMode:'act'}});
    assert.equal(started.statusCode,200,started.body);run=started.json<Run>();
    const deadline=Date.now()+65000;
    while(!errors.length&&Date.now()<deadline&&local.store.get<Run>('run',run.id,owner)?.status==='running')
      await delay(25);
    assert.deepEqual(errors,[]);run=local.store.get<Run>('run',run.id,owner)!;
    assert.equal(run.status,'completed',run.error);assert.equal(wires.length,10);
    assert.equal(await readFile(join(project.root,'src/main.js'),'utf8'),fixed);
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
        protocol:'native-module-expression-source-v1',passed,runtime,root,owner,project,sessionId:session?.id,
        run,wires,gatewayWires,errors,playtests,originalRef,originalJob,fixtureSources:{index,main,provider,fixed},
        sourceAtStart:before,sourceAtEnd:after,fixtureAuthored:true,realProviderCalls:0,generationSubmissions:0,
        perceptionSubmissions:0,evaluatedCaseWrites:0,productionBudgetsChanged:false,grantsAcceptance:false,
        fullGoalComplete:false,
      },null,2)+'\n',{flag:'wx',mode:0o600});
      console.log(JSON.stringify({evidence,passed,requests:wires.length,errors}));
    }
    assert.deepEqual(after,before);if(!retain)await rm(root,{recursive:true,force:true});
  }
});
