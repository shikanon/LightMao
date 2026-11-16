import { z } from 'zod';
import type { GoalVideoReadCoverage } from '../../packages/shared/long-horizon.ts';

export const videoFrameReadSchema = z.object({
  kind: z.literal('video-observation-read'), jobId: z.uuid(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  frameSeconds: z.array(z.number().finite().min(0).max(86400)).min(1).max(32),
}).strict().refine(p => p.frameSeconds.every((t, i) => !i || t > p.frameSeconds[i - 1]));

/** Source bytes and original frame PTS identify a read, independent of job,
 * question, window encoding, pagination and model wording. No acceptance. */
export function mergeVideoFrameCoverage(previous: GoalVideoReadCoverage[], raw: unknown) {
  const page = videoFrameReadSchema.parse(raw);
  const coverage = previous.map(p => ({ ...p, frameSeconds: [...p.frameSeconds] }));
  let entry = coverage.find(p => p.sourceSha256 === page.sourceSha256);
  if (!entry) { entry = { sourceSha256: page.sourceSha256, frameSeconds: [] }; coverage.push(entry); }
  let newFrames = 0;
  for (const t of page.frameSeconds) if (!entry.frameSeconds.some(prior => Math.abs(prior - t) < 1e-9)) {
    entry.frameSeconds.push(t); newFrames++;
  }
  entry.frameSeconds.sort((a, b) => a - b);
  return { coverage, newFrames };
}
