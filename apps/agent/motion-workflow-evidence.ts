import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { GoalEvidence, PlaytestJob } from '../../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../../packages/shared/perception.ts';
import {
  videoMotionAssessmentSchema, videoMotionReviewResultSchema, normalizeVideoMotionResult,
} from '../../packages/shared/video-motion-review.ts';
import {
  videoObservationIntentSchema, matchesVideoObservationReceipt, type VideoObservationIntent,
} from './video-observation.ts';
import { goalDigest } from './long-horizon.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const fail = (message: string): never => { throw Object.assign(Error(message), { statusCode: 409 }); };
export interface MotionWorkflowEvidenceHost {
  store: Pick<Store, 'list' | 'get'>;
  ownerId: string; projectId: string; sessionId: string; eligibleRunIds: ReadonlySet<string>;
  phaseOnly: boolean; goalId?: string;
  runGoal: (id: string) => string | undefined;
  reference: (id: string) => ReferenceMedia;
  playtest: (id: string) => PlaytestJob;
  /** Must recheck actual parent and both sealed windows around the original GET. */
  readOriginal: (intent: VideoObservationIntent) => Promise<{ intent: VideoObservationIntent; job: PerceptionJob }>;
  verifyVersion: (playtestId: string) => Promise<void>;
  producedAfterAmendment: (at: string | undefined) => void;
}

/** Diagnostic or quality-gated phase evidence. No recapture, model dispatch,
 * full-action acceptance or global progress is authorized by this verifier. */
export async function verifyMotionWorkflowEvidence(host: MotionWorkflowEvidenceHost, ref: string): Promise<GoalEvidence> {
  if (!host.phaseOnly) fail('局部动作评审仅用于阶段校准，不能作为全游戏完成证据');
  const candidates = host.store.list('video-observation-intent', host.ownerId).flatMap(row => {
    const parsed = videoObservationIntentSchema.safeParse(row);
    return parsed.success && parsed.data.jobId === ref ? [parsed.data] : [];
  });
  if (candidates.length !== 1) fail('缺少唯一的原双视频动作提交意图');
  const intent = candidates[0], context = intent.videoMotionReview;
  if (intent.videoReview !== 'motion' || !context || intent.ownerId !== host.ownerId ||
    intent.mode !== 'playtest' || intent.projectId !== host.projectId || intent.sessionId !== host.sessionId ||
    !host.eligibleRunIds.has(intent.runId))
    fail('普通视频观察、其他会话或其他项目不能替代原动作评审');
  const before = () => goalDigest({
    intent: host.store.get('video-observation-intent', intent.id, host.ownerId),
    playtest: host.playtest(context!.playtestId), reference: host.reference(context!.referenceId),
  });
  const baseline = before(), actual = host.playtest(context!.playtestId), reference = host.reference(context!.referenceId);
  if (actual.projectId !== host.projectId || actual.sessionId !== host.sessionId ||
    actual.sourceSha256 !== context!.sourceVersion || !actual.runId || !host.eligibleRunIds.has(actual.runId) ||
    !actual.endedAt || !['passed', 'failed'].includes(actual.status) ||
    reference.projectId !== host.projectId || reference.status !== 'ready' ||
    reference.sha256 !== context!.referenceVersion ||
    (host.goalId && [actual.runId, intent.runId].some(id => host.runGoal(id) !== host.goalId)))
    fail('原动作评审的试玩、参考、版本或 Goal 归属不符');
  host.producedAfterAmendment(actual.startedAt);
  const read = await host.readOriginal(intent), job = read.job;
  host.producedAfterAmendment(job.createdAt);
  if (goalDigest(read.intent) !== goalDigest(intent) || !matchesVideoObservationReceipt(job, intent) ||
    job.id !== ref || job.status !== 'completed' || !job.result ||
    !sha.safeParse(job.inputSha256).success || !sha.safeParse(job.outputSha256).success ||
    !job.runId || !host.eligibleRunIds.has(job.runId) ||
    (host.goalId && host.runGoal(job.runId) !== host.goalId))
    fail('原动作任务未完成、语境或原输入输出清单不符');
  const review = videoMotionReviewResultSchema.safeParse(job.result!.videoMotionReview);
  if (!review.success) fail('原动作任务缺少有效六维结论和相位依据');
  const canonical = review.data!;
  normalizeVideoMotionResult(canonical, intent.expectedManifest, []);
  // Durable API results already carry source-absolute coordinates. A phase
  // verifier must not silently repair or reinterpret an unnormalized receipt.
  if (goalDigest(canonical) !== goalDigest(job.result!.videoMotionReview))
    fail('原动作相位时间未按实际视频规范化，请回读原任务校准');
  const motion = videoMotionAssessmentSchema.parse({
    contextSha256: job.videoMotionReview!.contextSha256, playtestId: context!.playtestId,
    clipId: context!.clipId, parentManifestSha256: context!.parentManifestSha256,
    decision: canonical.decision, correspondence: canonical.correspondence.status,
    uncertaintiesCount: canonical.uncertainties.length,
    criteria: canonical.criteria.map(c => ({ criterion: c.criterion, status: c.status,
      actualVisiblePhases: c.actual.filter(s => s.visibility === 'visible').map(s => s.phase),
      referenceVisiblePhases: c.reference.filter(s => s.visibility === 'visible').map(s => s.phase) })),
  });
  await host.verifyVersion(actual.id);
  if (before() !== baseline) fail('动作阶段校准期间意图、试玩或参考变化，请回读原任务');
  return {
    kind: 'motion-assessment', ref, sha256: context!.sourceVersion,
    summary: `动作采样 ${canonical.decision}；六维原结论保留，不替代完整动作、音画同步或全游戏验收`,
    assessment: {
      scope: 'sampled-visible-phases-only', referenceId: reference.id, referenceVersion: reference.sha256,
      receiptSha256: goalDigest({ baseline, inputSha256: job.inputSha256, outputSha256: job.outputSha256,
        result: job.result, inputManifest: job.inputManifest }),
      motion, wholeGameVerified: false,
    },
  };
}
