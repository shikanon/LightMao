import {createHash} from 'node:crypto';
import {basename,dirname,join,relative} from 'node:path/posix';
import {z} from 'zod';
import {placementAtlas} from './playtest-asset-placement.ts';
import {resourcePath} from './resource-leases.ts';
import {maxPagedProjectTextBytes,projectFileDigest,readProjectFile,writeProjectFile} from './sandbox.ts';

export const canvasTilesInput=z.object({
  mode:z.literal('canvas-tiles-runtime'),
  sourcePath:z.string().min(1).max(400),
  expectedSourceSha256:z.string().regex(/^[a-f0-9]{64}$/u),
  outputDir:z.string().min(1).max(300).refine(p=>!p.endsWith('/')),
}).strict();
const sha=z.string().regex(/^[a-f0-9]{64}$/u);
const index=z.number().int().min(0).max(127);
const manifestInput=z.object({
  version:z.literal(1),pipelineVersion:z.literal('game-assets-v1'),
  kind:z.enum(['sprite_sheet','icon_sheet']),
  config:z.object({usage:z.enum(['tiles','animation']).optional()}).optional(),
  atlases:z.array(z.object({file:z.string()})).min(1).max(128),
  frames:z.array(z.object({
    index,name:z.string().min(1).max(80),atlas:z.string(),
    file:z.string().optional(),sha256:sha.optional(),
  })).min(1).max(128),
  tileBinding:z.object({
    ready:z.array(z.object({index,name:z.string(),file:z.string(),sha256:sha})).max(128),
    failed:z.array(index).max(128),
  }).optional(),
});

// Decode the exact verified response bytes, never a second mutable URL load.
// Host diagnostics can separately bind observed blob bytes to a unique PNG
// snapshot file. Runtime verification itself never grants that identity.
const runtimeSource=String.raw`
async function decodePage(page) {
  const url = new URL(page.url, import.meta.url).href;
  const response = await fetch(url);
  if (!response.ok) throw Error('Atlas HTTP ' + response.status + ': ' + url);
  if (!response.body) throw Error('Atlas response has no body: ' + url);
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > page.bytes) throw Error('Atlas byte length changed: ' + url);
      chunks.push(value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  if (size !== page.bytes) throw Error('Atlas byte length changed: ' + url);
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  if (!globalThis.crypto?.subtle) throw Error('Atlas SHA verification requires a secure local preview');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  if (sha !== page.sha256) throw Error('Atlas SHA changed: ' + url);
  const blobUrl = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
  const image = new Image();
  try {
    image.src = blobUrl;
    await image.decode();
    if (image.naturalWidth !== page.width || image.naturalHeight !== page.height)
      throw Error('Atlas dimensions changed: ' + url);
    return image;
  } catch (error) { image.src = ''; throw error; }
  finally { URL.revokeObjectURL(blobUrl); }
}

export async function loadCanvasTiles() {
  const images = [];
  try { for (const page of pages) images.push(await decodePage(page)); }
  catch (error) { images.forEach(image => { image.src = ''; }); throw error; }
  const byName = new Map(frames.map(frame => [frame.name, frame]));
  let disposed = false;
  return {
    usage:'tiles', frameCount:frames.length,
    names:Object.freeze(frames.map(frame => frame.name)),
    unavailableNames:Object.freeze(unavailableNames.slice()),
    draw(ctx, name, {x, y, width, height}) {
      if (disposed) throw Error('Canvas tiles disposed');
      const frame = byName.get(name);
      if (!frame) throw Error('Canvas tile unavailable: ' + String(name));
      if (typeof ctx?.drawImage !== 'function' ||
          ![x,y,width,height].every(Number.isFinite) || width<=0 || height<=0)
        throw Error('Invalid Canvas tile context or placement');
      const {page,rect,pivot} = frame;
      ctx.drawImage(images[page], rect.x,rect.y,rect.width,rect.height,
        x-width*pivot.x/rect.width, y-height*pivot.y/rect.height, width,height);
      return frame.index;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      images.forEach(image => { image.src = ''; });
      images.length = 0;
    },
  };
}
`;

export async function installCanvasTiles(root:string,raw:unknown){
  const {sourcePath,expectedSourceSha256,outputDir}=canvasTilesInput.parse(raw);
  const path=resourcePath(outputDir+'/canvas-tiles.mjs');
  if(basename(resourcePath(sourcePath))!=='manifest.json')
    throw Error('Canvas静态格接入需要已处理素材包的manifest.json');
  const source=await readProjectFile(root,sourcePath,undefined,maxPagedProjectTextBytes);
  const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
  if(hash(source)!==expectedSourceSha256)throw Error('素材清单SHA不匹配，未写入运行模块');
  const manifest:unknown=JSON.parse(source),parsed=manifestInput.parse(manifest);
  if(parsed.config?.usage==='animation'||parsed.kind==='sprite_sheet'&&parsed.config?.usage!=='tiles')
    throw Error('静态角色格必须声明usage:tiles；动画使用canvas-runtime');
  if(new Set(parsed.atlases.map(p=>p.file)).size!==parsed.atlases.length||
    new Set(parsed.frames.map(f=>f.index)).size!==parsed.frames.length||
    new Set(parsed.frames.map(f=>f.name)).size!==parsed.frames.length||
    parsed.frames.some(f=>!parsed.atlases.some(p=>p.file===f.atlas)))
    throw Error('静态素材图集页、帧号、名称或图集映射不唯一');
  const ready=parsed.tileBinding?.ready;
  if(ready){
    const failed=parsed.tileBinding!.failed;
    if(!ready.length||new Set(ready.map(f=>f.index)).size!==ready.length||
      new Set(failed).size!==failed.length||ready.length+failed.length!==parsed.frames.length||
      ready.some(r=>!parsed.frames.some(f=>f.index===r.index&&f.name===r.name&&f.file===r.file&&f.sha256===r.sha256))||
      failed.some(i=>ready.some(r=>r.index===i)||!parsed.frames.some(f=>f.index===i)))
      throw Error('静态格tileBinding.ready/failed与原帧身份不一致');
  }
  const available=new Set(ready?.map(f=>f.index)??parsed.frames.map(f=>f.index));
  const pages=[],atlasFiles=[],cells=new Map<number,{page:number;rect:object;pivot:object}>();
  let atlasBytes=0,totalPixels=0;
  for(const {file}of parsed.atlases){
    if(basename(file)!==file||!/^[\w-]+\.png$/u.test(file))
      throw Error('素材图集必须使用同目录的本地PNG文件名');
    const atlasPath=resourcePath(join(dirname(sourcePath),file));
    const {page,cells:atlasCells}=placementAtlas(manifest,sourcePath,expectedSourceSha256,atlasPath);
    const digest=await projectFileDigest(root,atlasPath);
    if(digest.sha256!==page.sha256)throw Error('素材图集SHA不匹配：'+atlasPath);
    atlasBytes+=digest.bytes;totalPixels+=page.width*page.height;
    if(atlasBytes>64*1024*1024||totalPixels>64*1024*1024)
      throw Error('素材图集超过64MiB或64M解码像素，请按角色拆包');
    for(const frame of atlasCells.values())cells.set(frame.index,{page:pages.length,rect:frame.rect,pivot:frame.pivot});
    pages.push({url:relative(dirname(path),atlasPath).split('/').map(encodeURIComponent).join('/'),
      sha256:digest.sha256,bytes:digest.bytes,width:page.width,height:page.height});
    atlasFiles.push({...digest,width:page.width,height:page.height});
  }
  const frames=parsed.frames.filter(f=>available.has(f.index)).map(({index,name})=>({index,name,...cells.get(index)!}));
  const unavailableNames=parsed.frames.filter(f=>!available.has(f.index)).map(f=>f.name);
  const content='// LightMao Canvas static tiles · manifest SHA '+expectedSourceSha256+'\n'+
    'const pages = '+JSON.stringify(pages)+';\nconst frames = '+JSON.stringify(frames)+
    ';\nconst unavailableNames = '+JSON.stringify(unavailableNames)+';\n'+runtimeSource;
  const sha256=hash(content);
  try{await writeProjectFile(root,path,content,undefined,null);}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    if((await projectFileDigest(root,path)).sha256!==sha256)
      throw Error('运行模块已有不同内容，请使用新目录；未覆盖');
  }
  return {
    protocol:'lightmao-canvas-tiles-v1',path,sha256,bytes:Buffer.byteLength(content),
    manifestPath:sourcePath,manifestSha256:expectedSourceSha256,usage:'tiles',
    atlasPages:pages.length,frameCount:frames.length,names:frames.map(f=>f.name),unavailableNames,atlasFiles,
    load:'const tiles = await loadCanvasTiles(); // import from returned path',
    draw:'tiles.draw(ctx, name, {x, y, width, height}); // returns original frame index',
    placement:'x/y为清单pivot的画布坐标，width/height为整个帧尺寸；保留调用者的变换和绘制样式。',
    verification:'校验同一份图集字节SHA、长度和解码尺寸。试玩rendering页另核对实际blob字节与唯一快照PNG，缺证或歧义保持未知；HTTP、输入、同阶段截图分别核验。',
    tileAvailability:ready?'manifest-tile-binding':'no-tile-binding',grantsAcceptance:false,
  };
}
