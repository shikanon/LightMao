import { interpretMessage } from './intent-model.ts';
import { z } from 'zod';
import type { AgentGoal, AgentPlan, CloudBootstrap } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';

import { currentGoalPlan, trackGoal, goalLabels } from './goal-tracking.ts';

export type GoalRequestIntent = 'query' | 'continue' | 'amend' | 'cancel';
export interface GoalRequestDecision {
  action: GoalRequestIntent;
  topic?: 'criteria' | 'collaboration';
  source: 'explicit-user-field' | 'model';
  reason: string;
}

// Only an existing goal needs a decision before normal inference: amending
// its contract can invalidate ongoing work. Never guess on a provider error.
const interpretation = z
  .object({
    action: z.enum(['query', 'continue', 'amend', 'cancel']),
    topic: z.enum(['criteria', 'collaboration']).optional(),
    quote: z.string().trim().min(1),
  })
  .strict();

export function goalRequestIntent(
  prompt: string,
  explicit?: GoalRequestIntent,
  modelResult?: unknown,
): GoalRequestDecision {
  if (explicit)
    return { action: explicit, source: 'explicit-user-field', reason: '用户明确指定请求意图。' };
  const result = interpretation.safeParse(modelResult);
  if (
    !result.success ||
    !prompt.includes(result.data.quote) ||
    (result.data.action === 'cancel' && result.data.quote !== prompt.trim())
  )
    throw Object.assign(Error('模型未能将目标操作对应到用户原句。原目标保持不变。'), {
      statusCode: 422,
    });
  const { action, topic } = result.data;
  return {
    action,
    ...(action === 'query' && topic && { topic }),
    source: 'model',
    reason: '模型根据用户原句识别目标操作。',
  };
}

export async function interpretGoalRequest(
  apiUrl: string,
  token: string,
  bootstrap: CloudBootstrap,
  goal: AgentGoal,
  prompt: string,
  signal?: AbortSignal,
) {
  const raw = await interpretMessage(
    apiUrl,
    token,
    bootstrap,
    '你是目标调度助手。只判断当前用户消息意图，不执行任务。返回单个 JSON 对象，字段 action 取 query（只询问进度、已有内容或讨论）、continue（按原要求继续）、amend（确实增加或变更要求，包含提问同时追加任务）、cancel（明确要求停止当前目标）。疑问、引用、举例及谈及其他对象的取消不能当停机指令。不确定时用 query。quote 必须逐字摘录当前用户消息中的依据。cancel 时 quote 必须是整条当前消息，包括限定条件。仅查询验收标准或协作分工时可加 topic 字段，值为 criteria 或 collaboration。其他字段省略。目标仅作背景。',
    { goal: goal.objective, status: goal.status, currentUser: prompt },
    signal,
  );
  return goalRequestIntent(prompt, undefined, raw);
}

// A separate, explicitly requested Goal must not reset a held task's budget.
export function replacementDecision(prompt: string, raw: unknown) {
  const result = z
    .object({ distinct: z.boolean(), quote: z.string().trim().min(1) })
    .strict()
    .safeParse(raw);
  return !!(result.success && result.data.distinct && prompt.includes(result.data.quote));
}

export async function identifyNewGoal(
  apiUrl: string,
  token: string,
  bootstrap: CloudBootstrap,
  goal: AgentGoal,
  prompt: string,
) {
  const result = await interpretMessage(
    apiUrl,
    token,
    bootstrap,
    '用户显式选择创建目标，但本会话有受阻或预算耗尽的目标。只判断任务关系，不执行操作。返回 JSON，distinct 仅在明确要新建不同的任务时为 true，继续、改写、追问、举例、重新执行同一个任务或者不确定均为 false。quote 逐字摘录本次用户原话。',
    {
      previousGoal: goal.objective,
      constraints: goal.userConstraints?.map((c) => c.text),
      currentUser: prompt,
    },
  );
  return replacementDecision(prompt, result) ? { id: goal.id, revision: goal.revision } : undefined;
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
