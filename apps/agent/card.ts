import { randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';
import type { Run, Session, WorkflowView } from '../../packages/shared/types.ts';
import {
  emptyCardRef,
  type CardState,
  type CardResult,
  type CardReply,
} from '../../packages/shared/card.ts';

const ref = z.string().regex(/^[a-f0-9]{16}$/);
const id = z.string().regex(/^[a-f0-9]{32}$/);
const resource = z.string().regex(/^[a-zA-Z0-9_:-]{1,128}$/);
const scope = { route: id, ctx: ref };
const projectSession = { project: resource, session: resource };
const attach = z
  .object({
    ...projectSession,
    route: id,
    accessory: id,
    stop: z.boolean(),
    direct: z.boolean(),
  })
  .strict();
const bound = z.object(scope).strict();
const view = z.object({ ...scope, session: resource }).strict();
const query = z.object({ ...scope, id }).strict();
const command = z
  .object({
    ...scope,
    id,
    op: z.literal(3),
    rev: z.int().positive().max(0xffffffff),
    target: ref,
    permit: ref,
  })
  .strict();

export type CardSubject = { owner: string; session: string; project: string };
type CardFacts = {
  session: Session;
  run?: Run;
  workflow: WorkflowView;
  question: boolean;
  independent: boolean;
  projectRevision: number;
};
type Authority = {
  allowStop: boolean;
  read: (subject: CardSubject) => CardFacts;
  run: (subject: CardSubject, runId: string) => Run | undefined;
  /** Must abort synchronously before the first await. */
  interrupt: (subject: CardSubject, runId: string) => void;
};

export function projectCard({ session, run, workflow, question, independent }: CardFacts) {
  const active = session.activeRunId;
  const goal = workflow.goal && run?.goalId === workflow.goal.id ? workflow.goal : undefined;
  const plan = workflow.plan;
  const answer = (state: number, stop = false) => ({
    state,
    stop,
    key: goal?.id ?? run?.id,
    watch: active,
    runId: stop ? active : undefined,
  });
  if (
    workflow.requests.length ||
    goal?.status === 'waiting_permission' ||
    goal?.supervision?.status === 'needs_user' ||
    (plan &&
      !plan.goalId &&
      !plan.approvedAt &&
      plan.originRunId === run?.id &&
      run?.workMode === 'plan' &&
      run.status === 'completed' &&
      !active &&
      plan.steps.some((step) => ['pending', 'in_progress'].includes(step.status)))
  )
    return answer(3);
  if (active && question) return answer(2);
  if (goal) {
    if (goal.currentRunId && goal.currentRunId !== active) return answer(10);
    switch (goal.status) {
      case 'reviewing':
        return answer(4);
      case 'active':
        return answer(1);
      case 'paused':
        return answer(9);
      case 'interrupted':
        return answer(8);
      case 'completed':
        return answer(5);
      default:
        return answer(10);
    }
  }
  if (!run) return answer(session.status === 'idle' && !active ? 0 : 10);
  if (run.goalId || run.workMode === 'goal' || session.status !== run.status) return answer(10);
  if (active)
    return active === run.id && run.status === 'running'
      ? answer(
          1,
          independent &&
            run.workMode === 'act' &&
            !run.taskId &&
            !run.taskOccurrenceId &&
            !run.resumeFromRunId &&
            !session.browserParentId &&
            plan?.originRunId !== run.id,
        )
      : answer(10);
  if (run.status === 'cancelled') return answer(7);
  if (run.status === 'interrupted') return answer(8);
  if (run.status === 'failed' || run.delivery?.status === 'failed') return answer(6);
  if (run.status !== 'completed' || run.delivery || run.workMode === 'plan') return answer(10);
  return answer(5);
}

type Receipt = {
  signature: string;
  result: CardResult;
  runId: string;
  time: number;
};
type Share = CardSubject & {
  route: string;
  accessory: string;
  direct: boolean;
  stop: boolean;
  ctx: string;
  alias: string;
  expires: number;
  projectRevision: number;
  key?: string;
  state?: CardState;
  receipts: Map<string, Receipt>;
  frozen?: string;
};

function reference() {
  let value: string;
  do value = randomBytes(8).toString('hex');
  while (value === emptyCardRef);
  return value;
}

export class CardService {
  private share?: Share;
  constructor(
    private host: Authority,
    private clock = () => performance.now(),
  ) {}

  attach(owner: string, body: unknown): CardReply {
    const input = attach.parse(body);
    const subject = { ...input, owner, stop: input.stop && this.host.allowStop === true };
    const facts = this.host.read(subject);
    const share: Share = {
      ...subject,
      ctx: reference(),
      alias: String.fromCharCode(65 + randomInt(26)) + randomInt(10),
      projectRevision: facts.projectRevision,
      expires: 0,
      receipts: new Map(),
    };
    const result = this.snapshot(share, facts);
    this.share = share;
    return result;
  }

  private lookup(owner: string, input: z.infer<typeof bound>) {
    const share = this.share;
    if (share && share.expires <= this.clock()) this.share = undefined;
    if (
      this.share &&
      share &&
      share.owner === owner &&
      share.route === input.route &&
      share.ctx === input.ctx
    )
      return share;
  }

  private read(s: Share) {
    try {
      return this.host.read(s);
    } catch (error) {
      if (this.share === s) this.share = undefined;
      throw error;
    }
  }

  private snapshot(s: Share, facts = this.read(s)): CardReply {
    if (
      facts.projectRevision !== s.projectRevision ||
      facts.session.id !== s.session ||
      facts.session.projectId !== s.project ||
      facts.session.archivedAt
    ) {
      if (this.share === s) this.share = undefined;
      return { card: null };
    }
    const read = projectCard(facts);
    const old = s.state;
    const allow = s.stop && read.stop && read.runId && read.runId !== s.frozen ? 7 : 3;
    if (!old || old.state !== read.state || old.allow !== allow || s.key !== read.key) {
      s.state = {
        ctx: s.ctx,
        alias: s.alias,
        rev: (old?.rev ?? 0) + 1,
        state: read.state,
        target: !read.key ? emptyCardRef : old && s.key === read.key ? old.target : reference(),
        allow,
        permit: allow & 4 ? reference() : emptyCardRef,
        ttlMs: 20_000,
      };
      s.key = read.key;
    }
    s.expires = this.clock() + 20_000;
    return { card: s.state!, stopGranted: s.stop, ...(s.direct && { watch: read.watch }) };
  }

  view(owner: string, body: unknown): CardReply {
    const input = view.parse(body);
    const s = this.lookup(owner, input);
    if (!s || s.session !== input.session) return { card: null };
    return this.snapshot(s);
  }

  detach(owner: string, body: unknown) {
    if (this.lookup(owner, bound.parse(body))) this.share = undefined;
    return { ok: true };
  }

  private resolve(s: Share, rec: Receipt, facts: CardFacts) {
    if (rec.result.phase !== 1 && rec.result.phase !== 4) return rec.result;
    const run = this.host.run(s, rec.runId);
    if (
      run &&
      run.sessionId === s.session &&
      run.projectId === s.project &&
      run.status !== 'running' &&
      facts.session.activeRunId !== rec.runId
    ) {
      rec.result = { id: rec.result.id, phase: 2, code: run.status === 'cancelled' ? 0 : 8 };
      rec.time = this.clock();
    } else if (this.clock() - rec.time >= 35_000) {
      rec.result = { ...rec.result, phase: 4, code: 7 };
    }
    return rec.result;
  }

  query(owner: string, body: unknown): CardReply {
    const input = query.parse(body);
    const s = this.lookup(owner, input);
    const unknown = { id: input.id, phase: 4, code: 7 };
    if (!s) return { card: null, result: unknown };
    const facts = this.read(s);
    const updated = this.snapshot(s, facts);
    const rec = s.receipts.get(input.id);
    return { ...updated, result: updated.card && rec ? this.resolve(s, rec, facts) : unknown };
  }

  stop(owner: string, body: unknown): CardReply {
    const q = command.parse(body);
    const s = this.lookup(owner, q);
    const denied = (code = 1, current: CardReply = { card: null }) => ({
      ...current,
      result: { id: q.id, phase: 3, code },
    });
    if (!s) return denied();
    const facts = this.read(s);
    const updated = this.snapshot(s, facts);
    if (!updated.card) return denied();
    const existing = s.receipts.get(q.id);
    const signature = JSON.stringify(q);
    if (existing)
      return existing.signature !== signature
        ? denied(6, updated)
        : { ...updated, result: this.resolve(s, existing, facts) };
    const card = updated.card;
    if (!s.stop) return denied(2, updated);
    if (
      !(card.allow & 4) ||
      q.rev !== card.rev ||
      q.target !== card.target ||
      q.permit !== card.permit ||
      q.permit === emptyCardRef ||
      !facts.session.activeRunId
    )
      return denied(1, updated);
    for (const [id, rec] of s.receipts) {
      this.resolve(s, rec, facts);
      if (rec.result.phase === 2 && this.clock() - rec.time >= 120_000) s.receipts.delete(id);
    }
    if (s.receipts.size >= 64) return denied(3, updated);
    // No await between the authority read, permit consumption and interruption.
    const runId = (s.frozen = facts.session.activeRunId);
    const rec = { signature, result: { id: q.id, phase: 1, code: 0 }, runId, time: this.clock() };
    s.receipts.set(q.id, rec);
    const current = this.snapshot(s, facts);
    try {
      this.host.interrupt(s, runId);
    } catch {
      rec.result = { id: q.id, phase: 4, code: 7 };
    }
    return { ...current, result: rec.result };
  }
}
