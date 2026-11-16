import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { IsolatedExecutor } from './isolation.ts';
import { probeMedia, runMediaProcess } from './media-runtime.ts';
import { z } from 'zod';

export const videoObservationWindowSchema = z
  .object({
    startSeconds: z.number().min(0).max(1800),
    durationSeconds: z.number().min(0.1).max(12),
    frameCount: z.number().int().min(2).max(12).default(12),
    crop: z
      .object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .strict()
      .optional(),
    focus: z.string().trim().max(1200).default(''),
  })
  .strict();
export type VideoObservationWindow = z.infer<typeof videoObservationWindowSchema>;

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const attachmentVideoVersion = 'attachment-video-visible-v1';
export interface AttachmentVideoSample {
  pipelineVersion: typeof attachmentVideoVersion;
  sourceSha256: string;
  decoderSha256: string;
  durationSeconds: number;
  width: number;
  height: number;
  samplesOnly: true;
  audioAnalyzed: false;
  window?: VideoObservationWindow;
  frames: { seconds: number; requestedSeconds: number; sha256: string; bytes: number }[];
}

/** Decode only the authorized, hash-checked local bytes. Frame times come from
 * decoded PTS, not the requested seeks. No video or sound is inferred from a still. */
export async function sampleAttachmentVideo(options: {
  executor: IsolatedExecutor;
  binary: { path: string; sha256: string };
  folder: string;
  source: Buffer;
  signal: AbortSignal;
  window?: VideoObservationWindow;
}) {
  const { executor, binary, folder, source, signal } = options;
  const window = options.window ? videoObservationWindowSchema.parse(options.window) : undefined;
  const sourceSha256 = hash(source);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    const sample = JSON.parse(
      await readFile(join(folder, 'video-sample.json'), 'utf8'),
    ) as AttachmentVideoSample;
    if (
      sample.pipelineVersion !== attachmentVideoVersion ||
      sample.sourceSha256 !== sourceSha256 ||
      sample.decoderSha256 !== binary.sha256 ||
      !Number.isFinite(sample.durationSeconds) ||
      sample.durationSeconds <= 0 ||
      sample.durationSeconds > 1800 ||
      !sample.width ||
      !sample.height ||
      sample.samplesOnly !== true ||
      sample.audioAnalyzed !== false ||
      JSON.stringify(sample.window) !== JSON.stringify(window) ||
      !Array.isArray(sample.frames) ||
      !sample.frames.length ||
      sample.frames.length > (window?.frameCount || 8)
    )
      throw Error('Invalid cached video sample');
    const frames = await Promise.all(
      sample.frames.map(async (frame, index) => {
        const bytes = await readFile(join(folder, `frame-${index}.jpg`));
        if (
          !Number.isFinite(frame.seconds) ||
          frame.seconds < 0 ||
          frame.seconds > sample.durationSeconds ||
          (window &&
            (frame.seconds < window.startSeconds ||
              frame.seconds > window.startSeconds + window.durationSeconds)) ||
          !Number.isFinite(frame.requestedSeconds) ||
          frame.requestedSeconds < 0 ||
          bytes.length > 768000 ||
          bytes.length !== frame.bytes ||
          hash(bytes) !== frame.sha256
        )
          throw Error('Cached frame changed');
        return bytes;
      }),
    );
    if (
      window &&
      (frames.length < 2 ||
        sample.frames.some((f, i) => i > 0 && f.seconds <= sample.frames[i - 1].seconds))
    )
      throw Error('Invalid cached temporal coverage');
    signal.throwIfAborted();
    return { sample, frames };
  } catch {
    signal.throwIfAborted();
  }
  // A partial decode is never published as a complete manifest.
  const staging = join(folder, 'decode-' + randomUUID());
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, 'original'), source, { mode: 0o600 });
    const info = await probeMedia(executor, binary, staging, 'original', signal);
    if (!info.hasVideo || !info.width || !info.height) throw Error('附件没有可解码的实际视频轨道');
    if (
      window &&
      (window.startSeconds + window.durationSeconds > info.durationSeconds ||
        (window.crop &&
          (window.crop.x + window.crop.width > info.width ||
            window.crop.y + window.crop.height > info.height)))
    )
      throw Error('时间窗口或原始视频像素裁片超出已核验视频范围');
    const sample: AttachmentVideoSample = {
      pipelineVersion: attachmentVideoVersion,
      sourceSha256,
      decoderSha256: binary.sha256,
      durationSeconds: info.durationSeconds,
      width: info.width,
      height: info.height,
      samplesOnly: true,
      audioAnalyzed: false,
      ...(window ? { window } : {}),
      frames: [],
    };
    const count =
      window?.frameCount || Math.min(8, Math.max(2, Math.ceil(info.durationSeconds * 2) + 1));
    const frames: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const requestedSeconds = Number(
        (window
          ? window.startSeconds +
            ((window.durationSeconds - Math.min(0.1, window.durationSeconds / count)) * i) /
              (count - 1)
          : (Math.max(0, info.durationSeconds - 0.1) * i) / (count - 1)
        ).toFixed(3),
      );
      let frame: { bytes: Buffer; seconds: number } | undefined, lastError: unknown;
      for (const seek of [
        ...new Set(
          window
            ? [requestedSeconds]
            : [
                requestedSeconds,
                Math.max(0, requestedSeconds - Math.min(1, info.durationSeconds / 2)),
                0,
              ],
        ),
      ]) {
        try {
          await rm(join(staging, 'sample.jpg'), { force: true });
          const log = await runMediaProcess(
            executor,
            binary,
            staging,
            [
              '-y',
              '-copyts',
              '-start_at_zero',
              '-ss',
              String(seek),
              '-i',
              'original',
              '-frames:v',
              '1',
              '-vf',
              (window?.crop
                ? `crop=${window.crop.width}:${window.crop.height}:${window.crop.x}:${window.crop.y}:exact=1,`
                : '') +
                "scale=w='min(1024,iw)':h='min(1024,ih)':force_original_aspect_ratio=decrease,showinfo",
              '-pix_fmt',
              'yuvj420p',
              '-vsync',
              '0',
              '-q:v',
              '6',
              '-update',
              '1',
              'sample.jpg',
            ],
            signal,
            20000,
          );
          const pts = log.match(/\bn:\s*0\s+pts:\s*-?\d+\s+pts_time:(-?[\d.]+)/);
          const bytes = await readFile(join(staging, 'sample.jpg')),
            seconds = pts ? Number(pts[1]) : NaN;
          if (
            !bytes.length ||
            bytes.length > 768000 ||
            !Number.isFinite(seconds) ||
            seconds < 0 ||
            seconds > info.durationSeconds ||
            (window &&
              (seconds < window.startSeconds ||
                seconds > window.startSeconds + window.durationSeconds))
          )
            throw Error('视频采样没有可确认的实际帧或时间戳');
          frame = { bytes, seconds };
          break;
        } catch (error) {
          signal.throwIfAborted();
          lastError = error;
        }
      }
      if (!frame) throw lastError || Error('视频采样失败');
      // Very short/VFR clips can resolve several seeks to the same actual frame.
      if (sample.frames.some((f) => f.seconds === frame!.seconds)) continue;
      await writeFile(join(folder, `frame-${frames.length}.jpg`), frame.bytes, { mode: 0o600 });
      frames.push(frame.bytes);
      sample.frames.push({
        requestedSeconds,
        seconds: frame.seconds,
        bytes: frame.bytes.length,
        sha256: hash(frame.bytes),
      });
    }
    if (!frames.length) throw Error('没有实际视频采样帧');
    if (
      window &&
      (frames.length < 2 ||
        sample.frames.some((f, i) => i > 0 && f.seconds <= sample.frames[i - 1].seconds))
    )
      throw Error('窗口中没有两个以上按时间排序的实际帧，不能据此推断动作');
    const manifest = join(staging, 'video-sample.json');
    await writeFile(manifest, JSON.stringify(sample), { mode: 0o600 });
    await rename(manifest, join(folder, 'video-sample.json'));
    return { sample, frames };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
