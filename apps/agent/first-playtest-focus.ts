import type { AgentGoal, AgentPlan, EngineJob, GamePreview } from '../../packages/shared/types.ts';
import type { GoalCheckpoint } from '../../packages/shared/long-horizon.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { goalDigest } from './long-horizon.ts';
import { executionFocusKey, plannedBrowserPlaytestStep, plannedGodotPlaytestStep, plannedRepairStep, type GoalExecutionFocus } from './goal-execution-focus.ts';
import { engineExecution } from './execution-observation.ts';
import { activePlanStep, planCompletionBinding, planStepDefinitionHash } from './structured-plan.ts';

/** A successful preview is a source anchor, never execution evidence. Admit
 * one normal first test from the current explicit plan and preview checkpoint.
 * Legacy unstructured investigation still needs its settled strategy review.
 * The Agent supplies assertions and inputs through the existing native tool. */
export function firstBrowserPlaytestFocus(input: {
  goal: AgentGoal;
  review?: { id: string; goalId: string; contractHash: string; environmentVersion: string; repairOnly: boolean };
  plan?: AgentPlan;
  checkpoint?: GoalCheckpoint;
  preview?: GamePreview;
  source: EngineSnapshot;
  tools: readonly string[];
  hasPriorPlaytest: boolean;
  guardAllowed: boolean;
}): GoalExecutionFocus | undefined {
  const { goal, review, plan, checkpoint, preview, source } = input;
  const runtime = goal.runtime;
  const active = activePlanStep(plan, source.sha256, planCompletionBinding(goal));
  const planned = active?.action === 'playtest' && !active.target?.replayOf &&
    plannedBrowserPlaytestStep(active, source.sha256);
  if (
    goal.status !== 'active' || !goal.currentRunId || goal.evidencePolicy !== 'playtest' ||
    !goal.contractHash || runtime?.sourceVersion !== source.sha256 ||
    !runtime.environmentVersion || !['continue', 'verify', 'change_strategy'].includes(runtime.action) ||
    runtime.validationDebt < 1 ||
    !plan || plan.goalId !== goal.id || plan.sessionId !== goal.sessionId || plan.projectId !== goal.projectId ||
    plan.contractHash !== goal.contractHash || !active || plannedRepairStep(active, source.sha256) ||
    (active.action && !plannedBrowserPlaytestStep(active, source.sha256)) ||
    !preview || !preview.active || preview.busy || !preview.canClose || preview.purpose !== 'agent' ||
    preview.projectId !== goal.projectId || preview.sessionId !== goal.sessionId ||
    preview.runId !== goal.currentRunId || preview.sourceSha256 !== source.sha256 ||
    !checkpoint || checkpoint.id !== runtime.checkpointId || checkpoint.goalId !== goal.id ||
    checkpoint.projectId !== goal.projectId || checkpoint.sessionId !== goal.sessionId ||
    checkpoint.contractHash !== goal.contractHash || checkpoint.runId !== goal.currentRunId ||
    checkpoint.input.sourceVersion !== source.sha256 ||
    checkpoint.input.operation?.name !== 'start_game_preview' || !checkpoint.input.operation.succeeded ||
    checkpoint.runtime.environmentVersion !== runtime.environmentVersion ||
    input.hasPriorPlaytest || !input.guardAllowed || !input.tools.includes('run_browser_playtest')
  ) return;
  const { sha256, ...body } = checkpoint;
  if (goalDigest(body) !== sha256) return;
  if (planned) {
    if (!goal.supervision?.enabled || runtime.activeErrors?.length !== 0 ||
      runtime.unresolvedChildren !== 0 || runtime.conflictedLeases !== 0 ||
      checkpoint.sequence !== goal.checkpointCount || checkpoint.input.phase !== 'tool' ||
      checkpoint.input.environmentVersion !== runtime.environmentVersion ||
      checkpoint.input.externalChange || checkpoint.input.operation.error ||
      goalDigest(checkpoint.runtime) !== goalDigest(runtime) ||
      source.excludedCount || source.excluded.length ||
      goalDigest(source.files) !== source.sha256 ||
      !source.files.some(file => file.path === preview.entry)) return;
  } else if (runtime.noProgressCheckpoints < 16 || !review?.repairOnly ||
    review.goalId !== goal.id || review.contractHash !== goal.contractHash ||
    review.environmentVersion !== runtime.environmentVersion ||
    runtime.strategyAttempt?.reviewId !== review.id) return;
  const reviewId = planned ? undefined : review!.id;
  const key = goalDigest([executionFocusKey(goal.id, goal.contractHash, source.sha256, runtime.environmentVersion),
    'first-browser-playtest-v1']);
  const firstPlaytest = {
    previewId: preview.id, entry: preview.entry, expectedSourceSha256: source.sha256,
    checkpointId: checkpoint.id,
    ...(planned ? { binding: { goalId: goal.id, contractHash: goal.contractHash,
      runId: goal.currentRunId, environmentVersion: runtime.environmentVersion } } : {}),
  };
  return {
    key, reviewId, sourceVersion: source.sha256, planRevision: plan.revision,
    ...(planned ? { planStepId: active.id, planStepDefinitionHash: planStepDefinitionHash(active) } : {}),
    tools: ['run_browser_playtest'], editable: [], contextPages: [], firstPlaytest,
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, reviewId,
      sourceVersion: source.sha256, tools: ['run_browser_playtest'], firstPlaytest,
      instruction:
        (planned ? '当前结构化计划要求真实试玩；' : '独立评审已要求对当前源码实际运行；') +
        '你刚为同一源码打开了有效预览，但本Goal尚无真实试玩。' +
        '本次用普通run_browser_playtest执行首次验证。entry与expectedSourceSha256由宿主绑定，' +
        '由你依据当前游戏接口和原计划选择goal、assertions、实际输入规则、停点及采样范围。' +
        '未知字段或动作不能编造；无需用replayOf。未指定actionRules时仍由正常决策工具观察后选择真实输入。' +
        '仅提交一次；下一请求恢复常规工具，按实际日志、错误、画面和音轨继续修正与完整验收。' +
        '预览可访问、状态断言通过或本次执行都不表示完整游戏复刻通过。',
      grantsPermissions: false, grantsAcceptance: false,
    }).replaceAll('<', '\\u003c'),
  };
}

/** Native run progress settles a pending strategy and resets stagnation. Use
 * the current explicit plan and completed run checkpoint instead of borrowing
 * the browser's preview/plateau criteria. This schedules one normal model
 * decision; it never supplies assertions or executes the tool itself. */
export function firstGodotPlaytestFocus(input: {
  goal: AgentGoal;
  plan?: AgentPlan;
  checkpoint?: GoalCheckpoint;
  engineJob?: EngineJob;
  source: EngineSnapshot;
  tools: readonly string[];
  hasPriorPlaytest: boolean;
  guardAllowed: boolean;
}): GoalExecutionFocus | undefined {
  const { goal, plan, checkpoint, engineJob, source } = input;
  const runtime = goal.runtime;
  const active = activePlanStep(plan, source.sha256, planCompletionBinding(goal));
  if (
    goal.status !== 'active' || !goal.currentRunId || !goal.supervision?.enabled ||
    goal.evidencePolicy !== 'playtest' || !goal.contractHash ||
    runtime?.sourceVersion !== source.sha256 || !runtime.environmentVersion ||
    !['continue', 'verify', 'change_strategy'].includes(runtime.action) ||
    runtime.activeErrors.length || runtime.unresolvedChildren || runtime.conflictedLeases ||
    !plan || plan.goalId !== goal.id || plan.sessionId !== goal.sessionId ||
    plan.projectId !== goal.projectId || plan.contractHash !== goal.contractHash ||
    !plannedGodotPlaytestStep(active, source.sha256) ||
    !checkpoint || checkpoint.id !== runtime.checkpointId || checkpoint.sequence !== goal.checkpointCount ||
    checkpoint.goalId !== goal.id || checkpoint.projectId !== goal.projectId ||
    checkpoint.sessionId !== goal.sessionId || checkpoint.contractHash !== goal.contractHash ||
    checkpoint.runId !== goal.currentRunId || checkpoint.input.phase !== 'tool' ||
    checkpoint.input.sourceVersion !== source.sha256 ||
    checkpoint.input.environmentVersion !== runtime.environmentVersion ||
    checkpoint.input.externalChange || checkpoint.input.operation?.name !== 'run_godot' ||
    !checkpoint.input.operation.succeeded || checkpoint.input.operation.error ||
    goalDigest(checkpoint.runtime) !== goalDigest(runtime) ||
    !engineJob || engineJob.projectId !== goal.projectId || engineJob.runId !== goal.currentRunId ||
    engineJob.action !== 'run' || engineJob.status !== 'completed' || engineJob.stage !== 'finished' ||
    engineJob.error || !engineJob.endedAt ||
    !['process_only', 'tests_passed', 'unreported'].includes(engineJob.verification) ||
    engineJob.snapshot?.sha256 !== source.sha256 ||
    engineJob.snapshot.fileCount !== source.files.length || engineJob.snapshot.totalBytes !== source.totalBytes ||
    !engineJob.phases.some(phase => phase.name === 'run') ||
    engineJob.phases.some(phase => phase.code !== 0 || phase.signal || phase.errorCount) ||
    !Number.isFinite(Date.parse(checkpoint.at)) ||
    !Number.isFinite(Date.parse(engineJob.endedAt)) ||
    Date.parse(checkpoint.at) < Date.parse(engineJob.endedAt) ||
    input.hasPriorPlaytest || !input.guardAllowed || !input.tools.includes('run_godot_playtest')
  ) return;
  const { sha256, ...body } = checkpoint;
  if (goalDigest(body) !== sha256 || !checkpoint.input.execution ||
    goalDigest(checkpoint.input.execution) !== goalDigest(engineExecution(engineJob)) ||
    !checkpoint.input.verifiedEvidence?.some(evidence =>
      evidence.kind === 'engine-job' && evidence.ref === engineJob.id &&
      evidence.sha256 === source.sha256 && evidence.sourceVersion === source.sha256 &&
      evidence.environmentVersion === runtime.environmentVersion)) return;
  const key = goalDigest([
    executionFocusKey(goal.id, goal.contractHash, source.sha256, runtime.environmentVersion),
    'first-godot-playtest-v1',
  ]);
  const firstGodotPlaytest = {
    goalId: goal.id, contractHash: goal.contractHash, runId: goal.currentRunId,
    engineJobId: engineJob.id, expectedSourceSha256: source.sha256, checkpointId: checkpoint.id,
  };
  return {
    key, sourceVersion: source.sha256, planRevision: plan.revision,
    tools: ['run_godot_playtest'], editable: [], contextPages: [], firstGodotPlaytest,
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: source.sha256,
      tools: ['run_godot_playtest'], firstGodotPlaytest,
      instruction:
        '当前计划明确要求原生试玩；你刚完成同一源码的Godot主场景运行，但本Goal尚无真实试玩。' +
        '本次用普通run_godot_playtest执行首次玩家输入验证。expectedSourceSha256由宿主绑定；' +
        '由你依据当前游戏接口、原计划和参考证据选择goal、assertions、停点、时长及visible/viewport。' +
        '真实输入由正常决策工具观察已声明的动作后选择，不能编造状态字段、动作或浏览器规则参数。' +
        '仅提交一次；下一请求恢复常规工具，按实际输入、日志、错误及原生媒体继续修复和完整验收。' +
        '主场景运行成功、状态断言通过或这次试玩均不表示完整玩法、视觉身份、连续动作和全音轨同步已通过。',
      grantsPermissions: false, grantsAcceptance: false,
    }).replaceAll('<', '\\u003c'),
  };
}
