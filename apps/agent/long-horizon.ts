import { shellMutationNames } from '../../packages/shared/shell-tools.ts';
import { createHash } from 'node:crypto';
import type {
  GoalCheckpointInput,
  GoalRecoveryAction,
  GoalRiskFinding,
  GoalRuntimeState,
} from '../../packages/shared/long-horizon.ts';
import { mergeReadCoverage, isPrivateReferenceTool } from './read-coverage.ts';
import { referenceObservationSchema } from './reference-investigation.ts';
import { mergeVideoFrameCoverage, videoFrameReadSchema } from './video-frame-coverage.ts';
import { mergeRequiredRuleReads } from './game-required-rule-read.ts';

export const goalDigest = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');
const mutations = new Set([
  ...shellMutationNames,
  'write_file',
  'edit_file',
  'delete_file',
  'promote_visual_candidate',
  'import_generated_asset',
  'export_video_clip',
  'import_music',
  'import_reference_frame',
  'prepare_game_asset',
  'prepare_frontend_engine',
  'edit_game_asset_slot',
  'apply_subagent_changes',
  'rollback_shared_changes',
]);
const referenceReads = new Set(['project_memory', 'search_archive', 'search_tool_result', 'read_subagent_memory']);
const investigations = new Set([
  'process_list',
  'process_read',
  ...referenceReads,
  'update_plan',
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'read_game_version',
  'inspect_project',
  'read_tool_result',
  'read_subagent_log',
  'read_subagent_changes',
  'record_subagent_disposition',
  'read_session_history',
  'read_skill_resource', 'search_capabilities',
  'search_web_guidance',
  'read_web_guidance',
  'discover_capabilities',
  'request_capability',
  'load_capabilities',
  'list_references',
  'inspect_playtest_capture',
  'inspect_ground_truth',
  'capture_ground_truth',
  'cancel_subagent',
  'rollback_shared_changes',
  'read_engine_log',
  'read_playtest_log',
  'get_media_job',
  'get_perception_result',
  'get_subagent_result',
  'inspect_subagent',
  'inspect_shared_state',
]);
export function normalizedFailure(value: string) {
  return value
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '<id>')
    .replace(/\b[0-9a-f]{32,}\b/gi, '<hash>')
    // A source location may move during repair. Keep error/status numbers.
    .replace(/(\.[a-z][a-z0-9]{0,9}):\d+(?::\d+)?\b/gi, '$1:<line>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}
const sourceInspections = new Set([
  'read_file',
  'search_project',
  'inspect_module_links',
  'read_game_version',
  'list_files',
  'inspect_project',
  'read_tool_result',
  'read_subagent_log',
  'read_engine_log',
  'read_playtest_log',
  'read_session_history',
  'read_skill_resource', 'search_capabilities',
]);
const runtimeProbes = new Set(['run_browser_playtest', 'run_godot_playtest', 'run_godot']);
/** New reading is useful, but a tested build still needs a delivery cycle.
 * Initial reference analysis and source/environment rebases have no such proof. */
export function playableInvestigationPlateau(
  runtime: Pick<GoalRuntimeState, 'sourceVersion' | 'environmentVersion' | 'verifiedEvidence' | 'noProgressCheckpoints'>,
) {
  return runtime.noProgressCheckpoints >= 16 && !!runtime.sourceVersion &&
    runtime.verifiedEvidence.some((evidence) => evidence.kind === 'playtest' &&
      evidence.sourceVersion === runtime.sourceVersion &&
      evidence.environmentVersion === runtime.environmentVersion);
}
/** Recovery asks for a different host-observable action, never another spelling of a page read. */
export function requiresExecution(runtime: GoalRuntimeState | undefined) {
  return (
    !!runtime &&
    runtime.action !== 'rebase' &&
    (playableInvestigationPlateau(runtime) ||
      (runtime.staleInvestigationCheckpoints || 0) >= 8 ||
      ((runtime.repeatedFailure >= 3 || runtime.failureCounts?.some(f => f.count >= 3) === true) &&
        (runtime.staleInvestigationCheckpoints || 0) >= 3))
  );
}
export function projectRecoveryTools<T extends { name: string }>(
  runtime: GoalRuntimeState | undefined,
  tools: T[],
): T[] {
  if (!requiresExecution(runtime)) return tools;
  return tools.filter(
    (tool) =>
      !sourceInspections.has(tool.name) ||
      [
        'read_file',
        'search_project',
        'read_tool_result',
        'read_subagent_log',
        'read_game_version',
      ].includes(tool.name),
  );
}
export function acceptsRecoveryOperation(action: GoalRecoveryAction, name: string) {
  if (action === 'blocked' || action === 'budget_limited') return false;
  if (action === 'rebase') return investigations.has(name) || name === 'process_stop';
  return true;
}
/** No model wording, token count or number of tools is treated as verified progress. */
export function reviewCheckpoint(
  previous: GoalRuntimeState | undefined,
  input: GoalCheckpointInput,
  options: {
    checkpointId: string;
    at: string;
    planRevision: number;
    evidencePolicy: 'artifact' | 'runtime' | 'playtest';
  },
): GoalRuntimeState {
  const findings: GoalRiskFinding[] = [];
  const finding = (
    category: GoalRiskFinding['category'],
    code: string,
    severity: GoalRiskFinding['severity'],
    message: string,
  ) => findings.push({ category, code, severity, message, refs: [options.checkpointId] });
  const source = input.sourceVersion ?? previous?.sourceVersion;
  const environment = input.environmentVersion ?? previous?.environmentVersion;
  const sourceChanged = !!(
    previous?.sourceVersion &&
    input.sourceVersion &&
    previous.sourceVersion !== input.sourceVersion
  );
  const sourceProgress =
    sourceChanged &&
    (options.evidencePolicy === 'artifact' || input.sourceChangeKind !== 'documentation');
  const environmentChanged = !!(
    previous?.environmentVersion &&
    input.environmentVersion &&
    previous.environmentVersion !== input.environmentVersion
  );
  const expectedWrite =
    sourceChanged && !!input.operation?.succeeded && mutations.has(input.operation.name);
  const externalChange =
    input.externalChange === true || environmentChanged || (sourceChanged && !expectedWrite);
  const retained = sourceChanged || environmentChanged ? [] : previous?.verifiedEvidence || [];
  const verifiedEvidence = [...retained];
  const executionResults = [...(previous?.executionResults || [])];
  const executionIdentity = (signature: string) =>
    goalDigest({ source, environment, kind: input.execution?.kind, signature });
  const executionKey =
    input.execution &&
    input.execution.outcome !== 'interrupted' &&
    input.operation &&
    runtimeProbes.has(input.operation.name) &&
    input.execution.sourceVersion === source
      ? executionIdentity(input.execution.signature)
      : undefined;
  const coverage = !executionKey ? [] :
    input.execution?.outcome === 'passed' && input.execution.coverage?.length
      ? [...new Set(input.execution.coverage.map(executionIdentity))]
      : [executionKey];
  const newCoverage = coverage.filter(key => !executionResults.includes(key));
  const freshExecution = newCoverage.length > 0;
  executionResults.push(...newCoverage);
  // Validation can arrive after a diagnostic observation with the same result.
  // A distinct receipt is still auditable even when the tested facts repeat.
  const verifiedExecutionResults = [...(previous?.verifiedExecutionResults || [])];
  let repeatedPlaytestPasses = previous?.activity?.repeatedPlaytestPasses || 0;
  let validatedPlaytest = false;
  let fresh = 0;
  let freshValidation = 0;
  const referenceRead = referenceReads.has(input.operation?.name ?? '');
  for (const evidence of referenceRead || isPrivateReferenceTool(input.operation?.name || '')
    ? []
    : input.verifiedEvidence || []) {
    if (
      (evidence.sourceVersion && source && evidence.sourceVersion !== source) ||
      (evidence.environmentVersion && environment && evidence.environmentVersion !== environment)
    ) {
      finding(
        'false_completion',
        'stale_evidence_rejected',
        'error',
        '观测属于旧源码或旧环境，未计入当前验收。',
      );
      continue;
    }
    if (
      !verifiedEvidence.some(
        (v) => v.kind === evidence.kind && v.ref === evidence.ref && v.sha256 === evidence.sha256,
      )
    ) {
      if (
        executionKey && input.execution?.outcome === 'passed' &&
        input.execution.kind === evidence.kind && input.execution.ref === evidence.ref
      ) {
        verifiedEvidence.push({ ...evidence, executionKey });
        const newlyVerified = coverage.filter(key => !verifiedExecutionResults.includes(key));
        if (!newlyVerified.length) {
          if (evidence.kind === 'playtest') repeatedPlaytestPasses++;
          continue;
        }
        verifiedExecutionResults.push(...newlyVerified);
      } else verifiedEvidence.push(evidence);
      fresh++;
      if (evidence.kind === 'playtest' && evidence.sourceVersion === source &&
          evidence.environmentVersion === environment) validatedPlaytest = true;
      if (
        options.evidencePolicy === 'artifact' ||
        evidence.kind === 'playtest' ||
        (options.evidencePolicy === 'runtime' && evidence.kind === 'engine-job')
      )
        freshValidation++;
    }
  }
  const operationSignature = input.operation
    ? goalDigest({ name: input.operation.name, args: input.operation.argsSha256, source })
    : previous?.operationSignature;
  const repeatedOperation = input.operation
    ? operationSignature === previous?.operationSignature
      ? (previous?.repeatedOperation || 0) + 1
      : 1
    : previous?.repeatedOperation || 0;
  const rawFailure =
    input.operation?.succeeded === false
      ? input.operation.error || input.activeErrors?.[0] || 'tool_failed'
      : undefined;
  const failureSignature = rawFailure
    ? goalDigest({
        tool: input.operation!.name,
        target: input.operation!.failureTargetSha256,
        reason: normalizedFailure(rawFailure),
        detail: /^(?:工具执行失败|tool_failed|\[object Object\])$/.test(rawFailure.trim())
          ? input.operation!.failureDetailSha256 ?? input.operation!.resultSha256
          : undefined,
      })
    : previous?.failureSignature;
  // Interleaving different failures neither merges their causes nor erases a
  // previous retry count. New validated evidence clears the bounded ledger.
  let failureCounts = previous?.failureCounts ?? (previous?.failureSignature && previous.repeatedFailure
    ? [{ signature: previous.failureSignature, count: previous.repeatedFailure }] : []);
  let repeatedFailure = previous?.repeatedFailure || 0;
  if (rawFailure && failureSignature) {
    repeatedFailure = (failureCounts.find(f => f.signature === failureSignature)?.count || 0) + 1;
    failureCounts = [
      ...failureCounts.filter(f => f.signature !== failureSignature).slice(-15),
      { signature: failureSignature, count: repeatedFailure },
    ];
  } else if (freshValidation) {
    repeatedFailure = 0;
    failureCounts = [];
  }
  const observedResults = [...(previous?.observedResults || [])];
  // A reference may explain what to inspect next. It cannot satisfy a source
  // read, reset delivery debt, or make old material novel after a rebase.
  let freshPage = false;
  if (referenceRead && input.operation?.succeeded && input.referencePage?.tool === input.operation.name) {
    for (const key of input.referencePage.keys) {
      if (!/^[a-f0-9]{64}$/.test(key) || observedResults.includes(key)) continue;
      observedResults.push(key);
      freshPage = true;
    }
  }
  let readCoverage = previous?.readCoverage || [];
  let newReadChars = 0;
  if (
    input.operation &&
    [
      'read_file',
      'search_project',
      'read_tool_result',
      'read_subagent_log',
      'read_game_version',
    ].includes(input.operation.name) &&
    input.operation.succeeded &&
    input.inspection
  ) {
    const merged = mergeReadCoverage(readCoverage, input.inspection);
    readCoverage = merged.coverage;
    newReadChars = merged.newChars;
  }
  const inspected =
    input.operation?.succeeded &&
    input.operation.resultSha256 &&
    sourceInspections.has(input.operation.name) &&
    ![
      'read_file',
      'search_project',
      'read_tool_result',
      'read_subagent_log',
      'read_game_version',
    ].includes(input.operation.name)
      ? goalDigest({
          source,
          name: input.operation.name,
          result: input.operation.resultSha256,
        })
      : undefined;
  const reference =
    input.operation?.name === 'get_perception_result' && input.operation.succeeded
      ? referenceObservationSchema.safeParse(input.referenceObservation)
      : undefined;
  const referenceKey = reference?.success
    ? goalDigest({
        purpose: reference.data.purpose,
        source: reference.data.sourceSha256,
        coverage: reference.data.coverageSha256,
        kind: 'reference-perception',
      })
    : undefined;
  const freshReference = !!referenceKey && !observedResults.includes(referenceKey);
  if (freshReference) observedResults.push(referenceKey!);
  let videoReadCoverage = previous?.videoReadCoverage || [];
  let newVideoFrames = 0;
  if (input.operation?.succeeded && ['list_references', 'inspect_playtest_capture'].includes(input.operation.name) &&
    videoFrameReadSchema.safeParse(input.videoObservationRead).success) {
    const merged = mergeVideoFrameCoverage(videoReadCoverage, input.videoObservationRead);
    videoReadCoverage = merged.coverage; newVideoFrames = merged.newFrames;
  }
  let requiredRuleReadCoverage = previous?.requiredRuleReadCoverage || [];
  let newRequiredRuleChars = 0;
  if (input.operation?.succeeded && ['analyze_reference', 'list_references'].includes(input.operation.name) &&
    input.requiredRuleRead) {
    const merged = mergeRequiredRuleReads(requiredRuleReadCoverage, input.requiredRuleRead);
    requiredRuleReadCoverage = merged.coverage; newRequiredRuleChars = merged.newChars;
  }
  const freshInspection =
    newReadChars > 0 || newVideoFrames > 0 || newRequiredRuleChars > 0 || freshReference || freshPage ||
    (!!inspected && !observedResults.includes(inspected));
  if (inspected && !observedResults.includes(inspected)) observedResults.push(inspected);
  // Novel investigation helps the next decision, but never erases core task stagnation.
  // A new job ID or a changed offset alone cannot become progress.
  const progressed = sourceProgress || fresh > 0 || freshExecution;
  const noProgressCheckpoints = progressed
    ? 0
    : (previous?.noProgressCheckpoints || 0) + (input.operation ? 1 : 0);
  const staleInvestigationCheckpoints =
    progressed || freshInspection
      ? 0
      : (previous?.staleInvestigationCheckpoints || 0) + (input.operation ? 1 : 0);
  const validationDebt = freshValidation
    ? 0
    : (previous?.validationDebt || 0) + (expectedWrite ? 1 : 0);
  const activity = {
    sourceChanges: (previous?.activity?.sourceChanges || 0) + Number(sourceChanged),
    investigations: (previous?.activity?.investigations || 0) + Number(freshInspection),
    executionAttempts: (previous?.activity?.executionAttempts || 0) + Number(!!input.execution),
    ...(repeatedPlaytestPasses ? { repeatedPlaytestPasses } : {}),
    // Legacy records do not manufacture historical validation. Carry existing
    // debt as the conservative baseline, then use actual new checkpoints.
    checkpointsWithoutPlaytestValidation: validatedPlaytest ? 0
      : (previous?.activity?.checkpointsWithoutPlaytestValidation ?? previous?.validationDebt ?? 0) +
        Number(!!input.operation),
    lastPlaytestValidationCheckpointId: validatedPlaytest ? options.checkpointId
      : previous?.activity?.lastPlaytestValidationCheckpointId,
    lastPlaytestValidationSourceVersion: validatedPlaytest ? source
      : previous?.activity?.lastPlaytestValidationSourceVersion,
    lastPlaytestValidationEnvironmentVersion: validatedPlaytest ? environment
      : previous?.activity?.lastPlaytestValidationEnvironmentVersion,
  };
  const cycle = [
    ...(previous?.cycle || []),
    ...(input.operation
      ? [goalDigest({ operation: operationSignature, failed: !!rawFailure })]
      : []),
  ].slice(-18);
  const repeatingCycle = [2, 3, 4].some(
    (width) =>
      cycle.length >= width * 3 &&
      [1, 2].every(
        (n) => cycle.slice(-width).join() === cycle.slice(-(n + 1) * width, -n * width).join(),
      ),
  );
  const activeErrors = (input.activeErrors ?? previous?.activeErrors ?? []).slice(0, 8);
  let action: GoalRecoveryAction = previous?.action === 'rebase' ? 'rebase' : 'continue';
  if (previous?.action === 'blocked') action = 'blocked';
  if (externalChange) {
    action = 'rebase';
    finding(
      'environment_drift',
      'environment_changed',
      'warning',
      '实际源码或执行环境发生外部变化；旧证据失效，先重新检查并更新当前计划。',
    );
  }
  if (repeatedOperation >= 3 && !progressed && !freshInspection) {
    if (action !== 'rebase') action = 'change_strategy';
    finding(
      'plan_loop',
      'repeated_operation',
      'warning',
      '相同版本上重复同一操作，没有新增实证；应读取精确失败点或采用新的验证路径。',
    );
  }
  if ((repeatedFailure >= 3 || repeatingCycle) && !freshValidation && !freshInspection) {
    if (action !== 'rebase') action = 'change_strategy';
    finding(
      'plan_loop',
      'repeated_failure',
      'warning',
      '相同失败或操作循环反复出现；写入新文件不能掩盖未修复的错误。',
    );
  }
  // Keep historical failures for review, but only a new failed operation can
  // trigger the failure-count stop. Successful diagnostics may support repair.
  if (
    ((!!rawFailure && repeatedFailure >= 5) ||
      staleInvestigationCheckpoints >= 16 ||
      (repeatingCycle && staleInvestigationCheckpoints >= 12)) &&
    !freshValidation &&
    !freshInspection &&
    !freshExecution &&
    !!input.operation &&
    !expectedWrite &&
    action !== 'rebase'
  ) {
    action = 'blocked';
    finding(
      'plan_loop',
      'loop_stopped',
      'error',
      '反复失败或无进展循环已达到停止条件；保留全部记录，等待明确调整路径后恢复。',
    );
  }
  const playablePlateau = options.evidencePolicy === 'playtest' &&
    playableInvestigationPlateau({ sourceVersion: source, environmentVersion: environment,
      verifiedEvidence, noProgressCheckpoints });
  if ((staleInvestigationCheckpoints >= 8 || playablePlateau) && !progressed && action === 'continue') {
    action = 'change_strategy';
    finding(
      'plan_loop',
      'execution_required',
      'warning',
      playablePlateau
        ? '当前版本已实玩，但连续读取与计划没有推进交付；新覆盖不能解除执行要求。基于当前计划完成一个精确修改或补足缺失实证，随后核验；不要重复相同试玩或重提状态未知的评分。'
        : '读取与计划没有产生新的源码或运行实证；已保留覆盖范围和原归档，下一步应实际运行、验证或执行明确修改。',
    );
  }
  if (validationDebt >= 4 && options.evidencePolicy !== 'artifact' && action === 'continue') {
    action = 'verify';
    finding(
      'false_completion',
      'validation_debt',
      'warning',
      '源码已连续变更，尚无当前版本运行证据；优先实际运行或试玩。',
    );
  }
  const unresolvedChildren = input.unresolvedChildren ?? previous?.unresolvedChildren ?? 0;
  const conflictedLeases = input.conflictedLeases ?? previous?.conflictedLeases ?? 0;
  if (unresolvedChildren || conflictedLeases)
    finding(
      'collaboration',
      'unsettled_collaboration',
      conflictedLeases ? 'error' : 'warning',
      '子任务或共享租约尚未核对完成，主目标不可完成。',
    );
  if (activeErrors.length)
    finding(
      'false_completion',
      'active_runtime_errors',
      'error',
      '当前运行仍有实际错误，不接受文字成功汇报。',
    );
  return {
    checkpointId: options.checkpointId,
    sourceVersion: source,
    environmentVersion: environment,
    action,
    operationSignature,
    repeatedOperation,
    failureSignature,
    ...(failureCounts.length ? { failureCounts } : {}),
    repeatedFailure,
    noProgressCheckpoints,
    validationDebt,
    verifiedEvidence: verifiedEvidence.slice(-16),
    activeErrors,
    unresolvedChildren,
    conflictedLeases,
    strategyRevision: options.planRevision,
    cycle,
    observedResults,
    readCoverage,
    videoReadCoverage,
    ...(requiredRuleReadCoverage.length ? { requiredRuleReadCoverage } : {}),
    investigationProgress: (previous?.investigationProgress || 0) + Number(freshInspection),
    staleInvestigationCheckpoints,
    executionResults,
    ...(verifiedExecutionResults.length ? { verifiedExecutionResults } : {}),
    activity,
    strategyAttempt: previous?.strategyAttempt
      ? {
          ...previous.strategyAttempt,
          ...(input.operation && (progressed || freshExecution)
            ? {
                status:
                  freshValidation || sourceProgress || fresh > 0
                    ? ('progress' as const)
                    : ('executed' as const),
                checkpointId: options.checkpointId,
                methodHash: executionKey || operationSignature,
              }
            : {}),
        }
      : undefined,
    findings,
    lastProgressAt: progressed ? options.at : previous?.lastProgressAt,
    lastProgressCheckpointId: progressed
      ? options.checkpointId
      : previous?.lastProgressCheckpointId,
  };
}
