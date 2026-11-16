import type { AgentGoal } from '../../packages/shared/types.ts';

/** Review suggestions are execution data, never a replacement for user authorization. */
export function capabilityIntent(input: {
  prompt: string;
  goal?: Pick<AgentGoal, 'objective' | 'userConstraints'>;
}) {
  return input.goal
    ? [input.goal.objective, ...(input.goal.userConstraints || []).map((c) => c.text)].join('\n')
    : input.prompt;
}
