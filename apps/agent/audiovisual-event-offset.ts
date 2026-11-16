import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult } from '../../packages/shared/perception.ts';
import { videoObservationTimesPageSchema } from './video-observation-times.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const seconds = z.number().finite().nonnegative();
const audioPageSchema = z.object({
  version: z.enum(['browser-audiovisual-observation-times-v1', 'godot-audiovisual-observation-times-v1']),
  playtestId: z.uuid(), sourceSha256: sha, videoClipId: z.string(), audioClipId: z.string(),
  parent: z.record(z.string(), z.unknown()),
  perception: z.object({ id: z.uuid(), status: z.string(), inputSha256: sha, outputSha256: sha.optional() }),
  observationIndex: count.max(31), observation: perceptionResult.shape.observations.element.optional(),
  observationSha256: sha.optional(), unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()).optional(),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({ kind: z.enum(['point', 'interval']) }).passthrough().optional(),
  offset: count.max(3600), total: count.max(3600), nextOffset: count.max(3600).nullable(),
  rows: z.array(z.object({ index: count, seconds, endSeconds: seconds }).passthrough()).max(32),
  rawSampleRate: z.number().int().min(8000).max(48000), modelSampleRate: z.literal(24000),
  clock: z.enum(['fixed-engine-time', 'original-container-pts']),
  modelTimingAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false),
}).passthrough();

export interface AudiovisualEventParent {
  playtestId: string; videoClipId: string; sourceSha256: string;
  containerSha256: string; parentManifestSha256: string; clock: 'fixed-engine-time' | 'source-pts';
}
interface EventBinding {
  jobId: string; observationIndex: number; inputSha256: string; outputSha256?: string;
  observationSha256: string; observation: z.infer<typeof perceptionResult>['observations'][number];
  unknowns: string[]; normalizationNotes: string[]; mappingSha256: string;
}
export interface AudiovisualEventOffset {
  version: 'audiovisual-event-offset-v1'; parent: AudiovisualEventParent;
  status: 'bounded' | 'unavailable'; reason?: string; mappedDeltaRangeSeconds?: [number, number];
  video?: EventBinding & { deliveredFrameCount: number; firstPtsSeconds: number; lastPtsSeconds: number };
  audio?: EventBinding & { mappedRowCount: number; endExclusive: boolean; hasPtsGap: boolean; hasPtsOverlap: boolean;
    segments: { startSeconds: number; endSeconds: number; firstRow: number; lastRow: number }[] };
  mappingPages: { video: unknown[]; audio: unknown[] };
  modelTimingAccuracy: 'unknown'; semanticSynchronization: 'unverified'; acceptance: false;
  limitation: string;
}
const eventSchema = z.object({
  jobId: z.uuid(), observationIndex: count.max(31), inputSha256: sha, outputSha256: sha.optional(),
  observationSha256: sha, observation: perceptionResult.shape.observations.element,
  unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()), mappingSha256: sha,
});
const reportSchema = z.object({
  version: z.literal('audiovisual-event-offset-v1'),
  parent: z.object({ playtestId: z.uuid(), videoClipId: z.string(), sourceSha256: sha,
    containerSha256: sha, parentManifestSha256: sha, clock: z.enum(['fixed-engine-time', 'source-pts']) }).strict(),
  status: z.enum(['bounded', 'unavailable']), reason: z.string().optional(),
  mappedDeltaRangeSeconds: z.tuple([z.number().finite(), z.number().finite()]).optional(),
  video: eventSchema.extend({ deliveredFrameCount: count.positive(), firstPtsSeconds: seconds, lastPtsSeconds: seconds }).optional(),
  audio: eventSchema.extend({ mappedRowCount: count.positive(), endExclusive: z.boolean(),
    hasPtsGap: z.boolean(), hasPtsOverlap: z.boolean(),
    segments: z.array(z.object({ startSeconds: seconds, endSeconds: seconds, firstRow: count, lastRow: count }).strict()).min(1).max(3600),
  }).optional(),
  mappingPages: z.object({ video: z.array(z.unknown()).max(3601), audio: z.array(z.unknown()).max(3601) }).strict(),
  modelTimingAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.status === 'bounded'
  ? !!p.video && !!p.audio && !!p.mappedDeltaRangeSeconds &&
    p.video.firstPtsSeconds <= p.video.lastPtsSeconds &&
    p.audio.segments.every(s => s.startSeconds <= s.endSeconds && s.firstRow <= s.lastRow) &&
    Math.abs(p.mappedDeltaRangeSeconds[0] - (Math.min(...p.audio.segments.map(s => s.startSeconds)) - p.video.lastPtsSeconds)) < 1e-9 &&
    Math.abs(p.mappedDeltaRangeSeconds[1] - (Math.max(...p.audio.segments.map(s => s.endSeconds)) - p.video.firstPtsSeconds)) < 1e-9
  : !!p.reason && !p.video && !p.audio && !p.mappedDeltaRangeSeconds);
function must(v: unknown, reason: string): asserts v { if (!v) throw Error(reason); }

/** Same-parent coordinates only. The supplied reader must be the existing
 * authenticated original-job GET path, never a submitting or acquiring path. */
export async function audiovisualEventOffset(o: {
  parent: AudiovisualEventParent;
  read: (kind: 'video' | 'audio', offset: number) => Promise<unknown>;
}): Promise<AudiovisualEventOffset> {
  const pages: { video: unknown[]; audio: unknown[] } = { video: [], audio: [] };
  async function collect(kind: 'video' | 'audio') {
    let offset = 0, header = '';
    const rows: any[] = [];
    while (true) {
      const raw = await o.read(kind, offset);
      const p = kind === 'video' ? videoObservationTimesPageSchema.parse(raw) : audioPageSchema.parse(raw);
      const { rows: selected, offset: _, nextOffset: __, ...body } = p;
      const identity = digest(body);
      must(!header || identity === header, '事件关联分页期间原观测或父身份变化');
      header = identity; pages[kind].push(raw);
      must(p.offset === offset && selected.every((r, i) => r.index === offset + i) &&
        offset + selected.length <= p.total &&
        p.nextOffset === (offset + selected.length < p.total ? offset + selected.length : null),
      '事件关联没有完整连续的原映射页');
      if (p.status === 'unmapped') {
        must(p.total === 0 && selected.length === 0 && p.nextOffset === null, '未映射事件不应包含历史时间行');
        return { first: p, rows };
      }
      must(selected.length > 0, '事件关联映射页为空，未推定已读覆盖');
      rows.push(...selected);
      if (p.nextOffset === null) {
        must(rows.length === p.total, '事件关联原映射覆盖不完整'); return { first: p, rows };
      }
      must(p.nextOffset > offset && pages[kind].length <= 3600, '事件关联分页未推进');
      offset = p.nextOffset;
    }
  }
  const v = await collect('video'), a = await collect('audio');
  const base: AudiovisualEventOffset = {
    version: 'audiovisual-event-offset-v1', parent: o.parent, status: 'unavailable',
    mappingPages: pages, modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    limitation: '范围是原音频PTS集合减实际传输视频帧PTS集合的外界；不填补间隙、推断帧间事件、事件起点/同一性或模型时间精度。正数表示所选音频坐标较晚。区间音频末端排他；不是测得延迟、同步结论或修复批准。',
  };
  if (v.first.status !== 'mapped' || a.first.status !== 'mapped')
    return { ...base, reason: `video:${v.first.status}/${v.first.reason ?? ''};audio:${a.first.status}/${a.first.reason ?? ''}` };
  const video = videoObservationTimesPageSchema.parse(v.first), audio = audioPageSchema.parse(a.first);
  must(video.jobStatus === 'completed' && audio.perception.status === 'completed' &&
    video.observation?.evidenceId === 'actual-video' && audio.observation?.evidenceId === 'actual-audio' &&
    video.evidenceId === 'actual-video' && !!video.observationSha256 && !!audio.observationSha256 &&
    video.observationSha256 === digest(video.observation) && audio.observationSha256 === digest(audio.observation),
  '事件关联需要实际作品的已完成原观测，不能混用参考或历史事实');
  const native = o.parent.videoClipId === 'native-video';
  const ap = audio.parent as any;
  must(video.sourceSha256 === o.parent.containerSha256 && video.clock === o.parent.clock &&
    audio.sourceSha256 === o.parent.sourceSha256 && audio.playtestId === o.parent.playtestId &&
    audio.videoClipId === o.parent.videoClipId &&
    (native ? audio.version === 'godot-audiovisual-observation-times-v1' &&
      audio.clock === 'fixed-engine-time' && ap.container?.sha256 === o.parent.containerSha256 &&
      ap.movieManifestSha256 === o.parent.parentManifestSha256
      : audio.version === 'browser-audiovisual-observation-times-v1' && audio.clock === 'original-container-pts' &&
        ap.containerSha256 === o.parent.containerSha256 && ap.videoManifestSha256 === o.parent.parentManifestSha256),
  '事件关联不能相减不同原始父录制、源码或坐标时钟');
  const binding = (p: typeof video | typeof audio, kind: 'video' | 'audio'): EventBinding => ({
    jobId: 'jobId' in p ? p.jobId as string : audio.perception.id, observationIndex: p.observationIndex,
    inputSha256: kind === 'video' ? video.inputSha256 : audio.perception.inputSha256,
    outputSha256: kind === 'video' ? video.outputSha256 : audio.perception.outputSha256,
    observationSha256: p.observationSha256!, observation: p.observation!, unknowns: p.unknowns,
    normalizationNotes: (p.normalizationNotes as string[] | undefined) ?? [], mappingSha256: digest(pages[kind]),
  });
  const times = v.rows.map(r => r.sourceSeconds);
  must(times.every((t, i) => Number.isFinite(t) && (!i || t > times[i - 1])), '事件关联视频原帧PTS不递增');
  const segments: NonNullable<AudiovisualEventOffset['audio']>['segments'] = [];
  let hasPtsGap = false, hasPtsOverlap = false;
  const point = audio.timing?.kind === 'point';
  for (const r of a.rows) {
    must(r.endSeconds >= r.seconds && (point ? r.endSeconds === r.seconds : r.endSeconds > r.seconds),
      '事件关联音频原PTS区间无效');
    const previous = segments.at(-1);
    const adjacent = previous && Math.abs(previous.endSeconds - r.seconds) < 1e-9;
    if (previous && !adjacent) {
      hasPtsGap ||= r.seconds > previous.endSeconds; hasPtsOverlap ||= r.seconds < previous.endSeconds;
    }
    if (!point && adjacent) { previous.endSeconds = r.endSeconds; previous.lastRow = r.index; }
    else segments.push({ startSeconds: r.seconds, endSeconds: r.endSeconds, firstRow: r.index, lastRow: r.index });
  }
  const first = Math.min(...times), last = Math.max(...times);
  const lower = Math.min(...segments.map(s => s.startSeconds)), upper = Math.max(...segments.map(s => s.endSeconds));
  return { ...base, status: 'bounded', mappedDeltaRangeSeconds: [lower - last, upper - first],
    video: { ...binding(video, 'video'), deliveredFrameCount: times.length, firstPtsSeconds: first, lastPtsSeconds: last },
    audio: { ...binding(audio, 'audio'), mappedRowCount: a.rows.length, endExclusive: !point, hasPtsGap, hasPtsOverlap, segments } };
}

/** Keep evidence identity and temporal bounds in the unchanged Main allowance.
 * Original observations, segments and every mapping page stay in the archive. */
export function audiovisualEventOffsetContext(name: string, raw: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data;
  const { video: v, audio: a } = p;
  if (p.status === 'bounded' && (!v || !a || !p.mappedDeltaRangeSeconds)) return;
  const description = (text: string) => ({ text: text.slice(0, 72), omittedChars: Math.max(0, text.length - 72) });
  const text = JSON.stringify({
    version: p.version, status: p.status, reason: p.reason,
    parent: { playtestId: p.parent.playtestId, sourceSha256: p.parent.sourceSha256,
      containerSha256: p.parent.containerSha256, clock: p.parent.clock },
    ...(v && a ? { video: { jobId: v.jobId, observationIndex: v.observationIndex, observationSha256: v.observationSha256,
      description: description(v.observation.text), frameCount: v.deliveredFrameCount,
      firstPtsSeconds: v.firstPtsSeconds, lastPtsSeconds: v.lastPtsSeconds, unknownCount: v.unknowns.length },
    audio: { jobId: a.jobId, observationIndex: a.observationIndex, observationSha256: a.observationSha256,
      description: description(a.observation.text), mappedRowCount: a.mappedRowCount, segmentCount: a.segments.length,
      hasPtsGap: a.hasPtsGap, hasPtsOverlap: a.hasPtsOverlap, endExclusive: a.endExclusive, unknownCount: a.unknowns.length },
    mappedDeltaRangeSeconds: p.mappedDeltaRangeSeconds } : {}),
    mappingPagesInArchive: true, modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '正数音频坐标较晚；外界含未覆盖值，不是事件起点/测得延迟。原描述/未知/分段/页见归档。',
  });
  return text.length <= limit ? text : JSON.stringify({ version: p.version, status: p.status,
    mappingPagesInArchive: true, contextUnavailable: true, semanticSynchronization: 'unverified', acceptance: false,
    note: '当前上下文不足；按详情引用读取完整事件关联。' });
}
