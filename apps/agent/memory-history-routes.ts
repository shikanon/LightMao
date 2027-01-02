import { idleBudget, idleDream, nextIdleProject } from './dream-idle.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Store } from '../../packages/shared/store.ts';
import { z } from 'zod';
import {
  decideHistorySnapshot,
  discardHistoryFinding,
  historySnapshots,
  learnFromMemoryHistory,
} from './memory-history-learning.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { discardFailureHint, listFailureHints } from './memory-failure-hints.ts';
import type { ProjectMemoryAuth, ProjectMemoryRouteDeps } from './project-memory-routes.ts';

export function memoryHistoryRoutes(
  app: FastifyInstance,
  store: Store,
  authorize: (req: object, id: string, write: boolean) => Promise<ProjectMemoryAuth>,
  deps: ProjectMemoryRouteDeps,
) {
  const hints = '/local/projects/:id/memory/failure-hints';
  app.get<{ Params: { id: string } }>(hints, async (req, reply) => {
    const { id } = req.params;
    const { owner } = await authorize(req, id, false);
    reply.header('Cache-Control', 'no-store');
    return listFailureHints(store, owner, id);
  });
  app.post<{ Params: { id: string; hint: string } }>(hints + '/:hint', async (req) => {
    const { id, hint } = req.params;
    const { owner } = await authorize(req, id, true);
    z.object({ decision: z.literal('discard') })
      .strict()
      .parse(req.body);
    return discardFailureHint(store, owner, id, hint);
  });
  const budget = '/local/projects/:id/memory/idle-review';
  app.get<{ Params: { id: string } }>(budget, async (req, reply) => {
    const { id } = req.params;
    const { owner } = await authorize(req, id, false);
    reply.header('Cache-Control', 'no-store');
    return idleBudget(store, owner, id);
  });
  app.post<{ Params: { id: string } }>(budget, async (req) => {
    const { id } = req.params;
    const { owner } = await authorize(req, id, true);
    const options = z
      .union([
        z
          .object({
            dailyRuns: z.number().int().min(0).max(3),
            reviewNotes: z.boolean().optional(),
          })
          .strict(),
        z
          .object({
            intervalHours: z.union([z.literal(0), z.literal(3), z.literal(24)]),
            reviewNotes: z.boolean().optional(),
          })
          .strict(),
      ])
      .parse(req.body);
    return 'dailyRuns' in options
      ? idleBudget(store, owner, id, options.dailyRuns, options.reviewNotes)
      : idleBudget(store, owner, id, undefined, options.reviewNotes, options.intervalHours);
  });
  const tick = async (req: FastifyRequest, id: string, owner?: string) => {
    const auth = await authorize(req, id, true);
    // Interval schedules and the shared daily allowance belong to the host.
    if (idleBudget(store, auth.owner, id).nextAt) return { ran: false };
    if ((owner && auth.owner !== owner) || !deps.idle || !deps.dreamComplete) return { ran: false };
    const result = await idleDream(
      store,
      auth.owner,
      id,
      auth.root,
      deps.idle,
      async () => {
        const live = await authorize(req, id, true);
        if (live.owner !== auth.owner || live.root !== auth.root)
          throw Object.assign(Error('项目授权已变化'), { statusCode: 409 });
      },
      async () => deps.dreamComplete!(req, auth),
      deps.idleSignal?.(),
    );
    return { ran: !!result };
  };
  app.post<{ Params: { id: string } }>(budget + '/tick', (req) => tick(req, req.params.id));
  app.post('/local/memory/idle-review/tick', async (req) => {
    z.object({})
      .strict()
      .parse(req.body ?? {});
    if (!deps.idleOwner || !deps.idle?.() || !deps.dreamComplete) return { ran: false };
    const owner = deps.idleOwner(req);
    const project = nextIdleProject(store, owner);
    return project ? tick(req, project, owner) : { ran: false };
  });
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
    const request = z
      .object({
        decision: z.enum(['accept', 'discard']),
        index: z.number().int().nonnegative().optional(),
      })
      .strict()
      .refine((v) => v.index === undefined || v.decision === 'discard')
      .parse(req.body);
    if (request.index !== undefined)
      return discardHistoryFinding(store, auth.owner, id, batch, request.index);
    return decideHistorySnapshot(store, auth.owner, id, auth.root, batch, request.decision);
  });
}
