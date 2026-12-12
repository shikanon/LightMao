import type { FastifyInstance } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import { z } from 'zod';
import {
  decideHistorySnapshot,
  historySnapshots,
  learnFromMemoryHistory,
} from './memory-history-learning.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import type { ProjectMemoryAuth, ProjectMemoryRouteDeps } from './project-memory-routes.ts';

export function memoryHistoryRoutes(
  app: FastifyInstance,
  store: Store,
  authorize: (req: object, id: string, write: boolean) => Promise<ProjectMemoryAuth>,
  deps: ProjectMemoryRouteDeps,
) {
  const path = '/local/projects/:id/memory/history-snapshots';
  app.get<{ Params: { id: string } }>(path, async (req, reply) => {
    const { owner } = await authorize(req, req.params.id, false);
    reply.header('Cache-Control', 'no-store');
    return historySnapshots(store, owner, req.params.id);
  });
  app.post<{ Params: { id: string } }>(path, async (req) => {
    const { id } = req.params;
    const auth = await authorize(req, id, true);
    const input = z
      .object({
        useModel: z.boolean().default(false),
        sessions: z.number().int().min(1).max(100).default(16),
      })
      .strict()
      .parse(req.body ?? {});
    if (!input.useModel)
      return learnFromMemoryHistory(store, auth.owner, id, auth.root, input.sessions);
    if (!deps.dreamComplete) throw Object.assign(new Error('离线模型未配置'), { statusCode: 503 });
    const notes = await new ProjectMemoryFiles(store, auth.root).list(
      auth.owner,
      id,
      '',
      0,
      40,
      'effective',
    );
    return learnFromMemoryHistory(store, auth.owner, id, auth.root, input.sessions, {
      complete: await deps.dreamComplete(req, auth),
      notes,
    });
  });
  app.post<{ Params: { id: string; batch: string } }>(path + '/:batch', async (req) => {
    const { id, batch } = req.params;
    const auth = await authorize(req, id, true);
    const { decision } = z
      .object({ decision: z.enum(['accept', 'discard']) })
      .strict()
      .parse(req.body);
    return decideHistorySnapshot(store, auth.owner, id, auth.root, batch, decision);
  });
}
