import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import type { AgentGoal, PlanAction, PlanTarget } from '../../packages/shared/types.ts';
import { MAX_REQUEST_CHARS } from '../../packages/shared/task-requirements.ts';

export const nonblank = (maxLength: number) =>
  Type.String({ minLength: 1, maxLength, pattern: '\\S' });
export const planId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,60}$' });
export const digestField = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const planStepFields = (planning: boolean) => ({
  id: planId,
  text: nonblank(400),
  status: planning ? Type.Enum(['pending', 'in_progress'])
    : Type.Enum(['pending', 'in_progress', 'reported', 'completed']),
  acceptance: nonblank(600),
});

// Each structured action addresses exactly one family of targets. The same
// rules are applied to tool declarations and persisted plan input.
const files = { required: ['path'], forbidden: ['engine', 'kind', 'scope'] } as const;
const engine = { required: ['engine'], forbidden: ['path', 'kind', 'scope'] } as const;
const review = { required: ['kind', 'scope'], forbidden: ['path', 'engine'] } as const;
const targetGroups = {
  read: files, edit: files, create: files, assemble: files,
  playtest: engine, validate: engine, assess: review, observe: review,
} satisfies Record<PlanAction, { required: readonly (keyof PlanTarget)[]; forbidden: readonly (keyof PlanTarget)[] }>;

export function planTargetProblem(action: PlanAction, target: PlanTarget) {
  const group = targetGroups[action];
  const missing = group.required.filter(key => !target[key]);
  const extra = group.forbidden.filter(key => target[key] !== undefined);
  if (missing.length || extra.length)
    return `action 与 target 不匹配。${action} 须提供 ${group.required.join('、')}` +
      (extra.length ? `，请移除 ${extra.join('、')}` : '');
}

/** A complete action needs a matching target. General file actions may
 * default the evidence address. A text-only resend can omit all three. */
export function planStepRules(gameTeam: boolean) {
  const target = (group: typeof files | typeof engine | typeof review) => ({
    properties: { target: {
      required: [...group.required],
      properties: Object.fromEntries(group.forbidden.map(name => [name, false])),
    } },
  });
  const actions = (group: typeof files | typeof engine | typeof review) =>
    Object.entries(targetGroups).filter(([, value]) => value === group).map(([name]) => name);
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
            if: { properties: { action: { enum: actions(engine) } } },
            then: target(engine),
            else: {
              if: { properties: { action: { enum: actions(review) } } },
              then: target(review),
              else: target(files),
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

/** Only the model-facing outline is shortened. Pi still validates precise
 * structured calls, including calls from an existing plan, against the full
 * contract. A schema request is read-only and never counts as a saved plan. */
export function gamePlanDisclosure() {
  let detailed = false;
  const describe = Type.Optional(Type.Literal('actions'));
  const shape = {
    additionalProperties: false,
    if: { required: ['describe'] },
    then: { properties: { objective: false, steps: false } },
    else: { required: ['objective', 'steps'] },
  };
  const outline = Type.Object({
    describe,
    objective: Type.Optional(nonblank(MAX_REQUEST_CHARS)),
    steps: Type.Optional(Type.Array(Type.Object(planStepFields(true), { additionalProperties: false }),
      { minItems: 1, maxItems: 12 })),
  }, shape);
  return {
    enable(tool: AgentTool) {
      const parameters = tool.parameters as { properties: Record<string, unknown> };
      const save = tool.execute;
      tool.parameters = { ...parameters, ...shape, required: [], properties: { ...parameters.properties, describe } };
      tool.execute = async (id, args, ...rest) => {
        if (!args || typeof args !== 'object' || !('describe' in args) || args.describe !== 'actions' || Object.keys(args).length !== 1)
          return save(id, args, ...rest);
        detailed = true;
        return { content: [{ type: 'text', text: '已展开本次规划的结构化参数。尚未保存计划。' }], details: {} };
      };
    },
    project(payload: unknown) {
      if (detailed) return payload;
      const wire = payload as { tools?: { function?: { name?: string; parameters?: { properties?: Record<string, unknown> } } }[] };
      const isExpandable = (tool: NonNullable<typeof wire.tools>[number]) =>
        tool.function?.name === 'update_plan' && tool.function.parameters?.properties?.describe;
      if (!wire?.tools?.some(isExpandable)) return payload;
      return { ...wire, tools: wire.tools.map(tool => isExpandable(tool)
        ? { ...tool, function: {
            ...tool.function,
            description: '保存待确认的计划，写明目标、步骤与验收标准。步骤 ID 唯一，最多一项进行中。通常按顺序列出即可。需精确绑定动作、文件、依赖或验收证据时，单独传 {"describe":"actions"} 展开参数。',
            parameters: outline,
          } }
        : tool) };
    },
  };
}

/** Called on tool creation and again after the host authenticates an in-run
 * amendment. Only project declarations, never add tools or fill in a hash. */
export function withWorkflowContract(tool: AgentTool, goal?: AgentGoal): AgentTool {
  if (
    !goal ||
    goal.status !== 'active' ||
    !goal.contractHash ||
    !['update_plan', 'complete_goal'].includes(tool.name)
  )
    return tool;
  const parameters = tool.parameters as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  const amended = (goal.contractVersion ?? 1) > 1;
  const current = Type.Literal(goal.contractHash, {
    description: amended
      ? '必须使用本轮工具声明中的当前目标契约值。'
      : '原始目标可省略此字段。提供时只能使用本轮声明中的契约值，不能使用文件哈希。',
  });
  return {
    ...tool,
    parameters: {
      ...parameters,
      properties: { ...parameters.properties, contractHash: amended ? current : Type.Optional(current) },
      ...(amended && { required: [...new Set([...(parameters.required ?? []), 'contractHash'])] }),
    },
  };
}

export function requiredEvidence(policy: AgentGoal['evidencePolicy']) {
  if (policy === 'playtest') return ['playtest'];
  if (policy === 'runtime') return ['engine-job', 'playtest'];
  return [];
}
