import {
  GLM_5_4_MODEL_ID,
  KIMI_K3_1_PRO_MODEL_ID,
  modelProtocolProfile,
} from './model-protocol.ts';

export const DEFAULT_AGENT_MODEL = 'deepseek-v4-1-flash-261017';
export const DEEPSEEK_FLASH_261214 = 'deepseek-v4-1-flash-261214';
export const COZE_TURBO_261215 = 'coze-2-2-turbo-261215';
export const DEFAULT_VISION_MODEL = 'doubao-seed-evolving';
export const MAX_CONFIGURED_OUTPUT = 1_024_000;
export type ImageInputMode = 'auto' | 'on' | 'off';

// Exact Ark IDs from https://docs.volcengine.com/docs/ark/model-list?lang=zh
// Visual understanding section, including older published versions. An alias
// or a newer revision needs its own capability declaration.
export const arkImageModels = [
  DEFAULT_VISION_MODEL,
  'doubao-seed-2-2-turbo-261215',
  'coze-2-2-turbo-261215',
  'doubao-seed-2-1-pro-260915',
  'doubao-seed-2-1-lite-260915',
  'doubao-seed-2-1-turbo-260628',
  'deepseek-v4-1-flash-261214',
  'deepseek-v4-1-flash-economy-261214',
  GLM_5_4_MODEL_ID,
  'doubao-seed-2-1-pro-260628',
  'doubao-seed-2-0-lite-260428',
  'doubao-seed-2-0-mini-260428',
  'doubao-seed-2-0-pro-260215',
  'doubao-seed-character-260628',
  'glm-5-3-flash-260828',
  KIMI_K3_1_PRO_MODEL_ID,
  DEFAULT_AGENT_MODEL,
  'deepseek-v4-1-flash-260910',
  'deepseek-v4-1-flash-economy-261017',
] as const;
const visionIds = new Set<string>(arkImageModels);
// Ark's video-understanding guide points to the same visual model table.
// Audio has its own list. These describe native inputs, not per-run delivery.
// https://docs.volcengine.com/docs/ark/model-list?lang=zh
const audioIds = new Set([
  COZE_TURBO_261215,
  'doubao-seed-2-2-turbo-261215',
  'doubao-seed-2-1-lite-260915',
  'doubao-seed-2-0-lite-260428',
  'doubao-seed-2-0-mini-260428',
]);
export function nativeInputLabels(modelId: string) {
  return [
    ...(visionIds.has(modelId) ? ['原生图片', '原生视频'] : []),
    ...(audioIds.has(modelId) ? ['原生音频'] : []),
  ];
}
export function nativeInputSummary(modelId: string) {
  return nativeInputLabels(modelId).join(' · ') || '原生能力未确认';
}
export function modelImageInput(model: string | { modelId: string; imageInput?: ImageInputMode }) {
  const { modelId, imageInput = 'auto' } = typeof model === 'string' ? { modelId: model } : model;
  return imageInput === 'auto' ? visionIds.has(modelId) : imageInput === 'on';
}
/** Working policy, independent of a physical model's advertised capability. */
export const WORKING_CONTEXT_CAP_TOKENS = 258_000;
// Matches the installed SDK's reserve for request framing/current input growth.
export const REQUEST_CONTEXT_RESERVE_TOKENS = 4096;
// Official Ark model-list / DeepSeek / Seed-Evolving docs.
// A configured ceiling is not a request to fill the whole response.
const profiles: Record<string, { label: string; context: number; output: number; limit: number }> =
  {
    'deepseek-v4-1-flash-261214': {
      label: 'DeepSeek V4.1 Flash · 261214',
      context: 1_024_000,
      output: 128_000,
      limit: 384_000,
    },
    'deepseek-v4-1-flash-economy-261214': {
      label: 'DeepSeek V4.1 Flash Economy · 261214',
      context: 1_024_000,
      output: 128_000,
      limit: 384_000,
    },
    'doubao-seed-2-2-turbo-261215': {
      label: 'Doubao Seed 2.2 Turbo',
      context: 1_024_000,
      output: 8192,
      limit: 256_000,
    },
    'coze-2-2-turbo-261215': {
      label: 'Coze 2.2 Turbo',
      context: 1_024_000,
      output: 8192,
      limit: 256_000,
    },
    [DEFAULT_AGENT_MODEL]: {
      label: 'DeepSeek V4.1 Flash · 261017',
      context: 1_024_000,
      output: 128_000,
      limit: 384_000,
    },
    [DEFAULT_VISION_MODEL]: {
      label: 'Doubao Seed Evolving',
      context: 1_024_000,
      output: 8192,
      limit: 256_000,
    },
    [KIMI_K3_1_PRO_MODEL_ID]: {
      label: 'Kimi K3.1 Pro',
      context: 1_024_000,
      // LightMao's combined thinking+answer working default. The official
      // answer-only default is 4k; neither default is the native answer ceiling.
      output: 32_768,
      limit: 1_024_000,
    },
    [GLM_5_4_MODEL_ID]: {
      label: 'GLM 5.4',
      context: 1_024_000,
      output: 32_768,
      limit: 128_000,
    },
    'doubao-seed-2-1-pro-260915': {
      label: 'Doubao Seed 2.1 Pro',
      context: 1_024_000,
      output: 8192,
      limit: 256_000,
    },
    'doubao-seed-2-1-lite-260915': {
      label: 'Doubao Seed 2.1 Lite',
      context: 1_024_000,
      output: 8192,
      limit: 256_000,
    },
  };
export function modelDefaults(modelId = DEFAULT_AGENT_MODEL) {
  const p = profiles[modelId];
  return {
    label: p?.label || modelId,
    contextWindowTokens: p?.context || 64000,
    maxOutputTokens: p?.output || 8192,
    outputLimit: p?.limit || MAX_CONFIGURED_OUTPUT,
  };
}
/** Same reserve in the SDK, gateway and history projection; SDK also measures actual input room. */
export function outputTokenBudget(contextWindow = 64000, requested = 8192, modelId?: string) {
  return Math.min(
    modelId ? modelDefaults(modelId).outputLimit : MAX_CONFIGURED_OUTPUT,
    Math.max(1024, requested),
    Math.max(1024, contextWindow - 8192),
  );
}

const positiveInteger = (value: number | undefined): value is number =>
  Number.isSafeInteger(value) && value! > 0;

export const standardSummaryVisibleChars = 4000;
export const legacyGoalSummaryVisibleChars = 12000;
const goalSummaryWindowDivisor = 16;
export const maxGoalSummaryVisibleChars = Math.floor(WORKING_CONTEXT_CAP_TOKENS / goalSummaryWindowDivisor);
const goalSummaryRecoveryWindowDivisor = 12;
export const maxGoalRecoverySummaryVisibleChars = Math.floor(WORKING_CONTEXT_CAP_TOKENS / goalSummaryRecoveryWindowDivisor);

/** Visible memory allocation inside the already bounded working window. */
export function goalSummaryVisibleLimit(window?: number) {
  return window !== undefined && Number.isSafeInteger(window) && window >= 65536
    ? Math.min(maxGoalSummaryVisibleChars, Math.floor(window / goalSummaryWindowDivisor))
    : standardSummaryVisibleChars;
}

/** Host-only headroom for an already complete, verified summary response.
 * The request projection still enforces the real token and wire budgets. */
export function goalSummaryRecoveryVisibleLimit(window?: number) {
  return window !== undefined && Number.isSafeInteger(window) && window >= 65536
    ? Math.min(maxGoalRecoverySummaryVisibleChars, Math.floor(window / goalSummaryRecoveryWindowDivisor))
    : goalSummaryVisibleLimit(window);
}

/** An explicit window is authoritative for an unknown physical model. Known
 * models also retain their native ceiling. Never enlarge a small window. */
export function workingContextWindow(modelId = DEFAULT_AGENT_MODEL, configuredWindow?: number) {
  const native = profiles[modelId]?.context;
  const configured = positiveInteger(configuredWindow)
    ? configuredWindow
    : (native ?? modelDefaults(modelId).contextWindowTokens);
  return Math.min(WORKING_CONTEXT_CAP_TOKENS, configured, native ?? configured);
}

/** Static output ceiling only. The SDK and final request guard must additionally
 * count the actual input/current tools; neither may expand this working window. */
export function workingOutputTokenBudget(
  contextWindow?: number,
  requested?: number,
  modelId = DEFAULT_AGENT_MODEL,
) {
  const window = workingContextWindow(modelId, contextWindow);
  const output = positiveInteger(requested) ? requested : modelDefaults(modelId).maxOutputTokens;
  return Math.min(
    outputTokenBudget(window, output, modelId),
    Math.max(1, window - REQUEST_CONTEXT_RESERVE_TOKENS),
    // This is a conservative limit of the selected wire parameter, independent
    // of the model catalog's answer-only capability and configured ceiling.
    modelProtocolProfile(modelId)?.maxCombinedOutputTokens ?? Infinity,
  );
}
