import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { AgentGoal } from '../../packages/shared/types.ts';

export const nonblank = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S' });
export const planId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,60}$' });
export const digestField = Type.String({ pattern: '^[a-f0-9]{64}$' });

export const planStepRules = {
  additionalProperties: false,
  // A report cannot attest to a verifiable action. Empty dependency
  // lists from older clients are normalized before the server parses it.
  if: { properties: { status: { const: 'reported' } }, required: ['status'] },
  then: {
    properties: {
      action: false,
      target: false,
      editTarget: false,
      expectedEvidence: false,
      dependsOn: { maxItems: 0 },
    },
  },
};

/** Called on tool creation and again after the host authenticates an in-run
 * amendment. Only project declarations, never add tools or fill in a hash. */
export function withWorkflowContract(tool: AgentTool, goal?: AgentGoal): AgentTool {
  if (
    !goal ||
    goal.status !== 'active' ||
    (goal.contractVersion ?? 1) <= 1 ||
    !goal.contractHash ||
    !['update_plan', 'complete_goal'].includes(tool.name)
  )
    return tool;
  const parameters = tool.parameters as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  return {
    ...tool,
    parameters: {
      ...parameters,
      properties: { ...parameters.properties, contractHash: Type.Literal(goal.contractHash) },
      required: [...new Set([...(parameters.required ?? []), 'contractHash'])],
    },
  };
}

export function requiredEvidence(policy: AgentGoal['evidencePolicy']) {
  if (policy === 'playtest') return ['playtest'];
  if (policy === 'runtime') return ['engine-job', 'playtest'];
  return [];
}
