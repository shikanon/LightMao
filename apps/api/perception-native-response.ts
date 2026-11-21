import { createHash } from 'node:crypto';

const digest = (raw: Uint8Array) => createHash('sha256').update(raw).digest('hex');

/** Preserve the fetch-visible body bytes before JSON decoding. Headers are
 * fetch-normalized; compressed/socket bytes and TLS identity are not claimed.
 * A cancelled, broken or over-limit stream retains only an explicit prefix. */
export async function capturePerceptionNativeResponse(response: Response) {
  const limit = 512 * 1024; // Same existing perception response boundary.
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let observedBytes = 0, retainedBytes = 0;
  let capture: 'complete' | 'over-boundary' | 'incomplete' | 'body-unavailable' =
    reader ? 'incomplete' : 'body-unavailable';
  try {
    while (reader) {
      const next = await reader.read();
      if (next.done) { capture = 'complete'; break; }
      observedBytes += next.value.byteLength;
      const keep = next.value.subarray(0, Math.max(0, limit - retainedBytes));
      if (keep.length) { chunks.push(keep); retainedBytes += keep.length; }
      if (observedBytes > limit) { capture = 'over-boundary'; break; }
    }
  } catch {
    // No retry or JSON repair; complete-stream identity stays unavailable.
    capture = 'incomplete';
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
  const raw = Buffer.concat(chunks);
  return {
    coverage: 'fetch-visible-body-and-normalized-headers' as const,
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers.entries()],
    capture,
    boundaryBytes: limit,
    observedBytes,
    bodyBytes: raw.length,
    bodyBase64: raw.toString('base64'),
    bodySha256: digest(raw),
    wholeBodySha256: capture === 'complete' ? digest(raw) : null,
  };
}
