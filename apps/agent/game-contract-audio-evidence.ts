import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { perceptionResult, type PerceptionJob, type ReferenceMedia } from '../../packages/shared/perception.ts';
import type { GameContractSource } from './game-contract-review-protocol.ts';
import {
  matchesPerceptionAudioManifest,
  matchesReferenceWindowReceipt,
  referenceAudioWindowIntents,
  referenceWindowObservationIntentSchema,
} from './reference-window-contract.ts';
import { referenceAudioManifest } from './reference-window-contract.ts';
import { audioFrameOrderClockSchema } from '../../packages/shared/audio-frame-order-clock.ts';
import { nativeAudioSelectionSchema, type AudioReferenceWindow } from '../../packages/shared/reference-audio-selection.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  return JSON.stringify(value);
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const hash = (value: unknown) => digest(canonical(value));
const source = <K extends 'audio' | 'audio-clip'>(kind: K) =>
  z.object({ kind: z.literal(kind), id: z.string().min(1).max(200), sha256: sha }).strict();
const analysisSchema = z.object({
  sourceRef: source('audio'), inputSha256: sha, sourceVersion: sha,
  backendOutputSha256: sha, resultSha256: sha,
  jobContext: z.object({
    projectId: z.string().min(1), sessionId: z.string().min(1),
    runId: z.string().min(1), requestId: z.string().min(1),
  }).strict(),
  coverage: z.literal('submitted-audio-clips-only'), grantsAcceptance: z.literal(false),
  clips: z.array(z.object({
    sourceRef: source('audio-clip'), evidenceId: z.string().min(1).max(80),
    offsetSeconds: z.number().finite().nonnegative(),
    durationSeconds: z.number().finite().positive().max(90),
    bytes: z.number().int().positive(),
    clock: audioFrameOrderClockSchema.optional(),
  }).strict()).min(1).max(2),
  window: z.object({
    intentId: sha, sampleSha256: sha,
    startSeconds: z.number().finite().nonnegative(),
    durationSeconds: z.number().finite().positive().max(12),
    native: nativeAudioSelectionSchema.optional(),
    audioAnalyzed: z.literal(true),
  }).strict().optional(),
  result: perceptionResult,
}).strict();
export type GameContractAudioAnalysis = z.infer<typeof analysisSchema>;
function windowTimes(window: AudioReferenceWindow) {
  return 'native' in window ? {
    startSeconds: window.native.startPtsSample / window.native.sampleRate,
    durationSeconds: (window.native.endPtsSample - window.native.startPtsSample) / window.native.sampleRate,
    native: window.native,
  } : { startSeconds: window.startSeconds, durationSeconds: window.durationSeconds };
}

/** Only authenticated completed original-reference jobs with exact submitted
 * clip identities become observations. No game output or fidelity is involved. */
export function snapshotGameContractAudioEvidence(
  store: Pick<Store, 'list'>,
  owner: string,
  media: ReferenceMedia,
  perceptions: readonly { ownerId: string; job: PerceptionJob }[],
) {
  const windows = referenceAudioWindowIntents(store, owner, media);
  const ids = [...new Set([
    ...(media.analyses || []).filter((item) => item.purpose === 'audio').map((item) => item.jobId),
    ...windows.map((intent) => intent.jobId!),
  ])].sort();
  return ids.flatMap((id): GameContractAudioAnalysis[] => {
    const rows = perceptions.filter((item) =>
      item.ownerId === owner && item.job.id === id && item.job.projectId === media.projectId);
    if (rows.length !== 1) return [];
    const job = rows[0].job, result = perceptionResult.safeParse(job.result);
    if (
      !z.uuid().safeParse(job.id).success ||
      job.status !== 'completed' || job.purpose !== 'audio' ||
      job.sourceVersion !== media.sha256 || job.referenceVersion !== undefined ||
      !sha.safeParse(job.inputSha256).success || !sha.safeParse(job.outputSha256).success ||
      !job.sessionId || !job.runId || !result.success || !result.data.observations.length
    ) return [];
    const window = windows.find((intent) =>
      intent.jobId === job.id && matchesReferenceWindowReceipt(job, intent));
    const overview = (media.analyses || []).some((item) =>
      item.purpose === 'audio' && item.jobId === id) &&
      job.requestId === `reference:${media.id}:audio` &&
      media.audios.length > 0 && matchesPerceptionAudioManifest(
        job.inputManifest, media.audios,
      );
    if ((!window && !overview) ||
      new Set(job.inputManifest.map((item) => item.id)).size !== job.inputManifest.length ||
      result.data.observations.some((item) =>
        !job.inputManifest.some((clip) => clip.kind === 'audio' && clip.id === item.evidenceId)))
      return [];
    const resultSha256 = hash(result.data);
    const saved = analysisSchema.safeParse({
      sourceRef: { kind: 'audio', id, sha256: resultSha256 },
      inputSha256: job.inputSha256, sourceVersion: job.sourceVersion,
      backendOutputSha256: job.outputSha256, resultSha256,
      jobContext: { projectId: job.projectId, sessionId: job.sessionId,
        runId: job.runId, requestId: job.requestId },
      coverage: 'submitted-audio-clips-only', grantsAcceptance: false,
      clips: job.inputManifest.map((clip) => ({
        sourceRef: { kind: 'audio-clip',
          id: `${media.id}/${window ? `window:${window.id}/` : ''}${clip.id}`, sha256: clip.sha256 },
        evidenceId: clip.id, bytes: clip.bytes, offsetSeconds: clip.seconds,
        durationSeconds: clip.durationSeconds,
        ...(clip.clock ? { clock: clip.clock } : {}),
      })),
      ...(window ? { window: {
        intentId: window.id, sampleSha256: digest(JSON.stringify(window.sample)),
        ...windowTimes(window.sample.window), audioAnalyzed: true,
      } } : {}),
      result: result.data,
    });
    return saved.success ? [saved.data] : [];
  });
}

/** Recheck frozen audio provenance for a provisional receipt. The original
 * input remains original: new jobs or parser rules never add audio to old views. */
export function verifyGameContractAudioEvidence(
  store: Pick<Store, 'get'>,
  context: { owner: string; projectId: string },
  reference: GameContractSource,
  raw: unknown,
): GameContractSource[] {
  const analysis = analysisSchema.parse(raw);
  if (
    analysis.sourceVersion !== reference.sha256 ||
    analysis.jobContext.projectId !== context.projectId ||
    analysis.resultSha256 !== hash(analysis.result) ||
    analysis.sourceRef.sha256 !== analysis.resultSha256 ||
    !analysis.result.observations.length
  ) throw Error('audio observation provenance');
  const manifest = analysis.clips.map((clip) => ({
    id: clip.evidenceId, kind: 'audio' as const, sha256: clip.sourceRef.sha256,
    bytes: clip.bytes, seconds: clip.offsetSeconds, durationSeconds: clip.durationSeconds,
    ...(clip.clock ? { clock: clip.clock } : {}),
  }));
  let prefix = `${reference.id}/`;
  if (analysis.window) {
    const intent = referenceWindowObservationIntentSchema.parse(store.get(
      'reference-window-observation-intent', analysis.window.intentId, context.owner,
    ));
    if (intent.purpose !== 'audio' ||
      intent.id !== analysis.window.intentId || intent.ownerId !== context.owner ||
      intent.referenceId !== reference.id || intent.sourceVersion !== reference.sha256 ||
      intent.jobId !== analysis.sourceRef.id ||
      digest(JSON.stringify(intent.sample)) !== analysis.window.sampleSha256 ||
      canonical(analysis.window) !== canonical({
        intentId: intent.id, sampleSha256: digest(JSON.stringify(intent.sample)),
        ...windowTimes(intent.sample.window), audioAnalyzed: true,
      }) ||
      !matchesReferenceWindowReceipt({
        id: analysis.sourceRef.id, ...analysis.jobContext,
        purpose: 'audio', sourceVersion: analysis.sourceVersion, inputManifest: manifest,
      }, intent)
      || JSON.stringify(manifest[0]?.clock) !== JSON.stringify(referenceAudioManifest(intent.sample).clock)
    ) throw Error('audio window provenance');
    prefix += `window:${intent.id}/`;
  } else {
    const media = store.get<ReferenceMedia & { ownerId: string }>(
      'reference-media', reference.id, context.owner,
    );
    if (!media || media.id !== reference.id || media.ownerId !== context.owner ||
      media.projectId !== context.projectId || media.status !== 'ready' ||
      media.sha256 !== reference.sha256 ||
      analysis.jobContext.requestId !== `reference:${reference.id}:audio` ||
      !media.analyses?.some((item) => item.purpose === 'audio' && item.jobId === analysis.sourceRef.id) ||
      !matchesPerceptionAudioManifest(manifest, media.audios))
      throw Error('audio overview provenance');
  }
  if (new Set(analysis.clips.map((clip) => clip.evidenceId)).size !== analysis.clips.length ||
    analysis.clips.some((clip) => clip.sourceRef.id !== prefix + clip.evidenceId) ||
    analysis.result.observations.some((item) =>
      !analysis.clips.some((clip) => clip.evidenceId === item.evidenceId)))
    throw Error('audio clip provenance');
  return [analysis.sourceRef, ...analysis.clips.map((clip) => clip.sourceRef)];
}
