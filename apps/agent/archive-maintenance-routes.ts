import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import {
  archiveFtsStatus,
  archiveFtsHasGaps,
  rebuildArchiveFts,
  searchArchiveFts,
} from './archive-fts.ts';
import {
  applyRetention,
  getRetentionConfig,
  listGcReports,
  normalizeRetentionConfig,
  planRetention,
  putRetentionConfig,
  type RetentionConfig,
} from './archive-retention.ts';

type OwnerOf = (req: FastifyRequest) => string;

type RebuildJob = {
  running: boolean;
  indexed: number;
  total: number;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
};

export function archiveMaintenanceRoutes(
  app: FastifyInstance,
  store: Store,
  ownerOf: OwnerOf,
) {
  const ftsPath = '/local/maintenance/archive/fts';
  let rebuildJob: RebuildJob = { running: false, indexed: 0, total: 0 };

  let jobPromise: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let stopped = false;

  function startBackfill(reset = false) {
    if (stopped || jobPromise) return false;
    controller = new AbortController();
    rebuildJob = { running: true, indexed: 0, total: 0, startedAt: new Date().toISOString() };
    jobPromise = rebuildArchiveFts(store.db, {
      reset,
      signal: controller.signal,
      onProgress: (p) => {
        rebuildJob.indexed = p.indexed;
        rebuildJob.total = p.total;
      },
    })
      .then((p) => {
        rebuildJob = { ...rebuildJob, running: false, indexed: p.indexed, total: p.total, finishedAt: new Date().toISOString() };
      })
      .catch((error: Error) => {
        rebuildJob = { ...rebuildJob, running: false, finishedAt: new Date().toISOString(),
          ...(controller?.signal.aborted ? {} : { error: error.message }),
        };
      })
      .finally(() => {
        jobPromise = undefined;
        controller = undefined;
      });
    return true;
  }

  app.get(ftsPath, async () => archiveFtsStatus(store.db));

  app.post(ftsPath + '/rebuild', async (req) => {
    const { reset } = z.object({ reset: z.boolean().default(false) }).strict().parse(req.body ?? {});
    return { started: startBackfill(reset), job: rebuildJob };
  });

  app.get(ftsPath + '/rebuild-status', async () => rebuildJob);

  app.get('/local/maintenance/archive/search', async (req) => {
    const owner = ownerOf(req);
    const q = z
      .object({
        query: z.string().min(1).max(200),
        projectId: z.string().max(120).optional(),
        sessionId: z.string().max(120).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(10),
        offset: z.coerce.number().int().min(0).max(5000).default(0),
        cursor: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
      })
      .parse(req.query);
    return searchArchiveFts(store.db, {
      owner,
      ...(q.projectId ? { projectId: q.projectId } : {}),
      ...(q.sessionId ? { sessionId: q.sessionId } : {}),
      query: q.query,
      limit: q.limit,
      offset: q.offset,
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
    });
  });

  const retentionPath = '/local/maintenance/archive/retention';

  app.get(retentionPath, async (req) => {
    const owner = ownerOf(req);
    return getRetentionConfig(store.db, owner);
  });

  app.put(retentionPath, async (req) => {
    const owner = ownerOf(req);
    const body = z
      .object({
        enabled: z.boolean().optional(),
        archivedSessionHours: z.number().int().min(0).max(87600).optional(),
        payloadDays: z.number().int().min(1).max(3650).optional(),
        sessionDays: z.number().int().min(1).max(3650).optional(),
        minAgeDays: z.number().int().min(0).max(3650).optional(),
        purgeSessions: z.boolean().optional(),
        batchLimit: z.number().int().min(1).max(20000).optional(),
      })
      .strict()
      .parse(req.body ?? {});
    const current = getRetentionConfig(store.db, owner);
    const next: RetentionConfig = normalizeRetentionConfig(owner, { ...current, ...body });
    return putRetentionConfig(store.db, next);
  });

  app.post(retentionPath + '/preview', async (req) => {
    const owner = ownerOf(req);
    z.object({}).strict().optional().parse(req.body ?? {});
    const cfg = getRetentionConfig(store.db, owner);
    return planRetention(store.db, owner, cfg);
  });

  app.post(retentionPath + '/apply', async (req) => {
    const owner = ownerOf(req);
    const body = z
      .object({
        confirm: z.literal(true),
        maxRows: z.number().int().min(1).max(20000).optional(),
      })
      .strict()
      .parse(req.body);
    const cfg = getRetentionConfig(store.db, owner);
    return applyRetention(store.db, owner, cfg, body.maxRows ? { maxRows: body.maxRows } : {});
  });

  app.get(retentionPath + '/reports', async (req) => {
    const owner = ownerOf(req);
    return listGcReports(store.db, owner);
  });
  return {
    startIdleBackfill() {
      if (!stopped && !jobPromise && archiveFtsHasGaps(store.db)) startBackfill();
    },
    async stop() {
      stopped = true;
      controller?.abort();
      await jobPromise;
    },
  };
}
