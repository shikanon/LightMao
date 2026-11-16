import type { AgentGoal, AgentPlan, PlaytestJob } from '../../packages/shared/types.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { activePlanStep, planStepInput, planStepIntent, planStepDefinitionHash, planCompletionBinding } from './structured-plan.ts';
import { goalDigest } from './long-horizon.ts';

/** Candidate metadata never authenticates raw originals. Dispatch re-reads the
 * pinned browser recipe; stage completion independently verifies both sides. */
export function structuredBrowserReplayFocus(o: {
  goal: AgentGoal; plan?: AgentPlan; sourceVersion: string;
  jobs: readonly PlaytestJob[]; runIds: ReadonlySet<string>;
}): { focus?: GoalExecutionFocus; reasons: string[] } {
  const { goal, plan, sourceVersion } = o;
  if (!plan || plan.goalId !== goal.id || plan.contractHash !== goal.contractHash)
    return { reasons: ['browser-replay-current-plan-binding-missing'] };
  const step = activePlanStep(plan, sourceVersion, planCompletionBinding(goal));
  if (!step || !planStepInput.safeParse(planStepIntent(step)).success ||
    step.action !== 'playtest' || step.target?.engine !== 'browser' || !step.target.replayOf ||
    !step.target.replayRecipeSha256 || step.target.sourceVersion !== sourceVersion)
    return { reasons: ['browser-replay-active-structured-step-missing'] };
  const jobs = o.jobs.filter(j => j.id === step.target!.replayOf);
  if (jobs.length !== 1) return { reasons: ['browser-replay-selected-baseline-missing'] };
  const job = jobs[0];
  if (job.projectId !== goal.projectId || job.sessionId !== goal.sessionId || !job.runId ||
    !o.runIds.has(job.runId) || job.status !== 'passed' || !job.inputActions ||
    job.rendering !== 'browser-window' || job.browserInputRecipe?.version !== 'browser-input-recipe-v1')
    return { reasons: ['browser-replay-original-input-proof-incomplete'] };
  if (job.browserInputRecipe.sha256 !== step.target.replayRecipeSha256)
    return { reasons: ['browser-replay-selected-recipe-sha-mismatch'] };
  const replay = { replayOf: job.id, expectedSourceSha256: sourceVersion,
    expectedRecipeSha256: job.browserInputRecipe.sha256 };
  const key = goalDigest([goal.id, goal.contractHash, sourceVersion, goal.runtime?.environmentVersion,
    'structured-browser-replay-v1', planStepDefinitionHash(step)]);
  return { reasons: [], focus: {
    key, sourceVersion, tools: ['run_browser_playtest'], editable: [], contextPages: [],
    replay, replayEngine: 'browser', planRevision: plan.revision, priorPlaytestId: job.id,
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion, planRevision: plan.revision,
      stepId: step.id, definitionHash: planStepDefinitionHash(step), tools: ['run_browser_playtest'],
      replay, replayEngine: 'browser', inputScope: 'same-browser-input-commands',
      timing: 'host-command-durations-only',
      instruction: '按结构化阶段的原试玩和配方 SHA 复验当前源码。执行前重读封存命令；完成后用本轮 jobId 校准阶段。相同命令和命令持续时间不验收浏览器调度间隔、画面、动作、声音或同步，须继续回读实际观测。',
      grantsAcceptance: false,
    }),
  } };
}
