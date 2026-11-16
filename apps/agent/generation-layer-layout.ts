import { z } from 'zod';
import { layerBoundingBox } from '../../packages/shared/generation-layers.ts';
import type { GenerationJob } from '../../packages/shared/types.ts';

export const layerPlacementViewport = z
  .object({ width: z.number().int().min(1).max(8192), height: z.number().int().min(1).max(8192) })
  .strict();
const crop = z
  .object({
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    ...layerPlacementViewport.shape,
  })
  .strict();
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const assetId = z.uuid();
const referenceFrame = z.object({
  assetId,
  sha256: sha,
  referenceId: z.uuid(),
  frameId: z.string().regex(/^[\w-]{1,80}$/u),
  seconds: z.number().finite().nonnegative(),
  crop: crop.nullable(),
  frameSize: layerPlacementViewport,
});
type Rect = [x: number, y: number, width: number, height: number];
type LayerJob = Pick<
  GenerationJob,
  'kind' | 'status' | 'asset' | 'layers' | 'sourceReferenceAssetId' | 'sourceReferenceSha256'
>;

function baseDimensions(size: unknown) {
  if (typeof size !== 'string' || !/^[1-9]\d{0,3}x[1-9]\d{0,3}$/u.test(size)) return;
  const [width, height] = size.split('x').map(Number);
  if (width <= 4096 && height <= 4096) return { width, height };
}

/** Read-only geometry for the delivered layers. A crop can be placed into its
 * parent only when the original native-frame grant matches the job's input bytes. */
export function generationLayerLayout(job: LayerJob, viewportInput?: unknown, reference?: unknown) {
  if (job.kind !== 'image' || job.status !== 'completed') return;
  if (
    !Array.isArray(job.layers) ||
    job.layers.length < 2 ||
    job.layers.length > 17 ||
    job.layers.some((layer) => !layer || typeof layer !== 'object')
  )
    return;
  const layers = [...job.layers].sort((a, b) => a.zIndex - b.zIndex);
  const base = layers[0];
  const dimensions = baseDimensions(base.size);
  if (
    base.zIndex !== 0 ||
    !dimensions ||
    base.boundingBox !== undefined ||
    !job.asset ||
    job.asset.id !== base.asset?.id ||
    job.asset.sha256 !== base.asset?.sha256
  )
    return;
  const anchor = referenceFrame.safeParse(reference).data;
  const candidate = anchor?.crop ?? (anchor && { x: 0, y: 0, ...anchor.frameSize });
  const native =
    anchor &&
    candidate &&
    anchor.assetId === job.sourceReferenceAssetId &&
    anchor.sha256 === job.sourceReferenceSha256 &&
    candidate.x + candidate.width <= anchor.frameSize.width &&
    candidate.y + candidate.height <= anchor.frameSize.height &&
    Math.abs((dimensions.width * candidate.height) / (dimensions.height * candidate.width) - 1) <=
      0.02
      ? { reference: anchor, region: candidate }
      : undefined;
  const spaceSize = native?.reference.frameSize ?? dimensions;
  const region = native?.region ?? { x: 0, y: 0, ...dimensions };
  const viewport = layerPlacementViewport.safeParse(viewportInput ?? spaceSize).data;
  if (!viewport) return;
  const scale = Math.min(viewport.width / spaceSize.width, viewport.height / spaceSize.height);
  const originX = (viewport.width - spaceSize.width * scale) / 2;
  const originY = (viewport.height - spaceSize.height * scale) / 2;
  const scaleX = (region.width * scale) / dimensions.width;
  const scaleY = (region.height * scale) / dimensions.height;
  // Keep fractions for Canvas and Godot. A tiny valid rectangle must not round to zero.
  const round = (px: number) => Math.round(px * 10_000) / 10_000 || px;
  const rows: { zIndex: number; drawRect: Rect }[] = [];
  for (const layer of layers) {
    if (
      !Number.isSafeInteger(layer.zIndex) ||
      layer.zIndex < 0 ||
      layer.zIndex > 16 ||
      layer.zIndex === rows.at(-1)?.zIndex ||
      !assetId.safeParse(layer.asset?.id).success ||
      !sha.safeParse(layer.asset?.sha256).success
    )
      return;
    const bounds = layerBoundingBox.safeParse(layer.boundingBox).data;
    const box = layer.zIndex === 0 ? [0, 0, dimensions.width, dimensions.height] : bounds?.absolute;
    if (!box || box[2] > dimensions.width || box[3] > dimensions.height) return;
    if (
      bounds?.normalized?.some(
        (n, i) =>
          Math.abs(n - (box[i] / (i % 2 ? dimensions.height : dimensions.width)) * 1000) > 2,
      )
    )
      return;
    const [left, top, right, bottom] = box;
    rows.push({
      zIndex: layer.zIndex,
      drawRect: [
        round(originX + region.x * scale + left * scaleX),
        round(originY + region.y * scale + top * scaleY),
        round((right - left) * scaleX),
        round((bottom - top) * scaleY),
      ],
    });
  }
  return {
    protocol: 'lightmao-layer-placement-v1' as const,
    space: native ? ('native-reference-frame' as const) : ('generation-canvas' as const),
    viewport,
    ...(native ? { referenceFrame: native.reference } : {}),
    geometryOnly: true as const,
    rows,
  };
}

export function nativeLayerPlacement(job: LayerJob, zIndex: number | undefined, reference: unknown) {
  if (!zIndex) return;
  const layout = generationLayerLayout(job, undefined, reference);
  if (layout?.space !== 'native-reference-frame') return;
  const row = layout.rows.find((layer) => layer.zIndex === zIndex);
  if (row)
    return {
      baseSize: [layout.viewport.width, layout.viewport.height] as [number, number],
      drawRect: row.drawRect,
    };
}
