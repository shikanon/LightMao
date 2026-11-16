import type { GoalReviewResult } from './goal-supervisor-protocol.ts';
import {
  GOAL_REVIEW_EXISTING_AUTHORITY_DIRECTIVE,
  type GoalReviewBlockingAssessment,
} from './goal-review-host.ts';

export type GoalReviewAdoption = {
  sourceAction: 'continue';
  executionAction: 'change_strategy';
  reason: 'loop_blocked_continue_with_new_attempts';
  attemptsCount: number;
};

export type GoalNeedsUserAdoption = {
  sourceAction: 'needs_user';
  executionAction: 'change_strategy';
  reason: 'unsupported_needs_user_basis';
  assessmentReason: string;
  attemptsCount: number;
  preservesNativeQuestion: true;
  directive: string;
};

/** No native output is edited here. Workflow must repeat the host assessment
 * against its owner-scoped archives in the same transaction as application. */
export function adoptGoalReviewNeedsUser(
  result: GoalReviewResult,
  assessment: GoalReviewBlockingAssessment,
): { executionAction: GoalReviewResult['action']; adoption?: GoalNeedsUserAdoption } {
  if (
    result.action === 'needs_user' &&
    assessment.status === 'unsupported' &&
    assessment.canAdopt &&
    result.newAttempts.length
  )
    return {
      executionAction: 'change_strategy',
      adoption: {
        sourceAction: 'needs_user',
        executionAction: 'change_strategy',
        reason: 'unsupported_needs_user_basis',
        assessmentReason: assessment.reason,
        attemptsCount: result.newAttempts.length,
        preservesNativeQuestion: true,
        directive: GOAL_REVIEW_EXISTING_AUTHORITY_DIRECTIVE,
      },
    };
  return { executionAction: result.action };
}

/** Call only after protocol/candidate validation, using the host's actual loop
 * state. The original result remains an immutable report; this is solely an
 * execution adapter. Workflow still checks ownership, freshness and settlement. */
export function adoptGoalReviewAttempts(
  result: GoalReviewResult,
  loopBlocked: boolean,
): { executionAction: GoalReviewResult['action']; adoption?: GoalReviewAdoption } {
  if (loopBlocked && result.action === 'continue' && result.newAttempts.length > 0)
    return {
      executionAction: 'change_strategy',
      adoption: {
        sourceAction: 'continue',
        executionAction: 'change_strategy',
        reason: 'loop_blocked_continue_with_new_attempts',
        attemptsCount: result.newAttempts.length,
      },
    };
  return { executionAction: result.action };
}
