import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';
import { videoObservationTimesPage } from './video-observation-times.ts';
import type { VideoObservationIntent } from './video-observation.ts';
import type { PreparedVideoWindow } from './video-evidence.ts';
import { referenceAudioObservationSignalProjection } from './reference-audio-observation-signal.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u), count = z.number().int().nonnegative();
const seconds = z.number().finite().nonnegative(), version = 'reference-event-coordinates-v1' as const;
const observationSchema = z.object({
  jobId: z.uuid(), jobStatus: z.string(), inputSha256: sha, outputSha256: sha.optional(),
  observationIndex: count.max(31), observation: perceptionResult.shape.observations.element.optional(),
  observationSha256: sha.optional(), unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()),
}).strict().refine(p => !p.observation || p.observationSha256 === hash(p.observation));
const rowSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('video'), index: count, mappingIndex: count.max(1799),
    deliveredFrameIndex: count.max(1799), deliveredSeconds: seconds, sourceSeconds: seconds,
    sourceGapAfterSeconds: seconds.optional(),
  }).strict(),
  z.object({
    kind: z.literal('audio'), index: count, mappingIndex: count, segmentIndex: count,
    modelStartSample: count, modelEndSample: count, ptsStartSample: count.max(1801 * 48000),
    ptsEndSample: count.max(1801 * 48000), deltaFromPreviousSegmentSamples: z.number().int().nullable(),
    status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
    audioSignal: z.object({
      parentReceiptId: sha, parentReceiptSha256: sha, startSample: count.max(1801 * 48000),
      endSample: count.positive().max(1801 * 48000),
    }).strict().optional(),
  }).strict(),
]);
const pageSchema = z.object({
  version: z.literal(version), referenceId: z.uuid(), sourceSha256: sha,
  video: observationSchema, audio: observationSchema,
  lineage: z.object({
    video: z.object({ intentId: sha, windowManifestSha256: sha, mp4Sha256: sha, decoderSha256: sha,
      offsetSeconds: seconds, modelSamplingFps: z.number().finite().min(.2).max(5), mappingRowsSha256: sha,
    }).strict(),
    audio: z.object({
      pageIdentitySha256: sha, mappingRowsSha256: sha,
      modelMapping: z.record(z.string(), z.unknown()).optional(),
      originalParent: z.record(z.string(), z.unknown()).optional(),
    }).strict(),
  }).strict(),
  status: z.enum(['bounded', 'unavailable']), reason: z.string().optional(),
  mappedDeltaRangeSeconds: z.tuple([z.number().finite(), z.number().finite()]).optional(),
  videoFrameCount: count.max(1800), audioSegmentCount: count,
  audioSampleRate: z.number().int().min(8000).max(48000).optional(),
  audioPoint: z.boolean().optional(), hasInputPtsGap: z.boolean(), hasInputPtsOverlap: z.boolean(),
  offset: count.max(1_001_800), total: count.max(1_001_800), rows: z.array(rowSchema).max(16),
  nextOffset: count.max(1_001_800).nullable(),
  inventorySha256: sha, rowsSha256: sha,
  clock: z.literal('original-container-pts'), audioAddressClock: z.literal('decoded-frame-order'),
  maximumVideoTransportRoundingSeconds: z.literal(.00002),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  modelTimingAccuracy: z.literal('unknown'), eventIdentity: z.literal('unknown'),
  onsetAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.offset <= p.total && p.offset + p.rows.length <= p.total &&
  p.total === p.videoFrameCount + p.audioSegmentCount &&
  p.rows.every((r, i) => r.index === p.offset + i) &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null) &&
  (p.status === 'bounded' ? !!p.mappedDeltaRangeSeconds && !p.reason && !!p.audioSampleRate &&
    !!p.videoFrameCount && !!p.audioSegmentCount : !!p.reason && !p.mappedDeltaRangeSeconds));
type AudioInput = Parameters<typeof referenceAudioObservationSignalProjection>[0];

/** A coordinate packet for two explicitly selected original observations.
 * Its service authenticates both durable jobs, the original source and all
 * saved seals. This pure projection makes no semantic/event/onset judgment. */
export function referenceEventCoordinatesPage(o: {
  referenceId: string; sourceSha256: string;
  video: { intent: VideoObservationIntent; job: PerceptionJob; prepared: PreparedVideoWindow; observationIndex: number };
  audio: AudioInput;
  offset: number; limit: number; inventorySha256?: string;
}) {
  const { intent, job, prepared, observationIndex } = o.video;
  if (intent.mode !== 'reference' || intent.referenceId !== o.referenceId ||
    prepared.sample.sourceSha256 !== o.sourceSha256 || o.audio.referenceId !== o.referenceId ||
    o.audio.sourceSha256 !== o.sourceSha256) throw Error('原音视频坐标需要同一明确选定原片');
  const videoRows: ReturnType<typeof videoObservationTimesPage>['rows'] = [];
  let v = videoObservationTimesPage({ intent, job, prepared, evidenceId: 'reference-video',
    observationIndex, offset: 0, limit: 32 });
  const first = v;
  while (true) {
    videoRows.push(...v.rows);
    if (v.nextOffset === null) break;
    v = videoObservationTimesPage({ intent, job, prepared, evidenceId: 'reference-video',
      observationIndex, offset: v.nextOffset, limit: 32 });
  }
  const a = referenceAudioObservationSignalProjection(o.audio);
  const binding = (p: typeof first | typeof a) => observationSchema.parse({
    jobId: p.jobId, jobStatus: p.jobStatus, inputSha256: p.inputSha256, outputSha256: p.outputSha256,
    observationIndex: p.observationIndex, observation: p.observation, observationSha256: p.observationSha256,
    unknowns: p.unknowns, normalizationNotes: p.normalizationNotes,
  });
  const sample = prepared.sample, parent = a.originalParent;
  const rows = [
    ...videoRows.map(({ index: mappingIndex, ...row }) => ({ kind: 'video' as const, mappingIndex, ...row })),
    ...a.rows.map(({ index: mappingIndex, ...row }) => ({ kind: 'audio' as const, mappingIndex, ...row })),
  ].map((r, index) => rowSchema.parse({ ...r, index }));
  let reason: string | undefined, delta: [number, number] | undefined;
  if (first.status !== 'mapped') reason = 'video:' + first.reason;
  else if (a.status !== 'mapped') reason = 'audio:' + a.reason;
  else if (a.rows.some(r => r.status !== 'mapped')) reason = 'audio:partially-unmapped-native-branches';
  else if (!parent || sample.decoderSha256 !== parent.decoderSha256) reason = 'video-audio-decoder-lineage-mismatch';
  else {
    const sr = parent.sampleRate;
    let low = Infinity, high = -Infinity;
    for (const r of a.rows) {
      low = Math.min(low, r.ptsStartSample / sr); high = Math.max(high, r.ptsEndSample / sr);
    }
    // Native PTS coordinates, never decoded PCM frame-order time. The hull
    // is explicitly an outer bound; individual branches remain in the rows.
    delta = [low - videoRows.at(-1)!.sourceSeconds, high - videoRows[0].sourceSeconds];
  }
  const observation = a.observation;
  const header = {
    version, referenceId: o.referenceId, sourceSha256: o.sourceSha256, video: binding(first), audio: binding(a),
    lineage: {
      video: { intentId: intent.id, windowManifestSha256: sample.manifestSha256, mp4Sha256: sample.mp4.sha256,
        decoderSha256: sample.decoderSha256, offsetSeconds: sample.offsetSeconds,
        modelSamplingFps: sample.modelSamplingFps, mappingRowsSha256: hash(videoRows) },
      audio: { pageIdentitySha256: a.pageIdentitySha256, mappingRowsSha256: a.rowsSha256,
        modelMapping: a.modelMapping, originalParent: parent },
    },
    status: delta ? 'bounded' as const : 'unavailable' as const, reason, mappedDeltaRangeSeconds: delta,
    videoFrameCount: videoRows.length, audioSegmentCount: a.rows.length,
    audioSampleRate: parent?.sampleRate,
    audioPoint: observation?.startSeconds === undefined ? undefined :
      observation.endSeconds === undefined || observation.startSeconds === observation.endSeconds,
    hasInputPtsGap: o.audio.sample?.segments.some((s, i, all) => i > 0 && s.ptsSamples > all[i - 1].endPtsSamples) ?? false,
    hasInputPtsOverlap: o.audio.sample?.segments.some((s, i, all) => i > 0 && s.ptsSamples < all[i - 1].endPtsSamples) ?? false,
    clock: 'original-container-pts' as const, audioAddressClock: 'decoded-frame-order' as const,
    maximumVideoTransportRoundingSeconds: .00002 as const, maximumModelSampleRoundingSeconds: 1 / 24000,
    modelTimingAccuracy: 'unknown' as const, eventIdentity: 'unknown' as const, onsetAccuracy: 'unknown' as const,
    semanticSynchronization: 'unverified' as const, acceptance: false as const,
    limitation: '差值为同原容器音频PTS集合减交付视频帧PTS集合的外界，正数音频坐标较晚；外界含未覆盖值。音频点仍一点、信号地址一个采样；区间末端排他。原PTS间隙/重叠、模型抽帧和重采样量化保留。不是事件同一性、精确起点、测得延迟、完整同步或验收。',
  };
  const rowsSha256 = hash(rows), inventorySha256 = hash({ header, rowsSha256 });
  const { offset, limit } = o;
  if (!Number.isInteger(offset) || offset < 0 || offset > rows.length ||
    !Number.isInteger(limit) || limit < 1 || limit > 16) throw Error('原音视频坐标分页参数无效');
  if ((offset > 0 && !o.inventorySha256) || (o.inventorySha256 && o.inventorySha256 !== inventorySha256))
    throw Error('原音视频坐标inventory缺失或变化；从offset:0重读，不重发观察');
  const page = rows.slice(offset, offset + limit);
  return pageSchema.parse({ ...header, inventorySha256, rowsSha256, offset, total: rows.length, rows: page,
    nextOffset: offset + page.length < rows.length ? offset + page.length : null });
}

/** Complete short observations and unknowns, with a cursor for visible rows.
 * If the header cannot fit, the archive is required and no row is consumed. */
export function referenceEventCoordinatesContext(name: string, raw: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parsed = pageSchema.safeParse(raw); if (!parsed.success) return;
  const p = parsed.data;
  const binding = (b: typeof p.video) => ({
    jobId: b.jobId, observationIndex: b.observationIndex,
    observation: b.observation, unknowns: b.unknowns, normalizationNotesInArchive: b.normalizationNotes.length,
  });
  const parent = p.lineage.audio.originalParent;
  const rows = p.rows.map(r => r.kind === 'audio' ? {
    kind: r.kind, index: r.index, segmentIndex: r.segmentIndex, ptsStartSample: r.ptsStartSample,
    ptsEndSample: r.ptsEndSample, deltaFromPreviousSegmentSamples: r.deltaFromPreviousSegmentSamples,
    status: r.status, reason: r.reason,
    ...(r.audioSignal ? { audioSignal: { startSample: r.audioSignal.startSample, endSample: r.audioSignal.endSample } } : {}),
  } : r);
  const render = () => JSON.stringify({
    version, referenceId: p.referenceId, inventorySha256: p.inventorySha256,
    status: p.status, reason: p.reason, video: binding(p.video), audio: binding(p.audio),
    ...(parent && rows.some(r => r.kind === 'audio') ? {
      signalParent: { parentReceiptId: parent.id, parentReceiptSha256: parent.manifestSha256 },
    } : {}),
    mappedDeltaRangeSeconds: p.mappedDeltaRangeSeconds, audioSampleRate: p.audioSampleRate, audioPoint: p.audioPoint,
    hasInputPtsGap: p.hasInputPtsGap, hasInputPtsOverlap: p.hasInputPtsOverlap,
    offset: p.offset, total: p.total, rows,
    nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length,
    eventIdentity: 'unknown', onsetAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '原PTS外界非延迟，模型精度未知。源/观察SHA、归一化/量化见归档。续页带inventory；信号合并父和行并补块/阈值。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !p.rows.length)) return render();
  const fallback = JSON.stringify({
    version, referenceId: p.referenceId, inventorySha256: p.inventorySha256, status: p.status, reason: p.reason,
    video: { jobId: p.video.jobId, observationIndex: p.video.observationIndex,
      observationSha256: p.video.observationSha256, unknownsOmitted: p.video.unknowns.length },
    audio: { jobId: p.audio.jobId, observationIndex: p.audio.observationIndex,
      observationSha256: p.audio.observationSha256, unknownsOmitted: p.audio.unknowns.length },
    offset: p.offset, total: p.total, rows: [], nextOffset: p.rows.length ? p.offset : p.nextOffset,
    contextOmittedRows: p.rows.length, observationsInArchive: true, eventIdentity: 'unknown',
    onsetAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '完整观察/未知/行超出预算，先读取原工具归档；游标未推进。不是事件、延迟或同步结论。',
  });
  return fallback.length <= limit ? fallback : undefined;
}
