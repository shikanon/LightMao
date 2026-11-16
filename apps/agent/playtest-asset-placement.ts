import { basename, dirname, join } from 'node:path/posix';
import { z } from 'zod';
import type { PlaytestRenderingEvidence } from '../../packages/shared/system-one.ts';
import type { PlaytestJob } from '../../packages/shared/types.ts';

type Rendering = Extract<PlaytestRenderingEvidence, { status: 'available' }>;
type Draw = Rendering['drawCalls'][number];
type Pivot = { x: number; y: number };
const rounded = (value: number) => Math.round(value * 100_000) / 100_000;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const length = z.number().int().positive().max(8192);
const coordinate = z.number().int().min(0).max(8192);
const pixelRect = z.object({ x: coordinate, y: coordinate, width: length, height: length });
type PixelRect = z.infer<typeof pixelRect>;
const frameAlpha = z.array(z.object({
  index: z.number().int().min(0).max(127),
  name: z.string(),
  visibleBounds: pixelRect.nullable(),
})).max(128).refine((frames) => new Set(frames.map(({ index }) => index)).size === frames.length);
const assetManifest = z.object({
  version: z.literal(1),
  pipelineVersion: z.literal('game-assets-v1'),
  kind: z.enum(['sprite_sheet', 'icon_sheet', 'ultimate_video']),
  atlases: z.array(z.object({ file: z.string(), sha256, width: length, height: length })).min(1).max(128),
  frames: z.array(z.object({
    index: z.number().int().min(0).max(127),
    name: z.string().min(1).max(80),
    atlas: z.string(),
    rect: pixelRect,
    pivot: z.object({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() }),
  })).min(1).max(128),
  qa: z.unknown().optional(),
});
const cellKey = ({ x, y, width, height }: Draw['sourceRect']) => `${x},${y},${width},${height}`;

function manifestFrames(manifest: unknown) {
  const { qa, ...parsed } = assetManifest.parse(manifest);
  const observed = frameAlpha.safeParse(qa && typeof qa === 'object' && 'frames' in qa ? qa.frames : undefined);
  const byIndex = new Map(observed.data?.map((entry) => [entry.index, entry]));
  const frames = parsed.frames.map((frame) => {
    const entry = byIndex.get(frame.index);
    const alpha = entry?.name === frame.name ? entry.visibleBounds : undefined;
    const valid = alpha === null || (alpha && alpha.x + alpha.width <= frame.rect.width &&
      alpha.y + alpha.height <= frame.rect.height);
    return { ...frame, visibleBounds: valid ? alpha : undefined };
  });
  return { ...parsed, frames };
}

export function placementAtlas(
  manifest: unknown,
  manifestPath: string,
  manifestSha256: string,
  assetPath: string,
) {
  if (dirname(manifestPath) !== dirname(assetPath))
    throw Error('图集和素材清单必须位于试玩快照中的同一个目录。');
  return placementPage(manifestFrames(manifest), manifestPath, manifestSha256, assetPath);
}

function placementPage(
  parsed: ReturnType<typeof manifestFrames>,
  manifestPath: string,
  manifestSha256: string,
  assetPath: string,
) {
  const atlasName = basename(assetPath);
  const pages = parsed.atlases.filter((atlas) => atlas.file === atlasName);
  const frames = parsed.frames.filter((frame) => frame.atlas === atlasName);
  const page = pages[0];
  const cells = new Map(frames.map((frame) => [cellKey(frame.rect), frame]));
  if (
    pages.length !== 1 || !frames.length || cells.size !== frames.length ||
    new Set(parsed.frames.map((frame) => frame.index)).size !== parsed.frames.length ||
    frames.some(({ rect, pivot }) =>
      rect.x + rect.width > page.width || rect.y + rect.height > page.height ||
      pivot.x > rect.width || pivot.y > rect.height,
    )
  )
    throw Error('素材清单的图集页、帧矩形或锚点不唯一或越界。');
  return { manifestPath, manifestSha256, page, cells };
}

export function motionAtlasPages(manifest: unknown, manifestPath: string, manifestSha256: string) {
  const parsed = manifestFrames(manifest);
  const names = new Set(parsed.atlases.map(({ file }) => file));
  if (parsed.kind === 'icon_sheet' || parsed.frames.length < 2 ||
    parsed.frames.some(({ atlas }) => !names.has(atlas)))
    throw Error('动画清单需要至少两个有图集映射的帧。');
  return new Map(parsed.atlases.map(({ file }) => {
    if (basename(file) !== file || !/^[\w-]+\.png$/iu.test(file))
      throw Error('动画图集必须使用同目录的本地PNG文件名。');
    const path = join(dirname(manifestPath), file);
    return [path, placementPage(parsed, manifestPath, manifestSha256, path)] as const;
  }));
}

export function projectDraw(
  draw: Pick<Draw, 'destRect' | 'transform' | 'canvasId' | 'sequence' | 'pageTimeMs' | 'sourceRect'>,
  canvas: Pick<Rendering['canvases'][number], 'buffer'>,
  pivot: Pivot,
  alpha?: PixelRect | null,
) {
  const { width: bufferWidth, height: bufferHeight } = canvas.buffer;
  const { x, y, width, height } = draw.destRect;
  if (!bufferWidth || !bufferHeight || width <= 0 || height <= 0) return;
  const [a, b, c, d, e, f] = draw.transform;
  const project = (u: number, v: number) => [
    (a * u + c * v + e) / bufferWidth,
    (b * u + d * v + f) / bufferHeight,
  ];
  const bounds = (left: number, top: number, right: number, bottom: number) => {
    const corners = [project(left, top), project(right, top), project(right, bottom), project(left, bottom)];
    const xs = corners.map(([px]) => px), ys = corners.map(([, py]) => py);
    const minX = Math.min(...xs), minY = Math.min(...ys);
    return [minX, minY, Math.max(...xs) - minX, Math.max(...ys) - minY].map(rounded);
  };
  const sx = width / draw.sourceRect.width, sy = height / draw.sourceRect.height;
  return {
    canvasId: draw.canvasId,
    sequence: draw.sequence,
    pageTimeMs: rounded(draw.pageTimeMs),
    anchor: project(x + width * pivot.x, y + height * pivot.y).map(rounded),
    bounds: bounds(x, y, x + width, y + height),
    ...(alpha === undefined ? {} : { alphaBounds: alpha === null ? null : bounds(
      x + alpha.x * sx, y + alpha.y * sy,
      x + (alpha.x + alpha.width) * sx, y + (alpha.y + alpha.height) * sy,
    ) }),
    sourceRect: draw.sourceRect,
  };
}

/** Samples draw geometry at saved capture boundaries. The canvas API supplies
 * neither a composited pixel mask nor a persistent entity ID. */
export async function playtestAssetPlacement(
  job: PlaytestJob,
  assetPath: string,
  captureIds: readonly string[],
  pivot: Pivot,
  read: (id: string) => Promise<PlaytestRenderingEvidence>,
  signal?: AbortSignal,
  atlas?: ReturnType<typeof placementAtlas>,
) {
  const captures = new Map(job.captures?.map((frame) => [frame.id, frame]));
  const samples = [];
  for (const id of captureIds) {
    signal?.throwIfAborted();
    const capture = captures.get(id);
    if (capture?.sourceSha256 !== job.sourceSha256) {
      samples.push({ id, status: 'no-source-bound-capture' });
      continue;
    }
    const evidence = await read(id).catch(() => undefined);
    signal?.throwIfAborted();
    const scope = { id, seconds: capture.seconds, phase: capture.phase, pixelsSha256: capture.sha256 };
    if (
      evidence?.status !== 'available' || evidence.sourceSha256 !== job.sourceSha256 ||
      evidence.captureId !== id || evidence.pixelsSha256 !== capture.sha256 ||
      evidence.observationId !== capture.observationId
    ) {
      samples.push({ ...scope, status: 'drawing-evidence-unavailable' });
      continue;
    }
    const canvases = new Map(evidence.canvases.map((canvas) => [canvas.canvasId, canvas]));
    const anchors = new Map<string, NonNullable<ReturnType<typeof projectDraw>>>();
    const frameIndices = new Set<number>();
    const recentFrames: {
      index: number;
      name: string;
      sequence: number;
      pageTimeMs: number;
      anchor: number[];
    }[] = [];
    let unmapped = 0;
    let assetSha256: string | undefined;
    let count = 0;
    for (const draw of evidence.drawCalls) {
      if (
        draw.asset.status !== 'snapshot-bound' || draw.asset.path !== assetPath ||
        !draw.globalAlpha || draw.sequence > evidence.samplingWindow.callsBeforeCapture ||
        draw.pageTimeMs > evidence.samplingWindow.pageTimeBeforeCapture
      ) continue;
      const frame = atlas?.cells.get(cellKey(draw.sourceRect));
      if (
        atlas && (!frame || draw.asset.sha256 !== atlas.page.sha256 ||
          draw.intrinsic.width !== atlas.page.width || draw.intrinsic.height !== atlas.page.height)
      ) {
        unmapped++;
        continue;
      }
      const canvas = canvases.get(draw.canvasId);
      const drawPivot = frame
        ? { x: frame.pivot.x / frame.rect.width, y: frame.pivot.y / frame.rect.height }
        : pivot;
      const placement = canvas && projectDraw(draw, canvas, drawPivot, frame?.visibleBounds);
      if (!placement) continue;
      if (frame) {
        frameIndices.add(frame.index);
        if (recentFrames.at(-1)?.index !== frame.index) {
          if (recentFrames.length === 8) recentFrames.shift();
          const { sequence, pageTimeMs, anchor } = placement;
          recentFrames.push({ index: frame.index, name: frame.name, sequence, pageTimeMs, anchor });
        }
      }
      const key = JSON.stringify([placement.canvasId, placement.anchor]);
      const previous = anchors.get(key);
      if (!previous || placement.sequence > previous.sequence) anchors.set(key, placement);
      count++;
      assetSha256 = draw.asset.sha256;
    }
    const [latest, ...others] = [...anchors.values()].sort((a, b) => b.sequence - a.sequence).slice(0, 3);
    const placement = latest ? {
      ...scope, status: 'observed', assetSha256, count, anchorVariants: anchors.size, latest,
      ...(others.length ? { otherAnchors: others.map(({ canvasId, anchor, bounds, alphaBounds }) => ({ canvasId, anchor, bounds, alphaBounds })) } : {}),
      evidenceSha256: evidence.evidenceSha256,
    } : { ...scope, status: unmapped ? 'atlas-draw-unmapped' : 'draw-unobserved' };
    samples.push(atlas ? {
      ...placement,
      atlasSampling: { distinctFrames: frameIndices.size, recentFrames, unmappedDraws: unmapped },
    } : placement);
  }
  return {
    view: 'asset-placement', playtestId: job.id, sourceSha256: job.sourceSha256,
    assetPath,
    ...(atlas ? { atlas: {
      manifestPath: atlas.manifestPath, manifestSha256: atlas.manifestSha256,
      assetSha256: atlas.page.sha256, pivot: 'frame-manifest', alphaBoundsProvenance: 'manifest-frame-qa',
    } } : { pivot }),
    coordinateSpace: 'normalized-canvas-buffer',
    boundsOrder: ['x', 'y', 'width', 'height'], phaseProvenance: 'game-declared-untrusted',
    samples, entityIdentity: 'unverified', visibility: 'unknown', acceptance: false,
    coverage: 'Pre-capture draw samples. Bounds include padding. Alpha bounds project the nonzero source alpha rectangle in the manifest QA before compositing. Null means empty; omitted means unavailable. Anchor variants may span frames or instances.',
  };
}
