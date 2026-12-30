import type { WorkMode } from './types.ts';
import { isGameExpertTeam, type ExpertTeamId } from './expert-teams.ts';
import { generalRequestWorkMode } from './general-request-mode.ts';
import { gameRequestWorkMode, automaticGameGoalOptions } from './game-request-mode.ts';

/** One admission decision for the composer and the local runtime. Domain rules
 * can admit additional objectives. They cannot promote ordinary deliverables to
 * engine verification or override an explicit mode. */
export function agentRequestMode(input: {
  prompt: string;
  access: 'read' | 'write';
  workMode?: WorkMode;
  team: ExpertTeamId | null;
  automatic?: boolean;
  continuous?: boolean;
  playtest?: boolean;
  generalAutomatic?: boolean;
}): {
  mode: WorkMode;
  automaticGoal?: typeof automaticGameGoalOptions | { evidencePolicy: 'artifact' };
} {
  if (input.workMode || input.automatic === false) return { mode: input.workMode ?? 'act' };
  if (isGameExpertTeam(input.team) && gameRequestWorkMode(input) === 'goal')
    return { mode: 'goal', automaticGoal: automaticGameGoalOptions };
  if (input.generalAutomatic !== false && generalRequestWorkMode(input) === 'goal')
    return { mode: 'goal', automaticGoal: { evidencePolicy: 'artifact' } };
  return { mode: 'act' };
}
