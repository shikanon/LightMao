import type { AgentGoal, Run, ChatMessage } from '../../packages/shared/types.ts';
import type { GoalReviewIntent, GoalReviewResult } from '../../packages/shared/goal-supervision.ts';
import { goalDigest } from './long-horizon.ts';
import {
  parseGoalReviewInput,
  parseGoalReviewResult,
  reviewHash,
  GOAL_REVIEW_LIMITS,
} from './goal-supervisor-protocol.ts';
import {
  assessSettledGoalReviewBlockingBasis,
  type MainExecutionAuthority,
} from './goal-review-host.ts';
import { nativeGoalReviewProjection } from './goal-review-application.ts';
import type { ReviewInputArchive, ReviewResponseArchive } from './review-protocol-recovery.ts';

type Owned<T> = { owner: string; value: T };
export type SettledNeedsUserReviewRecord = {
  id: string;
  goalId: string;
  intentHash: string;
  outcome: 'completed' | 'failed' | 'unknown';
  result: GoalReviewResult;
  usage: { outputTokens: number };
  applied: boolean;
  appliedRevision?: number;
  hostAdoptionId?: string;
  executionResult?: GoalReviewResult;
  sha256: string;
};
export interface SettledGoalReviewNeedsUserAuditOptions {
  owner: string;
  goal: AgentGoal;
  intent: Owned<GoalReviewIntent>;
  record: Owned<SettledNeedsUserReviewRecord>;
  input: Owned<ReviewInputArchive>;
  response: Owned<ReviewResponseArchive>;
  run: Owned<Run>;
  currentPlanRevision?: number;
  pendingReviewIds: readonly string[];
  authority: MainExecutionAuthority;
  userMessages?: readonly Pick<ChatMessage, 'role' | 'text' | 'origin'>[];
  now?: number;
}
const sealed = (value: { sha256: string }) => {
  const { sha256, ...body } = value;
  return sha256 === goalDigest(body);
};
const same = (a: unknown, b: unknown) => goalDigest(a) === goalDigest(b);

/** A readonly audit of an already blocked native decision. It never constructs
 * a hypothetical reviewing Goal, revisits settlement, grants a permission or
 * executes a resume. A caller still needs its separate explicit control proof. */
export function auditSettledGoalReviewNeedsUser(o: SettledGoalReviewNeedsUserAuditOptions) {
  const reject = (reason: string) => ({ eligibleProof: false as const, reason });
  try {
    const g = o.goal,
      i = o.intent.value,
      record = o.record.value,
      input = o.input.value,
      response = o.response.value,
      run = o.run.value;
    if ([o.intent, o.record, o.input, o.response, o.run].some((row) => row.owner !== o.owner))
      return reject('owner_scope_mismatch');
    if (
      !sealed(i) ||
      !sealed(record) ||
      g.status !== 'blocked' ||
      g.currentRunId ||
      g.supervision?.status !== 'needs_user' ||
      g.supervision.currentReviewId ||
      g.supervision.candidate ||
      i.candidateId ||
      o.pendingReviewIds.length ||
      record.id !== i.id ||
      record.goalId !== g.id ||
      record.intentHash !== i.sha256 ||
      record.outcome !== 'completed' ||
      !record.applied ||
      record.appliedRevision !== g.revision ||
      record.hostAdoptionId ||
      record.executionResult ||
      record.result.action !== 'needs_user' ||
      record.usage.outputTokens > i.maxOutputTokens ||
      g.supervision.lastReview?.id !== i.id ||
      g.supervision.lastReview.outcome !== 'completed' ||
      i.goalId !== g.id ||
      i.projectId !== g.projectId ||
      i.sessionId !== g.sessionId ||
      i.goalRevision + 1 !== g.revision ||
      i.contractHash !== g.contractHash ||
      i.contractVersion !== (g.contractVersion || 1) ||
      i.sourceRunId !== g.lastRunId ||
      i.sourceVersion !== g.runtime?.sourceVersion ||
      i.environmentVersion !== g.runtime?.environmentVersion ||
      !/^[a-f0-9]{64}$/.test(i.sourceVersion || '') ||
      !/^[a-f0-9]{64}$/.test(i.environmentVersion || '') ||
      i.planRevision !== o.currentPlanRevision ||
      input.id !== i.id ||
      response.id !== i.id ||
      input.goalId !== g.id ||
      response.goalId !== g.id ||
      input.projectId !== g.projectId ||
      input.sessionId !== g.sessionId ||
      input.runId !== i.sourceRunId ||
      response.runId !== i.sourceRunId ||
      input.contractHash !== g.contractHash ||
      input.sourceVersion !== i.sourceVersion ||
      input.environmentVersion !== i.environmentVersion ||
      run.id !== i.sourceRunId ||
      run.goalId !== g.id ||
      run.projectId !== g.projectId ||
      run.sessionId !== g.sessionId ||
      !['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status) ||
      !run.endedAt ||
      input.bytes !== Buffer.byteLength(input.text) ||
      response.bytes !== Buffer.byteLength(response.text) ||
      input.bytes > GOAL_REVIEW_LIMITS.inputBytes ||
      response.bytes > GOAL_REVIEW_LIMITS.responseBytes ||
      input.sha256 !== reviewHash(input.text) ||
      response.sha256 !== reviewHash(response.text)
    )
      return reject('settled_native_chain_or_phase_mismatch');
    const snapshot = parseGoalReviewInput(JSON.parse(input.text)),
      native = parseGoalReviewResult(response.text, snapshot),
      projection = nativeGoalReviewProjection(native);
    const { id: _id, at: _at, outcome: _outcome, ...last } = g.supervision.lastReview;
    if (
      native.action !== 'needs_user' ||
      !same(projection, record.result) ||
      !same(last, projection)
    )
      return reject('native_projection_or_question_changed');
    const assessment = assessSettledGoalReviewBlockingBasis({
      input: snapshot,
      result: native,
      goal: g,
      authority: o.authority,
      userMessages: o.userMessages,
      now: o.now,
    });
    if (!assessment.canAdopt) return reject(assessment.reason);
    const body = {
      kind: 'settled_unsupported_needs_user_audit' as const,
      goalId: g.id,
      sessionId: g.sessionId,
      projectId: g.projectId,
      reviewId: i.id,
      expectedRevision: g.revision,
      contractHash: g.contractHash!,
      sourceRunId: i.sourceRunId,
      sourceVersion: i.sourceVersion!,
      environmentVersion: i.environmentVersion!,
      goalValueHash: goalDigest(g),
      intentHash: i.sha256,
      settledRecordHash: record.sha256,
      inputArchiveSha256: input.sha256,
      responseArchiveSha256: response.sha256,
      authorityHash: goalDigest(o.authority),
      assessmentReason: assessment.reason,
      sourceAction: 'needs_user' as const,
      proposedExecutionAction: 'change_strategy' as const,
      nativeResultChanged: false as const,
      executesResume: false as const,
      grantsNewPermission: false as const,
      grantsAcceptance: false as const,
    };
    return { eligibleProof: true as const, ...body, sha256: goalDigest(body) };
  } catch {
    return reject('invalid_or_incomplete_settled_audit');
  }
}
