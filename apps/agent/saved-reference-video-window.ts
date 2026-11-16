import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { continuousVideoWindowSchema, inspectEvidenceMp4, VIDEO_EVIDENCE_LIMITS,
  type ContinuousVideoWindow } from '../../packages/shared/video-evidence.ts';
import { videoTimeline, type PreparedVideoWindow } from './video-evidence.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const seconds = z.number().finite().nonnegative();
const times = z.array(seconds).min(2).max(VIDEO_EVIDENCE_LIMITS.frames);
const receiptSchema = z.object({
  version: z.literal('continuous-video-window-v2'), id: sha, sourceSha256: sha, decoderSha256: sha,
  window: continuousVideoWindowSchema, sourceFrameSeconds: times, seekFrameSeconds: seconds,
  sourceTimeline: z.object({
    frameSeconds: times, frameCount: z.number().int().min(2).max(VIDEO_EVIDENCE_LIMITS.frames),
    firstSeconds: seconds, lastSeconds: seconds, maximumObservedGapSeconds: seconds,
    coverage: z.literal('all-decoded-frames'), droppedFrames: z.literal('unknown'),
  }).strict(),
  terminalSourceDurationSeconds: seconds.positive(), terminalDeliveredDurationSeconds: seconds.positive(),
  mp4: z.object({
    sha256: sha, bytes: z.number().int().positive().max(VIDEO_EVIDENCE_LIMITS.bytes),
    codec: z.literal('h264'), width: z.number().int().positive(), height: z.number().int().positive(),
    frameCount: z.number().int().min(2).max(VIDEO_EVIDENCE_LIMITS.frames),
    durationSeconds: seconds.positive(), frameSeconds: times, audioCaptured: z.literal(false),
  }).strict(),
  offsetSeconds: seconds, modelSamplingFps: z.number().finite().min(.2).max(VIDEO_EVIDENCE_LIMITS.modelFps),
  audioAnalyzed: z.literal(false), acceptance: z.literal(false), limitation: z.string(), manifestSha256: sha,
}).strict();
function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
    a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
/** Do not read unbounded growing files or follow a receipt/MP4 symlink. */
async function readStableFile(path: string, limit: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size <= 0 || before.size > limit)
      throw Error('原视频封存文件类型或字节预算无效');
    const buffer = Buffer.alloc(before.size + 1); let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const read = await file.read(buffer, length, buffer.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    const after = await file.stat(), current = await lstat(path);
    if (length !== before.size || !sameFile(before, after) || !sameFile(before, current))
      throw Error('原视频封存文件在读取期间变化');
    signal?.throwIfAborted();
    return { bytes: buffer.subarray(0, length), stat: before };
  } finally { await file.close(); }
}

/** Only authenticated pure-original callers use this reader. The expected
 * manifest SHA comes from their durable intent, never a directory candidate.
 * The original decoder is sealed provenance; no current binary is needed. */
export async function readSavedReferenceVideoWindow(options: {
  folder: string; source: Buffer; window: ContinuousVideoWindow;
  manifestSha256: string; signal?: AbortSignal;
}): Promise<PreparedVideoWindow & { pins: { path: string; stat: Stats }[] }> {
  const { folder, source, signal } = options, window = continuousVideoWindowSchema.parse(options.window);
  const expectedManifest = sha.parse(options.manifestSha256), sourceSha256 = hash(source);
  signal?.throwIfAborted();
  const directoryBefore = await lstat(folder);
  if (!directoryBefore.isDirectory() || directoryBefore.isSymbolicLink())
    throw Error('原视频窗口封存目录类型无效');
  let target: { path: string; raw: unknown; bytes: Buffer; stat: Stats } | undefined;
  // Streaming directory iteration retains only the selected bounded receipt.
  const directory = await opendir(folder);
  for await (const entry of directory) {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}\.json$/u.test(entry.name) || !entry.isFile()) continue;
    const path = join(folder, entry.name);
    let saved: Awaited<ReturnType<typeof readStableFile>>, raw: any;
    try {
      saved = await readStableFile(path, 128000, signal);
      raw = JSON.parse(saved.bytes.toString('utf8'));
    } catch { signal?.throwIfAborted(); continue; }
    if (raw?.manifestSha256 !== expectedManifest) continue;
    if (target) throw Error('原视频窗口封存清单不唯一');
    target = { path, raw, ...saved };
  }
  if (!target) throw Error('原视频窗口封存文件缺失或损坏，未重新生成或提交');
  const { manifestSha256, ...body } = target.raw as Record<string, unknown>;
  if (hash(JSON.stringify(body)) !== expectedManifest || manifestSha256 !== expectedManifest)
    throw Error('原视频窗口封存清单SHA变化');
  const sample = receiptSchema.parse(target.raw);
  const id = hash(JSON.stringify({
    version: sample.version, sourceSha256, decoderSha256: sample.decoderSha256, window,
  }));
  const pts = sample.sourceFrameSeconds, end = Number((window.startSeconds + window.durationSeconds).toFixed(3));
  if (sample.id !== id || target.path !== join(folder, id + '.json') || sample.sourceSha256 !== sourceSha256 ||
    JSON.stringify(sample.window) !== JSON.stringify(window) || sample.modelSamplingFps !== window.fps ||
    sample.offsetSeconds !== pts[0] || sample.seekFrameSeconds > pts[0] ||
    end - sample.seekFrameSeconds > window.durationSeconds + 30 ||
    pts.some((t, i) => t < window.startSeconds - 1e-6 || t >= end + 1e-6 || (i > 0 && t <= pts[i - 1])) ||
    JSON.stringify(sample.sourceTimeline) !== JSON.stringify(videoTimeline(pts)) ||
    Math.abs(sample.terminalDeliveredDurationSeconds -
      Math.min(sample.terminalSourceDurationSeconds, end - pts.at(-1)!)) > .000001)
    throw Error('原视频窗口原片、解码器身份或逐帧谱系变化');
  const mp4Path = join(folder, id + '.mp4');
  const savedMp4 = await readStableFile(mp4Path, VIDEO_EVIDENCE_LIMITS.bytes, signal);
  const bytes = savedMp4.bytes, measured = inspectEvidenceMp4(bytes);
  if (bytes.length !== sample.mp4.bytes || hash(bytes) !== sample.mp4.sha256 ||
    JSON.stringify(measured) !== JSON.stringify({
      codec: sample.mp4.codec, width: sample.mp4.width, height: sample.mp4.height,
      frameCount: sample.mp4.frameCount, durationSeconds: sample.mp4.durationSeconds,
      frameSeconds: sample.mp4.frameSeconds, audioCaptured: sample.mp4.audioCaptured,
    }) || pts.length !== measured.frameCount ||
    pts.some((t, i) => Math.abs(t - sample.offsetSeconds - measured.frameSeconds[i]) > .00002) ||
    Math.abs(measured.durationSeconds - measured.frameSeconds.at(-1)! -
      sample.terminalDeliveredDurationSeconds) > .00002)
    throw Error('原视频窗口MP4字节、时间表或末帧谱系变化');
  const receiptAfter = await readStableFile(target.path, 128000, signal);
  if (!target.bytes.equals(receiptAfter.bytes) || !sameFile(target.stat, receiptAfter.stat) ||
    !sameFile(savedMp4.stat, await lstat(mp4Path)) ||
    !sameFile(directoryBefore, await lstat(folder)))
    throw Error('原视频窗口封存证据在读取期间变化');
  signal?.throwIfAborted();
  return { bytes, sample, pins: [
    { path: folder, stat: directoryBefore }, { path: target.path, stat: receiptAfter.stat },
    { path: mp4Path, stat: savedMp4.stat },
  ] };
}

/** Recheck after the caller's final source/access check, including all seals
 * that were read before an asynchronous original-job GET. */
export async function assertSavedReferenceVideoWindowReadCurrent(
  saved: { pins: { path: string; stat: Stats }[] }, signal?: AbortSignal,
) {
  for (const pin of saved.pins) {
    signal?.throwIfAborted();
    if (!sameFile(pin.stat, await lstat(pin.path)))
      throw Error('原视频窗口封存文件组在最终读取期间变化');
  }
}
