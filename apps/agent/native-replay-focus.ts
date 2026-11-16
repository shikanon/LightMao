import type { AgentGoal, AgentPlan, PlaytestJob } from '../../packages/shared/types.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { activePlanStep, planStepInput, planStepIntent, planStepDefinitionHash, planCompletionBinding } from './structured-plan.ts';
import { goalDigest } from './long-horizon.ts';

/** Read-only candidate. Stored native recipe metadata explains availability;
 * nativeRecipe reauthenticates actual files before the tool starts. */
export function structuredNativeReplayFocus(o: {
  goal: AgentGoal; plan?: AgentPlan; sourceVersion: string;
  jobs: readonly PlaytestJob[]; runIds: ReadonlySet<string>;
}): { focus?: GoalExecutionFocus; reasons: string[] } {
  const { goal, plan, sourceVersion } = o;
  if (!plan || plan.goalId !== goal.id || plan.contractHash !== goal.contractHash)
    return { reasons: ['native-replay-current-plan-binding-missing'] };
  const step = activePlanStep(plan, sourceVersion, planCompletionBinding(goal));
  if (!step || !planStepInput.safeParse(planStepIntent(step)).success ||
    step.action !== 'playtest' || step.target?.engine !== 'godot' || !step.target.replayOf ||
    !step.target.replayRecipeSha256 || step.target.sourceVersion !== sourceVersion)
    return { reasons: ['native-replay-active-structured-step-missing'] };
  const jobs = o.jobs.filter(j => j.id === step.target!.replayOf);
  if (jobs.length !== 1) return { reasons: ['native-replay-selected-baseline-missing'] };
  const job = jobs[0];
  if (job.projectId !== goal.projectId || job.sessionId !== goal.sessionId || !job.runId ||
    !o.runIds.has(job.runId) || job.status !== 'passed' || !job.inputActions ||
    !['headless', 'native-window'].includes(job.rendering || '') ||
    job.nativeInputRecipe?.version !== 'godot-input-recipe-v1')
    return { reasons: ['native-replay-original-input-proof-incomplete'] };
  if (job.nativeInputRecipe.sha256 !== step.target.replayRecipeSha256)
    return { reasons: ['native-replay-selected-recipe-sha-mismatch'] };
  const replay = { replayOf: job.id, expectedSourceSha256: sourceVersion,
    expectedRecipeSha256: job.nativeInputRecipe.sha256 };
  const key = goalDigest([goal.id, goal.contractHash, sourceVersion, goal.runtime?.environmentVersion,
    'structured-native-replay-v1', planStepDefinitionHash(step)]);
  const focus: GoalExecutionFocus = { key, sourceVersion, tools: ['run_godot_playtest'],
    editable: [], contextPages: [], replay, replayEngine: 'godot', planRevision: plan.revision,
    priorPlaytestId: job.id, text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion, planRevision: plan.revision,
      stepId: step.id, definitionHash: planStepDefinitionHash(step), tools: ['run_godot_playtest'],
      replay, replayEngine: 'godot', inputScope: 'same-native-input-commands',
      instruction: '按结构化阶段的原试玩和配方 SHA 复验当前源码。执行前重读封存配方；完成后用本轮 jobId 校准阶段。物理按键和固定等待相同不代表画面、动作或声音已匹配，分别回读实际观测。',
      grantsAcceptance: false,
    }) };
  return { focus, reasons: [] };
}
