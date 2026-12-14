import type { GoalEvidence } from './types.ts';

/** Tolerance for one bounded review response, never a Goal execution limit. */
export const GOAL_REVIEW_ATTEMPT_LIMIT = 8;

export interface GoalCreditState {
  status: 'unknown' | 'available' | 'exhausted';
  backend: string;
  requestId: string;
  observedAt: string;
  remaining?: number;
  reason?: string;
}

export type GoalReviewAction =
  'continue' | 'change_strategy' | 'completion_candidate' | 'needs_user';
export type GoalReviewReason = 'main-ended' | 'interval' | 'completion-candidate';
/** A reviewer claim. The host must authenticate the referenced authority or
 * user statement before it may become a reason to block execution. */
export type GoalReviewBlockingBasis =
  | { kind: 'permission'; requestId: string }
  | { kind: 'external_receipt'; status: 'pending' | 'unknown' }
  | { kind: 'exclusive_user_decision'; pointer: string; quote: string };
export interface GoalSupervisionConfig {
  intervalRounds?: number;
  maxReviews?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
}
export interface GoalReviewResult {
  /** Model assessment for subsequent turns. Historical reviews may have only a summary. */
  completionAssessment?: {
    status: 'not_ready' | 'candidate' | 'unknown';
    explanation: string;
    missingEvidence: string[];
  };
  action: GoalReviewAction;
  summary: string;
  alternatives?: string[];
  /** Only the exact independently reviewed candidate may proceed to trusted revalidation. */
  candidateId?: string;
  blockingBasis?: GoalReviewBlockingBasis;
}
export interface GoalReviewUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  durationMs?: number;
}
export interface GoalCompletionCandidate {
  id: string;
  sourceRunId: string;
  contractHash: string;
  sourceVersion?: string;
  environmentVersion?: string;
  createdAt: string;
}
export interface GoalSupervision {
  enabled: true;
  status: 'idle' | 'pending' | 'running' | 'ready' | 'unknown' | 'needs_user';
  intervalRounds: number;
  maxReviews: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
  reviewsStarted: number;
  reviewsCompleted: number;
  totalTokens: number;
  currentReviewId?: string;
  reviewStartedAt?: string;
  pendingReason?: GoalReviewReason;
  lastReviewedRunId?: string;
  candidate?: GoalCompletionCandidate;
  lastReview?: GoalReviewResult & {
    id: string;
    at: string;
    outcome: 'completed' | 'failed' | 'unknown';
  };
}
export interface GoalReviewIntent {
  id: string;
  goalId: string;
  sessionId: string;
  projectId: string;
  goalRevision: number;
  planRevision?: number;
  contractHash: string;
  contractVersion: number;
  sourceRunId: string;
  sourceVersion?: string;
  environmentVersion?: string;
  candidateId?: string;
  reason: GoalReviewReason;
  startedAt: string;
  deadlineAt: string;
  maxOutputTokens: number;
  sha256: string;
}
/** Supplied only by the host after it rechecks current source/runtime/quality evidence. */
export interface GoalCandidateValidation {
  contractHash: string;
  sourceRunId: string;
  sourceVersion?: string;
  environmentVersion?: string;
  evidence: GoalEvidence[];
}
/** The reviewer accepts only the main conversation; runtime, tool and child records are excluded. */
export interface GoalReviewInput {
  goalId: string;
  objective: string;
  contractHash: string;
  userConstraints: { text: string; at?: string }[];
  plan?: { objective: string; steps: { text: string; acceptance: string; status: string }[] };
  messages: { role: 'user' | 'assistant'; text: string; id?: string; at?: string }[];
  candidate?: Pick<GoalCompletionCandidate, 'id' | 'sourceRunId' | 'createdAt'>;
}
