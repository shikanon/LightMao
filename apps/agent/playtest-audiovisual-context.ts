import { z } from 'zod';
import { browserAudiovisualParentSchema } from '../../packages/shared/playtest-video.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const seconds = z.number().finite().min(0).max(31);
const videoRow = z.object({ index: count, seconds }).strict();
const audioRow = z.object({
  index: count, ptsSamples: count, firstSample: count, frameCount: z.number().int().positive(),
  seconds, endSeconds: seconds, modelStartSample: count, modelEndSample: count,
}).strict();
const page = z.object({
  version: z.literal('browser-audiovisual-timeline-page-v1'),
  playtestId: z.uuid(), sourceSha256: sha,
  videoClipId: z.string().regex(/^video-[0-2]$/), audioClipId: z.string().regex(/^audio-[0-2]$/),
  parent: browserAudiovisualParentSchema,
  view: z.enum(['video', 'audio']), offset: count, total: count,
  rows: z.array(z.union([videoRow, audioRow])).max(32), nextOffset: count.nullable(),
  rawSampleRate: z.number().int().min(8000).max(48000),
  modelSampleRate: z.literal(24000), modelFrameCount: count,
  clock: z.literal('original-container-pts'),
  mapping: z.literal('decoded-frame-order-resample-quantized'),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  semanticSynchronization: z.literal('unverified'), acceptance: z.literal(false),
}).strip().refine(p => p.rows.every((r, i) => r.index === p.offset + i &&
  (p.view === 'audio' ? audioRow.safeParse(r).success : videoRow.safeParse(r).success)) &&
  p.offset + p.rows.length <= p.total &&
  p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null));

const observationRow = z.object({
  index: count, frameIndex: count, modelStartSample: count, modelEndSample: count,
  ptsStartSample: count, ptsEndSample: count, seconds, endSeconds: seconds,
  deltaFromPreviousFrameSamples: z.number().int().nullable(),
}).strict();
const observationPage = z.object({
  version: z.literal('browser-audiovisual-observation-times-v1'),
  playtestId: z.uuid(), sourceSha256: sha,
  videoClipId: z.string().regex(/^video-[0-2]$/), audioClipId: z.string().regex(/^audio-[0-2]$/),
  parent: browserAudiovisualParentSchema,
  perception: z.object({
    id: z.uuid(), status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
    inputSha256: sha, outputSha256: sha.optional(),
  }).strict(),
  observationIndex: count.max(31), observationSha256: sha.optional(),
  observation: z.object({
    evidenceId: z.string(), startSeconds: z.number().finite().nonnegative().optional(),
    endSeconds: z.number().finite().nonnegative().optional(),
  }).strip().optional(),
  unknowns: z.array(z.string()),
  modelWindow: z.object({
    startSample: count, endSample: count, offsetSeconds: z.number().finite().nonnegative(),
  }).strict(),
  rawSampleRate: z.number().int().min(8000).max(48000), modelSampleRate: z.literal(24000),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({
    kind: z.enum(['interval', 'point']), startSample: count, endSample: count,
  }).strict().optional(),
  offset: count, total: count, rows: z.array(observationRow).max(32), nextOffset: count.nullable(),
  clock: z.literal('original-container-pts'), mapping: z.literal('decoded-frame-order-resample-quantized'),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  modelTimingAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false),
}).strip().refine(p => p.rows.every((r, i) => r.index === p.offset + i) &&
  (p.status === 'mapped'
    ? p.perception.status === 'completed' && !!p.timing && !!p.observationSha256 &&
      p.offset + p.rows.length <= p.total &&
      p.nextOffset === (p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null)
    : p.rows.length === 0 && p.total === 0 && p.nextOffset === null && !!p.reason));

/** The complete observation stays in its original job/archive. Retain its hash,
 * actual timing and at least one segment before adding prose to bounded context. */
export function audiovisualObservationTimesContext(name: string, value: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = observationPage.safeParse(value);
  if (!parsed.success) return;
  const p = parsed.data, rows = [...p.rows];
  const header = {
    version: p.version, playtestId: p.playtestId, videoClipId: p.videoClipId, audioClipId: p.audioClipId,
    parent: {
      videoClipId: p.parent.videoClipId, videoManifestSha256: p.parent.videoManifestSha256,
      containerSha256: p.parent.containerSha256, rawTimelineSha256: p.parent.rawTimelineSha256,
      rawSampleRate: p.parent.rawSampleRate, rawChannels: p.parent.rawChannels,
    },
    parentFieldsOmitted: 4, jobId: p.perception.id, jobStatus: p.perception.status,
    observationIndex: p.observationIndex, observationSha256: p.observationSha256,
    unknownCount: p.unknowns.length, modelWindow: p.modelWindow,
    modelSampleRate: p.modelSampleRate,
    status: p.status, reason: p.reason, timing: p.timing,
    offset: p.offset, total: p.total, clock: p.clock, mapping: p.mapping,
    maximumModelSampleRoundingSeconds: p.maximumModelSampleRoundingSeconds,
    modelTimingAccuracy: p.modelTimingAccuracy, semanticSynchronization: p.semanticSynchronization, acceptance: false,
  };
  const render = () => JSON.stringify({
    ...header, rows, nextOffset: p.status === 'unmapped' ? null
      : p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length,
    note: '完整父清单/观测见归档与job；量化不证明事件精度/同步。续页从展示末行继续。',
  });
  while (rows.length && render().length > limit) rows.pop();
  const text = render();
  if (text.length <= limit && (rows.length || !p.rows.length)) return text;
  const unavailable = JSON.stringify({
    version: p.version, playtestId: p.playtestId, jobId: p.perception.id,
    observationIndex: p.observationIndex, status: p.status, reason: p.reason,
    offset: p.offset, total: p.total, nextOffset: p.offset, contextOmittedRows: p.rows.length,
    modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false,
    note: '上下文不足以保留一段原PTS；按归档引用读取完整原页。',
  });
  return unavailable.length <= limit ? unavailable : undefined;
}

/** Preserve actual temporal rows before generic object summaries discard
 * arrays. If a page is too large, advance from the last row actually shown. */
export function audiovisualTimelineContext(name: string, value: unknown, limit: number) {
  if (name !== 'inspect_playtest_capture') return;
  const parsed = page.safeParse(value);
  if (!parsed.success) return;
  const p = parsed.data, rows = [...p.rows];
  const render = () => JSON.stringify({
    version: p.version, playtestId: p.playtestId, sourceSha256: p.sourceSha256,
    videoClipId: p.videoClipId, audioClipId: p.audioClipId, parent: p.parent,
    rawSampleRate: p.rawSampleRate, modelSampleRate: p.modelSampleRate, modelFrameCount: p.modelFrameCount,
    view: p.view, offset: p.offset, total: p.total, rows,
    nextOffset: p.offset + rows.length < p.total ? p.offset + rows.length : null,
    contextOmittedRows: p.rows.length - rows.length,
    clock: p.clock, mapping: p.mapping,
    maximumModelSampleRoundingSeconds: p.maximumModelSampleRoundingSeconds,
    semanticSynchronization: p.semanticSynchronization, acceptance: false,
    note: '原PTS可能有间隙/重叠，WAV为解码帧序；事件同步需独立像素/声音证据。nextOffset从实际展示末行继续。',
  });
  while (rows.length && render().length > limit) rows.pop();
  const text = render();
  if (text.length <= limit && (rows.length || !p.rows.length)) return text;
  // A very small context cannot fit even one attested row. Say so without
  // truncating JSON or implying that the unseen interval has no observations.
  const unavailable = JSON.stringify({
    version: p.version, playtestId: p.playtestId, videoClipId: p.videoClipId, audioClipId: p.audioClipId,
    view: p.view, offset: p.offset, total: p.total, contextOmittedRows: p.rows.length,
    nextOffset: p.offset, semanticSynchronization: 'unverified', acceptance: false,
    note: '当前上下文不足以保留一行原PTS；按归档引用读取完整原页。',
  });
  return unavailable.length <= limit ? unavailable : undefined;
}
