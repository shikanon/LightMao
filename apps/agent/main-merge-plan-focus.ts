import type { AgentGoal, AgentPlan, Run } from '../../packages/shared/types.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { MainChangeReceipt } from './main-change-receipt.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalDigest } from './long-horizon.ts';

const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const uuid = (s: unknown): s is string => typeof s === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(s);
const mergeLead = /^(?:先\s*)?(?:合并|采纳并合并|(?:merge|apply_subagent_changes)\b)/iu;
const conditional = /(?:不要|不能|不应|无需|不再|禁止|避免|是否|要不要|如果|若|\bif\b)/iu;

/** Avoid archive/history reads on requests without an active merge intent. */
export function activeMainMergeStep(plan: AgentPlan | undefined) {
  const step = plan?.steps.find(s => s.status === 'in_progress');
  return step && !step.action && step.text.length <= 4000 && mergeLead.test(step.text.trim()) &&
    !conditional.test(step.text) ? step : undefined;
}

/** The caller supplies the production Main change reader, never model prose.
 * A completed CAS and matching current files warrant plan reconciliation,
 * not a completed acceptance, another merge or a synthesized successor plan. */
export function mainMergePlanFocus(input: {
  goal: AgentGoal;
  run: Run;
  plan?: AgentPlan;
  source: EngineSnapshot;
  changes: MainChangeReceipt;
  tools: readonly string[];
  allowed: boolean;
}): GoalExecutionFocus | undefined {
  const { goal, run, plan, source, changes } = input;
  const step = activeMainMergeStep(plan);
  if (!input.allowed || !input.tools.includes('update_plan') ||
    goal.status !== 'active' || run.status !== 'running' || run.workMode !== 'goal' ||
    goal.currentRunId !== run.id || run.goalId !== goal.id ||
    run.projectId !== goal.projectId || run.sessionId !== goal.sessionId ||
    !sha(goal.contractHash) || goal.runtime?.sourceVersion !== source.sha256 ||
    goalDigest(source.files) !== source.sha256 ||
    ['blocked', 'budget_limited', 'rebase'].includes(goal.runtime.action) ||
    ['unknown', 'exhausted'].includes(goal.creditState?.status ?? '') ||
    !plan || plan.id !== goal.sessionId || plan.sessionId !== goal.sessionId ||
    plan.projectId !== goal.projectId || plan.goalId !== goal.id ||
    plan.contractHash !== goal.contractHash || !Number.isSafeInteger(plan.revision) ||
    !step ||
    changes.protocol !== 'main-change-receipt-v1' || changes.status !== 'available' ||
    changes.diagnosticOnly !== true || changes.grantsAcceptance !== false ||
    changes.binding?.goalId !== goal.id || changes.binding.contractHash !== goal.contractHash ||
    changes.binding.projectId !== goal.projectId || changes.binding.sessionId !== goal.sessionId ||
    changes.current?.runId !== run.id || changes.current.validity !== 'recorded_only')
    return;
  const namedPaths = new Set([...step.text.matchAll(
    /[\w./-]+\.(?:[cm]?js|jsx|tsx?|html?|css|gd|tscn|scn)(?=$|[\s`：:，,。；;、）)])/giu,
  )].map(m => m[0].replace(/^\.\//u, '')));
  if (!namedPaths.size) return;
  const batches = [changes.current, ...changes.recent.filter(batch =>
    batch.validity === 'historical_not_current' && uuid(batch.runId) && batch.runId !== run.id)];
  for (const batch of batches) {
    // A historical checkpoint's sourceVersion is never current source proof.
    // Each complete original CAS group must match the fresh source below.
    const all = batch.operations;
    const groups = [...new Set(all.filter(o => o.tool === 'apply_subagent_changes')
      .map(o => o.archiveRef))].reverse();
    for (const archiveRef of groups) {
      const rows = all.filter(o => o.archiveRef === archiveRef);
      const first = rows[0], merge = first?.mergedFile;
      if (!merge || !sha(archiveRef) || !sha(first.payloadSha256) ||
        !uuid(merge.taskId) || !uuid(merge.checkpointId) ||
        !Number.isSafeInteger(merge.totalFiles) || merge.totalFiles !== rows.length ||
        new Set(rows.map(o => o.path)).size !== rows.length ||
        !rows.some(o => namedPaths.has(o.path)) ||
        rows.some(o => o.tool !== 'apply_subagent_changes' ||
          o.payloadSha256 !== first.payloadSha256 || o.at !== first.at ||
          o.mergedFile?.taskId !== merge.taskId || o.mergedFile.checkpointId !== merge.checkpointId ||
          o.mergedFile.totalFiles !== merge.totalFiles || !sha(o.sha256) ||
          o.sha256 !== o.mergedFile.afterSha256 ||
          !source.files.some(f => f.path === o.path && f.sha256 === o.sha256)))
        continue;
      const planOperation = {
        goalId: goal.id, contractHash: goal.contractHash,
        originalRunId: batch.runId,
        stepId: step.id, taskId: merge.taskId, archiveRef,
        payloadSha256: first.payloadSha256, checkpointId: merge.checkpointId,
        files: rows.map(o => ({ path: o.path, sha256: o.sha256! })),
      };
      // New runs, unrelated source changes and restated/revised plan text must
      // never turn the same successful operation into another opportunity.
      const key = goalDigest(['main-merge-plan-v1', goal.id, goal.contractHash,
        archiveRef, first.payloadSha256, merge.checkpointId]);
      const text = JSON.stringify({
        protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key,
        sourceVersion: source.sha256, planRevision: plan.revision, tools: ['update_plan'],
        planOperation, currentPlan: plan.steps,
        instruction: '当前活动步骤明确要求合并这里列出的文件。原apply_subagent_changes已成功，' +
          '宿主按原工具归档、CAS检查点和当前文件SHA核对了这次操作。' +
          'originalRunId保留实际合并所属轮次；历史回执的sourceVersion不证明当前源码。' +
          '本次先用普通update_plan按这些真实结果核对并保存剩余步骤，不能仅因合并成功把整项验收标为完成。' +
          '运行、入口接线、画面、连续动作和完整同步音频仍按原Goal逐项取证；' +
          '未满足的验收保留为活动或待处理。若validate因入口或依赖失败，安排具体前置修复再运行，' +
          '不要重复合并或只为刷新状态重读同一契约。后续步骤由你依据当前接口、实际错误和原用户目标决定，' +
          '不要新增无证据的通过结论或取消仍正常执行的角色。一次计划保存后按新声明恢复常规工具。',
        grantsPermissions: false, grantsAcceptance: false,
      }).replaceAll('<', '\\u003c');
      if (text.length > 18000) return;
      return { key, sourceVersion: source.sha256, planRevision: plan.revision,
        tools: ['update_plan'], planOperation, editable: [], contextPages: [], text };
    }
  }
}
