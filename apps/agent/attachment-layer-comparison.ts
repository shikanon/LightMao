import { z } from 'zod';
import { layerBoundingBox } from '../../packages/shared/generation-layers.ts';
import type { GenerationJob } from '../../packages/shared/types.ts';

export const attachmentLayerComparisonVersion = 'visible-layer-v1';
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const dimension = z.number().int().min(1).max(4096);
export const attachmentLayerComparisonSchema = z
  .object({
    generationJobId: z.uuid(),
    zIndex: z.number().int().min(1).max(16),
    name: z.string().max(160).optional(),
    baseWidth: dimension,
    baseHeight: dimension,
    absoluteBBox: layerBoundingBox.shape.absolute,
    assetSha256: sha256,
    referenceSha256: sha256,
  })
  .strict()
  .refine(
    (scope) =>
      scope.absoluteBBox[2] <= scope.baseWidth && scope.absoluteBBox[3] <= scope.baseHeight,
  );
export type AttachmentLayerComparison = z.infer<typeof attachmentLayerComparisonSchema>;

/** The caller resolves the job using the current project and conversation's
 * authorized generation history. A model-supplied box cannot set this scope. */
export function attachmentLayerComparison(
  job: GenerationJob | undefined,
  assetId: string,
  referenceAssetId: string | undefined,
) {
  if (
    !job ||
    job.status !== 'completed' ||
    job.kind !== 'image' ||
    !referenceAssetId ||
    job.sourceReferenceAssetId !== referenceAssetId
  )
    return;
  const layers = job.layers?.filter((layer) => layer.asset.id === assetId) ?? [];
  const bases = job.layers?.filter((layer) => layer.zIndex === 0) ?? [];
  if (layers.length !== 1 || bases.length !== 1 || bases[0].asset.id !== job.asset?.id) return;
  const layer = layers[0];
  const bounds = layerBoundingBox.safeParse(layer.boundingBox);
  const baseSize = bases[0].size;
  if (!bounds.success || !baseSize || !/^[1-9]\d{0,3}x[1-9]\d{0,3}$/.test(baseSize)) return;
  const [baseWidth, baseHeight] = baseSize.split('x').map(Number);
  const parsed = attachmentLayerComparisonSchema.safeParse({
    generationJobId: job.id,
    zIndex: layer.zIndex,
    name: layer.name,
    baseWidth,
    baseHeight,
    absoluteBBox: bounds.data.absolute,
    assetSha256: layer.asset.sha256,
    referenceSha256: job.sourceReferenceSha256,
  });
  if (parsed.success) return parsed.data;
}

export function attachmentLayerReferenceCrop(
  layer: AttachmentLayerComparison,
  { width, height }: { width: number; height: number },
) {
  // Allow integer rounding of an aspect-preserving provider resize. A changed
  // aspect may mean cropping or padding, so it cannot identify the original ROI.
  if (
    !dimension.safeParse(width).success || !dimension.safeParse(height).success ||
    Math.abs(width * layer.baseHeight - height * layer.baseWidth) >
      Math.max(width, height, layer.baseWidth, layer.baseHeight)
  ) return;
  const [x0, y0, x1, y1] = layer.absoluteBBox;
  const left = Math.floor((x0 * width) / layer.baseWidth);
  const top = Math.floor((y0 * height) / layer.baseHeight);
  const right = Math.ceil((x1 * width) / layer.baseWidth);
  const bottom = Math.ceil((y1 * height) / layer.baseHeight);
  // Preserve neighboring pixels so the review can detect cut-off edges.
  const margin = Math.min(24, Math.ceil(Math.min(right - left, bottom - top) / 8));
  const x = Math.max(0, left - margin),
    y = Math.max(0, top - margin);
  return {
    x,
    y,
    width: Math.min(width, right + margin) - x,
    height: Math.min(height, bottom + margin) - y,
  };
}
