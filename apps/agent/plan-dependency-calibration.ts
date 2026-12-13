import type { AgentGoal, AgentPlan, GoalEvidence, PlanStep } from '../../packages/shared/types.ts';
import { goalDigest } from './long-horizon.ts';
import {
  planCompletionBinding, planDependencyProblems, planEvidenceMatches,
  planTargetEvidenceMatches, planStepDefinitionHash,
} from './structured-plan.ts';
import { resolvePlanActionStep, type PlanDependencyAction } from './plan-action-binding.ts';

type Current = {
  goal?: AgentGoal;
  plan?: AgentPlan;
  standalone?: { sessionId: string; projectId: string };
};
type Problem = { dependencyId: string; reason: string };
export interface PlanDependencyCalibration {
  protocol: 'lightmao-plan-dependency-calibration-v1';
  runId: string;
  goalId?: string;
  planRevision?: number;
  stepId?: string;
  action?: PlanDependencyAction;
  bindingSha256: string;
  dependencies: { id: string; definitionHash: string; receiptSha256: string }[];
  originals: { kind: string; ref: string }[];
  problems: Problem[];
  allowed: boolean;
  executesTool: false;
  grantsAcceptance: false;
  progressGranted: false;
  sha256: string;
}
const evidenceIdentity = (e: GoalEvidence) => {
  // Host read metadata is not the original's identity. Actual scope, score,
  // manifests, output receipt and source/environment remain in the hash.
  const { verifiedAt: _, runId: _run, summary: _summary, ...identity } = e;
  return goalDigest(identity);
};
function binding(state: Current, action?: PlanDependencyAction) {
  const { step } = resolvePlanActionStep(state, action);
  return goalDigest({
    standalone: state.standalone,
    goal: state.goal && { ...planCompletionBinding(state.goal), status: state.goal.status,
      runId: state.goal.currentRunId, projectId: state.goal.projectId, sessionId: state.goal.sessionId },
    plan: state.plan && { revision: state.plan.revision, goalId: state.plan.goalId,
      contractHash: state.plan.contractHash, projectId: state.plan.projectId, sessionId: state.plan.sessionId,
      steps: state.plan.steps.map(s => ({ definitionHash: planStepDefinitionHash(s),
        status: s.status, completion: s.completion })) },
    stepId: step?.id,
    ...(action ? { action } : {}),
  });
}
/** Read-only host calibration. Recursively reread all completed ancestors;
 * changed originals need an explicit fresh phase submission. Never mutate the
 * plan, grant completion, consume claims or submit generation/perception jobs. */
export async function calibratePlanDependencies(o: {
  runId: string;
  action?: PlanDependencyAction;
  current: () => Current;
  verify: (refs: { kind: string; ref: string }[], context: { purpose: 'plan-step' }) => Promise<GoalEvidence[]>;
}): Promise<PlanDependencyCalibration> {
  const state = structuredClone(o.current()), action = o.action && structuredClone(o.action);
  const selection = resolvePlanActionStep(state, action), step = selection.step, stamp = binding(state, action);
  const dependencies: PlanStep[] = [], seen = new Set<string>();
  const collect = (item: PlanStep) => {
    for (const id of item.dependsOn || []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = state.plan?.steps.find(s => s.id === id);
      if (dep) { dependencies.push(dep); collect(dep); }
    }
  };
  if (step) collect(step);
  // Ordinary file plans have no Goal checkpoint. Require an explicit host
  // scope and file-only receipts, then re-hash every original below. A missing
  // Goal binding on a Goal plan must never opt it into this path.
  const local = state.standalone;
  const filePlan = !!local && !state.goal && !!state.plan &&
    state.plan.id === local.sessionId && state.plan.sessionId === local.sessionId &&
    state.plan.projectId === local.projectId &&
    state.plan.goalId === undefined && state.plan.contractHash === undefined &&
    !!step?.target?.path && ['read', 'edit', 'create'].includes(step.action || '') &&
    dependencies.every(dep => !!dep.target?.path && ['read', 'edit', 'create'].includes(dep.action || '') &&
      !!dep.completion && dep.completion.goalId === undefined && dep.completion.contractHash === undefined &&
      dep.completion.sourceVersion === undefined && dep.completion.environmentVersion === undefined &&
      !!dep.completion.evidence?.length && dep.completion.evidence.every(e => e.kind === 'file' &&
        !e.sourceVersion && !e.environmentVersion) &&
      !!dep.expectedEvidence?.some(e => e.kind === 'file' && e.ref === dep.target?.path));
  const problems = planDependencyProblems(step, state.plan?.steps || [],
    filePlan ? undefined : planCompletionBinding(state.goal));
  problems.push(...selection.reasons.map(reason => ({ dependencyId: action?.stepId || '', reason })));
  if (step?.target?.sourceVersion && step.target.sourceVersion !== state.goal?.runtime?.sourceVersion)
    problems.push({ dependencyId: step.id, reason: 'plan-action-source-version-changed' });
  const originals = new Map<string, { kind: string; ref: string }>();
  if (step?.dependsOn?.length && !filePlan && (!state.goal || state.goal.status !== 'active' ||
    state.goal.currentRunId !== o.runId || state.plan?.goalId !== state.goal.id ||
    state.plan.contractHash !== state.goal.contractHash ||
    state.plan.projectId !== state.goal.projectId || state.plan.sessionId !== state.goal.sessionId))
    problems.push({ dependencyId: step.id, reason: 'dependency-current-plan-binding-mismatch' });
  if (!problems.length) {
    for (const dep of dependencies)
      for (const e of dep.completion!.evidence)
        originals.set(`${e.kind}:${e.ref}`, { kind: e.kind, ref: e.ref });
    // Read each original once and retain the affected ancestor ID on failure.
    const observed: GoalEvidence[] = [], failed = new Set<string>();
    for (const [key, ref] of originals) {
      try { observed.push(...await o.verify([ref], { purpose: 'plan-step' })); }
      catch { failed.add(key); }
    }
    for (const dep of dependencies) {
      if (dep.completion!.evidence.some(e => failed.has(`${e.kind}:${e.ref}`))) {
        problems.push({ dependencyId: dep.id, reason: 'dependency-original-unavailable' });
        continue;
      }
      for (const expected of dep.expectedEvidence!) {
        const old = dep.completion!.evidence.find(e =>
          planEvidenceMatches(expected, e) && planTargetEvidenceMatches(dep, e))!;
        const fresh = observed.find(e => e.kind === old.kind && e.ref === old.ref &&
          planEvidenceMatches(expected, e) && planTargetEvidenceMatches(dep, e));
        if (!fresh) problems.push({ dependencyId: dep.id, reason: 'dependency-original-no-longer-satisfies-target' });
        else if (evidenceIdentity(fresh) !== evidenceIdentity(old))
          problems.push({ dependencyId: dep.id, reason: 'dependency-original-changed' });
      }
    }
  }
  if (binding(o.current(), action) !== stamp)
    problems.push({ dependencyId: step?.id || '', reason: 'dependency-state-changed-during-read' });
  const body = {
    protocol: 'lightmao-plan-dependency-calibration-v1' as const, runId: o.runId,
    goalId: state.goal?.id, planRevision: state.plan?.revision, stepId: step?.id,
    ...(action ? { action } : {}),
    bindingSha256: stamp,
    dependencies: dependencies.map(s => ({ id: s.id, definitionHash: planStepDefinitionHash(s),
      receiptSha256: goalDigest(s.completion || null) })),
    originals: [...originals.values()], problems, allowed: !problems.length,
    executesTool: false as const, grantsAcceptance: false as const, progressGranted: false as const,
  };
  const serialized = JSON.parse(JSON.stringify(body));
  return { ...serialized, sha256: goalDigest(serialized) };
}

/** Pure replay check: a read snapshot may only gate its exact current state. */
export function currentPlanDependencyProblems(observed: PlanDependencyCalibration | undefined,
  state: Current, runId: string, action?: PlanDependencyAction): string[] {
  const { step, reasons } = resolvePlanActionStep(state, action);
  if (reasons.length) return reasons;
  if (!step?.dependsOn?.length && !observed) return [];
  if (!observed) return ['dependency-original-not-observed'];
  const { sha256, ...body } = observed;
  if (goalDigest(body) !== sha256 || observed.runId !== runId ||
    observed.bindingSha256 !== binding(state, action)) return ['dependency-observation-binding-changed'];
  return observed.problems.map(p => `dependency:${p.dependencyId}:${p.reason}`);
}
