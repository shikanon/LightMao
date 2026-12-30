import type { TaskConstraint } from './task-requirements.ts';

/** The host binds each declaration to its source message. Free-form objectives,
 * generated plans and review scores never select a workflow on their own. */
export interface GameTaskScopeInput {
  objective?: string;
  userConstraints?: readonly string[];
  constraints?: readonly TaskConstraint[];
}

export function gameRequirement(
  input: Pick<GameTaskScopeInput, 'constraints'>,
  action: 'gameAssets' | 'gameMotion' | 'playtest' | 'matchReference' | 'collaborate',
) {
  return input.constraints?.findLast(rule => rule.action === action)?.value;
}

export function isGameAssetProductionTask(input: GameTaskScopeInput): boolean {
  return gameRequirement(input, 'gameAssets') === 'require';
}
