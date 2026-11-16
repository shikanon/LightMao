import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PlaytestAudioWindowBinding } from '../../packages/shared/playtest-audio-window.ts';
import { browserAudiovisualParentSchema } from '../../packages/shared/playtest-video.ts';

const count = z.number().int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const span = z.object({ startSample: count, endSample: z.number().int().positive() }).strict();
const mapping = z.object({
  jobId: z.uuid(), decision: z.enum(['faithful', 'revise', 'uncertain']),
  actual: span, reference: span,
}).strict();
export const audioContinuityDiagnosticPageSchema = z.object({
  version: z.literal('saved-output-audio-continuity-v1'),
  totalParents: count,
  parents: z.array(z.object({
    playtestId: z.uuid(), clipId: z.string(), captureSessionId: z.uuid().optional(),
    manifestSha256: sha, wavSha256: sha, webmSha256: sha.optional(),
    nativeMovie: z.object({
      engineJobId: z.uuid(), movieManifestSha256: sha, containerSha256: sha,
      clock: z.literal('fixed-engine-time'),
    }).strict().optional(),
    audiovisualParent: browserAudiovisualParentSchema.optional(),
    sampleRate: z.literal(24000), parentFrameCount: count,
    actualIntervals: z.array(span).max(16), actualGaps: z.array(span).max(16),
    reviewMappings: z.array(mapping).max(16),
    totalActualIntervals: count, totalActualGaps: count, totalReviewMappings: count,
    referenceCoveredByThisParent: z.boolean(),
    referenceToActualOrderCompatible: z.boolean(),
    detailsTruncated: z.boolean(),
  }).strict().refine(parent => parent.nativeMovie
    ? parent.captureSessionId === undefined && parent.webmSha256 === undefined
    : parent.captureSessionId !== undefined && parent.webmSha256 !== undefined)).max(16),
  continuousAudiovisualFidelity: z.literal(false),
  authority: z.literal('reread-native-parent-pcm-and-review-intervals-only'),
}).strict();
type Span = z.infer<typeof span>;
export type AudioContinuityReview = {
  parent: PlaytestAudioWindowBinding['parent'];
  jobId: string;
  decision: 'faithful' | 'revise' | 'uncertain';
  actual: Span;
  reference: Span;
};
function union(spans: Span[]) {
  const result: Span[] = [];
  for (const item of spans.toSorted((a, b) => a.startSample - b.startSample || a.endSample - b.endSample)) {
    const last = result.at(-1);
    if (last && item.startSample <= last.endSample) last.endSample = Math.max(last.endSample, item.endSample);
    else result.push({ ...item });
  }
  return result;
}
/** Group only freshly verified byte lineage, never combine different captures
 * into a continuous performance or infer event timing from declared phases. */
export function audioContinuityDiagnostic(reviews: AudioContinuityReview[], required: Span | readonly Span[]) {
  const requiredIntervals = union(Array.isArray(required) ? required : [required as Span]);
  const groups = new Map<string, AudioContinuityReview[]>();
  for (const row of reviews) {
    const key = createHash('sha256').update(JSON.stringify(row.parent)).digest('hex');
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  const parents = [...groups.entries()].toSorted(([a], [b]) => a.localeCompare(b)).map(([, rows]) => {
    const parent = rows[0].parent;
    const approved = rows.filter((row) => row.decision === 'faithful');
    const actualIntervals = union(approved.map((row) => row.actual));
    const referenceIntervals = union(approved.map((row) => row.reference));
    const actualGaps = actualIntervals.slice(1).map((item, index) => ({
      startSample: actualIntervals[index].endSample, endSample: item.startSample,
    }));
    const ordered = rows.toSorted((a, b) => a.reference.startSample - b.reference.startSample ||
      a.reference.endSample - b.reference.endSample || a.jobId.localeCompare(b.jobId));
    // Only the interval mapping's order is checked. Equal endpoints from
    // repeated reviews are harmless; heard event order still needs evidence.
    const orderCompatible = ordered.every((row, index) => !index ||
      (row.actual.startSample >= ordered[index - 1].actual.startSample &&
        row.actual.endSample >= ordered[index - 1].actual.endSample));
    return {
      playtestId: parent.playtestId, clipId: parent.clipId,
      ...('movie' in parent ? { captureSessionId: undefined, webmSha256: undefined, nativeMovie: {
        engineJobId: parent.movie.engineJobId, movieManifestSha256: parent.movie.movieManifestSha256,
        containerSha256: parent.movie.container.sha256, clock: parent.clock,
      } } : { captureSessionId: parent.captureSessionId, webmSha256: parent.webm.sha256,
        ...(parent.audiovisualParent ? { audiovisualParent: parent.audiovisualParent } : {}) }),
      manifestSha256: parent.manifestSha256, wavSha256: parent.sha256,
      sampleRate: parent.sampleRate, parentFrameCount: parent.frameCount,
      actualIntervals, actualGaps,
      reviewMappings: ordered.map(({ jobId, decision, actual, reference }) => ({ jobId, decision, actual, reference })),
      referenceCoveredByThisParent: JSON.stringify(referenceIntervals) === JSON.stringify(requiredIntervals),
      referenceToActualOrderCompatible: orderCompatible,
    };
  });
  return { parents };
}
export function audioContinuityDiagnosticPage(
  diagnostic: ReturnType<typeof audioContinuityDiagnostic>, offset = 0, limit = 16,
) {
  return audioContinuityDiagnosticPageSchema.parse({
    version: 'saved-output-audio-continuity-v1', totalParents: diagnostic.parents.length,
    parents: diagnostic.parents.slice(offset, offset + limit).map((parent) => ({
      ...parent, actualIntervals: parent.actualIntervals.slice(0, 16),
      actualGaps: parent.actualGaps.slice(0, 16), reviewMappings: parent.reviewMappings.slice(0, 16),
      totalActualIntervals: parent.actualIntervals.length, totalActualGaps: parent.actualGaps.length,
      totalReviewMappings: parent.reviewMappings.length,
      detailsTruncated: Math.max(parent.actualIntervals.length, parent.actualGaps.length, parent.reviewMappings.length) > 16,
    })),
    continuousAudiovisualFidelity: false,
    authority: 'reread-native-parent-pcm-and-review-intervals-only',
  });
}
