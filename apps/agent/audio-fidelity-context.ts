import { z } from 'zod';
import { audioCoverageStatusPageSchema } from './audio-coverage-handoff.ts';
import { assertAudioFidelityResult, audioFidelityFrameOrderReviewVersion,
  audioFidelityReviewBindingSchema, audioFidelityReviewResultSchema } from '../../packages/shared/audio-fidelity-review.ts';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import { perceptionResult } from '../../packages/shared/perception.ts';
import { playtestAudioReferenceSelectionSchema } from '../../packages/shared/reference-audio-selection.ts';
import { playtestAudioWindowBindingSchema } from '../../packages/shared/playtest-audio-window.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const audioReview = z.object({
  playtestId: z.uuid(), captureKind: z.literal('audio'), sourceVersion: sha,
  audio: z.object({ id: z.string(), sha256: sha, manifestSha256: sha }).strip(),
  audioWindow: playtestAudioWindowBindingSchema.optional(),
  referenceAudio: playtestAudioReferenceSelectionSchema.extend({ sourceVersion: sha }),
  observation: z.object({
    id: z.uuid(), purpose: z.literal('audio'),
    status: z.enum(['queued', 'running', 'completed', 'unknown', 'failed', 'interrupted']),
    requestId: z.string().regex(/^playtest-audio-observation:[a-f0-9]{64}$/u),
    inputSha256: sha, outputSha256: sha.optional(),
    audioFidelityReview: audioFidelityReviewBindingSchema,
  }).passthrough(),
  fidelityVerdict: audioFidelityReviewResultSchema.optional(),
  fidelityScope: z.literal('both-complete-submitted-clips-only'),
}).strip();

const diagnosticInput = z.object({
  id: z.enum(['actual-audio', 'reference-audio']), kind: z.literal('audio'), sha256: sha,
  bytes: z.number().int().positive(), seconds: z.number().finite().nonnegative(),
  durationSeconds: z.number().finite().positive(), clock: audioFrameOrderClockSchema.optional(),
}).strip();
const diagnosticJob = z.object({
  sourceVersion: sha, referenceVersion: sha, inputManifest: z.array(diagnosticInput).length(2),
  result: perceptionResult,
}).strip();
const diagnosticCapture = z.object({
  audioBytes: z.number().int().positive(),
  audio: z.object({
    playtestId: z.uuid(), sourceSha256: sha, sha256: sha, bytes: z.number().int().positive(),
    offsetSeconds: z.number().finite().nonnegative(), durationSeconds: z.number().finite().positive(),
    provenance: z.enum(['host-webcontents-audio-capture', 'godot-movie-writer-audio']),
    clock: z.literal('fixed-engine-time').optional(),
  }).strip(),
}).strip();
const clip = (s: string, cap: number) => s.length <= cap ? s : s.slice(0, cap - 1) + '…';

/** Extract original review text only after checking its submitted full ranges.
 * This is not a second lineage verifier or a new acoustic judgment. */
function diagnosticContext(p: z.infer<typeof audioReview>, value: unknown, limit: number) {
  if (p.observation.status !== 'completed' || !p.fidelityVerdict ||
    p.fidelityVerdict.version !== p.observation.audioFidelityReview.version) return;
  const checked = diagnosticJob.safeParse(p.observation), captured = diagnosticCapture.safeParse(value);
  if (!checked.success || !captured.success) return;
  const job = checked.data, a = captured.data.audio, [actual, reference] = job.inputManifest;
  const review = job.result.audioFidelityReview;
  if (!review || JSON.stringify(review) !== JSON.stringify(p.fidelityVerdict) ||
    job.sourceVersion !== p.sourceVersion || job.referenceVersion !== p.referenceAudio.sourceVersion ||
    a.playtestId !== p.playtestId || a.sourceSha256 !== p.sourceVersion ||
    actual.id !== 'actual-audio' || reference.id !== 'reference-audio' || actual.clock ||
    (review.version === audioFidelityFrameOrderReviewVersion) !== !!reference.clock ||
    reference.clock && (reference.clock.sourceSha256 !== job.referenceVersion || reference.seconds !== 0 ||
      reference.durationSeconds !== reference.clock.frameCount / reference.clock.sampleRate) ||
    (a.provenance === 'godot-movie-writer-audio') !== (a.clock === 'fixed-engine-time')) return;
  const submitted = p.audioWindow?.actual ?? a;
  if (p.audioWindow && (p.audioWindow.parent.sha256 !== a.sha256 || p.audioWindow.parent.bytes !== a.bytes ||
    p.audioWindow.parent.clipId !== p.audio.id ||
    p.audioWindow.parent.offsetSeconds !== a.offsetSeconds ||
    p.audioWindow.parent.durationSeconds !== a.durationSeconds ||
    (p.audioWindow.version === 'godot-playtest-pcm-window-v1') !== (a.provenance === 'godot-movie-writer-audio')) ||
    'native' in p.referenceAudio.window && reference.clock &&
      (p.referenceAudio.window.native.timelineReceiptId !== reference.clock.timelineReceiptId ||
        p.referenceAudio.window.native.timelineReceiptSha256 !== reference.clock.timelineReceiptSha256) ||
    actual.sha256 !== submitted.sha256 || actual.bytes !== submitted.bytes ||
    captured.data.audioBytes !== submitted.bytes || actual.seconds !== submitted.offsetSeconds ||
    actual.durationSeconds !== submitted.durationSeconds) return;
  try { assertAudioFidelityResult(review, job.inputManifest); } catch { return; }
  const rank = { different: 0, uncertain: 1, matched: 2 };
  const ordered = review.criteria.map((c, index) => ({ ...c, index }))
    .toSorted((a, b) => rank[a.status] - rank[b.status] || a.index - b.index);
  // Keep exact selections and durable review identity. Repeated version and
  // I/O hashes remain in the original archive; clocks/ranges are never rounded.
  for (const includeReferenceSha of [true, false]) for (const includeStates of [true, false])
    for (const count of [2, 1]) for (const cap of [120, 72, 40, 24])
      for (const unknownCount of [2, 1, 0]) {
        const chosen = ordered.slice(0, count);
        const uncertainties = review.uncertainties.slice(0, unknownCount).map(s => clip(s, cap));
        const unknowns = job.result.unknowns.slice(0, unknownCount).map(s => clip(s, cap));
        const projected = {
          version: 'playtest-audio-review-context-v1', playtestId: p.playtestId, sourceVersion: p.sourceVersion,
          audio: { id: p.audio.id, sha256: p.audio.sha256 },
          ...(p.audioWindow ? { actualWindow: p.audioWindow.window } : {}),
          referenceAudio: { referenceId: p.referenceAudio.referenceId, window: p.referenceAudio.window,
            ...(includeReferenceSha ? { sourceVersion: job.referenceVersion } : { sourceSha256Omitted: true }) },
          observation: { id: p.observation.id, status: p.observation.status,
            audioFidelityReview: p.observation.audioFidelityReview, hashesOmitted: true },
          fidelityVerdict: { decision: review.decision }, fidelityScope: p.fidelityScope,
          fidelityDiagnostics: {
            criteria: chosen.map(c => ({ index: c.index, criterion: c.criterion, status: c.status, confidence: c.confidence,
              actual: { description: clip(c.actual.description, cap), range: [c.actual.startSeconds, c.actual.endSeconds] },
              reference: { description: clip(c.reference.description, cap), range: [c.reference.startSeconds, c.reference.endSeconds] },
            })),
            ...(includeStates ? { states: review.criteria.map(c => [c.criterion, c.status, c.confidence]) } : {}),
            ...(uncertainties.length ? { uncertainties } : {}), ...(unknowns.length ? { unknowns } : {}),
            omitted: { criteria: review.criteria.length - chosen.length,
              uncertainties: review.uncertainties.length - uncertainties.length, unknowns: job.result.unknowns.length - unknowns.length },
            ...(chosen.some(c => c.actual.description.length > cap || c.reference.description.length > cap) ||
              review.uncertainties.slice(0, unknownCount).some(s => s.length > cap) ||
              job.result.unknowns.slice(0, unknownCount).some(s => s.length > cap) ? { textTruncated: true } : {}),
            clocks: [a.clock ?? 'host-capture-offset', reference.clock?.clock ?? 'original-container-pts'],
          },
          wholeGameAcceptance: false, semanticSynchronization: 'unverified',
          note: 'range/clocks各属actual/reference；帧序非原PTS；余项见原档。',
        };
        const text = JSON.stringify(projected); if (text.length <= limit) return text;
      }
}

/** A transport projection of the original result, never a new judgment.
 * Preserve the durable job and exact selection needed for subsequent tools.
 * Unknown/running jobs cannot borrow a verdict left in a historical result. */
export function audioFidelityContext(name: string, value: unknown, limit: number) {
  if (name === 'inspect_playtest_capture') {
    const parsed = audioReview.safeParse(value);
    if (!parsed.success) return;
    const p = parsed.data, job = p.observation;
    if (p.audioWindow && (p.audioWindow.parent.playtestId !== p.playtestId ||
        p.audioWindow.parent.sourceSha256 !== p.sourceVersion ||
        p.audioWindow.parent.manifestSha256 !== p.audio.manifestSha256)) return;
    const diagnostics = diagnosticContext(p, value, limit);
    if (diagnostics !== undefined) return diagnostics;
    const verdict = job.status === 'completed' && p.fidelityVerdict?.version === job.audioFidelityReview.version
      ? { version: p.fidelityVerdict.version, decision: p.fidelityVerdict.decision } : undefined;
    const render = (includeInputHash: boolean) => JSON.stringify({
      version: 'playtest-audio-review-context-v1', playtestId: p.playtestId, captureKind: p.captureKind,
      sourceVersion: p.sourceVersion,
      audio: { id: p.audio.id, sha256: p.audio.sha256 },
      ...(p.audioWindow ? { actualWindow: { ...p.audioWindow.window,
        offsetSeconds: p.audioWindow.actual.offsetSeconds, durationSeconds: p.audioWindow.actual.durationSeconds } } : {}),
      referenceAudio: { referenceId: p.referenceAudio.referenceId, window: p.referenceAudio.window },
      observation: { id: job.id, status: job.status,
        ...(includeInputHash ? { inputSha256: job.inputSha256 } : { inputSha256Omitted: true }),
        ...(job.status === 'completed' ? { outputSha256: job.outputSha256 } : {}),
        audioFidelityReview: job.audioFidelityReview },
      fidelityVerdict: verdict, fidelityScope: p.fidelityScope,
      wholeGameAcceptance: false, semanticSynchronization: 'unverified',
      note: '完整双WAV清单、五项结论和未知见原job/归档；摘要不授予验收。',
    });
    for (const includeInputHash of [true, false])
      if (render(includeInputHash).length <= limit) return render(includeInputHash);
    return;
  }
  if (name !== 'list_references') return;
  const parsed = audioCoverageStatusPageSchema.extend({
    statusReceiptRef: sha.optional(), observedAt: z.iso.datetime().optional(),
  }).safeParse(value);
  if (!parsed.success || parsed.data.offset === undefined) return;
  const p = parsed.data, offset = p.offset!;
  const fields = [
    { name: 'missingIntervals', rows: [...p.missingIntervals], originalLength: p.missingIntervals.length, total: p.totalMissingIntervals },
    { name: 'reviews', rows: [...p.reviews], originalLength: p.reviews.length, total: p.totalReviews },
    ...(p.frameOrderCoverage ? (['native', 'parentPcm'] as const).map(key => ({
      name: key, rows: [...p.frameOrderCoverage![key].missingIntervals],
      originalLength: p.frameOrderCoverage![key].missingIntervals.length,
      total: p.frameOrderCoverage![key].totalMissingIntervals,
    })) : []),
  ];
  const render = () => {
    const active = fields.filter(f => f.total > offset);
    const shown = active.length ? Math.min(...active.map(f => f.rows.length)) : 0;
    const more = p.nextOffset !== undefined || active.some(f => offset + shown < f.total);
    return JSON.stringify({
      version: 'audio-fidelity-coverage-context-v1', referenceId: p.referenceId,
      sourceVersion: p.sourceVersion, referenceVersion: p.referenceVersion,
      timelineReceiptSha256: p.timelineReceiptSha256, statusReceiptRef: p.statusReceiptRef,
      offset, nextOffset: more ? offset + shown : null,
      totalMissingIntervals: p.totalMissingIntervals, missingIntervals: fields[0].rows,
      totalReviews: p.totalReviews, reviews: fields[1].rows, blockingReviewCount: p.blockingReviewCount,
      ...(p.frameOrderCoverage ? { frameOrderCoverage: Object.fromEntries(
        (['native', 'parentPcm'] as const).map((key, i) => {
          const v = p.frameOrderCoverage![key];
          return [key, { sampleRate: v.sampleRate, required: v.required,
            totalMissingIntervals: v.totalMissingIntervals, missingIntervals: fields[i + 2].rows }];
        }),
      ) } : {}),
      completeRecordedAudio: p.completeRecordedAudio, audioAssessmentRef: p.audioAssessmentRef,
      wholeGameAcceptance: false, semanticSynchronization: 'unverified',
      continuousAudiovisualFidelity: false,
      contextOmittedRows: fields.reduce((n, f) => n + f.originalLength - f.rows.length, 0),
      otherFieldsOmitted: true, nativePageMoreAvailable: p.nextOffset !== undefined,
      rowsUnavailable: more && !shown,
      note: more && !shown ? '上下文未容纳本页全部活动行；按详情引用回读原页。完整覆盖不证明连续音画保真。'
        : '缺口为原核验样本；完整覆盖不证明连续音画保真。省略行从实际末行续页；全部谱系见归档。',
    });
  };
  while (render().length > limit) {
    const candidates = fields.filter(f => f.rows.length);
    if (!candidates.length) break;
    // Leave one row in every active list when the budget allows, so the
    // shared cursor cannot skip a hidden sample or get stuck on omitted reviews.
    const field = candidates.toSorted((a, b) => b.rows.length - a.rows.length ||
      JSON.stringify(b.rows).length - JSON.stringify(a.rows).length)[0];
    field.rows.pop();
  }
  return render().length <= limit ? render() : undefined;
}
