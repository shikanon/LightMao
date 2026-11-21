import { createHash } from 'node:crypto';
import { z } from 'zod';
import { selectJsonSourceRange } from './json-source-selection.ts';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const nativeSchema = z.object({
  id: z.uuid(), jobId: z.uuid(), ownerId: z.string().min(1),
  archiveVersion: z.literal('perception-native-response-v1'),
  requestArchiveSha256: sha, requestBodySha256: sha, usageId: z.uuid(),
  coverage: z.literal('fetch-visible-body-and-normalized-headers'),
  status: z.number().int(), statusText: z.string(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  capture: z.enum(['complete', 'over-boundary', 'incomplete', 'body-unavailable']),
  boundaryBytes: z.literal(512 * 1024), observedBytes: z.number().int().nonnegative(),
  bodyBytes: z.number().int().nonnegative().max(512 * 1024),
  bodyBase64: z.string(), bodySha256: sha, wholeBodySha256: sha.nullable(),
  at: z.iso.datetime(), sha256: sha,
}).strict();
function must(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
function known(raw: any, fields: string[], path: string) {
  must(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    Object.keys(raw).every(key => fields.includes(key)),
  `原感知完整响应${path}含未验证字段或结构；原件保留`);
}
const token = (value: unknown, max = 160) => typeof value === 'string' &&
  value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value) ? value : null;
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/** Independent of the API response parser. Exact bytes live in the sealed GET;
 * only their identities and coverage enter the bounded rule source packet. */
export function authenticatePerceptionNativeResponse(
  archived: unknown, owner: string, request: any, response: any, usage: any, output: any,
) {
  const native = nativeSchema.parse(archived), { sha256, ...body } = native;
  must(digest(JSON.stringify(body)) === sha256 && native.ownerId === owner &&
    native.id === request.id && native.jobId === request.id && native.usageId === usage.id &&
    native.requestArchiveSha256 === request.sha256 &&
    native.requestBodySha256 === request.requestBodySha256 &&
    response.nativeResponseArchive?.kind === 'perception-native-response' &&
    response.nativeResponseArchive.id === native.id && response.nativeResponseArchive.sha256 === sha256,
  '原感知完整响应身份或请求/费用绑定不符');
  const bytes = Buffer.from(native.bodyBase64, 'base64');
  must(bytes.toString('base64') === native.bodyBase64 && bytes.length === native.bodyBytes &&
    digest(bytes) === native.bodySha256 && native.wholeBodySha256 === native.bodySha256 &&
    native.capture === 'complete' && native.observedBytes === native.bodyBytes &&
    native.status === 200 && response.httpStatus === native.status && usage.upstreamStatus === native.status,
  '原感知完整响应字节不符、未完整读取或HTTP失败');
  must(new Set(native.headers.map(([name]) => name)).size === native.headers.length &&
    native.headers.every(([name]) => name === name.toLowerCase()), '原感知响应头不符');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  selectJsonSourceRange(text, ''); // Includes escape-equivalent duplicate keys.
  const raw = JSON.parse(text);
  known(raw, ['id', 'model', 'object', 'created', 'choices', 'usage', 'request_id', 'requestId',
    'service_tier', 'system_fingerprint'], '根对象');
  must(Array.isArray(raw.choices) && raw.choices.length === 1, '原感知完整响应必须恰好一个choice');
  const choice = raw.choices[0];
  known(choice, ['index', 'message', 'finish_reason', 'logprobs'], 'choice');
  must((choice.index === undefined || choice.index === 0) && choice.finish_reason === 'stop' &&
    response.finishReason === 'stop', '原感知完整响应未完整结束或choice索引不符');
  known(choice.message, ['role', 'content', 'tool_calls', 'function_call', 'refusal',
    'reasoning_content', 'annotations'], 'message');
  const message = choice.message;
  must(message.role === 'assistant' && typeof message.content === 'string' &&
    message.content === output.text && (!Object.hasOwn(message, 'tool_calls') ||
      message.tool_calls === null || Array.isArray(message.tool_calls) && message.tool_calls.length === 0) &&
    (message.function_call === undefined || message.function_call === null) &&
    (message.refusal === undefined || message.refusal === null || message.refusal === '') &&
    (message.reasoning_content === undefined || message.reasoning_content === null ||
      typeof message.reasoning_content === 'string') &&
    (message.annotations === undefined || Array.isArray(message.annotations) && message.annotations.length === 0),
  '原感知完整响应正文不符或含工具、拒答、未验证注释');
  selectJsonSourceRange(output.text.replace(/^\s*```(?:json)?\s*/u, '').replace(/\s*```\s*$/u, ''), '');
  known(raw.usage, ['prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_tokens_details', 'completion_tokens_details'], 'usage');
  const u = raw.usage;
  must(['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key => count(u[key])) &&
    u.total_tokens === u.prompt_tokens + u.completion_tokens, '原感知完整响应费用缺失或计数不符');
  for (const [key, fields] of [
    ['prompt_tokens_details', ['audio_tokens', 'cached_tokens']],
    ['completion_tokens_details', ['reasoning_tokens', 'audio_tokens',
      'accepted_prediction_tokens', 'rejected_prediction_tokens']],
  ] as const) if (u[key] !== undefined && u[key] !== null) {
    known(u[key], [...fields], key);
    must(Object.values(u[key]).every(count), '原感知完整响应详细费用计数不符');
  }
  const headers = new Map(native.headers);
  const providerRequestId = token(headers.get('x-request-id')) || token(headers.get('x-tt-logid')) ||
    token(headers.get('x-ark-request-id')) || token(raw.request_id) || token(raw.requestId);
  must(response.providerRequestId === providerRequestId && response.providerResponseId === token(raw.id) &&
    response.providerModel === token(raw.model, 128), '原感知完整响应provider身份不符');
  const expected: Record<string, number> = {
    prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, total_tokens: u.total_tokens,
  };
  if (u.prompt_tokens_details?.audio_tokens !== undefined) {
    must(u.prompt_tokens_details.audio_tokens <= u.prompt_tokens, '原感知音频费用计数不符');
    expected.audio_tokens = u.prompt_tokens_details.audio_tokens;
  }
  if (u.completion_tokens_details?.reasoning_tokens !== undefined) {
    must(u.completion_tokens_details.reasoning_tokens <= u.completion_tokens, '原感知推理费用计数不符');
    expected.reasoning_tokens = u.completion_tokens_details.reasoning_tokens;
  }
  must(Object.keys(response.usage).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => response.usage[key] === value),
  '原感知完整响应与保存费用不符');
  return {
    validation: 'complete-native-response-authenticated' as const,
    id: native.id, sha256, bodySha256: native.bodySha256, bodyBytes: native.bodyBytes,
    coverage: native.coverage, requestArchiveSha256: native.requestArchiveSha256,
    requestBodySha256: native.requestBodySha256, usageId: native.usageId,
  };
}
