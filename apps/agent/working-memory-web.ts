import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readWebGuidanceInput, searchWebGuidanceInput } from './web-guidance.ts';
import type { Observation, ObservationInput } from './working-memory-types.ts';

const sha = /^[a-f0-9]{64}$/;
const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const provenance = z.object({
  protocol: z.literal('lightmao-modern-web-guidance-v1'),
  mode: z.literal('official-offline-cli'),
  manifestSha256: z.string().regex(sha),
  grantsPermissions: z.literal(false),
});

const invalidating = new Set([
  'browser_open',
  'browser_action',
  'browser_close',
  'computer_session',
  'computer_action',
  'computer_wait',
]);

export function invalidatesBrowser(name: string) {
  return invalidating.has(name);
}

function readReceipt({ result }: ObservationInput) {
  const [part] = result.content;
  if (result.content.length !== 1 || part?.type !== 'text' || !part.text) return;
  const details = result.details as { failed?: boolean; outcome?: string } | undefined;
  if (details?.failed || (details?.outcome && details.outcome !== 'completed')) return;
  try {
    const data = JSON.parse(part.text);
    if (
      data &&
      typeof data === 'object' &&
      !data.error &&
      !data.refused &&
      !data.requiresObservation
    )
      return data as Record<string, unknown>;
  } catch {
    // A partial summary cannot identify a web observation.
  }
}

/** Built-in search is a pinned offline corpus. Browser pages are transient live
 * observations. Never use the archived control count to infer page equality. */
export function webObservation(input: ObservationInput): Observation | undefined {
  const { name, args, privateViewDigest } = input;
  if (name === 'browser_observe' || name === 'computer_observe') {
    if (!privateViewDigest || !sha.test(privateViewDigest) || args.waitMs) return;
    const page = readReceipt(input);
    if (!page || typeof page.view !== 'string' || !Number.isSafeInteger(page.controls)) return;
    const builtin = name === 'browser_observe';
    if (
      builtin
        ? page.visible !== true && page.background !== true
        : page.source !== 'isolated-browser' && page.source !== 'native-window'
    )
      return;
    const screenshot = builtin ? page.screenshot === true : !!page.width && !!page.height;
    if (args.screenshot && !screenshot) return;
    return {
      kind: 'browser',
      key: fingerprint([name, args.query, screenshot]),
      version: privateViewDigest,
      label: builtin ? '内置浏览器' : '电脑窗口',
      maxAgeMs: 30_000,
    };
  }
  if (name !== 'search_web_guidance' && name !== 'read_web_guidance') return;
  const data = readReceipt(input);
  if (!data) return;
  const source = provenance.safeParse(data.source);
  if (!source.success) return;
  const { manifestSha256 } = source.data;
  if (name === 'search_web_guidance') {
    const parsed = searchWebGuidanceInput.safeParse(args);
    if (
      !parsed.success ||
      parsed.data.query !== data.query ||
      !Array.isArray(data.guides) ||
      data.guides.length > 20 ||
      !data.guides.every((g) => typeof g?.id === 'string' && typeof g.description === 'string')
    )
      return;
    return {
      kind: 'web',
      key: fingerprint([name, data.query]),
      version: fingerprint([manifestSha256, data.guides]),
      label: '离线指南搜索',
    };
  }
  const parsed = readWebGuidanceInput.safeParse(args);
  if (!parsed.success) return;
  const { id, offset = 0, limit = 2400, expectedSha256 } = parsed.data;
  const { text, totalChars, sha256 } = data;
  if (
    data.id !== id ||
    data.offset !== offset ||
    typeof text !== 'string' ||
    typeof totalChars !== 'number' ||
    !Number.isSafeInteger(totalChars) ||
    totalChars < offset ||
    typeof sha256 !== 'string' ||
    !sha.test(sha256) ||
    (expectedSha256 && expectedSha256 !== sha256)
  )
    return;
  const end = offset + text.length;
  if (
    end !== Math.min(offset + limit, totalChars) ||
    data.nextOffset !== (end < totalChars ? end : null)
  )
    return;
  if (
    offset === 0 &&
    end === totalChars &&
    createHash('sha256').update(text).digest('hex') !== sha256
  )
    return;
  return {
    kind: 'web',
    key: fingerprint([name, id]),
    version: fingerprint([manifestSha256, sha256, totalChars]),
    label: '离线指南原文',
    range: [offset, end, totalChars],
  };
}
