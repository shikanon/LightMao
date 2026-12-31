const redacted = '<redacted>';

/** Same known-value replacement and sensitive-key families used by MCP/Trace,
 * applied before any provider diagnostic enters durable jobs or tool output. */
function safeText(value: unknown, maximum: number, secrets: readonly string[]) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  // Strip complete URLs before replacing a known value; inserting a redaction
  // marker inside a signed URL must not leave the rest of its query visible.
  let text = String(value)
    .replace(/\b(?:https?|s3|oss|tos):\/\/[^\s"'<>]+/gi, '<url removed>')
    .replace(/\b(?:https?|s3|oss|tos)%3a%2f%2f[^\s"'<>]+/gi, '<url removed>')
    .replace(/\bdata:[^\s"'<>]+/gi, '<data removed>')
    .replace(/\bdata%3a[^\s"'<>]+/gi, '<data removed>');
  for (const secret of secrets.filter(Boolean))
    for (const variant of new Set([
      secret,
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
      Buffer.from(secret).toString('base64'),
      Buffer.from(secret).toString('base64url'),
    ]))
      if (variant) text = text.replaceAll(variant, redacted);
  text = maskCredentials(text);
  return text ? text.slice(0, maximum) : undefined;
}

/** Credential fields are private in both diagnostics and conversation excerpts.
 * Only diagnostics must remove every URL, including public reference links. */
export function maskCredentials(text: string) {
  return text
    .replace(/\bBearer\s+[^\s"',;<>]+/gi, redacted)
    .replace(/\b(?:cookie|set-cookie)\s*[:=][^\r\n]*/gi, `cookie=${redacted}`)
    .replace(
      /\b(?:authorization|proxy-authorization|api[_-]?key|ark[_-]?api[_-]?key|password|secret(?:[_-]?key)?|access[_-]?key(?:[_-]?id)?|token|access[_-]?token|refresh[_-]?token|security[_-]?token|signature|x-amz-signature|x-tos-signature)\s*["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;<>]+)/gi,
      `credential=${redacted}`,
    )
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, redacted)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .trim();
}

// Redact the entire brief before imposing its own transport limit. A short
// diagnostic prefix can omit precisely the latest user correction.
export function safeReviewText(value: string) {
  const text = safeText(value.replace(/\bark-[\w-]{12,}/gi, redacted), 24001, []);
  if (text && text.length > 24000) throw Error('评审目标超过 24000 字，请按交付物拆分核验，未提交图片。');
  return text ?? '核对用户要求的可见质量';
}

/** Bounded plain diagnostic text; never publish an entire tool/provider object. */
export function safeDiagnosticText(value: unknown, maximum = 600, secrets: readonly string[] = []) {
  return safeText(value, Math.min(1200, Math.max(0, maximum)), secrets);
}
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
function token(value: unknown, maximum: number, secrets: readonly string[]) {
  const text = safeText(value, maximum, secrets);
  return text && /^[\w.:[\]/-]+$/.test(text) ? text : undefined;
}

/** Never publishes raw response objects, arbitrary headers, plaintext/HTML or URLs. */
export function providerFailureSummary(
  status: number,
  payload: unknown,
  headers: Pick<Headers, 'get'>,
  secrets: readonly string[] = [],
  bodyOmitted = false,
) {
  const root = object(payload),
    metadata = object(root.ResponseMetadata),
    error = object(root.error ?? root.Error ?? metadata.Error);
  const detail = {
    code: token(error.code ?? error.Code ?? root.code, 96, secrets),
    message: safeText(
      error.message ??
        error.Message ??
        root.message ??
        root.Message ??
        (typeof root.error === 'string' ? root.error : undefined),
      880,
      secrets,
    ),
    param: token(error.param ?? error.Param ?? root.param, 160, secrets),
    requestId: token(
      root.request_id ??
        root.requestId ??
        error.request_id ??
        error.requestId ??
        metadata.RequestId ??
        headers.get('x-request-id') ??
        headers.get('x-tt-logid') ??
        headers.get('x-ark-request-id'),
      160,
      secrets,
    ),
    type: token(error.type ?? root.type, 96, secrets),
    ...(bodyOmitted ? { body: 'omitted_unreadable_or_over_limit' } : {}),
  };
  while (JSON.stringify(detail).length > 1430 && detail.message)
    detail.message = detail.message.slice(0, Math.max(0, detail.message.length - 80));
  return `HTTP ${status} ${JSON.stringify(detail)}`.trim();
}
