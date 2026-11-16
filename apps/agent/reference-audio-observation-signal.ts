import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult, type PerceptionJob } from '../../packages/shared/perception.ts';
import { nativeAudioWindowVersion } from '../../packages/shared/reference-audio-selection.ts';
import {
  referenceAudioObservationTimesPage, type ReferenceAudioMappedWindow,
  type ReferenceAudioContainerReceipt,
} from './reference-audio-container.ts';
import {
  referenceOriginalAudioReceiptSchema, type readReferenceOriginalAudio,
} from './reference-original-audio.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/u), count = z.number().int().nonnegative();
const version = 'reference-audio-observation-signal-v1' as const;
type Original = Awaited<ReturnType<typeof readReferenceOriginalAudio>>;
/** Reconstruct the native branches of the authenticated input in one pass.
 * Frame order and the exact rounded model-parent endpoints identify overlap
 * branches; searching for a nearby PTS would lose that identity. */
function segmentFirstSamples(sample: ReferenceAudioMappedWindow, container: ReferenceAudioContainerReceipt,
  frames: Original['frames']) {
  const sr = sample.parent.nativeSampleRate;
  if (sample.pipelineVersion === nativeAudioWindowVersion) {
    const n = sample.window.native, end = n.firstSample + n.endPtsSample - n.startPtsSample;
    let cursor = n.firstSample;
    for (const f of frames) {
      if (f.firstSample + f.frameCount <= cursor || f.firstSample >= end) continue;
      if (f.firstSample > cursor || f.ptsSamples + cursor - f.firstSample !==
        n.startPtsSample + cursor - n.firstSample) return [undefined];
      cursor = Math.min(end, f.firstSample + f.frameCount);
    }
    return [cursor === end ? n.firstSample : undefined];
  }
  const start = Math.ceil(Math.round(sample.window.startSeconds * 1000) * sr / 1000);
  const end = Math.ceil(Math.round((sample.window.startSeconds + sample.window.durationSeconds) * 1000) * sr / 1000);
  const selected: { first: number; end: number; pts: number; ptsEnd: number;
    modelStart: number; modelEnd: number; continuous: boolean }[] = [];
  for (const f of frames) {
    const from = Math.max(start, f.ptsSamples), to = Math.min(end, f.ptsSamples + f.frameCount);
    if (from >= to) continue;
    const first = f.firstSample + from - f.ptsSamples, last = first + to - from;
    const modelStart = Math.min(container.timeline.frameCount, Math.round(first * 24000 / sr));
    const modelEnd = Math.min(container.timeline.frameCount, Math.round(last * 24000 / sr));
    if (modelStart >= modelEnd) continue;
    const prior = selected.at(-1);
    if (prior && prior.modelEnd === modelStart && prior.ptsEnd === from) {
      prior.continuous &&= prior.end === first;
      prior.end = last; prior.ptsEnd = to; prior.modelEnd = modelEnd;
    } else selected.push({ first, end: last, pts: from, ptsEnd: to, modelStart, modelEnd, continuous: true });
  }
  if (selected.length !== sample.segments.length) return sample.segments.map(() => undefined);
  return sample.segments.map((segment, i) => {
    const s = selected[i];
    return s.continuous && segment.ptsSamples === s.pts && segment.endPtsSamples === s.ptsEnd &&
      segment.parentStartSample === s.modelStart && segment.parentEndSample === s.modelEnd
      ? s.first : undefined;
  });
}
const rowSchema = z.object({
  index: count, segmentIndex: count, modelStartSample: count, modelEndSample: count,
  ptsStartSample: count, ptsEndSample: count, deltaFromPreviousSegmentSamples: z.number().int().nullable(),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  audioSignal: z.object({
    parentReceiptId: fingerprint, parentReceiptSha256: fingerprint,
    startSample: count, endSample: count.positive(),
  }).strict().optional(),
}).strict().refine(r => r.status === 'mapped'
  ? r.audioSignal !== undefined && r.audioSignal.endSample > r.audioSignal.startSample && !r.reason
  : r.audioSignal === undefined && !!r.reason);
const pageSchema = z.object({
  version: z.literal(version), referenceId: z.uuid(), sourceSha256: fingerprint,
  jobId: z.uuid(), jobStatus: z.string(), inputSha256: fingerprint, outputSha256: fingerprint.optional(),
  observationIndex: count.max(31), observation: perceptionResult.shape.observations.element.optional(),
  observationSha256: fingerprint.optional(), unknowns: z.array(z.string()), normalizationNotes: z.array(z.string()),
  modelMapping: z.object({
    sampleSha256: fingerprint, mappingSha256: fingerprint, timelineReceiptId: fingerprint,
    timelineReceiptSha256: fingerprint, modelPcmSha256: fingerprint, decodedFramesSha256: fingerprint,
  }).strict().optional(),
  originalParent: referenceOriginalAudioReceiptSchema.optional(),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  offset: count.max(1_000_000), total: count.max(1_000_000), rows: z.array(rowSchema).max(16),
  nextOffset: count.nullable(), pageIdentitySha256: fingerprint, rowsSha256: fingerprint,
  clock: z.literal('original-container-pts'), selectionUnit: z.literal('original-decoded-frame-order-samples'),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000), modelTimingAccuracy: z.literal('unknown'),
  eventIdentity: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false), limitation: z.string(),
}).strict().refine(p => p.offset <= p.total && p.offset + p.rows.length <= p.total &&
  p.rows.every((r, i) => r.index === p.offset + i && (!r.audioSignal || (!!p.originalParent &&
    r.audioSignal.parentReceiptId === p.originalParent.id &&
    r.audioSignal.parentReceiptSha256 === p.originalParent.manifestSha256 &&
    r.audioSignal.endSample <= p.originalParent.frameCount &&
    r.audioSignal.endSample - r.audioSignal.startSample <= 12 * p.originalParent.sampleRate))) &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null) &&
  (!p.observation || p.observationSha256 === hash(p.observation)));

/** Once per authenticated snapshot; callers paginate the resulting rows.
 * No GET, acquisition or signal-threshold decisions occur here. */
export function referenceAudioObservationSignalProjection(o: {
  referenceId: string; sourceSha256: string; job: PerceptionJob; observationIndex: number;
  sample?: ReferenceAudioMappedWindow; container?: ReferenceAudioContainerReceipt; original?: Original;
}) {
  const { job, sample, container, original, observationIndex } = o;
  if (!Number.isInteger(observationIndex) || observationIndex < 0 || observationIndex > 31)
    throw Error('原观察信号地址观察索引无效');
  const result = job.status === 'completed' && job.result ? perceptionResult.parse(job.result) : undefined;
  const observation = result?.observations[observationIndex];
  const header = {
    version, referenceId: o.referenceId, sourceSha256: o.sourceSha256,
    jobId: job.id, jobStatus: job.status, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
    observationIndex, observation, observationSha256: observation ? hash(observation) : undefined,
    unknowns: result?.unknowns ?? [], normalizationNotes: job.normalizationNotes ?? [],
    modelMapping: sample ? { sampleSha256: hash(sample), mappingSha256: sample.mappingSha256,
      timelineReceiptId: sample.parent.timelineReceiptId, timelineReceiptSha256: sample.parent.timelineReceiptSha256,
      modelPcmSha256: sample.parent.pcmSha256, decodedFramesSha256: sample.parent.decodedFramesSha256 } : undefined,
    originalParent: original?.receipt,
    clock: 'original-container-pts' as const, selectionUnit: 'original-decoded-frame-order-samples' as const,
    maximumModelSampleRoundingSeconds: 1 / 24000,
    modelTimingAccuracy: 'unknown' as const, eventIdentity: 'unknown' as const,
    semanticSynchronization: 'unverified' as const, acceptance: false as const,
    limitation: '仅原模型观察量化后的读取位置，不是精确起点。复制行audioSignal至view:audio_signal并显式补blockSamples/rmsThreshold；点读一个原采样，末端排他。原PTS间隙/重叠、重采样和模型语义仍未知；不解码、不重发、不验收。',
  };
  const finish = (status: 'mapped' | 'unmapped', reason: string | undefined, rows: z.infer<typeof rowSchema>[]) => {
    const rowsSha256 = hash(rows), identity = { ...header, status, reason, rowsSha256 };
    return { ...identity, total: rows.length, rows, pageIdentitySha256: hash(identity) };
  };
  if (!sample || !container) return finish('unmapped', 'legacy-input-without-native-map', []);
  if (!original) return finish('unmapped', 'original-parent-not-sealed', []);
  const t = container.timeline, p = original.receipt;
  if (p.referenceId !== o.referenceId || p.sourceSha256 !== o.sourceSha256 ||
    t.sourceSha256 !== p.sourceSha256 || t.sourceBytes !== p.sourceBytes ||
    t.decoderSha256 !== p.decoderSha256 || sample.decoderSha256 !== p.decoderSha256 ||
    t.decodedFramesSha256 !== p.framesSha256 || sample.parent.decodedFramesSha256 !== p.framesSha256 ||
    hash(original.frames) !== p.framesSha256 || t.decodedFrameCount !== p.decodedFrameCount ||
    t.native.sampleRate !== p.sampleRate || sample.parent.nativeSampleRate !== p.sampleRate ||
    t.native.channels !== p.channels || t.native.frameCount !== p.frameCount ||
    container.id !== sample.parent.timelineReceiptId ||
    container.manifestSha256 !== sample.parent.timelineReceiptSha256 || t.pcmSha256 !== sample.parent.pcmSha256)
    return finish('unmapped', 'independent-parent-identity-mismatch', []);
  // Full in-memory projection once; the public service/context stay at 16.
  // Repeated public pages would rewalk the entire input for every page.
  const mapped = referenceAudioObservationTimesPage(sample, job, observationIndex, 0, 1_000_000);
  if (!('timing' in mapped)) return finish('unmapped', mapped.reason, []);
  const firsts = segmentFirstSamples(sample, container, original.frames);
  const point = mapped.timing.kind === 'point';
  const rows = mapped.rows.map(row => {
    const { seconds: _, endSeconds: _end, ...body } = row;
    const first = firsts[row.segmentIndex], segment = sample.segments[row.segmentIndex];
    if (first === undefined) return rowSchema.parse({ ...body, status: 'unmapped',
      reason: 'native-segment-not-uniquely-bound' });
    const startSample = first + row.ptsStartSample - segment.ptsSamples;
    const endSample = point ? startSample + 1 : first + row.ptsEndSample - segment.ptsSamples;
    const segmentEnd = first + segment.endPtsSamples - segment.ptsSamples;
    if (startSample < first || startSample >= segmentEnd || endSample <= startSample ||
      endSample > segmentEnd || endSample > p.frameCount || endSample - startSample > 12 * p.sampleRate)
      return rowSchema.parse({ ...body, status: 'unmapped', reason: 'quantized-address-outside-native-segment' });
    return rowSchema.parse({ ...body, status: 'mapped', audioSignal: {
      parentReceiptId: p.id, parentReceiptSha256: p.manifestSha256, startSample, endSample,
    } });
  });
  return finish(rows.some(r => r.status === 'mapped') ? 'mapped' : 'unmapped',
    rows.some(r => r.status === 'mapped') ? undefined : 'no-verified-native-address', rows);
}

/** Public original-address pages retain their existing cap and contract. */
export function referenceAudioObservationSignalPage(
  o: Parameters<typeof referenceAudioObservationSignalProjection>[0] & { offset: number; limit: number },
) {
  const { offset, limit } = o;
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000 ||
    !Number.isInteger(limit) || limit < 1 || limit > 16) throw Error('原观察信号地址分页参数无效');
  const full = referenceAudioObservationSignalProjection(o);
  if (offset > full.total) throw Error('原观察信号地址offset超过当前行数');
  const rows = full.rows.slice(offset, offset + limit);
  return pageSchema.parse({ ...full, offset, rows,
    nextOffset: offset + rows.length < full.total ? offset + rows.length : null });
}

/** Complete visible observations/unknowns, or explicit archive fallback.
 * Never advance a cursor past a row that did not reach the model. */
export function referenceAudioObservationSignalContext(name: string, value: unknown, limit: number) {
  if (name !== 'list_references') return;
  const parsed = pageSchema.safeParse(value); if (!parsed.success) return;
  const p = parsed.data, rows = p.rows.map(r => ({
    index: r.index, segmentIndex: r.segmentIndex, status: r.status, reason: r.reason,
    ptsStartSample: r.ptsStartSample, ptsEndSample: r.ptsEndSample,
    deltaFromPreviousSegmentSamples: r.deltaFromPreviousSegmentSamples,
    ...(r.audioSignal ? { audioSignal: { startSample: r.audioSignal.startSample, endSample: r.audioSignal.endSample } } : {}),
  }));
  const render = () => JSON.stringify({
    version: p.version, referenceId: p.referenceId, sourceSha256: p.sourceSha256,
    pageIdentitySha256: p.pageIdentitySha256, jobId: p.jobId, jobStatus: p.jobStatus,
    observationIndex: p.observationIndex, observationSha256: p.observationSha256, observation: p.observation,
    unknowns: p.unknowns, normalizationNotes: p.normalizationNotes,
    ...(p.originalParent ? { signalParent: { parentReceiptId: p.originalParent.id,
      parentReceiptSha256: p.originalParent.manifestSha256,
      sampleRate: p.originalParent.sampleRate, channels: p.originalParent.channels } } : {}),
    status: p.status, reason: p.reason, offset: p.offset, total: p.total, rows,
    nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length,
    archivedFieldGroups: 5,
    maximumModelSampleRoundingSeconds: p.maximumModelSampleRoundingSeconds,
    modelTimingAccuracy: 'unknown', eventIdentity: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: 'view:audio_signal合并signalParent和行audioSignal，补blockSamples/rmsThreshold。双父/输入SHA/模型行见原档；续页依展示行。',
  });
  while (rows.length && render().length > limit) rows.pop();
  if (render().length <= limit && (rows.length || !p.rows.length)) return render();
  const fallback = JSON.stringify({
    version: p.version, referenceId: p.referenceId, sourceSha256: p.sourceSha256,
    pageIdentitySha256: p.pageIdentitySha256, jobId: p.jobId, observationIndex: p.observationIndex,
    observationSha256: p.observationSha256, status: p.status, reason: p.reason,
    offset: p.offset, total: p.total, rows: [], nextOffset: p.rows.length ? p.offset : p.nextOffset,
    contextOmittedRows: p.rows.length, observationOmitted: !!p.observation,
    unknownsOmitted: p.unknowns.length, normalizationNotesOmitted: p.normalizationNotes.length,
    eventIdentity: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '完整观察/未知或地址未容纳；读取工具原档，游标未推进。不推定起点、事件或同步。',
  });
  return fallback.length <= limit ? fallback : undefined;
}
