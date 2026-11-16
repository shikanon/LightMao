import { createHash } from 'node:crypto';
import { z } from 'zod';
import { perceptionResult } from '../../packages/shared/perception.ts';
import type { GoalReferenceObservation } from '../../packages/shared/long-horizon.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const referenceObservationSchema = z
  .object({
    kind: z.literal('reference-perception'),
    ref: z.uuid(),
    purpose: z.enum(['vision', 'audio']),
    sourceSha256: sha,
    coverageSha256: sha,
    resultSha256: sha,
  })
  .strict();

/** Called only on an actual builtin tool result from the authenticated backend.
 * Coverage excludes request IDs, clocks, model prose and changed questions, so
 * resubmitting the same media cannot mint another investigation checkpoint. */
export function referenceInvestigation(
  name: string,
  args: unknown,
  raw: unknown,
  scope: {
    projectId: string;
    sessionId: string;
    runIds: ReadonlySet<string>;
    references: readonly { id: string; sha256: string; status: string }[];
  },
): GoalReferenceObservation | undefined {
  if (name !== 'get_perception_result') return;
  const request = z.object({ jobId: z.uuid() }).passthrough().safeParse(args);
  const parsed = z
    .object({
      id: z.uuid(),
      projectId: z.string(),
      sessionId: z.string(),
      runId: z.string(),
      status: z.literal('completed'),
      purpose: z.enum(['vision', 'audio']),
      sourceVersion: sha,
      outputSha256: sha,
      inputManifest: z
        .array(
          z
            .object({
              kind: z.enum(['image', 'audio']),
              sha256: sha,
              bytes: z.number().int().positive().safe(),
              seconds: z.number().finite().nonnegative(),
              durationSeconds: z.number().finite().positive().optional(),
            })
            .passthrough(),
        )
        .min(1)
        .max(256),
      result: perceptionResult,
      assetPromptReview: z.undefined().optional(),
    })
    .passthrough()
    .safeParse(raw);
  if (!request.success || !parsed.success) return;
  const job = parsed.data;
  if (
    job.id !== request.data.jobId ||
    job.projectId !== scope.projectId ||
    job.sessionId !== scope.sessionId ||
    !scope.runIds.has(job.runId) ||
    !scope.references.some((r) => r.status === 'ready' && r.sha256 === job.sourceVersion) ||
    job.inputManifest.some((f) => f.kind !== (job.purpose === 'audio' ? 'audio' : 'image'))
  )
    return;
  const coverage = job.inputManifest.map(({ kind, sha256, bytes, seconds, durationSeconds }) => ({
    kind,
    sha256,
    bytes,
    seconds,
    ...(durationSeconds === undefined ? {} : { durationSeconds }),
  }));
  coverage.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    kind: 'reference-perception',
    ref: job.id,
    purpose: job.purpose,
    sourceSha256: job.sourceVersion,
    coverageSha256: digest(coverage),
    resultSha256: digest(job.result),
  };
}
