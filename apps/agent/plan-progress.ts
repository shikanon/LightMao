import type { AgentPlan, PlanStep } from '../../packages/shared/types.ts';
import { planStepIntent } from './structured-plan.ts';

export function mentionsPlanFile(step: PlanStep, path: string) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\w./-])${escaped}(?=$|[^\\w./-])`, 'u')
    .test(step.text + '\n' + step.acceptance);
}

/**
 * An approval handed to Act is authoritative. In a status batch for the
 * original sequence, do not let a paraphrase replace the approved objective
 * or checks. New operations still need their own target and host evidence.
 */
export function approvedPlanProgress(
  previous: AgentPlan | undefined,
  runId: string | undefined,
  steps: PlanStep[],
) {
  if (!previous?.approvedAt || !runId || previous.originRunId !== runId || previous.goalId ||
    !Array.isArray(steps) || steps.length !== previous.steps.length ||
    !steps.some(step => step.status === 'completed') ||
    steps.some((step, i) => step.id !== previous.steps[i].id)) return;
  return {
    objective: previous.objective,
    steps: steps.map((step, i) => {
      const old = previous.steps[i];
      // A newly-bound operation needs either the unchanged original wording
      // or an explicit target in the approved step, not an unrelated step ID.
      if (!old.action && step.action) {
        const path = step.target?.path;
        if (step.action !== 'read' || !path || !mentionsPlanFile(old, path)) return step;
      }
      return { ...step, text: old.text, acceptance: old.acceptance };
    }),
  };
}

/** A progress update may omit the definition it just submitted.
 * A receipt, even one for the same definition, never comes from this adapter. */
export function planToolSteps(
  steps: PlanStep[],
  previous: AgentPlan | undefined,
): PlanStep[] {
  return steps.map((input) => {
    // Some models emit the optional empty list even on non-file steps.
    const step =
      !input.action && Array.isArray(input.dependsOn) && !input.dependsOn.length
        ? { ...input, dependsOn: undefined }
        : input;
    const old = previous?.steps.find((candidate) => candidate.id === step.id);
    const plain =
      step.action === undefined &&
      step.target === undefined &&
      step.expectedEvidence === undefined &&
      step.dependsOn === undefined &&
      step.editTarget === undefined;
    const same = old && old.text === step.text.trim() && old.acceptance === step.acceptance.trim();
    if (old?.action || old?.editTarget) {
      if (plain && same) return { ...step, ...planStepIntent(old), status: step.status };
      if (plain && (step.status === 'completed' || step.status === 'reported'))
        throw Error(
          `步骤 ${step.id} 原有验收目标。请保留原文和验收条件，或补齐 action、target 和 expectedEvidence 后重新核验。新任务请使用新 ID。`,
        );
    }
    if (plain && step.status === 'completed') return { ...step, status: 'reported' };
    // Retain omitted prerequisites even when the model repeats the evidence
    // address. Never turn a pinned file check into a path-only check.
    if (step.action && ['read', 'edit', 'create'].includes(step.action) && step.target?.path) {
      const prior = old?.action === step.action && old.target?.path === step.target.path
        ? old : undefined;
      const expected = step.expectedEvidence ?? prior?.expectedEvidence ?? [
        { kind: 'file' as const, ref: step.target.path },
      ];
      return {
        ...step,
        expectedEvidence: expected.map(item => {
          const pinned = prior?.expectedEvidence?.find(e => e.kind === item.kind && e.ref === item.ref && e.sha256);
          return pinned && item.sha256 === undefined ? { ...item, sha256: pinned.sha256 } : item;
        }),
        ...(prior?.dependsOn && step.dependsOn === undefined ? { dependsOn: prior.dependsOn } : {}),
      };
    }
    return step;
  });
}

/** Only bounded identifiers and enums enter the system prompt. Free-form plan
 * text, file names, evidence and historical tool output remain outside it. */
export function planProgressHint(plan?: AgentPlan) {
  if (!plan) return '';
  const steps = plan.steps.map((s) => [s.id, s.status, s.action || 'text']);
  return `当前计划 r${plan.revision} [id,status,action] ${JSON.stringify(steps)}。更新时保留原 ID 和验收条件。reported 仅为自报，不能作为完成证据或解除依赖。无需重复提交未变化的计划。`;
}
