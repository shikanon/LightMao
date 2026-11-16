import { createHash } from 'node:crypto';
import { z } from 'zod';
import { decodePng, encodePng, fitFrameToLimit } from './rgba-png.ts';

export const videoAlphaAnchorVersion = 'alpha-to-chroma-v1';
export const videoAnchorRatio = z.enum(['1:1', '16:9', '9:16']);
export type VideoAnchorRatio = z.infer<typeof videoAnchorRatio>;
export const defaultVideoAnchorPaddingPercent = 12;
export const maxVideoAnchorPaddingPercent = 32;
export const videoAnchorPaddingPercent = z
  .number()
  .int()
  .min(defaultVideoAnchorPaddingPercent)
  .max(maxVideoAnchorPaddingPercent);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const videoAlphaAnchorsSchema = z
  .object({
    version: z.literal(videoAlphaAnchorVersion),
    ratio: videoAnchorRatio,
    paddingPercent: videoAnchorPaddingPercent.optional(),
    frames: z
      .array(
        z
          .object({
            assetId: z.uuid(),
            sourceSha256: sha256,
            conditioningPixelSha256: sha256,
            sourceWidth: z.number().int().min(1).max(4096),
            sourceHeight: z.number().int().min(1).max(4096),
          })
          .strict(),
      )
      .min(1)
      .max(2),
  })
  .strict()
  .transform(({ paddingPercent, ...anchors }) => ({
    ...anchors,
    ...(paddingPercent !== undefined && paddingPercent !== defaultVideoAnchorPaddingPercent
      ? { paddingPercent }
      : {}),
  }));
export type VideoAlphaAnchors = z.infer<typeof videoAlphaAnchorsSchema>;

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const canvas = {
  '1:1': [1024, 1024],
  '16:9': [1152, 648],
  '9:16': [648, 1152],
} as const;

/** The original source coordinate space is preserved across poses. The same
 * input bytes produce the same opaque conditioning image on both hosts. */
export function prepareVideoAlphaAnchor(
  input: Buffer,
  ratio: VideoAnchorRatio,
  paddingPercent = defaultVideoAnchorPaddingPercent,
) {
  if (input.length > 8 * 1024 * 1024) throw Error('视频锚图须为8MiB以内的PNG');
  const source = decodePng(input);
  const pixels = source.width * source.height;
  let transparent = 0;
  let visible = 0;
  let sourceTouchesEdge = false;
  for (let index = 0; index < pixels; index++) {
    const alpha = source.data[index * 4 + 3];
    if (alpha === 0) transparent++;
    if (alpha < 8) continue;
    visible++;
    const x = index % source.width;
    if (x === 0 || x === source.width - 1 || index < source.width || index >= pixels - source.width)
      sourceTouchesEdge = true;
  }
  if (transparent < pixels * 0.01 || visible < pixels * 0.001)
    throw Error('锚图需要可见主体和真实Alpha留白。请先准备或检查独立透明PNG');
  const [width, height] = canvas[ratio];
  const margin = Math.round(
    (Math.min(width, height) * videoAnchorPaddingPercent.parse(paddingPercent)) / 100,
  );
  const scale = Math.min(
    (width - 2 * margin) / source.width,
    (height - 2 * margin) / source.height,
  );
  const fit = fitFrameToLimit(
    source,
    Math.max(1, Math.floor(Math.max(source.width, source.height) * scale)),
  );
  const x = Math.floor((width - fit.width) / 2),
    y = Math.floor((height - fit.height) / 2);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i + 1] = 255;
    data[i + 3] = 255;
  }
  for (let row = 0; row < fit.height; row++)
    for (let column = 0; column < fit.width; column++) {
      const from = (row * fit.width + column) * 4;
      const to = ((y + row) * width + x + column) * 4;
      const alpha = fit.data[from + 3] / 255;
      data[to] = Math.round(fit.data[from] * alpha);
      data[to + 1] = Math.round(fit.data[from + 1] * alpha + 255 * (1 - alpha));
      data[to + 2] = Math.round(fit.data[from + 2] * alpha);
    }
  const bytes = encodePng({ width, height, data });
  return {
    bytes,
    proof: {
      sourceWidth: source.width,
      sourceHeight: source.height,
      sourceSha256: hash(input),
      conditioningPixelSha256: hash(data),
      ...(paddingPercent !== defaultVideoAnchorPaddingPercent ? { paddingPercent } : {}),
      canvas: { width, height, keyColor: '#00ff00', margin },
      placement: { x, y, width: fit.width, height: fit.height },
      sourceTouchesEdge,
    },
  };
}
