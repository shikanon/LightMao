// Keep logs useful even when fetch only reports "fetch failed". Never print
// request/response bodies, free-form exception messages, or credential-bearing URLs.
const transportCodes = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'EPIPE', 'ABORT_ERR', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function transportCode(error: unknown) {
  for (let depth = 0; depth < 6 && error && typeof error === 'object'; depth++) {
    const current = error as { name?: string; code?: string; cause?: unknown };
    if (current.code && transportCodes.has(current.code)) return current.code;
    if (current.name === 'TimeoutError' || current.name === 'AbortError') return current.name;
    error = current.cause;
  }
}
