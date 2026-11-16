import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalDigest } from './long-horizon.ts';
import { motionPlanAddress } from './motion-plan-address.ts';
import { planDependencyProblems, planCompletionBinding, planStepDefinitionHash, planStepInput } from './structured-plan.ts';
import { videoObservationIntentSchema } from './video-observation.ts';

/** Original task lookup only. It neither reads a backend, prepares media nor
 * decides whether the original verdict meets a plan's completion threshold. */
export function motionResultReadFocus(o: {
  store: Pick<Store, 'list'>; ownerId: string; projectId: string; sessionId: string; runId: string;
  backendSha256?: string; sourceVersion: string; goal?: AgentGoal; plan?: AgentPlan;
  runIds: ReadonlySet<string>;
  references: readonly Pick<ReferenceMedia, 'id' | 'projectId' | 'status' | 'sha256'>[];
}) {
  const reasons: string[] = [];
  const absent = (reason: string) => ({ reasons: [...reasons, reason], focus: undefined });
  const raw = o.plan?.steps.find(step => step.status === 'in_progress');
  if (raw?.action !== 'assess' || raw.target?.kind !== 'motion')
    return absent('motion-assess-step-missing');
  const g = o.goal, p = o.plan;
  if (!g || g.status !== 'active' || g.currentRunId !== o.runId || !g.contractHash ||
    g.projectId !== o.projectId || g.sessionId !== o.sessionId ||
    g.runtime?.sourceVersion !== o.sourceVersion || !g.runtime.environmentVersion ||
    p?.goalId !== g.id || p.contractHash !== g.contractHash ||
    p.projectId !== o.projectId || p.sessionId !== o.sessionId)
    return absent('current-plan-binding-missing');
  const parsed = planStepInput.safeParse(raw);
  if (!parsed.success) return absent('motion-plan-step-invalid');
  const step = parsed.data;
  const dependencies = planDependencyProblems(raw, p.steps, planCompletionBinding(g));
  if (dependencies.length) return { reasons: ['motion-plan-dependency-incomplete',
    ...dependencies.map(p => `dependency:${p.dependencyId}:${p.reason}`)], focus: undefined };
  if (step.target?.sourceVersion !== o.sourceVersion) return absent('motion-plan-source-mismatch');
  const refs = step.expectedEvidence!.filter(e => e.kind === 'motion-assessment');
  if (refs.length !== 1 || !refs[0].ref) return absent('motion-original-job-reference-missing');
  const rows = o.store.list('video-observation-intent', o.ownerId)
    .filter((row: any) => row.jobId === refs[0].ref);
  if (rows.length !== 1) return absent('motion-original-intent-not-unique');
  const original = videoObservationIntentSchema.safeParse(rows[0]);
  if (!original.success) return absent('motion-original-intent-invalid');
  const intent = original.data;
  if (!o.backendSha256 || intent.backendSha256 !== o.backendSha256 ||
    intent.ownerId !== o.ownerId || intent.projectId !== o.projectId ||
    intent.sessionId !== o.sessionId || !o.runIds.has(intent.runId))
    return absent('motion-intent-scope-mismatch');
  const address = motionPlanAddress(intent);
  if (!address || goalDigest(address.target) !== goalDigest(step.target))
    return absent('motion-intent-target-mismatch');
  const reference = o.references.find(r => r.id === address.target.referenceId);
  if (!reference || reference.projectId !== o.projectId || reference.status !== 'ready' ||
    reference.sha256 !== address.target.referenceVersion)
    return absent('motion-reference-version-mismatch');
  const resultRead = {
    goalId: g.id, contractHash: g.contractHash, environmentVersion: g.runtime.environmentVersion,
    jobId: intent.jobId!, intentId: intent.id, inputSha256: intent.inputSha256,
    referenceId: address.target.referenceId, referenceVersion: address.target.referenceVersion,
    contextSha256: address.target.motionContextSha256,
    stepId: step.id, definitionHash: planStepDefinitionHash(step),
  };
  // A new plan revision/id/explanation cannot replay the same original GET.
  const key = goalDigest([g.id, g.contractHash, o.sourceVersion, g.runtime.environmentVersion,
    'motion-result-read', intent.jobId, intent.id, intent.inputSha256, resultRead.contextSha256]);
  const focus: GoalExecutionFocus = {
    key, sourceVersion: o.sourceVersion, planRevision: p.revision, resultRead,
    tools: ['get_perception_result'], editable: [], contextPages: [],
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: o.sourceVersion,
      planRevision: p.revision, action: 'assess', target: address.target,
      expectedEvidence: step.expectedEvidence, resultRead,
      next: { tool: 'get_perception_result', parameters: { jobId: intent.jobId } },
      instruction: '只读取这个已提交的原动作任务。排队/失败/未知及revise/uncertain保持原样；读到结果后仍须宿主校准，不能标为阶段或完整游戏通过，不创建或重提任务。',
      executesTool: false, grantsAcceptance: false, progressGranted: false,
    }).replaceAll('<', '\\u003c'),
  };
  return { reasons, focus };
}
