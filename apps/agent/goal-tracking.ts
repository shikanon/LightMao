import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  planCompletionBinding,
  planDependenciesReady,
  readyPlanSteps,
  validPlanCompletion,
} from './structured-plan.ts';
import { readGoalTaskApplicability } from './goal-task-constraint-boundary.ts';

export const goalLabels = {
  active: '进行中',
  reviewing: '独立监护审阅中',
  paused: '已暂停',
  waiting_permission: '等待启用能力',
  completed: '证据已核对',
  blocked: '等待处理',
  budget_limited: '旧任务已暂停',
  credit_limited: '积分已用尽',
  interrupted: '待核对后恢复',
} satisfies Record<AgentGoal['status'], string>;

export const childLabels = {
  queued: '排队中',
  running: '运行中',
  reported: '已交回',
  verified: '已核验',
  merged: '已合并',
  stale: '版本过期',
  contradicted: '有冲突',
  cancelled: '已取消',
  interrupted: '已中断',
} satisfies Record<SubAgentTask['status'], string>;

export function currentGoalPlan(goal: AgentGoal, plan?: AgentPlan) {
  if (!plan || plan.sessionId !== goal.sessionId || plan.projectId !== goal.projectId) return;
  if (plan.goalId === goal.id && goal.contractHash && plan.contractHash === goal.contractHash)
    return plan;
  if (
    !plan.goalId &&
    !plan.contractHash &&
    plan.approvedAt &&
    goal.acceptanceAnchorProvenance === 'approved-plan' &&
    goal.contractVersion === 1 &&
    plan.approvedAt <= goal.createdAt
  )
    return plan;
}

/** The same receipt and dependency rules used by scheduling. Never promote prose. */
export function trackPlan(goal: AgentGoal, saved?: AgentPlan) {
  const plan = currentGoalPlan(goal, saved);
  if (!plan) return null;
  const binding = planCompletionBinding(goal);
  const ready = readyPlanSteps(plan, goal.runtime?.sourceVersion, binding);
  const focus = ready.find((step) => step.status === 'in_progress') ?? ready[0];
  return {
    revision: plan.revision,
    steps: plan.steps.map((step) => ({
      id: step.id,
      status: step.status,
      action: step.action,
      receipt:
        step.status === 'reported' || (step.status === 'completed' && !step.action)
          ? 'reported'
          : step.status !== 'completed'
            ? undefined
            : validPlanCompletion(step, binding) && planDependenciesReady(step, plan.steps, binding)
              ? 'verified'
              : 'stale',
    })),
    ...(focus ? { focus: { id: focus.id, text: focus.text, acceptance: focus.acceptance } } : {}),
  };
}

interface Handoff {
  runId: string;
  round: number;
  at: string;
  text: string;
  dataOnly: true;
  id: string;
  projectId: string;
  sessionId: string;
  contractHash: string;
}
export function readHandoff(store: Store, owner: string, goal: AgentGoal) {
  const entry = store.get<Handoff>('goal-handoff', goal.id, owner);
  if (
    !entry ||
    entry.id !== goal.id ||
    entry.projectId !== goal.projectId ||
    entry.sessionId !== goal.sessionId ||
    entry.contractHash !== goal.contractHash
  )
    return;
  const { runId, round, at, text } = entry;
  return { runId, round, at, text, dataOnly: true as const };
}

/** A validated Main handoff is a report for the next round, never progress or proof. */
export function recordHandoff(
  store: Store,
  owner: string,
  goal: AgentGoal,
  runId: string,
  text: string,
  at: string,
) {
  if (!goal.contractHash || goal.currentRunId !== runId) return;
  store.put('goal-handoff', owner, {
    id: goal.id,
    projectId: goal.projectId,
    sessionId: goal.sessionId,
    contractHash: goal.contractHash,
    runId,
    round: goal.rounds,
    at,
    text,
    dataOnly: true,
  } satisfies Handoff);
}

type TrackingHost = { store: Store; owner: string };
const live = (task: SubAgentTask) => ['running', 'queued'].includes(task.status);

/** Only affects the read-only progress view. In particular, the full session
 * still participates in leases, outstanding obligations and final checks. */
export function currentGoalTasks(goal: AgentGoal, tasks: SubAgentTask[], host?: TrackingHost) {
  let previousContractChildren = 0;
  const scoped = tasks.filter((task) => {
    if (
      task.sessionId !== goal.sessionId ||
      task.projectId !== goal.projectId ||
      !goal.contractHash
    )
      return false;
    if (!task.goalBinding) {
      // Legacy rows without a binding need a host-owned parent and an unamended Goal.
      const parent = host?.store.get<Run>('run', task.parentRunId, host.owner);
      return (
        goal.contractVersion === 1 &&
        parent?.goalId === goal.id &&
        parent.sessionId === goal.sessionId &&
        parent.projectId === goal.projectId
      );
    }
    if (task.goalBinding.goalId !== goal.id) return false;
    if (
      task.goalBinding.contractHash === goal.contractHash ||
      (host &&
        readGoalTaskApplicability(host.store, host.owner, task, goal).state === 'acknowledged')
    )
      return true;
    previousContractChildren++;
    return false;
  });
  scoped.sort(
    (a, b) => Number(live(b)) - Number(live(a)) || b.updatedAt.localeCompare(a.updatedAt),
  );
  return { scoped, previousContractChildren };
}

export function trackGoal(
  goal: AgentGoal,
  saved: AgentPlan | undefined,
  tasks: SubAgentTask[],
  observedAt: string,
  host?: TrackingHost,
) {
  const plan = trackPlan(goal, saved);
  const stalePlan = saved?.goalId === goal.id && !plan;
  const runtime = goal.runtime;
  const { scoped, previousContractChildren } = currentGoalTasks(goal, tasks, host);
  const counts = new Map<SubAgentTask['status'], number>();
  for (const task of scoped) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  const childSummary = [...counts].map(([status, n]) => childLabels[status] + ' ' + n).join(' · ');
  const children = scoped.slice(0, 24).map((task) => ({
    taskId: task.id,
    roleId: task.role.id,
    role: task.role.name,
    objective: task.objective?.slice(0, 120),
    status: task.status,
    goalBinding: task.goalBinding,
    attemptId: task.runtimeAttempt?.id,
    checkpointAt: task.progressCheckpoint?.checkedAt,
    turns: task.turns,
    waitingExternal: live(task) && !!task.progressCheckpoint?.waitingExternal,
  }));
  const review = goal.supervision?.lastReview;
  const gaps: string[] = [];
  if (previousContractChildren) gaps.push(previousContractChildren + ' 项旧版协作未计入当前进度');
  if (stalePlan) gaps.push('旧计划与当前目标或约束版本不一致');
  const stale = plan?.steps.filter((s) => s.receipt === 'stale').length;
  if (stale) gaps.push(stale + ' 项阶段凭据需重新核验');
  if (runtime?.activeErrors.length) gaps.push(runtime.activeErrors.length + ' 项执行错误待处理');
  if (runtime?.conflictedLeases) gaps.push(runtime.conflictedLeases + ' 项共享资源冲突');
  if (runtime?.unresolvedChildren)
    gaps.push('上个检查点有 ' + runtime.unresolvedChildren + ' 项协作结果待核对');
  if (runtime?.validationDebt) gaps.push(runtime.validationDebt + ' 次变更待验证');
  const assessment = review?.outcome === 'completed' ? review.completionAssessment : undefined;
  if (assessment) gaps.push(...assessment.missingEvidence.slice(0, 3));
  const next =
    goal.status !== 'active'
      ? goalLabels[goal.status]
      : runtime?.action === 'rebase' || stalePlan
        ? '按最新目标和版本核对计划'
        : runtime?.action === 'change_strategy'
          ? '按独立评审调整方案'
          : assessment?.missingEvidence.length
            ? '核对评审指出的差距'
            : (plan?.focus?.text ?? (scoped.some(live) ? '跟进协作结果' : '核对目标与交付证据'));
  return {
    observedAt,
    lastProgressAt: runtime?.lastProgressAt,
    next,
    gaps,
    plan,
    stalePlan,
    children,
    childSummary,
    omittedChildren: scoped.length - children.length,
    previousContractChildren,
    ...(assessment ? { assessment: { explanation: assessment.explanation, at: review!.at } } : {}),
    handoff: host && readHandoff(host.store, host.owner, goal),
    grantsAcceptance: false as const,
  };
}
