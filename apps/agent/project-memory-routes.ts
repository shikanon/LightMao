import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import type { DreamComplete } from './project-dream-candidates.ts';

export type ProjectMemoryAuth = { owner: string; root: string };

export type ProjectMemoryRouteDeps = {
  /** Build the real host-side model caller for an authorized request. */
  dreamComplete?: (
    req: FastifyRequest,
    auth: ProjectMemoryAuth,
  ) => DreamComplete | Promise<DreamComplete>;
};

export function projectMemoryRoutes(
  app: FastifyInstance,
  store: Store,
  authorize: (req: object, id: string, write: boolean) => Promise<ProjectMemoryAuth>,
  deps: ProjectMemoryRouteDeps = {},
) {
  const path = '/local/projects/:id/memory';
  const service = (auth: ProjectMemoryAuth) => new ProjectMemoryFiles(store, auth.root);

  app.get<{ Params: { id: string } }>(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    const q = z
      .object({
        query: z.string().max(200).default(''),
        offset: z.coerce.number().int().nonnegative().default(0),
        scope: z.enum(['effective', 'review', 'all']).default('all'),
      })
      .parse(req.query);
    return service(auth).list(auth.owner, p, q.query, q.offset, 25, q.scope);
  });

  app.get<{ Params: { id: string; note: string } }>(path + '/:note', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    return service(auth).entry(auth.owner, p, req.params.note);
  });

  app.get<{ Params: { id: string; note: string } }>(path + '/:note/source', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    const q = z
      .object({
        offset: z.coerce.number().int().nonnegative().optional(),
        version: z.enum(['display', 'working']).optional(),
      })
      .parse(req.query);
    return service(auth).inspect(auth.owner, p, req.params.note, q.offset ?? 0, q.version === 'working');
  });

  app.get<{ Params: { id: string; note: string } }>(path + '/:note/code', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const auth = await authorize(req, req.params.id, false);
    const query = z.object({
      path: z.string().min(1).max(240),
      offset: z.coerce.number().int().nonnegative().default(0),
    }).parse(req.query);
    return service(auth).inspectReviewCode(auth.owner, req.params.id, req.params.note, query.path, query.offset);
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/review', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    const a = z
      .object({
        revision: z.number().int().positive(),
        status: z.enum(['approved', 'disputed', 'retired', 'candidate']),
        reason: z.string().trim().max(400).optional(),
        replacement: z.string().max(20000).optional(),
      })
      .strict()
      .parse(req.body);
    return service(auth).review(
      auth.owner,
      p,
      req.params.note,
      a.revision,
      a.status,
      a.reason,
      a.replacement,
    );
  });

  app.get<{ Params: { id: string } }>(path + '/queue', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    return service(auth).queue(auth.owner, p);
  });

  app.get<{ Params: { id: string; note: string } }>(path + '/:note/history', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    return service(auth).history(auth.owner, p, req.params.note);
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/audit', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    const a = z
      .object({
        revision: z.number().int().positive(),
        decision: z.enum(['confirm', 'revert']),
        reason: z.string().trim().min(1).max(400).optional(),
      })
      .strict()
      .parse(req.body);
    const svc = service(auth);
    return a.decision === 'confirm'
      ? svc.confirmCorrection(auth.owner, p, req.params.note, a.revision, a.reason)
      : svc.revertCorrection(auth.owner, p, req.params.note, a.revision, a.reason);
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/lock', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    const a = z
      .object({
        revision: z.number().int().positive(),
        locked: z.boolean(),
        reason: z.string().trim().min(1).max(400).optional(),
      })
      .strict()
      .parse(req.body);
    return service(auth).setLocked(
      auth.owner,
      p,
      req.params.note,
      a.revision,
      a.locked,
      a.reason,
    );
  });

  app.post<{ Params: { id: string; attention: string } }>(
    path + '/attention/:attention/dismiss',
    async (req) => {
      const p = req.params.id;
      const auth = await authorize(req, p, true);
      return service(auth).dismissAttention(auth.owner, p, req.params.attention);
    },
  );

  app.post<{ Params: { id: string } }>(path + '/dream', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    z.object({ cursor: z.number().int().nonnegative().default(0) })
      .strict()
      .parse(req.body ?? {});
    return service(auth).dream(auth.owner, p);
  });

  // ---- Model-driven offline correction candidates (human confirmed) ----

  app.post<{ Params: { id: string } }>(path + '/dream-llm', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    if (!deps.dreamComplete)
      throw Object.assign(new Error('离线整合模型未配置'), { statusCode: 503, code: 'DREAM_MODEL_UNAVAILABLE' });
    const a = z
      .object({ limit: z.number().int().min(1).max(6).optional() })
      .strict()
      .parse(req.body ?? {});
    const complete = await deps.dreamComplete(req, auth);
    return service(auth).generateDreamCandidates(auth.owner, p, complete, { limit: a.limit });
  });

  app.get<{ Params: { id: string } }>(path + '/dream-candidates', async (req) => {
    const p = req.params.id;
    const auth = await authorize(req, p, false);
    const q = z
      .object({ status: z.enum(['pending', 'approved', 'rejected']).optional() })
      .parse(req.query);
    return service(auth).listDreamCandidates(auth.owner, p, q.status);
  });

  app.post<{ Params: { id: string; candidate: string } }>(
    path + '/dream-candidates/:candidate/decide',
    async (req) => {
      const p = req.params.id;
      const auth = await authorize(req, p, true);
      const a = z
        .object({
          decision: z.enum(['approved', 'rejected', 'reopen']),
          reason: z.string().trim().max(400).optional(),
        })
        .strict()
        .parse(req.body);
      return service(auth).decideDreamCandidate(
        auth.owner,
        p,
        req.params.candidate,
        a.decision,
        a.reason,
      );
    },
  );
}
