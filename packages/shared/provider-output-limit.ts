import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w.-]+$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const maximum = z.number().int().positive().max(1_024_000);
export const OUTPUT_LIMIT_CONTEXT_HEADER = 'x-lightmao-output-limit-context';
export const outputLimitScopeSchema = z
  .object({
    ownerId: id,
    projectId: id,
    sessionId: id,
    goalId: id,
    contractHash: sha,
    sourceRunId: id,
  })
  .strict();
export type ProviderOutputLimitScope = z.infer<typeof outputLimitScopeSchema>;
const unsignedSchema = z
  .object({
    protocol: z.literal('lightmao-provider-output-limit-v1'),
    scope: outputLimitScopeSchema.extend({ spanId: id }).strict(),
    modelId: id,
    modelRevision: z.number().int().nonnegative(),
    route: z.literal('/api/v1/chat/completions'),
    gatewayRequestId: id,
    nativeRequestId: id,
    status: z.literal(400),
    code: z.literal('InvalidParameter'),
    param: z.literal('max_tokens'),
    requestedMaxTokens: maximum,
    observedMaxTokens: maximum,
    gatewayBodySha256: sha,
    upstreamBodySha256: sha,
  })
  .strict();
const hintSchema = unsignedSchema.extend({ signature: sha }).strict();
export type ProviderOutputLimitHint = z.infer<typeof hintSchema>;
export type ProviderOutputLimitObservation = {
  hint: ProviderOutputLimitHint;
  gatewayOrigin: string;
  requestBodySha256: string;
  responseBodySha256: string;
  responseBodyBytes: number;
  complete: true;
  grantsRetry: false;
  feeState: 'unverified';
};
export const outputLimitHash = (text: string | Uint8Array) =>
  createHash('sha256').update(text).digest('hex');
const signature = (value: z.infer<typeof unsignedSchema>, token: string) =>
  createHmac('sha256', token).update(JSON.stringify(value)).digest('hex');

/** Only the complete, structured upstream rejection can create this hint.
 * The bearer MAC is an integrity witness for the authenticated gateway response;
 * it is never a permission, retry receipt, capability change or billing fact. */
export function createProviderOutputLimitHint(input: {
  payload: unknown;
  status: number;
  headers: Pick<Headers, 'get'>;
  scope: ProviderOutputLimitScope & { spanId: string };
  modelId: string;
  modelRevision: number;
  gatewayRequestId: string;
  gatewayBodySha256: string;
  upstreamBody: Record<string, unknown>;
  upstreamBodySha256: string;
  token: string;
}): ProviderOutputLimitHint | undefined {
  try {
    if (input.status !== 400 || !input.token || input.upstreamBody.model !== input.modelId) return;
    const value = input.payload as Record<string, any> | undefined;
    const error = value?.error;
    if (error?.code !== 'InvalidParameter' || error.param !== 'max_tokens') return;
    // A deliberately narrow provider grammar, not arbitrary numbers in model text.
    const match =
      typeof error.message === 'string' &&
      /^The parameter `max_tokens` specified in the request are not valid: integer above maximum value, expected a value <= ([1-9][0-9]*), but got ([1-9][0-9]*) instead\. Request id: ([\w.-]+)$/.exec(
        error.message,
      );
    if (!match) return;
    const requestId =
      value?.request_id ??
      value?.requestId ??
      error.request_id ??
      error.requestId ??
      input.headers.get('x-request-id') ??
      input.headers.get('x-tt-logid') ??
      input.headers.get('x-ark-request-id');
    if (
      requestId !== match[3] ||
      Number(match[2]) !== input.upstreamBody.max_tokens ||
      Number(match[1]) >= Number(match[2])
    )
      return;
    const body = unsignedSchema.parse({
      protocol: 'lightmao-provider-output-limit-v1',
      scope: input.scope,
      modelId: input.modelId,
      modelRevision: input.modelRevision,
      route: '/api/v1/chat/completions',
      gatewayRequestId: input.gatewayRequestId,
      nativeRequestId: requestId,
      status: 400,
      code: 'InvalidParameter',
      param: 'max_tokens',
      requestedMaxTokens: Number(match[2]),
      observedMaxTokens: Number(match[1]),
      gatewayBodySha256: input.gatewayBodySha256,
      upstreamBodySha256: input.upstreamBodySha256,
    });
    return { ...body, signature: signature(body, input.token) };
  } catch {
    return;
  }
}

export function verifyProviderOutputLimitHint(
  value: unknown,
  token: string,
): ProviderOutputLimitHint | undefined {
  const parsed = hintSchema.safeParse(value);
  if (!parsed.success || !token) return;
  const { signature: actual, ...unsigned } = parsed.data;
  if (unsigned.observedMaxTokens >= unsigned.requestedMaxTokens) return;
  const expected = signature(unsigned, token);
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
    ? parsed.data
    : undefined;
}
