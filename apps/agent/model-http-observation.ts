import { transportCode } from '../../packages/shared/transport-code.ts';
import { createHash } from 'node:crypto';
import { ChatStreamUsage, type PromptCacheUsage } from '../../packages/shared/chat-usage.ts';

export const MODEL_HTTP_OBSERVATION_LIMITS = { bytes: 2048, timeoutMs: 200 } as const;
type BodyProof = {
  kind: 'empty' | 'object' | 'array' | 'string' | 'other' | 'unparsed' | 'incomplete';
  complete: boolean;
  observedBytes: number;
  sha256?: string;
  prefixSha256?: string;
  stoppedBy?: 'bytes' | 'deadline' | 'read_error';
  /** A server claim, never a host classification or permission to retry. */
  receipt?: { code?: string; submission?: string; retryAfterMs?: number };
};
export interface ModelHttpObservation {
  protocol: 'model-http-observation-v1';
  attempt: number;
  phase: 'http_request' | 'http_response' | 'fetch_error';
  endpoint: { origin?: string; route: 'chat_completions' | 'other' | 'unavailable' };
  method: string;
  requestBody?: {
    kind: 'utf8_string' | 'bytes' | 'empty' | 'unobserved';
    bytes?: number;
    sha256?: string;
    scope: 'fetch_input_body_only_not_headers_or_wire';
  };
  status?: number;
  durationMs?: number;
  statusText?: string;
  redirected?: boolean;
  headers?: {
    requestId?: string;
    contentType?: string;
    connection?: string;
    contentLength?: number;
  };
  body?: BodyProof;
  error?: { name: string; code?: string; aborted: boolean };
  feeState: 'unverified';
  grantsRetry: false;
  grantsAcceptance: false;
}
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const token = (value: string | null) =>
  value && /^[A-Za-z0-9_.:-]{1,128}$/.test(value) ? value : undefined;

async function bodyProof(response: Response): Promise<BodyProof> {
  if (!response.body)
    return { kind: 'empty', complete: true, observedBytes: 0, sha256: hash(Buffer.alloc(0)) };
  const reader = response.clone().body!.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0,
    complete = false;
  let stoppedBy: BodyProof['stoppedBy'];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Error('metadata deadline')),
      MODEL_HTTP_OBSERVATION_LIMITS.timeoutMs,
    );
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) {
        complete = true;
        break;
      }
      const allowed = Math.min(next.value.length, MODEL_HTTP_OBSERVATION_LIMITS.bytes - bytes);
      if (allowed) chunks.push(next.value.subarray(0, allowed));
      bytes += allowed;
      if (allowed < next.value.length || bytes >= MODEL_HTTP_OBSERVATION_LIMITS.bytes) {
        stoppedBy = 'bytes';
        break;
      }
    }
  } catch (error) {
    stoppedBy =
      error instanceof Error && error.message === 'metadata deadline' ? 'deadline' : 'read_error';
  } finally {
    clearTimeout(timer);
    // Tee cancellation may wait for the original SDK reader: never await it.
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const data = Buffer.concat(chunks);
  if (!complete)
    return {
      kind: 'incomplete',
      complete: false,
      observedBytes: bytes,
      prefixSha256: hash(data),
      stoppedBy,
    };
  const proof: BodyProof = {
    kind: bytes ? 'unparsed' : 'empty',
    complete: true,
    observedBytes: bytes,
    sha256: hash(data),
  };
  if (!bytes) return proof;
  try {
    const value: unknown = JSON.parse(data.toString('utf8'));
    proof.kind = Array.isArray(value)
      ? 'array'
      : value && typeof value === 'object'
        ? 'object'
        : typeof value === 'string'
          ? 'string'
          : 'other';
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const body = value as Record<string, unknown>;
      const receipt: NonNullable<BodyProof['receipt']> = {};
      if (typeof body.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.code))
        receipt.code = body.code;
      if (['not_started', 'unknown', 'started'].includes(String(body.submission)))
        receipt.submission = String(body.submission);
      if (
        typeof body.retryAfterMs === 'number' &&
        Number.isSafeInteger(body.retryAfterMs) &&
        body.retryAfterMs >= 0 &&
        body.retryAfterMs <= 60000
      )
        receipt.retryAfterMs = body.retryAfterMs;
      if (Object.keys(receipt).length) proof.receipt = receipt;
    }
  } catch {
    /* Arbitrary server text is not copied into Trace. */
  }
  return proof;
}

/** Observe non-2xx before the SDK throws, preserving the original request and
 * response. Even a not_started server claim does not authorize replay here. */
export function observeModelHttp(options: {
  fetch?: typeof globalThis.fetch;
  observe: (value: ModelHttpObservation) => void;
  chatUsage?: { url: string; observe: (usage: PromptCacheUsage) => void };
}): typeof globalThis.fetch {
  const transport = options.fetch || globalThis.fetch;
  let attempt = 0;
  return async (input, init) => {
    const number = ++attempt;
    let inputUrl: string | undefined;
    let endpoint: ModelHttpObservation['endpoint'] = { route: 'unavailable' };
    try {
      const url = new URL(input instanceof Request ? input.url : String(input));
      inputUrl = url.href;
      endpoint = {
        origin: url.origin,
        route: /\/chat\/completions\/?$/.test(url.pathname) ? 'chat_completions' : 'other',
      };
    } catch {
      /* Let the real transport diagnose invalid URLs. */
    }
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).slice(0, 16);
    const base = {
      protocol: 'model-http-observation-v1' as const,
      attempt: number,
      endpoint,
      method,
      feeState: 'unverified' as const,
      grantsRetry: false as const,
      grantsAcceptance: false as const,
    };
    let response: Response;
    const body = init?.body;
    const supplied =
      typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : body instanceof Uint8Array
          ? body
          : undefined;
    options.observe({
      ...base,
      phase: 'http_request',
      requestBody: {
        kind:
          typeof body === 'string'
            ? 'utf8_string'
            : supplied
              ? 'bytes'
              : body == null && !(input instanceof Request && input.body)
                ? 'empty'
                : 'unobserved',
        ...(supplied
          ? { bytes: supplied.byteLength, sha256: hash(supplied) }
          : body == null && !(input instanceof Request && input.body)
            ? { bytes: 0, sha256: hash(Buffer.alloc(0)) }
            : {}),
        scope: 'fetch_input_body_only_not_headers_or_wire',
      },
    });
    const started = performance.now();
    try {
      response = await transport(input, init);
    } catch (error) {
      const value = error as { name?: unknown };
      const code = transportCode(error);
      options.observe({
        ...base,
        phase: 'fetch_error',
        durationMs: Math.round(performance.now() - started),
        error: {
          name: typeof value?.name === 'string' ? token(value.name) || 'Error' : 'Error',
          ...(code ? { code } : {}),
          aborted: !!(init?.signal?.aborted || (input instanceof Request && input.signal.aborted)),
        },
      });
      throw error;
    }
    if (!response.ok) {
      const durationMs = Math.round(performance.now() - started);
      const length = response.headers.get('content-length');
      const contentType = response.headers.get('content-type')?.split(';')[0].trim();
      let body: BodyProof;
      try {
        body = await bodyProof(response);
      } catch {
        body = { kind: 'incomplete', complete: false, observedBytes: 0, stoppedBy: 'read_error' };
      }
      options.observe({
        ...base,
        phase: 'http_response',
        durationMs,
        status: response.status,
        statusText: response.statusText.replace(/[\r\n]/g, '').slice(0, 80),
        redirected: response.redirected,
        headers: {
          requestId: token(response.headers.get('x-request-id')),
          ...(contentType && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)
            ? { contentType }
            : {}),
          ...(['close', 'keep-alive'].includes(response.headers.get('connection') || '')
            ? { connection: response.headers.get('connection')! }
            : {}),
          ...(length && /^\d{1,12}$/.test(length) ? { contentLength: Number(length) } : {}),
        },
        body,
      });
    }
    const chat = options.chatUsage;
    if (
      chat &&
      response.ok &&
      response.body &&
      !response.redirected &&
      inputUrl === chat.url &&
      response.url === chat.url &&
      response.headers.get('content-type')?.split(';')[0].trim() === 'text/event-stream'
    ) {
      chat.observe({});
      const receipt = new ChatStreamUsage();
      let observing = true;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            // The SDK reads the original bytes at its own pace. A diagnostics
            // failure must not change model output, cancellation, or retries.
            if (observing) {
              try {
                receipt.push(chunk);
                if (receipt.done) {
                  const { promptTokens, cachedPromptTokens } = receipt.counts;
                  chat.observe({
                    ...(promptTokens !== undefined && { promptTokens }),
                    ...(cachedPromptTokens !== undefined && { cachedPromptTokens }),
                  });
                  observing = false;
                }
              } catch {
                observing = false;
              }
            }
            controller.enqueue(chunk);
          },
        }),
      );
      const observed = new Response(body, response);
      Object.defineProperties(observed, {
        url: { value: response.url },
        redirected: { value: response.redirected },
        type: { value: response.type },
      });
      return observed;
    }
    return response;
  };
}
