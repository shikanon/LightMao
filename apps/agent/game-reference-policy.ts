import type { AgentGoal } from '../../packages/shared/types.ts';
import { gameRequirement, type GameTaskScopeInput } from '../../packages/shared/game-task-scope.ts';

type ReferenceScope = Partial<Pick<AgentGoal, 'objective' | 'userConstraints'>> &
  Pick<GameTaskScopeInput, 'constraints'>;

/** A fidelity declaration requires a real selected reference. Possessing a
 * recording alone does not turn inspiration into a matching requirement. */
export function gameReferenceRequired(
  goal: ReferenceScope | undefined,
  referenceIds: ReadonlySet<string>,
) {
  return !!goal && referenceIds.size > 0 && gameRequirement(goal, 'matchReference') === 'require';
}

/** Leave time to inspect the reference before reviewing a new fidelity task.
 * Existing supervision contracts retain their chosen interval. */
export function initialGoalReviewInterval(
  goal: ReferenceScope | undefined,
  referenceIds: ReadonlySet<string>,
) {
  return gameReferenceRequired(goal, referenceIds) ? 12 : 4;
}
