import { z } from 'zod';
import type { GenerationJob, GenerationKind } from '../../packages/shared/types.ts';
import type { GenerationHistoryPage } from '../../packages/shared/generation-history.ts';

const pageSchema = z
  .object({
    protocol: z.literal('generation-history-v1'),
    items: z
      .array(
        z
          .object({
            id: z.uuid(),
            projectId: z.uuid(),
            sessionId: z.uuid(),
            requestId: z.string().regex(/^[\w:-]{1,160}$/u),
            name: z.string().min(1).max(120),
            model: z.string().min(1).max(256),
            createdAt: z.iso.datetime(),
            updatedAt: z.iso.datetime(),
            kind: z.enum(['image', 'video', 'audio']),
            status: z.enum([
              'created',
              'submitting',
              'queued',
              'running',
              'ingesting',
              'completed',
              'failed',
              'unknown',
            ]),
          })
          .passthrough(),
      )
      .max(100),
    nextCursor: z.string().min(1).max(1024).nullable(),
    complete: z.boolean(),
    snapshotRowid: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    observedAt: z.iso.datetime(),
  })
  .strict()
  .refine((page) => page.complete === (page.nextCursor === null), '媒体历史分页终态不一致')
  .refine(
    (page) => page.complete || page.items.length > 0,
    '未完成的媒体历史页没有任何任务，未推断完整范围',
  )
  .refine(
    (page) => page.snapshotRowid > 0 || page.items.length === 0,
    '媒体历史快照与任务数量不一致',
  );
const querySchema = z
  .object({
    projectId: z.uuid(),
    sessionId: z.uuid().optional(),
    kind: z.enum(['image', 'video', 'audio']).optional(),
    layerSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.number().int().min(1).max(100).default(40),
  })
  .strict();

export async function readGenerationHistoryPage(options: {
  projectId: string;
  sessionId?: string;
  kind?: GenerationKind;
  layerSourceSha256?: string;
  cursor?: string;
  limit?: number;
  get: (path: string, signal?: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
}): Promise<GenerationHistoryPage> {
  options.signal?.throwIfAborted();
  const input = querySchema.parse({
    projectId: options.projectId,
    sessionId: options.sessionId,
    kind: options.kind,
    layerSourceSha256: options.layerSourceSha256,
    cursor: options.cursor,
    limit: options.limit,
  });
  const query = new URLSearchParams({ projectId: input.projectId, limit: String(input.limit) });
  for (const key of ['sessionId', 'kind', 'layerSourceSha256', 'cursor'] as const)
    if (input[key] !== undefined) query.set(key, input[key]!);
  const raw = await options.get('/api/generations/history?' + query, options.signal);
  options.signal?.throwIfAborted();
  const page = pageSchema.parse(raw);
  if (
    page.items.length > input.limit ||
    page.items.some(
      (job) =>
        job.projectId !== input.projectId ||
        (input.sessionId && job.sessionId !== input.sessionId) ||
        (input.kind && job.kind !== input.kind) ||
        (input.layerSourceSha256 && job.sourceReferenceSha256 !== input.layerSourceSha256),
    )
  )
    throw Error('媒体历史回执范围或条数与请求不一致');
  if (new Set(page.items.map((job) => job.id)).size !== page.items.length)
    throw Error('媒体历史单页重复任务，未推断完整范围');
  if (input.cursor && page.nextCursor === input.cursor) throw Error('媒体历史游标没有前进');
  return page as GenerationHistoryPage;
}

/** Complete authenticated pagination for host reconciliation/budget accounting.
 * Each page is bounded; an interrupted scan never claims a complete inventory. */
export async function allGenerationHistory(
  options: Omit<Parameters<typeof readGenerationHistoryPage>[0], 'cursor' | 'limit'>,
) {
  const jobs: GenerationJob[] = [],
    seen = new Set<string>(),
    ids = new Set<string>();
  let cursor: string | undefined, snapshot: number | undefined;
  for (;;) {
    options.signal?.throwIfAborted();
    const page = await readGenerationHistoryPage({ ...options, cursor, limit: 100 });
    if (snapshot !== undefined && snapshot !== page.snapshotRowid)
      throw Error('媒体历史快照在分页期间变化');
    snapshot = page.snapshotRowid;
    for (const job of page.items) {
      if (ids.has(job.id)) throw Error('媒体历史分页重复任务，未推断完整范围');
      ids.add(job.id);
      jobs.push(job);
    }
    if (page.complete) return jobs;
    if (!page.nextCursor || seen.has(page.nextCursor))
      throw Error('媒体历史游标没有前进，未重放或推断无产物');
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
