import { createHash } from 'node:crypto';

/** Data projection only. The caller supplies the current complete canonical
 * Goal field in durableGoal; stored plans and non-identical objectives stay exact. */
export function collaborationPlanContext<T extends { objective: string }>(
  plan: T,
  canonical?: { objective: string; goalId?: string; contractHash?: string },
) {
  if (!canonical || plan.objective !== canonical.objective) return plan;
  const { objective, ...fields } = plan;
  return {
    ...fields,
    objectiveRef: {
      section: 'durableGoal', field: 'objective',
      ...(canonical.goalId ? { goalId: canonical.goalId } : {}),
      ...(canonical.contractHash ? { contractHash: canonical.contractHash } : {}),
      sha256: createHash('sha256').update(objective).digest('hex'),
      bytes: Buffer.byteLength(objective), chars: objective.length,
      relation: 'exact-current-canonical-objective',
      grantsAcceptance: false,
    },
  };
}
