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

/** Goal continuation text can be generic. Only use the active contract and its bound step. */
export function projectMemoryIntent(input: {
  prompt: string;
  goal?: AgentGoal;
  plan?: import('../../packages/shared/types.ts').AgentPlan;
}) {
  const { goal, plan } = input;
  if (!goal) return input.prompt;
  const current =
    plan && goal.contractHash && plan.goalId === goal.id && plan.contractHash === goal.contractHash
      ? (plan.steps.find((step) => step.status === 'in_progress') ??
        plan.steps.find((step) => step.status === 'pending'))
      : undefined;
  return [
    goal.objective.slice(0, 650),
    current?.text.slice(0, 200),
    current?.editTarget?.path,
    goal.runtime?.activeErrors.slice(-3).join(' ').slice(-350),
    goal.userConstraints
      ?.map((c) => c.text)
      .join(' ')
      .slice(-550),
    input.prompt.slice(0, 150),
  ]
    .filter(Boolean)
    .join('\n');
}
