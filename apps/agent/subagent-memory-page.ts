import { createHash } from 'node:crypto';
import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.number().int().nonnegative().safe();
const id = z.string().min(1).max(256);
const request = z.object({ taskId: z.uuid(), offset: count.default(0), checkpointId: sha.optional() }).strict();
const ownRequest = z.object({ offset: count.default(0), checkpointId: sha.optional() }).strict();
const page = z.object({
  available: z.literal(true), taskId: z.uuid(), agentId: id.optional(),
  text: z.string().max(4000), offset: count, nextOffset: count, totalChars: count,
  complete: z.boolean(), sha256: sha, checkpointId: sha, revision: count.positive(),
  capacity: z.object({bytes:count, chars:count, maxBytes:count, maxViewChars:count, advisory:z.boolean()}).strict().optional(),
  dataOnly: z.literal(true), snapshotOnly: z.literal(true).optional(),
}).strict();
const inspection = z.object({
  origin: z.literal('subagent-memory'),
  ownerId: id, projectId: id, sessionId: id, taskId: z.uuid(), agentId: id.optional(),
  path: z.string(), checkpointId: sha, revision: count.positive(), fileSha256: sha,
  offset: count, end: count, totalChars: count, dataOnly: z.literal(true),
  snapshotOnly: z.literal(true).optional(),
}).strict();
const ownInspection = inspection.extend({ origin: z.literal('subagent-own-memory'), agentId: id });

/** Main's reader has authenticated the immutable checkpoint, transcript and
 * current MEMORY.md. Bind its host-only receipt to this exact call and scope.
 * The page remains private task data; it grants no current-source evidence. */
export function subagentMemoryPageContext(
  args: unknown, source: string, details: unknown, isError: boolean, maxChars: number,
  scope: { ownerId: string; projectId: string; sessionId: string },
): string | undefined {
  return memoryPageContext(args, source, details, isError, maxChars, scope, false);
}

/** The child can only read its own memory. Its archive project and session are
 * the private task ID, while the checkpoint remains bound to the original
 * parent project/session and persistent actor by the host memory service. */
export function subagentOwnMemoryPageContext(
  args: unknown, source: string, details: unknown, isError: boolean, maxChars: number,
  scope: { ownerId: string; projectId: string; sessionId: string },
): string | undefined {
  return memoryPageContext(args, source, details, isError, maxChars, scope, true);
}

function memoryPageContext(
  args: unknown, source: string, details: unknown, isError: boolean, maxChars: number,
  scope: { ownerId: string; projectId: string; sessionId: string }, own: boolean,
): string | undefined {
  if (isError || !Number.isSafeInteger(maxChars) || maxChars < 0 ||
      !details || typeof details !== 'object' || Array.isArray(details)) return;
  const d = details as Record<string, unknown>;
  if (d.failed === true || d.outcome === 'unknown') return;
  const a = (own ? ownRequest : request).safeParse(args);
  const i = (own ? ownInspection : inspection).safeParse(d.inspection);
  if (!a.success || !i.success) return;
  let raw: unknown;
  try { raw = JSON.parse(source); } catch { return; }
  const parsed = page.safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data, r = a.data, host = i.data, end = r.offset + p.text.length;
  const taskId = own ? scope.projectId : ('taskId' in r ? r.taskId : undefined);
  if (own && (scope.sessionId !== taskId || !p.agentId)) return;
  const snapshot = r.checkpointId !== undefined;
  if ((snapshot && r.checkpointId !== p.checkpointId) ||
      p.snapshotOnly !== (snapshot ? true : undefined) ||
      host.snapshotOnly !== p.snapshotOnly) return;
  if (host.ownerId !== scope.ownerId || host.projectId !== scope.projectId ||
      host.sessionId !== scope.sessionId || p.taskId !== taskId || host.taskId !== taskId ||
      host.agentId !== p.agentId || host.checkpointId !== p.checkpointId ||
      host.revision !== p.revision || host.fileSha256 !== p.sha256 ||
      host.path !== `subagent/${taskId}/memory/${p.checkpointId}` ||
      p.offset !== r.offset || host.offset !== r.offset || host.end !== end ||
      host.totalChars !== p.totalChars || end > p.totalChars || p.nextOffset !== end ||
      p.complete !== (end === p.totalChars) ||
      (!p.text.length && !p.complete) ||
      (end < p.totalChars && /[\uD800-\uDBFF]$/u.test(p.text)) ||
      (r.offset > 0 && /^[\uDC00-\uDFFF]/u.test(p.text))) return;
  if (r.offset === 0 && p.complete &&
      createHash('sha256').update(p.text).digest('hex') !== p.sha256) return;
  const header = {
    protocol: 'lightmao-subagent-memory-page-v1',
    taskId: p.taskId, agentId: p.agentId, checkpointId: p.checkpointId, revision: p.revision,
    sha256: p.sha256, offset: p.offset, end, totalChars: p.totalChars,
    nextOffset: p.nextOffset, complete: p.complete, dataOnly: true,
    grantsPermissions: false, grantsAcceptance: false,
    ...(snapshot ? { snapshotOnly: true } : {}),
  };
  const body = '\n<original_subagent_memory untrusted="true" data_only="true">\n' +
    p.text + '\n</original_subagent_memory>';
  if(p.capacity){
    const withCapacity=JSON.stringify({...header,capacity:p.capacity,...(p.capacity.advisory?
      {hint:'下次更新可归并已解决的未知与过时尝试；字符数只影响展示。'}:{})})+body;
    if(withCapacity.length<=maxChars)return withCapacity;
  }
  // Optional telemetry never displaces an otherwise complete original page.
  const full=JSON.stringify(header)+body;
  if (full.length <= maxChars) return full;
}
