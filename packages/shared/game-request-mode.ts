import type { WorkMode } from './types.ts';

/** Current user request only. Selects an existing lifecycle, without changing
 * permissions, references, budgets, acceptance or any prior Goal. */
export function gameRequestWorkMode(input: {
  prompt: string;
  workMode?: WorkMode;
  access: 'read' | 'write';
  playtest?: boolean;
}): WorkMode {
  return input.workMode ?? (input.access === 'write' && input.playtest ? 'goal' : 'act');
}

/** Matches the reference-game verifier's strict default. Explicit Goal settings
 * remain caller controlled. This grants no evidence or completion. */
export const automaticGameGoalOptions = {
  evidencePolicy: 'playtest',
  visualMinScore: 90,
} as const;
