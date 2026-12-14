import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';

import { currentGoalPlan, trackGoal, goalLabels } from './goal-tracking.ts';

export type GoalRequestIntent = 'query' | 'continue' | 'amend' | 'cancel';
export interface GoalRequestDecision {
  action: GoalRequestIntent;
  topic?: 'criteria' | 'collaboration';
  source: 'explicit-user-field' | 'ordinary-user-text';
  reason: string;
}

/** Whole-message matching prevents a progress prefix from swallowing a real
 * appended requirement. An explicit authenticated field is authoritative.
 * Goal-supervisor calls bypass this classifier at the host. */
export function goalRequestIntent(
  prompt: string,
  explicit?: GoalRequestIntent,
): GoalRequestDecision {
  if (explicit)
    return { action: explicit, source: 'explicit-user-field', reason: '用户明确指定请求意图。' };
  const text = prompt
    .trim()
    .replace(/[‘’]/g, "'")
    .replace(/[。.!！?？\s]+$/, '');
  if (
    /^(?:继续(?:当前|原来|上次)?(?:目标|任务)?|恢复(?:目标|任务)?|按原计划继续|continue|resume)$/i.test(
      text,
    )
  )
    return { action: 'continue', source: 'ordinary-user-text', reason: '沿用原目标继续执行。' };
  if (
    /^(?:(?:请)?(?:取消|停止|暂停)(?:当前|这个|原来)?(?:目标|任务|执行|运行)|cancel(?: the)?(?: current)? (?:goal|task|run)|stop(?: the)?(?: current)? (?:goal|task|run))$/i.test(
      text,
    )
  )
    return {
      action: 'cancel',
      source: 'ordinary-user-text',
      reason: '用户明确停止当前目标及协作。',
    };
  // Only normalize polite framing. Match the entire remainder so a question
  // followed by a new requirement still takes the amendment path.
  const question = text
    .replace(/^(?:请问(?:一下)?|麻烦(?:你)?(?:说|讲)一下|请告诉我)[，,、\s]*/u, '')
    .replace(/^(?:现在|目前|当前|这个目标|这个任务|目标|任务)(?:的)?\s*/u, '')
    .replace(/呢$/u, '');
  if (
    /^(?:验收标准(?:是什么|有哪些)|怎么判断完成|如何验收|按什么标准验收|怎样算完成)$/u.test(
      question,
    )
  )
    return {
      action: 'query',
      topic: 'criteria',
      source: 'ordinary-user-text',
      reason: '查看当前目标的验收依据。',
    };
  if (/^(?:谁在做什么|协作进展如何|子任务进度如何|哪些子任务还在运行)$/u.test(question))
    return {
      action: 'query',
      topic: 'collaboration',
      source: 'ordinary-user-text',
      reason: '查询正在执行的协作。',
    };
  if (
    /^(?:进展(?:如何|怎么样)|(?:进度|进展|做|进行)到哪(?:儿|里|一步|个阶段)?了?|卡在哪(?:儿|里|一步)?了?|哪个(?:环节|步骤)(?:还)?卡(?:着|住了)|(?:已经|已)?完成(?:了)?多少(?:了)?|还差什么|还剩(?:下)?哪些(?:任务|工作)|还有哪些(?:任务|工作)?(?:没|未)(?:做|完成)|有哪些阻塞|下一步是什么|完成了吗|状态如何|状态怎么样)$/u.test(
      question,
    ) ||
    /^(?:status|progress|what(?: is|'s) (?:left|blocking progress))$/i.test(text)
  )
    return {
      action: 'query',
      source: 'ordinary-user-text',
      reason: '仅查询进展、协作或剩余工作。',
    };
  if (
    /^(?:(?:请)?(?:问(?:一下)?|告诉我|查看|查询|汇报|报告)?(?:[，,]\s*)?(?:一下)?(?:现在|目前|当前|任务|目标|这个任务|当前任务)?(?:的)?进度(?:怎么样|如何|到哪了|到哪一步了|是什么|情况)?(?:了|呢)?|(?:请问(?:一下)?[，,\s]*)?(?:现在|目前|当前)(?:做到|进行到)哪(?:一步)?了|what(?:'s| is) (?:the )?(?:current )?(?:progress|status)|how is (?:the )?(?:task|goal) (?:going|progressing)|(?:show|report)(?: me)? (?:the )?(?:current )?(?:progress|status))$/i.test(
      text,
    )
  )
    return {
      action: 'query',
      source: 'ordinary-user-text',
      reason: '仅询问当前状态，读取宿主事实。',
    };
  return {
    action: 'amend',
    source: 'ordinary-user-text',
    reason: '普通后续指令作为显式用户补充保留原文。',
  };
}

/** No model inference, evidence revalidation, settlement or lifecycle writes. */
export function goalProgressSnapshot(
  goal: AgentGoal,
  plan: AgentPlan | undefined,
  tasks: SubAgentTask[],
  observedAt: string,
  host?: Parameters<typeof trackGoal>[4],
) {
  const tracking = trackGoal(goal, plan, tasks, observedAt, host);
  const current = currentGoalPlan(goal, plan);
  return {
    source: 'local-host-records' as const,
    ...tracking,
    criteria: current?.steps.map((s) => s.acceptance) ?? [],
    approvedPlan: !!current?.approvedAt,
    goal: {
      id: goal.id,
      status: goal.status,
      contractHash: goal.contractHash,
      contractVersion: goal.contractVersion,
      revision: goal.revision,
      rounds: goal.rounds,
      currentRunId: goal.currentRunId,
      constraintCount: goal.userConstraints?.length ?? 0,
      sourceVersion: goal.runtime?.sourceVersion,
      checkpointId: goal.runtime?.checkpointId,
      validationDebt: goal.runtime?.validationDebt ?? 0,
      reason: goal.reason,
      completion: goal.completion,
    },
    evidence: (goal.runtime?.verifiedEvidence ?? []).map((e) => ({
      kind: e.kind,
      ref: e.ref,
      sourceVersion: e.sourceVersion,
      environmentVersion: e.environmentVersion,
    })),
  };
}

export function goalProgressText(
  snapshot: ReturnType<typeof goalProgressSnapshot>,
  topic?: GoalRequestDecision['topic'],
) {
  const { goal: g, plan, childSummary, gaps, next, handoff } = snapshot;
  const verified = plan?.steps.filter((s) => s.receipt === 'verified').length;
  const reported = plan?.steps.filter((s) => s.receipt === 'reported').length;
  const active = snapshot.children.filter((t) => t.status === 'running' || t.status === 'queued');
  const visible = topic === 'collaboration' ? active : active.slice(0, 4);
  const collaboration = [
    childSummary,
    ...visible.map(
      (t) =>
        `${t.role}（${t.waitingExternal ? '等待外部回执' : t.status === 'running' ? '运行中' : '排队中'}）${t.objective ?? ''}`,
    ),
    active.length > visible.length && '还有其他在途任务，问“谁在做什么？”可查看分工。',
    topic === 'collaboration' &&
      snapshot.omittedChildren > 0 &&
      '任务较多，明细优先列出运行和排队中的任务，最多 24 项。',
  ]
    .filter(Boolean)
    .join('\n');
  if (topic === 'collaboration') return collaboration || '当前目标下没有正在跟进的子任务。';
  if (topic === 'criteria') {
    const source = snapshot.approvedPlan
      ? '已批准计划中的验收标准'
      : 'Agent 根据当前目标拟定的验收标准';
    return [
      snapshot.criteria.length ? source : '当前还没有适用的分步验收标准。',
      ...snapshot.criteria.map((value, i) => `${i + 1}. ${value}`),
      snapshot.assessment && `上次独立评审认为，${snapshot.assessment.explanation}`,
      g.status === 'completed' && g.completion
        ? '已核验实际交付。'
        : '以你的目标和最新补充为准，完成前还要核验实际交付。',
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    `目标${goalLabels[g.status]}，已执行 ${g.rounds} 轮。`,
    handoff && `第 ${handoff.round} 轮，主 Agent 报告${handoff.text.slice(0, 600)}`,
    plan && `计划共 ${plan.steps.length} 步，${verified} 步有当前凭据，${reported} 步仅标记完成。`,
    plan?.focus && g.status === 'active' && `本步验收 · ${plan.focus.acceptance}`,
    snapshot.assessment && `上次独立评审 · ${snapshot.assessment.explanation.slice(0, 420)}`,
    collaboration,
    gaps.length && `待核对 · ${gaps.slice(0, 4).join('，')}`,
    g.status === 'active' && `下一步 · ${next}`,
    g.status !== 'completed' && g.reason,
    !g.completion && '目标尚未通过完整验收。',
  ]
    .filter(Boolean)
    .join('\n');
}
