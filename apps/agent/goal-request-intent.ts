import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';

export type GoalRequestIntent = 'query' | 'continue' | 'amend' | 'cancel';
export interface GoalRequestDecision {
  action: GoalRequestIntent;
  source: 'explicit-user-field' | 'ordinary-user-text';
  reason: string;
}

/** Whole-message matching prevents a progress prefix from swallowing a real
 * appended requirement. An explicit authenticated field is authoritative.
 * Goal-supervisor calls bypass this classifier at the host. */
export function goalRequestIntent(prompt: string, explicit?: GoalRequestIntent): GoalRequestDecision {
  if (explicit) return { action: explicit, source: 'explicit-user-field', reason: '用户明确指定请求意图。' };
  const text = prompt.trim().replace(/[。.!！?？\s]+$/, '');
  if (/^(?:继续(?:当前|原来|上次)?(?:目标|任务)?|恢复(?:目标|任务)?|按原计划继续|continue|resume)$/i.test(text))
    return { action: 'continue', source: 'ordinary-user-text', reason: '沿用原目标继续执行。' };
  if (/^(?:(?:请)?(?:取消|停止|暂停)(?:当前|这个|原来)?(?:目标|任务|执行|运行)|cancel(?: the)?(?: current)? (?:goal|task|run)|stop(?: the)?(?: current)? (?:goal|task|run))$/i.test(text))
    return { action: 'cancel', source: 'ordinary-user-text', reason: '用户明确停止当前目标及协作。' };
  if (/^(?:(?:请)?(?:问(?:一下)?|告诉我|查看|查询|汇报|报告)?(?:[，,]\s*)?(?:一下)?(?:现在|目前|当前|任务|目标|这个任务|当前任务)?(?:的)?进度(?:怎么样|如何|到哪了|到哪一步了|是什么|情况)?(?:了|呢)?|(?:请问(?:一下)?[，,\s]*)?(?:现在|目前|当前)(?:做到|进行到)哪(?:一步)?了|what(?:'s| is) (?:the )?(?:current )?(?:progress|status)|how is (?:the )?(?:task|goal) (?:going|progressing)|(?:show|report)(?: me)? (?:the )?(?:current )?(?:progress|status))$/i.test(text))
    return { action: 'query', source: 'ordinary-user-text', reason: '仅询问当前状态，读取宿主事实。' };
  return { action: 'amend', source: 'ordinary-user-text', reason: '普通后续指令作为显式用户补充保留原文。' };
}

/** No model inference, evidence revalidation, settlement or lifecycle writes. */
export function goalProgressSnapshot(goal: AgentGoal, plan: AgentPlan | undefined,
  tasks: SubAgentTask[], observedAt: string) {
  const children = tasks.slice(-24).map(task => ({
    taskId: task.id, roleId: task.role.id, status: task.status,
    goalBinding: task.goalBinding, attemptId: task.runtimeAttempt?.id,
    checkpointAt: task.progressCheckpoint?.checkedAt, turns: task.turns,
  }));
  return {
    source: 'local-host-records' as const, observedAt,
    goal: { id: goal.id, status: goal.status, contractHash: goal.contractHash,
      contractVersion: goal.contractVersion, revision: goal.revision, rounds: goal.rounds,
      currentRunId: goal.currentRunId, constraintCount: goal.userConstraints?.length ?? 0,
      sourceVersion: goal.runtime?.sourceVersion, checkpointId: goal.runtime?.checkpointId,
      validationDebt: goal.runtime?.validationDebt ?? 0, reason: goal.reason,
      completion: goal.completion },
    plan: plan ? { revision: plan.revision,
      steps: plan.steps.map(step => ({ id: step.id, status: step.status, action: step.action })) } : null,
    children, omittedChildren: Math.max(0, tasks.length - children.length),
    evidence: (goal.runtime?.verifiedEvidence ?? []).map(e => ({
      kind: e.kind, ref: e.ref, sourceVersion: e.sourceVersion,
      environmentVersion: e.environmentVersion,
    })),
    grantsAcceptance: false as const,
  };
}

export function goalProgressText(snapshot: ReturnType<typeof goalProgressSnapshot>) {
  const g = snapshot.goal, counts = new Map<string, number>();
  for (const child of snapshot.children) counts.set(child.status, (counts.get(child.status) ?? 0) + 1);
  return `当前目标状态：${g.status}；已执行 ${g.rounds} 轮，契约版本 ${g.contractVersion ?? '未登记'}。` +
    (snapshot.children.length ? `子任务：${[...counts].map(([status, count]) => `${status} ${count} 项`).join('，')}。` : '当前没有子任务。') +
    (snapshot.omittedChildren ? `另有 ${snapshot.omittedChildren} 项历史任务，可在协作面板查看。` : '') +
    (g.validationDebt ? `仍有 ${g.validationDebt} 项执行验证债务。` : '') +
    (g.reason ? `宿主记录：${g.reason}` : '') +
    (g.status === 'completed' && g.completion
      ? '宿主已登记完成记录，具体核验范围见目标证据。'
      : '目标尚未通过完整验收。') +
    '本次仅查询状态，不产生新的游戏验收证据。';
}
