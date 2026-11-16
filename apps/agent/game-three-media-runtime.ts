import { createHash } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path/posix';
import { z } from 'zod';
import { placementAtlas } from './playtest-asset-placement.ts';
import { resourcePath } from './resource-leases.ts';
import { maxPagedProjectTextBytes, projectFileDigest, readProjectFile, writeProjectFile } from './sandbox.ts';

export const threeMediaInput = z.object({
  mode: z.literal('three-runtime'),
  sourcePath: z.string().min(1).max(400),
  expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  outputDir: z.string().min(1).max(300),
}).strict();
export type ThreeMediaInput = z.infer<typeof threeMediaInput>;

export function threeMediaOutput(manifestSha256: string) {
  const outputDir = 'assets/lightmao-runtime/three-' + manifestSha256.slice(0, 20);
  return { outputDir, path: outputDir + '/three-atlas.mjs' };
}

const manifestInput = z.object({
  version: z.literal(1),
  pipelineVersion: z.literal('game-assets-v1'),
  kind: z.enum(['sprite_sheet', 'icon_sheet', 'ultimate_video']),
  fps: z.number().min(1).max(30).optional(),
  config: z.object({ usage: z.enum(['tiles', 'animation']).optional() }).optional(),
  atlases: z.array(z.object({ file: z.string() })).min(1).max(128),
  frames: z.array(z.object({
    index: z.number().int().min(0).max(127),
    name: z.string().min(1).max(80),
    durationMs: z.number().positive().max(10_000).optional(),
  })).min(1).max(128),
});

// No dependency copy and no game-specific placement or event schedule. The caller
// supplies the same pinned THREE namespace used by its renderer.
const runtimeSource = String.raw`
async function decodePage(page) {
  const url = new URL(page.url, import.meta.url).href;
  const response = await fetch(url);
  if (!response.ok) throw Error('Atlas HTTP ' + response.status + ': ' + url);
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== page.bytes) throw Error('Atlas byte length changed: ' + url);
  if (!globalThis.crypto?.subtle) throw Error('Atlas SHA verification requires a secure local preview');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  if (sha !== page.sha256) throw Error('Atlas SHA changed: ' + url);
  const blobUrl = URL.createObjectURL(new Blob([bytes], {type:'image/png'}));
  try {
    const image = new Image();
    image.src = blobUrl;
    await image.decode();
    if (image.naturalWidth !== page.width || image.naturalHeight !== page.height)
      throw Error('Atlas dimensions changed: ' + url);
    return image;
  } finally { URL.revokeObjectURL(blobUrl); }
}

export async function loadThreeAtlas(THREE) {
  if (!THREE?.Texture || !THREE?.Sprite || !THREE?.SpriteMaterial)
    throw Error('Pass the renderer Three.js namespace to loadThreeAtlas');
  const images = await Promise.all(pages.map(decodePage));
  const textures = [];
  try {
    for (const image of images) {
      const texture = new THREE.Texture(image);
      textures.push(texture);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = true;
      texture.generateMipmaps = false;
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.needsUpdate = true;
    }
  } catch (error) { textures.forEach(texture => texture.dispose()); throw error; }
  const instances = new Set();
  let disposed = false;
  function alive() { if (disposed) throw Error('Three atlas disposed'); }
  return {
    usage, frameCount:frames.length, names:frames.map(frame => frame.name), durationMs:sourceDurationMs,
    createSprite({width, height, frame=0, alphaTest=0.01, depthTest=true, renderOrder=0}) {
      alive();
      if (![width,height,alphaTest,renderOrder].every(Number.isFinite) ||
          width<=0 || height<=0 || alphaTest<0 || alphaTest>1 || typeof depthTest!=='boolean')
        throw Error('Invalid Three atlas sprite size or material options');
      const maps = new Map();
      const material = new THREE.SpriteMaterial({
        transparent:true, depthWrite:false, depthTest, alphaTest, toneMapped:false, fog:false,
      });
      const sprite = new THREE.Sprite(material);
      sprite.scale.set(width,height,1);
      sprite.renderOrder = renderOrder;
      let destroyed = false;
      function active() { alive(); if (destroyed) throw Error('Three atlas sprite disposed'); }
      const instance = {
        sprite,
        setFrame(index) {
          active();
          if (!Number.isInteger(index) || index<0 || index>=frames.length)
            throw Error('Three atlas frame index out of range');
          const {page,rect,pivot} = frames[index], dimensions = pages[page];
          let map = maps.get(page);
          if (!map) { map=textures[page].clone(); map.needsUpdate=true; maps.set(page,map); }
          // Half-texel inset avoids bleeding adjacent atlas cells with linear filtering.
          map.offset.set((rect.x+0.5)/dimensions.width,
            1-(rect.y+rect.height-0.5)/dimensions.height);
          map.repeat.set((rect.width-1)/dimensions.width,(rect.height-1)/dimensions.height);
          if (material.map!==map) { material.map=map; material.needsUpdate=true; }
          sprite.center.set(pivot.x/rect.width,1-pivot.y/rect.height);
          sprite.visible = true;
          return index;
        },
        update(elapsedMs, {durationMs=sourceDurationMs, loop=false}={}) {
          active();
          if (usage!=='animation') throw Error('Static tiles require setFrame; they are not an animation');
          if (!Number.isFinite(elapsedMs) || elapsedMs<0 || !Number.isFinite(durationMs) ||
              durationMs<=0 || typeof loop!=='boolean')
            throw Error('Invalid Three atlas animation time');
          if (!loop && elapsedMs>=durationMs) { sprite.visible=false; return null; }
          const phase = (loop ? elapsedMs%durationMs : elapsedMs)/durationMs*sourceDurationMs;
          let first=0,last=frames.length-1;
          while (first<last) {
            const middle=Math.floor((first+last)/2);
            if (phase<frames[middle].endMs) last=middle;
            else first=middle+1;
          }
          return instance.setFrame(first);
        },
        dispose() {
          if (destroyed) return;
          destroyed=true;
          sprite.removeFromParent();
          material.dispose();
          maps.forEach(map => map.dispose());
          maps.clear();
          instances.delete(instance);
        },
      };
      try { instance.setFrame(frame); }
      catch (error) { instance.dispose(); throw error; }
      instances.add(instance);
      return instance;
    },
    dispose() {
      if (disposed) return;
      instances.forEach(instance => instance.dispose());
      textures.forEach(texture => texture.dispose());
      disposed=true;
    },
  };
}
`;

export async function installThreeMedia(root: string, raw: unknown) {
  const { sourcePath, expectedSourceSha256, outputDir } = threeMediaInput.parse(raw);
  const path = resourcePath(outputDir + '/three-atlas.mjs');
  if (basename(resourcePath(sourcePath)) !== 'manifest.json')
    throw Error('Three.js素材接入需要已处理素材包的manifest.json');
  const source = await readProjectFile(root, sourcePath, undefined, maxPagedProjectTextBytes);
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  if (hash(source) !== expectedSourceSha256) throw Error('素材清单SHA不匹配，未写入运行模块');
  const manifest: unknown = JSON.parse(source);
  const parsed = manifestInput.parse(manifest);
  const usage = parsed.config?.usage ?? (parsed.kind === 'icon_sheet' || parsed.frames.length === 1 ? 'tiles' : 'animation');
  if (usage === 'animation' && (parsed.kind === 'icon_sheet' || parsed.frames.length < 2))
    throw Error('动画清单需要至少两个真实动作帧，静态格不能作为动画');
  if (parsed.kind === 'ultimate_video' && usage !== 'animation')
    throw Error('动作视频不能作为静态格接入');
  if (new Set(parsed.atlases.map(page => page.file)).size !== parsed.atlases.length)
    throw Error('素材图集页不唯一');
  const pages = [];
  const atlasFiles = [];
  const cells = new Map<number, { page: number; rect: object; pivot: object }>();
  let atlasBytes = 0, totalPixels = 0;
  for (const { file } of parsed.atlases) {
    if (basename(file) !== file || !/^[\w-]+\.png$/iu.test(file))
      throw Error('素材图集必须使用同目录的本地PNG文件名');
    const atlasPath = resourcePath(join(dirname(sourcePath), file));
    const { page, cells: atlasCells } = placementAtlas(manifest, sourcePath, expectedSourceSha256, atlasPath);
    const digest = await projectFileDigest(root, atlasPath);
    if (digest.sha256 !== page.sha256) throw Error('素材图集SHA不匹配：' + atlasPath);
    atlasBytes += digest.bytes; totalPixels += page.width * page.height;
    if (atlasBytes > 64 * 1024 * 1024 || totalPixels > 64 * 1024 * 1024)
      throw Error('素材图集超过64MiB或64M解码像素，请按角色或动作拆包');
    for (const frame of atlasCells.values())
      cells.set(frame.index, { page: pages.length, rect: frame.rect, pivot: frame.pivot });
    pages.push({
      url: relative(dirname(path), atlasPath).split('/').map(encodeURIComponent).join('/'),
      sha256: digest.sha256, bytes: digest.bytes, width: page.width, height: page.height,
    });
    atlasFiles.push({ ...digest, width: page.width, height: page.height });
  }
  let duration = 0;
  const frames = parsed.frames.sort((a, b) => a.index - b.index).map(({ index, name, durationMs }, order) => {
    const cell = cells.get(index);
    if (index !== order || !cell) throw Error('素材帧号不连续或没有唯一图集映射');
    duration += durationMs ?? 1000 / (parsed.fps ?? 12);
    return { ...cell, name, ...(usage === 'animation' ? { endMs: duration } : {}) };
  });
  const sourceDurationMs = usage === 'animation' ? duration : null;
  const content = '// LightMao Three atlas · manifest SHA ' + expectedSourceSha256 + '\n' +
    'const pages = ' + JSON.stringify(pages) + ';\n' +
    'const frames = ' + JSON.stringify(frames) + ';\n' +
    'const usage = ' + JSON.stringify(usage) + ';\n' +
    'const sourceDurationMs = ' + sourceDurationMs + ';\n' + runtimeSource;
  const sha256 = hash(content);
  try { await writeProjectFile(root, path, content, undefined, null); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await projectFileDigest(root, path)).sha256 !== sha256)
      throw Error('运行模块已有不同内容，请使用新目录；未覆盖');
  }
  return {
    protocol: 'lightmao-three-atlas-v1', path, sha256, bytes: Buffer.byteLength(content),
    manifestPath: sourcePath, manifestSha256: expectedSourceSha256, usage,
    atlasPages: pages.length, frameCount: frames.length, sourceDurationMs,
    atlasFiles,
    load: 'const atlas = await loadThreeAtlas(THREE); // import from returned path',
    create: 'const actor = atlas.createSprite({width, height, frame:0}); scene.add(actor.sprite); actor.sprite.position.set(x,y,z)',
    animate: usage === 'animation'
      ? 'actor.update(elapsedMs, {durationMs, loop:false}); // from actual gameplay event start' : null,
    placement: 'world position为帧pivot；width/height为完整帧的世界尺寸。静态用setFrame(index)。一次性动画结束隐藏sprite并返回null。Sprite是面向相机的2D图层；不证明完整3D模型。',
    verification: 'await全部本地图集SHA和尺寸校验；失败显式抛出。接线后同源码真实输入试玩，核对资源请求、同阶段像素、连续动作和实战音轨。',
    grantsAcceptance: false,
  };
}
