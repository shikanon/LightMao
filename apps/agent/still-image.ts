import { createHash } from 'node:crypto';

// Load the packaged codec only for raster work. No subprocess, input path, or
// original file in the preview cache. Keep the accepted formats narrower than libvips.
export async function openStill(source: Buffer, maxPixels = 32 * 1024 * 1024) {
  const magic = source.subarray(0, 12);
  const expected =
    magic.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'png'
      : magic.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'jpeg'
        : /^GIF8[79]a$/.test(magic.subarray(0, 6).toString('latin1'))
          ? 'gif'
          : /^RIFF[\s\S]{4}WEBP$/.test(magic.toString('latin1'))
            ? 'webp'
            : undefined;
  if (!expected || source.length > 32 * 1024 * 1024)
    throw Error('图片须为不超过 32 MiB 的 PNG、JPEG、WebP 或 GIF');
  const { default: sharp } = await import('sharp');
  const image = sharp(source, { limitInputPixels: maxPixels, pages: 1, failOn: 'error' });
  const metadata = await image.metadata();
  if (metadata.format !== expected) throw Error('图片格式与文件内容不符');
  const decoderSha256 = createHash('sha256')
    .update(JSON.stringify(['still-v1', process.platform, process.arch, sharp.versions]))
    .digest('hex');
  return { image, decoderSha256 };
}

export async function stillPreview(
  source: Buffer,
  limit: number,
  signal: AbortSignal,
  crop?: { x: number; y: number; width: number; height: number },
) {
  signal.throwIfAborted();
  const { image, decoderSha256 } = await openStill(source);
  // Crops are specified in original, unrotated raster coordinates.
  if (crop) image.extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height });
  else image.autoOrient();
  image.flatten({ background: '#ffffff' });
  for (const edge of limit === 768000 ? [1536, 1024, 640] : [1024, 768, 512, 384, 256, 192, 128]) {
    signal.throwIfAborted();
    const { data, info } = await image
      .clone()
      .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .timeout({ seconds: 10 })
      .toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    if (data.length && data.length <= limit)
      return { bytes: data, width: info.width, height: info.height, decoderSha256 };
  }
  throw Error('无法生成大小受控的实际图像样本');
}
