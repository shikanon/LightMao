import { z } from 'zod';
import { referenceAudioContainerTimelineSchema } from './reference-audio-container.ts';
import { nativeAudioWindowSchema } from '../../packages/shared/reference-audio-selection.ts';

const count = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const observed = z.object({
  version: z.literal('reference-audio-observation-times-v1'),
  referenceId: z.uuid().optional(),
  playtest: z.object({
    id: z.uuid(), audioClipId: z.string().regex(/^audio-[0-2]$/u), sourceSha256: sha,
    clock: z.literal('fixed-engine-time').optional(),
  }).strict().optional(),
  sourceSha256: sha, mappingSha256: sha, jobId: z.uuid(), jobStatus: z.string(),
  inputSha256: sha, outputSha256: sha.optional(), observationIndex: count.max(31),
  observationSha256: sha.optional(), observation: z.object({
    evidenceId: z.string(), startSeconds: z.number().nonnegative().optional(),
    endSeconds: z.number().nonnegative().optional(),
  }).strip().optional(),
  unknowns: z.array(z.string()), parent: z.object({
    timelineReceiptId: sha, timelineReceiptSha256: sha, pcmSha256: sha,
    decodedFramesSha256: sha, nativeSampleRate: count,
  }).strict(),
  status: z.enum(['mapped', 'unmapped']), reason: z.string().optional(),
  timing: z.object({ kind: z.enum(['point', 'interval']), startSample: count, endSample: count }).strict().optional(),
  offset: count, total: count, rows: z.array(z.object({
    index: count, segmentIndex: count, modelStartSample: count, modelEndSample: count,
    ptsStartSample: count, ptsEndSample: count, seconds: z.number().nonnegative(),
    endSeconds: z.number().nonnegative(), deltaFromPreviousSegmentSamples: z.number().int().nullable(),
  }).strict()).max(16), nextOffset: count.nullable(),
  clock: z.literal('original-container-pts'), inputClock: z.literal('decoded-frame-order'),
  nativeSampleRate: count, modelSampleRate: z.literal(24000),
  maximumModelSampleRoundingSeconds: z.literal(1 / 24000),
  modelTimingAccuracy: z.literal('unknown'), semanticSynchronization: z.literal('unverified'),
  acceptance: z.literal(false),
}).strip();
const selectionsPage = z.object({
  referenceId: z.uuid(), timelineReceiptId: sha, timelineReceiptSha256: sha,
  timeline: referenceAudioContainerTimelineSchema, view: z.literal('segments'), offset: count,
  selections: z.array(nativeAudioWindowSchema).max(16), totalSelections: count,
  nextOffset: count.optional(), wholeGameAcceptance: z.literal(false),
}).strip();
const span = z.object({ startSample: count, endSample: count }).strict();
const timeline = z.object({
  referenceId: z.uuid(), timelineReceiptId: sha, timelineReceiptSha256: sha,
  timeline: referenceAudioContainerTimelineSchema, view: z.enum(['frames', 'intervals']), offset: count,
  totalRequiredIntervals: count, totalNativeIntervals: count, totalFrames: count, totalWindows: count,
  requiredIntervals: z.array(span).max(16), nativeIntervals: z.array(span).max(16),
  frames: z.array(z.object({ ptsSamples: count, firstSample: count, frameCount: count }).strict()).max(16).optional(),
  suggestedWindows: z.array(z.object({
    startSeconds: z.number().nonnegative(), durationSeconds: z.number().positive(),
  }).strict()).max(16),
  nextOffset: count.optional(), wholeGameAcceptance: z.literal(false),
}).strip();

/** Keep actual integer rows and their continuation, never a truncated JSON
 * prefix or the original page's cursor after omitting rows for context. */
export function referenceAudioContext(name: string, value: unknown, limit: number) {
  if (!['list_references', 'inspect_playtest_capture'].includes(name)) return;
  const selection = name === 'list_references' ? selectionsPage.safeParse(value) : undefined;
  if (selection?.success) {
    const p = selection.data, rows = [...p.selections];
    const render = () => JSON.stringify({
      referenceId: p.referenceId, pipelineVersion: p.timeline.pipelineVersion,
      sourceSha256: p.timeline.sourceSha256, view: p.view, offset: p.offset,
      totalSelections: p.totalSelections, selections: rows,
      nextOffset: p.offset + rows.length < p.totalSelections ? p.offset + rows.length : null,
      contextOmittedRows: p.selections.length - rows.length,
      clock: 'original-container-pts', pcmClock: 'decoded-frame-order',
      semanticSynchronization: 'unverified', wholeGameAcceptance: false,
      note: '复制selection至audioWindow或referenceAudio.window；重叠帧序须逐项听取。续页从实际展示末行继续。',
    });
    while (rows.length && render().length > limit) rows.pop();
    return render().length <= limit ? render() : undefined;
  }
  const observation = observed.safeParse(value);
  if (observation.success) {
    if (name === 'inspect_playtest_capture' &&
        (!observation.data.playtest || !observation.data.referenceId)) return;
    const { unknowns, rows: originalRows, observation: originalObservation,
      nativeSampleRate: _duplicateNativeRate, inputSha256: _originalInputHash, ...header } = observation.data;
    const { outputSha256, ...pairedHeader } = header;
    const scopedHeader = header.playtest ? {
      ...pairedHeader, ...(outputSha256 ? { outputSha256Omitted: true } : {}),
    } : header;
    const rows = [...originalRows];
    const render = () => JSON.stringify({
      ...scopedHeader, parent: {
        ...(!header.playtest ? { timelineReceiptId: header.parent.timelineReceiptId } : {}),
        timelineReceiptSha256: header.parent.timelineReceiptSha256, nativeSampleRate: header.parent.nativeSampleRate },
      parentFieldsOmitted: header.playtest ? 3 : 2, unknownCount: unknowns.length, rows,
      observationFieldsOmitted: originalObservation ? Object.keys(originalObservation).length : 0,
      inputSha256Omitted: true,
      nextOffset: header.status === 'unmapped' ? null
        : header.offset + rows.length < header.total ? header.offset + rows.length : null,
      contextOmittedRows: originalRows.length - rows.length,
      note: header.playtest ? '原钟独立；未知/谱系见原档；续页依展示行。'
        : '完整观测和未知见原job/归档；量化不证明语义同步。续页从实际展示末行继续。',
    });
    while (rows.length && render().length > limit) rows.pop();
    if (render().length <= limit && (rows.length || !originalRows.length)) return render();
    const unavailable = JSON.stringify({
      version: header.version, jobId: header.jobId, observationIndex: header.observationIndex,
      ...(header.playtest ? { referenceId: header.referenceId, sourceSha256: header.sourceSha256,
        playtest: header.playtest } : {}),
      mappingSha256: header.mappingSha256, status: header.status, offset: header.offset, total: header.total,
      contextOmittedRows: originalRows.length, nextOffset: header.offset,
      semanticSynchronization: 'unverified', acceptance: false, note: '上下文未容纳原PTS行；读取归档原页。',
    });
    return unavailable.length <= limit ? unavailable : undefined;
  }
  if (name !== 'list_references') return;
  const parsed = timeline.safeParse(value);
  if (!parsed.success) return;
  const p = parsed.data;
  const fields = [
    { name: 'requiredIntervals', rows: [...p.requiredIntervals], total: p.totalRequiredIntervals },
    { name: 'nativeIntervals', rows: [...p.nativeIntervals], total: p.totalNativeIntervals },
    { name: 'suggestedWindows', rows: [...p.suggestedWindows], total: p.totalWindows },
    ...(p.frames ? [{ name: 'frames', rows: [...p.frames], total: p.totalFrames }] : []),
  ];
  const render = () => {
    const active = fields.filter(f => f.total > p.offset && (p.view === 'frames' ? f.name === 'frames' : f.name !== 'frames'));
    const shown = active.length ? Math.min(...active.map(f => f.rows.length)) : 0;
    return JSON.stringify({
      referenceId: p.referenceId, timelineReceiptId: p.timelineReceiptId,
      timelineReceiptSha256: p.timelineReceiptSha256, pipelineVersion: p.timeline.pipelineVersion,
      sourceSha256: p.timeline.sourceSha256, pcmSha256: p.timeline.pcmSha256,
      decodedFramesSha256: p.timeline.decodedFramesSha256,
      clock: p.timeline.clock, pcmClock: p.timeline.pcmClock, sampleRate: p.timeline.sampleRate,
      native: p.timeline.native, frameCount: p.timeline.frameCount,
      totalRequiredIntervals: p.totalRequiredIntervals, totalNativeIntervals: p.totalNativeIntervals,
      totalWindows: p.totalWindows, totalFrames: p.totalFrames, view: p.view, offset: p.offset,
      ...Object.fromEntries(fields.map(f => [f.name, f.rows])),
      nextOffset: active.some(f => p.offset + shown < f.total) ? p.offset + shown : null,
      contextOmittedRows: fields.reduce((n, f) => n + (
        (p[f.name as keyof typeof p] as unknown[] | undefined)?.length || 0) - f.rows.length, 0),
      maximumModelSampleRoundingSeconds: p.timeline.maximumModelSampleRoundingSeconds,
      semanticSynchronization: 'unverified', wholeGameAcceptance: false,
    });
  };
  while (render().length > limit) {
    const longest = fields.toSorted((a, b) => b.rows.length - a.rows.length)[0];
    if (!longest.rows.length) break;
    longest.rows.pop();
  }
  return render().length <= limit ? render() : undefined;
}
