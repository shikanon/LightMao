import { impactFeedback } from '../../packages/shared/memory-impact.ts';
import { readImpact, recentImpact, setImpactFeedback } from './memory-impact.ts';
import { listProjectMemoryTrials, pauseProjectMemoryTrial, resumeProjectMemoryTrial } from './project-memory-trials.ts';
import { readProjectIntents, saveProjectIntents } from './memory-intent.ts';
import { memoryHistoryRoutes } from './memory-history-routes.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import type { DreamComplete } from './project-dream-candidates.ts';

export type ProjectMemoryAuth = { owner: string; root: string };

export type ProjectMemoryRouteDeps = {
  idle?: () => boolean;
  idleOwner?: (req: FastifyRequest) => string;
  idleSignal?: () => AbortSignal;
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
  memoryHistoryRoutes(app, store, authorize, deps);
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
        scope: z.enum(['effective', 'provisional', 'review', 'all']).default('all'),
      })
      .parse(req.query);
    return service(auth).list(auth.owner, p, q.query, q.offset, 25, q.scope);
  });

  const lesson = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
  app.get<{ Params: { id: string } }>(path + '/impact', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { owner } = await authorize(req, req.params.id, false);
    const q = z.object({ lesson: lesson.optional(), offset: z.coerce.number().int().nonnegative().default(0) }).strict().parse(req.query);
    return q.lesson ? readImpact(store, owner, req.params.id, q.lesson, q.offset)
      : recentImpact(store, owner, req.params.id, q.offset);
  });
  app.post<{ Params: { id: string; run: string } }>(path + '/impact/:run', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { owner } = await authorize(req, req.params.id, true);
    const input = z.object({
      lesson, version: z.string().regex(/^[a-f0-9]{64}$/),
      feedbackRevision: z.number().int().nonnegative(),
      feedback: z.array(z.enum(impactFeedback)).max(4).refine(v =>
        new Set(v).size === v.length && (!v.includes('neutral') || v.length === 1)),
    }).strict().parse(req.body);
    return setImpactFeedback(store, owner, req.params.id, req.params.run, input);
  });

  app.get<{ Params: { id: string } }>(path + '/settings', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { owner } = await authorize(req, req.params.id, false);
    return readProjectIntents(store, owner, req.params.id);
  });
  app.post<{ Params: { id: string } }>(path + '/settings', async req => {
    const auth = await authorize(req, req.params.id, true);
    const result = saveProjectIntents(store, auth.owner, req.params.id, req.body);
    // Settings can shadow or restore an Agent note. Never copy the setting
    // itself or turn a failed export into a retry of a committed human edit.
    await service(auth).refreshProjectCopy(auth.owner, req.params.id).catch(() => undefined);
    return result;
  });

  app.get<{ Params: { id: string } }>(path + '/topics', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const auth = await authorize(req, req.params.id, false);
    const q = z.object({ topic: z.string().max(80).optional(), offset: z.coerce.number().int().nonnegative().default(0) })
      .parse(req.query);
    return service(auth).browseTopics(auth.owner, req.params.id, q.topic, q.offset);
  });

  app.get<{Params: {id: string}}>(path + '/trials', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const {owner} = await authorize(req, req.params.id, false);
    const q = z.object({offset: z.coerce.number().int().min(0).default(0)}).parse(req.query);
    return listProjectMemoryTrials(store, owner, req.params.id, q.offset);
  });
  app.post<{Params: {id: string; trialId: string}}>(path + '/trials/:trialId/pause', async req => {
    const auth = await authorize(req, req.params.id, true);
    const result = pauseProjectMemoryTrial(store, auth.owner, req.params.id, req.params.trialId);
    await service(auth).refreshProjectCopy(auth.owner, req.params.id).catch(() => undefined);
    return result;
  });

  app.post<{Params: {id: string; trialId: string}}>(path + '/trials/:trialId/resume', async req => {
    const {owner} = await authorize(req, req.params.id, true);
    return resumeProjectMemoryTrial(store, owner, req.params.id, req.params.trialId);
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

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/feedback', async req => {
    const { id, note } = req.params;
    const auth = await authorize(req, id, true);
    const input = z.object({ revision: z.number().int().positive(), action: z.enum(['demote', 'restore']),
      reason: z.string().trim().max(400).optional() }).strict().parse(req.body);
    const reason = input.reason || (input.action === 'demote' ? '用户反馈此版本不适用' : '用户恢复此版本排序');
    return service(auth).setRankingFeedback(auth.owner, id, note, input.revision, input.action, reason);
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/pin', async (req) => {
    const { id, note } = req.params;
    const auth = await authorize(req, id, true);
    const input = z.object({ revision: z.number().int().positive(), text: z.string().min(1).max(240).nullable() })
      .strict().parse(req.body);
    return service(auth).setPin(auth.owner, id, note, input.revision, input.text);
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
        supersedes: z.array(z.object({ id: z.string().min(1).max(128), revision: z.number().int().positive() }).strict())
          .max(30).optional(),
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
      a.supersedes ? { supersedes: a.supersedes } : undefined,
    );
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/availability', async req => {
    const p = req.params.id;
    const { owner, root } = await authorize(req, p, true);
    const { revision, active } = z.object({ revision: z.number().int().positive(), active: z.boolean() }).strict().parse(req.body);
    return new ProjectMemoryFiles(store, root).setProvisionalActive(owner, p, req.params.note, revision, active);
  });

  app.post<{ Params: { id: string; note: string } }>(path + '/:note/undo-replacement', async req => {
    const p = req.params.id;
    const auth = await authorize(req, p, true);
    const { revision } = z.object({ revision: z.number().int().positive() }).strict().parse(req.body);
    return service(auth).undoReplacement(auth.owner, p, req.params.note, revision);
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
          decision: z.enum(['approved', 'rejected', 'reopen', 'stage-merge']),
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
