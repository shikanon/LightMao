import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { AgentGoal } from '../../packages/shared/types.ts';

export const nonblank = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S' });
export const planId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,60}$' });
export const digestField = Type.String({ pattern: '^[a-f0-9]{64}$' });

/** A complete action needs a matching target. General file actions may
 * default the evidence address. A text-only resend can omit all three. */
export function planStepRules(gameTeam: boolean) {
  const target = (...required: string[]) => ({ properties: { target: { required } } });
  return {
    additionalProperties: false,
    if: { required: ['action'] },
    then: {
      required: ['target'],
      properties: { status: { enum: ['pending', 'in_progress', 'completed'] } },
      ...(gameTeam
        ? {
            allOf: [{
              if: { properties: { action: { enum: ['read', 'edit', 'create'] } } },
              else: { required: ['expectedEvidence'] },
            }],
            if: { properties: { action: { enum: ['playtest', 'validate'] } } },
            then: target('engine'),
            else: {
              if: { properties: { action: { enum: ['assess', 'observe'] } } },
              then: target('kind', 'scope'),
              else: target('path'),
            },
          }
        : {}),
    },
    else: {
      properties: { target: false, expectedEvidence: false, dependsOn: { maxItems: 0 } },
      ...(gameTeam
        ? {
            if: { required: ['editTarget'] },
            then: { properties: { status: { enum: ['pending', 'in_progress'] } } },
          }
        : {}),
    },
  };
}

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
