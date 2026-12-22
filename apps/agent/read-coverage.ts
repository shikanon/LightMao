import { posix } from 'node:path';
import { z } from 'zod';
import type { GoalFileInspection, GoalReadCoverage } from '../../packages/shared/long-horizon.ts';

/** Private review/working memory is useful reference data, never Main source
 * inspection or verified progress. In particular, re-reading its archive under
 * a new tool-call/ref must not mint another investigation. */
export function isPrivateReferenceTool(name: string) {
  return [
    'read_subagent_changes',
    'read_subagent_memory',
    'read_subagent_task_context',
    'update_subagent_memory',
    'record_subagent_disposition',
  ].includes(name);
}

const privateSha = z.string().regex(/^[a-f0-9]{64}$/u);
export const subagentChangeInspectionSchema = z
  .object({
    origin: z.literal('subagent-changes'),
    taskId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
    path: z.string().min(1).max(400),
    view: z.enum(['diff', 'before', 'after']),
    sourceSha256: privateSha,
    beforeSha256: privateSha.nullable(),
    afterSha256: privateSha.nullable(),
    fileSha256: privateSha,
    offset: z.number().int().nonnegative().safe(),
    end: z.number().int().nonnegative().safe(),
    totalChars: z.number().int().nonnegative().safe(),
    archiveRef: privateSha,
    referenceOnly: z.literal(true),
  })
  .strict()
  .refine(
    (page) =>
      page.offset <= page.end && page.end <= page.totalChars && page.end - page.offset <= 4000,
  );

/** Shape/range binding for a builtin private page. The archive additionally
 * checks owner-scoped Task/base/branch records. This intentionally does NOT
 * produce GoalFileInspection: even a valid page grants no current-source truth. */
export function privateChangePageBinding(
  raw: unknown,
  args: unknown,
  host: unknown,
  scope: { projectId: string; sessionId: string },
) {
  const inspection = subagentChangeInspectionSchema.safeParse(host);
  const request = z
    .object({
      taskId: z.string(),
      path: z.string(),
      view: z.enum(['diff', 'before', 'after']).default('diff'),
      offset: z.number().int().nonnegative().safe().default(0),
      limit: z.number().int().min(1).max(4000).default(4000),
      ref: privateSha.optional(),
    })
    .strict()
    .safeParse(args);
  const parsed = z
    .object({
      version: z.literal('subagent-change-review-v1'),
      taskId: z.string(),
      projectId: z.string(),
      sessionId: z.string(),
      taskStatus: z.string(),
      status: z.enum(['sealed', 'not_final']),
      baseSourceSha256: privateSha,
      privateSourceSha256: privateSha,
      mainSourceSha256: privateSha,
      view: z.enum(['diff', 'before', 'after']),
      ref: privateSha,
      sha256: privateSha,
      text: z.string().max(4000),
      offset: z.number().int().nonnegative().safe(),
      nextOffset: z.number().int().nonnegative().safe().nullable(),
      totalChars: z.number().int().nonnegative().safe(),
      file: z
        .object({
          path: z.string(),
          beforeSha256: privateSha.nullable(),
          afterSha256: privateSha.nullable(),
        })
        .passthrough(),
      referenceOnly: z.literal(true),
      grantsAcceptance: z.literal(false),
      grantsPermissions: z.literal(false),
      applied: z.literal(false),
      contentStatus: z.literal('text'),
    })
    .passthrough()
    .safeParse(raw);
  if (!inspection.success || !request.success || !parsed.success) return;
  const i = inspection.data,
    a = request.data,
    p = parsed.data;
  try {
    if (normalizeReadPath(a.path) !== a.path) return;
  } catch {
    return;
  }
  if (
    p.projectId !== scope.projectId ||
    p.sessionId !== scope.sessionId ||
    p.taskId !== a.taskId ||
    i.taskId !== a.taskId ||
    p.file.path !== a.path ||
    i.path !== a.path ||
    /[\\\0]/u.test(a.path) ||
    p.view !== a.view ||
    i.view !== a.view ||
    p.ref !== i.archiveRef ||
    p.sha256 !== i.fileSha256 ||
    p.privateSourceSha256 !== i.sourceSha256 ||
    p.file.beforeSha256 !== i.beforeSha256 ||
    p.file.afterSha256 !== i.afterSha256 ||
    p.offset !== a.offset ||
    i.offset !== a.offset ||
    p.totalChars !== i.totalChars ||
    p.text.length !== i.end - i.offset ||
    p.text.length > a.limit ||
    p.nextOffset !== (i.end < p.totalChars ? i.end : null) ||
    (a.ref !== undefined && a.ref !== p.ref)
  )
    return;
  return { page: p, inspection: i };
}

export const inspectionSchema = z
  .object({
    origin: z.enum(['project-file', 'tool-archive', 'subagent-log']).optional(),
    path: z.string().min(1).max(400),
    fileSha256: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().int().min(0),
    end: z.number().int().min(0),
    totalChars: z
      .number()
      .int()
      .min(0)
      .max(16 * 1024 * 1024),
    archiveRef: z.string().min(1).max(160).optional(),
  })
  .strict()
  .refine((v) => v.offset <= v.end && v.end <= v.totalChars)
  .refine((v) => {
    if (v.origin !== 'subagent-log') return true;
    const match =
      /^subagent\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/(?:transcript|tool\/([a-f0-9]{64}))$/.exec(
        v.path,
      );
    return !!match && (match[1] ? v.archiveRef === match[1] : v.archiveRef === undefined);
  }, 'Invalid host subagent-log path or archive reference');

/** The builtin wrapper already checks owner/project/session; bind its exact
 * host-provided page to the actual task, optional detail ref and requested range. */
export function subagentInspectionMatches(inspection: GoalFileInspection, raw: unknown) {
  if (inspection.origin !== 'subagent-log' || !raw || typeof raw !== 'object') return false;
  const args = raw as { taskId?: unknown; detailRef?: unknown; offset?: unknown };
  if (
    typeof args.taskId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args.taskId)
  )
    return false;
  if (
    args.detailRef !== undefined &&
    (typeof args.detailRef !== 'string' || !/^[a-f0-9]{64}$/.test(args.detailRef))
  )
    return false;
  const path = `subagent/${args.taskId}/${args.detailRef === undefined ? 'transcript' : 'tool/' + args.detailRef}`;
  return inspection.path === path && inspection.offset === (args.offset ?? 0);
}

export function normalizeReadPath(path: string) {
  const normalized = posix.normalize(path.replaceAll('\\', '/'));
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.includes('\0')
  )
    throw Error('Invalid project inspection path');
  return normalized;
}
/** Exact UTF-16 character offsets match read_file's host paging contract. */
export function mergeReadCoverage(previous: GoalReadCoverage[], raw: GoalFileInspection) {
  const inspection = inspectionSchema.parse(raw);
  const path = normalizeReadPath(inspection.path);
  const entries = previous.map((entry) => ({
    ...entry,
    ranges: entry.ranges.map((range) => [...range] as [number, number]),
    archiveRefs: [...entry.archiveRefs],
  }));
  const existing = entries.find(
    (entry) => entry.path === path && entry.fileSha256 === inspection.fileSha256,
  );
  if (existing && existing.totalChars !== inspection.totalChars)
    throw Error('Inspection length differs for the same file hash');
  const old = existing?.ranges || [];
  const before = old.reduce((sum, [start, end]) => sum + end - start, 0);
  const ranges: [number, number][] = [];
  for (const [start, end] of [...old, [inspection.offset, inspection.end] as [number, number]].sort(
    (a, b) => a[0] - b[0],
  )) {
    if (start === end) continue;
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  // This is the durable exact ledger. Only its model-facing projection is
  // bounded: a storage cutoff would misclassify a new file or page as a loop.
  const refs = [
    ...new Set([
      ...(existing?.archiveRefs || []),
      ...(inspection.archiveRef ? [inspection.archiveRef] : []),
    ]),
  ].slice(-8);
  const entry: GoalReadCoverage = {
    path,
    fileSha256: inspection.fileSha256,
    totalChars: inspection.totalChars,
    ranges,
    archiveRefs: refs,
  };
  if (existing) entries[entries.indexOf(existing)] = entry;
  else entries.push(entry);
  return {
    coverage: entries,
    newChars: ranges.reduce((sum, [start, end]) => sum + end - start, 0) - before,
  };
}

// Per tool set, not a durable claim about the model's memory or task progress.
// Retain only offsets. A re-read always returns the actual, freshly read text.
export function createPageGuidance() {
  const seen = new Map<string, GoalReadCoverage>();
  return (raw: unknown) => {
    const parsed = inspectionSchema.safeParse(raw);
    if (!parsed.success) return;
    const page = parsed.data;
    if (!page.path || page.path.includes('\\') || page.offset === page.end) return;
    try {
      const path = normalizeReadPath(page.path);
      const prior = seen.get(path);
      const same = prior?.fileSha256 === page.fileSha256 && prior.totalChars === page.totalChars;
      const {
        coverage: [current],
        newChars,
      } = mergeReadCoverage(same ? [prior] : [], page);
      seen.delete(path);
      if (current.ranges.length <= 128) seen.set(path, current);
      if (seen.size > 64) seen.delete(seen.keys().next().value!);
      if (!same || newChars === page.end - page.offset) return;
      const [start, end] = current.ranges[0];
      const next = start === 0 ? end : 0;
      return {
        newChars,
        nextUnreadOffset: next === page.totalChars ? null : next,
        hint:
          next === page.totalChars
            ? '这一版本已全部返回。除非需要核对具体内容，请推进下一步，避免循环读取。'
            : '部分内容已返回。如需补全，可从 nextUnreadOffset 读取，避免重复分页。',
      };
    } catch {
      // Advisory metadata must never change whether a file can be read.
      return;
    }
  };
}
