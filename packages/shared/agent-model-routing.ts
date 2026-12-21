import type { AgentModelRole, AgentModelRouting, CloudBootstrap, ModelConfig } from './types.ts';
import {
  DEFAULT_AGENT_MODEL,
  DEFAULT_VISION_MODEL,
  modelDefaults,
  workingContextWindow,
  workingOutputTokenBudget,
} from './model-budget.ts';
import { GLM_5_4_MODEL_ID, KIMI_K3_1_PRO_MODEL_ID } from './model-protocol.ts';

export const agentModelRoles = ['main', 'coding', 'art', 'review'] as const;
export const selectableAgentModelIds = [
  DEFAULT_AGENT_MODEL,
  KIMI_K3_1_PRO_MODEL_ID,
  DEFAULT_VISION_MODEL,
  GLM_5_4_MODEL_ID,
  'deepseek-v4-1-flash-261214',
  'deepseek-v4-1-flash-economy-261214',
  'coze-2-2-turbo-261215',
  'doubao-seed-2-2-turbo-261215',
] as const;
/** An explicit, inspectable policy, not a claim that the combination is optimal. */
export const smartAgentModels: Record<AgentModelRole, string> = {
  main: DEFAULT_AGENT_MODEL,
  coding: DEFAULT_AGENT_MODEL,
  art: KIMI_K3_1_PRO_MODEL_ID,
  review: DEFAULT_VISION_MODEL,
};
export function agentModelRouting(
  main: ModelConfig,
  selection: Pick<AgentModelRouting, 'mode' | 'modelId' | 'revision'> = {
    mode: 'configured',
    revision: 0,
  },
  imageInputs?: AgentModelRouting['imageInputs'],
): AgentModelRouting {
  const imageOption = (id: string) =>
    imageInputs && Object.hasOwn(imageInputs, id) ? { imageInput: imageInputs[id] } : {};
  const select = (role: AgentModelRole): ModelConfig => {
    if (selection.mode === 'configured') return { ...main, ...imageOption(main.modelId) };
    const modelId = selection.mode === 'smart' ? smartAgentModels[role] : selection.modelId!;
    const contextWindowTokens = workingContextWindow(modelId, main.contextWindowTokens);
    return {
      ...main,
      ...(modelId !== main.modelId && main.imageInput ? { imageInput: undefined } : {}),
      ...imageOption(modelId),
      modelId,
      label: modelDefaults(modelId).label,
      contextWindowTokens,
      maxOutputTokens: workingOutputTokenBudget(contextWindowTokens, main.maxOutputTokens, modelId),
    };
  };
  return {
    ...selection,
    ...(imageInputs ? { imageInputs } : {}),
    configuredModel: { modelId: main.modelId, label: main.label },
    availableModels: selectableAgentModelIds.map((modelId) => ({
      modelId,
      label: modelDefaults(modelId).label,
    })),
    roles: Object.fromEntries(agentModelRoles.map((role) => [role, select(role)])) as Record<
      AgentModelRole,
      ModelConfig
    >,
  };
}
export function modelForAgentRole(
  backend: Pick<CloudBootstrap, 'model' | 'agentModelRouting'>,
  role: AgentModelRole,
) {
  return backend.agentModelRouting?.roles[role] || backend.model;
}
/** Role comes from the host's delegated task, never from prompt text. */
export function subagentModelRole(role: {
  id: string;
  kind?: string;
  capabilities?: readonly string[];
}): AgentModelRole {
  if (['assets', 'artist'].includes(role.id)) return 'art';
  if (['gameplay', 'framework', 'programmer', 'architect'].includes(role.id)) return 'coding';
  if (role.kind === 'reviewer' || ['auditor', 'reviewer', 'player'].includes(role.id))
    return 'review';
  if (role.kind === 'implementer' && role.capabilities?.some((cap) => cap === 'image' || cap === 'video'))
    return 'art';
  return 'main';
}
export function agentModelRoleHeaders(
  backend: Pick<CloudBootstrap, 'agentModelRouting'>,
  role: AgentModelRole,
): Record<string, string> {
  return backend.agentModelRouting
    ? {
        'X-Lightmao-Agent-Role': role,
        ...(backend.agentModelRouting.taskModelId
          ? { 'X-Lightmao-Task-Model': backend.agentModelRouting.taskModelId } : {}),
        'X-Lightmao-Expected-Selection-Revision': String(backend.agentModelRouting.revision),
      }
    : {};
}
