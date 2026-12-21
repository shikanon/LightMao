import { imageTransportOverhead } from './image-context-budget.ts';
import { type Api, type Message, type Model, type TranscriptContext } from '@earendil-works/pi-ai';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { createHash } from 'node:crypto';
import {
  calibratedWireInput,
  wireModelIdentity,
  type WireCalibration,
} from './model-wire-calibration.ts';
import {
  REQUEST_CONTEXT_RESERVE_TOKENS,
  workingContextWindow,
  workingOutputTokenBudget,
} from '../../packages/shared/model-budget.ts';

type BudgetModel = Pick<Model<Api>, 'id' | 'provider' | 'api' | 'contextWindow' | 'maxTokens'> &
  Partial<Pick<Model<Api>, 'baseUrl' | 'headers'>>;
type HostContext = Pick<TranscriptContext, 'messages'>;
type Options = { baselinePayload?: unknown; calibration?: WireCalibration };
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const positive = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;
const json = (value: unknown) => JSON.stringify(value) ?? 'null';
const bytes = (value: unknown) => Buffer.byteLength(json(value), 'utf8');
const overhead = 64;
const frameReserve = 1024;
const inherited = new WeakMap<
  object,
  { hash: string; identity: string; calibration: WireCalibration }
>();
const payloadHash = (value: unknown) => createHash('sha256').update(json(value)).digest('hex');
function calibrationFor(payload: object, model: BudgetModel, options: Options) {
  if (options.calibration) return options.calibration;
  const saved = inherited.get(payload);
  return saved?.identity === wireModelIdentity(model) && saved.hash === payloadHash(payload)
    ? saved.calibration
    : undefined;
}

/** These are conservative estimates, not a model tokenizer. A byte count is not
 * reported as observed tokens. Only host-owned SDK usage may calibrate a prefix. */
export interface FinalModelRequestBudget {
  contextWindowTokens: number;
  inputTokens: number;
  outputTokens: number;
  requestReserveTokens: number;
  estimateSource:
    'unobserved_utf8_upper' | 'text_plus_image_reserve' | 'sdk_usage_plus_additions' | 'observed_wire_plus_additions';
  preciseTokenizer: false;
  currentTools: number;
  calibration?: { requestBodySha256: string; responseRequestId: string; actualInputTokens: number };
}

function blocked(message: string, budget?: Partial<FinalModelRequestBudget>): never {
  throw Object.assign(new Error(message), {
    code: 'CONTEXT_INPUT_TOO_LARGE',
    statusCode: 413,
    submission: 'not_started',
    noAutomaticRetry: true,
    ...(budget ? { contextBudget: budget } : {}),
  });
}

function segments(value: unknown) {
  return Array.isArray(value)
    ? value.map((item) => ({ key: json(item), bytes: bytes(item) + overhead }))
    : [];
}

function addedBytes(after: unknown, before: unknown) {
  const known = new Map<string, number>();
  for (const segment of segments(before)) known.set(segment.key, (known.get(segment.key) || 0) + 1);
  let added = 0;
  for (const segment of segments(after)) {
    const count = known.get(segment.key) || 0;
    if (count) known.set(segment.key, count - 1);
    else added += segment.bytes;
  }
  return added;
}

function trailingMessage(message: Message) {
  // SDK metadata/usage never forms input. Tool declarations are measured from
  // the final wire tools separately, so a system delta does not count them twice.
  return message.role === 'system'
    ? { role: message.role, content: message.content, sections: message.sections }
    : message.role === 'toolResult'
      ? { role: message.role, toolCallId: message.toolCallId, content: message.content }
      : { role: message.role, content: message.content };
}

function physicalId(model: BudgetModel) {
  return model.provider.startsWith('lightmao:')
    ? model.provider.slice('lightmao:'.length)
    : model.id;
}

export function finalModelRequestBudget(
  payload: unknown,
  model: BudgetModel,
  context?: HostContext,
  options: Options = {},
): FinalModelRequestBudget {
  if (!object(payload) || !Array.isArray(payload.messages) || !payload.messages.length)
    blocked('模型请求格式无法计入上下文预算；原始历史已保留。');
  if (payload.tools !== undefined && !Array.isArray(payload.tools))
    blocked('当前工具声明无法计入上下文预算；没有发送模型请求。');
  if (payload.max_tokens !== undefined && payload.max_completion_tokens !== undefined)
    blocked('模型请求包含两个输出预算字段；没有发送模型请求。');
  const requested = payload.max_tokens ?? payload.max_completion_tokens ?? model.maxTokens;
  if (!positive(requested) || !positive(model.maxTokens))
    blocked('模型输出预算无效；没有发送模型请求。');
  const window = workingContextWindow(physicalId(model), model.contextWindow);
  const tools = (payload.tools ?? []) as unknown[];
  const currentToolBytes = segments(tools).reduce((n, item) => n + item.bytes, 0);
  const overheadBytes = payload.messages.reduce((n, m) => n + imageTransportOverhead(m), 0);
  const upper =
    frameReserve - overheadBytes +
    segments(payload.messages).reduce((n, item) => n + item.bytes, 0) +
    currentToolBytes;
  let inputTokens = upper;
  let source: FinalModelRequestBudget['estimateSource'] = overheadBytes ? 'text_plus_image_reserve' : 'unobserved_utf8_upper';
  if (
    context &&
    object(options.baselinePayload) &&
    Array.isArray(options.baselinePayload.messages)
  ) {
    const observed = estimateContextTokens(context.messages);
    const index = observed.lastUsageIndex;
    const last = index === null ? undefined : context.messages[index];
    // A different physical model, error, synthetic zero usage or replaced prefix
    // cannot supply a usage calibration. The SDK verifies prefix timestamps.
    if (
      last?.role === 'assistant' &&
      last.provider === model.provider &&
      last.api === model.api &&
      last.model === model.id &&
      ['stop', 'toolUse', 'length'].includes(last.stopReason) &&
      positive(observed.usageTokens)
    ) {
      const following = context.messages.slice(index! + 1);
      const newContext = following.reduce(
        (n, item) => n + bytes(trailingMessage(item)) + overhead,
        0,
      );
      const changedWire = addedBytes(payload.messages, options.baselinePayload.messages);
      // Host prepareRequest can replace a leading system section while keeping
      // its old timestamp. Charge the complete current fixed policy again rather
      // than treating stale SDK prefix usage as evidence for that new policy.
      // Folded tools have the same ambiguity: reserve their full final wire
      // definitions even when old usage may already have included them. Only
      // observed ordinary history benefits from prefix calibration here.
      const fixedPolicy = segments(
        payload.messages.filter(
          (message) => object(message) && ['system', 'developer'].includes(String(message.role)),
        ),
      ).reduce((n, item) => n + item.bytes, 0);
      inputTokens = Math.min(
        upper,
        observed.usageTokens +
          newContext +
          currentToolBytes +
          changedWire +
          fixedPolicy +
          frameReserve,
      );
      source = 'sdk_usage_plus_additions';
    }
  }
  const calibration = calibrationFor(payload, model, options);
  const observedWire = calibratedWireInput(payload, model, calibration);
  if (observedWire !== undefined && observedWire < inputTokens) {
    inputTokens = observedWire;
    source = 'observed_wire_plus_additions';
  }
  const available = Math.floor(window - REQUEST_CONTEXT_RESERVE_TOKENS - inputTokens);
  const budget: FinalModelRequestBudget = {
    contextWindowTokens: window,
    inputTokens,
    outputTokens: Math.min(
      requested,
      model.maxTokens,
      workingOutputTokenBudget(window, requested, physicalId(model)),
      Math.max(0, available),
    ),
    requestReserveTokens: REQUEST_CONTEXT_RESERVE_TOKENS,
    estimateSource: source,
    preciseTokenizer: false,
    currentTools: tools.length,
    ...(source === 'observed_wire_plus_additions' && calibration
      ? {
          calibration: {
            requestBodySha256: calibration.requestBodySha256,
            responseRequestId: calibration.responseRequestId,
            actualInputTokens: calibration.actualInputTokens,
          },
        }
      : {}),
  };
  if (budget.outputTokens < 1)
    blocked(
      '当前system、工具或本轮输入超出工作上下文预算；原始历史已保留，没有发送模型请求。',
      budget,
    );
  return budget;
}

/** Run after the host's final onPayload replacement, and before Trace stores
 * model.request. Changes only the chosen output limit; never edits input/tools. */
export function finalModelRequestPayload(
  payload: unknown,
  model: BudgetModel,
  context?: HostContext,
  options: Options = {},
): Record<string, unknown> {
  const budget = finalModelRequestBudget(payload, model, context, options);
  const body = payload as Record<string, unknown>;
  const key = body.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
  const result = body[key] === budget.outputTokens ? body : { ...body, [key]: budget.outputTokens };
  const calibration = calibrationFor(body, model, options);
  // arkStream guards again after Trace. Carry only an exact host-object witness;
  // JSON input, clones, changed bodies and model switches cannot inherit it.
  if (calibration)
    inherited.set(result, {
      hash: payloadHash(result),
      identity: wireModelIdentity(model),
      calibration,
    });
  return result;
}
