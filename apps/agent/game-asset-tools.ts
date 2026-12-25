import { Type } from 'typebox';
import { z } from 'zod';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Asset, GenerationJob } from '../../packages/shared/types.ts';
import { MAX_RGBA_DIMENSION } from '../../packages/shared/rgba-png.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { captureMediaFile, detectFfmpeg, probeMedia, runMediaProcess } from './media-runtime.ts';
import { resourcePath } from './resource-leases.ts';
import {
  decodePng,
  encodePng,
  cropGridWithLayout,
  gridSourceRect,
  inspectGridAlpha,
  allowedEmptyFrameMap,
  prepareFrame,
  fitFrameToLimit,
  inspectFrameAlpha,
  type GridLayout,
  type RgbaImage,
} from './game-asset-pixels.ts';
import type { AssetBundleFile } from './game-asset-bundle.ts';
import { canvasAnimationInput } from './game-animation-runtime.ts';
import { godotAnimationSource } from './game-godot-animation.ts';
import { threeMediaInput } from './game-three-media-runtime.ts';
import { eventAudioInput } from './game-event-audio.ts';
import { webAudioRuntimeInput } from './game-web-audio-runtime.ts';
import { canvasTilesInput } from './game-canvas-tiles-runtime.ts';
import { isStaticTileSheet, motionEdgeReviewWindows, terminalEffectFade } from './game-asset-qa-summary.ts';

const point = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const resourceName = z.string().regex(/^[A-Za-z0-9_-]{1,60}$/u);
const sourceCropInput = z
  .object({
    x: z
      .number()
      .int()
      .min(0)
      .max(MAX_RGBA_DIMENSION - 1),
    y: z
      .number()
      .int()
      .min(0)
      .max(MAX_RGBA_DIMENSION - 1),
    width: z.number().int().min(1).max(MAX_RGBA_DIMENSION),
    height: z.number().int().min(1).max(MAX_RGBA_DIMENSION),
  })
  .strict()
  .optional();
const sourceCropParameters = Type.Optional(
  Type.Object(
    {
      x: Type.Integer({ minimum: 0, maximum: MAX_RGBA_DIMENSION - 1 }),
      y: Type.Integer({ minimum: 0, maximum: MAX_RGBA_DIMENSION - 1 }),
      width: Type.Integer({ minimum: 1, maximum: MAX_RGBA_DIMENSION }),
      height: Type.Integer({ minimum: 1, maximum: MAX_RGBA_DIMENSION }),
    },
    {
      additionalProperties: false,
      description:
        '先选原图中已检查的整数像素矩形，再按网格切分。非等宽角色可逐个使用1×1，矩形要包含完整主体和边缘留白。仅支持静态图片，清单保留原图坐标。',
    },
  ),
);
const emptyAnimationFrames = z
  .array(
    z
      .object({
        index: z.number().int().min(0).max(127),
        reason: z.string().trim().min(1).max(240),
      })
      .strict(),
  )
  .max(128);
export const gameAssetInput = z
  .object({
    sourcePath: z.string().min(1).max(400),
    expectedSourceSha256: digest.optional(),
    outputDir: z.string().min(1).max(300),
    inspectionRef: digest.optional(),
    replaces: z.string().min(1).max(300).optional(),
    expectedReplacementManifestSha256: digest.optional(),
    kind: z.enum(['sprite_sheet', 'icon_sheet', 'ultimate_video']),
    usage: z.enum(['tiles', 'animation']).optional(),
    allowedEmptyFrames: emptyAnimationFrames.optional(),
    effectFadeOut: z.literal(true).optional(),
    columns: z.number().int().min(1).max(16).default(1),
    rows: z.number().int().min(1).max(16).default(1),
    count: z.number().int().min(1).max(128).optional(),
    margin: z.number().int().min(0).max(128).default(0),
    spacing: z.number().int().min(0).max(128).default(0),
    sourceCrop: sourceCropInput,
    atlasLayout: z.literal('source_grid').optional(),
    fps: z.number().int().min(1).max(30).default(12),
    maxFrameSize: z.number().int().min(1).max(2048).optional(),
    background: z.enum(['auto', 'alpha', 'chroma']).default('auto'),
    keyColor: z
      .union([z.string().regex(/^#[a-fA-F0-9]{6}$/), z.literal('sample-green')])
      .default('#00ff00'),
    keyMetric: z.enum(['rgb', 'chroma']).optional(),
    keyConnectivity: z.literal('boundary').optional(),
    matteSpeckMaxPixels: z.number().int().min(1).max(16).optional(),
    similarity: z.number().min(0.01).max(0.6).optional(),
    blend: z.number().min(0.01).max(0.4).default(0.12),
    feather: z.number().min(0).max(2).default(0.5),
    alphaFloor: z.number().int().min(0).max(16).optional(),
    pivot: point.optional(),
    frameAnchors: z.array(point).min(1).max(128).optional(),
    names: z.array(resourceName).min(1).max(128).optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.expectedReplacementManifestSha256 && !input.replaces)
      context.addIssue({ code: 'custom', path: ['expectedReplacementManifestSha256'], message: '原素材清单SHA需要同时提供replaces。' });
    if (
      input.keyColor === 'sample-green' &&
      (input.background !== 'chroma' ||
        input.kind === 'ultimate_video' ||
        input.usage === 'animation')
    )
      context.addIssue({
        code: 'custom',
        path: ['keyColor'],
        message: 'sample-green只用于明确声明background:chroma的静态格子；动画使用统一的实测颜色。',
      });
    const staticMatteOption = input.keyConnectivity ? 'keyConnectivity' : 'matteSpeckMaxPixels';
    if ((input.keyConnectivity || input.matteSpeckMaxPixels) &&
        (input.background !== 'chroma' || input.kind === 'ultimate_video' || input.usage === 'animation'))
      context.addIssue({
        code: 'custom',
        path: [staticMatteOption],
        message: staticMatteOption + '仅用于明确声明background:chroma的静态格子。单张静态角色用kind:sprite_sheet、usage:tiles、columns:1、rows:1；真实动画不能为使用静态抠图参数改成tiles。',
      });
    if (
      input.allowedEmptyFrames?.length &&
      (input.usage !== 'animation' || input.kind === 'icon_sheet')
    )
      context.addIssue({
        code: 'custom',
        message: '仅明确的animation用途可声明空白相位，图标不可豁免空格。',
      });
    if (input.effectFadeOut && (input.kind !== 'ultimate_video' || input.usage !== 'animation'))
      context.addIssue({
        code: 'custom',
        path: ['effectFadeOut'],
        message: 'effectFadeOut仅用于明确为一次性特效的ultimate_video动画。',
      });
  })
  .transform((input) => ({
    ...input,
    similarity: input.similarity ?? (input.kind === 'ultimate_video' ? 0.28 : 0.18),
  }));
export type GameAssetInput = z.input<typeof gameAssetInput>;
const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');

type ReadTileInspection = (ref: string) => {
  arguments: unknown;
  value: unknown;
  archiveSha256: string;
};
const imageDimension = z.number().int().min(1).max(MAX_RGBA_DIMENSION);
const gridObservation = z.object({
  inspected: z.literal(true),
  source: z.object({
    mime: z.literal('image/png'),
    byteVerification: z.literal('sha256-and-size'),
    bytes: z.number().int().positive(),
    sha256: digest,
    width: imageDimension,
    height: imageDimension,
  }),
  qa: z.object({
    version: z.literal('per-tile-alpha-qa-v1'),
    usage: z.enum(['tiles', 'animation']),
    tiles: z
      .array(
        z.object({
          index: z.number().int().min(0).max(127),
          name: resourceName,
          sourceRect: sourceCropInput.unwrap(),
        }),
      )
      .min(1)
      .max(128),
  }),
});

export function readGameAssetGridInspection(record: ReturnType<ReadTileInspection>) {
  const selected = gameAssetInspectionInput.parse(record.arguments);
  const actual = gridObservation.parse(record.value);
  const { columns, rows, margin, spacing, sourceCrop, names, usage, allowedEmptyFrames } =
    selected;
  const count = selected.count ?? columns * rows;
  if (
    usage !== actual.qa.usage ||
    !names ||
    names.length !== count ||
    new Set(names).size !== count ||
    actual.qa.tiles.length !== count ||
    actual.qa.tiles.some((tile, i) => tile.index !== i || tile.name !== names[i])
  )
    throw Error('inspectionRef需要明确声明用途及完整有序格名或帧名的原始PNG像素检查');
  allowedEmptyFrameMap(count, usage, allowedEmptyFrames);
  return {
    inspectionArchiveSha256: digest.parse(record.archiveSha256),
    fields: { columns, rows, count, margin, spacing, sourceCrop, names, usage, allowedEmptyFrames },
    source: actual.source,
    tiles: actual.qa.tiles,
  };
}

function gridBindingFor(
  input: GameAssetInput,
  request: z.infer<typeof gameAssetInput>,
  read?: ReadTileInspection,
) {
  const inspectionRef = request.inspectionRef;
  if (!inspectionRef) return;
  if (!read || request.kind === 'ultimate_video')
    throw Error('inspectionRef需要当前会话的PNG像素检查回执');
  const binding = readGameAssetGridInspection(read(inspectionRef));
  const fields = binding.fields;
  if (fields.usage === 'animation' && request.kind !== 'sprite_sheet')
    throw Error('动画帧的像素检查回执只用于sprite_sheet');
  for (const field of Object.keys(fields) as (keyof typeof fields)[])
    if (
      input[field] !== undefined &&
      JSON.stringify(request[field]) !== JSON.stringify(fields[field])
    )
      throw Error(`素材加工的${field}与像素检查回执不一致；沿用回执参数或重新检查`);
  return { ...binding, inspectionRef };
}

function previewHtml(manifest: Record<string, any>) {
  // All labels come from validated names; no model-produced executable text is interpolated.
  const data = JSON.stringify(manifest).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>透明素材与中心轴预览</title><style>
body{margin:24px;font:15px system-ui;background:#edeef0;color:#25282b}main{max-width:1000px;margin:auto}button,select{margin:6px;padding:8px}canvas{max-width:100%;border:1px solid #a9adb2;background:#fff}p{line-height:1.7}code{word-break:break-all}.warn{color:#875b14}</style><main><h2>透明素材与中心轴预览</h2><p id="summary"></p><button id="play">暂停</button><select id="bg"><option value="checker">棋盘</option><option value="black">黑底</option><option value="white">白底</option><option value="game">模拟游戏移动</option></select><select id="frame"></select><label><input type="checkbox" id="axis" checked>显示中心轴</label><br><canvas width="960" height="640"></canvas><p class="warn">像素检查不代表动作流畅、角色一致性或游戏内美术验收。固定轴线只证明绘制使用统一锚点；源图角色本身漂移时需要提供逐帧 frameAnchors 再校准。</p></main><script>
const m=${data},c=document.querySelector('canvas'),ctx=c.getContext('2d'),bg=document.querySelector('#bg'),sel=document.querySelector('#frame');let play=true,index=0,last=0;const images=m.frames.map(f=>{let i=new Image;i.src=f.file;return i});m.frames.forEach((f,n)=>sel.add(new Option(f.name,n)));document.querySelector('#summary').textContent=m.frames.length+' 帧 · '+m.frameSize.width+'×'+m.frameSize.height+' · '+m.fps+' FPS · 像素检查'+(m.qa.technicalPassed?'通过':'待处理');document.querySelector('#play').onclick=()=>{play=!play;document.querySelector('#play').textContent=play?'暂停':'播放'};sel.onchange=()=>{index=+sel.value;play=false};function loop(t){if(play&&t-last>1000/m.fps){index=(index+1)%images.length;sel.value=index;last=t}let mode=bg.value;ctx.fillStyle=mode==='black'?'#08090c':mode==='game'?'#23322b':'#fff';ctx.fillRect(0,0,c.width,c.height);if(mode==='checker')for(let y=0;y<c.height;y+=24)for(let x=0;x<c.width;x+=24){ctx.fillStyle=((x+y)/24)%2?'#d5d7da':'#f6f6f6';ctx.fillRect(x,y,24,24)}let p=m.pivot.pixels,scale=Math.min(1.5,540/m.frameSize.height,700/m.frameSize.width),x=mode==='game'?480+180*Math.sin(t/1500):480,y=530,flip=mode==='game'&&Math.cos(t/1500)<0?-1:1;ctx.save();ctx.translate(x,y);ctx.scale(flip*scale,scale);if(images[index]?.complete)ctx.drawImage(images[index],-p.x,-p.y);ctx.restore();if(document.querySelector('#axis').checked){ctx.strokeStyle='#fa5269';ctx.beginPath();ctx.moveTo(x,20);ctx.lineTo(x,620);ctx.moveTo(x-18,y);ctx.lineTo(x+18,y);ctx.stroke();ctx.fillStyle='#fa5269';ctx.fillText('角色 root / 大招共用锚点',x+8,32)}requestAnimationFrame(loop)}requestAnimationFrame(loop);</script></html>`;
}

/** Deterministic, local postprocessing. Paid generation remains a separate durable backend task. */
export async function prepareGameAsset(options: {
  root: string;
  executor: IsolatedExecutor;
  input: GameAssetInput;
  signal?: AbortSignal;
  beforeCommit?: () => Promise<void>;
  readTileInspection?: ReadTileInspection;
}) {
  const request = gameAssetInput.parse(options.input);
  const binding = gridBindingFor(options.input, request, options.readTileInspection);
  const input = binding ? gameAssetInput.parse({ ...options.input, ...binding.fields }) : request;
  resourcePath(input.sourcePath);
  resourcePath(input.outputDir);
  let previousTileNames: string[] | undefined;
  if (input.replaces) {
    resourcePath(input.replaces);
    if (input.replaces === input.outputDir || input.replaces.endsWith('/'))
      throw Error('替代旧素材时必须使用新的outputDir');
    const previous = await options.executor.file<{ tileNames?: string[] }>(
      options.root,
      false,
      'verify_game_asset_replacement',
      { path: input.replaces, kind: input.kind, usage: input.usage,
        expectedSha256: input.expectedReplacementManifestSha256 },
      options.signal,
    );
    previousTileNames = previous.tileNames;
  }
  if (input.outputDir.endsWith('/') || input.sourcePath.startsWith(input.outputDir + '/'))
    throw Error('sourcePath不能位于输出目录内，outputDir不要以/结尾');
  if (input.kind !== 'ultimate_video' && input.columns * input.rows > 128)
    throw Error('单批最多128帧');
  if (
    input.kind === 'ultimate_video' &&
    (input.columns !== 1 ||
      input.rows !== 1 ||
      input.count !== undefined ||
      input.sourceCrop ||
      input.atlasLayout)
  )
    throw Error('视频按真实时长和fps提取完整帧，不支持网格布局或sourceCrop');
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(180000),
  ]);
  const isolation = await options.executor.ready();
  if (!isolation.available)
    throw Error(isolation.error || '素材处理隔离运行器不可用，尚未写入工程');
  const binary = await detectFfmpeg();
  if (!binary) throw Error('未发现FFmpeg，请在诊断中配置LIGHTMAO_FFMPEG_PATH；尚未写入工程');
  const scratch = await mkdtemp(join(tmpdir(), 'lightmao-game-asset-'));
  try {
    const source = await captureMediaFile(
      options.executor,
      options.root,
      input.sourcePath,
      join(scratch, 'source'),
      signal,
    );
    if (input.expectedSourceSha256 && source.sha256 !== input.expectedSourceSha256)
      throw Error('素材源文件字节已变化，与本次交接的SHA不符。');
    if (
      binding &&
      (source.sha256 !== binding.source.sha256 || source.bytes !== binding.source.bytes)
    )
      throw Error('源文件字节与像素检查回执不一致；请重新检查当前源图');
    await mkdir(join(scratch, 'decoded'));
    await runMediaProcess(
      options.executor,
      binary,
      scratch,
      [
        '-v',
        'error',
        '-max_pixels',
        '16777216',
        '-i',
        'source/content',
        '-an',
        '-sn',
        '-dn',
        '-vf',
        input.kind === 'ultimate_video'
          ? `fps=${input.fps},scale=w='min(512,iw)':h='min(512,ih)':force_original_aspect_ratio=decrease`
          : 'format=rgba',
        '-frames:v',
        input.kind === 'ultimate_video' ? '129' : '1',
        '-pix_fmt',
        'rgba',
        '-threads',
        '1',
        'decoded/frame-%03d.png',
      ],
      signal,
    );
    const decodedPaths = (await readdir(join(scratch, 'decoded')))
      .filter((f) => /^frame-\d+\.png$/.test(f))
      .sort();
    if (!decodedPaths.length || decodedPaths.length > 128)
      throw Error('素材没有可解码帧或超过128帧；请缩短视频或降低fps，不可默默截断');
    let imageFrames: RgbaImage[] | undefined, grid: GridLayout | undefined;
    if (input.kind !== 'ultimate_video') {
      const decoded = decodePng(await readFile(join(scratch, 'decoded', decodedPaths[0])));
      if (
        binding &&
        (decoded.width !== binding.source.width || decoded.height !== binding.source.height)
      )
        throw Error('源图解码尺寸与像素检查回执不一致；请重新检查当前源图');
      const cropped = cropGridWithLayout(decoded, input);
      if (
        binding?.tiles.some(
          (tile) =>
            JSON.stringify(tile.sourceRect) !==
            JSON.stringify(gridSourceRect(cropped.layout, tile.index)),
        )
      )
        throw Error('实际裁格坐标与像素检查回执不一致');
      imageFrames = cropped.frames;
      grid = cropped.layout;
    }
    const count = imageFrames?.length || decodedPaths.length;
    const sourceGrid = input.atlasLayout === 'source_grid' ? grid : undefined;
    const emptyAllowed = allowedEmptyFrameMap(
      count,
      input.usage || 'tiles',
      input.allowedEmptyFrames,
    );
    if (input.names && (input.names.length !== count || new Set(input.names).size !== count))
      throw Error('names必须与帧数相同且唯一，按行优先排列');
    const names =
      input.names ||
      Array.from(
        { length: count },
        (_, i) => (input.kind === 'icon_sheet' ? 'icon-' : 'frame-') + String(i).padStart(3, '0'),
      );
    if (
      previousTileNames &&
      (previousTileNames.length !== count || previousTileNames.some((name, i) => name !== names[i]))
    )
      throw Error('完整替代静态素材包须覆盖原有全部格，且格名和顺序一致；单格修复请另存');
    if (input.frameAnchors && input.frameAnchors.length !== count)
      throw Error('frameAnchors必须与实际帧数相同');
    const pivot = input.pivot || { x: 0.5, y: input.kind === 'icon_sheet' ? 0.5 : 0.85 };
    const files: { path: string; bytes: Buffer }[] = [],
      frames: ({ index: number; name: string; file: string; sha256: string } & Record<
        string,
        unknown
      >)[] = [],
      atlases: Record<string, any>[] = [],
      qa: any[] = [];
    let atlas: RgbaImage | undefined,
      page = -1,
      cellWidth = 0,
      cellHeight = 0,
      perRow = 0,
      pageCount = 0,
      totalBytes = 0;
    const add = (path: string, bytes: Buffer) => {
      totalBytes += bytes.length;
      if (totalBytes > 64 * 1024 * 1024) throw Error('素材包超过64MiB，请减少帧数/分辨率');
      files.push({ path, bytes });
    };
    const flush = () => {
      if (atlas) {
        const path = `atlas-${String(page).padStart(3, '0')}.png`;
        const bytes = encodePng(atlas);
        add(path, bytes);
        atlases.push({ file: path, width: atlas.width, height: atlas.height, sha256: hash(bytes) });
      }
    };
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      const raw = imageFrames
        ? imageFrames[i]
        : decodePng(await readFile(join(scratch, 'decoded', decodedPaths[i])));
      if (input.kind === 'icon_sheet' && raw.width !== raw.height)
        throw Error(
          `图标格子必须是正方形；当前格为${raw.width}×${raw.height}。` +
          '若是单张静态角色，使用kind:sprite_sheet、usage:tiles、columns:1、rows:1，保留完整非方形画幅；' +
          '若确为图标网格，核对源图和实际格位后调整grid、margin或spacing。静态图不因改kind而成为动画。',
        );
      let processed;
      const frameOptions = {
        ...input,
        keyMetric:
          input.keyMetric ||
          (input.kind === 'ultimate_video' || input.keyColor === 'sample-green'
            ? ('chroma' as const)
            : ('rgb' as const)),
        anchor: input.frameAnchors?.[i],
        targetAnchor: pivot,
      };
      try {
        processed = prepareFrame(raw, frameOptions);
      } catch (error) {
        // Full-screen flashes sometimes obscure every key pixel. Preserve the frame
        // for review instead of deleting it or inventing alpha; QA remains failed.
        if (
          input.kind !== 'ultimate_video' ||
          input.background === 'alpha' ||
          !(error instanceof Error) ||
          !/没有可确认的keyColor|边界没有接近keyColor/.test(error.message)
        )
          throw error;
        processed = prepareFrame(raw, { ...frameOptions, background: 'alpha' });
        processed.qa.warnings.push(
          `第${i}帧没有可确认色幕；原帧保留为不透明，需检查特效遮挡/背景变化，不能计为透明验收通过。`,
        );
      }
      const originalQa = processed.qa,
        fitted = fitFrameToLimit(processed.image, input.maxFrameSize ?? 2048),
        resized = fitted !== processed.image,
        resize = resized
          ? {
              method: 'area-premultiplied-alpha',
              sourceSize: { width: raw.width, height: raw.height },
              outputSize: { width: fitted.width, height: fitted.height },
              scale: { x: fitted.width / raw.width, y: fitted.height / raw.height },
              crop: false,
              upscaled: false,
              sourceQa: originalQa,
            }
          : undefined;
      if (resize)
        processed = {
          image: fitted,
          qa: {
            ...originalQa,
            ...inspectFrameAlpha(fitted),
            translation: {
              x: originalQa.translation.x * resize.scale.x,
              y: originalQa.translation.y * resize.scale.y,
            },
          },
        };
      if (!i) {
        cellWidth = processed.image.width;
        cellHeight = processed.image.height;
        if (
          sourceGrid &&
          (sourceGrid.columns * cellWidth > 2048 || sourceGrid.rows * cellHeight > 2048)
        )
          throw Error('原网格布局超过2048×2048；请减少maxFrameSize后保留原行列。');
        perRow = sourceGrid?.columns ?? Math.max(1, Math.floor(2048 / cellWidth));
        pageCount = perRow * (sourceGrid?.rows ?? Math.max(1, Math.floor(2048 / cellHeight)));
      } else if (processed.image.width !== cellWidth || processed.image.height !== cellHeight)
        throw Error('动画帧画布尺寸不一致');
      if (i % pageCount === 0) {
        flush();
        page++;
        const cells = sourceGrid ? pageCount : Math.min(count - i, pageCount);
        atlas = {
          width: Math.min(perRow, cells) * cellWidth,
          height: Math.ceil(cells / perRow) * cellHeight,
          data: new Uint8Array(
            Math.min(perRow, cells) * cellWidth * Math.ceil(cells / perRow) * cellHeight * 4,
          ),
        };
      }
      const local = i % pageCount,
        x = (local % perRow) * cellWidth,
        y = Math.floor(local / perRow) * cellHeight;
      for (let row = 0; row < cellHeight; row++)
        atlas!.data.set(
          processed.image.data.subarray(row * cellWidth * 4, (row + 1) * cellWidth * 4),
          ((y + row) * atlas!.width + x) * 4,
        );
      const bytes = encodePng(processed.image),
        name = names[i],
        file = name + '.png';
      if (/^(manifest|qa|atlas-\d+)$/.test(name)) throw Error('names使用了素材包保留名称');
      add(file, bytes);
      const sourceRect = grid
        ? gridSourceRect(grid, i)
        : { x: 0, y: 0, width: raw.width, height: raw.height };
      qa.push({
        ...processed.qa,
        index: i,
        cell: i + 1,
        name,
        sourceRect,
        ...(resize ? { resize } : {}),
        emptyAllowed: emptyAllowed.has(i),
        ...(emptyAllowed.has(i) ? { emptyReason: emptyAllowed.get(i) } : {}),
      });
      frames.push({
        index: i,
        name,
        file,
        sha256: hash(bytes),
        atlas: `atlas-${String(page).padStart(3, '0')}.png`,
        rect: { x, y, width: cellWidth, height: cellHeight },
        durationMs: 1000 / input.fps,
        pivot: { x: pivot.x * cellWidth, y: pivot.y * cellHeight },
        offset: processed.qa.translation,
        ...(resize ? { resize: { ...resize, sourceQa: undefined } } : {}),
      });
    }
    flush();
    const fade = input.kind === 'ultimate_video' ? terminalEffectFade(qa) : undefined;
    const allowedFade = input.effectFadeOut ? fade : undefined;
    const inAllowedFade = (index: number) => allowedFade && index >= allowedFade.firstFrame;
    for (const index of allowedFade?.emptyFrames ?? []) {
      const frame = qa[index];
      frame.emptyAllowed = true;
      frame.emptyReason ??= '已核验的一次性特效渐隐尾帧';
      frame.warnings = frame.warnings.filter((warning: string) => warning !== '图像没有可见前景。');
    }
    const fadeEvidence = fade
      ? { ...fade, status: allowedFade ? 'applied' as const : 'candidate' as const }
      : input.effectFadeOut ? { status: 'unverified' as const } : undefined;
    const warnings = [...new Set(qa.flatMap((q) => q.warnings))];
    if (input.effectFadeOut && !allowedFade)
      warnings.push('未测得符合条件的末尾渐隐，仍执行常规逐帧检查。');
    const framePassed = (q: (typeof qa)[number]) =>
      q.empty && q.emptyAllowed
        ? q.clippedPixels === 0
        : !q.empty &&
          q.alphaMin === 0 &&
          (q.alphaMax >= 128 || inAllowedFade(q.index)) &&
          q.transparentRatio > 0.01 &&
          q.clippedPixels === 0 &&
          (!q.resize || q.resize.sourceQa.edgeTouchPixels === 0) &&
          q.edgeTouchPixels === 0;
    const hasAnyVisibleFrame = qa.some((q) => !q.empty);
    if (!hasAnyVisibleFrame) warnings.push('所有声明帧都完全透明，整段空动画不能通过技术检查。');
    const failedTiles = qa.filter((q) => !framePassed(q));
    const technicalPassed = hasAnyVisibleFrame && failedTiles.length === 0 && (!input.effectFadeOut || !!allowedFade);
    const reviewWindows =
      input.kind === 'ultimate_video' &&
      failedTiles.some((q) => q.edgeTouchPixels || q.clippedPixels || q.resize?.sourceQa.edgeTouchPixels)
        ? await probeMedia(options.executor, binary, scratch, 'source/content', signal)
            .then(({ durationSeconds }) => motionEdgeReviewWindows(qa, input.fps, durationSeconds))
            .catch(() => {
              signal.throwIfAborted();
              return [];
            })
        : [];
    const readyFrames = frames.filter((frame) => framePassed(qa[frame.index]));
    const partialTiles =
      isStaticTileSheet(input) && failedTiles.length > 0 && failedTiles.length < count
        ? {
            passing: readyFrames.map((frame) => ({
              index: frame.index,
              name: frame.name,
              path: input.outputDir + '/' + frame.file,
              sha256: frame.sha256,
            })),
            failed: failedTiles.map((tile) => tile.index as number),
          }
        : undefined;
    const firstVisible = input.kind === 'ultimate_video' ? qa.find((frame) => !frame.empty) : undefined;
    const firstVisibleFrame = firstVisible && {
      index: firstVisible.index,
      sha256: frames[firstVisible.index].sha256,
      canvas: { width: cellWidth, height: cellHeight },
      bounds: firstVisible.visibleBounds,
    };
    const qaSummary = {
      technicalPassed,
      frameCount: count,
      emptyFrames: qa.flatMap((q, i) => (q.empty && !q.emptyAllowed ? [i] : [])),
      allEmptyFrames: qa.flatMap((q, i) => (q.empty ? [i] : [])),
      allowedEmptyFrames: qa
        .filter((q) => q.empty && q.emptyAllowed)
        .map((q) => ({ index: q.index, name: q.name, reason: q.emptyReason })),
      emptyTiles: qa
        .filter((q) => q.empty && !q.emptyAllowed)
        .map((q) => ({
          index: q.index,
          cell: q.cell,
          name: q.name,
          sourceRect: q.sourceRect,
          hiddenRgbPixels: q.hiddenRgbPixels,
        })),
      failedTiles: failedTiles.map((q) => ({
        index: q.index,
        name: q.name,
        sourceRect: q.sourceRect,
        empty: q.empty,
        clippedPixels: q.clippedPixels,
        edgeTouchPixels: q.edgeTouchPixels,
        edgeAlphaMax: q.edgeAlphaMax,
        ...(q.alphaCleanup ? { alphaCleanup: q.alphaCleanup } : {}),
        ...(q.matteDiagnostics ? { matteDiagnostics: q.matteDiagnostics } : {}),
        alphaMin: q.alphaMin,
        alphaMax: q.alphaMax,
      })),
      hasAnyVisibleFrame,
      ...(fadeEvidence ? { effectFadeOut: fadeEvidence } : {}),
      ...(firstVisibleFrame ? { firstVisibleFrame } : {}),
      ...(qa.some((q) => q.alphaCleanup)
        ? {
            alphaCleanups: qa.flatMap((q) =>
              q.alphaCleanup ? [{ index: q.index, name: q.name, ...q.alphaCleanup }] : [],
            ),
          }
        : {}),
      edgeTouchFrames: qa.flatMap((q, i) => (q.edgeTouchPixels ? [i] : [])),
      clippedFrames: qa.flatMap((q, i) => (q.clippedPixels ? [i] : [])),
      opaqueFrames: qa.flatMap((q, i) => (q.alphaMin === 255 ? [i] : [])),
    };
    // Put the small aggregate before per-frame geometry. Existing bundles are
    // immutable; their exact tool receipts remain the source for this summary.
    const qaHeader = {
      technicalPassed,
      frameCount: count,
      emptyFrames: qaSummary.emptyFrames,
      edgeTouchFrames: qaSummary.edgeTouchFrames,
      clippedFrames: qaSummary.clippedFrames,
      opaqueFrames: qaSummary.opaqueFrames,
      ...(fadeEvidence ? { effectFadeOut: fadeEvidence } : {}),
      ...(firstVisibleFrame ? { firstVisibleFrame } : {}),
    };
    const report = {
      technicalPassed,
      qaSummary: qaHeader,
      frames: qa,
      ...(reviewWindows.length ? { motionReviewWindows: reviewWindows } : {}),
      warnings,
      visualAcceptance: 'pending',
      engineAcceptance: 'not_run',
      alignment: {
        strategy: input.frameAnchors ? 'explicit-frame-anchors' : 'fixed-canvas',
        metadataVerified: true,
        explicitAnchorsApplied: !!input.frameAnchors,
        characterRootVerified: false,
        note: input.frameAnchors
          ? '提供的逐帧锚点已按整数像素注册；锚点语义仍需视觉复核'
          : '保留统一画布与绘制锚点；未自动推断角色身体root，须查看中心轴预览确认源动作是否漂移',
      },
    };
    const inspectionBinding = binding && {
      inspectionRef: binding.inspectionRef,
      inspectionArchiveSha256: binding.inspectionArchiveSha256,
    };
    const frameBinding =
      binding?.fields.usage === 'animation' && inspectionBinding
        ? { ...inspectionBinding, names: binding.fields.names }
        : undefined;
    const manifest = {
      version: 1,
      pipelineVersion: 'game-assets-v1',
      kind: input.kind,
      qaSummary: qaHeader,
      source: { path: input.sourcePath, ...source },
      config: input,
      ...(frameBinding ? { frameBinding } : {}),
      ...(binding?.fields.usage === 'tiles' && inspectionBinding
        ? {
            tileBinding: {
              ...inspectionBinding,
              ready: readyFrames.map(({ index, name, file, sha256 }) => ({
                index,
                name,
                file,
                sha256,
              })),
              failed: failedTiles.map((tile) => tile.index as number),
            },
          }
        : {}),
      ...(grid ? { grid } : {}),
      ...(sourceGrid
        ? {
            atlasLayout: {
              mode: 'source_grid',
              columns: sourceGrid.columns,
              rows: sourceGrid.rows,
            },
          }
        : {}),
      fps: input.fps,
      frameSize: { width: cellWidth, height: cellHeight },
      pivot: { normalized: pivot, pixels: { x: pivot.x * cellWidth, y: pivot.y * cellHeight } },
      coordinateSystem: 'top-left-y-down',
      alphaMode: 'straight',
      colorSpace: 'srgb',
      frames,
      atlases,
      qa: report,
    };
    add('qa.json', Buffer.from(JSON.stringify(report, null, 2) + '\n'));
    add('preview.html', Buffer.from(previewHtml(manifest)));
    add(
      'godot-import.gd',
      Buffer.from(godotAnimationSource),
    );
    add('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    await options.beforeCommit?.();
    signal.throwIfAborted();
    const committed = await options.executor.file(
      options.root,
      true,
      'commit_game_asset_bundle',
      {
        outputDir: input.outputDir,
        files: files.map((f): AssetBundleFile => ({
          path: f.path,
          base64: f.bytes.toString('base64'),
          sha256: hash(f.bytes),
        })),
      },
      signal,
    );
    return {
      ...(committed as object),
      // Keep the exact successful bundle identity for later handoffs. A
      // manifest's presence alone cannot prove that its frame bytes survived.
      committedFiles: files.map((file) => ({
        path: input.outputDir + '/' + file.path,
        sha256: hash(file.bytes),
        bytes: file.bytes.length,
      })),
      manifestPath: input.outputDir + '/manifest.json',
      ...(sourceGrid ? { sheetPath: input.outputDir + '/atlas-000.png' } : {}),
      previewPath: input.outputDir + '/preview.html',
      kind: input.kind,
      frameCount: count,
      fps: input.fps,
      frameSize: { width: cellWidth, height: cellHeight },
      resizedFrames: qa
        .filter((q) => q.resize)
        .map((q) => ({
          index: q.index,
          sourceSize: q.resize.sourceSize,
          outputSize: q.resize.outputSize,
          method: q.resize.method,
          crop: false,
        })),
      qualityKey: input.outputDir,
      ...(input.replaces && technicalPassed ? { supersedes: input.replaces } : {}),
      sourceSha256: source.sha256,
      manifestSha256: hash(files.find((f) => f.path === 'manifest.json')!.bytes),
      qaSummary,
      technicalPassed,
      ...(reviewWindows.length ? { motionReviewWindows: reviewWindows } : {}),
      ...(partialTiles ? { partialTiles } : {}),
      ...(frameBinding ? { frameBinding } : {}),
      ...(binding?.fields.usage === 'tiles' && inspectionBinding
        ? {
            tileBinding: {
              ...inspectionBinding,
              names: binding.fields.names,
              readyCount: readyFrames.length,
            },
          }
        : {}),
      alignment: report.alignment,
      warnings,
      note: 'PNG序列及图集已按真实alpha检查；视觉质量和实际游戏内表现需另行验收。',
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function createGameAssetTools(options: {
  root: string;
  executor: IsolatedExecutor;
  allowed: string[];
  beforeCommit?: (outputDir: string) => Promise<void>;
  readTileInspection?: ReadTileInspection;
}): AgentTool[] {
  if (!options.allowed.includes('prepare_game_asset')) return [];
  const pointType = Type.Object({
    x: Type.Number({ minimum: 0, maximum: 1 }),
    y: Type.Number({ minimum: 0, maximum: 1 }),
  });
  return [
    {
      name: 'prepare_game_asset',
      label: '加工动画、图标与事件音效',
      executionMode: 'sequential',
      description:
        '本地处理已导入项目的角色序列帧、图标网格或大招视频：真实Alpha保留/绿幕抠图去溢色、轻度边缘羽化、按格切分、可选逐帧锚点注册，输出PNG序列、图集、中心轴预览、Godot导入脚本和带哈希清单。先对照目标阶段/用途核对实际像素；图层名和源裁图一致不证明可作完整角色，卡面或半身像不能通过切分、抠像或缩放补出身体。单个完整角色使用1×1；过大格子在抠像后整体等比缩小到maxFrameSize(默认2048)，保留原图与源坐标，不能为了尺寸限制将身体拆成上下格。静态图标或显式usage:tiles的角色集合中有失败格时，partialTiles.passing给出通过技术检查的独立PNG。格名来自输入，先核对图案和实际用途，再接入并试玩，单独修复failed中的格。混合图集仍待修。按每个命名格检查真实Alpha，隐藏RGB不算可见；count以外尾格不使用。只有显式usage:animation并逐帧给allowedEmptyFrames(index从0计、reason)才允许空白相位，图标及整段全空动画不通过。仅写新的outputDir，不覆盖；结果technicalPassed不代表美术或游戏验收。视频最多128帧、解码最大512px。' +
        '已有准备好的Web动画时，mode:"canvas-runtime"只传sourcePath(素材包manifest.json)、expectedSourceSha256(清单SHA)和outputDir，校验本地图集并输出Canvas 2D模块。在事件发生时开始计时，逐帧调用模块，接入后用真实试玩核对同相位位置和时长。' +
        'Canvas静态角色格和图标用mode:"canvas-tiles-runtime"，同样传sourcePath、expectedSourceSha256和新outputDir，输出canvas-tiles.mjs。await loadCanvasTiles()核对获取字节的SHA/长度及图片尺寸，再按清单名称tiles.draw(ctx,name,{x,y,width,height})，返回原帧号；x/y为清单pivot，尺寸包括帧内透明边距。tileBinding有失败格时保留unavailableNames，不能绘制失败格。静态格不能用作动画。dispose()释放图片。blob绘制源在宿主Canvas诊断中未知，须分别核对HTTP、实际输入和同阶段截图，安装不代表显示或验收。' +
        'Godot使用包内godot-import.gd，不用canvas-runtime。PNG导入后把脚本实例挂到角色共同root。load_animation(sprite,manifest_path)返回bool；加载全部帧成功才替换精灵，视频只播一次并在结束隐藏。按玩法事件计时先load_animation(sprite,manifest_path,false)，成功后每帧update_animation(sprite,elapsed_ms,duration_ms,loop)，返回当前帧号，非循环结束隐藏并返回-1；duration_ms为0沿用清单时长。再次触发从elapsed_ms=0重播，不重新加载。两种时钟不要并用；复用同角色位置、完整帧尺寸和pivot，动作结束恢复原角色由游戏代码处理。接入后核对真实引擎输入及连续画面。' +
        'Three.js已加工静态格或动画用mode:"three-runtime"，只传sourcePath(素材包manifest.json)、expectedSourceSha256和新outputDir，生成three-atlas.mjs。await loadThreeAtlas(THREE)校验并加载真实图集，createSprite({width,height,frame:0})返回actor；scene.add(actor.sprite)，world position为帧pivot。静态setFrame(index)，动作从实际事件起始时刻update(elapsedMs,{durationMs,loop:false})。不同实例独立选帧，结束隐藏。加载失败抛出，不能静默用几何占位。安装不代表渲染或验收。' +
        '频繁触发的命中/点击音效若实测WAV长于参考事件，mode:"event-audio"用项目PCM16 sourcePath、expectedSourceSha256和新outputDir裁剪已有素材。传参考事件对应的durationMs和可选startMs、fadeOutMs，返回event.wav的实际帧数、时长、响度和SHA。源文件保留，输出不覆盖，不调用生成模型。' +
        'Web音频接线用mode:"web-audio-runtime"，只传outputDir，生成web-audio.mjs。导入createGameAudio({music:URL,effects:{hit:{url:URL,gain:0.5,maxVoices:2}}})。在真实用户操作中同步调用unlock()，await其完成再进入玩法及触发首个声音；它等待浏览器恢复和全部素材实际解码，加载失败会抛出，report()可定位各轨error。同一播放器再次unlock()只重试失败素材，不重播丢失事件。进出战斗时startBgm()/stopBgm()，命中时play("hit")并核对布尔回执，拆除时dispose()取消未完成加载并释放声音。配乐就绪后补启动，同类音效限制并发。接入后录制实战音轨验收。',
      parameters: Type.Object({
        mode: Type.Optional(Type.Union([Type.Literal('canvas-runtime'), Type.Literal('canvas-tiles-runtime'), Type.Literal('three-runtime'), Type.Literal('event-audio'), Type.Literal('web-audio-runtime')])),
        sourcePath: Type.Optional(Type.String({ description: 'web-audio-runtime之外的模式必填。' })),
        expectedSourceSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        outputDir: Type.String(),
        startMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 59999 })),
        durationMs: Type.Optional(Type.Integer({ minimum: 10, maximum: 5000 })),
        fadeOutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 150 })),
        inspectionRef: Type.Optional(
          Type.String({
            pattern: '^[a-f0-9]{64}$',
            description:
              '对照原片后，传本会话inspect_game_asset_pixels对同字节PNG的详情引用。原检查须声明usage和有序names，自动沿用格位、名称和获准空白相位。静态格读取manifest.json的tileBinding.ready；sprite_sheet动画读取frames及frameBinding，fps、pivot及必要的frameAnchors由本次制作显式指定。',
          }),
        ),
        replaces: Type.Optional(
          Type.String({
            description:
              '仅用于明确替代同类型且manifest.qa.technicalPassed=false的素材包。对已通过技术检查的候选重新调色或构图时只传新的outputDir。静态格保留全部格名和顺序。',
          }),
        ),
        expectedReplacementManifestSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        kind: Type.Optional(
          Type.Union(['sprite_sheet', 'icon_sheet', 'ultimate_video'].map((v) => Type.Literal(v)), {
            description: 'sprite_sheet支持非方形静态角色和动画格；静态须usage:tiles。icon_sheet每格必须正方形。ultimate_video用于已导入的实际动作视频。',
          }),
        ),
        usage: Type.Optional(Type.Union([Type.Literal('tiles'), Type.Literal('animation')], {
          description: 'tiles用于单张静态角色或不同角色集合，单张为1×1；animation仅用于同角色/特效按时间排列的真实动作帧。不能将静态角色改成animation绕过图标尺寸约束。',
        })),
        allowedEmptyFrames: Type.Optional(
          Type.Array(
            Type.Object({
              index: Type.Integer({ minimum: 0, maximum: 127 }),
              reason: Type.String({ minLength: 1, maxLength: 240 }),
            }),
            { maxItems: 128 },
          ),
        ),
        effectFadeOut: Type.Optional(Type.Literal(true, {
          description: '仅用于已确认收尾消散的一次性特效视频。须kind:ultimate_video和usage:animation，连续弱Alpha尾帧实际渐隐至全透明才应用。裁边、空中段和整段全空仍需修复。',
        })),
        columns: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
        rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
        count: Type.Optional(Type.Integer({ minimum: 1, maximum: 128 })),
        margin: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: 128,
            description:
              '从源图四边裁去的像素，用于已有外边距；不是增加留白，不能用来修复角色或特效触边。',
          }),
        ),
        spacing: Type.Optional(Type.Integer({ minimum: 0, maximum: 128 })),
        sourceCrop: sourceCropParameters,
        atlasLayout: Type.Optional(
          Type.Literal('source_grid', {
            description:
              '输出保持原始行列和尾部空格的单张透明图集，用于按原网格加载。总宽高各不超过2048，可用maxFrameSize等比缩小每格。返回sheetPath。',
          }),
        ),
        fps: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
        maxFrameSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048 })),
        background: Type.Optional(
          Type.Union(['auto', 'alpha', 'chroma'].map((v) => Type.Literal(v))),
        ),
        keyColor: Type.Optional(
          Type.Union(
            [Type.String({ pattern: '^#[a-fA-F0-9]{6}$' }), Type.Literal('sample-green')],
            {
              description:
                '实测色幕#RRGGBB，默认#00ff00。明确为绿幕静态格子可用sample-green，四角和边界达成一致才校色，只抠除与边界相连的色区。复查同色前景、封闭空隙和特效，仍须独立验收。',
            },
          ),
        ),
        keyMetric: Type.Optional(Type.Union([Type.Literal('rgb'), Type.Literal('chroma')])),
        keyConnectivity: Type.Optional(Type.Literal('boundary', {
          description:
            '静态图明确使用色幕后，设置boundary可限制抠色为与格边连通的近幕色区域。sample-green因边界不一致被拒绝时，可用实测#RRGGBB加此参数。用源格和透明成图确认同色衣物、皮肤与边缘。封闭幕色也可能保留，需要检查空隙。',
        })),
        matteSpeckMaxPixels: Type.Optional(Type.Integer({
          minimum: 1, maximum: 16,
          description:
            '仅用于静态色幕成图。看过候选并确认独立小点是残留时，可在新目录移除不超过该面积且无全不透明像素的孤立半透明区域。保留连到主体的像素和完全不透明的小配件，检查有意保留的碎屑、辉光和孔洞。',
        })),
        similarity: Type.Optional(Type.Number()),
        blend: Type.Optional(Type.Number()),
        feather: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
        alphaFloor: Type.Optional(
          Type.Integer({
            minimum: 0,
            maximum: 16,
            description:
              '默认0不改变原Alpha。看过预览、确认低透明度残留后，可显式移除0<Alpha<=本值的像素（Alpha范围0..255），保留画布/中心轴和更高Alpha像素；可能损失微弱辉光。先查edgeAlphaMax，使用新outputDir并对照原图。不能修复真实裁边，也不能用margin反复裁小角色来过QA。',
          }),
        ),
        pivot: Type.Optional(pointType),
        frameAnchors: Type.Optional(Type.Array(pointType, {
          minItems: 1,
          maxItems: 128,
          description: '按实际帧顺序提供同一主体的root。x和y分别是帧内像素坐标除以该帧宽和高后的0–1比例，例如256,448在512×512帧上是{x:0.5,y:0.875}。',
        })),
        names: Type.Optional(Type.Array(Type.String(), { maxItems: 128 })),
      }),
      execute: async (_, raw, signal) => {
        try {
          if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'canvas-tiles-runtime') {
            const input = canvasTilesInput.parse(raw);
            resourcePath(input.outputDir + '/canvas-tiles.mjs');
            await options.beforeCommit?.(input.outputDir);
            const value = await options.executor.file(
              options.root, true, 'install_canvas_tiles', input, signal,
              async () => { await options.beforeCommit?.(input.outputDir); },
            );
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: { grantsAcceptance: false } };
          }
          if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'three-runtime') {
            const input = threeMediaInput.parse(raw);
            resourcePath(input.outputDir + '/three-atlas.mjs');
            await options.beforeCommit?.(input.outputDir);
            const value = await options.executor.file(
              options.root, true, 'install_three_media', input, signal,
              async () => { await options.beforeCommit?.(input.outputDir); },
            );
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: { grantsAcceptance: false } };
          }
          if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'web-audio-runtime') {
            const input = webAudioRuntimeInput.parse(raw);
            resourcePath(input.outputDir + '/web-audio.mjs');
            await options.beforeCommit?.(input.outputDir);
            const value = await options.executor.file(
              options.root, true, 'install_web_audio_runtime', input, signal,
            );
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
          }
          if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'event-audio') {
            const input = eventAudioInput.parse(raw);
            resourcePath(input.outputDir + '/event.wav');
            await options.beforeCommit?.(input.outputDir);
            const value = await options.executor.file(
              options.root, true, 'prepare_event_audio', input, signal,
            );
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
          }
          if (raw && typeof raw === 'object' && 'mode' in raw && raw.mode === 'canvas-runtime') {
            const input = canvasAnimationInput.parse(raw);
            await options.beforeCommit?.(input.outputDir);
            const value = await options.executor.file(
              options.root, true, 'install_canvas_animation', input, signal,
            );
            return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
          }
          const input = gameAssetInput.parse(raw);
          const value = await prepareGameAsset({
            ...options,
            input: raw as GameAssetInput,
            signal,
            beforeCommit: async () => options.beforeCommit?.(input.outputDir),
          });
          return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
        } catch (e) {
          const invalidFrameAnchor = e instanceof z.ZodError && e.issues.length > 0 &&
            e.issues.every((issue) => issue.path[0] === 'frameAnchors' &&
              issue.path.length === 3 && (issue.code === 'too_big' || issue.code === 'too_small'));
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: invalidFrameAnchor
                    ? 'frameAnchors的x和y须为0–1比例。请用每帧内的root像素坐标分别除以该帧宽和高。'
                    : e instanceof Error ? e.message : '素材处理失败',
                  complete: false,
                }),
              },
            ],
            details: { failed: true },
          };
        }
      },
    },
  ];
}

const gameAssetInspectionInput = z
  .object({
    assetId: z.uuid().optional(),
    jobId: z.uuid().optional(),
    layerZIndex: z.number().int().min(0).max(16).optional(),
    path: z.string().min(1).max(400).optional(),
    columns: z.number().int().min(1).max(16).default(1),
    rows: z.number().int().min(1).max(16).default(1),
    count: z.number().int().min(1).max(128).optional(),
    margin: z.number().int().min(0).max(128).default(0),
    spacing: z.number().int().min(0).max(128).default(0),
    sourceCrop: sourceCropInput,
    names: z.array(z.string().trim().min(1).max(60)).min(1).max(128).optional(),
    usage: z.enum(['tiles', 'animation']).optional(),
    allowedEmptyFrames: emptyAnimationFrames.optional(),
  })
  .strict()
  .refine((input) => [input.assetId, input.jobId, input.path].filter(Boolean).length === 1, {
    message: '只选择一种素材来源：生成jobId、云端assetId或当前工程内PNG的path。',
  })
  .refine((input) => input.layerZIndex === undefined || input.jobId !== undefined, {
    message: 'layerZIndex只与生成jobId一起使用。',
  });

/**
 * Read-only delivery QA for scoped cloud assets or a sandbox snapshot of a local
 * processed PNG. No provider URLs, generated code, models, writes or uploads.
 */
export function createGameAssetInspectionTools(options: {
  apiUrl: string;
  token: string;
  projectId: string;
  cloudProjectId?: string;
  sessionId: string;
  runIds: Set<string> | (() => Set<string>);
  assetIds: Set<string>;
  readLocal?: (id:string,signal:AbortSignal)=>Promise<{asset:import('../../packages/shared/types.ts').Asset;data:Buffer}|undefined>;
  root?: string;
  executor?: IsolatedExecutor;
  authorizeReferenceAsset?: (assetId: string) => boolean | Promise<boolean>;
  allowed?: string[];
}): AgentTool[] {
  if (options.allowed && !options.allowed.includes('inspect_game_asset_pixels')) return [];
  const limit = 20 * 1024 * 1024,
    cloudProject = options.cloudProjectId || options.projectId;
  const assetSchema = z.object({
    id: z.uuid(),
    name: z.string().min(1).max(400),
    mime: z.string().max(100),
    size: z.number().int().positive().max(limit),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    projectId: z.string().optional(),
    deletedAt: z.string().optional(),
  });
  async function bytes(path: string, maximum: number, signal: AbortSignal) {
    const response = await fetch(options.apiUrl.replace(/\/$/, '') + path, {
      method: 'GET',
      headers: { authorization: `Bearer ${options.token}` },
      signal,
      redirect: 'error',
    });
    if (!response.ok || !response.body)
      throw Error(`素材只读检查请求未完成(HTTP ${response.status})`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maximum) {
      await response.body.cancel();
      throw Error('素材检查响应超过大小上限');
    }
    const reader = response.body.getReader(),
      chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > maximum) throw Error('素材检查响应超过大小上限');
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  async function json(path: string, signal: AbortSignal) {
    const value = await bytes(path, 4 * 1024 * 1024, signal);
    try {
      return JSON.parse(value.toString('utf8'));
    } catch {
      throw Error('素材检查元数据不是有效JSON');
    }
  }
  function inspectableGeneration(job: GenerationJob, runs: Set<string>) {
    return (
      job.projectId === cloudProject &&
      job.status === 'completed' &&
      (job.sessionId === options.sessionId ||
        (typeof job.requestId === 'string' && runs.has(job.requestId.split(':')[0])))
    );
  }
  return [
    {
      name: 'inspect_game_asset_pixels',
      label: '只读检查素材逐格Alpha',
      executionMode: 'parallel',
      description:
        '只读检查PNG实际像素。生成产物优先传jobId，图层再传get_media_job显示的layerZIndex，由宿主精确绑定assetId；省略层号时检查任务主输出。当前附件或选定参考传assetId，本地PNG传工程相对path，只能选一种来源。云端仅限当前会话/Goal可追溯范围。对照原片确认图案或动作相位后，传usage:tiles或usage:animation、实际格位及有序ASCII names，可将本次详情引用交给prepare_game_asset的inspectionRef沿用。逐格报告Alpha可见像素、隐藏RGB、包围框、触边、透明/半透明比例；不生成、不导入、不改工程、不访问任意URL。columns/rows/count/names应与交付格子一致；count外尾格忽略；只有明确usage:animation和allowedEmptyFrames(index从0计、reason)可允许空白动画相位，整段全空仍失败。visibilityPassed只说明像素可见，不代表角色相似、动画流畅、透明边缘合格或游戏验收；非PNG不猜测Alpha。',
      parameters: Type.Object({
        assetId: Type.Optional(Type.String()),
        jobId: Type.Optional(Type.String()),
        layerZIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
        path: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
        columns: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
        rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
        count: Type.Optional(Type.Integer({ minimum: 1, maximum: 128 })),
        margin: Type.Optional(Type.Integer({ minimum: 0, maximum: 128 })),
        spacing: Type.Optional(Type.Integer({ minimum: 0, maximum: 128 })),
        sourceCrop: sourceCropParameters,
        names: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { minItems: 1, maxItems: 128 }),
        ),
        usage: Type.Optional(Type.Union([Type.Literal('tiles'), Type.Literal('animation')])),
        allowedEmptyFrames: Type.Optional(
          Type.Array(
            Type.Object({
              index: Type.Integer({ minimum: 0, maximum: 127 }),
              reason: Type.String({ minLength: 1, maxLength: 240 }),
            }),
            { maxItems: 128 },
          ),
        ),
      }),
      execute: async (_, raw, signal) => {
        try {
          const input = gameAssetInspectionInput.parse(raw);
          if ((input.count ?? input.columns * input.rows) > 128)
            throw Error('单次最多检查128个声明格');
          const bounded = AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(35000),
          ]);
          bounded.throwIfAborted();
          if (input.path) {
            resourcePath(input.path);
            if (!/\.png$/i.test(input.path)) throw Error('本地像素检查只支持PNG');
            if (!options.root || !options.executor) throw Error('当前工具未配置本地项目隔离读取');
            const isolation = await options.executor.ready();
            if (!isolation.available) throw Error('本地像素检查隔离运行器不可用');
            const scratch = await mkdtemp(join(tmpdir(), 'lightmao-pixel-inspection-'));
            try {
              const target = join(scratch, 'snapshot'),
                snapshot = await captureMediaFile(
                  options.executor,
                  options.root,
                  input.path,
                  target,
                  bounded,
                );
              if (snapshot.bytes > limit) throw Error('像素检查仅支持20MiB内PNG');
              const actual = await readFile(join(target, 'content')),
                sha256 = hash(actual);
              bounded.throwIfAborted();
              if (actual.length !== snapshot.bytes || sha256 !== snapshot.sha256)
                throw Error('本地素材快照字节数或SHA256不匹配');
              const decoded = decodePng(actual),
                qa = inspectGridAlpha(decoded, input);
              return {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      inspected: true,
                      inspectedAt: new Date().toISOString(),
                      source: {
                        path: input.path,
                        mime: 'image/png',
                        bytes: actual.length,
                        sha256,
                        width: decoded.width,
                        height: decoded.height,
                        byteVerification: 'sha256-and-size',
                        binding: { kind: 'sandbox-project-snapshot', projectId: options.projectId },
                      },
                      qa,
                    }),
                  },
                ],
                details: {
                  ...(qa.visibilityPassed ? {} : { failed: true }),
                  sourceSha256: sha256,
                  visibilityPassed: qa.visibilityPassed,
                },
              };
            } finally {
              await rm(scratch, { recursive: true, force: true });
            }
          }
          let assetId = input.assetId;
          let binding: { kind: string; jobId?: string; layerZIndex?: number } | undefined;
          let generationAsset: Asset | undefined;
          if (input.jobId) {
            const runs = typeof options.runIds === 'function' ? options.runIds() : options.runIds;
            const job = (await json(`/api/generations/${input.jobId}`, bounded)) as GenerationJob;
            if (job?.id !== input.jobId || !inspectableGeneration(job, runs))
              throw Error('生成任务尚未完成或不属于当前会话可追溯范围');
            if (input.layerZIndex === undefined) generationAsset = job.asset;
            else {
              const matches = Array.isArray(job.layers)
                ? job.layers.filter((layer) => layer.zIndex === input.layerZIndex)
                : [];
              if (matches.length !== 1) throw Error('生成任务没有唯一匹配的layerZIndex');
              generationAsset = matches[0].asset;
            }
            if (!generationAsset) throw Error('生成任务没有已保存的目标素材');
            assetId = assetSchema.shape.id.parse(generationAsset.id);
            binding = {
              kind: 'completed-session-generation',
              jobId: job.id,
              ...(input.layerZIndex !== undefined ? { layerZIndex: input.layerZIndex } : {}),
            };
          } else if (assetId && options.assetIds.has(assetId))
            binding = { kind: 'selected-attachment' };
          else if (assetId && (await options.authorizeReferenceAsset?.(assetId)))
            binding = { kind: 'selected-reference-export' };
          else {
            const value = await json('/api/generations', bounded);
            if (!Array.isArray(value) || value.length > 5000)
              throw Error('素材生成任务列表超出检查范围');
            const runs = typeof options.runIds === 'function' ? options.runIds() : options.runIds;
            for (const job of value as GenerationJob[]) {
              if (!inspectableGeneration(job, runs)) continue;
              const layer = Array.isArray(job.layers)
                ? job.layers.find((layer) => layer.asset?.id === input.assetId)
                : undefined;
              const actual =
                layer?.asset || (job.asset?.id === input.assetId ? job.asset : undefined);
              if (actual) {
                generationAsset = actual;
                binding = {
                  kind: 'completed-session-generation',
                  jobId: job.id,
                  ...(layer ? { layerZIndex: layer.zIndex } : {}),
                };
                break;
              }
            }
          }
          if (!binding || !assetId)
            throw Error(
              '素材不属于当前会话可追溯范围或选定参考/附件。' +
                (options.allowed?.includes('list_references')
                  ? '检查原片导出的PNG时，可用list_references({view:"exported_frames"})核对完整assetId。'
                  : ''),
            );
          const local = options.assetIds.has(assetId) ? await options.readLocal?.(assetId,bounded) : undefined;
          const meta = local ?? await json(`/api/assets/${assetId}/preview`, bounded);
          const asset = assetSchema.parse(meta?.asset);
          if (asset.id !== assetId || asset.deletedAt) throw Error('素材元数据不匹配或已删除');
          if (
            generationAsset &&
            (asset.sha256 !== generationAsset.sha256 ||
              asset.size !== generationAsset.size ||
              asset.mime !== generationAsset.mime)
          )
            throw Error('当前素材版本与生成任务记录不一致');
          if (asset.mime !== 'image/png')
            throw Error('仅支持真实PNG的Alpha检查；其他格式透明度为unknown，未下载或推断');
          const actual = local?.data ?? await bytes(`/api/assets/${assetId}/download`, limit, bounded);
          const sha256 = hash(actual);
          if (actual.length !== asset.size || sha256 !== asset.sha256)
            throw Error('素材实际字节数或SHA256不匹配，未进行像素检查');
          const decoded = decodePng(actual),
            qa = inspectGridAlpha(decoded, input);
          const result = {
            inspected: true,
            inspectedAt: new Date().toISOString(),
            source: {
              assetId: asset.id,
              name: asset.name,
              mime: asset.mime,
              bytes: actual.length,
              sha256,
              width: decoded.width,
              height: decoded.height,
              byteVerification: 'sha256-and-size',
              binding,
            },
            qa,
          };
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            details: {
              ...(qa.visibilityPassed ? {} : { failed: true }),
              assetId: asset.id,
              sourceSha256: sha256,
              visibilityPassed: qa.visibilityPassed,
            },
          };
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  inspected: false,
                  error: error instanceof Error ? error.message : '素材像素检查失败',
                  visualAcceptance: 'not_assessed',
                  engineAcceptance: 'not_run',
                }),
              },
            ],
            details: { failed: true },
          };
        }
      },
    },
  ];
}
