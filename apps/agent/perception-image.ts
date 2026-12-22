import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePng, type RgbaImage } from '../../packages/shared/rgba-png.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { openStill } from './still-image.ts';
import { type detectFfmpeg, runMediaProcess } from './media-runtime.ts';

// Matches the backend frame validator. This is a transport limit, not an evidence edit.
export const PERCEPTION_IMAGE_MAX_BYTES = 768000;
type ImageMime = 'image/png' | 'image/jpeg';
type AlphaRange = { min: number; max: number };
export interface PerceptionImageProvenance {
  version: 'perception-image-transport-v1';
  original: {
    sha256: string;
    bytes: number;
    mime: ImageMime;
    width?: number;
    height?: number;
    alpha?: AlphaRange;
  };
  encoded: {
    sha256: string;
    bytes: number;
    mime: ImageMime;
    width?: number;
    height?: number;
    alpha?: AlphaRange;
  };
  method: 'original' | 'jpeg-reencode' | 'jpeg-downsample' | 'png-reencode' | 'png-downsample';
  alpha: 'unchanged' | 'opaque-decoded' | 'preserved';
  quality?: number;
  ffmpegSha256?: string;
  decoderSha256?: string;
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function checkMagic(bytes: Buffer, mime: ImageMime) {
  if (
    !bytes.length ||
    !(mime === 'image/png'
      ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : mime === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
  )
    throw Error('图像MIME与PNG/JPEG魔数不符，未提交感知请求');
}
function alphaRange(image: RgbaImage): AlphaRange {
  let min = 255,
    max = 0;
  for (let at = 3; at < image.data.length; at += 4) {
    min = Math.min(min, image.data[at]);
    max = Math.max(max, image.data[at]);
  }
  return { min, max };
}

/** Preserve original evidence bytes; only an oversized transport gets an explicit derived encoding. */
export async function fitPerceptionImage(options: {
  bytes: Buffer;
  mime: ImageMime;
  executor: IsolatedExecutor;
  binary?: Awaited<ReturnType<typeof detectFfmpeg>>;
  signal?: AbortSignal;
}): Promise<{ bytes: Buffer; mime: ImageMime; provenance: PerceptionImageProvenance }> {
  const { bytes, mime, executor } = options;
  options.signal?.throwIfAborted();
  checkMagic(bytes, mime);
  const original = { sha256: sha(bytes), bytes: bytes.length, mime };
  if (bytes.length <= PERCEPTION_IMAGE_MAX_BYTES)
    return {
      bytes,
      mime,
      provenance: {
        version: 'perception-image-transport-v1',
        original,
        encoded: { ...original },
        method: 'original',
        alpha: 'unchanged',
      },
    };
  if (bytes.length > 32 * 1024 * 1024)
    throw Error('图像传输派生的本地输入超过32MiB，未提交感知请求');
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(60000),
  ]);
  // Preserve the explicitly supplied isolated evidence decoder when available.
  // Ordinary stills need neither a binary on PATH nor a process sandbox.
  const binary = options.binary && (await executor.ready()).available ? options.binary : undefined;
  const builtin = binary ? undefined : await openStill(bytes, 16777216);
  signal.throwIfAborted();
  const scratch = binary ? await mkdtemp(join(tmpdir(), 'lightmao-perception-image-')) : undefined;
  try {
    let decoded: RgbaImage;
    if (binary && scratch) {
      await writeFile(join(scratch, 'input'), bytes, { flag: 'wx', mode: 0o600 });
      signal.throwIfAborted();
      await runMediaProcess(
        executor,
        binary,
        scratch,
        [
          '-max_pixels',
          '16777216',
          '-noautorotate',
          '-i',
          'input',
          '-an',
          '-sn',
          '-dn',
          '-frames:v',
          '1',
          '-map_metadata',
          '-1',
          '-vf',
          'format=rgba',
          '-threads',
          '1',
          'decoded.png',
        ],
        signal,
      );
      decoded = decodePng(await readFile(join(scratch, 'decoded.png')));
    } else {
      const { data, info } = await builtin!.image
        .clone()
        .toColourspace('srgb')
        .ensureAlpha()
        .raw()
        .timeout({ seconds: 15 })
        .toBuffer({ resolveWithObject: true });
      decoded = { width: info.width, height: info.height, data };
    }
    signal.throwIfAborted();
    const sourceAlpha = alphaRange(decoded),
      transparent = sourceAlpha.min < 255,
      outputMime: ImageMime = transparent ? 'image/png' : 'image/jpeg',
      source = { ...original, width: decoded.width, height: decoded.height, alpha: sourceAlpha };
    let attempt = 0;
    const encode = async (width: number, height: number, quality?: number) => {
      signal.throwIfAborted();
      const file = `candidate-${++attempt}.${transparent ? 'png' : 'jpg'}`,
        resized = width !== decoded.width || height !== decoded.height;
      let fitted: Buffer;
      if (binary && scratch) {
        await runMediaProcess(
          executor,
          binary,
          scratch,
          [
            '-i',
            'decoded.png',
            '-an',
            '-sn',
            '-dn',
            '-frames:v',
            '1',
            '-map_metadata',
            '-1',
            '-vf',
            [
              ...(resized ? [`scale=${width}:${height}:flags=lanczos`] : []),
              `format=${transparent ? 'rgba' : 'yuvj444p'}`,
            ].join(','),
            ...(transparent
              ? ['-c:v', 'png', '-compression_level', '9', '-pred', 'mixed']
              : ['-c:v', 'mjpeg', '-q:v', String(quality)]),
            '-threads',
            '1',
            file,
          ],
          signal,
        );
        fitted = await readFile(join(scratch, file));
      } else {
        const candidate = builtin!.image
          .clone()
          .resize(width, height, { fit: 'fill' })
          .timeout({ seconds: 15 });
        fitted = await (
          transparent ? candidate.png({ compressionLevel: 9 }) : candidate.jpeg({ quality })
        ).toBuffer();
      }
      signal.throwIfAborted();
      checkMagic(fitted, outputMime);
      if (fitted.length > PERCEPTION_IMAGE_MAX_BYTES) return;
      const alpha = transparent ? alphaRange(decodePng(fitted)) : undefined;
      if (transparent && alpha!.min === 255)
        throw Error('图像传输派生丢失了原始透明度，未提交感知请求');
      signal.throwIfAborted();
      const provenance: PerceptionImageProvenance = {
        version: 'perception-image-transport-v1',
        original: source,
        encoded: {
          sha256: sha(fitted),
          bytes: fitted.length,
          mime: outputMime,
          width,
          height,
          ...(alpha ? { alpha } : {}),
        },
        method: transparent
          ? resized
            ? 'png-downsample'
            : 'png-reencode'
          : resized
            ? 'jpeg-downsample'
            : 'jpeg-reencode',
        alpha: transparent ? 'preserved' : 'opaque-decoded',
        ...(!transparent ? { quality } : {}),
        ...(binary ? { ffmpegSha256: binary.sha256 } : { decoderSha256: builtin!.decoderSha256 }),
      };
      return { bytes: fitted, mime: outputMime, provenance };
    };
    // Full-resolution JPEG is preferred over resizing an opaque screenshot.
    for (const quality of transparent
      ? [undefined]
      : binary
        ? [3, 6, 10, 16, 24, 31]
        : [90, 80, 65, 50]) {
      const result = await encode(decoded.width, decoded.height, quality);
      if (result) return result;
    }
    const longest = Math.max(decoded.width, decoded.height);
    let edge = longest;
    for (let step = 0; step < 20; step++) {
      const next = Math.max(32, Math.floor(edge * 0.8));
      if (next >= edge) break;
      edge = next;
      const width = Math.max(1, Math.round((decoded.width * edge) / longest)),
        height = Math.max(1, Math.round((decoded.height * edge) / longest)),
        result = await encode(width, height, transparent ? undefined : binary ? 6 : 80);
      if (result) return result;
    }
    throw Error('无法在保留透明度及传输预算内编码截图，未提交感知请求');
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
