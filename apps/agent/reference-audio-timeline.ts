import { createHash } from 'node:crypto';
import { mkdtemp, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const rate = 24000;
const maxSeconds = 1801;
const maxBytes = rate * 2 * maxSeconds + 65536;
const sample = z.number().int().nonnegative().max(rate * maxSeconds);
export const referenceAudioTimelineSchema = z.object({
  pipelineVersion: z.literal('reference-audio-timeline-v1'),
  sourceSha256: sha,
  sourceBytes: z.number().int().positive().max(256 * 1024 * 1024),
  decoderSha256: sha,
  decodedFrameCount: z.number().int().positive().max(1_000_000),
  decodedFramesSha256: sha,
  sampleRate: z.literal(rate),
  channels: z.literal(1),
  startSample: sample,
  endSample: sample,
  frameCount: sample.refine((value) => value > 0),
  durationSeconds: z.number().finite().positive().max(maxSeconds),
  pcmSha256: sha,
  pcmBytes: z.number().int().positive().max(maxBytes),
  rms: z.number().finite().nonnegative().max(1),
  peak: z.number().finite().nonnegative().max(1),
  silent: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.endSample - value.startSample !== value.frameCount ||
    value.durationSeconds !== value.frameCount / rate || value.silent !== (value.peak === 0))
    context.addIssue({ code: 'custom', message: '完整音轨采样端点或计量不符' });
});
export type ReferenceAudioTimeline = z.infer<typeof referenceAudioTimelineSchema>;
export const referenceAudioTimelineReceiptSchema = z.object({
  id: sha, referenceId: z.uuid(), projectId: z.uuid(), createdAt: z.iso.datetime(),
  timeline: referenceAudioTimelineSchema, manifestSha256: sha,
}).strict();
export type ReferenceAudioTimelineReceipt = z.infer<typeof referenceAudioTimelineReceiptSchema>;

/** Decode to EOF. Raw frame timestamps are checked before any sample
 * regrouping; neither a muxed WAV duration nor a requested range proves this. */
export async function decodeReferenceAudioTimeline(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  source: Buffer; signal: AbortSignal;
}) {
  const { executor, binary, source, signal } = options;
  if (!source.length || source.length > 256 * 1024 * 1024) throw Error('原始参考字节超过预算');
  const folder = await mkdtemp(join(tmpdir(), 'lightmao-audio-timeline-'));
  try {
    await writeFile(join(folder, 'original'), source, { flag: 'wx', mode: 0o600, signal });
    let startSample: number | undefined, frameCount = 0, decodedFrameCount = 0;
    const framesHash = createHash('sha256');
    await runMediaProcess(executor, binary, folder, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-start_at_zero', '-i', 'original',
      '-map', '0:a:0', '-vn',
      '-af', 'aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono,asettb=1/24000,ashowinfo',
      '-c:a', 'pcm_s16le', 'audio.wav',
    ], signal, 120000, {
      maxOutputBytes: 128 * 1024 * 1024,
      stderrLine: (line) => {
        if (!/\[Parsed_ashowinfo_[^\]]*\]/u.test(line)) return;
        const parsed = line.match(/\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bfmt:s16\s+channels:1\s+chlayout:mono\s+rate:24000\s+nb_samples:(\d+)\b/u);
        if (!parsed) throw Error('完整音轨存在无法确认的原始解码帧');
        const [n, pts, count] = parsed.slice(1).map(Number);
        if (![n, pts, count].every(Number.isSafeInteger) || count <= 0 ||
          pts < 0 || n !== decodedFrameCount) throw Error('完整音轨解码序列或时间无效');
        startSample ??= pts;
        if (pts !== startSample + frameCount) throw Error('完整参考音轨含不连续采样，无法验证时间');
        frameCount += count;
        decodedFrameCount++;
        if (pts + count > rate * maxSeconds || decodedFrameCount > 1_000_000)
          throw Error('完整音轨采样超过30分钟预算');
        framesHash.update(`${n}:${pts}:${count}\n`);
      },
    });
    signal.throwIfAborted();
    const path = join(folder, 'audio.wav'), info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
      throw Error('完整音轨输出类型或字节预算不符');
    const bytes = await readFile(path, { signal });
    const pcm = inspectPcm16Wav(bytes, maxBytes, maxSeconds, {
      sampleRate: rate, channels: 1, mismatch: '完整音轨需要24kHz单声道PCM16',
    });
    if (startSample === undefined || frameCount !== pcm.frameCount)
      throw Error('完整音轨没有全部原始时间戳或PCM计数不符');
    const timeline = referenceAudioTimelineSchema.parse({
      pipelineVersion: 'reference-audio-timeline-v1', sourceSha256: hash(source),
      sourceBytes: source.length, decoderSha256: binary.sha256,
      decodedFrameCount, decodedFramesSha256: framesHash.digest('hex'),
      startSample, endSample: startSample + frameCount, ...pcm,
      pcmSha256: hash(bytes), pcmBytes: bytes.length,
    });
    return { bytes, timeline };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Publish once to a distinct artifact directory. Legacy reference and window
 * receipts remain immutable; reloads verify their source and actual PCM bytes. */
export async function acquireReferenceAudioTimeline(options: {
  store: Store; owner: string; reference: ReferenceMedia; folder: string;
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  source: Buffer; signal: AbortSignal; verifyCurrent: () => Promise<void>;
}): Promise<ReferenceAudioTimelineReceipt> {
  const { store, owner, reference, folder, source, signal } = options;
  if (source.length !== reference.bytes || hash(source) !== reference.sha256)
    throw Error('完整音轨原始参考哈希或字节不符');
  const id = hash(JSON.stringify([owner, reference.id, reference.sha256, 'reference-audio-timeline-v1']));
  const directory = join(folder, 'audio-timeline-v1');
  const saved = store.get('reference-audio-timeline', id, owner);
  if (saved) {
    const receipt = referenceAudioTimelineReceiptSchema.parse(saved);
    const { manifestSha256, ...body } = receipt;
    if (receipt.id !== id || receipt.projectId !== reference.projectId ||
      receipt.referenceId !== reference.id || receipt.timeline.sourceSha256 !== reference.sha256 ||
      receipt.timeline.sourceBytes !== source.length || hash(JSON.stringify(body)) !== manifestSha256)
      throw Error('完整音轨原始回执绑定不符');
    const dirStat = await lstat(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw Error('完整音轨封存目录无效');
    const load = async (file: string, maximum: number, expected?: number) => {
      const path = join(directory, file), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > maximum ||
        (expected !== undefined && info.size !== expected)) throw Error('完整音轨封存文件尺寸或类型不符');
      return readFile(path, { signal });
    };
    const manifest = await load('receipt.json', 16384);
    if (JSON.stringify(JSON.parse(manifest.toString('utf8'))) !== JSON.stringify(receipt))
      throw Error('完整音轨原始清单已变化');
    const bytes = await load('audio.wav', maxBytes, receipt.timeline.pcmBytes);
    if (hash(bytes) !== receipt.timeline.pcmSha256) throw Error('完整音轨封存PCM哈希已变化');
    const pcm = inspectPcm16Wav(bytes, maxBytes, maxSeconds, {
      sampleRate: rate, channels: 1, mismatch: '完整音轨PCM格式不符',
    });
    for (const key of ['frameCount', 'durationSeconds', 'rms', 'peak', 'silent'] as const)
      if (pcm[key] !== receipt.timeline[key]) throw Error('完整音轨原始计量已变化');
    await options.verifyCurrent();
    return receipt;
  }
  const decoded = await decodeReferenceAudioTimeline(options);
  await options.verifyCurrent();
  signal.throwIfAborted();
  const body = {
    id, referenceId: reference.id, projectId: reference.projectId,
    createdAt: new Date().toISOString(), timeline: decoded.timeline,
  };
  const receipt = referenceAudioTimelineReceiptSchema.parse({
    ...body, manifestSha256: hash(JSON.stringify(body)),
  });
  const staging = await mkdtemp(join(folder, '.audio-timeline-'));
  try {
    await writeFile(join(staging, 'audio.wav'), decoded.bytes, { flag: 'wx', mode: 0o600, signal });
    await writeFile(join(staging, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, signal });
    // An existing nonempty directory cannot be replaced by rename. Preserve
    // orphaned/interrupted artifacts as conflicts, never overwrite evidence.
    await rename(staging, directory);
    const inserted = store.db.prepare(
      'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
    ).run('reference-audio-timeline', id, owner, JSON.stringify(receipt));
    if (!inserted.changes) throw Error('完整音轨原始回执冲突，未改写');
    return receipt;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function referenceAudioTimelinePage(receipt: ReferenceAudioTimelineReceipt, offset = 0, limit = 16) {
  const { timeline } = receipt;
  const count = Math.ceil(timeline.frameCount / (12 * rate));
  const suggestedWindows = Array.from({ length: Math.max(0, Math.min(limit, count - offset)) }, (_, i) => {
    const start = timeline.startSample + (offset + i) * 12 * rate;
    const end = Math.min(timeline.endSample, start + 12 * rate);
    // Tool windows have millisecond precision. Round outwards; these requested
    // windows are guidance only, never an attestation of decoded coverage.
    const startSeconds = Math.floor(start / rate * 1000) / 1000;
    const endSeconds = Math.ceil(end / rate * 1000) / 1000;
    return { startSeconds, durationSeconds: Number(Math.max(0.1, Math.min(12, endSeconds - startSeconds)).toFixed(3)) };
  });
  return {
    referenceId: receipt.referenceId, timelineReceiptId: receipt.id,
    timelineReceiptSha256: receipt.manifestSha256, timeline,
    requiredIntervals: [{
      startSample: timeline.startSample, endSample: timeline.endSample,
      startSeconds: timeline.startSample / rate, endSeconds: timeline.endSample / rate,
    }],
    suggestedWindows, totalWindows: count,
    ...(offset + suggestedWindows.length < count ? { nextOffset: offset + suggestedWindows.length } : {}),
    coverageAuthority: 'actual-complete-decoded-reference-pcm',
    windowsAuthority: 'requested-guidance-only',
    wholeGameAcceptance: false,
  };
}
