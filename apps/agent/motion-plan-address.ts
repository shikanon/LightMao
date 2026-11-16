import type { Store } from '../../packages/shared/store.ts';
import type { PerceptionJob } from '../../packages/shared/perception.ts';
import { z } from 'zod';
import { goalDigest } from './long-horizon.ts';
import {
  videoObservationIntentSchema, matchesVideoObservationReceipt, type VideoObservationIntent,
} from './video-observation.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const motionPlanAddressSchema = z.object({
  protocol: z.literal('motion-plan-address-v1'), action: z.literal('assess'),
  target: z.object({
    kind: z.literal('motion'), scope: z.literal('phases'), sourceVersion: sha,
    referenceId: z.uuid(), referenceVersion: sha, motionContextSha256: sha,
  }).strict(),
  expectedEvidence: z.tuple([z.object({
    kind: z.literal('motion-assessment'), ref: z.uuid(),
  }).strict()]),
  read: z.object({
    tool: z.literal('get_perception_result'),
    parameters: z.object({ jobId: z.uuid() }).strict(),
  }).strict(),
  grantsAcceptance: z.literal(false),
}).strict();
export type MotionPlanAddress = z.infer<typeof motionPlanAddressSchema>;

/** A compact GET hint must agree with its job's version and context binding.
 * The host checks the full original intent before emitting it; this parser
 * grants neither source authority nor completion to a transported address. */
export function readMotionPlanAddress(raw: unknown, job: Pick<PerceptionJob,
  'id' | 'sourceVersion' | 'referenceVersion' | 'videoMotionReview'>): MotionPlanAddress | undefined {
  const parsed = motionPlanAddressSchema.safeParse(raw);
  if (!parsed.success || !job.videoMotionReview) return;
  const a = parsed.data;
  if (a.read.parameters.jobId !== job.id || a.expectedEvidence[0].ref !== job.id ||
    a.target.sourceVersion !== job.sourceVersion || a.target.referenceVersion !== job.referenceVersion ||
    a.target.motionContextSha256 !== job.videoMotionReview.contextSha256) return;
  return a;
}

/** A copyable address to an original diagnosis, never a completion receipt.
 * No phase match, current byte verification or quality gate is inferred. */
export function motionPlanAddress(raw: VideoObservationIntent): MotionPlanAddress | undefined {
  const parsed = videoObservationIntentSchema.safeParse(raw);
  if (!parsed.success) return;
  const i = parsed.data, c = i.videoMotionReview;
  if (i.videoReview !== 'motion' || !c || !i.jobId) return;
  return {
    protocol: 'motion-plan-address-v1' as const, action: 'assess' as const,
    target: {
      kind: 'motion' as const, scope: 'phases' as const, sourceVersion: c.sourceVersion,
      referenceId: c.referenceId, referenceVersion: c.referenceVersion,
      motionContextSha256: goalDigest(c),
    },
    expectedEvidence: [{ kind: 'motion-assessment', ref: i.jobId }],
    read: { tool: 'get_perception_result' as const, parameters: { jobId: i.jobId } },
    grantsAcceptance: false as const,
  };
}

/** Only attach local metadata to an authenticated original GET. This projects
 * saved records only; actual files and current source are rechecked by assess.
 * Duplicate or missing original intents remain unknown, with no new lookup. */
export function readMotionPlanMetadata(o: {
  store: Pick<Store, 'list'>; ownerId: string; projectId: string; sessionId: string;
  backendSha256: string; runIds: ReadonlySet<string>; referenceIds: ReadonlySet<string>;
  job: PerceptionJob;
}) {
  if (!o.job.videoMotionReview) return;
  const rows = o.store.list<VideoObservationIntent>('video-observation-intent', o.ownerId)
    .filter(row => row.jobId === o.job.id);
  if (rows.length !== 1) return;
  const parsed = videoObservationIntentSchema.safeParse(rows[0]);
  if (!parsed.success) return;
  const i = parsed.data;
  if (i.ownerId !== o.ownerId || i.projectId !== o.projectId || i.sessionId !== o.sessionId ||
    i.backendSha256 !== o.backendSha256 || !o.runIds.has(i.runId) ||
    !i.referenceId || !o.referenceIds.has(i.referenceId) || !matchesVideoObservationReceipt(o.job, i)) return;
  const address = motionPlanAddress(i);
  if (address) return { motionPlanAddress: address };
}
