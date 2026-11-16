import type { AgentGoal } from '../../packages/shared/types.ts';
import type { CollaborationPlan, SubAgentTask } from '../../packages/shared/collaboration.ts';

type WindowTask = Pick<
  SubAgentTask,
  'id' | 'sessionId' | 'projectId' | 'window' | 'goalBinding' | 'orchestrationId' | 'changes'
> & { status: SubAgentTask['status'] | 'unknown' };
export interface NextWindowGuidanceInput {
  enabled: boolean;
  optedOut: boolean;
  goal?: Pick<AgentGoal, 'id' | 'sessionId' | 'projectId' | 'contractHash' | 'status'>;
  plan?: Pick<CollaborationPlan, 'id' | 'projectId' | 'window' | 'revision'>;
  /** Use the complete owner-scoped service index, not the UI's truncated view. */
  tasks: readonly WindowTask[];
  /** Trusted host service projection; never populate from a model Task flag. */
  hostSettled?: (task: WindowTask) => boolean;
}
export interface NextWindowGuidance {
  recommendation: 'advance_window' | 'continue_current' | 'verify_and_merge' | 'reconcile_current';
  window: number;
  revision: number;
  taskIds: string[];
  instruction: string;
}

/** Read-only main-Agent policy. This grants nothing, dispatches nothing and does
 * not classify a model/media submission from a child task's terminal status. */
export function nextWindowGuidance(input: NextWindowGuidanceInput): NextWindowGuidance | undefined {
  const { goal, plan } = input;
  if (!input.enabled || input.optedOut || !goal || goal.status !== 'active' || !plan) return;
  if (
    !goal.contractHash ||
    !/^[a-f0-9]{64}$/.test(goal.contractHash) ||
    plan.id !== goal.sessionId ||
    plan.projectId !== goal.projectId ||
    !Number.isSafeInteger(plan.window) ||
    plan.window < 1 ||
    !Number.isSafeInteger(plan.revision) ||
    plan.revision < 1
  )
    return;
  const matchesGoal = (task: WindowTask) =>
    task.projectId === goal.projectId &&
    task.sessionId === goal.sessionId &&
    task.goalBinding?.goalId === goal.id &&
    task.goalBinding.contractHash === goal.contractHash;
  const automaticHistory = input.tasks.some(
    (task) =>
      matchesGoal(task) &&
      task.window <= plan.window &&
      typeof task.orchestrationId === 'string' &&
      /^[a-f0-9]{64}$/.test(task.orchestrationId),
  );
  if (!automaticHistory) return;
  const current = input.tasks.filter((task) => task.window === plan.window);
  if (!current.length) return;
  const guide = (
    recommendation: NextWindowGuidance['recommendation'],
    instruction: string,
    actionable: readonly WindowTask[] = [],
  ): NextWindowGuidance => ({
    recommendation,
    window: plan.window,
    revision: plan.revision,
    taskIds: actionable.map((task) => task.id),
    instruction,
  });
  const needsReconciliation = current.filter(
    (task) =>
      !matchesGoal(task) ||
      (!['queued', 'running', 'reported', 'verified', 'merged', 'cancelled'].includes(
        task.status,
      ) &&
        !input.hostSettled?.(task)),
  );
  if (needsReconciliation.length)
    return guide(
      'reconcile_current',
      '当前窗口存在契约/归属不匹配、interrupted、stale、contradicted或未知状态。先核对同Goal原任务、日志、实际文件和未决回执，不据此开启新窗口、恢复取消进程或重发旧模型/媒体请求；真实需要取消或安全回滚时仍按现有工具核对后处理。',
      needsReconciliation,
    );
  const running = current.filter((task) => task.status === 'queued' || task.status === 'running');
  if (running.length)
    return guide(
      'continue_current',
      '当前窗口仍有排队或运行任务，继续等待并核对宿主新鲜状态；主Agent推进不冲突的入口与整合。正常pending或暂无交付不是遗留/失败，不能只为解锁取消健康任务，也不滚动新窗口。',
      running,
    );
  const needsReview = current.filter(
    (task) =>
      !input.hostSettled?.(task) &&
      (task.status === 'reported' || (task.status === 'verified' && task.changes.length > 0)),
  );
  if (needsReview.length)
    return guide(
      'verify_and_merge',
      '当前窗口有待核验汇报或尚未合并的变更。先审阅实际私有diff/after和当前源码：可用交付verify_subagent_result后apply_subagent_changes；冲突、过期接口或不适用交付可record_subagent_disposition记录rework/reject及理由，关闭本次源码尝试再规划剩余工作。defer必须指出具体缺失证据，integrate_requested仍须真实核验/合并；口头处置不算结算。处置不代表实现成功、云任务结束或游戏质量通过。不能只为解锁取消健康任务。',
      needsReview,
    );
  return guide(
    'advance_window',
    current.some((task) => task.status === 'stale' && input.hostSettled?.(task))
      ? `当前窗口全部为宿主可核对的结算态：已合并、已取消、已核验无变更或有sealed回执的无交付尝试。无交付不等于任务完成、通过质量验收或可以复用旧结论。先核对原媒体真实终态并复用已完成资产；未知回执仍须调和，取消来源user/unknown的角色不得自动恢复或换名绕过。无交付后的同一工作只有宿主证实新方法且未消费的role/work/method票才可再派；源码变化、新评分ID或计划改名不是新方法。当前revision=${plan.revision}，由宿主按当前合同、权限、真实新证据和独立写路径决定新窗口；不反复空推进。主Agent保留唯一入口、装配和最终验收。`
      : `当前窗口全部是已合并、已取消或已核验且无变更的已知终态；已知终态不等于unknown，不能套用“未知请求禁止重发”而停止所有新工作。先核对原媒体请求的真实终态并复用已完成资产；未知回执仍须调和，不能凭子任务取消推断媒体已结束。按当前revision调用advance_subagent_window({"revision":${plan.revision}})，基于返回的新窗口与剩余目标调整角色，默认分派可独立的素材、表现和验证任务，沿用当前用户约束、接口及独立写路径。主Agent保留唯一入口、装配和最终验收，不重复已完成旧工作。新窗口是新的剩余工作，不是自行恢复已取消进程，也不是重发旧模型或媒体请求；预算、权限、租约和完成验收仍由现有宿主校验。`,
  );
}
