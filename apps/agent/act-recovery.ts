import type { Store } from '../../packages/shared/store.ts';
import type { AgentPlan, Run, Session } from '../../packages/shared/types.ts';

// A live direct Act owns exactly one continuation slot per session. The Run
// retains the actual input, scope and attachments. No tokens or raw tool
// parameters are copied to the slot.
const kind = 'act-continuation-v1';
type Ticket = {
  id: string;
  ownerId: string;
  projectId: string;
  runId: string;
  revision?: number;
  worktree?: string;
  previous: string[];
  approvalId?: string;
};
export type PlanApproval = {
  sessionId?: string;
  id: string;
  planRevision: number;
  definition: string;
  runId?: string;
  resumedRunId?: string;
};
export function approvalDefinition(plan: AgentPlan) {
  return JSON.stringify({
    objective: plan.objective,
    steps: plan.steps.map(({ id, text, acceptance }) => ({ id, text, acceptance })),
  });
}

export class ActRecovery {
  constructor(private readonly store: Store) {}

  pending() {
    return this.store.list<Ticket>(kind);
  }

  cancel(owner: string, sessionId: string, runId: string) {
    if (this.store.get<Ticket>(kind, sessionId, owner)?.runId === runId)
      this.store.remove(kind, sessionId, owner);
  }

  // Called in SessionService.start's transaction. A racing stop, new user
  // task or second dispatcher must win over an obsolete continuation.
  start(owner: string, session: Session, run: Run, direct: boolean, approvalId?: string) {
    const prior = this.store.get<Ticket>(kind, session.id, owner);
    const previous = run.resumeFromRunId && prior ? [...prior.previous, prior.runId] : [];
    if (
      run.resumeFromRunId &&
      (!prior ||
        prior.runId !== run.resumeFromRunId ||
        prior.projectId !== run.projectId ||
        prior.revision !== session.projectRevision ||
        prior.worktree !== session.worktree?.path ||
        !direct)
    )
      throw Error('中断任务已停止或执行环境变化，未重复启动。');
    if (!direct || run.workMode !== 'act' || run.goalId || run.taskOccurrenceId) {
      if (prior) this.store.remove(kind, session.id, owner);
      return [];
    }
    this.store.put<Ticket>(kind, owner, {
      id: session.id,
      ownerId: owner,
      projectId: run.projectId,
      runId: run.id,
      revision: session.projectRevision,
      worktree: session.worktree?.path,
      previous,
      approvalId: run.resumeFromRunId ? prior?.approvalId : approvalId,
    });
    return previous;
  }

  /** Same transaction as start(). Rebind only the plan owned by the interrupted
   * execution. Its original approval, definition and verification stay intact. */
  resumePlan(owner: string, run: Run) {
    const slot = this.store.get<Ticket>(kind, run.sessionId, owner);
    if (
      !run.resumeFromRunId ||
      slot?.runId !== run.id ||
      slot.previous.at(-1) !== run.resumeFromRunId
    )
      return;
    const plan = this.store.get<AgentPlan>('agent-plan', run.sessionId, owner);
    if (
      !plan ||
      plan.goalId ||
      plan.originRunId !== run.resumeFromRunId ||
      plan.sessionId !== run.sessionId ||
      plan.projectId !== run.projectId
    )
      return;
    if (plan.approvedAt) {
      const approval =
        slot.approvalId && this.store.get<PlanApproval>('plan-execution', slot.approvalId, owner);
      if (
        !approval ||
        approval.runId !== slot.previous[0] ||
        (approval.resumedRunId ?? approval.runId) !== run.resumeFromRunId ||
        plan.revision < approval.planRevision ||
        approvalDefinition(plan) !== approval.definition
      )
        return;
      this.store.put('plan-execution', owner, { ...approval, resumedRunId: run.id });
    }
    // A self-authored Act plan remains unapproved. No approval is synthesized.
    return this.store.put<AgentPlan>('agent-plan', owner, { ...plan, originRunId: run.id });
  }

  input(ticket: Ticket, session: Session | undefined) {
    const { ownerId, projectId, runId } = ticket;
    const source = this.store.get<Run>('run', runId, ownerId);
    if (
      !source ||
      !session ||
      session.id !== ticket.id ||
      source.sessionId !== ticket.id ||
      source.projectId !== projectId ||
      session.projectId !== projectId ||
      session.archivedAt ||
      session.worktree?.path !== ticket.worktree ||
      session.projectRevision !== ticket.revision ||
      session.activeRunId ||
      session.messages.at(-1)?.runId !== runId ||
      source.status !== 'interrupted' ||
      source.stopReason ||
      source.delivery ||
      source.workMode !== 'act' ||
      source.goalId ||
      source.taskOccurrenceId ||
      this.store.get<Ticket>(kind, session.id, ownerId)?.runId !== runId
    )
      return;
    // Run.assetIds already includes messages added to Pi even if the response
    // was then aborted. Replay those attachments only with their original
    // pending message, never also on the resumed main prompt.
    const initial = session.messages.find(
      (m) => m.role === 'user' && m.runId === runId && !m.steering,
    );
    const initialAssets = initial ? initial.assetIds : source.assetIds;
    const applied = session.messages.filter(
      (m) =>
        m.role === 'user' &&
        !m.origin &&
        m.steering?.applied &&
        (m.steering.resumedBy ?? m.runId) === runId,
    );
    return {
      resumeFromRunId: source.id,
      workMode: 'act' as const,
      mode: source.mode,
      prompt: [source.prompt, ...applied.map((m) => m.text)].join('\n\n'),
      boundExpertTeamId: source.expertTeamId,
      browserPreference: source.browserPreference,
      skillIds: source.skillIds,
      referenceIds: source.referenceIds,
      assetIds: [
        ...new Set([...(initialAssets ?? []), ...applied.flatMap((m) => m.assetIds ?? [])]),
      ],
    };
  }

  hint(owner: string, source: Run) {
    const refs = this.store.db
      .prepare(
        `
      SELECT json_extract(data,'$.name') AS tool, json_extract(data,'$.state') AS state, id
      FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.runId')=?
        AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
      ORDER BY (json_extract(data,'$.state')='unknown') DESC, rowid DESC LIMIT 6
    `,
      )
      .all(owner, source.id, source.projectId, source.sessionId);
    return (
      '宿主中断后自动接续原任务，无新增授权。先核对已完成工作、回执和当前状态，再推进剩余步骤。' +
      '未确认的外部操作先查原单，勿重放。原运行 ' +
      source.id +
      (refs.length ? '，优先核对 ' + JSON.stringify(refs) : '')
    );
  }
}
