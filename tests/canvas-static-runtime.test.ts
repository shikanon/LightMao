import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,mkdir,readFile,writeFile,rm,symlink,link} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {encodePng} from '../packages/shared/rgba-png.ts';
import {IsolatedExecutor} from '../apps/agent/isolation.ts';
import {createGameAssetTools} from '../apps/agent/game-asset-tools.ts';
import {dispatchedFileMutationTargets} from '../apps/agent/source-mutation.ts';

const hash=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const png=encodePng({width:32,height:16,data:Buffer.alloc(32*16*4,255)});
const manifest=()=>({
  version:1,pipelineVersion:'game-assets-v1',kind:'sprite_sheet',config:{usage:'tiles'},
  atlases:[{file:'atlas-0.png',sha256:hash(png),width:32,height:16}],
  frames:['hero','icon'].map((name,index)=>({
    index,name,atlas:'atlas-0.png',file:name+'.png',sha256:hash(name),
    rect:{x:index*16,y:0,width:16,height:16},pivot:{x:8,y:12},
  })),
});
async function fixture(work:(f:{
  root:string;install:(m?:any,outputDir?:string,extra?:object)=>Promise<any>;executor:IsolatedExecutor;
})=>Promise<void>){
  const directory=await realpath(await mkdtemp('/tmp/lm-canvas-static-runtime-')),root=join(directory,'project');
  await mkdir(root);const executor=new IsolatedExecutor(join(directory,'runtime'));
  try{
    const status=await executor.ready();assert.equal(status.available,true,status.error);
    await mkdir(join(root,'prepared tiles'));await writeFile(join(root,'prepared tiles/atlas-0.png'),png);
    const [tool]=createGameAssetTools({root,executor,allowed:['prepare_game_asset']});
    const install=async(m:any=manifest(),outputDir='runtime/tiles',extra:object={})=>{
      const source=JSON.stringify(m);await writeFile(join(root,'prepared tiles/manifest.json'),source);
      const result=await tool.execute('static-runtime',{
        mode:'canvas-tiles-runtime',sourcePath:'prepared tiles/manifest.json',
        expectedSourceSha256:hash(source),outputDir,...extra,
      });
      return JSON.parse((result.content[0] as {text:string}).text);
    };
    await work({root,install,executor});
  }finally{await executor.close();await rm(directory,{recursive:true,force:true});}
}
const options={skip:process.platform!=='darwin',timeout:30000};

test('isolated static installer preserves manifest names and refuses stale source/pages or overwrite',options,
  async()=>fixture(async({root,install})=>{
    const first=await install();assert.equal(first.protocol,'lightmao-canvas-tiles-v1');
    assert.deepEqual(first.names,['hero','icon']);assert.equal(first.frameCount,2);
    assert.equal(first.grantsAcceptance,false);assert.equal(first.tileAvailability,'no-tile-binding');
    const source=await readFile(join(root,first.path),'utf8');assert.equal(hash(source),first.sha256);
    assert(source.includes('prepared%20tiles/atlas-0.png'));assert.deepEqual(await install(),first);
    assert.match((await install(undefined,'runtime/stale',{expectedSourceSha256:'0'.repeat(64)})).error,/清单SHA不匹配/u);
    await assert.rejects(readFile(join(root,'runtime/stale/canvas-tiles.mjs')),{code:'ENOENT'});
    await writeFile(join(root,first.path),'existing source');
    assert.match((await install()).error,/已有不同内容/u);assert.equal(await readFile(join(root,first.path),'utf8'),'existing source');
    await writeFile(join(root,'prepared tiles/atlas-0.png'),'changed');
    assert.match((await install(undefined,'runtime/changed')).error,/图集SHA不匹配/u);
    await assert.rejects(readFile(join(root,'runtime/changed/canvas-tiles.mjs')),{code:'ENOENT'});
  }));

test('static installer keeps failed tile names unavailable and validates the complete partition',options,
  async()=>fixture(async({install})=>{
    const m={...manifest(),tileBinding:{ready:[{index:0,name:'hero',file:'hero.png',sha256:hash('hero')}],failed:[1]}};
    const result=await install(m);assert.deepEqual(result.names,['hero']);assert.deepEqual(result.unavailableNames,['icon']);
    assert.equal(result.tileAvailability,'manifest-tile-binding');assert.equal(result.frameCount,1);
    for(const tileBinding of [
      {...m.tileBinding,failed:[]},
      {...m.tileBinding,failed:[0]},
      {...m.tileBinding,ready:[{...m.tileBinding.ready[0],name:'different'}]},
      {...m.tileBinding,ready:[{...m.tileBinding.ready[0],sha256:'0'.repeat(64)}]},
      {...m.tileBinding,ready:[],failed:[0,1]},
    ])assert.match((await install({...m,tileBinding},'runtime/invalid')).error,/tileBinding/u);
  }));

test('static mode refuses animation, duplicate identity, unmapped pages, bad bounds and pixel budget',options,
  async()=>fixture(async({root,install})=>{
    await writeFile(join(root,'prepared tiles/atlas-1.png'),png);
    const base=manifest();
    const cases=[
      {...base,config:{usage:'animation'}},
      {...base,config:{}},
      {...base,kind:'ultimate_video'},
      {...base,frames:[base.frames[0],{...base.frames[1],name:'hero'}]},
      {...base,frames:[base.frames[0],{...base.frames[1],index:0}]},
      {...base,frames:[base.frames[0],{...base.frames[1],atlas:'other.png'}]},
      {...base,atlases:[...base.atlases,...base.atlases]},
      {...base,atlases:[{...base.atlases[0],file:'../atlas-0.png'}]},
      {...base,frames:[{...base.frames[0],pivot:{x:17,y:12}},base.frames[1]]},
      {...base,frames:[{...base.frames[0],rect:{x:30,y:0,width:16,height:16}},base.frames[1]]},
      {...base,atlases:[{...base.atlases[0],width:8192,height:8192},{...base.atlases[0],file:'atlas-1.png'}],
        frames:[{...base.frames[0],rect:{x:0,y:0,width:8192,height:8192}},{...base.frames[1],atlas:'atlas-1.png'}]},
    ];
    for(const m of cases){const r=await install(m,'runtime/invalid');assert(r.error);assert(!r.path);}
    const icon=await install({...base,kind:'icon_sheet',config:{}},'runtime/icons');
    assert.deepEqual(icon.names,['hero','icon']);
  }));

test('static worker rejects symlink/hardlink pages and protected or ambiguous output paths',options,
  async()=>fixture(async({root,install})=>{
    await writeFile(join(root,'original.png'),png);await rm(join(root,'prepared tiles/atlas-0.png'));
    await symlink('../original.png',join(root,'prepared tiles/atlas-0.png'));
    assert((await install()).error);
    await rm(join(root,'prepared tiles/atlas-0.png'));await link(join(root,'original.png'),join(root,'prepared tiles/atlas-0.png'));
    assert((await install()).error);
    for(const dir of ['../runtime','docs/password','runtime/'])
      assert((await install(undefined,dir)).error);
    assert.deepEqual(dispatchedFileMutationTargets('install_canvas_tiles',{outputDir:'runtime/tiles'}),['runtime/tiles/canvas-tiles.mjs']);
    assert.deepEqual(dispatchedFileMutationTargets('install_canvas_tiles',{outputDir:'../runtime'}),[]);
  }));

test('generated module loads exact bytes once, retains pivot/styles, exposes no animation and disposes',options,
  async()=>fixture(async({root,install})=>{
    const m={...manifest(),tileBinding:{ready:[{index:0,name:'hero',file:'hero.png',sha256:hash('hero')}],failed:[1]}};
    const installed=await install(m),oldFetch=globalThis.fetch,oldImage=(globalThis as any).Image;
    const requests:string[]=[],blobUrls:string[]=[],revoked:string[]=[];
    const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
    class Image {
      src='';naturalWidth=32;naturalHeight=16;
      async decode(){assert(this.src.startsWith('blob:'));assert.equal((await oldFetch(this.src)).status,200);}
    }
    globalThis.fetch=(async(url:any)=>{requests.push(String(url));return new Response(Uint8Array.from(png));}) as typeof fetch;
    (globalThis as any).Image=Image;
    URL.createObjectURL=blob=>{const url=oldCreate(blob);blobUrls.push(url);return url;};
    URL.revokeObjectURL=url=>{revoked.push(url);oldRevoke(url);};
    try{
      const mod=await import(pathToFileURL(join(root,installed.path)).href);
      assert.equal(Object.hasOwn(mod,'loadCanvasAnimation'),false);
      const tiles=await mod.loadCanvasTiles();assert.deepEqual(tiles.names,['hero']);assert.deepEqual(tiles.unavailableNames,['icon']);
      assert.equal(requests.length,1);assert(requests[0].includes('prepared%20tiles/atlas-0.png'));
      assert.deepEqual(revoked,blobUrls);assert.equal(tiles.update,undefined);
      const draws:any[][]=[],ctx={drawImage:(...args:any[])=>draws.push(args),globalAlpha:0.4,fillStyle:'#102030'};
      assert.equal(tiles.draw(ctx,'hero',{x:88,y:122,width:96,height:96}),0);
      assert.deepEqual(draws[0].slice(1),[0,0,16,16,40,50,96,96]);assert.equal(ctx.globalAlpha,0.4);assert.equal(ctx.fillStyle,'#102030');
      assert.throws(()=>tiles.draw(ctx,'icon',{x:0,y:0,width:16,height:16}),/unavailable/u);
      assert.throws(()=>tiles.draw(ctx,'hero',{x:NaN,y:0,width:16,height:16}),/placement/u);
      tiles.dispose();tiles.dispose();assert.equal(draws[0][0].src,'');
      assert.throws(()=>tiles.draw(ctx,'hero',{x:0,y:0,width:16,height:16}),/disposed/u);
    }finally{globalThis.fetch=oldFetch;(globalThis as any).Image=oldImage;URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;}
  }));

test('generated module rejects HTTP, short/long/same-length altered bytes and wrong decoded dimensions',options,
  async()=>fixture(async({root,install})=>{
    const installed=await install(),mod=await import(pathToFileURL(join(root,installed.path)).href);
    const oldFetch=globalThis.fetch,oldImage=(globalThis as any).Image;
    let decodes=0;
    (globalThis as any).Image=class {src='';naturalWidth=33;naturalHeight=16;async decode(){decodes++;}};
    const altered=Buffer.from(png);altered[20]^=1;
    try{
      for(const [body,status,error]of [
        [png,404,/HTTP/u],[png.subarray(0,png.length-1),200,/byte length/u],
        [Buffer.concat([png,Buffer.from([0])]),200,/byte length/u],[altered,200,/SHA changed/u],
      ] as const){
        globalThis.fetch=(async()=>new Response(Uint8Array.from(body),{status})) as typeof fetch;
        await assert.rejects(mod.loadCanvasTiles(),error);assert.equal(decodes,0);
      }
      globalThis.fetch=(async()=>new Response(Uint8Array.from(png))) as typeof fetch;
      await assert.rejects(mod.loadCanvasTiles(),/dimensions changed/u);assert.equal(decodes,1);
    }finally{globalThis.fetch=oldFetch;(globalThis as any).Image=oldImage;}
  }));
