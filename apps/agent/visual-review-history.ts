import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type {
  VisualPreference,
  VisualReviewList,
  VisualReviewView,
} from '../../packages/shared/visual-review.ts';

export const visualHash = (data: unknown) =>
  createHash('sha256')
    .update(Buffer.isBuffer(data) || typeof data === 'string' ? data : JSON.stringify(data))
    .digest('hex');
export type ReviewScope = { ownerId: string; projectId: string; sessionId: string };
export type StoredReview = {
  id: string;
  view: VisualReviewView;
  objectiveKey: string;
  reviewKey: string;
  modelJobId: string;
  baseId: string;
  candidateId?: string;
  reference?: ReferenceSelector;
  experiment?: string;
  visualPass: boolean;
  rolledBack?: boolean;
};
export type ReferenceSelector =
  | { assetId: string }
  | { referenceId: string; frameId: string; windowIntentId?: string }
  | { artifactId: string };
const reviewKind = 'visual-work-review',
  prefKind = 'visual-work-preference';
const preference = z
  .object({
    choice: z.enum(['baseline', 'candidate', 'neither']),
    note: z.string().trim().max(500).optional(),
    scope: z.enum(['session', 'project', 'global']).default('session'),
  })
  .strict()
  .refine((p) => p.scope === 'session' || !!p.note, '长期偏好需写明适用场景和理由');
const missing = (): never => {
  throw Object.assign(Error('没有可访问的视觉记录'), { statusCode: 404 });
};

export class ReviewHistory {
  private waiting = new Map<string, string>();
  constructor(readonly store: Store) {}
  get(scope: ReviewScope, id: string) {
    const result = this.store.get<StoredReview>(reviewKind, id, scope.ownerId);
    if (
      !result ||
      result.view.projectId !== scope.projectId ||
      result.view.sessionId !== scope.sessionId
    )
      return missing();
    return result;
  }
  recent(scope: ReviewScope, count = 12) {
    const rows = this.store.db
      .prepare(
        "SELECT id FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.view.sessionId')=? AND json_extract(data,'$.view.projectId')=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(reviewKind, scope.ownerId, scope.sessionId, scope.projectId, count) as { id: string }[];
    return rows.map((row) => this.get(scope, row.id));
  }
  proof(scope: ReviewScope, id: string) {
    const row = this.get(scope, id);
    const choice = this.preferences(scope).find((p) => p.reviewId === id);
    if (
      !row.visualPass ||
      row.view.promoted ||
      row.rolledBack ||
      (row.view.verdict
        ? row.view.verdict !== 'pass'
        : row.view.findings.some((f) => f.status !== 'met')) ||
      (choice && choice.choice !== 'baseline') ||
      row.view.decision !== (row.candidateId ? 'baseline' : 'pass')
    )
      throw Error('作品仍有未核实的差距或当前选择与交付版本不一致。');
    return { id, digest: visualHash([row, choice]) };
  }
  verifyProof(
    scope: ReviewScope,
    proof: { id: string; digest: string; pages?: { id: string; digest: string }[] },
    sourceVersion: string,
  ) {
    for (const item of [proof, ...(proof.pages ?? [])]) this.verifyPage(scope, item, sourceVersion);
  }
  private verifyPage(
    scope: ReviewScope,
    proof: { id: string; digest: string },
    sourceVersion: string,
  ) {
    const row = this.get(scope, proof.id);
    if (
      this.proof(scope, proof.id).digest !== proof.digest ||
      row.view.sourceSha256 !== sourceVersion
    )
      throw Error('独立复核期间作品、评审或用户选择发生变化，请重新核验。');
    for (const frame of row.view.frames) this.image(scope, frame.sha256);
  }
  save(scope: ReviewScope, row: StoredReview) {
    if (
      row.view.sessionId !== scope.sessionId ||
      row.view.projectId !== scope.projectId ||
      row.view.id !== row.id
    )
      throw Error('跨会话评审');
    return this.store.put(reviewKind, scope.ownerId, row);
  }
  // Persist only the normalized pixels that were sent to the reviewer. No
  // original attachment URLs, project paths, credentials or arbitrary reads.
  image(scope: ReviewScope, sha: string, bytes?: Buffer) {
    const id = visualHash([scope.ownerId, scope.projectId, scope.sessionId, sha]);
    if (bytes) {
      if (visualHash(bytes) !== sha || bytes.length > 768000) throw Error('图片证据与摘要不一致');
      this.store.put('visual-work-image', scope.ownerId, { id, data: bytes.toString('base64') });
      return bytes;
    }
    const saved = this.store.get<{ data: string }>('visual-work-image', id, scope.ownerId);
    if (!saved) return missing();
    const value = Buffer.from(saved.data, 'base64');
    if (visualHash(value) !== sha) throw Error('评审图片已损坏');
    return value;
  }
  preferences(scope: ReviewScope) {
    return this.store
      .list<VisualPreference>(prefKind, scope.ownerId)
      .filter(
        (p) =>
          p.scope === 'global' ||
          (p.projectId === scope.projectId &&
            (p.scope === 'project' || p.sessionId === scope.sessionId)),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  choose(scope: ReviewScope, reviewId: string, body: unknown) {
    const row = this.get(scope, reviewId);
    const p = preference.parse(body);
    if (p.choice === 'candidate' && !row.candidateId)
      throw Object.assign(Error('本次评审没有候选版本'), { statusCode: 400 });
    const saved: VisualPreference = {
      id: visualHash([scope.ownerId, reviewId]),
      reviewId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      ...p,
      createdAt: new Date().toISOString(),
    };
    return this.store.put(prefKind, scope.ownerId, saved);
  }
  revoke(scope: ReviewScope, id: string) {
    if (!this.preferences(scope).some((p) => p.id === id)) return missing();
    this.store.remove(prefKind, id, scope.ownerId);
    return { ok: true };
  }
  list(scope: ReviewScope): VisualReviewList {
    const preferences = this.preferences(scope);
    const waiting = [...this.waiting.keys()].flatMap((id) => {
      const pending = this.store.get<StoredReview>(reviewKind, id, scope.ownerId);
      return pending &&
        pending.view.sessionId === scope.sessionId &&
        pending.view.projectId === scope.projectId
        ? [pending]
        : [];
    });
    const rows = [...waiting, ...this.recent(scope).filter((r) => !this.waiting.has(r.id))].slice(
      0,
      12,
    );
    return {
      preferences,
      reviews: rows.map(({ view }) => ({
        ...view,
        waitingForPreference:
          this.waiting.has(view.id) && !preferences.some((p) => p.reviewId === view.id),
      })),
    };
  }
  async ask(
    scope: ReviewScope,
    id: string,
    question: string,
    signal: AbortSignal,
    notify: () => void,
  ) {
    signal.throwIfAborted();
    const row = this.get(scope, id);
    const current = () =>
      this.store.get<VisualPreference>(prefKind, visualHash([scope.ownerId, id]), scope.ownerId);
    const prior = current();
    if (prior) return prior;
    if (this.waiting.has(id)) throw Error('已在等待用户选择');
    const token = randomUUID();
    this.waiting.set(id, token);
    try {
      this.save(scope, { ...row, view: { ...row.view, requestedPreference: question } });
      notify();
      while (true) {
        signal.throwIfAborted();
        const answer = current();
        if (answer) return answer;
        await wait(350, undefined, { signal });
      }
    } finally {
      if (this.waiting.get(id) === token) this.waiting.delete(id);
    }
  }
}

export function registerVisualReviewRoutes(
  app: FastifyInstance,
  history: ReviewHistory,
  readScope: (req: FastifyRequest, sessionId: string) => Promise<ReviewScope>,
  capabilities: (
    req: FastifyRequest,
    scope: ReviewScope,
  ) => Promise<{ available: boolean; directVision: boolean }>,
) {
  const url = '/local/sessions/:id/visual-reviews';
  app.get<{ Params: { id: string } }>(url, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const scope = await readScope(req, req.params.id);
    return { ...history.list(scope), ...(await capabilities(req, scope)) };
  });
  app.get<{ Params: { id: string; reviewId: string; frameId: string } }>(
    url + '/:reviewId/frames/:frameId',
    async (req, reply) => {
      const scope = await readScope(req, req.params.id);
      const { view } = history.get(scope, req.params.reviewId);
      const frame = view.frames.find((f) => f.id === req.params.frameId);
      if (!frame) return missing();
      const bytes = history.image(scope, frame.sha256);
      reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff');
      return reply.type(bytes[0] === 137 ? 'image/png' : 'image/jpeg').send(bytes);
    },
  );
  app.post<{ Params: { id: string; reviewId: string } }>(
    url + '/:reviewId/preference',
    async (req) =>
      history.choose(await readScope(req, req.params.id), req.params.reviewId, req.body),
  );
  app.delete<{ Params: { id: string; preferenceId: string } }>(
    '/local/sessions/:id/visual-preferences/:preferenceId',
    async (req) => history.revoke(await readScope(req, req.params.id), req.params.preferenceId),
  );
}
