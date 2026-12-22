import { type Model, type StreamFunction, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import { stream as streamResponses } from '@earendil-works/pi-ai/api/openai-responses';
import { currentPersonal, sendPersonal } from './personal-model.ts';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import {
  DEFAULT_AGENT_MODEL,
  COZE_TURBO_261215,
  DEFAULT_VISION_MODEL,
  modelImageInput,
  modelDefaults,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../../packages/shared/model-budget.ts';
import { gatewayFetch, type GatewayTransportHooks } from './gateway-transport.ts';
import { finalModelRequestPayload } from './model-request-budget.ts';
import { modelImageToolPayload } from './model-image-tools.ts';
import { OUTPUT_LIMIT_CONTEXT_HEADER } from '../../packages/shared/provider-output-limit.ts';
import {
  modelMaxTokensField,
  modelProtocolPayload,
  modelProtocolProfile,
} from '../../packages/shared/model-protocol.ts';
import type { AgentModelRole, CloudBootstrap, ModelConfig } from '../../packages/shared/types.ts';
import {
  agentModelRoleHeaders,
  modelForAgentRole,
} from '../../packages/shared/agent-model-routing.ts';

export function gatewayModel(
  apiUrl: string,
  contextWindow?: number,
  maxOutputTokens?: number,
  modelId = DEFAULT_AGENT_MODEL,
  revision?: number,
  imageInput?: ModelConfig['imageInput'],
): Model<'openai-completions'> {
  const defaults = modelDefaults(modelId);
  const protocol = modelProtocolProfile(modelId);
  contextWindow = workingContextWindow(modelId, contextWindow);
  maxOutputTokens ??= defaults.maxOutputTokens;
  return {
    id: 'doubao',
    name: defaults.label,
    api: 'openai-completions',
    // Physical routing identity keeps another model's reasoning out of replay.
    provider: 'lightmao:' + modelId,
    ...(revision === undefined
      ? {}
      : { headers: { 'X-Lightmao-Expected-Model-Revision': String(revision) } }),
    baseUrl: `${apiUrl}/api/v1`,
    reasoning: modelId.startsWith('deepseek-') || modelId === COZE_TURBO_261215 || !!protocol?.reasoning,
    // Pi clamps undeclared extended levels to high before payload adaptation.
    // Exact Ark profiles support max; declare it so that setting survives.
    ...(protocol ? { thinkingLevelMap: { xhigh: 'max', max: 'max' } } : {}),
    input: modelImageInput({ modelId, imageInput }) ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: workingOutputTokenBudget(contextWindow, maxOutputTokens, modelId),
    compat: {
      supportsDeveloperRole: false,
      supportsStore: false,
      maxTokensField: modelMaxTokensField(modelId),
      supportsUsageInStreaming: true,
    },
  };
}
export function gatewayAgentModel(
  apiUrl: string,
  backend: Pick<CloudBootstrap, 'model' | 'agentModelRouting'>,
  role: AgentModelRole,
  overrides: Partial<ModelConfig> = {},
): Model<'openai-completions'> {
  const cfg = { ...modelForAgentRole(backend, role), ...overrides };
  const model = gatewayModel(
    apiUrl,
    cfg.contextWindowTokens,
    cfg.maxOutputTokens,
    cfg.modelId,
    cfg.revision || 0,
    cfg.imageInput,
  );
  return { ...model, headers: { ...model.headers, ...agentModelRoleHeaders(backend, role) } };
}

export function goalReviewRequest(
  apiUrl: string,
  backend: Pick<CloudBootstrap, 'model' | 'agentModelRouting'>,
  prompt: string,
  maxOutputTokens: number,
) {
  const config = modelForAgentRole(backend, 'review');
  const model = gatewayAgentModel(apiUrl, backend, 'review');
  const payload = finalModelRequestPayload(
    {
      model: 'doubao',
      stream: false,
      max_tokens: Math.min(2048, maxOutputTokens),
      reasoning_effort: 'none',
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    },
    model,
  );
  const headers = {
    'x-lightmao-expected-model': encodeURIComponent(config.modelId),
    'x-lightmao-expected-model-revision': String(config.revision || 0),
    ...agentModelRoleHeaders(backend, 'review'),
  };
  return { model, payload, headers };
}

/** This server-owned role cannot select an arbitrary physical model. The main
 * Agent keeps its own provider identity and reasoning replay unchanged. */
export function gatewayRecompositionModel(
  apiUrl: string,
  contextWindow?: number,
  maxOutputTokens?: number,
): Model<'openai-completions'> {
  return {
    ...gatewayModel(apiUrl, contextWindow, maxOutputTokens, DEFAULT_VISION_MODEL),
    baseUrl: `${apiUrl}/api/v1/context-recomposition`,
  };
}
export const arkStream =
  (
    token: string,
    hooks?: GatewayTransportHooks & { onFinalRequest?: (payload: unknown) => void; onRequestResult?: (body: string, status: number) => void },
  ): StreamFunction =>
  (model, context, options) => {
    const simple = options as SimpleStreamOptions | undefined;
    const personal = currentPersonal();
    const observe = async (response: Promise<Response>, body: RequestInit['body']) => {
      let status = 0;
      try {
        const result = await response;
        status = result.status;
        return result;
      } finally {
        // Transport failure cannot establish whether a provider saw the body.
        // A diagnostic must never trigger a retry of an accepted request.
        if (typeof body === 'string') {
          try { hooks?.onRequestResult?.(body, status); } catch { /* diagnostic only */ }
        }
      }
    };
    if (personal) {
      const { baseUrl, modelId, apiKey } = personal;
      const target: Model<'openai-responses'> = {
        api: 'openai-responses',
        id: modelId,
        name: modelId,
        baseUrl,
        provider: 'personal:' + createHash('sha256').update(baseUrl).digest('hex').slice(0, 16),
        reasoning: false,
        input: model.input,
        cost: model.cost,
        contextWindow: personal.contextWindowTokens,
        maxTokens: Math.min(model.maxTokens, personal.maxOutputTokens),
      };
      return streamResponses(target, context, {
        apiKey,
        signal: simple?.signal,
        cacheRetention: 'none',
        maxTokens: target.maxTokens,
        maxRetries: 0,
        maxRetryDelayMs: 0,
        fetch: async (_url, init) => {
          if (typeof init?.body !== 'string') throw Error('无效的 Responses API 请求');
          hooks?.onAttempt?.();
          return observe(sendPersonal(personal, init.body, init.signal), init.body);
        },
        onPayload: async (payload) => {
          // The Agent's focus, goal and tool guards operate on the shared
          // messages/function envelope. Preserve native Responses items within it.
          const native = payload as { input: unknown[]; tools?: Record<string, unknown>[] };
          const baseline = {
            messages: native.input,
            model: modelId,
            stream: true,
            max_tokens: target.maxTokens,
            tools: native.tools?.map(({ type, ...fn }) => ({ type, function: fn })),
          };
          const replacement = await simple?.onPayload?.(baseline, model);
          const body = finalModelRequestPayload(
            modelImageToolPayload(replacement ?? baseline, model),
            model,
            context,
            { baselinePayload: baseline },
          );
          const tools = body.tools as
            { type: string; function: Record<string, unknown> }[] | undefined;
          const choice = body.tool_choice as { function?: { name: string } } | undefined;
          const format = body.response_format as { type?: string } | undefined;
          hooks?.onFinalRequest?.(body);
          return {
            model: modelId,
            input: body.messages,
            stream: true,
            store: false,
            max_output_tokens: Math.min(
              target.maxTokens,
              Number(body.max_completion_tokens ?? body.max_tokens),
            ),
            tools: tools?.map(({ type, function: fn }) => ({ type, ...fn, strict: false })),
            tool_choice: choice?.function
              ? { type: 'function', name: choice.function.name }
              : choice,
            ...(format?.type === 'json_object' ? { text: { format } } : {}),
          };
        },
      });
    }
    return streamSimple(model as Model<'openai-completions'>, context, {
      ...simple,
      headers: {
        ...simple?.headers,
        ...(hooks?.outputLimitScope?.()
          ? {
              [OUTPUT_LIMIT_CONTEXT_HEADER]: encodeURIComponent(
                JSON.stringify(hooks.outputLimitScope()),
              ),
            }
          : {}),
        ...(model.provider.startsWith('lightmao:')
          ? {
              'X-Lightmao-Expected-Model': encodeURIComponent(
                model.provider.slice('lightmao:'.length),
              ),
            }
          : {}),
      },
      fetch: (url, init) => observe(gatewayFetch({
        backend: model.baseUrl!.replace(/\/api\/v1(?:\/context-recomposition)?\/?$/, ''),
        ...(model.baseUrl!.endsWith('/context-recomposition')
          ? { completionPath: '/api/v1/context-recomposition/chat/completions' as const }
          : {}),
        signal: simple?.signal,
        fetch: simple?.fetch,
        onAttempt: hooks?.onAttempt,
        onWait: hooks?.onWait,
        outputLimitScope: hooks?.outputLimitScope,
        onOutputLimit: hooks?.onOutputLimit,
      })(url, init), init?.body),
      onPayload: async (payload, currentModel) => {
        const replacement = await simple?.onPayload?.(payload, currentModel);
        const bounded = finalModelRequestPayload(
          modelImageToolPayload(replacement === undefined ? payload : replacement, currentModel),
          currentModel,
          context,
          {
            baselinePayload: payload,
          },
        );
        const wire = modelProtocolPayload(
          currentModel.provider.startsWith('lightmao:')
            ? currentModel.provider.slice('lightmao:'.length)
            : currentModel.id,
          bounded,
          {
            combinedOutputTokens: Number(bounded.max_completion_tokens ?? bounded.max_tokens),
          },
        );
        hooks?.onFinalRequest?.(wire);
        return wire;
      },
      reasoning: model.reasoning
        ? simple?.reasoning ||
          modelProtocolProfile(
            model.provider.startsWith('lightmao:')
              ? model.provider.slice('lightmao:'.length)
              : model.id,
          )?.defaultReasoningEffort ||
          'high'
        : simple?.reasoning,
      apiKey: token,
      maxTokens: model.maxTokens,
      maxRetries: 0,
      maxRetryDelayMs: 0,
    });
  };
