import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { perceptionResult, type PerceptionJob, type ReferenceMedia } from '../../packages/shared/perception.ts';
import { continuousVideoWindowSchema } from '../../packages/shared/video-evidence.ts';
import type { GameContractSource } from './game-contract-review-protocol.ts';
import {
  referenceVideoObservationIntents, matchesVideoObservationReceipt,
  videoObservationIntentSchema, videoManifestSchema,
} from './video-observation.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  return JSON.stringify(value);
}
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const source = <K extends 'vision' | 'video-clip'>(kind: K) =>
  z.object({ kind: z.literal(kind), id: z.string().min(1).max(200), sha256: sha }).strict();
const analysisSchema = z.object({
  sourceRef: source('vision'), inputSha256: sha, sourceVersion: sha,
  backendOutputSha256: sha, resultSha256: sha,
  jobContext: z.object({
    projectId: z.string().min(1), sessionId: z.string().min(1),
    runId: z.string().min(1), requestId: z.string().min(1),
  }).strict(),
  coverage: z.literal('bounded-video-model-samples'), audioAnalyzed: z.literal(false),
  grantsAcceptance: z.literal(false),
  clip: videoManifestSchema.omit({ id: true, kind: true, sha256: true }).extend({
    sourceRef: source('video-clip'), evidenceId: z.literal('reference-video'),
  }).strict(),
  window: continuousVideoWindowSchema.extend({
    intentId: sha, manifestSha256: sha,
  }).strict(),
  result: perceptionResult,
}).strict();
export type GameContractVideoAnalysis = z.infer<typeof analysisSchema>;

function hasBoundedSourceTimes(analysis: GameContractVideoAnalysis) {
  const clip = analysis.clip, end = clip.seconds + clip.durationSeconds;
  return clip.seconds >= analysis.window.startSeconds &&
    end <= analysis.window.startSeconds + analysis.window.durationSeconds + 0.0001 &&
    clip.video.modelSamplingFps === analysis.window.fps &&
    analysis.result.observations.length > 0 &&
    analysis.result.observations.every((item) =>
      item.evidenceId === clip.evidenceId && item.timeBasis === 'source-absolute' &&
      typeof item.startSeconds === 'number' && typeof item.endSeconds === 'number' &&
      item.startSeconds >= clip.seconds && item.endSeconds >= item.startSeconds &&
      item.endSeconds <= end);
}

/** The normal reference tool already authenticated and decoded these bytes.
 * Preserve that exact submitted clip, not fabricated individual still frames. */
export function snapshotGameContractVideoEvidence(
  store: Pick<Store, 'list'>, owner: string, media: ReferenceMedia,
  perceptions: readonly { ownerId: string; job: PerceptionJob }[],
): GameContractVideoAnalysis[] {
  const intents = referenceVideoObservationIntents(store, owner, media);
  return intents.flatMap((intent) => {
    const rows = perceptions.filter((row) =>
      row.ownerId === owner && row.job.id === intent.jobId && row.job.projectId === media.projectId);
    if (rows.length !== 1) return [];
    const job = rows[0].job, result = perceptionResult.safeParse(job.result);
    if (!z.uuid().safeParse(job.id).success || job.status !== 'completed' ||
      !matchesVideoObservationReceipt(job, intent) || !result.success ||
      !sha.safeParse(job.outputSha256).success) return [];
    const clip = intent.expectedManifest[0], resultSha256 = hash(result.data);
    const { id: _, kind: __, sha256: clipSha, ...metadata } = clip;
    const parsed = analysisSchema.safeParse({
      sourceRef: { kind: 'vision', id: job.id, sha256: resultSha256 },
      inputSha256: job.inputSha256, sourceVersion: job.sourceVersion,
      backendOutputSha256: job.outputSha256, resultSha256,
      jobContext: { projectId: job.projectId, sessionId: job.sessionId,
        runId: job.runId, requestId: job.requestId },
      coverage: 'bounded-video-model-samples', audioAnalyzed: false, grantsAcceptance: false,
      clip: { ...metadata, evidenceId: 'reference-video',
        sourceRef: { kind: 'video-clip', id: `${media.id}/video:${intent.id}/reference-video`, sha256: clipSha } },
      window: { ...intent.window, intentId: intent.id, manifestSha256: intent.windowManifestSha256 },
      result: result.data,
    });
    return parsed.success && hasBoundedSourceTimes(parsed.data) ? [parsed.data] : [];
  });
}

/** Frozen provisional review proof. No current observation is appended to an
 * old snapshot; only its original source intent and submitted manifest qualify. */
export function verifyGameContractVideoEvidence(
  store: Pick<Store, 'get'>, context: { owner: string; projectId: string },
  reference: GameContractSource, raw: unknown,
): GameContractSource[] {
  const analysis = analysisSchema.parse(raw);
  const intent = videoObservationIntentSchema.parse(store.get(
    'video-observation-intent', analysis.window.intentId, context.owner,
  ));
  const { evidenceId, sourceRef, ...metadata } = analysis.clip;
  const { intentId: _, manifestSha256, ...window } = analysis.window;
  const manifest = { id: evidenceId, kind: 'video' as const, sha256: sourceRef.sha256, ...metadata };
  if (intent.mode !== 'reference' || intent.ownerId !== context.owner ||
    intent.projectId !== context.projectId || intent.referenceId !== reference.id ||
    intent.sourceVersion !== reference.sha256 || intent.originalSha256 !== reference.sha256 ||
    analysis.sourceVersion !== reference.sha256 ||
    analysis.resultSha256 !== hash(analysis.result) ||
    analysis.sourceRef.sha256 !== analysis.resultSha256 ||
    manifestSha256 !== intent.windowManifestSha256 || canonical(window) !== canonical(intent.window) ||
    sourceRef.id !== `${reference.id}/video:${intent.id}/reference-video` ||
    !hasBoundedSourceTimes(analysis) ||
    !matchesVideoObservationReceipt({
      id: analysis.sourceRef.id, ...analysis.jobContext, purpose: 'vision',
      sourceVersion: analysis.sourceVersion, inputSha256: analysis.inputSha256,
      inputManifest: [manifest],
    }, intent))
    throw Error('video observation provenance');
  return [analysis.sourceRef, analysis.clip.sourceRef];
}
