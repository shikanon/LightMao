import { MAX_REQUEST_CHARS } from '../../packages/shared/task-requirements.ts';
import { z } from 'zod';
import type { AgentGoal, AgentPlan, GoalEvidence, PlanStep } from '../../packages/shared/types.ts';
import { goalDigest } from './long-horizon.ts';
import { videoMotionPhases, videoMotionAssessmentSchema } from '../../packages/shared/video-motion-review.ts';
import { nativeReplayEvidenceSchema, browserReplayEvidenceSchema } from '../../packages/shared/playtest-replay-evidence.ts';
import { eventPlanPacketSchema, eventObservationReceiptSchema } from '../../packages/shared/event-plan.ts';

export const planProjectPath = z.string().trim().min(1).max(400).refine(path =>
  !/[\\:\u0000-\u001f\u007f]/u.test(path) &&
  path.split('/').every(part => !!part && part !== '.' && part !== '..'),
  '使用规范的项目相对路径');
const symbol = z.string().regex(/^[A-Za-z_$][\w$]{0,79}$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const planActions = ['read', 'edit', 'create', 'assemble', 'playtest', 'validate', 'assess', 'observe'] as const;
export const planEvidenceKinds = ['file', 'engine-job', 'playtest', 'media-job', 'visual-assessment', 'audio-assessment', 'motion-assessment', 'event-observation'] as const;
export const planStepInput = z.object({
  id: z.string().regex(/^[\w-]{1,60}$/u),
  text: z.string().trim().min(1).max(400),
  status: z.enum(['pending', 'in_progress', 'reported', 'completed']),
  acceptance: z.string().trim().min(1).max(600),
  editTarget: z.object({
    path: planProjectPath, symbol: symbol.optional(),
    contextPaths: z.array(planProjectPath).min(1).max(2).optional(),
  }).strict().refine(({ path, contextPaths }) =>
    !contextPaths || (!contextPaths.includes(path) && new Set(contextPaths).size === contextPaths.length),
    '只读依赖须互不重复且与编辑目标不同').optional(),
  action: z.enum(planActions).optional(),
  target: z.object({
    path: planProjectPath.optional(), symbol: symbol.optional(),
    contextPaths: z.array(planProjectPath).min(1).max(2).optional(),
    assetPaths: z.array(planProjectPath).min(1).max(4).optional(),
    engine: z.enum(['browser', 'godot']).optional(),
    kind: z.enum(['visual', 'audio', 'motion', 'event']).optional(),
    scope: z.enum(['whole-game', 'frames', 'phases', 'local-event']).optional(),
    eventPacket: eventPlanPacketSchema.optional(),
    sourceVersion: sha.optional(),
    referenceId: z.string().trim().min(1).max(180).optional(),
    referenceVersion: sha.optional(),
    motionContextSha256: sha.optional(),
    replayOf: z.uuid().optional(),
    replayRecipeSha256: sha.optional(),
  }).strict().optional(),
  dependsOn: z.array(z.string().regex(/^[\w-]{1,60}$/u)).max(11).optional(),
  expectedEvidence: z.array(z.object({
    kind: z.enum(planEvidenceKinds),
    ref: z.string().trim().min(1).max(400).optional(),
    sha256: sha.optional(),
    minScore: z.number().int().min(0).max(100).optional(),
    decision: z.literal('matched').optional(),
    phases: z.array(z.enum(videoMotionPhases)).min(1).max(6).refine(items =>
      new Set(items).size === items.length, '动作相位不能重复').optional(),
  }).strict().refine(value => value.kind !== 'file' ||
    planProjectPath.safeParse(value.ref).success, '文件证据须指定规范的工程路径')
    .refine(value => value.minScore === undefined || value.kind === 'visual-assessment',
      '最低评分仅用于视觉评分证据')
    .refine(value => (!value.decision && !value.phases) || value.kind === 'motion-assessment',
      '动作匹配和相位门槛仅用于动作证据')
    .refine(value => !value.phases || value.decision === 'matched',
      '要求相位匹配须声明 decision:matched')).min(1).max(8).optional(),
}).strict().superRefine((step, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (step.status === 'reported' && (step.action || step.editTarget))
    issue('reported 仅限无结构的进度汇报。可核验步骤请保留原目标，取得证据后再提交 completed');
  if (!step.action) {
    if (step.target || step.dependsOn || step.expectedEvidence)
      issue('结构化字段须同时提供 action');
    return;
  }
  const t = step.target;
  if (!t || !step.expectedEvidence) { issue('结构化动作须提供 target 和 expectedEvidence'); return; }
  const file = ['read', 'edit', 'create', 'assemble'].includes(step.action);
  const runtime = ['playtest', 'validate'].includes(step.action);
  if (file ? !t.path || !!t.engine || !!t.kind || !!t.scope
    : runtime ? !t.engine || !!t.path || !!t.kind || !!t.scope
    : !t.kind || !t.scope || !!t.path || !!t.engine) issue('action 与 target 不匹配');
  if ((t.symbol || t.contextPaths) && !['edit', 'assemble'].includes(step.action))
    issue('函数和只读依赖仅用于 edit/assemble');
  if ((t.referenceId || t.referenceVersion) && !['assess', 'observe'].includes(step.action))
    issue('参考身份和版本仅用于 assess/observe');
  if (step.action === 'observe') {
    if (t.kind !== 'event' || t.scope !== 'local-event' || !t.eventPacket ||
      !t.sourceVersion || !t.referenceVersion || t.referenceId !== t.eventPacket.eventEvidence.referenceId ||
      t.motionContextSha256 || t.replayOf || t.replayRecipeSha256 ||
      step.expectedEvidence.length !== 1 ||
      step.expectedEvidence[0].kind !== 'event-observation' ||
      step.expectedEvidence[0].ref !== t.eventPacket.inventorySha256 ||
      step.expectedEvidence[0].sha256 !== t.eventPacket.inventorySha256)
      issue('observe 仅回读固定四侧原包，须绑定 local-event、源码、参考及唯一原包 SHA，不授予事件对应或同步验收');
  } else if (t.kind === 'event' || t.scope === 'local-event' || t.eventPacket ||
    step.expectedEvidence.some(e => e.kind === 'event-observation'))
    issue('局部四侧原包及 event-observation 仅用于 observe');
  if (t.kind === 'audio' && t.scope !== 'whole-game')
    issue('audio-assessment 当前验收完整原片音轨；局部声音观察不能作为完整覆盖');
  if (t.kind === 'visual' && t.scope === 'phases') issue('视觉帧观察不验收动作相位');
  if (t.kind === 'motion' && (t.scope !== 'phases' || !t.motionContextSha256 ||
    !t.referenceId || !t.referenceVersion))
    issue('动作阶段须绑定 phases、原参考 ID/SHA 和 motionContextSha256，不能验收完整动作或全游戏');
  if (t.motionContextSha256 && (step.action !== 'assess' || t.kind !== 'motion'))
    issue('动作 context 仅用于 motion assess');
  if ((t.replayOf || t.replayRecipeSha256) && (step.action !== 'playtest' || !t.engine ||
    !t.sourceVersion || !t.replayOf || !t.replayRecipeSha256))
    issue('原输入复验须为 browser/Godot playtest，并绑定 replayOf、replayRecipeSha256 和当前 sourceVersion');
  if (t.scope === 'frames' && step.expectedEvidence.some(e => e.minScore !== undefined))
    issue('指定帧对照没有全局视觉评分，不能要求 minScore');
  if ((step.action === 'assemble') !== !!t.assetPaths) issue('assemble 须指定 assetPaths，其他动作不接受素材路径');
  for (const paths of [t.contextPaths, t.assetPaths])
    if (paths && (paths.includes(t.path!) || new Set(paths).size !== paths.length)) issue('目标和依赖路径不能重复');
  if (step.editTarget && (!['edit', 'assemble'].includes(step.action) ||
    goalDigest(step.editTarget) !== goalDigest({ path: t.path, symbol: t.symbol, contextPaths: t.contextPaths })))
    issue('旧 editTarget 与结构化 target 冲突');
  const required = file ? 'file' : step.action === 'playtest' ? 'playtest'
    : step.action === 'validate' ? (t.engine === 'godot' ? 'engine-job' : 'playtest')
    : step.action === 'observe' ? 'event-observation'
    : t.kind === 'visual' ? 'visual-assessment' : t.kind === 'audio' ? 'audio-assessment' : 'motion-assessment';
  if (!step.expectedEvidence.some(e => e.kind === required && (!file || e.ref === t.path)))
    issue('expectedEvidence 须覆盖当前动作目标');
  if (new Set(step.dependsOn).size !== (step.dependsOn?.length || 0) || step.dependsOn?.includes(step.id))
    issue('依赖不能重复或引用自身');
});

export const structuredPlanInput = z.object({
  objective: z.string().trim().min(1).max(MAX_REQUEST_CHARS),
  contractHash: sha.optional(),
  steps: z.array(planStepInput).min(1).max(12),
}).strict().superRefine((plan, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (new Set(plan.steps.map(s => s.id)).size !== plan.steps.length ||
    plan.steps.filter(s => s.status === 'in_progress').length > 1)
    issue('步骤 ID 必须唯一，同时最多一项进行中');
  const byId = new Map(plan.steps.map(s => [s.id, s]));
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOn || [])
      if (!byId.has(dep) || !visit(dep)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  if (plan.steps.some(s => !visit(s.id))) issue('依赖必须存在且不能成环');
  for (const step of plan.steps) {
    if (step.status === 'pending') continue;
    const reported = step.dependsOn?.find(id => byId.get(id)?.status === 'reported');
    if (reported)
      issue(`步骤 ${step.id} 的前置步骤 ${reported} 仅为汇报，无法解除依赖。请保留 pending，先核验前置步骤`);
    else if (step.dependsOn?.some(id => byId.get(id)?.status !== 'completed'))
      issue(`步骤 ${step.id} 的前置阶段尚未完成`);
  }
});

/** Structural definitions ignore explanatory prose, so rephrasing preserves scheduling. */
export function planStepDefinition(step: PlanStep) {
  return step.action
    ? { id: step.id, action: step.action, target: step.target, dependsOn: step.dependsOn || [],
        expectedEvidence: step.expectedEvidence }
    : { id: step.id, text: step.text, acceptance: step.acceptance, editTarget: step.editTarget };
}
export const planStepDefinitionHash = (step: PlanStep) => goalDigest(planStepDefinition(step));
export function planStepIntent(step: PlanStep) {
  const { completion: _hostReceipt, ...intent } = step;
  return intent;
}
export type PlanCompletionBinding = Pick<NonNullable<PlanStep['completion']>,
  'goalId' | 'contractHash' | 'sourceVersion' | 'environmentVersion'>;
/** Keep missing fields explicit: an incomplete current Goal is not permission
 * to fall back to historical (unbound) receipt validation. */
export function planCompletionBinding(goal: AgentGoal | undefined): PlanCompletionBinding {
  return { goalId: goal?.id, contractHash: goal?.contractHash,
    sourceVersion: goal?.runtime?.sourceVersion, environmentVersion: goal?.runtime?.environmentVersion };
}
function completionBindingProblems(step: PlanStep, binding?: PlanCompletionBinding): string[] {
  if (!binding) return [];
  return Object.entries(binding).flatMap(([field, value]) =>
    !value || step.completion?.[field as keyof PlanCompletionBinding] !== value
      ? [`completion-${field}-mismatch`] : []);
}
function evidenceBindingMatches(evidence: GoalEvidence, binding?: PlanCompletionBinding): boolean {
  return !binding || (['sourceVersion', 'environmentVersion'] as const).every(field =>
    !Object.hasOwn(binding, field) || (!!binding[field] && evidence[field] === binding[field]));
}
/** Diagnostic reasons and scheduling share the same recursive guard. A fresh
 * intermediate receipt cannot hide a stale ancestor. Do not mutate history. */
export function planDependencyProblems(step: PlanStep | undefined, steps: readonly PlanStep[],
  binding?: PlanCompletionBinding): { dependencyId: string; reason: string }[] {
  const problems: { dependencyId: string; reason: string }[] = [];
  const visit = (item: PlanStep, visiting: ReadonlySet<string>) => {
    for (const id of item.dependsOn || []) {
      const dep = steps.find(s => s.id === id);
      const reasons = !dep ? ['dependency-missing'] : visiting.has(id) ? ['dependency-cycle']
        : dep.status !== 'completed' ? ['dependency-not-completed']
        : !validPlanCompletion(dep, binding)
          ? completionBindingProblems(dep, binding).length
            ? completionBindingProblems(dep, binding) : ['dependency-evidence-invalid']
          : [];
      problems.push(...reasons.map(reason => ({ dependencyId: id, reason })));
      if (dep && !reasons.length) visit(dep, new Set([...visiting, id]));
    }
  };
  if (step) visit(step, new Set([step.id]));
  return problems;
}
export function planDependenciesReady(step: PlanStep, steps: readonly PlanStep[], binding?: PlanCompletionBinding): boolean {
  return !planDependencyProblems(step, steps, binding).length;
}
/** Persisted prose/status alone cannot release a structural dependency. Old
 * assessment receipts without actual scope must be re-read by the host.
 * Omitting binding is historical inspection only, never a runtime decision. */
export function validPlanCompletion(step: PlanStep, binding?: PlanCompletionBinding): boolean {
  if (step.status === 'reported') return false;
  if (!step.action) return !binding;
  return step.completion?.definitionHash === planStepDefinitionHash(step) &&
    !completionBindingProblems(step, binding).length &&
    !!step.expectedEvidence?.length && step.expectedEvidence.every(expected =>
      step.completion!.evidence.some(e => !!e.sha256 &&
        planEvidenceMatches(expected, e) && planTargetEvidenceMatches(step, e) &&
        evidenceBindingMatches(e, binding)));
}
/** Shape validation uses statuses; runtime scheduling additionally requires host receipts. */
export function readyPlanSteps(plan: AgentPlan | undefined, sourceVersion?: string, binding?: PlanCompletionBinding) {
  const current = binding || (sourceVersion ? { sourceVersion } : undefined);
  return plan?.steps.filter(step => step.status !== 'completed' && step.status !== 'reported' &&
    planDependenciesReady(step, plan.steps, current) &&
    (!step.target?.sourceVersion || step.target.sourceVersion === sourceVersion)) || [];
}
export function activePlanStep(plan: AgentPlan | undefined, sourceVersion?: string, binding?: PlanCompletionBinding): PlanStep | undefined {
  const step = readyPlanSteps(plan, sourceVersion, binding).find(s => s.status === 'in_progress');
  if (!step?.action) return step;
  const editTarget = ['edit', 'assemble'].includes(step.action) && step.target?.path
    ? { path: step.target.path, symbol: step.target.symbol, contextPaths: step.target.contextPaths } : undefined;
  return { ...step, editTarget };
}
export function planEvidenceMatches(expected: NonNullable<PlanStep['expectedEvidence']>[number], actual: GoalEvidence) {
  return expected.kind === actual.kind && (!expected.ref || expected.ref === actual.ref) &&
    (!expected.sha256 || expected.sha256 === actual.sha256) &&
    (expected.minScore === undefined || (actual.kind === 'visual-assessment' &&
      Number.isInteger(actual.assessment?.score) &&
      actual.assessment!.score! >= expected.minScore && actual.assessment!.score! <= 100)) &&
    (expected.decision === undefined || (actual.kind === 'motion-assessment' &&
      videoMotionAssessmentSchema.safeParse(actual.assessment?.motion).success &&
      actual.assessment!.motion!.decision === expected.decision &&
      (!expected.phases || actual.assessment!.motion!.criteria.every(c =>
        expected.phases!.every(p => c.actualVisiblePhases.includes(p) && c.referenceVisiblePhases.includes(p))))));
}
export function planTargetEvidenceMatches(step: PlanStep, actual: GoalEvidence): boolean {
  const t = step.target;
  if (t?.sourceVersion && actual.sourceVersion !== t.sourceVersion) return false;
  if (step.action === 'observe') {
    const parsed = eventObservationReceiptSchema.safeParse(actual.eventObservation);
    return actual.kind === 'event-observation' && parsed.success && !!t?.eventPacket &&
      actual.ref === t.eventPacket.inventorySha256 && actual.sha256 === actual.ref &&
      parsed.data.sourceVersion === t.sourceVersion &&
      parsed.data.referenceId === t.referenceId && parsed.data.referenceVersion === t.referenceVersion &&
      goalDigest(parsed.data.packet) === goalDigest(t.eventPacket);
  }
  if (t?.engine && ['playtest', 'engine-job'].includes(actual.kind) && actual.engine !== t.engine) return false;
  if (t?.replayOf) {
    const replay = (t.engine === 'browser' ? browserReplayEvidenceSchema : nativeReplayEvidenceSchema).safeParse(actual.replay);
    if (actual.kind !== 'playtest' || actual.engine !== t.engine || !replay.success ||
      replay.data.baselinePlaytestId !== t.replayOf || replay.data.recipeSha256 !== t.replayRecipeSha256)
      return false;
  }
  if (step.action !== 'assess' ||
    actual.kind !== (t?.kind === 'visual' ? 'visual-assessment' : t?.kind === 'audio' ? 'audio-assessment' : 'motion-assessment')) return true;
  const a = actual.assessment;
  if (!a || a.wholeGameVerified !== false || !a.referenceId ||
    !sha.safeParse(a.referenceVersion).success || !sha.safeParse(a.receiptSha256).success ||
    (t?.referenceId && t.referenceId !== a.referenceId) ||
    (t?.referenceVersion && t.referenceVersion !== a.referenceVersion)) return false;
  return t?.kind === 'motion' ? a.scope === 'sampled-visible-phases-only' &&
      videoMotionAssessmentSchema.safeParse(a.motion).success && !!t.motionContextSha256 &&
      a.motion!.contextSha256 === t.motionContextSha256
    : t?.kind === 'audio' ? a.scope === 'whole-reference-audio'
    : t?.scope === 'whole-game' ? a.scope === 'sampled-reference-stages'
    : ['sampled-frames', 'sampled-reference-stages'].includes(a.scope);
}
