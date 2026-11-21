import type { AgentGoal, AgentPlan, PlanAction, PlanStep } from '../../packages/shared/types.ts';
import { planProjectPath, planStepDefinitionHash } from './structured-plan.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';

export type PlanActionState = { goal?: AgentGoal; plan?: AgentPlan };
/** Host-selected identity is distinct from model prose. Arguments are the
 * actual tool target; no source contents or permission grants are retained. */
export interface PlanDependencyAction {
  name: string;
  args: Record<string, unknown>;
  stepId?: string;
  definitionHash?: string;
}
export function ordinaryPlanDependencyAction(name: string, args: Record<string, unknown>): PlanDependencyAction {
  const fields = ['path', 'referenceId', 'replayOf', 'pairs', 'stagePairs', 'referenceFrameIds', 'actualCaptureIds'];
  return { name, args: Object.fromEntries(fields.filter(key => args[key] !== undefined).map(key =>
    [key, ['pairs', 'stagePairs', 'referenceFrameIds', 'actualCaptureIds'].includes(key) ? true : args[key]])) };
}
const fileActions: Record<string, PlanAction[]> = {
  read_file: ['read'], edit_file: ['edit', 'assemble'], write_file: ['create', 'edit', 'assemble'],
};
function canonicalPath(input: unknown): string | undefined {
  if (typeof input !== 'string') return;
  if (input.startsWith('/') || input.includes('\\') || input.includes('\0') ||
    input.split('/').includes('..')) return;
  const path = input.split('/').filter(part => part && part !== '.').join('/');
  return planProjectPath.safeParse(path).success ? path : undefined;
}
function matches(step: PlanStep, action: PlanDependencyAction): boolean {
  if (!step.action) return false;
  const file = fileActions[action.name], t = step.target;
  if (file) return file.includes(step.action) && !!t?.path &&
    t.path === canonicalPath(action.args.path);
  const engine = action.name === 'run_browser_playtest' ? 'browser'
    : ['run_godot_playtest', 'run_godot'].includes(action.name) ? 'godot' : undefined;
  if (engine) return (action.name === 'run_godot' ? step.action === 'validate'
    : step.action === 'playtest' || (engine === 'browser' && step.action === 'validate')) &&
    t?.engine === engine && (!t.replayOf || t.replayOf === action.args.replayOf);
  if (action.name === 'evaluate_game_visuals') return step.action === 'assess' && t?.kind === 'visual' &&
    (!t.referenceId || t.referenceId === action.args.referenceId);
  return false;
}
/** Exact candidate identity wins. Ordinary actions match only their declared
 * target; unrelated pending steps are not dependency authority. Ambiguous
 * pending intent requires an explicit plan selection, not array ordering. */
export function resolvePlanActionStep(state: PlanActionState, action?: PlanDependencyAction): {
  step?: PlanStep; reasons: string[];
} {
  const steps = state.plan?.steps || [];
  if (!action) return { step: steps.find(s => s.status === 'in_progress'), reasons: [] };
  if (action.stepId) {
    const step = steps.find(s => s.id === action.stepId);
    return { step, reasons: [
      ...(!step ? ['plan-action-step-missing'] : []),
      ...(step?.status === 'completed' ? ['plan-action-step-already-completed'] : []),
      ...(step && action.definitionHash && action.definitionHash !== planStepDefinitionHash(step)
        ? ['plan-action-definition-changed'] : []),
    ] };
  }
  const candidates = steps.filter(s => s.status !== 'completed' && matches(s, action));
  const active = candidates.find(s => s.status === 'in_progress');
  return active || candidates.length === 1 ? { step: active || candidates[0], reasons: [] }
    : { reasons: candidates.length > 1 ? ['plan-action-target-ambiguous'] : [] };
}
/** Reads used to prepare an edit retain the edit step identity. Their path
 * may be a context dependency and must not be inferred as a separate read. */
export function executionPlanDependencyAction(focus: GoalExecutionFocus | undefined): PlanDependencyAction | undefined {
  if (!focus) return;
  const stepId = focus.planStepId || focus.structuredRead?.stepId || focus.resultRead?.stepId ||
    focus.eventRead?.stepId || focus.audioCoverageRead?.stepId || focus.functionalSliceRead?.stepId || focus.planOperation?.stepId;
  const name = focus.read ? 'read_file' : focus.createTarget ? 'write_file'
    : focus.assessment ? 'evaluate_game_visuals' : focus.replay || focus.firstGodotPlaytest || focus.firstPlaytest
      ? focus.replayEngine === 'godot' || focus.firstGodotPlaytest ? 'run_godot_playtest' : 'run_browser_playtest'
      : focus.tools.includes('edit_file') ? 'edit_file' : focus.tools[0];
  const args = focus.read ? { path: focus.read.path } : focus.createTarget ? { path: focus.createTarget }
    : focus.assessment ? { referenceId: focus.assessment.referenceId, playtestId: focus.assessment.playtestId }
      : focus.replay ? { replayOf: focus.replay.replayOf } : { path: focus.editTarget?.path || focus.editBinding?.path };
  return { name, args, ...(stepId ? { stepId } : {}),
    ...(focus.planStepDefinitionHash ? { definitionHash: focus.planStepDefinitionHash } : {}) };
}
