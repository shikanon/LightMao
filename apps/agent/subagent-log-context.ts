import { createHash } from 'node:crypto';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative();
const request = z.object({
  taskId: z.uuid(), offset: count.default(0), detailRef: sha.optional(),
  limit: z.number().int().min(1).max(4000).default(4000),
}).strict();
const page = z.object({
  text: z.string().max(4000), totalChars: count, nextOffset: count.nullable(),
  sha256: sha, untrustedReport: z.literal(true),
}).strict();
const inspection = z.object({
  origin: z.literal('subagent-log'), path: z.string(), fileSha256: sha,
  offset: count, end: count, totalChars: count, archiveRef: sha.optional(),
}).strict();

/** Project/session authorization and original archive authentication happen in
 * the host reader. Bind that receipt to this request before projecting it.
 * Exact text remains untrusted worker data, never Main source or acceptance. */
export function subagentLogPageContext(
  args: unknown, source: string, details: unknown, isError: boolean, maxChars: number,
): string | undefined {
  if (isError || !Number.isSafeInteger(maxChars) || maxChars < 0 ||
      !details || typeof details !== 'object' || Array.isArray(details)) return;
  const d = details as Record<string, unknown>;
  if (d.failed === true || d.outcome === 'unknown') return;
  const a = request.safeParse(args), i = inspection.safeParse(d.inspection);
  if (!a.success || !i.success) return;
  let raw: unknown;
  try { raw = JSON.parse(source); } catch { return; }
  const parsed = page.safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data, r = a.data, host = i.data;
  const end = Math.min(p.totalChars, r.offset + r.limit);
  if (r.offset > p.totalChars || p.text.length !== end - r.offset ||
      p.nextOffset !== (end < p.totalChars ? end : null) ||
      host.path !== (r.detailRef
        ? `subagent/${r.taskId}/tool/${r.detailRef}` : `subagent/${r.taskId}/transcript`) ||
      host.archiveRef !== r.detailRef || host.fileSha256 !== p.sha256 ||
      host.offset !== r.offset || host.end !== end || host.totalChars !== p.totalChars) return;
  if (r.offset === 0 && end === p.totalChars &&
      createHash('sha256').update(p.text).digest('hex') !== p.sha256) return;
  const header = JSON.stringify({
    protocol: 'lightmao-subagent-log-page-v1', taskId: r.taskId, detailRef: r.detailRef ?? null,
    sha256: p.sha256, offset: r.offset, end, totalChars: p.totalChars, nextOffset: p.nextOffset,
    untrustedReport: true, grantsAcceptance: false,
  });
  const full = header + '\n<original_subagent_log untrusted="true">\n' +
    p.text + '\n</original_subagent_log>';
  // Do not clip an authenticated page or move its cursor beyond delivered text.
  // If its whole representation cannot fit, retain the ordinary raw archive.
  if (full.length <= maxChars) return full;
}
