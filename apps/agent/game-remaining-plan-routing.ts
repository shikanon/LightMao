import { createHash } from 'node:crypto';
import type { AgentPlan } from '../../packages/shared/types.ts';
import type { CollaborationRole } from '../../packages/shared/collaboration.ts';
import { normalizeReadPath } from './read-coverage.ts';
import { planStepInput } from './structured-plan.ts';

const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const path = (v: unknown): v is string => {
  try {
    return typeof v === 'string' && v.length <= 240 && normalizeReadPath(v) === v && v !== '.';
  } catch { return false; }
};

export type GameRemainingPlanRouting = {
  protocol: 'game-remaining-plan-routing-v1';
  projectId: string;
  sessionId: string;
  goalId: string;
  goalContractHash: string;
  sourceSha256: string;
  contractSha256: string;
  planRevision: number;
  planSha256: string;
  targets: Array<{
    stepId: string;
    path: string;
    roleId: 'gameplay' | 'framework' | 'main' | 'unassigned';
    filePresence: 'present' | 'missing';
  }>;
  grantsPermissions: false;
  grantsAcceptance: false;
};

/** Read-only routing hint from the current Goal plan and captured contract.
 * Text, function names and contextPaths never establish write ownership.
 * Missing files remain diagnostic: editTarget is an existing-source repair. */
export function gameRemainingPlanRouting(input: {
  plan: AgentPlan | undefined;
  projectId: string;
  sessionId: string;
  goalId: string;
  goalContractHash: string;
  sourceSha256: string;
  contractSha256: string;
  roles: readonly CollaborationRole[];
  mainPaths: readonly string[];
  sourcePaths: readonly string[];
}): GameRemainingPlanRouting | undefined {
  const p = input.plan;
  if (!object(p) || p.id !== input.sessionId || p.sessionId !== input.sessionId ||
    p.projectId !== input.projectId || p.goalId !== input.goalId ||
    p.contractHash !== input.goalContractHash || !/^[a-f0-9]{64}$/u.test(input.goalContractHash) ||
    ![input.sourceSha256, input.contractSha256].every((s) => /^[a-f0-9]{64}$/u.test(s)) ||
    !Number.isSafeInteger(p.revision) || p.revision < 1 ||
    !Array.isArray(p.steps) || !p.steps.length || p.steps.length > 12 ||
    new Set(p.steps.map((s) => s?.id)).size !== p.steps.length ||
    p.steps.filter((s) => s?.status === 'in_progress').length > 1 ||
    p.steps.some((s) => !object(s) || typeof s.id !== 'string' || !/^[\w-]{1,60}$/u.test(s.id) ||
      !['pending', 'in_progress', 'reported', 'completed'].includes(s.status) ||
      typeof s.text !== 'string' || !s.text.trim() || s.text.length > 400 ||
      typeof s.acceptance !== 'string' || !s.acceptance.trim() || s.acceptance.length > 600 ||
      (s.editTarget !== undefined && (!object(s.editTarget) || !path(s.editTarget.path) ||
        (s.editTarget.symbol !== undefined && (typeof s.editTarget.symbol !== 'string' ||
          !/^[A-Za-z_$][\w$]{0,79}$/u.test(s.editTarget.symbol))) ||
        (s.editTarget.contextPaths !== undefined && (!Array.isArray(s.editTarget.contextPaths) ||
          !s.editTarget.contextPaths.length || s.editTarget.contextPaths.length > 2 ||
          !s.editTarget.contextPaths.every(path) ||
          s.editTarget.contextPaths.includes(s.editTarget.path) ||
          new Set(s.editTarget.contextPaths).size !== s.editTarget.contextPaths.length))))))
    return;
  const files = new Set(input.sourcePaths);
  const targets: GameRemainingPlanRouting['targets'] = [];
  for (const step of p.steps) {
    if (step.action || step.status === 'reported') {
      const { completion: _receipt, ...intent } = step;
      if (!planStepInput.safeParse(intent).success) return;
    }
    const target = step.action ? ['edit', 'create', 'assemble'].includes(step.action)
      ? step.target?.path : undefined : step.editTarget?.path;
    if (step.status === 'completed' || !target) continue;
    const owners = input.roles.filter((r) => ['gameplay', 'framework'].includes(r.id) &&
      r.writePaths.some((v) => v === target || (v.endsWith('/') && target.startsWith(v))));
    const main = input.mainPaths.includes(target);
    targets.push({
      stepId: step.id, path: target,
      roleId: main && !owners.length ? 'main' : !main && owners.length === 1
        ? owners[0].id as 'gameplay' | 'framework' : 'unassigned',
      filePresence: files.has(target) ? 'present' : 'missing',
    });
  }
  return {
    protocol: 'game-remaining-plan-routing-v1', planRevision: p.revision,
    projectId: input.projectId, sessionId: input.sessionId, goalId: input.goalId,
    goalContractHash: input.goalContractHash,
    sourceSha256: input.sourceSha256, contractSha256: input.contractSha256,
    planSha256: createHash('sha256').update(JSON.stringify(p)).digest('hex'),
    targets, grantsPermissions: false, grantsAcceptance: false,
  };
}
