export const KIMI_K3_1_PRO_MODEL_ID = 'kimi-k3-1-pro-261024';

/** Exact-ID Ark protocol, separate from physical capability and working-context policy.
 * Sources: Ark model-list, deep-thinking and chat-api docs, checked 2026-11-06.
 */
const kimiProtocol = Object.freeze({
  modelId: KIMI_K3_1_PRO_MODEL_ID,
  reasoning: true,
  alwaysThinking: true,
  defaultReasoningEffort: 'max',
  minimumReasoningEffort: 'low',
  maxTokensField: 'max_completion_tokens',
  outputBudgetSemantics: 'reasoning-and-answer',
  // Conservative documented limit for this parameter; not the model's maximum answer length.
  maxCombinedOutputTokens: 65_536,
  temperature: 1,
  topP: 0.95,
  frequencyPenalty: 0,
  presencePenalty: 0,
  imageInput: 'base64-only',
  forcedToolChoice: false,
} as const);

export type ModelProtocolProfile = typeof kimiProtocol;

export function modelProtocolProfile(modelId: unknown): ModelProtocolProfile | undefined {
  return modelId === KIMI_K3_1_PRO_MODEL_ID ? kimiProtocol : undefined;
}

/** Other models retain LightMao's existing SDK field selection. */
export function modelMaxTokensField(modelId: unknown): 'max_tokens' | 'max_completion_tokens' {
  return modelProtocolProfile(modelId)?.maxTokensField ?? 'max_tokens';
}

/** Permission to retain an envelope is not permission to send it to a different model. */
export function preservesLightmaoReasoning(provider: unknown): boolean {
  return (
    typeof provider === 'string' &&
    (provider.startsWith('lightmao:deepseek-') || provider === 'lightmao:' + KIMI_K3_1_PRO_MODEL_ID)
  );
}

export type ModelReasoningIdentity = Readonly<{ provider: string; api: string; model: string }>;

/** Match the SDK's complete physical-provider/API/model identity before replay. */
export function canReplayModelReasoning(
  source: ModelReasoningIdentity,
  target: ModelReasoningIdentity,
): boolean {
  return (
    preservesLightmaoReasoning(source.provider) &&
    source.provider === target.provider &&
    source.api.length > 0 &&
    source.api === target.api &&
    source.model.length > 0 &&
    source.model === target.model
  );
}

export class ModelProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelProtocolError';
  }
}

/** `off`/`none`/`minimal` are LightMao requests for minimum effort, not native
 * Kimi off switches. Only the documented native values are sent upstream.
 */
export function kimiReasoningEffort(value: unknown): 'low' | 'high' | 'max' | undefined {
  switch (value) {
    case undefined:
      return undefined; // Preserve the native default (max), rather than inventing a new default.
    case 'off':
    case 'none':
    case 'minimal':
    case 'low':
    case 'medium':
      return 'low';
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
      return 'max';
    default:
      throw new ModelProtocolError('Unsupported Kimi reasoning effort');
  }
}

export type ModelProtocolPayloadPolicy = Readonly<{
  /** Explicit host declaration that this request's budget includes thinking and answer.
   * Required when replacing an existing max_tokens, whose native Kimi meaning differs.
   * The caller must already enforce context, current tools and configured ceilings.
   */
  combinedOutputTokens?: number;
}>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function combinedBudget(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > kimiProtocol.maxCombinedOutputTokens
  )
    throw new ModelProtocolError('Kimi combined output budget must be an integer in [1, 65536]');
  return value;
}

/** Pure final/upstream adaptation, selected by trusted physical model ID, never body.model.
 * Does not reorder/copy messages or tools, estimate context, execute, retry or grant authority.
 * Non-Kimi payloads are returned by identity to preserve existing parameter/byte semantics.
 */
export function modelProtocolPayload(
  modelId: string,
  payload: Record<string, unknown>,
  policy?: ModelProtocolPayloadPolicy,
): Record<string, unknown> {
  if (!modelProtocolProfile(modelId)) return payload;

  const explicitBudget = policy?.combinedOutputTokens;
  if (explicitBudget === undefined && Object.hasOwn(payload, 'max_tokens'))
    throw new ModelProtocolError('Kimi max_tokens requires an explicit LightMao combined budget');
  const budget = combinedBudget(
    explicitBudget === undefined ? payload.max_completion_tokens : explicitBudget,
  );
  const effort = kimiReasoningEffort(
    payload.reasoning_effort !== undefined
      ? payload.reasoning_effort
      : record(payload.thinking) && payload.thinking.type === 'disabled'
        ? 'none'
        : undefined,
  );
  const choice = payload.tool_choice;
  let toolChoice = choice;
  if (
    choice === 'required' ||
    (record(choice) &&
      choice.type === 'function' &&
      record(choice.function) &&
      typeof choice.function.name === 'string' &&
      choice.function.name.trim().length > 0)
  )
    toolChoice = 'auto'; // Thinking-mode forced choice is incompatible; the host gate still applies.
  else if (choice !== undefined && choice !== 'auto' && choice !== 'none')
    throw new ModelProtocolError('Unsupported Kimi tool choice');

  const result: Record<string, unknown> = {
    ...payload,
    max_completion_tokens: budget,
    temperature: kimiProtocol.temperature,
    top_p: kimiProtocol.topP,
    frequency_penalty: kimiProtocol.frequencyPenalty,
    presence_penalty: kimiProtocol.presencePenalty,
  };
  delete result.max_tokens;
  delete result.thinking;
  if (effort === undefined) delete result.reasoning_effort;
  else result.reasoning_effort = effort;
  if (toolChoice === undefined) delete result.tool_choice;
  else result.tool_choice = toolChoice;
  return result;
}
