import type { AgentGoal, AgentPlan, PlanStep } from '../../packages/shared/types.ts';
import type { CollaborationRole } from '../../packages/shared/collaboration.ts';
import type { GoalCheckpoint } from '../../packages/shared/long-horizon.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { goalDigest } from './long-horizon.ts';
import { gameRemainingPlanRouting } from './game-remaining-plan-routing.ts';
import { planStepDefinitionHash, structuredPlanInput, planDependencyProblems,
  planCompletionBinding } from './structured-plan.ts';
import { currentPlanDependencyProblems, type PlanDependencyCalibration } from './plan-dependency-calibration.ts';
import type { PlanDependencyAction } from './plan-action-binding.ts';

export type GameWorkClass = 'implementation' | 'behavior-repair' | 'visual-repair' | 'asset-gap' | 'integration-regression';
export const implementationDependencyAction = (step: PlanStep): PlanDependencyAction => ({
  name: step.action === 'create' ? 'write_file' : 'edit_file',
  args: { path: step.target?.path }, stepId: step.id, definitionHash: planStepDefinitionHash(step),
});
export interface GameImplementationWorkEvidence {
  protocol: 'game-implementation-work-v1';
  projectId: string;
  sessionId: string;
  goalId: string;
  goalContractHash: string;
  sourceSha256: string;
  contractSha256: string;
  checkpointId: string;
  checkpointSha256: string;
  planSha256: string;
  planRevision: number;
  referenceSources: Array<{ id: string; sha256: string }>;
  targets: Array<{
    stepId: string;
    definitionHash: string;
    action: 'create' | 'edit' | 'assemble';
    target: NonNullable<PlanStep['target']>;
    expectedEvidence: NonNullable<PlanStep['expectedEvidence']>;
    roleId: 'gameplay' | 'framework';
    filePresence: 'present' | 'missing';
    workClass: GameWorkClass;
    dependencyCalibration?: PlanDependencyCalibration;
  }>;
  workKey: string;
  deliveryKey: string;
  sha256: string;
  grantsPermissions: false;
  grantsAcceptance: false;
}

/** Identify unfinished structured responsibilities without visual-score
 * prerequisites. A missing edit target is diagnostic, never an implicit create.
 * This is a host routing receipt, not proof that the requested feature works. */
export function gameImplementationWork(input: {
  goal: AgentGoal;
  plan?: AgentPlan;
  checkpoint?: GoalCheckpoint;
  source: EngineSnapshot;
  contractSha256: string;
  roles: readonly CollaborationRole[];
  mainPaths: readonly string[];
  references: GameImplementationWorkEvidence['referenceSources'];
  calibrations?: ReadonlyMap<string, PlanDependencyCalibration>;
  requireCalibration?: boolean;
}) {
  const { goal, plan, checkpoint, source } = input;
  const reasons: string[] = [], targets: GameImplementationWorkEvidence['targets'] = [];
  const shape = plan && structuredPlanInput.safeParse({ objective: plan.objective, steps: plan.steps.map(
    ({ completion: _receipt, ...s }) => s), contractHash: plan.contractHash });
  const route = gameRemainingPlanRouting({ plan, projectId: goal.projectId, sessionId: goal.sessionId,
    goalId: goal.id, goalContractHash: goal.contractHash!, sourceSha256: source.sha256,
    contractSha256: input.contractSha256, roles: input.roles, mainPaths: input.mainPaths,
    sourcePaths: source.files.map(f => f.path) });
  if (!shape?.success || !route || goal.status !== 'active' || !goal.currentRunId ||
    goal.runtime?.sourceVersion !== source.sha256 || !goal.runtime.environmentVersion ||
    !checkpoint || checkpoint.id !== goal.runtime.checkpointId || checkpoint.goalId !== goal.id ||
    checkpoint.sessionId !== goal.sessionId || checkpoint.projectId !== goal.projectId ||
    checkpoint.runId !== goal.currentRunId || checkpoint.contractHash !== goal.contractHash ||
    checkpoint.runtime.sourceVersion !== source.sha256 ||
    checkpoint.runtime.environmentVersion !== goal.runtime.environmentVersion ||
    goalDigest(checkpoint.runtime) !== goalDigest(goal.runtime) ||
    goalDigest((({ sha256: _, ...v }) => v)(checkpoint)) !== checkpoint.sha256 ||
    source.excludedCount || !source.files.some(f =>
      f.path === 'docs/game-contract.json' && f.sha256 === input.contractSha256) ||
    !input.references.length || new Set(input.references.map(r => r.id)).size !== input.references.length ||
    input.references.some(r => !r.id || !/^[a-f0-9]{64}$/u.test(r.sha256)))
    return { reasons: ['implementation-current-host-binding-incomplete'], evidence: undefined, stepIds: [] };
  for (const candidate of route.targets) {
    const step = plan!.steps.find(s => s.id === candidate.stepId)!;
    if (!step.action || !['create', 'edit', 'assemble'].includes(step.action)) continue;
    // An exact declared file outcome already present in Main needs the normal
    // plan/evidence review, not another worker writing the same bytes. This
    // does not complete the step or validate behavior, and mixed/non-file or
    // unhashed requirements must still pass their ordinary routing checks.
    if (step.action === 'edit' && step.expectedEvidence?.length &&
      step.expectedEvidence.some(evidence => evidence.ref === step.target?.path) &&
      step.expectedEvidence.every(evidence => evidence.kind === 'file' &&
        /^[a-f0-9]{64}$/u.test(evidence.sha256 ?? '') &&
        source.files.some(file => file.path === evidence.ref && file.sha256 === evidence.sha256))) {
      reasons.push(`${step.id}:implementation-declared-files-await-plan-verification`);
      continue;
    }
    const problems = [
      ...(!['gameplay', 'framework'].includes(candidate.roleId) ? ['implementation-owner-not-delegated'] : []),
      ...(step.target?.sourceVersion && step.target.sourceVersion !== source.sha256
        ? ['implementation-target-source-changed'] : []),
      ...(step.action === 'create' && candidate.filePresence !== 'missing'
        ? ['implementation-create-target-already-present'] : []),
      ...(step.action !== 'create' && candidate.filePresence !== 'present'
        ? ['implementation-edit-target-missing'] : []),
      ...(step.target?.contextPaths?.some(path => !source.files.some(f => f.path === path))
        ? ['implementation-context-file-missing'] : []),
      ...(step.target?.assetPaths?.some(path => !source.files.some(f => f.path === path))
        ? ['implementation-asset-file-missing'] : []),
      ...planDependencyProblems(step, plan!.steps, planCompletionBinding(goal))
        .map(p => `dependency:${p.dependencyId}:${p.reason}`),
    ];
    const calibration = input.calibrations?.get(step.id);
    if (input.requireCalibration) problems.push(...currentPlanDependencyProblems(calibration,
      { goal, plan }, goal.currentRunId!, implementationDependencyAction(step)));
    if (problems.length) { reasons.push(...problems.map(r => `${step.id}:${r}`)); continue; }
    targets.push({
      stepId: step.id, definitionHash: planStepDefinitionHash(step),
      action: step.action as 'create' | 'edit' | 'assemble',
      target: structuredClone(step.target!), expectedEvidence: structuredClone(step.expectedEvidence!),
      roleId: candidate.roleId as 'gameplay' | 'framework', filePresence: candidate.filePresence,
      workClass: step.action === 'create' ? 'implementation'
        : candidate.roleId === 'gameplay' && step.action === 'edit' ? 'behavior-repair' : 'integration-regression',
      ...(calibration ? { dependencyCalibration: calibration } : {}),
    });
  }
  if (!targets.length) return { reasons: reasons.length ? reasons : ['implementation-ready-structured-target-missing'],
    evidence: undefined, stepIds: [] };
  // Work identity excludes text, step IDs/revisions, checkpoint/job/source IDs
  // and timestamps. Restating the same responsibility cannot mint a retry.
  const workKey = goalDigest({
    protocol: 'game-implementation-responsibility-v1', goalContractHash: goal.contractHash,
    contractSha256: input.contractSha256, references: [...input.references].sort((a, b) => a.id.localeCompare(b.id)),
    targets: targets.map(t => ({ roleId: t.roleId, action: t.action, path: t.target.path,
      symbol: t.target.symbol, contextPaths: t.target.contextPaths, assetPaths: t.target.assetPaths }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
  const body = {
    protocol: 'game-implementation-work-v1' as const, projectId: goal.projectId, sessionId: goal.sessionId,
    goalId: goal.id, goalContractHash: goal.contractHash!, sourceSha256: source.sha256,
    contractSha256: input.contractSha256, checkpointId: checkpoint!.id, checkpointSha256: checkpoint!.sha256,
    planSha256: route.planSha256, planRevision: route.planRevision,
    referenceSources: structuredClone(input.references), targets, workKey,
    deliveryKey: goalDigest({ sourceSha256: source.sha256, workKey }),
    grantsPermissions: false as const, grantsAcceptance: false as const,
  };
  return { evidence: { ...body, sha256: goalDigest(body) } satisfies GameImplementationWorkEvidence,
    reasons, stepIds: targets.map(t => t.stepId) };
}
