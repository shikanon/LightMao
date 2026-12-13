import { currentPersonal, personalReview } from './personal-model.ts';
import timerPromises from 'node:timers/promises';
import { freshGatewayRequestInit } from './fresh-gateway-transport.ts';
import {
  outputLimitHash,
  outputLimitScopeSchema,
  verifyProviderOutputLimitHint,
  type ProviderOutputLimitObservation,
  type ProviderOutputLimitScope,
} from '../../packages/shared/provider-output-limit.ts';

export type GatewayWaitReceipt = {
  code: 'MODEL_CAPACITY_WAIT' | 'MODEL_RATE_WAIT';
  retryAfterMs: number;
  submission: 'not_started';
};
/** Host callbacks only. A model payload cannot install a transport observer. */
export type GatewayTransportHooks = {
  onAttempt?: () => void;
  onWait?: (receipt: GatewayWaitReceipt) => void;
  outputLimitScope?: () => ProviderOutputLimitScope | undefined;
  onOutputLimit?: (receipt: ProviderOutputLimitObservation) => void;
};

async function observeOutputLimit(
  response: Response,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  endpoint: URL,
  hooks: GatewayTransportHooks,
) {
  if (
    response.status !== 400 ||
    !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '') ||
    response.url !== endpoint.href ||
    response.redirected ||
    endpoint.pathname !== '/api/v1/chat/completions' ||
    !hooks.onOutputLimit ||
    typeof init?.body !== 'string'
  )
    return;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const scope = outputLimitScopeSchema.parse(hooks.outputLimitScope?.());
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    const token = /^Bearer ([^\s]+)$/i.exec(headers.get('authorization') || '')?.[1];
    if (!token || (init.method || 'GET').toUpperCase() !== 'POST') return;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('diagnostic deadline')), 200);
    });
    reader = response.clone().body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 2048) return;
      chunks.push(next.value);
    }
    if (init.signal?.aborted) return;
    const body = Buffer.concat(chunks);
    const parsed = JSON.parse(body.toString('utf8'));
    const hint = verifyProviderOutputLimitHint(parsed.providerOutputLimit, token);
    const hintScope = hint && { ...hint.scope };
    if (hintScope) delete (hintScope as Partial<typeof hintScope>).spanId;
    if (
      !hint ||
      JSON.stringify(scope) !== JSON.stringify(hintScope) ||
      hint.scope.sourceRunId !== headers.get('x-lightmao-trace-id') ||
      hint.scope.spanId !== headers.get('x-lightmao-span-id') ||
      hint.gatewayRequestId !== response.headers.get('x-request-id') ||
      hint.gatewayRequestId !== parsed.requestId ||
      hint.modelId !== decodeURIComponent(response.headers.get('x-lightmao-model-id') || '') ||
      hint.modelId !== decodeURIComponent(headers.get('x-lightmao-expected-model') || '') ||
      String(hint.modelRevision) !== response.headers.get('x-lightmao-model-revision') ||
      String(hint.modelRevision) !== headers.get('x-lightmao-expected-model-revision') ||
      hint.gatewayBodySha256 !== outputLimitHash(init.body) ||
      hint.requestedMaxTokens !== JSON.parse(init.body).max_tokens
    )
      return;
    hooks.onOutputLimit({
      hint,
      gatewayOrigin: endpoint.origin,
      requestBodySha256: outputLimitHash(init.body),
      responseBodySha256: outputLimitHash(body),
      responseBodyBytes: bytes,
      complete: true,
      grantsRetry: false,
      feeState: 'unverified',
    });
  } catch {
    // An unverifiable hint never changes the original SDK error or permits replay.
  } finally {
    clearTimeout(timer);
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

/** Wait only on an authenticated gateway's explicit BEFORE-submission rejection.
 * Upstream 429s, lost responses and network errors are never retried here. */
export function gatewayFetch(
  options: GatewayTransportHooks & {
    backend: string;
    completionPath?: '/api/v1/chat/completions' | '/api/v1/context-recomposition/chat/completions';
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  },
): typeof globalThis.fetch {
  const transport = options.fetch || globalThis.fetch;
  const endpoint = new URL(
    options.backend.replace(/\/$/, '') + (options.completionPath || '/api/v1/chat/completions'),
  );
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const personal = currentPersonal();
    if (personal && url.href === endpoint.href) {
      options.onAttempt?.();
      return personalReview(personal, init);
    }
    for (;;) {
      options.signal?.throwIfAborted();
      init?.signal?.throwIfAborted();
      // The previous verified wait has ended. Dispatch may now be accepted or
      // become unknown, so a host model-response deadline starts before sending.
      options.onAttempt?.();
      const response = await transport(
        input instanceof Request ? input.clone() : input,
        freshGatewayRequestInit(input, init, endpoint),
      );
      if (url.href === endpoint.href && response.status === 400)
        await observeOutputLimit(response, input, init, endpoint, options);
      if (response.status !== 429 || url.href !== endpoint.href) return response;
      const copy = response.clone();
      let receipt: any;
      try {
        const reader = copy.body?.getReader();
        let body = '';
        if (reader)
          try {
            const decoder = new TextDecoder();
            for (;;) {
              const next = await reader.read();
              if (next.done) break;
              body += decoder.decode(next.value, { stream: true });
              if (body.length > 2048) break;
            }
          } finally {
            void reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        receipt = body.length <= 2048 ? JSON.parse(body) : undefined;
      } catch {
        return response;
      }
      if (
        !['MODEL_CAPACITY_WAIT', 'MODEL_RATE_WAIT'].includes(receipt?.code) ||
        receipt.submission !== 'not_started' ||
        !Number.isInteger(receipt.retryAfterMs) ||
        receipt.retryAfterMs < 1 ||
        receipt.retryAfterMs > 60000
      )
        return response;
      await response.body?.cancel();
      options.onWait?.({
        code: receipt.code,
        retryAfterMs: receipt.retryAfterMs,
        submission: 'not_started',
      });
      await timerPromises.setTimeout(receipt.retryAfterMs, undefined, {
        signal: AbortSignal.any([
          ...(options.signal ? [options.signal] : []),
          ...(init?.signal ? [init.signal] : []),
        ]),
      });
    }
  };
}
