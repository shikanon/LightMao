import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rename, rm, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia, PerceptionJob } from '../../packages/shared/perception.ts';
import { inspectPcm16Wav, selectPcm16Wav } from '../../packages/shared/wav.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';
import { audioObservationWindowSchema, type AudioObservationWindow } from './reference-audio-window.ts';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import {
  nativeAudioWindowSchema, nativeAudioWindowVersion, type NativeAudioWindow,
} from '../../packages/shared/reference-audio-selection.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const referenceAudioContainerVersion = 'reference-audio-container-v2' as const;
const rate = 24000, maxSeconds = 1801;
const maxBytes = rate * 2 * maxSeconds + 65536;
const metadataBytes = 128 * 1024 * 1024;
const nativeFrameSchema = z.object({
  ptsSamples: integer, firstSample: integer,
  frameCount: integer.refine(v => v > 0),
}).strict();
const intervalSchema = z.object({ startSample: integer, endSample: integer })
  .strict().refine(v => v.endSample > v.startSample);
type Interval = z.infer<typeof intervalSchema>;
type NativeFrame = z.infer<typeof nativeFrameSchema>;
export const referenceAudioContainerTimelineSchema = z.object({
  pipelineVersion: z.literal(referenceAudioContainerVersion),
  sourceSha256: sha, sourceBytes: z.number().int().positive().max(256 * 1024 * 1024),
  decoderSha256: sha, decodedFrameCount: z.number().int().positive().max(1_000_000),
  decodedFramesSha256: sha, intervalsSha256: sha,
  totalIntervals: z.number().int().positive().max(1_000_000),
  sampleRate: z.literal(rate), channels: z.literal(1),
  // These are outward-quantized PTS bounds, never start + WAV sample count.
  startSample: integer.max(rate * maxSeconds), endSample: integer.max(rate * maxSeconds),
  frameCount: integer.max(rate * maxSeconds).refine(v => v > 0),
  durationSeconds: z.number().finite().positive().max(maxSeconds),
  pcmSha256: sha, pcmBytes: z.number().int().positive().max(maxBytes),
  rms: z.number().finite().nonnegative().max(1), peak: z.number().finite().nonnegative().max(1),
  silent: z.boolean(),
  native: z.object({
    sampleRate: z.number().int().min(8000).max(384000),
    channels: z.number().int().min(1).max(64),
    frameCount: integer.refine(v => v > 0),
    startSample: integer, endSample: integer,
    gaps: integer, overlaps: integer,
  }).strict(),
  clock: z.literal('original-container-pts'),
  pcmClock: z.literal('decoded-frame-order'),
  maximumModelSampleRoundingSeconds: z.literal(1 / rate),
  semanticSynchronization: z.literal('unverified'),
}).strict().superRefine((v, ctx) => {
  if (v.durationSeconds !== v.frameCount / rate || v.silent !== (v.peak === 0) ||
      v.rms > v.peak || v.endSample <= v.startSample ||
      v.startSample !== Math.floor(v.native.startSample * rate / v.native.sampleRate) ||
      v.endSample !== Math.ceil(v.native.endSample * rate / v.native.sampleRate) ||
      Math.abs(v.durationSeconds - v.native.frameCount / v.native.sampleRate) > 1 / rate ||
      v.native.endSample > v.native.sampleRate * maxSeconds ||
      v.native.frameCount > v.native.sampleRate * maxSeconds)
    ctx.addIssue({ code: 'custom', message: '原容器音轨PTS、帧序PCM或采样计量不符' });
});
export const referenceAudioContainerReceiptSchema = z.object({
  id: sha, referenceId: z.uuid(), projectId: z.uuid(), createdAt: z.iso.datetime(),
  timeline: referenceAudioContainerTimelineSchema, manifestSha256: sha,
}).strict();
export type ReferenceAudioContainerReceipt = z.infer<typeof referenceAudioContainerReceiptSchema>;
const evidenceSchema = z.object({
  frames: z.array(nativeFrameSchema).min(1).max(1_000_000),
  intervals: z.array(intervalSchema).min(1).max(1_000_000),
}).strict();
export type ReferenceAudioContainerEvidence = z.infer<typeof evidenceSchema>;
type Evidence = ReferenceAudioContainerEvidence;

export function unionAudioIntervals(rows: readonly Interval[]): Interval[] {
  const output: Interval[] = [];
  for (const row of rows.toSorted((a, b) => a.startSample - b.startSample || a.endSample - b.endSample)) {
    const last = output.at(-1);
    if (last && row.startSample <= last.endSample) last.endSample = Math.max(last.endSample, row.endSample);
    else output.push({ ...row });
  }
  return output;
}
function evidenceFromFrames(frames: NativeFrame[], sampleRate: number) {
  let count = 0, gaps = 0, overlaps = 0;
  for (const [i, frame] of frames.entries()) {
    if (frame.firstSample !== count ||
        frame.ptsSamples + frame.frameCount > sampleRate * maxSeconds)
      throw Error('原容器音轨帧序、PTS或预算不符');
    if (i) {
      const end = frames[i - 1].ptsSamples + frames[i - 1].frameCount;
      if (frame.ptsSamples > end) gaps++;
      if (frame.ptsSamples < end) overlaps++;
    }
    count += frame.frameCount;
    if (count > sampleRate * maxSeconds) throw Error('原容器音轨采样超过30分钟预算');
  }
  const intervals = unionAudioIntervals(frames.map(f => ({
    startSample: f.ptsSamples, endSample: f.ptsSamples + f.frameCount,
  })));
  return { frames, intervals, frameCount: count, gaps, overlaps };
}
type FilePin = { path: string; stat: Awaited<ReturnType<typeof lstat>> };
async function boundedFile(path: string, maximum: number, signal?: AbortSignal, pins?: FilePin[]) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    signal?.throwIfAborted();
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > maximum)
      throw Error('原容器音轨封存文件类型或字节预算不符');
    const bytes = Buffer.alloc(before.size);
    let at = 0;
    while (at < bytes.length) {
      signal?.throwIfAborted();
      const part = await file.read(bytes, at, bytes.length - at, at);
      if (!part.bytesRead) break;
      at += part.bytesRead;
    }
    const after = await file.stat();
    if (at !== before.size || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw Error('原容器音轨封存文件读取中变化');
    pins?.push({ path, stat: after });
    return bytes;
  } finally { await file.close(); }
}

/** Observe native frames BEFORE replacing their timestamps with frame order.
 * async=0 resampling then converts the concatenated decoded samples. It cannot
 * insert silence into PTS gaps or remove overlapping decoded packets. */
export async function decodeReferenceAudioContainer(options: {
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  source: Buffer; signal: AbortSignal;
}) {
  const { executor, binary, source, signal } = options;
  if (!source.length || source.length > 256 * 1024 * 1024) throw Error('原始参考字节超过预算');
  const folder = await mkdtemp(join(tmpdir(), 'lightmao-reference-container-audio-'));
  try {
    await writeFile(join(folder, 'original'), source, { flag: 'wx', mode: 0o600, signal });
    const frames: NativeFrame[] = [];
    let sampleRate = 0, channels = 0, firstSample = 0, modelFrames = 0, modelCount = 0;
    await runMediaProcess(executor, binary, folder, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original', '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,ashowinfo,asetpts=N,aresample=24000:async=0,aformat=sample_fmts=s16:channel_layouts=mono,asettb=1/24000,asetpts=N,ashowinfo',
      '-c:a', 'pcm_s16le', '-fs', String(maxBytes), 'audio.wav',
    ], signal, 120000, {
      maxOutputBytes: metadataBytes,
      stderrLine: line => {
        const kind = /\[Parsed_ashowinfo_(1|7)\b/u.exec(line)?.[1];
        if (!kind) return;
        const row = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bfmt:(\S+)\s+channels:(\d+)\s+chlayout:\S+\s+rate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
        if (!row) throw Error('参考音轨有无法确认的实际解码帧');
        const n = Number(row[1]), pts = Number(row[2]), ch = Number(row[4]);
        const sr = Number(row[5]), count = Number(row[6]);
        if (![n, pts, ch, sr, count].every(Number.isSafeInteger) || pts < 0 ||
            count <= 0 || ch < 1 || ch > 64 || sr < 8000 || sr > 384000)
          throw Error('参考音轨解码格式、采样或PTS无效');
        if (kind === '1') {
          sampleRate ||= sr; channels ||= ch;
          if (sr !== sampleRate || ch !== channels || n !== frames.length ||
              frames.length >= 1_000_000 || firstSample + count > sr * maxSeconds ||
              pts + count > sr * maxSeconds)
            throw Error('参考音轨原始格式变化或30分钟预算超限');
          frames.push({ ptsSamples: pts, firstSample, frameCount: count });
          firstSample += count;
        } else {
          if (sr !== rate || ch !== 1 || row[3] !== 's16' ||
              n !== modelFrames || pts !== modelCount || modelCount + count > rate * maxSeconds)
            throw Error('参考模型PCM帧序、格式或预算不符');
          modelCount += count; modelFrames++;
        }
      },
    });
    const bytes = await boundedFile(join(folder, 'audio.wav'), maxBytes, signal);
    const pcm = inspectPcm16Wav(bytes, maxBytes, maxSeconds, {
      sampleRate: rate, channels: 1, mismatch: '参考模型音轨需要24kHz单声道PCM16',
    });
    if (!frames.length || !modelFrames || modelCount !== pcm.frameCount)
      throw Error('参考音轨没有全部原始PTS或模型PCM长度不符');
    const evidence = evidenceFromFrames(frames, sampleRate);
    const startSample = evidence.intervals[0].startSample;
    const endSample = evidence.intervals.at(-1)!.endSample;
    const timeline = referenceAudioContainerTimelineSchema.parse({
      pipelineVersion: referenceAudioContainerVersion,
      sourceSha256: hash(source), sourceBytes: source.length, decoderSha256: binary.sha256,
      decodedFrameCount: frames.length, decodedFramesSha256: hash(JSON.stringify(frames)),
      totalIntervals: evidence.intervals.length, intervalsSha256: hash(JSON.stringify(evidence.intervals)),
      ...pcm, pcmSha256: hash(bytes), pcmBytes: bytes.length,
      startSample: Math.floor(startSample * rate / sampleRate),
      endSample: Math.ceil(endSample * rate / sampleRate),
      native: { sampleRate, channels, frameCount: firstSample, startSample, endSample,
        gaps: evidence.gaps, overlaps: evidence.overlaps },
      clock: 'original-container-pts', pcmClock: 'decoded-frame-order',
      maximumModelSampleRoundingSeconds: 1 / rate, semanticSynchronization: 'unverified',
    });
    return { bytes, timeline, evidence: evidenceSchema.parse({ frames, intervals: evidence.intervals }) };
  } finally { await rm(folder, { recursive: true, force: true }); }
}

const receiptId = (owner: string, reference: ReferenceMedia) =>
  hash(JSON.stringify([owner, reference.id, reference.sha256, referenceAudioContainerVersion]));
export async function readReferenceAudioContainer(
  store: Store, owner: string, reference: ReferenceMedia, folder: string, signal?: AbortSignal,
) {
  const id = receiptId(owner, reference);
  const original = store.get('reference-audio-timeline', id, owner);
  const receipt = referenceAudioContainerReceiptSchema.parse(original);
  const { manifestSha256, ...body } = receipt;
  if (receipt.id !== id || receipt.referenceId !== reference.id ||
      receipt.projectId !== reference.projectId || receipt.timeline.sourceSha256 !== reference.sha256 ||
      receipt.timeline.sourceBytes !== reference.bytes || hash(JSON.stringify(body)) !== manifestSha256)
    throw Error('原容器参考音轨回执绑定或哈希不符');
  const directory = join(folder, 'audio-container-v2');
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
    throw Error('原容器参考音轨封存目录类型不符');
  const pins: FilePin[] = [{ path: directory, stat: directoryStat }];
  const manifest = await boundedFile(join(directory, 'receipt.json'), 16384, signal, pins);
  if (JSON.stringify(JSON.parse(manifest.toString())) !== JSON.stringify(receipt))
    throw Error('原容器参考音轨清单已变化');
  const evidence = evidenceSchema.parse(JSON.parse(
    (await boundedFile(join(directory, 'native-frames.json'), metadataBytes, signal, pins)).toString(),
  ));
  const derived = evidenceFromFrames(evidence.frames, receipt.timeline.native.sampleRate);
  const native = receipt.timeline.native;
  if (hash(JSON.stringify(evidence.frames)) !== receipt.timeline.decodedFramesSha256 ||
      hash(JSON.stringify(evidence.intervals)) !== receipt.timeline.intervalsSha256 ||
      JSON.stringify(derived.intervals) !== JSON.stringify(evidence.intervals) ||
      evidence.frames.length !== receipt.timeline.decodedFrameCount ||
      evidence.intervals.length !== receipt.timeline.totalIntervals ||
      derived.frameCount !== native.frameCount || derived.gaps !== native.gaps || derived.overlaps !== native.overlaps ||
      evidence.intervals[0].startSample !== native.startSample || evidence.intervals.at(-1)!.endSample !== native.endSample)
    throw Error('原容器参考音轨帧PTS、计数或覆盖区间已变化');
  const bytes = await boundedFile(join(directory, 'audio.wav'), maxBytes, signal, pins);
  if (bytes.length !== receipt.timeline.pcmBytes || hash(bytes) !== receipt.timeline.pcmSha256)
    throw Error('原容器参考模型PCM字节或哈希已变化');
  const pcm = inspectPcm16Wav(bytes, maxBytes, maxSeconds, {
    sampleRate: rate, channels: 1, mismatch: '原容器参考模型PCM格式不符',
  });
  if (Object.entries(pcm).some(([key, value]) => receipt.timeline[key as keyof typeof pcm] !== value))
    throw Error('原容器参考模型PCM字节或计量已变化');
  await assertReferenceAudioContainerReadCurrent(store, owner, reference, { original, pins }, signal);
  return { receipt, evidence, bytes, original, pins };
}
/** Check every saved file and the original Store body after the caller's last
 * source/access check; no decoder or replacement receipt is used. */
export async function assertReferenceAudioContainerReadCurrent(
  store: Store, owner: string, reference: ReferenceMedia,
  saved: { original: unknown; pins: FilePin[] }, signal?: AbortSignal,
) {
  for (const pin of saved.pins) {
    signal?.throwIfAborted();
    const current = await lstat(pin.path);
    if (!['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key =>
      current[key as keyof typeof current] === pin.stat[key as keyof typeof current]))
      throw Error('原容器参考音轨文件组在读取中变化');
  }
  if (JSON.stringify(store.get('reference-audio-timeline', receiptId(owner, reference), owner)) !==
      JSON.stringify(saved.original))
    throw Error('原容器参考音轨父记录在读取中变化');
}
export async function acquireReferenceAudioContainer(options: {
  store: Store; owner: string; reference: ReferenceMedia; folder: string;
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  source: Buffer; signal: AbortSignal; verifyCurrent: () => Promise<void>;
}) {
  const { store, owner, reference, folder, source, signal } = options;
  if (source.length !== reference.bytes || hash(source) !== reference.sha256)
    throw Error('原容器音轨的参考哈希或字节不符');
  const id = receiptId(owner, reference);
  if (store.get('reference-audio-timeline', id, owner)) {
    const { receipt } = await readReferenceAudioContainer(store, owner, reference, folder, signal);
    await options.verifyCurrent();
    return receipt;
  }
  const decoded = await decodeReferenceAudioContainer(options);
  await options.verifyCurrent();
  signal.throwIfAborted();
  const body = { id, referenceId: reference.id, projectId: reference.projectId,
    createdAt: new Date().toISOString(), timeline: decoded.timeline };
  const receipt = referenceAudioContainerReceiptSchema.parse({ ...body, manifestSha256: hash(JSON.stringify(body)) });
  const staging = await mkdtemp(join(folder, '.audio-container-'));
  try {
    const evidence = JSON.stringify(decoded.evidence);
    if (Buffer.byteLength(evidence) > metadataBytes) throw Error('原容器参考PTS证据超过预算');
    await writeFile(join(staging, 'audio.wav'), decoded.bytes, { flag: 'wx', mode: 0o600, signal });
    await writeFile(join(staging, 'native-frames.json'), evidence, { flag: 'wx', mode: 0o600, signal });
    await writeFile(join(staging, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, signal });
    await rename(staging, join(folder, 'audio-container-v2'));
    const saved = store.db.prepare(
      'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
    ).run('reference-audio-timeline', id, owner, JSON.stringify(receipt));
    if (!saved.changes) throw Error('原容器参考音轨回执冲突，未改写');
    return receipt;
  } finally { await rm(staging, { recursive: true, force: true }); }
}

const segmentSchema = z.object({
  firstSample: integer, frameCount: integer.refine(v => v > 0),
  parentStartSample: integer, parentEndSample: integer,
  ptsSamples: integer, endPtsSamples: integer,
}).strict().refine(v => v.parentEndSample - v.parentStartSample === v.frameCount &&
  v.endPtsSamples > v.ptsSamples);
const containerWindowBody = z.object({
  pipelineVersion: z.literal('reference-audio-window-v2'),
  sourceSha256: sha, decoderSha256: sha, window: audioObservationWindowSchema,
  parent: z.object({
    timelineReceiptId: sha, timelineReceiptSha256: sha, pcmSha256: sha,
    decodedFramesSha256: sha, nativeSampleRate: z.number().int().min(8000).max(384000),
  }).strict(),
  audio: z.object({
    id: z.literal('reference-audio'), offsetSeconds: z.literal(0),
    durationSeconds: z.number().positive().max(12.25),
    sha256: sha, bytes: z.number().int().min(46).max(1_800_000),
    sampleRate: z.literal(rate), channels: z.literal(1), frameCount: integer.refine(v => v > 0),
    rms: z.number().min(0).max(1), peak: z.number().min(0).max(1), silent: z.boolean(),
  }).strict(),
  segments: z.array(segmentSchema).min(1).max(1_000_000),
  mappingSha256: sha, clock: z.literal('decoded-frame-order'),
  originalClock: z.literal('original-container-pts'),
  maximumModelSampleRoundingSeconds: z.literal(1 / rate),
  semanticSynchronization: z.literal('unverified'),
}).strict();
export const referenceAudioContainerWindowSchema = containerWindowBody.superRefine((v, ctx) => {
  let at = 0;
  const sr = v.parent.nativeSampleRate;
  for (const row of v.segments) {
    if (row.firstSample !== at ||
        row.ptsSamples < Math.ceil(Math.round(v.window.startSeconds * 1000) * sr / 1000) ||
        row.endPtsSamples > Math.ceil(Math.round((v.window.startSeconds + v.window.durationSeconds) * 1000) * sr / 1000))
      ctx.addIssue({ code: 'custom', message: '参考选窗映射的帧序或原PTS端点不符' });
    at += row.frameCount;
  }
  if (at !== v.audio.frameCount || v.audio.durationSeconds !== at / rate ||
      v.audio.rms > v.audio.peak || v.audio.silent !== (v.audio.peak === 0) ||
      hash(JSON.stringify(v.segments)) !== v.mappingSha256)
    ctx.addIssue({ code: 'custom', message: '参考选窗映射、PCM计数或哈希不符' });
});
export type ReferenceAudioContainerWindow = z.infer<typeof referenceAudioContainerWindowSchema>;
export const referenceAudioNativeWindowSchema = containerWindowBody.omit({ window: true, pipelineVersion: true }).extend({
  pipelineVersion: z.literal(nativeAudioWindowVersion),
  window: nativeAudioWindowSchema,
  segments: z.array(segmentSchema).length(1),
}).strict().superRefine((v, ctx) => {
  const n = v.window.native, row = v.segments[0];
  if (n.timelineReceiptId !== v.parent.timelineReceiptId ||
      n.timelineReceiptSha256 !== v.parent.timelineReceiptSha256 ||
      n.sampleRate !== v.parent.nativeSampleRate || row.firstSample !== 0 ||
      row.ptsSamples !== n.startPtsSample || row.endPtsSamples !== n.endPtsSample ||
      row.frameCount !== v.audio.frameCount ||
      v.audio.durationSeconds !== v.audio.frameCount / rate ||
      Math.abs(v.audio.durationSeconds - (n.endPtsSample - n.startPtsSample) / n.sampleRate) > 1 / rate ||
      v.audio.rms > v.audio.peak || v.audio.silent !== (v.audio.peak === 0) ||
      hash(JSON.stringify(v.segments)) !== v.mappingSha256)
    ctx.addIssue({ code: 'custom', message: '精确参考窗口的原选择、唯一映射或PCM计量不符' });
});
export const referenceAudioMappedWindowSchema = z.union([
  referenceAudioContainerWindowSchema, referenceAudioNativeWindowSchema,
]);
export type ReferenceAudioMappedWindow = z.infer<typeof referenceAudioMappedWindowSchema>;
export function referenceAudioWindowClock(sample: ReferenceAudioMappedWindow) {
  return audioFrameOrderClockSchema.parse({
    version: 'audio-frame-order-clock-v1', clock: sample.clock, originalClock: sample.originalClock,
    sourceSha256: sample.sourceSha256, timelineReceiptId: sample.parent.timelineReceiptId,
    timelineReceiptSha256: sample.parent.timelineReceiptSha256,
    decodedFramesSha256: sample.parent.decodedFramesSha256,
    nativeSampleRate: sample.parent.nativeSampleRate, parentPcmSha256: sample.parent.pcmSha256,
    mappingSha256: sample.mappingSha256, sampleRate: sample.audio.sampleRate,
    frameCount: sample.audio.frameCount, segmentCount: sample.segments.length,
    maximumModelSampleRoundingSeconds: sample.maximumModelSampleRoundingSeconds,
    semanticSynchronization: sample.semanticSynchronization,
  });
}

/** Select observed native PTS intersections, concatenate only the corresponding
 * sealed frame-order model samples. No silence, fades or timestamp repair. */
export function selectReferenceAudioContainerWindow(
  saved: { receipt: ReferenceAudioContainerReceipt; evidence: Evidence; bytes: Buffer },
  window: AudioObservationWindow,
) {
  audioObservationWindowSchema.parse(window);
  const { receipt, evidence } = saved, timeline = receipt.timeline;
  if (hash(saved.bytes) !== timeline.pcmSha256 ||
      hash(JSON.stringify(evidence.frames)) !== timeline.decodedFramesSha256 ||
      hash(JSON.stringify(evidence.intervals)) !== timeline.intervalsSha256)
    throw Error('参考选窗父PCM或原PTS哈希不符');
  const sr = timeline.native.sampleRate;
  const start = Math.ceil(Math.round(window.startSeconds * 1000) * sr / 1000);
  const end = Math.ceil(Math.round((window.startSeconds + window.durationSeconds) * 1000) * sr / 1000);
  const segments: z.infer<typeof segmentSchema>[] = [];
  let firstSample = 0;
  for (const frame of evidence.frames) {
    const from = Math.max(start, frame.ptsSamples);
    const to = Math.min(end, frame.ptsSamples + frame.frameCount);
    if (to <= from) continue;
    const parentStartSample = Math.min(timeline.frameCount,
      Math.round((frame.firstSample + from - frame.ptsSamples) * rate / sr));
    const parentEndSample = Math.min(timeline.frameCount,
      Math.round((frame.firstSample + to - frame.ptsSamples) * rate / sr));
    const frameCount = parentEndSample - parentStartSample;
    if (!frameCount) continue;
    const last = segments.at(-1);
    if (last && last.parentEndSample === parentStartSample && last.endPtsSamples === from) {
      last.parentEndSample = parentEndSample; last.endPtsSamples = to; last.frameCount += frameCount;
    } else segments.push({ firstSample, frameCount, parentStartSample, parentEndSample,
      ptsSamples: from, endPtsSamples: to });
    firstSample += frameCount;
    if (firstSample > rate * 12.25) throw Error('参考重叠PTS的模型采样超过既有听觉窗口预算');
  }
  if (!segments.length) throw Error('此原PTS窗口没有已解码音频采样；间隙不是已观察静音');
  const parts = segments.map(row => selectPcm16Wav(saved.bytes, { bytes: maxBytes, seconds: maxSeconds },
    { startSample: row.parentStartSample, endSample: row.parentEndSample }));
  const bytes = Buffer.concat([parts[0].subarray(0, 44), ...parts.map(p => p.subarray(44))]);
  bytes.writeUInt32LE(bytes.length - 8, 4); bytes.writeUInt32LE(bytes.length - 44, 40);
  const pcm = inspectPcm16Wav(bytes, 1_800_000, 12.25, {
    sampleRate: rate, channels: 1, mismatch: '参考选窗模型PCM格式不符',
  });
  const sample = referenceAudioContainerWindowSchema.parse({
    pipelineVersion: 'reference-audio-window-v2', sourceSha256: timeline.sourceSha256,
    decoderSha256: timeline.decoderSha256, window,
    parent: { timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
      pcmSha256: timeline.pcmSha256, decodedFramesSha256: timeline.decodedFramesSha256,
      nativeSampleRate: sr },
    audio: { id: 'reference-audio', offsetSeconds: 0, ...pcm, sha256: hash(bytes), bytes: bytes.length },
    segments, mappingSha256: hash(JSON.stringify(segments)), clock: 'decoded-frame-order',
    originalClock: 'original-container-pts', maximumModelSampleRoundingSeconds: 1 / rate,
    semanticSynchronization: 'unverified',
  });
  return { bytes, sample };
}

/** Select one branch of the native decoded frame order. An overlapping frame
 * with the same PTS is a different input, identified by firstSample. */
export function selectReferenceAudioNativeWindow(
  saved: { receipt: ReferenceAudioContainerReceipt; evidence: Evidence; bytes: Buffer },
  raw: NativeAudioWindow,
) {
  const window = nativeAudioWindowSchema.parse(raw), n = window.native;
  const { receipt, evidence } = saved, t = receipt.timeline;
  if (n.timelineReceiptId !== receipt.id || n.timelineReceiptSha256 !== receipt.manifestSha256 ||
      n.sampleRate !== t.native.sampleRate || hash(saved.bytes) !== t.pcmSha256 ||
      hash(JSON.stringify(evidence.frames)) !== t.decodedFramesSha256 ||
      hash(JSON.stringify(evidence.intervals)) !== t.intervalsSha256)
    throw Error('精确选择的父时间轴、PCM或原PTS身份不符');
  const end = n.firstSample + n.endPtsSample - n.startPtsSample;
  if (end > t.native.frameCount) throw Error('精确选择超出父帧序采样');
  let cursor = n.firstSample;
  for (const frame of evidence.frames) {
    if (frame.firstSample + frame.frameCount <= cursor || frame.firstSample >= end) continue;
    const to = Math.min(end, frame.firstSample + frame.frameCount);
    if (frame.firstSample > cursor ||
        frame.ptsSamples + cursor - frame.firstSample !== n.startPtsSample + cursor - n.firstSample)
      throw Error('精确选择跨原PTS间隙、重叠或帧序位置不符；须选一个连续映射段');
    cursor = to;
  }
  if (cursor !== end) throw Error('精确选择缺少完整父帧序采样');
  const parentStartSample = Math.min(t.frameCount, Math.round(n.firstSample * rate / n.sampleRate));
  const parentEndSample = Math.min(t.frameCount, Math.round(end * rate / n.sampleRate));
  if (parentEndSample <= parentStartSample)
    throw Error('精确原采样选择不足一个模型PCM采样；未扩张原选择');
  const bytes = selectPcm16Wav(saved.bytes, { bytes: maxBytes, seconds: maxSeconds },
    { startSample: parentStartSample, endSample: parentEndSample });
  const pcm = inspectPcm16Wav(bytes, 1_800_000, 12.25, {
    sampleRate: rate, channels: 1, mismatch: '精确参考窗口PCM格式不符',
  });
  const segments = [{ firstSample: 0, frameCount: pcm.frameCount, parentStartSample, parentEndSample,
    ptsSamples: n.startPtsSample, endPtsSamples: n.endPtsSample }];
  const sample = referenceAudioNativeWindowSchema.parse({
    pipelineVersion: nativeAudioWindowVersion, window, sourceSha256: t.sourceSha256, decoderSha256: t.decoderSha256,
    parent: { timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
      pcmSha256: t.pcmSha256, decodedFramesSha256: t.decodedFramesSha256, nativeSampleRate: n.sampleRate },
    audio: { id: 'reference-audio', offsetSeconds: 0, ...pcm, sha256: hash(bytes), bytes: bytes.length },
    segments, mappingSha256: hash(JSON.stringify(segments)), clock: 'decoded-frame-order',
    originalClock: 'original-container-pts', maximumModelSampleRoundingSeconds: 1 / rate,
    semanticSynchronization: 'unverified',
  });
  return { bytes, sample };
}

export function referenceAudioNativeSelections(saved: { receipt: ReferenceAudioContainerReceipt; evidence: Evidence }) {
  const { receipt, evidence } = saved, sr = receipt.timeline.native.sampleRate;
  const runs: { firstSample: number; ptsSamples: number; frameCount: number }[] = [];
  for (const frame of evidence.frames) {
    const last = runs.at(-1);
    if (last && last.firstSample + last.frameCount === frame.firstSample &&
        last.ptsSamples + last.frameCount === frame.ptsSamples) last.frameCount += frame.frameCount;
    else runs.push({ ...frame });
  }
  return runs.flatMap(run => Array.from({ length: Math.ceil(run.frameCount / (12 * sr)) }, (_, i) => {
    const from = i * 12 * sr, count = Math.min(12 * sr, run.frameCount - from);
    return { native: {
      timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256, sampleRate: sr,
      startPtsSample: run.ptsSamples + from, endPtsSample: run.ptsSamples + from + count,
      firstSample: run.firstSample + from,
    } };
  }));
}

/** Native coverage remains separate from 24kHz quantization. A zero-length
 * model projection never grants coverage of an unheard native sample. */
export function referenceAudioWindowNativeIntervals(
  saved: { receipt: ReferenceAudioContainerReceipt; evidence: Evidence },
  sample: ReferenceAudioMappedWindow,
) {
  if (sample.pipelineVersion === nativeAudioWindowVersion) {
    const n = sample.window.native;
    return [{ startSample: n.firstSample, endSample: n.firstSample + n.endPtsSample - n.startPtsSample }];
  }
  const sr = saved.receipt.timeline.native.sampleRate;
  const start = Math.ceil(Math.round(sample.window.startSeconds * 1000) * sr / 1000);
  const end = Math.ceil(Math.round((sample.window.startSeconds + sample.window.durationSeconds) * 1000) * sr / 1000);
  return saved.evidence.frames.flatMap(f => {
    const from = Math.max(start, f.ptsSamples), to = Math.min(end, f.ptsSamples + f.frameCount);
    const first = f.firstSample + from - f.ptsSamples, last = f.firstSample + to - f.ptsSamples;
    return to > from && Math.round(last * rate / sr) > Math.round(first * rate / sr)
      ? [{ startSample: first, endSample: last }] : [];
  });
}

export function referenceAudioContainerIntervals(saved: {
  receipt: ReferenceAudioContainerReceipt; evidence: Evidence;
}) {
  const sr = saved.receipt.timeline.native.sampleRate;
  return unionAudioIntervals(saved.evidence.intervals.map(row => ({
    startSample: Math.floor(row.startSample * rate / sr),
    endSample: Math.ceil(row.endSample * rate / sr),
  })));
}
export function referenceAudioContainerPage(
  saved: { receipt: ReferenceAudioContainerReceipt; evidence: Evidence }, offset = 0, limit = 16,
  view: 'intervals' | 'frames' | 'segments' = 'intervals',
) {
  const { receipt, evidence } = saved, timeline = receipt.timeline;
  if (view === 'segments') {
    const selections = referenceAudioNativeSelections(saved);
    return {
      referenceId: receipt.referenceId, timelineReceiptId: receipt.id, timelineReceiptSha256: receipt.manifestSha256,
      timeline, view, offset, selections: selections.slice(offset, offset + limit), totalSelections: selections.length,
      requiredIntervals: [], nativeIntervals: [], suggestedWindows: [], frames: undefined,
      totalRequiredIntervals: 0, totalNativeIntervals: 0, totalWindows: 0, totalFrames: evidence.frames.length,
      ...(offset + limit < selections.length ? { nextOffset: offset + limit } : {}),
      selectionAuthority: 'sealed-native-frame-order-and-pts', wholeGameAcceptance: false,
      limitation: '复制selection至audioWindow或referenceAudio.window。每项只含一个连续映射段；不同帧序的重叠片段须分别听取，原间隙和音画同步仍未知。',
    };
  }
  const intervals = referenceAudioContainerIntervals(saved);
  const windows = intervals.flatMap(row => {
    const count = Math.ceil((row.endSample - row.startSample) / (12 * rate));
    return Array.from({ length: count }, (_, i) => {
      const start = row.startSample + i * 12 * rate, end = Math.min(row.endSample, start + 12 * rate);
      return { startSeconds: Math.floor(start / rate * 1000) / 1000,
        durationSeconds: Math.max(0.1, Math.min(12, (Math.ceil(end / rate * 1000) - Math.floor(start / rate * 1000)) / 1000)) };
    });
  });
  return {
    referenceId: receipt.referenceId, timelineReceiptId: receipt.id,
    timelineReceiptSha256: receipt.manifestSha256, timeline,
    requiredIntervals: view === 'intervals' ? intervals.slice(offset, offset + limit) : [],
    nativeIntervals: view === 'intervals' ? evidence.intervals.slice(offset, offset + limit) : [],
    totalRequiredIntervals: intervals.length, totalNativeIntervals: evidence.intervals.length,
    ...(view === 'frames' ? { frames: evidence.frames.slice(offset, offset + limit) } : {}),
    totalFrames: evidence.frames.length, view, offset,
    suggestedWindows: view === 'intervals' ? windows.slice(offset, offset + limit) : [], totalWindows: windows.length,
    ...(offset + limit < (view === 'frames' ? evidence.frames.length : Math.max(intervals.length, evidence.intervals.length, windows.length))
      ? { nextOffset: offset + limit } : {}),
    coverageAuthority: 'actual-native-pts-intervals-quantized-outwards',
    windowsAuthority: 'requested-guidance-only', wholeGameAcceptance: false,
    limitation: '模型WAV使用解码帧序；原PTS间隙未听取且不是已验证静音，重叠帧未删除。参考画面旧采样可能有start_at_zero平移，未验证与原PTS同钟；音画同步保持未知。',
  };
}

/** Map the original model reply without changing its words, identity or times.
 * PTS discontinuities stay separate rows; the host does not judge event timing. */
export function referenceAudioObservationTimesPage(
  sample: ReferenceAudioMappedWindow, job: PerceptionJob, observationIndex: number, offset = 0, limit = 16,
) {
  const result = job.status === 'completed' ? job.result : undefined;
  const observation = result?.observations[observationIndex];
  const base = {
    version: 'reference-audio-observation-times-v1', sourceSha256: sample.sourceSha256,
    parent: sample.parent, mappingSha256: sample.mappingSha256,
    jobId: job.id, jobStatus: job.status, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
    observationIndex, observation, unknowns: result?.unknowns || [],
    modelSampleRate: rate, nativeSampleRate: sample.parent.nativeSampleRate,
    clock: 'original-container-pts', inputClock: 'decoded-frame-order',
    maximumModelSampleRoundingSeconds: 1 / rate,
    modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    offset,
  };
  const unavailable = (reason: string) => ({
    ...base, status: 'unmapped', reason, total: 0, rows: [], nextOffset: null,
  });
  if (job.status !== 'completed') return unavailable('原任务未完成；未推测、提交或重发');
  if (!observation || observation.evidenceId !== sample.audio.id)
    return unavailable('此观测未引用实际参考音频输入');
  const startSeconds = observation.startSeconds, endSeconds = observation.endSeconds ?? startSeconds;
  if (startSeconds === undefined || endSeconds === undefined ||
      !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) ||
      startSeconds < 0 || endSeconds < startSeconds || endSeconds > sample.audio.durationSeconds)
    return unavailable('原观测没有有效的模型WAV时间；未补零或修正');
  const integerNoise = (value: number) => Math.abs(value - Math.round(value)) < 1e-7 ? Math.round(value) : value;
  const point = startSeconds === endSeconds;
  const start = point ? Math.round(integerNoise(startSeconds * rate)) : Math.floor(integerNoise(startSeconds * rate));
  const end = point ? start : Math.ceil(integerNoise(endSeconds * rate));
  if (start >= sample.audio.frameCount || end > sample.audio.frameCount)
    return unavailable('原观测落在模型WAV排他末端或采样外');
  const rows = sample.segments.flatMap((segment, segmentIndex) => {
    const to = segment.firstSample + segment.frameCount;
    if (point ? start < segment.firstSample || start >= to : end <= segment.firstSample || start >= to) return [];
    const modelStartSample = Math.max(start, segment.firstSample), modelEndSample = point ? modelStartSample : Math.min(end, to);
    const sr = sample.parent.nativeSampleRate;
    const rawStart = segment.ptsSamples + (modelStartSample - segment.firstSample) * sr / rate;
    const rawEnd = segment.ptsSamples + (modelEndSample - segment.firstSample) * sr / rate;
    const ptsStartSample = Math.min(segment.endPtsSamples, point ? Math.round(rawStart) : Math.floor(rawStart));
    const ptsEndSample = Math.min(segment.endPtsSamples, point ? ptsStartSample : Math.ceil(rawEnd));
    return [{
      segmentIndex, modelStartSample, modelEndSample, ptsStartSample, ptsEndSample,
      seconds: ptsStartSample / sr, endSeconds: ptsEndSample / sr,
      deltaFromPreviousSegmentSamples: segmentIndex
        ? segment.ptsSamples - sample.segments[segmentIndex - 1].endPtsSamples : null,
    }];
  }).map((row, index) => ({ index, ...row }));
  if (!rows.length) return unavailable('没有原PTS映射段；未推定连续时间');
  const page = rows.slice(offset, offset + limit);
  return { ...base, observationSha256: hash(JSON.stringify(observation)), status: 'mapped',
    timing: { kind: point ? 'point' : 'interval', startSample: start, endSample: end },
    total: rows.length, rows: page, nextOffset: offset + page.length < rows.length ? offset + page.length : null };
}
