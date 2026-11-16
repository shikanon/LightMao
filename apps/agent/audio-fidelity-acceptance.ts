import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { PlaytestJob, Run } from '../../packages/shared/types.ts';
import { perceptionResult, type ReferenceMedia } from '../../packages/shared/perception.ts';
import {
  audioFidelityReviewBindingSchema,
  audioFidelityReviewContextSchema,
  assertAudioFidelityManifest,
  assertAudioFidelityResult,
} from '../../packages/shared/audio-fidelity-review.ts';
import { playtestAudioReferenceBindingSchema } from './reference-window-contract.ts';
import { matchesPlaytestAudioWindowParent } from './playtest-audio-window.ts';
import { nativePlaytestAudioParentMatches } from './godot-playtest-media.ts';
import { audiovisualAudioParentMatches } from './playtest-video-audio.ts';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import { referenceAudioManifest } from './reference-window-contract.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const request = z.string().regex(/^playtest-audio-observation:[a-f0-9]{64}$/u);
const assessmentSchema = z.object({
  id: request,
  jobId: z.uuid(),
  projectId: z.uuid(),
  sessionId: z.uuid(),
  runId: z.string().min(1).max(160),
  playtestId: z.uuid(),
  clipId: z.enum(['audio-0', 'audio-1', 'audio-2']),
  referenceId: z.uuid(),
  sourceSha256: sha,
  referenceSha256: sha,
  inputSha256: sha,
  context: audioFidelityReviewContextSchema,
  createdAt: z.iso.datetime(),
}).strict();
const jobSchema = z.object({
  id: z.uuid(),
  requestId: request,
  projectId: z.uuid(),
  sessionId: z.uuid(),
  runId: z.string().min(1).max(160),
  purpose: z.literal('audio'),
  status: z.literal('completed'),
  model: z.string().min(1).max(128),
  createdAt: z.iso.datetime(),
  sourceVersion: sha,
  referenceVersion: sha,
  inputSha256: sha,
  outputSha256: sha,
  audioFidelityReview: audioFidelityReviewBindingSchema,
  inputManifest: z.array(z.object({
    id: z.enum(['actual-audio', 'reference-audio']),
    kind: z.literal('audio'),
    sha256: sha,
    bytes: z.number().int().positive(),
    seconds: z.number().finite().nonnegative(),
    durationSeconds: z.number().finite().positive(),
    clock: audioFrameOrderClockSchema.optional(),
  }).strict()).length(2),
  result: perceptionResult,
}).strip();

/** Read a dedicated native verdict through its original intent, assessment and
 * actual capture. An ordinary observation, tool wrapper or phase label cannot
 * create a verdict. This read neither submits perception nor changes receipts. */
export function readBoundAudioFidelityReview(
  store: Pick<Store, 'get'>,
  scope: { ownerId: string; projectId: string; sessionId: string; goalId?: string },
  candidate: unknown,
) {
  try {
    const job = jobSchema.parse(candidate);
    const receipt = assessmentSchema.parse(store.get('audio-assessment', job.requestId, scope.ownerId));
    const context = receipt.context;
    const intent = store.get<Record<string, any>>(
      'playtest-audio-observation-intent', job.requestId.split(':')[1], scope.ownerId,
    );
    const binding = playtestAudioReferenceBindingSchema.parse(intent?.reference);
    const originalContext = audioFidelityReviewContextSchema.parse(intent?.audioFidelityReview);
    const play = store.get<PlaytestJob>('playtest', receipt.playtestId, scope.ownerId);
    const reference = store.get<ReferenceMedia>('reference-media', receipt.referenceId, scope.ownerId);
    const sample = play?.engineJobId
      ? play.nativeMedia?.audioSamples.find(clip => clip.id === receipt.clipId)
      : play?.audioCapture?.samples.find((clip) => clip.id === receipt.clipId);
    if (!intent || !play || !reference || !sample) return;
    if (sample.provenance === 'godot-movie-writer-audio' &&
      !nativePlaytestAudioParentMatches(store, scope.ownerId, play, sample)) return;
    if (sample.provenance === 'host-webcontents-audio-capture' &&
      !audiovisualAudioParentMatches(play, sample)) return;
    const { manifestSha256, ...sampleBody } = sample;
    const selected = context.actualWindow;
    const actual = selected?.actual ?? sample;
    if (
      receipt.id !== job.requestId || receipt.jobId !== job.id ||
      receipt.projectId !== scope.projectId || receipt.sessionId !== scope.sessionId ||
      receipt.projectId !== job.projectId || receipt.sessionId !== job.sessionId ||
      receipt.runId !== job.runId || receipt.inputSha256 !== job.inputSha256 ||
      receipt.createdAt !== job.createdAt ||
      receipt.sourceSha256 !== job.sourceVersion || receipt.referenceSha256 !== job.referenceVersion ||
      context.projectId !== job.projectId || context.sessionId !== job.sessionId ||
      context.playtestId !== play.id || context.clipId !== sample.id ||
      context.referenceId !== reference.id || context.sourceVersion !== job.sourceVersion ||
      context.referenceVersion !== job.referenceVersion ||
      job.audioFidelityReview.contextSha256 !== hash(context) ||
      job.audioFidelityReview.version !== context.version || hash(originalContext) !== hash(context) ||
      intent.id !== job.requestId.split(':')[1] || intent.requestId !== job.requestId ||
      intent.ownerId !== scope.ownerId || intent.projectId !== job.projectId ||
      intent.sessionId !== job.sessionId || intent.runId !== job.runId || intent.jobId !== job.id ||
      intent.purpose !== 'audio' || intent.sourceVersion !== job.sourceVersion ||
      intent.referenceVersion !== job.referenceVersion || intent.sha256 !== actual.sha256 ||
      JSON.stringify(intent.actualAudioWindow) !== JSON.stringify(selected) ||
      (selected && !matchesPlaytestAudioWindowParent(sample, selected)) ||
      binding.referenceId !== reference.id || binding.sample.sourceSha256 !== reference.sha256 ||
      play.projectId !== job.projectId || play.sessionId !== job.sessionId ||
      play.sourceSha256 !== job.sourceVersion ||
      sample.playtestId !== play.id || sample.projectId !== job.projectId ||
      sample.sessionId !== job.sessionId || sample.sourceSha256 !== job.sourceVersion ||
      !['host-webcontents-audio-capture', 'godot-movie-writer-audio'].includes(sample.provenance) ||
      sample.acceptance !== false ||
      manifestSha256 !== hash(sampleBody) || context.manifestSha256 !== manifestSha256 ||
      reference.projectId !== job.projectId || reference.status !== 'ready' ||
      reference.sha256 !== job.referenceVersion ||
      context.actual.sha256 !== actual.sha256 || context.actual.bytes !== actual.bytes ||
      context.actual.offsetSeconds !== actual.offsetSeconds ||
      context.actual.durationSeconds !== actual.durationSeconds ||
      context.reference.sha256 !== binding.sample.audio.sha256 ||
      context.reference.bytes !== binding.sample.audio.bytes ||
      context.reference.offsetSeconds !== binding.sample.audio.offsetSeconds ||
      context.reference.durationSeconds !== binding.sample.audio.durationSeconds ||
      JSON.stringify(context.reference.clock) !== JSON.stringify(referenceAudioManifest(binding.sample).clock) ||
      JSON.stringify(intent.audio) !== JSON.stringify({
        id: 'actual-audio', sha256: actual.sha256, bytes: actual.bytes, mime: 'audio/wav',
        offsetSeconds: actual.offsetSeconds, durationSeconds: actual.durationSeconds,
        playtestId: play.id, clipId: sample.id, manifestSha256,
      }) ||
      !job.result.audioFidelityReview || job.result.audioFidelityReview.version !== context.version ||
      job.result.assetPromptReview || job.result.scores
    ) return;
    if (scope.goalId) {
      for (const runId of [play.runId, job.runId]) {
        const run = runId && store.get<Run>('run', runId, scope.ownerId);
        if (!run || run.id !== runId || run.projectId !== scope.projectId ||
          run.sessionId !== scope.sessionId || run.goalId !== scope.goalId) return;
      }
    }
    assertAudioFidelityManifest(context, job, job.inputManifest);
    assertAudioFidelityResult(job.result.audioFidelityReview, job.inputManifest);
    return { job, receipt, context, referenceBinding: binding, referenceWindow: binding.sample.window, verdict: job.result.audioFidelityReview, sample };
  } catch {
    return;
  }
}
