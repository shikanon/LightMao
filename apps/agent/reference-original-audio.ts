import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, mkdtemp, writeFile, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { pcm16WavLayout } from '../../packages/shared/wav.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { runMediaProcess } from './media-runtime.ts';
import { originalPcmSignalRows, audioSignalRowSchema } from './audiovisual-audio-signal.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
const sample = z.number().int().nonnegative().max(1801 * 48000);
const maxBytes = 1801 * 48000 * 4 + 65536, metadataBytes = 128 * 1024 * 1024;
const version = 'reference-original-audio-v1' as const;
const kind = 'reference-original-audio';
const frameSchema = z.object({
  ptsSamples: sample, firstSample: sample, frameCount: sample.positive().max(48000),
}).strict();
const framesSchema = z.array(frameSchema).min(1).max(1_000_000);
export const referenceOriginalAudioReceiptSchema = z.object({
  version: z.literal(version), id: fingerprint, ownerSha256: fingerprint,
  referenceId: z.uuid(), projectId: z.uuid(), createdAt: z.iso.datetime(),
  sourceSha256: fingerprint, sourceBytes: z.number().int().positive().max(256 * 1024 * 1024),
  decoderSha256: fingerprint, pcmSha256: fingerprint, pcmBytes: z.number().int().positive().max(maxBytes),
  framesSha256: fingerprint, frameCount: sample.positive(),
  decodedFrameCount: z.number().int().positive().max(1_000_000),
  sampleRate: z.number().int().min(8000).max(48000), channels: z.number().int().min(1).max(2),
  clock: z.literal('original-container-pts'), pcmClock: z.literal('decoded-frame-order'),
  manifestSha256: fingerprint,
}).strict();
type Receipt = z.infer<typeof referenceOriginalAudioReceiptSchema>;
export const referenceAudioSignalSelectionSchema = z.object({
  parentReceiptId: fingerprint, parentReceiptSha256: fingerprint,
  startSample: sample, endSample: sample.positive(),
  blockSamples: sample.positive().max(48000), rmsThreshold: z.number().finite().positive().max(1),
}).strict();
export type ReferenceAudioSignalSelection = z.infer<typeof referenceAudioSignalSelectionSchema>;
function must(v: unknown, message: string): asserts v { if (!v) throw Error(message); }
const identity = (owner: string, r: ReferenceMedia) => hash([owner, r.projectId, r.id, r.sha256, version]);

type FilePin = { path: string; stat: Awaited<ReturnType<typeof lstat>> };
async function bounded(path: string, maximum: number, signal?: AbortSignal, pins?: FilePin[]) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    signal?.throwIfAborted();
    const before = await file.stat();
    must(before.isFile() && before.nlink === 1 && before.size <= maximum, '原信号封存文件类型或预算不符');
    const bytes = Buffer.alloc(before.size);
    let at = 0;
    while (at < bytes.length) {
      signal?.throwIfAborted();
      const chunk = await file.read(bytes, at, bytes.length - at, at);
      if (!chunk.bytesRead) break;
      at += chunk.bytesRead;
    }
    const after = await file.stat();
    must(at === before.size && before.size === after.size &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, '原信号封存文件读取中变化');
    pins?.push({ path, stat: after });
    return bytes;
  } finally { await file.close(); }
}
function validateFrames(frames: z.infer<typeof framesSchema>, pcm: ReturnType<typeof pcm16WavLayout>) {
  let cursor = 0;
  for (const f of frames) {
    must(f.firstSample === cursor && f.ptsSamples + f.frameCount <= pcm.sampleRate * 1801,
      '原参考音频帧序或PTS预算不符');
    cursor += f.frameCount;
  }
  must(cursor === pcm.frameCount, '原参考音频帧映射没有覆盖全部PCM');
}
/** Existing originals only. A missing/corrupt seal is never decoded implicitly. */
export async function readReferenceOriginalAudio(
  store: Store, owner: string, r: ReferenceMedia, folder: string, signal?: AbortSignal,
) {
  const original = store.get(kind, identity(owner, r), owner);
  must(original, '没有封存原音轨；先读view:audio_signal_parent，不使用模型WAV替代');
  const receipt = referenceOriginalAudioReceiptSchema.parse(original);
  const { manifestSha256, ...body } = receipt;
  must(receipt.id === identity(owner, r) && receipt.ownerSha256 === sha(owner) &&
    receipt.projectId === r.projectId && receipt.referenceId === r.id &&
    receipt.sourceSha256 === r.sha256 && receipt.sourceBytes === r.bytes &&
    hash(body) === manifestSha256, '原参考信号父回执绑定或指纹不符');
  const directory = join(folder, version);
  const directoryStat = await lstat(directory);
  must(directoryStat.isDirectory() && !directoryStat.isSymbolicLink(), '原参考信号封存目录类型不符');
  const pins: FilePin[] = [{ path: directory, stat: directoryStat }];
  const manifest = JSON.parse((await bounded(join(directory, 'receipt.json'), 16384, signal, pins)).toString());
  must(JSON.stringify(manifest) === JSON.stringify(original), '原参考信号父清单变化');
  const frameBytes = await bounded(join(directory, 'frames.json'), metadataBytes, signal, pins);
  const rawFrames = JSON.parse(frameBytes.toString()), frames = framesSchema.parse(rawFrames);
  must(hash(rawFrames) === receipt.framesSha256 && frames.length === receipt.decodedFrameCount,
    '原参考信号帧映射指纹或计数变化');
  const bytes = await bounded(join(directory, 'audio.wav'), maxBytes, signal, pins);
  must(sha(bytes) === receipt.pcmSha256 && bytes.length === receipt.pcmBytes, '原参考信号PCM字节变化');
  const pcm = pcm16WavLayout(bytes, maxBytes, 1801);
  must(pcm.frameCount === receipt.frameCount && pcm.sampleRate === receipt.sampleRate &&
    pcm.channels === receipt.channels, '原参考信号PCM原格式或计数不符');
  validateFrames(frames, pcm);
  await assertReferenceOriginalAudioReadCurrent(store, owner, r, { original, pins }, signal);
  return { receipt, original, bytes, pcm, frames, pins };
}
/** Recheck the whole bundle after the caller's last source/access check. */
export async function assertReferenceOriginalAudioReadCurrent(
  store: Store, owner: string, r: ReferenceMedia, saved: { original: unknown; pins: FilePin[] }, signal?: AbortSignal,
) {
  for (const pin of saved.pins) {
    signal?.throwIfAborted();
    const current = await lstat(pin.path);
    must(['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key =>
      current[key as keyof typeof current] === pin.stat[key as keyof typeof current]),
    '原参考信号封存文件组在读取中变化');
  }
  must(JSON.stringify(store.get(kind, identity(owner, r), owner)) === JSON.stringify(saved.original),
    '原参考信号父记录在读取中变化');
}
export async function acquireReferenceOriginalAudio(o: {
  store: Store; owner: string; reference: ReferenceMedia; folder: string;
  executor: IsolatedExecutor; binary: { path: string; sha256: string };
  source: Buffer; signal: AbortSignal; verifyCurrent: () => Promise<void>;
}) {
  const r = o.reference, id = identity(o.owner, r);
  must(o.source.length === r.bytes && sha(o.source) === r.sha256, '原参考信号源字节不符');
  must(!o.store.get(kind, id, o.owner), '原信号已有父回执；应只读原封存');
  const scratch = await mkdtemp(join(tmpdir(), 'lm-reference-original-audio-'));
  try {
    await writeFile(join(scratch, 'original'), o.source, { flag: 'wx', mode: 0o600, signal: o.signal });
    const frames: z.infer<typeof framesSchema> = [];
    let sampleRate = 0, channels = 0, firstSample = 0;
    await runMediaProcess(o.executor, o.binary, scratch, [
      '-xerror', '-err_detect', 'explode', '-copyts', '-i', 'original', '-map', '0:a:0', '-vn',
      '-af', 'asettb=1/sr,ashowinfo,asetpts=N', '-c:a', 'pcm_s16le', '-fs', String(maxBytes), 'audio.wav',
    ], o.signal, 120000, { maxOutputBytes: metadataBytes, stderrLine: line => {
      if (!line.includes('[Parsed_ashowinfo_1')) return;
      const m = /\bn:(\d+)\s+pts:(-?\d+)\s+pts_time:\S+.*?\bchannels:(\d+)\s+chlayout:\S+\s+rate:(\d+)\s+nb_samples:(\d+)/u.exec(line);
      must(m, '原参考信号解码帧无法确认');
      const n = Number(m[1]), ptsSamples = Number(m[2]), ch = Number(m[3]), sr = Number(m[4]), count = Number(m[5]);
      must([n, ptsSamples, ch, sr, count].every(Number.isSafeInteger) && ptsSamples >= 0 &&
        count > 0 && count <= 48000 && ch >= 1 && ch <= 2 && sr >= 8000 && sr <= 48000,
      '原参考信号格式不支持；未重采样或下混');
      sampleRate ||= sr; channels ||= ch;
      must(sampleRate === sr && channels === ch && n === frames.length && n < 1_000_000 &&
        firstSample + count <= sr * 1801 && ptsSamples + count <= sr * 1801, '原参考信号解码格式或预算变化');
      frames.push({ ptsSamples, firstSample, frameCount: count }); firstSample += count;
    } });
    const bytes = await bounded(join(scratch, 'audio.wav'), maxBytes, o.signal);
    const pcm = pcm16WavLayout(bytes, maxBytes, 1801);
    must(frames.length && pcm.sampleRate === sampleRate && pcm.channels === channels, '原参考信号输出转换了原格式');
    validateFrames(frames, pcm);
    await o.verifyCurrent(); o.signal.throwIfAborted();
    const body = { version, id, ownerSha256: sha(o.owner), referenceId: r.id, projectId: r.projectId,
      createdAt: new Date().toISOString(), sourceSha256: r.sha256, sourceBytes: r.bytes,
      decoderSha256: o.binary.sha256, pcmSha256: sha(bytes), pcmBytes: bytes.length,
      framesSha256: hash(frames), frameCount: pcm.frameCount, decodedFrameCount: frames.length,
      sampleRate, channels, clock: 'original-container-pts' as const, pcmClock: 'decoded-frame-order' as const };
    const receipt = referenceOriginalAudioReceiptSchema.parse({ ...body, manifestSha256: hash(body) });
    const staging = await mkdtemp(join(o.folder, '.original-audio-'));
    try {
      await writeFile(join(staging, 'audio.wav'), bytes, { flag: 'wx', mode: 0o600, signal: o.signal });
      await writeFile(join(staging, 'frames.json'), JSON.stringify(frames), { flag: 'wx', mode: 0o600, signal: o.signal });
      await writeFile(join(staging, 'receipt.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, signal: o.signal });
      await o.verifyCurrent(); o.signal.throwIfAborted();
      await rename(staging, join(o.folder, version));
      const saved = o.store.db.prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      ).run(kind, id, o.owner, JSON.stringify(receipt));
      must(saved.changes, '原参考信号父回执冲突；未改写');
      return receipt;
    } finally { await rm(staging, { recursive: true, force: true }); }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
export const hasReferenceOriginalAudio = (store: Store, owner: string, r: ReferenceMedia) =>
  !!store.get(kind, identity(owner, r), owner);

export function referenceOriginalAudioParentPage(receipt: Receipt, frames: z.infer<typeof framesSchema>,
  offset: number, limit: number) {
  must(offset <= frames.length, '原参考信号帧分页偏移越界');
  const rows = frames.slice(offset, offset + limit);
  return { version: 'reference-original-audio-parent-page-v1', parent: receipt,
    offset, total: frames.length, rows, nextOffset: offset + rows.length < frames.length ? offset + rows.length : null,
    selectionUnit: 'original-decoded-frame-order-samples', eventIdentity: 'unknown',
    semanticSynchronization: 'unverified', acceptance: false,
    note: '复制parent.id/manifestSha256至audioSignal父选择；原采样率/原声道PCM16，未重采样/下混/补齐PTS。' };
}
export function referenceOriginalAudioSignalPage(saved: Awaited<ReturnType<typeof readReferenceOriginalAudio>>,
  raw: ReferenceAudioSignalSelection, offset: number, limit: number) {
  const { parentReceiptId, parentReceiptSha256, ...selection } = referenceAudioSignalSelectionSchema.parse(raw);
  must(saved.receipt.id === parentReceiptId && saved.receipt.manifestSha256 === parentReceiptSha256,
    '原参考信号显式父回执不符');
  const rows = originalPcmSignalRows({ pcm: saved.pcm, frames: saved.frames, selection });
  must(rows.length && offset <= rows.length, '原参考信号分页偏移越界');
  const parent = { referenceId: saved.receipt.referenceId, projectId: saved.receipt.projectId,
    parentReceiptId, parentReceiptSha256, sourceSha256: saved.receipt.sourceSha256,
    rawPcmSha256: saved.receipt.pcmSha256, rawTimelineSha256: saved.receipt.framesSha256,
    clock: saved.receipt.clock };
  const rowsSha256 = hash(rows), projection = rows.slice(offset, offset + limit);
  return { version: 'reference-original-audio-signal-page-v1' as const,
    pageIdentitySha256: hash({ parent, selection, rowsSha256 }), parent, selection, rowsSha256,
    sampleRate: saved.pcm.sampleRate, channelCount: saved.pcm.channels, parentFrameCount: saved.pcm.frameCount,
    offset, total: rows.length, rows: projection,
    nextOffset: offset + projection.length < rows.length ? offset + projection.length : null,
    thresholdUnit: 'linear-full-scale-block-rms', temporalResolution: 'original-sample-endpoints-of-rms-blocks',
    eventIdentity: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    limitation: '原PCM16块能量；rising仅为相邻连续块阈值变化，开窗已响/间隙/重叠不能定起点。配乐/噪声可越阈值，事件/延迟/音画同步未验证。' };
}
const pageSchema = z.object({
  version: z.literal('reference-original-audio-signal-page-v1'), pageIdentitySha256: fingerprint,
  parent: z.object({ referenceId: z.uuid(), projectId: z.uuid(), parentReceiptId: fingerprint,
    parentReceiptSha256: fingerprint, sourceSha256: fingerprint, rawPcmSha256: fingerprint,
    rawTimelineSha256: fingerprint, clock: z.literal('original-container-pts') }).strict(),
  selection: referenceAudioSignalSelectionSchema.omit({ parentReceiptId: true, parentReceiptSha256: true }),
  rowsSha256: fingerprint, sampleRate: z.number().int().min(8000).max(48000),
  channelCount: z.number().int().min(1).max(2), parentFrameCount: sample.positive(),
  offset: sample.max(3600), total: sample.positive().max(3600), rows: z.array(audioSignalRowSchema).max(16),
  nextOffset: sample.max(3600).nullable(), thresholdUnit: z.literal('linear-full-scale-block-rms'),
  temporalResolution: z.literal('original-sample-endpoints-of-rms-blocks'),
  eventIdentity: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.pageIdentitySha256 === hash({ parent: p.parent, selection: p.selection, rowsSha256: p.rowsSha256 }) &&
  p.offset + p.rows.length <= p.total && p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null) &&
  p.rows.every((r, i) => r.index === p.offset + i && r.startSample < r.endSample &&
    r.startSample >= p.selection.startSample && r.endSample <= p.selection.endSample &&
    r.channels.length === p.channelCount && r.aboveThreshold === (r.rms >= p.selection.rmsThreshold) &&
    r.ptsEndSample - r.ptsStartSample === r.endSample - r.startSample &&
    r.seconds === r.ptsStartSample / p.sampleRate && r.endSeconds === r.ptsEndSample / p.sampleRate));
export function referenceOriginalAudioContext(name: string, value: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parent = z.object({
    version: z.literal('reference-original-audio-parent-page-v1'), parent: referenceOriginalAudioReceiptSchema,
    offset: sample.max(1_000_000), total: sample.positive().max(1_000_000),
    rows: z.array(frameSchema).max(16), nextOffset: sample.max(1_000_000).nullable(),
    selectionUnit: z.literal('original-decoded-frame-order-samples'), eventIdentity: z.literal('unknown'),
    semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false), note: z.string(),
  }).strict().safeParse(value);
  if (parent.success) {
    const p = parent.data;
    if (p.offset + p.rows.length > p.total ||
      p.nextOffset !== (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null)) return;
    const rows = [...p.rows];
    const render = () => JSON.stringify({ ...p, rows,
      nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
      contextOmittedRows: p.rows.length - rows.length });
    while (rows.length && render().length > limit) rows.pop();
    return render().length <= limit ? render() : undefined;
  }
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success) return;
  const p = parsed.data, rows = [...p.rows];
  const render = () => JSON.stringify({
    version: p.version, pageIdentitySha256: p.pageIdentitySha256, parent: p.parent, selection: p.selection,
    sampleRate: p.sampleRate, channelCount: p.channelCount, rowsSha256: p.rowsSha256,
    offset: p.offset, total: p.total, rows,
    nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length, eventIdentity: 'unknown',
    semanticSynchronization: 'unverified', acceptance: false,
    note: '仅原PCM块能量；开窗已响/间隙/重叠不能定起点。按展示nextOffset续页；原页见归档。',
  });
  while (rows.length && render().length > limit) rows.pop();
  return render().length <= limit ? render() : undefined;
}
