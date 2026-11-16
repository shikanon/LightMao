import { z } from 'zod';
import { decodePng } from './rgba-png.ts';

export const layerModels = new Set([
  'doubao-seedream-5-0-pro-260628',
  'doubao-seedream-5-0-flash-260915',
]);
const coordinates = (max: number) =>
  z
    .tuple(
      [0, 1, 2, 3].map(() => z.number().int().min(0).max(max)) as [
        z.ZodNumber,
        z.ZodNumber,
        z.ZodNumber,
        z.ZodNumber,
      ],
    )
    .refine(
      ([left, top, right, bottom]) => right > left && bottom > top,
      '图层边界框必须具有正宽高',
    );
export const layerBoundingBox = z
  .object({ absolute: coordinates(65535), normalized: coordinates(1000).optional() })
  .strict();
export type GenerationLayerBox = z.infer<typeof layerBoundingBox>;
const providerLayerShape = {
  url: z.string().min(1).max(8000).optional(),
  b64_json: z
    .string()
    .min(8)
    .max(28 * 1024 * 1024)
    .optional(),
  size: z.string().regex(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/),
  output_format: z.enum(['png', 'jpeg']),
  z_index: z.number().int().min(0).max(16),
  name: z.string().max(160).optional(),
  description: z.string().max(2000).optional(),
  bounding_box: layerBoundingBox.optional(),
};
const oneSource = (layer: { url?: string; b64_json?: string }) => !!layer.url !== !!layer.b64_json;
const legacyLayerResponse = z.object({
  data: z.array(
    z.object(providerLayerShape).strict().refine(oneSource, '图层必须恰好有一个URL或Base64来源'),
  ),
});
export const layerResponseSchema = z
  .object({
    model: z.string().max(160).optional(),
    created: z.number().int().nonnegative().optional(),
    data: z
      .array(
        z
          .object({
            ...providerLayerShape,
            // Descriptive provider metadata; actual foreground alpha is still decoded below.
            background: z.enum(['opaque', 'transparent']).optional(),
          })
          .strict()
          .refine(oneSource, '图层必须恰好有一个URL或Base64来源'),
      )
      .min(2)
      .max(17),
    usage: z
      .object({
        input_images: z.number().int().nonnegative().max(1).optional(),
        generated_images: z.number().int().nonnegative().max(17).optional(),
        output_tokens: z.number().int().nonnegative().optional(),
        total_tokens: z.number().int().nonnegative().optional(),
      })
      .optional(),
    error: z.never().optional(),
  })
  .superRefine((value, ctx) => {
    const layers = [...value.data].sort((a, b) => a.z_index - b.z_index);
    if (
      layers[0].z_index !== 0 ||
      new Set(layers.map((layer) => layer.z_index)).size !== layers.length
    )
      ctx.addIssue({ code: 'custom', message: '分层响应需要唯一底图和互不重复的z_index' });
    const [width, height] = layers[0].size.split('x').map(Number);
    if (width > 4096 || height > 4096 || width * height > 16777216)
      ctx.addIssue({ code: 'custom', message: '分层底图超过本地解码预算' });
    for (const layer of layers) {
      const [w, h] = layer.size.split('x').map(Number);
      if (w > 4096 || h > 4096 || w * h > 16777216)
        ctx.addIssue({ code: 'custom', message: '图层尺寸超过解码预算' });
      if (layer.z_index === 0 && layer.bounding_box)
        ctx.addIssue({ code: 'custom', message: '底图不应返回图层边界框' });
      if (layer.z_index > 0) {
        if (layer.output_format !== 'png' || !layer.bounding_box)
          ctx.addIssue({ code: 'custom', message: '前景必须为具有边界框的PNG图层' });
        const box = layer.bounding_box?.absolute;
        if (box && (box[2] > width || box[3] > height))
          ctx.addIssue({ code: 'custom', message: '图层边界框超出底图坐标范围' });
        const normalized = layer.bounding_box?.normalized;
        if (
          box &&
          normalized &&
          box.some(
            (value, index) =>
              Math.abs((value / (index % 2 ? height : width)) * 1000 - normalized[index]) > 2,
          )
        )
          ctx.addIssue({ code: 'custom', message: '图层绝对坐标和归一化坐标互相矛盾' });
      }
    }
  });
export type ProviderGenerationLayer = z.infer<typeof layerResponseSchema>['data'][number];

/** Only the exact legacy rejection of this newly recognized metadata qualifies.
 * A valid new parse alone cannot reinterpret an alpha/download/other failure. */
export function isLayerBackgroundMetadataFailure(raw: unknown, originalError: string) {
  if (!layerResponseSchema.safeParse(raw).success) return false;
  const legacy = legacyLayerResponse.safeParse(raw);
  if (
    legacy.success ||
    !legacy.error.issues.length ||
    legacy.error.issues.some(
      (issue) =>
        issue.code !== 'unrecognized_keys' ||
        issue.keys.length !== 1 ||
        issue.keys[0] !== 'background' ||
        issue.path.length !== 2 ||
        issue.path[0] !== 'data' ||
        typeof issue.path[1] !== 'number',
    )
  )
    return false;
  return (
    originalError === legacy.error.message || originalError === legacy.error.message.slice(0, 1600)
  );
}

/** Read actual PNG/JPEG dimensions without allocating a reference's potentially large raster. */
export function generationImageDimensions(bytes: Buffer): {
  width: number;
  height: number;
  mime: 'image/png' | 'image/jpeg';
} {
  if (
    bytes.length >= 33 &&
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.toString('ascii', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(8) === 13
  ) {
    const width = bytes.readUInt32BE(16),
      height = bytes.readUInt32BE(20);
    if (width && height && width <= 100000 && height <= 100000)
      return { width, height, mime: 'image/png' };
  }
  if (bytes[0] === 255 && bytes[1] === 216) {
    let at = 2,
      markers = 0;
    while (at + 3 < bytes.length && ++markers <= 1024) {
      if (bytes[at++] !== 255) break;
      while (bytes[at] === 255) at++;
      const type = bytes[at++];
      if (type === 0xd9 || type === 0xda) break;
      if (type === 0x01 || (type >= 0xd0 && type <= 0xd7)) continue;
      if (at + 2 > bytes.length) break;
      const size = bytes.readUInt16BE(at);
      if (size < 2 || at + size > bytes.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          type,
        ) &&
        size >= 8
      ) {
        const height = bytes.readUInt16BE(at + 3),
          width = bytes.readUInt16BE(at + 5);
        if (width && height) return { width, height, mime: 'image/jpeg' };
      }
      at += size;
    }
  }
  throw Error('PNG/JPEG参考图片没有可确认的实际尺寸');
}
export function validateGenerationLayer(bytes: Buffer, layer: ProviderGenerationLayer) {
  const dimensions = generationImageDimensions(bytes);
  if (
    dimensions.mime !== `image/${layer.output_format}` ||
    `${dimensions.width}x${dimensions.height}` !== layer.size
  )
    throw Error('实际图层格式或像素尺寸与上游声明不符');
  if (layer.z_index > 0) {
    const image = decodePng(bytes);
    let clear = 0,
      solid = 0;
    for (let at = 3; at < image.data.length; at += 4) {
      if (image.data[at] < 255) clear++;
      if (image.data[at] > 0) solid++;
    }
    if (!clear || !solid) throw Error('前景图层缺少真实透明像素或有效前景');
  } else if (dimensions.mime === 'image/png') decodePng(bytes);
  return dimensions;
}
