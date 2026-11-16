import { z } from 'zod';
import { createHash } from 'node:crypto';
import { videoObservationWindowSchema, type VideoObservationWindow } from './attachment-video.ts';
import { audioObservationWindowSchema } from './reference-audio-window.ts';
import type { PerceptionJob, ReferenceMedia } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import { referenceVideoObservationIntents } from './video-observation.ts';
import { referenceAudioMappedWindowSchema, referenceAudioWindowClock } from './reference-audio-container.ts';
import type { AudioFrameOrderClock } from '../../packages/shared/audio-frame-order-clock.ts';
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const attachmentMotionReferenceSelection = z
  .object({ referenceId: z.uuid(), windowIntentId: sha })
  .strict();
export type AttachmentMotionReferenceSelection = z.infer<typeof attachmentMotionReferenceSelection>;
export type AttachmentMotionReference = {
  binding: AttachmentMotionReferenceSelection & {
    sourceSha256: string;
    sampleSha256: string;
    window: Pick<VideoObservationWindow, 'startSeconds' | 'durationSeconds' | 'crop'>;
  };
  frames: { id: string; seconds: number; bytes: Buffer }[];
};
const windowIntent = z.object({
  id: sha,
  ownerId: z.string().min(1),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  referenceId: z.string().uuid(),
  sourceVersion: sha,
  requestId: z.string().regex(/^reference-window:[a-f0-9]{64}$/),
  jobId: z.string().uuid().optional(),
});
export const referenceWindowIntentSchema = windowIntent
  .extend({
    purpose: z.literal('vision'),
    sample: z.object({
      pipelineVersion: z.literal('attachment-video-visible-v1'),
      sourceSha256: sha,
      decoderSha256: sha,
      durationSeconds: z.number().positive(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      samplesOnly: z.literal(true),
      audioAnalyzed: z.literal(false),
      window: videoObservationWindowSchema,
      frames: z
        .array(
          z.object({
            seconds: z.number().nonnegative(),
            requestedSeconds: z.number().nonnegative(),
            sha256: sha,
            bytes: z.number().int().positive(),
          }),
        )
        .min(2)
        .max(12),
    }),
  })
  .refine(
    (v) =>
      v.requestId === 'reference-window:' + v.id &&
      v.sourceVersion === v.sample.sourceSha256 &&
      v.sample.frames.length <= v.sample.window.frameCount &&
      v.sample.frames.every(
        (f, i) =>
          f.seconds >= v.sample.window.startSeconds &&
          f.seconds <= v.sample.window.startSeconds + v.sample.window.durationSeconds &&
          (!i || f.seconds > v.sample.frames[i - 1].seconds),
      ),
  );
export type ReferenceWindowIntent = z.infer<typeof referenceWindowIntentSchema>;
const legacyReferenceAudioSampleSchema = z
  .object({
    pipelineVersion: z.literal('reference-audio-window-v1'),
    sourceSha256: sha,
    decoderSha256: sha,
    window: audioObservationWindowSchema,
    audio: z.object({
      id: z.literal('reference-audio'),
      offsetSeconds: z.number().nonnegative().max(1800),
      durationSeconds: z
        .number()
        .positive()
        .max(12 + 1 / 24000),
      sha256: sha,
      bytes: z.number().int().min(46).max(1_800_000),
      sampleRate: z.literal(24000),
      channels: z.literal(1),
      frameCount: z.number().int().positive(),
      rms: z.number().min(0).max(1),
      peak: z.number().min(0).max(1),
      silent: z.boolean(),
    }),
  })
  .refine(
    ({ audio, window }) =>
      audio.durationSeconds === audio.frameCount / audio.sampleRate &&
      audio.offsetSeconds >= window.startSeconds &&
      audio.offsetSeconds + audio.durationSeconds <=
        window.startSeconds + window.durationSeconds + 1 / audio.sampleRate &&
      audio.rms <= audio.peak &&
      audio.silent === (audio.peak === 0),
  );
export const referenceAudioSampleSchema = z.union([
  legacyReferenceAudioSampleSchema, referenceAudioMappedWindowSchema,
]);
const referenceAudioWindowIntentSchema = windowIntent
  .extend({ purpose: z.literal('audio'), sample: referenceAudioSampleSchema })
  .refine((v) => v.requestId === 'reference-window:' + v.id && v.sourceVersion === v.sample.sourceSha256);
export const playtestAudioReferenceBindingSchema = z
  .object({ referenceId: z.uuid(), sample: referenceAudioSampleSchema })
  .strict();
export type PlaytestAudioReferenceBinding = z.infer<typeof playtestAudioReferenceBindingSchema>;

type AudioManifestBinding = Pick<
  z.infer<typeof referenceAudioSampleSchema>['audio'],
  'sha256' | 'bytes' | 'offsetSeconds' | 'durationSeconds'
> & { id: string; clock?: AudioFrameOrderClock };
export function referenceAudioManifest(sample: z.infer<typeof referenceAudioSampleSchema>) {
  return { ...sample.audio, ...(sample.pipelineVersion !== 'reference-audio-window-v1'
    ? { clock: referenceAudioWindowClock(sample) } : {}) };
}
export function matchesPerceptionAudioManifest(
  manifest: PerceptionJob['inputManifest'] | undefined,
  expected: readonly AudioManifestBinding[],
) {
  return (
    manifest?.length === expected.length &&
    expected.every((clip, index) => {
      const item = manifest[index];
      return (
        item?.kind === 'audio' &&
        item.id === clip.id &&
        item.sha256 === clip.sha256 &&
        item.bytes === clip.bytes &&
        item.seconds === clip.offsetSeconds &&
        item.durationSeconds === clip.durationSeconds &&
        JSON.stringify(item.clock) === JSON.stringify(clip.clock)
      );
    })
  );
}
export const referenceWindowObservationIntentSchema = z.union([
  referenceWindowIntentSchema,
  referenceAudioWindowIntentSchema,
]);
export type ReferenceWindowObservationIntent = z.infer<
  typeof referenceWindowObservationIntentSchema
>;

/** Host reads known decoded windows for a selected original. This neither
 * submits perception nor treats an unfinished job as an observation. */
export function referenceVisionWindowIntents(
  store: Pick<Store, 'list'>,
  owner: string,
  reference: ReferenceMedia,
) {
  if (reference.status !== 'ready') return [];
  return store.list('reference-window-observation-intent', owner).flatMap((row) => {
    const saved = referenceWindowIntentSchema.safeParse(row);
    if (!saved.success) return [];
    const intent = saved.data;
    if (
      intent.ownerId !== owner ||
      intent.projectId !== reference.projectId ||
      intent.referenceId !== reference.id ||
      intent.sourceVersion !== reference.sha256 ||
      intent.sample.width !== reference.width ||
      intent.sample.height !== reference.height ||
      !intent.jobId
    ) return [];
    return [intent];
  }).toSorted((a, b) => a.id.localeCompare(b.id));
}

/** Original audio windows are selected independently from sampled pictures.
 * This reads known intent identities and cannot submit or retry a provider job. */
export function referenceAudioWindowIntents(
  store: Pick<Store, 'list'>,
  owner: string,
  reference: ReferenceMedia,
) {
  if (reference.status !== 'ready') return [];
  return store.list('reference-window-observation-intent', owner).flatMap((row) => {
    const saved = referenceAudioWindowIntentSchema.safeParse(row);
    if (!saved.success) return [];
    const intent = saved.data;
    if (
      intent.ownerId !== owner ||
      intent.projectId !== reference.projectId ||
      intent.referenceId !== reference.id ||
      intent.sourceVersion !== reference.sha256 ||
      !intent.jobId
    ) return [];
    return [intent];
  }).toSorted((a, b) => a.id.localeCompare(b.id));
}

/** The authenticated domain adapter fetches every known modality receipt once.
 * Pending/failed receipts are subsequently excluded from the frozen evidence. */
export function gameContractReferenceAnalysisIds(
  store: Pick<Store, 'list'>,
  owner: string,
  reference: ReferenceMedia,
) {
  return [...new Set([
    ...(reference.analyses || []).map((analysis) => analysis.jobId),
    ...referenceVisionWindowIntents(store, owner, reference).map((intent) => intent.jobId!),
    ...referenceAudioWindowIntents(store, owner, reference).map((intent) => intent.jobId!),
    ...referenceVideoObservationIntents(store, owner, reference).map((intent) => intent.jobId!),
  ])].sort();
}

/** Select a persisted decoded frame, never a model-supplied seek or file path.
 * Windows may be reused by collaborators that explicitly selected the same
 * original in the same project. A vision verdict is not needed to export pixels. */
export function readReferenceWindowFrame(
  store: Pick<Store, 'get'>,
  owner: string,
  reference: ReferenceMedia,
  windowIntentId: string,
  frameId: string,
) {
  if (!/^[a-f0-9]{64}$/.test(windowIntentId) || !/^frame-(?:[0-9]|1[01])$/.test(frameId)) return;
  const parsed = referenceWindowIntentSchema.safeParse(
    store.get('reference-window-observation-intent', windowIntentId, owner),
  );
  if (!parsed.success) return;
  const intent = parsed.data;
  if (
    intent.id !== windowIntentId ||
    intent.ownerId !== owner ||
    intent.projectId !== reference.projectId ||
    intent.referenceId !== reference.id ||
    reference.status !== 'ready' ||
    intent.sourceVersion !== reference.sha256 ||
    intent.sample.width !== reference.width ||
    intent.sample.height !== reference.height
  )
    return;
  const frame = intent.sample.frames[Number(frameId.slice(6))];
  if (!frame) return;
  return {
    frame: { id: frameId, seconds: frame.seconds, sha256: frame.sha256, bytes: frame.bytes },
    window: {
      intentId: windowIntentId,
      sampleSha256: createHash('sha256').update(JSON.stringify(intent.sample)).digest('hex'),
      sampleCrop: intent.sample.window.crop || null,
    },
  };
}

export function matchesReferenceWindowReceipt(
  job: Pick<
    PerceptionJob,
    | 'id'
    | 'projectId'
    | 'sessionId'
    | 'runId'
    | 'requestId'
    | 'purpose'
    | 'sourceVersion'
    | 'referenceVersion'
  > & { inputManifest?: PerceptionJob['inputManifest'] },
  intent: ReferenceWindowObservationIntent,
) {
  if (
    !z.uuid().safeParse(job.id).success ||
    (intent.jobId && job.id !== intent.jobId) ||
    job.projectId !== intent.projectId ||
    job.sessionId !== intent.sessionId ||
    job.runId !== intent.runId ||
    job.requestId !== intent.requestId ||
    job.purpose !== intent.purpose ||
    job.sourceVersion !== intent.sourceVersion ||
    job.referenceVersion !== undefined
  )
    return false;
  if (intent.purpose === 'audio') {
    return matchesPerceptionAudioManifest(job.inputManifest, [referenceAudioManifest(intent.sample)]);
  }
  return (
    job.inputManifest?.length === intent.sample.frames.length &&
    intent.sample.frames.every((f, i) => {
      const actual = job.inputManifest?.[i];
      return (
        actual?.kind === 'image' &&
        actual.id === 'reference-motion-' + i &&
        actual.seconds === f.seconds &&
        actual.sha256 === f.sha256 &&
        actual.bytes === f.bytes
      );
    })
  );
}

/** Resolve the model-facing evidence label against the authenticated job and
 * the saved original. An evidence label alone is not a unique frame address. */
export function referenceFrameFromEvidence(
  store: Pick<Store, 'get'>,
  owner: string,
  reference: ReferenceMedia,
  job: Pick<
    PerceptionJob,
    | 'id'
    | 'projectId'
    | 'sessionId'
    | 'runId'
    | 'requestId'
    | 'purpose'
    | 'sourceVersion'
    | 'referenceVersion'
    | 'assetPromptReview'
    | 'inputManifest'
  >,
  evidenceId: string,
) {
  if (
    reference.status !== 'ready' ||
    job.projectId !== reference.projectId ||
    job.purpose !== 'vision' ||
    job.sourceVersion !== reference.sha256 ||
    job.referenceVersion !== undefined ||
    job.assetPromptReview !== undefined ||
    !Array.isArray(job.inputManifest)
  )
    return;
  const index = job.inputManifest.findIndex(
    (frame) => frame.kind === 'image' && frame.id === evidenceId,
  );
  if (index < 0) return;
  const windowIntentId = /^reference-window:([a-f0-9]{64})$/u.exec(job.requestId)?.[1];
  if (windowIntentId) {
    const saved = referenceWindowIntentSchema.safeParse(
      store.get('reference-window-observation-intent', windowIntentId, owner),
    );
    const frameId = 'frame-' + index;
    if (
      saved.success &&
      saved.data.ownerId === owner &&
      saved.data.referenceId === reference.id &&
      matchesReferenceWindowReceipt(job, saved.data) &&
      readReferenceWindowFrame(store, owner, reference, windowIntentId, frameId)
    )
      return { frameId, windowIntentId };
    return;
  }
  if (
    job.requestId !== 'reference:' + reference.id + ':vision' ||
    !reference.analyses?.some(
      (analysis) => analysis.purpose === 'vision' && analysis.jobId === job.id,
    ) ||
    job.inputManifest.length !== reference.frames.length
  )
    return;
  if (
    reference.frames.every((frame, i) => {
      const actual = job.inputManifest[i];
      return (
        actual?.kind === 'image' &&
        actual.id === 'reference-' + frame.id &&
        actual.seconds === frame.seconds &&
        actual.bytes === frame.bytes &&
        actual.sha256 === frame.sha256
      );
    })
  )
    return { frameId: reference.frames[index].id };
}
