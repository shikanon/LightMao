export interface PromptCacheUsage {
  /** Total prompt tokens, including any cached part. */
  promptTokens?: number;
  /** Undefined means the provider did not report a valid count; zero means a miss. */
  cachedPromptTokens?: number;
}

interface ChatUsage extends PromptCacheUsage {
  completionTokens?: number;
  totalTokens?: number;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Preserve the provider's counts. In particular, do not use an SDK default of zero. */
export function chatUsage(value: unknown): ChatUsage {
  const input = record(value);
  const counts: ChatUsage = {};
  for (const [source, target] of [
    ['prompt_tokens', 'promptTokens'],
    ['completion_tokens', 'completionTokens'],
    ['total_tokens', 'totalTokens'],
  ] as const) {
    const n = input?.[source];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) counts[target] = n;
  }
  const cached = record(input?.prompt_tokens_details)?.cached_tokens;
  if (
    typeof cached === 'number' &&
    Number.isSafeInteger(cached) &&
    cached >= 0 &&
    (counts.promptTokens === undefined || cached <= counts.promptTokens)
  )
    counts.cachedPromptTokens = cached;
  return counts;
}

/** Observe Ark's Chat SSE data lines without changing or retaining the response body. */
export class ChatStreamUsage {
  private decoder = new TextDecoder();
  private pending = '';
  readonly counts: ChatUsage = {};
  done = false;

  push(chunk: Uint8Array) {
    if (this.done) return;
    const text = this.pending + this.decoder.decode(chunk, { stream: true });
    const lines = text.split('\n');
    this.pending = lines.pop() || '';
    for (const line of lines) {
      if (line.length > 512_000)
        throw new RangeError('Upstream event exceeded its accounting limit');
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        this.done = true;
        this.pending = '';
        return;
      }
      try {
        const counts = chatUsage(record(JSON.parse(data))?.usage);
        Object.assign(this.counts, counts);
        if (
          this.counts.promptTokens !== undefined &&
          this.counts.cachedPromptTokens !== undefined &&
          this.counts.cachedPromptTokens > this.counts.promptTokens
        )
          delete this.counts.cachedPromptTokens;
      } catch {
        // An invalid data line is not a usage receipt.
      }
    }
    if (this.pending.length > 512_000)
      throw new RangeError('Upstream event exceeded its accounting limit');
  }
}
