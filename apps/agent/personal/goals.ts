import type { AgentGoal, AgentPlan } from '../../../packages/shared/types.ts';
import { externalOperationSummary } from '../operation-journal.ts';
import { trackGoal } from '../goal-tracking.ts';
import { personalContextText } from './display.ts';
import { type Account, type Work, reject } from './account.ts';

// Indexed by Goal, not by the first run. An assignment may span many runs and
// reviews, even when a different desktop account is currently active.
type Link = { id: string; account: string; workId: string; revision: number };
const kind = 'personal-goal-link';
export function bindPersonalGoal(a: Account, w: Work, goalId: string) {
  a.store.put<Link>(kind, a.owner, {
    id: goalId,
    account: a.key,
    workId: w.id,
    revision: w.revision,
  });
}

export function releasePersonalGoal(a: Account, w: Work) {
  const id = w.binding?.goalId;
  if (!id) return;
  const link = a.store.get<Link>(kind, id, a.owner);
  if (link?.account === a.key && link.workId === w.id && link.revision === w.revision)
    a.store.remove(kind, id, a.owner);
}

export function assignedWork(a: Account, goalId: string) {
  const link = a.store.get<Link>(kind, goalId, a.owner);
  if (!link) return;
  if (link.account !== a.key) reject(409, '请使用原账号和服务继续目标。');
  const w = a.work(link.workId);
  if (w.binding?.goalId !== goalId || w.revision !== link.revision)
    reject(409, '原目标的委托版本已变化。');
  return w;
}

export function boundGoal(a: Account, w: Work) {
  const b = w.binding;
  if (!b?.goalId) return;
  const g = a.store.get<AgentGoal>('agent-goal', b.goalId, a.owner);
  if (
    !g ||
    g.projectId !== b.projectId ||
    g.sessionId !== b.sessionId ||
    b.projectId !== w.projectId ||
    b.sessionId !== w.sessionId ||
    !g.contractHash ||
    g.contractHash !== b.contractHash
  )
    reject(409, '目标版本或所属项目已变更，请核对原委托。');
  return g;
}

export function goalProgress(a: Account, w: Work, g: AgentGoal) {
  const plan = a.store.get<AgentPlan>('agent-plan', g.sessionId, a.owner);
  const tracker = trackGoal(g, plan, [], g.updatedAt);
  const steps = tracker.plan?.steps;
  const verified = steps?.filter((s) => s.receipt === 'verified').length;
  const result = externalOperationSummary(a.store, {
    ownerId: a.owner,
    projectId: g.projectId,
    sessionId: g.sessionId,
    goalId: g.id,
    workId: w.id,
    workRevision: w.revision,
  });
  const phase = [
    result.confirmed &&
      '已核实 ' + result.confirmed + (w.externalCount ? '/' + w.externalCount : '') + ' 项外部操作',
    result.pending + result.unknown && '待核对 ' + (result.pending + result.unknown) + ' 项',
    result.failed && '明确失败 ' + result.failed + ' 项',
    steps?.length && verified && '已验证步骤 ' + verified + '/' + steps.length,
    g.status === 'reviewing' ? '独立评审中' : personalContextText(tracker.next).slice(0, 125),
  ]
    .filter(Boolean)
    .join(' · ');
  const runId = g.currentRunId ?? g.lastRunId;
  if (phase === w.progress?.phase && runId === w.progress.runId) return;
  // Progress must never invalidate a pending user decision or pause click.
  a.put<Work>('work', { ...w, progress: { phase, runId, seq: (w.progress?.seq ?? 0) + 1 } });
}
