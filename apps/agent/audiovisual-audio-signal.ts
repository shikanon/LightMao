import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pcm16WavLayout } from '../../packages/shared/wav.ts';
import { godotMovieLimits } from '../../packages/shared/godot-movie.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const sample = z.number().int().nonnegative().max(60 * 48000);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u);
export const audioSignalSelectionSchema = z.object({
  startSample: sample, endSample: sample.positive(),
  blockSamples: sample.positive().max(48000),
  rmsThreshold: z.number().finite().positive().max(1),
}).strict();
export type AudioSignalSelection = z.infer<typeof audioSignalSelectionSchema>;
const parentSchema = z.object({
  playtestId: z.uuid(), videoClipId: z.string().regex(/^(?:native-video|video-[0-2])$/u),
  sourceSha256: fingerprint, containerSha256: fingerprint,
  parentManifestSha256: fingerprint, rawPcmSha256: fingerprint, rawTimelineSha256: fingerprint,
  clock: z.enum(['fixed-engine-time', 'original-container-pts']),
}).strict();
export type AudioSignalParent = z.infer<typeof parentSchema>;
const framesSchema = z.array(z.object({
  ptsSamples: sample, firstSample: sample, frameCount: sample.positive().max(48000),
}).strict()).min(1).max(3600);
export type AudioSignalFrame = z.infer<typeof framesSchema>[number];
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }
const amplitude = z.number().finite().nonnegative().max(1);
const sourceSample = z.number().int().nonnegative().max(1801 * 48000);
export const audioSignalRowSchema = z.object({
  index: sourceSample, frameIndex: sourceSample, startSample: sourceSample, endSample: sourceSample,
  ptsStartSample: sourceSample, ptsEndSample: sourceSample,
  seconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().positive(),
  rms: amplitude, peak: amplitude, channels: z.array(z.object({ rms: amplitude, peak: amplitude }).strict()).min(1).max(2),
  aboveThreshold: z.boolean(), previous: z.enum(['unobserved', 'contiguous', 'gap', 'overlap']),
  transition: z.enum(['initial', 'already-above', 'none', 'rising', 'falling', 'discontinuous']),
}).strict();
const rowSchema = audioSignalRowSchema;

/** Both callers authenticate their own parent and full frame map before using
 * this shared math. No playtest identity is invented for an original reference. */
export function originalPcmSignalRows(o: {
  pcm: ReturnType<typeof pcm16WavLayout>; frames: AudioSignalFrame[];
  selection: AudioSignalSelection;
}) {
  const { pcm, frames, selection } = o;
  must(selection.startSample < selection.endSample && selection.endSample <= pcm.frameCount &&
    selection.endSample - selection.startSample <= pcm.sampleRate * 12,
  '原信号窗口须为父PCM内非空整数采样，至多12秒');
  let cursor = 0;
  for (const frame of frames) {
    must(frame.firstSample === cursor &&
      frame.firstSample + frame.frameCount <= pcm.frameCount, '原信号帧序未完整覆盖父PCM');
    cursor += frame.frameCount;
  }
  must(cursor === pcm.frameCount, '原信号漏映射父PCM采样');
  const rows: z.infer<typeof rowSchema>[] = [];
  for (const [frameIndex, frame] of frames.entries()) {
    const frameEnd = frame.firstSample + frame.frameCount;
    for (let at = Math.max(frame.firstSample, selection.startSample);
      at < Math.min(frameEnd, selection.endSample);) {
      must(rows.length < 3600, '原信号分块超过3600行；选择更大blockSamples或更短窗口');
      const end = Math.min(at + selection.blockSamples, frameEnd, selection.endSample);
      const stats = Array.from({ length: pcm.channels }, () => ({ square: 0, peak: 0 }));
      for (let i = at; i < end; i++) for (let c = 0; c < pcm.channels; c++) {
        const value = pcm.data.readInt16LE(i * pcm.blockBytes + c * 2) / 32768;
        stats[c].square += value * value; stats[c].peak = Math.max(stats[c].peak, Math.abs(value));
      }
      const channels = stats.map(s => ({ rms: Math.sqrt(s.square / (end - at)), peak: s.peak }));
      const rms = Math.sqrt(stats.reduce((n, s) => n + s.square, 0) / ((end - at) * pcm.channels));
      const aboveThreshold = rms >= selection.rmsThreshold;
      const ptsStartSample = frame.ptsSamples + at - frame.firstSample;
      const ptsEndSample = ptsStartSample + end - at;
      const prior = rows.at(-1);
      const previous = !prior ? 'unobserved' as const :
        prior.ptsEndSample === ptsStartSample ? 'contiguous' as const :
          prior.ptsEndSample < ptsStartSample ? 'gap' as const : 'overlap' as const;
      const transition = !prior ? aboveThreshold ? 'already-above' as const : 'initial' as const :
        previous !== 'contiguous' ? 'discontinuous' as const :
          prior.aboveThreshold === aboveThreshold ? 'none' as const :
            aboveThreshold ? 'rising' as const : 'falling' as const;
      rows.push({ index: rows.length, frameIndex, startSample: at, endSample: end,
        ptsStartSample, ptsEndSample, seconds: ptsStartSample / pcm.sampleRate,
        endSeconds: ptsEndSample / pcm.sampleRate, rms, peak: Math.max(...channels.map(c => c.peak)),
        channels, aboveThreshold, previous, transition });
      at = end;
    }
  }
  return rows;
}

/** Block energy of original PCM, not resampled/model audio. Frame-order
 * adjacency never authorizes joining a gap or overlap in the source PTS. */
export function originalAudioSignalPage(o: {
  bytes: Buffer; parent: AudioSignalParent; frames: AudioSignalFrame[];
  selection: AudioSignalSelection; offset: number; limit: number;
}) {
  const parent = parentSchema.parse(o.parent), frames = framesSchema.parse(o.frames);
  const selection = audioSignalSelectionSchema.parse(o.selection);
  must(parent.rawPcmSha256 === sha(o.bytes) && parent.rawTimelineSha256 === hash(o.frames),
    '原信号PCM或时间映射指纹不符');
  must((parent.videoClipId === 'native-video') === (parent.clock === 'fixed-engine-time'),
    '原信号父录像与采样时钟不符');
  must(Number.isInteger(o.offset) && o.offset >= 0 && o.offset <= 3600 &&
    Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= 32, '原信号分页参数无效');
  must(frames.every((f, i) => !i || f.ptsSamples > frames[i - 1].ptsSamples),
    '原信号帧序未完整覆盖父PCM');
  const pcm = pcm16WavLayout(o.bytes, godotMovieLimits.pcmBytes, 60);
  const rows = originalPcmSignalRows({ pcm, frames, selection });
  must(rows.length > 0 && o.offset <= rows.length, '原信号分页偏移超出实际行');
  const rowsSha256 = hash(rows), projection = rows.slice(o.offset, o.offset + o.limit);
  return {
    version: 'original-audio-signal-page-v1' as const,
    pageIdentitySha256: hash({ parent, selection, rowsSha256 }),
    parent, selection, sampleRate: pcm.sampleRate, channelCount: pcm.channels,
    parentFrameCount: pcm.frameCount, rowsSha256,
    offset: o.offset, total: rows.length, rows: projection,
    nextOffset: o.offset + projection.length < rows.length ? o.offset + projection.length : null,
    thresholdUnit: 'linear-full-scale-block-rms' as const,
    temporalResolution: 'original-sample-endpoints-of-rms-blocks' as const,
    eventIdentity: 'unknown' as const, semanticSynchronization: 'unverified' as const, acceptance: false as const,
    limitation: '原PCM分块能量阈值变化，全部声道分别保留；未下混、滤波或补齐PTS。rising只表示相邻连续块从低于阈值变为达到阈值；开窗已响、间隙或重叠不能推出起点。配乐/噪声/其他音效也会越过阈值，不能判断游戏事件、精确声音起点、测得延迟或同步。',
  };
}

const pageSchema = z.object({
  version: z.literal('original-audio-signal-page-v1'), pageIdentitySha256: fingerprint,
  parent: parentSchema, selection: audioSignalSelectionSchema,
  sampleRate: z.number().int().min(8000).max(48000), channelCount: z.number().int().min(1).max(2),
  parentFrameCount: sample.positive(), rowsSha256: fingerprint,
  offset: sample.max(3600), total: sample.positive().max(3600),
  rows: z.array(rowSchema).max(32), nextOffset: sample.max(3600).nullable(),
  thresholdUnit: z.literal('linear-full-scale-block-rms'),
  temporalResolution: z.literal('original-sample-endpoints-of-rms-blocks'),
  eventIdentity: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.pageIdentitySha256 === hash({
  parent: p.parent, selection: p.selection, rowsSha256: p.rowsSha256,
}) && p.offset + p.rows.length <= p.total &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null) &&
  p.rows.every((r, i) => r.index === p.offset + i && r.startSample < r.endSample &&
    r.startSample >= p.selection.startSample && r.endSample <= p.selection.endSample &&
    r.channels.length === p.channelCount && r.aboveThreshold === (r.rms >= p.selection.rmsThreshold) &&
    r.ptsEndSample - r.ptsStartSample === r.endSample - r.startSample &&
    r.seconds === r.ptsStartSample / p.sampleRate && r.endSeconds === r.ptsEndSample / p.sampleRate));

/** Keep complete JSON and continue after the last row actually delivered to
 * Main. Compaction cannot turn unseen rows into absent signal or acceptance. */
export function audioSignalContext(name: string, value: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success) return;
  const p = parsed.data, rows = [...p.rows];
  const render = () => JSON.stringify({
    version: p.version, pageIdentitySha256: p.pageIdentitySha256, parent: p.parent,
    selection: p.selection, sampleRate: p.sampleRate, channelCount: p.channelCount,
    rowsSha256: p.rowsSha256, offset: p.offset, total: p.total, rows,
    nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length, thresholdUnit: p.thresholdUnit,
    eventIdentity: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '仅原PCM块能量；开窗已响/间隙/重叠不能推出起点。按展示nextOffset续读；完整原页见归档。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !p.rows.length)) return render();
  const unavailable = JSON.stringify({
    version: p.version, pageIdentitySha256: p.pageIdentitySha256,
    parent: p.parent, selection: p.selection, offset: p.offset, total: p.total,
    rows: [], nextOffset: p.offset, contextOmittedRows: p.rows.length,
    eventIdentity: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '上下文不足以保留一行原信号；按归档引用读取完整原页。',
  });
  return unavailable.length <= limit ? unavailable : undefined;
}
