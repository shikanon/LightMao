import { currentGoalPlan } from './goal-tracking.ts';
import { ZodError } from 'zod';
import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import type { GoalReviewIntent } from '../../packages/shared/goal-supervision.ts';
import { GoalReviewError } from './goal-supervisor.ts';
import {
  GOAL_REVIEW_LIMITS,
  GOAL_REVIEW_PROTOCOL,
  boundedReviewText,
  parseGoalReviewInput,
  parseGoalReviewResult,
  PrematureCompletionReview,
  reviewHash,
} from './goal-supervisor-protocol.ts';

export interface ReviewInputArchive {
  id: string;
  goalId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  contractHash: string;
  sourceVersion?: string;
  environmentVersion?: string;
  text: string;
  sha256: string;
  bytes: number;
}
export interface ReviewResponseArchive {
  id: string;
  goalId: string;
  runId: string;
  text: string;
  sha256: string;
  bytes: number;
}
export interface ReviewProtocolArchives {
  owner: string;
  goal: AgentGoal;
  intent: GoalReviewIntent;
  plan?: AgentPlan;
  /** Wrappers must come from owner-scoped Store reads, never model arguments. */
  input?: { owner: string; value: ReviewInputArchive };
  response?: { owner: string; value: ReviewResponseArchive };
}
type ProtocolFailure = {
  failure: 'syntax' | 'schema' | 'unsubmitted_candidate';
  inputHash: string;
  responseHash: string;
};

/** Mechanical archive/format check. This alone does not establish the outcome of
 * an invocation; Workflow also requires its immutable, applied failed receipt. */
export function inspectBoundReviewProtocolFailure(
  o: ReviewProtocolArchives,
  candidateFieldOnly = false,
): ProtocolFailure | undefined {
  try {
    const { goal: g, intent: i, plan: originalPlan } = o,
      plan = currentGoalPlan(g, originalPlan),
      input = o.input?.value,
      response = o.response?.value;
    if (!input || !response || o.input?.owner !== o.owner || o.response?.owner !== o.owner) return;
    const { sha256, ...unsigned } = i;
    if (
      (candidateFieldOnly
        ? !i.candidateId ||
          i.reason !== 'completion-candidate' ||
          i.candidateId !== g.supervision?.candidate?.id
        : i.candidateId || g.supervision?.candidate) ||
      reviewHash(JSON.stringify(unsigned)) !== sha256 ||
      i.goalId !== g.id ||
      i.sessionId !== g.sessionId ||
      i.projectId !== g.projectId ||
      i.contractHash !== g.contractHash ||
      i.contractVersion !== (g.contractVersion || 1) ||
      i.sourceRunId !== g.lastRunId ||
      i.sourceVersion !== g.runtime?.sourceVersion ||
      i.environmentVersion !== g.runtime?.environmentVersion ||
      i.planRevision !== originalPlan?.revision ||
      !i.sourceVersion ||
      !/^[a-f0-9]{64}$/.test(i.sourceVersion) ||
      !i.environmentVersion ||
      !/^[a-f0-9]{64}$/.test(i.environmentVersion) ||
      input.id !== i.id ||
      response.id !== i.id ||
      input.goalId !== g.id ||
      response.goalId !== g.id ||
      input.projectId !== g.projectId ||
      input.sessionId !== g.sessionId ||
      input.runId !== i.sourceRunId ||
      response.runId !== i.sourceRunId ||
      input.contractHash !== i.contractHash ||
      input.sourceVersion !== i.sourceVersion ||
      input.environmentVersion !== i.environmentVersion ||
      Buffer.byteLength(input.text) !== input.bytes ||
      Buffer.byteLength(response.text) !== response.bytes ||
      reviewHash(input.text) !== input.sha256 ||
      reviewHash(response.text) !== response.sha256
    )
      return;
    boundedReviewText(input.text, GOAL_REVIEW_LIMITS.inputBytes, 'Archived review input');
    boundedReviewText(response.text, GOAL_REVIEW_LIMITS.responseBytes, 'Archived review response');
    const snapshot = parseGoalReviewInput(JSON.parse(input.text));
    if (
      (candidateFieldOnly
        ? snapshot.candidate?.id !== i.candidateId ||
          snapshot.candidate?.sourceRunId !== i.sourceRunId
        : snapshot.candidate) ||
      reviewHash(JSON.stringify(snapshot)) !== input.sha256 ||
      snapshot.contract.goalId !== g.id ||
      snapshot.contract.objective !== g.objective ||
      snapshot.contract.contractHash !== g.contractHash ||
      snapshot.contract.contractVersion !== (g.contractVersion || 1) ||
      JSON.stringify(snapshot.contract.userConstraints) !==
        JSON.stringify((g.userConstraints || []).map((c) => c.text)) ||
      JSON.stringify(snapshot.contract.acceptanceAnchors) !==
        JSON.stringify(
          (g.acceptanceAnchors || []).map((a) => a.text + '；验收：' + a.acceptance),
        ) ||
      JSON.stringify(snapshot.plan) !==
        JSON.stringify(
          plan
            ? {
                objective: plan.objective,
                steps: plan.steps.map(({ id, text, status, acceptance }) => ({
                  id,
                  text,
                  status,
                  acceptance,
                })),
              }
            : undefined,
        )
    )
      return;
    try {
      parseGoalReviewResult(response.text, snapshot);
    } catch (error) {
      // A progress snapshot with verified host identity exposes no completion
      // action. Discard that response entirely. Never look up its guessed ID,
      // transfer it to a candidate, or retry a pending external operation.
      if (error instanceof PrematureCompletionReview && !candidateFieldOnly &&
          !snapshot.candidate && i.reason !== 'completion-candidate') {
        const host = snapshot.hostExecution;
        if (!host || host.projectId !== i.projectId || host.sessionId !== i.sessionId ||
            host.sourceRunId !== i.sourceRunId || host.pendingCapabilityRequests.length ||
            host.externalReceipts !== 'none' || host.externalOperations?.pending ||
            host.externalOperations?.unknown) return;
        return {
          failure: 'unsubmitted_candidate',
          inputHash: input.sha256,
          responseHash: response.sha256,
        };
      }
      if (candidateFieldOnly) {
        // A mismatched, null or stale ID is never a missing field. Retain
        // the rejected response verbatim. Only a new independent assessment
        // may issue a valid judgment on the still-bound candidate.
        if (!(error instanceof ZodError) || error.issues.length !== 1) return;
        const issue = error.issues[0];
        const raw = JSON.parse(response.text);
        const omittedId = raw?.action === 'completion_candidate' &&
          !Object.hasOwn(raw, 'candidateId') &&
          issue.message === 'completion_candidate requires candidateId';
        const omittedAssessment = issue.code === 'invalid_type' &&
          issue.path.length === 1 && issue.path[0] === 'completionAssessment' &&
          !Object.hasOwn(raw, 'completionAssessment') &&
          (raw.action === 'completion_candidate'
            ? raw.candidateId === i.candidateId
            : ['continue', 'change_strategy'].includes(raw.action) && !Object.hasOwn(raw, 'candidateId'));
        if (!omittedId && !omittedAssessment) return;
      }
      if (error instanceof SyntaxError || error instanceof ZodError)
        return {
          failure: error instanceof SyntaxError ? 'syntax' : 'schema',
          inputHash: input.sha256,
          responseHash: response.sha256,
        };
      // Candidate mismatch and byte/protocol transport errors are not syntax/schema failures.
    }
  } catch {
    /* Incomplete, foreign, stale or corrupted input cannot authorize recovery. */
  }
  return undefined;
}

/** A complete HTTP reply may be rejected as data without ending healthy work.
 * No bad response is repaired/adopted and no request is repeated here. */
export function classifyReviewProtocolFailure(
  o: ReviewProtocolArchives & { error: unknown },
  candidateFieldOnly = false,
) {
  if (
    !(o.error instanceof GoalReviewError) ||
    !['GOAL_REVIEW_WORKER_REJECTED', 'GOAL_REVIEW_PROTOCOL_INVALID'].includes(o.error.code) ||
    o.error.audit.protocolVersion !== GOAL_REVIEW_PROTOCOL ||
    o.error.audit.invokeStatus !== 'completed' ||
    o.error.audit.inputHash !== o.input?.value.sha256 ||
    o.error.audit.responseHash !== o.response?.value.sha256
  )
    return;
  const failure = inspectBoundReviewProtocolFailure(o, candidateFieldOnly);
  return failure ? { kind: 'known_protocol_failure' as const, ...failure } : undefined;
}
