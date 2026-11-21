import type { AgentGoal, AgentPlan, CloudBootstrap, EngineJob, PlaytestJob, Run } from '../../packages/shared/types.ts';
import type { GoalCheckpoint } from '../../packages/shared/long-horizon.ts';
import type { Store } from '../../packages/shared/store.ts';
import { isBrowserGameEngine } from '../../packages/shared/game-engines.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { WorkflowService } from './workflows.ts';
import type { CollaborationService } from './collaboration.ts';
import type { GameCollaborationOrchestrator } from './game-collaboration-orchestrator.ts';
import { GAME_CONTRACT_PATH } from './game-collaboration-orchestrator.ts';
import { gameContractRepairFocusAllowed } from './game-contract-gate.ts';
import type { gameMediaInventory } from './game-media-inventory.ts';
import { scopedMotionAssemblyProbe, type gameAssetMotionWiring } from './game-asset-handoff-focus.ts';
import type { ReferenceMediaService } from './reference-media.ts';
import type { PlaytestService } from './playtests.ts';
import type { playtestReuseObservation } from './playtest-rendering-context.ts';
import type { MotionClockObservation } from './playtest-motion-wiring.ts';
import { preparedMotionReplayBaseline } from './playtest-motion.ts';
import { firstBrowserPlaytestFocus, firstGodotPlaytestFocus } from './first-playtest-focus.ts';
import { goalDigest } from './long-horizon.ts';
import { overlaps } from './resource-leases.ts';
import { goalWorkingSet } from './goal-working-set.ts';
import { activePlanStep, readyPlanSteps, planCompletionBinding, planDependencyProblems, planStepDefinitionHash } from './structured-plan.ts';
import { executionPlanDependencyAction, resolvePlanActionStep } from './plan-action-binding.ts';
import { structuredNativeReplayFocus } from './native-replay-focus.ts';
import { structuredBrowserReplayFocus } from './browser-replay-focus.ts';
import {
  browserReferenceRepairSite, motionClockRepairSite, executionFocusKey, executionRepairKey,
  executionAssemblyKey, executionAssessmentKey, executionCreationKey, executionDependencyKey,
  executionMotionWiringKey, gameMediaWiringFocus, goalExecutionFocus, hasExecutionFocus,
  hasVisualAssessmentAttempt, plannedAssetAssemblyStep, plannedBrowserPlaytestStep,
  plannedCompositeOriginRefreshStep,
  plannedMissingMainFile, plannedRepairReadPriority, plannedRepairStep, plannedRepairTarget,
  plannedVerificationStep, plannedVisualAssessment, type GoalExecutionFocus,
} from './goal-execution-focus.ts';
import { preparationRecord, type MainPreparationRecord } from './main-request-preparation.ts';
import { motionResultReadFocus } from './motion-result-read-focus.ts';
import { eventResultReadFocus } from './event-result-read-focus.ts';
import { eventPacketReadArgs } from './event-plan-observation.ts';
import { audioCoverageReadFocus, audioCoverageReadArgs } from './audio-coverage-read-focus.ts';
import { structuredReadFocus } from './structured-read-focus.ts';

type WorkingSetInput = Parameters<typeof goalWorkingSet>[0];
type Observation = NonNullable<Awaited<ReturnType<typeof playtestReuseObservation>>> & {
  motionClock?: MotionClockObservation;
};
type Operation = 'functional-slice-read' | 'media-wiring' | 'structured-file-read' | 'motion-result-read' | 'event-result-read' | 'audio-coverage-read' | 'structured-native-replay' | 'structured-browser-replay' | 'browser-replay' | 'first-godot-playtest' |
  'first-browser-playtest' | 'reviewed-execution' | 'planned-repair' | 'main-file-creation';
export interface MainExecutionPreparationInput {
  store: Store;
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  engine: string;
  source?: EngineSnapshot;
  backendSha256?: string;
  focusAllowed: boolean;
  blockers: string[];
  integrationPrepared: boolean;
  assetPrepared: boolean;
  execution?: GoalExecutionFocus;
  functionalSliceRead?: { focus?: GoalExecutionFocus; reasons: string[] };
  collaborationGoal?: AgentGoal;
  policy?: ReturnType<WorkflowService['runtimePolicy']>;
  workflows: Pick<WorkflowService, 'goal' | 'executionFocusReview' | 'guard'>;
  collaboration: Pick<CollaborationService, 'leases'>;
  tools: string[];
  plugins: CloudBootstrap['plugins'];
  inventory?: ReturnType<typeof gameMediaInventory>;
  references: Awaited<ReturnType<ReferenceMediaService['list']>>;
  playtests: Pick<PlaytestService, 'goalPlaytests' | 'firstPlaytestPreview' | 'addedMediaSincePlaytest'>;
  runIds: ReadonlySet<string>;
  latestProbe?: ReturnType<PlaytestService['goalPlaytests']>[number];
  reuse?: { playtestId: string; observation?: Observation };
  wiringEvidence?: Awaited<ReturnType<PlaytestService['assetWiringEvidence']>>;
  motionWiring?: NonNullable<ReturnType<typeof gameAssetMotionWiring>>['work'];
  workingSet: Pick<WorkingSetInput, 'scope' | 'recentMain' | 'maxBytes'>;
  contractGate?: Parameters<typeof gameContractRepairFocusAllowed>[0];
  contractInUse: () => boolean;
  observeMainFiles: () => ReturnType<GameCollaborationOrchestrator['observeMainFiles']>;
  /** Retain partial diagnostics if a host reader throws; never a decision hook. */
  onRecord?: (record: MainPreparationRecord) => void;
}

/** Candidate construction only. Original host receipts, permissions and claims
 * remain authoritative. No tool is executed or claimed in this stage. */
export function prepareMainExecutionCandidates(o: MainExecutionPreparationInput) {
  const { store, ownerId: owner, projectId, sessionId, runId, source, tools,
    workflows, playtests, inventory, latestProbe, policy } = o;
  let execution = o.execution;
  const records: MainPreparationRecord[] = [];
  const currentPlan = () => store.get<AgentPlan>('agent-plan', sessionId, owner);
  const dependencyReasons = (plan: AgentPlan | undefined, goal: AgentGoal | undefined) =>
    planDependencyProblems(plan?.steps.find(s => s.status === 'in_progress'), plan?.steps || [],
      planCompletionBinding(goal)).map(p => `dependency:${p.dependencyId}:${p.reason}`);
  const enabled = new Set(o.plugins.filter(p => p.installed && p.enabled).flatMap(p => p.tools));
  const leases = () => o.collaboration.leases.list(owner, projectId);
  const guard = (goal: AgentGoal, name: string, args: Record<string, unknown>, paths?: string[]) =>
    workflows.guard(owner, goal.id, { name, args, argsSha256: goalDigest(args), affectedPaths: paths }).allowed;
  const common = (originalEventRead = false) => [
    ...(!source ? ['source-snapshot-missing'] : []),
    ...(!o.focusAllowed ? o.blockers.length
      ? o.blockers.filter(reason => !originalEventRead || reason !== 'contract-prerequisite-required')
      : ['execution-focus-not-allowed'] : []),
    ...(o.assetPrepared ? ['asset-candidate-prepared'] : []),
  ];
  const idle = () => [...common(), ...(execution ? ['earlier-execution-candidate-prepared'] : [])];
  const verificationRequired = o.collaborationGoal?.evidencePolicy === 'playtest' &&
    (o.collaborationGoal.runtime?.validationDebt ?? 0) >= 4;
  // A sealed asset candidate does not postpone an already viable input test.
  // Integration, contract, effect, plan and exact dependency guards still win.
  const validationIdle = () => idle().filter(reason =>
    !verificationRequired || reason !== 'asset-candidate-prepared');
  const authority = (goal: AgentGoal | undefined, environment = false) => [
    ...(goal?.status !== 'active' ? ['goal-not-active'] : []),
    ...(goal?.currentRunId !== runId ? ['run-not-current'] : []),
    ...(goal?.runtime?.sourceVersion !== source?.sha256 ? ['runtime-source-mismatch'] : []),
    ...(environment && !goal?.contractHash ? ['contract-missing'] : []),
    ...(environment && !goal?.runtime?.environmentVersion ? ['environment-missing'] : []),
  ];
  const attempt = (operation: Operation, blockers: string[], build: (reasons: string[]) => GoalExecutionFocus | undefined) => {
    const record = preparationRecord('execution', 'unavailable', ['candidate-construction-incomplete'],
      { operation, sourceVersion: source?.sha256, inheritedExecutionKey: execution?.key,
        disposition: 'unavailable' }, 'execution');
    records.push(record);
    o.onRecord?.(record);
    const reasons = [...blockers];
    let candidate = blockers.length ? undefined : build(reasons);
    if (candidate) {
      const plan = currentPlan(), goal = workflows.goal(owner, sessionId);
      const selected = resolvePlanActionStep({ plan, goal }, executionPlanDependencyAction(candidate));
      const problems = [...selected.reasons, ...planDependencyProblems(selected.step, plan?.steps || [],
        planCompletionBinding(goal)).map(p => `dependency:${p.dependencyId}:${p.reason}`)];
      if (problems.length) { reasons.push(...problems); candidate = undefined; }
    }
    const claimed = candidate && hasExecutionFocus(store, owner, candidate.key);
    if (claimed) reasons.push('claim-already-recorded');
    const selected = !!candidate && !claimed;
    const deferred = blockers.some(r => ['earlier-execution-candidate-prepared', 'asset-candidate-prepared',
      'integration-candidate-prepared', 'versioned-execution-candidate-prepared'].includes(r));
    Object.assign(record, preparationRecord('execution', selected ? 'ready' : blockers.length ? 'blocked' : 'absent',
      selected ? [] : reasons.length ? reasons : [`${operation}-host-proof-incomplete`], {
        operation, key: candidate?.key, sourceVersion: source?.sha256, planRevision: candidate?.planRevision,
        disposition: selected ? 'selected' : deferred ? 'deferred' : 'unavailable',
        inheritedExecutionKey: execution?.key,
      }, 'execution'));
    if (selected) {
      // Preserve the existing exception: a current planned repair can replace
      // an unversioned replay. Keep the displaced candidate in diagnostics.
      for (const previous of records.filter(r => r !== record && r.status === 'ready')) {
        previous.status = 'blocked'; previous.reasons = [`superseded-by-${operation}`];
        previous.facts.disposition = 'deferred';
      }
      if (execution) record.facts.replacesExecutionKey = execution.key;
      execution = candidate;
    }
  };
  const workingSet = (goal: AgentGoal, recent: boolean, repairs: Parameters<typeof plannedRepairReadPriority>[0]) =>
    goalWorkingSet({ ...o.workingSet, store, goal, source: source!,
      recentMain: recent ? o.workingSet.recentMain : [], includeCurrentRun: true,
      prioritizeRead: plannedRepairReadPriority(repairs) });

  const wiringEvidence = o.wiringEvidence, wiring = wiringEvidence?.registration;
  const wiringGoal = o.collaborationGoal;
  attempt('functional-slice-read', [
    ...common().filter(reason => !o.functionalSliceRead?.focus || reason !== 'asset-candidate-prepared'),
    ...(execution ? ['earlier-execution-candidate-prepared'] : []),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('read_playtest_log') || !enabled.has('read_playtest_log')
      ? ['slice-read-tool-unavailable'] : []),
  ], reasons => {
    reasons.push(...(o.functionalSliceRead?.reasons ?? ['slice-read-original-candidate-unavailable']));
    const focus = o.functionalSliceRead?.focus;
    if (!focus?.functionalSliceRead) return;
    const current = workflows.goal(owner, sessionId);
    if (!current || !workflows.guard(owner, current.id, {
      name: 'read_playtest_log', args: focus.functionalSliceRead.args,
      argsSha256: goalDigest(focus.functionalSliceRead.args), originalFunctionalSliceRead: focus,
    }).allowed) {
      reasons.push('slice-read-guard-rejected'); return;
    }
    return focus;
  });
  attempt('media-wiring', [...idle(), ...(!isBrowserGameEngine(o.engine) ? ['browser-engine-required'] : []),
    ...authority(wiringGoal), ...(wiringGoal?.evidencePolicy !== 'playtest' ? ['playtest-policy-required'] : []),
    ...(!wiring ? ['media-wiring-registration-missing'] : []),
    ...(wiringEvidence?.sourceSha256 !== source?.sha256 ? ['wiring-source-mismatch'] : []),
    ...(inventory?.sourceSha256 !== source?.sha256 ? ['inventory-source-mismatch'] : []),
    ...(!tools.includes('edit_file') ? ['edit-tool-unavailable'] : []),
  ], reasons => {
    if (!source!.files.some(f => f.path === wiring!.path && f.sha256 === wiring!.expectedSha256)) {
      reasons.push('wiring-file-version-mismatch'); return;
    }
    if (!wiring!.mediaPaths.every(path => {
      const file = source!.files.find(f => f.path === path);
      return file && inventory?.scopedImport(path)?.sha256 === file.sha256;
    })) { reasons.push('wiring-media-import-proof-missing'); return; }
    if (leases().some(l => overlaps(l.path, wiring!.path))) { reasons.push('wiring-path-leased'); return; }
    if (!guard(wiringGoal!, 'edit_file', { path: wiring!.path }, [wiring!.path])) {
      reasons.push('wiring-edit-guard-rejected'); return;
    }
    const plan = currentPlan();
    if (plan?.goalId !== wiringGoal!.id || plan.contractHash !== wiringGoal!.contractHash) {
      reasons.push('current-plan-binding-missing'); return;
    }
    return gameMediaWiringFocus({ goalId: wiringGoal!.id, sourceVersion: source!.sha256,
      planRevision: plan.revision, playtestId: wiringEvidence!.playtestId, wiring: wiring! });
  });
  attempt('structured-file-read', [...idle(),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('read_file') || !enabled.has('read_file') ? ['structured-read-tool-unavailable'] : []),
  ], reasons => {
    const plan = currentPlan();
    if (!plan?.steps.some(s => s.status === 'in_progress' && s.action === 'read')) {
      reasons.push('structured-read-step-missing'); return;
    }
    const goal = workflows.goal(owner, sessionId);
    const result = structuredReadFocus({ projectId, sessionId, runId, source: source!,
      goal, plan, checkpoint: goal?.runtime?.checkpointId
        ? store.get<GoalCheckpoint>('goal-checkpoint', goal.runtime.checkpointId, owner) : undefined });
    reasons.push(...result.reasons);
    if (!result.focus) return;
    if (!guard(goal!, 'read_file', result.focus.read!)) {
      reasons.push('structured-read-guard-rejected'); return;
    }
    return result.focus;
  });
  // This original local reader changes no game source, input or media. A
  // missing authored gameplay contract may block implementation candidates,
  // but cannot replace or hide already sealed diagnostic evidence.
  attempt('event-result-read', [...common(true), ...(execution ? ['earlier-execution-candidate-prepared'] : []),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('inspect_playtest_capture') || !enabled.has('inspect_playtest_capture')
      ? ['event-result-tool-unavailable'] : []),
  ], reasons => {
    const goal = workflows.goal(owner, sessionId);
    const result = eventResultReadFocus({ store, ownerId: owner, projectId, sessionId, runId,
      backendSha256: o.backendSha256, sourceVersion: source!.sha256, goal, plan: currentPlan(),
      runIds: o.runIds, references: o.references });
    reasons.push(...result.reasons);
    if (!result.focus) return;
    if (!guard(goal!, 'inspect_playtest_capture', eventPacketReadArgs(result.focus.eventRead!.packet))) {
      reasons.push('event-result-guard-rejected'); return;
    }
    return result.focus;
  });
  attempt('motion-result-read', [...idle(),
    ...(!tools.includes('get_perception_result') || !enabled.has('get_perception_result')
      ? ['motion-result-tool-unavailable'] : []),
  ], reasons => {
    const plan = currentPlan();
    if (!plan?.steps.some(step => step.status === 'in_progress' &&
      step.action === 'assess' && step.target?.kind === 'motion')) {
      reasons.push('motion-assess-step-missing'); return;
    }
    const goal = workflows.goal(owner, sessionId);
    const result = motionResultReadFocus({ store, ownerId: owner, projectId, sessionId, runId,
      backendSha256: o.backendSha256, sourceVersion: source!.sha256, goal, plan,
      runIds: o.runIds, references: o.references });
    reasons.push(...result.reasons);
    if (!result.focus) return;
    if (!guard(goal!, 'get_perception_result', { jobId: result.focus.resultRead!.jobId })) {
      reasons.push('motion-result-guard-rejected'); return;
    }
    return result.focus;
  });
  attempt('audio-coverage-read', [...idle(),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('list_references') || !enabled.has('list_references')
      ? ['audio-coverage-tool-unavailable'] : []),
  ], reasons => {
    const plan = currentPlan();
    if (!plan?.steps.some(s => s.status === 'in_progress' && s.action === 'assess' && s.target?.kind === 'audio')) {
      reasons.push('audio-assess-step-missing'); return;
    }
    const goal = workflows.goal(owner, sessionId);
    const result = audioCoverageReadFocus({ store, ownerId: owner, projectId, sessionId, runId,
      sourceVersion: source!.sha256, goal, plan, runIds: o.runIds, references: o.references });
    reasons.push(...result.reasons);
    if (!result.focus) return;
    if (!guard(goal!, 'list_references', audioCoverageReadArgs(result.focus.audioCoverageRead!.referenceId))) {
      reasons.push('audio-coverage-guard-rejected'); return;
    }
    return result.focus;
  });
  attempt('structured-native-replay', [...validationIdle(), ...(o.engine !== 'Godot' ? ['godot-engine-required'] : []),
    ...authority(wiringGoal, true), ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('run_godot_playtest') || !enabled.has('run_godot_playtest') ? ['godot-playtest-tool-unavailable'] : []),
  ], reasons => {
    const current = wiringGoal!;
    const plan = currentPlan(), selected = activePlanStep(plan, source!.sha256, planCompletionBinding(current))?.target?.replayOf;
    reasons.push(...dependencyReasons(plan, current));
    const baseline = selected ? store.get<PlaytestJob>('playtest', selected, owner) : undefined;
    const originalRun = baseline?.runId ? store.get<Run>('run', baseline.runId, owner) : undefined;
    if (baseline && (originalRun?.goalId !== current.id || originalRun.projectId !== projectId ||
      originalRun.sessionId !== sessionId)) {
      reasons.push('native-replay-original-goal-scope-mismatch'); return;
    }
    const result = structuredNativeReplayFocus({ goal: current, plan: currentPlan(), sourceVersion: source!.sha256,
      jobs: baseline ? [baseline] : [], runIds: o.runIds });
    reasons.push(...result.reasons);
    if (result.focus && !guard(current, 'run_godot_playtest', result.focus.replay!)) {
      reasons.push('native-replay-guard-rejected'); return;
    }
    return result.focus;
  });
  attempt('structured-browser-replay', [...validationIdle(), ...(!isBrowserGameEngine(o.engine) ? ['browser-engine-required'] : []),
    ...authority(wiringGoal, true), ...(o.integrationPrepared ? ['integration-candidate-prepared'] : []),
    ...(!tools.includes('run_browser_playtest') || !enabled.has('run_browser_playtest') ? ['browser-playtest-tool-unavailable'] : []),
  ], reasons => {
    const current = wiringGoal!;
    const plan = currentPlan(), selected = activePlanStep(plan, source!.sha256, planCompletionBinding(current))?.target?.replayOf;
    reasons.push(...dependencyReasons(plan, current));
    const baseline = selected ? store.get<PlaytestJob>('playtest', selected, owner) : undefined;
    const originalRun = baseline?.runId ? store.get<Run>('run', baseline.runId, owner) : undefined;
    if (baseline && (originalRun?.goalId !== current.id || originalRun.projectId !== projectId ||
      originalRun.sessionId !== sessionId)) {
      reasons.push('browser-replay-original-goal-scope-mismatch'); return;
    }
    const result = structuredBrowserReplayFocus({ goal: current, plan, sourceVersion: source!.sha256,
      jobs: baseline ? [baseline] : [], runIds: o.runIds });
    reasons.push(...result.reasons);
    if (result.focus && !guard(current, 'run_browser_playtest', result.focus.replay!)) {
      reasons.push('browser-replay-guard-rejected'); return;
    }
    return result.focus;
  });
  attempt('browser-replay', [...validationIdle(), ...(!isBrowserGameEngine(o.engine) ? ['browser-engine-required'] : []),
    ...authority(wiringGoal, true), ...(wiringGoal?.evidencePolicy !== 'playtest' ? ['playtest-policy-required'] : []),
    ...(!tools.includes('run_browser_playtest') ? ['browser-playtest-tool-unavailable'] : []),
  ], reasons => {
    const current = wiringGoal!, rawPlan = currentPlan();
    const plan = rawPlan?.goalId === current.id && rawPlan.contractHash === current.contractHash ? rawPlan : undefined;
    const active = activePlanStep(plan, source!.sha256, planCompletionBinding(current));
    const dependencies = dependencyReasons(plan, current);
    if (dependencies.length) { reasons.push(...dependencies); return; }
    if (active?.target?.replayOf) {
      reasons.push('structured-replay-requires-selected-original'); return;
    }
    const probe = plan && inventory?.hasScopedPreparedMotion && scopedMotionAssemblyProbe(store, owner,
      { goalId: current.id, contractHash: current.contractHash!, sessionId, projectId }, plan, inventory, source!, true);
    const motionBaseline = probe && preparedMotionReplayBaseline(active, probe,
      playtests.goalPlaytests(owner, current, { sourceSha256: source!.sha256 }), source!.sha256);
    let baseline = motionBaseline || undefined;
    const composite = o.reuse?.playtestId === latestProbe?.id && o.reuse?.observation?.sourceSha256 === source!.sha256
      ? o.reuse.observation.wideComposite : undefined;
    const compositeOriginRefresh = !baseline && latestProbe?.status === 'passed' &&
      latestProbe.sourceSha256 === source!.sha256 && !!active &&
      plannedCompositeOriginRefreshStep(active, source!.sha256) &&
      !!composite?.length && !composite.some(row => row.setter);
    if (compositeOriginRefresh) baseline = latestProbe;
    const motionWriteNeedsReplay = probe && (current.runtime?.validationDebt ?? 0) > 0 &&
      active?.editTarget?.contextPaths?.includes(probe.manifestPath);
    if (!baseline && (plannedBrowserPlaytestStep(active, source!.sha256) ||
      (active?.editTarget && (motionWriteNeedsReplay || plannedVerificationStep(active, source!.sha256))))) {
      if (latestProbe && latestProbe.status !== 'running' && latestProbe.sourceSha256 !== source!.sha256)
        baseline = playtests.goalPlaytests(owner, current, {}).find(job =>
          job.runId && o.runIds.has(job.runId) && job.browserInputRecipe?.version === 'browser-input-recipe-v1');
    }
    if (!plan || !baseline?.runId || !o.runIds.has(baseline.runId) ||
      baseline.browserInputRecipe?.version !== 'browser-input-recipe-v1') {
      reasons.push(...(!plan ? ['current-plan-binding-missing'] : []),
        ...(!baseline ? ['replay-baseline-missing'] : []),
        ...(baseline && (!baseline.runId || !o.runIds.has(baseline.runId)) ? ['replay-run-out-of-scope'] : []),
        'replay-command-proof-incomplete'); return;
    }
    const replay = { replayOf: baseline.id, expectedSourceSha256: source!.sha256,
      expectedRecipeSha256: baseline.browserInputRecipe.sha256 };
    if (!guard(current, 'run_browser_playtest', replay)) { reasons.push('replay-guard-rejected'); return; }
    return goalExecutionFocus({
      key: executionFocusKey(current.id, current.contractHash!, source!.sha256, current.runtime!.environmentVersion!),
      workingSet: { sourceVersion: source!.sha256, entries: [] }, tools: ['run_browser_playtest'], canEdit: () => false,
      replay, replayPlanRevision: plan.revision, compositeOriginRefresh,
      ...(motionBaseline && probe ? { motionEvidenceRefresh: { probe, planRevision: plan.revision } } : {}),
    });
  });
  const motionClock = o.reuse?.playtestId === latestProbe?.id ? o.reuse?.observation?.motionClock : undefined;
  attempt('first-godot-playtest', [...validationIdle(), ...(o.engine !== 'Godot' ? ['godot-engine-required'] : []),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : [])], reasons => {
    const current = workflows.goal(owner, sessionId);
    if (!current) { reasons.push('goal-missing'); return; }
    const checkpoint = current.runtime?.checkpointId
      ? store.get<GoalCheckpoint>('goal-checkpoint', current.runtime.checkpointId, owner) : undefined;
    const engineJobId = checkpoint?.input.execution?.ref;
    const focus = firstGodotPlaytestFocus({ goal: current, plan: currentPlan(), source: source!, checkpoint,
      engineJob: engineJobId ? store.get<EngineJob>('engine-job', engineJobId, owner) : undefined,
      tools: tools.filter(name => enabled.has(name)), hasPriorPlaytest: !!latestProbe,
      guardAllowed: guard(current, 'run_godot_playtest', {}),
    });
    if (!focus) reasons.push(...(latestProbe ? ['prior-playtest-exists'] : []),
      ...(!checkpoint ? ['current-checkpoint-missing'] : []), ...(!engineJobId ? ['completed-engine-job-missing'] : []),
      ...(!enabled.has('run_godot_playtest') || !tools.includes('run_godot_playtest') ? ['godot-playtest-tool-unavailable'] : []),
      'first-godot-host-proof-incomplete');
    return focus;
  });
  attempt('first-browser-playtest', [...validationIdle(),
    ...(!isBrowserGameEngine(o.engine) ? ['browser-engine-required'] : []),
    ...(o.collaborationGoal?.evidencePolicy !== 'playtest' ? ['browser-playtest-policy-required'] : []),
    ...(o.integrationPrepared ? ['integration-candidate-prepared'] : [])], reasons => {
    const current = workflows.goal(owner, sessionId);
    if (!current) { reasons.push('goal-missing'); return; }
    const plan = currentPlan();
    const active = activePlanStep(plan, source!.sha256, planCompletionBinding(current));
    const preview = playtests.firstPlaytestPreview(owner, current, source!.sha256);
    const checkpoint = current.runtime?.checkpointId
      ? store.get<GoalCheckpoint>('goal-checkpoint', current.runtime.checkpointId, owner) : undefined;
    const review = active?.action === 'playtest' ? undefined
      : workflows.executionFocusReview(owner, sessionId, runId, source!.sha256);
    const focus = firstBrowserPlaytestFocus({ goal: current, review, plan, source: source!, checkpoint, preview,
      tools: tools.filter(name => enabled.has(name)), hasPriorPlaytest: !!latestProbe,
      guardAllowed: guard(current, 'run_browser_playtest', {}),
    });
    if (!focus) reasons.push(...(latestProbe ? ['prior-playtest-exists'] : []),
      ...(!preview ? ['same-source-preview-missing'] : []), ...(!checkpoint ? ['current-checkpoint-missing'] : []),
      'first-browser-host-proof-incomplete');
    return focus;
  });
  // Review is read only and retains its original entry guard. The first browser
  // candidate and ordinary reviewed candidate share this settled review.
  const review = source && o.focusAllowed && (!o.assetPrepared || verificationRequired) && !execution
    ? workflows.executionFocusReview(owner, sessionId, runId, source.sha256) : undefined;
  if (source && review) {
    const key = executionFocusKey(review.goalId, review.contractHash, source.sha256, review.environmentVersion);
    const current = workflows.goal(owner, sessionId), rawPlan = currentPlan();
    const plan = current && rawPlan?.goalId === current.id && rawPlan.contractHash === current.contractHash ? rawPlan : undefined;
    const binding = planCompletionBinding(current);
    const active = activePlanStep(plan, source.sha256, binding);
    attempt('reviewed-execution', [...(!current ? ['goal-missing'] : []),
      ...(execution ? ['earlier-execution-candidate-prepared'] : [])], reasons => {
      const failedReference = browserReferenceRepairSite(latestProbe, source, active?.editTarget);
      const clockSite = active?.editTarget && motionClockRepairSite(latestProbe, source, active.editTarget, motionClock);
      const ordinary = !hasExecutionFocus(store, owner, executionRepairKey(key)) || readyPlanSteps(plan, source.sha256, binding).some(item => {
        const target = plannedRepairTarget(item);
        return target && !hasExecutionFocus(store, owner,
          executionRepairKey(key, true, target, item.id === active?.id ? clockSite : undefined));
      });
      const assemblyPlan = !clockSite && inventory?.sourceSha256 === source.sha256 &&
        !hasExecutionFocus(store, owner, executionAssemblyKey(key))
        ? plannedAssetAssemblyStep(active, source, inventory.scopedImport) : undefined;
      const edits = ordinary && plan && !plannedVerificationStep(active, source.sha256)
        ? [...readyPlanSteps(plan, source.sha256, binding).filter(item => item.status === 'in_progress'),
          ...readyPlanSteps(plan, source.sha256, binding).filter(item => item.status === 'pending')].flatMap(item => {
            const step = plannedRepairStep(item, source.sha256);
            return step && step !== assemblyPlan?.step ? [{ step, editTarget: plannedRepairTarget(item),
              planStepId: item.id, planStepDefinitionHash: planStepDefinitionHash(item),
              ...(item.id === active?.id && clockSite ? { runtimeSite: clockSite } : {}) }] : [];
          }) : [];
      const reference = current!.evidencePolicy === 'playtest' && (current!.visualMinScore ?? 70) > 0 &&
        o.references.length === 1 && o.references[0].status === 'ready' && o.references[0].frames.length &&
        tools.includes('evaluate_game_visuals') && plan && plannedVisualAssessment(plan.steps, source.sha256, o.references[0], binding)
        ? o.references[0] : undefined;
      const prior = edits.length || assemblyPlan || reference
        ? playtests.goalPlaytests(owner, current!, { sourceSha256: source.sha256 })[0] : undefined;
      const assessment = reference && prior?.runId && o.runIds.has(prior.runId) && (prior.captures?.length ?? 0) >= 2 &&
        !hasExecutionFocus(store, owner, executionAssessmentKey(key, reference.id)) &&
        !hasVisualAssessmentAttempt(store, owner, projectId, { sourceSha256: source.sha256, referenceSha256: reference.sha256 })
        ? { referenceId: reference.id, referenceSha256: reference.sha256, playtestId: prior.id, sourceSha256: source.sha256 } : undefined;
      const historical = !prior && !failedReference && current!.evidencePolicy === 'playtest' && (ordinary || assemblyPlan)
        ? playtests.goalPlaytests(owner, current!, {}).find(job => job.runId && o.runIds.has(job.runId)) : undefined;
      const recipe = historical && historical.sourceSha256 !== source.sha256 &&
        historical.browserInputRecipe?.version === 'browser-input-recipe-v1'
        ? { playtestId: historical.id, recipeSha256: historical.browserInputRecipe.sha256 } : undefined;
      const added = assemblyPlan && historical && recipe && playtests.addedMediaSincePlaytest(owner, historical, source);
      const baseline = prior || (added && added.every(file => inventory?.scopedImport(file.path)?.sha256 === file.sha256)
        ? historical : undefined);
      const assembly = assemblyPlan && baseline && plan ? {
        step: assemblyPlan.step, ...(active?.action ? { editTarget: plannedRepairTarget(active) } : {}),
        ...(active ? { planStepId: active.id, planStepDefinitionHash: planStepDefinitionHash(active) } : {}),
        playtestId: baseline.id, inputActions: baseline.inputActions, assetAssembly: {
          planRevision: plan.revision, baselineSourceSha256: baseline.sourceSha256,
          sourceRelation: prior ? 'same-source' as const : 'verified-imports-added' as const,
          assets: assemblyPlan.assets, target: assemblyPlan.target, intentPaths: assemblyPlan.intentPaths,
        },
      } : undefined;
      if ((clockSite && plannedVerificationStep(active, source.sha256)) ||
        !(assembly || assessment || (ordinary && (prior || recipe ||
          (!failedReference && !review.repairOnly && !hasExecutionFocus(store, owner, key)))))) {
        reasons.push(...(clockSite ? ['motion-clock-needs-read-first'] : []),
          ...(!ordinary ? ['repair-claim-already-recorded'] : []),
          ...(review.repairOnly && !prior && !recipe ? ['repair-playtest-baseline-missing'] : []),
          ...(failedReference ? ['runtime-reference-needs-planned-repair'] : []), 'review-execution-proof-incomplete');
        return;
      }
      const pathLeases = leases();
      const repairs = [...(assembly ? [assembly] : []), ...(prior ? edits.map(edit => ({
        ...edit, planRevision: plan?.revision, playtestId: prior.id, inputActions: prior.inputActions,
      })) : [])];
      const focus = goalExecutionFocus({ key, reviewId: review.id,
        workingSet: workingSet(current!, !!prior || !!assembly, [...(assembly ? [assembly] : []), ...edits]),
        tools: tools.filter(name => name === 'record_progress' || enabled.has(name)),
        canEdit: path => {
          const allowed = path !== GAME_CONTRACT_PATH && !pathLeases.some(l => overlaps(l.path, path)) &&
            (policy?.failureRecovery?.status !== 'active' || guard(current!, 'edit_file', { path }, [path]));
          if (!allowed) reasons.push(path === GAME_CONTRACT_PATH ? 'contract-write-protected'
            : pathLeases.some(l => overlaps(l.path, path)) ? 'repair-path-leased' : 'repair-edit-guard-rejected');
          return allowed;
        },
        canReadTarget: (args, readKey) => {
          const claimed = hasExecutionFocus(store, owner, readKey);
          const allowed = !claimed && guard(current!, 'read_file', args);
          if (!allowed) reasons.push(claimed ? 'target-read-claim-already-recorded' : 'target-read-guard-rejected');
          return allowed;
        },
        plannedRepairs: repairs, replay: ordinary && recipe
          ? { replayOf: recipe.playtestId, expectedSourceSha256: source.sha256,
            expectedRecipeSha256: recipe.recipeSha256 } : undefined,
        assessment,
      });
      if (focus && (!review.repairOnly || focus.priorPlaytestId || focus.read)) return focus;
      reasons.push(focus ? 'repair-only-review-needs-playtest-or-read' : 'current-execution-pages-or-target-incomplete');
    });
  } else {
    attempt('reviewed-execution', [...idle(), 'settled-execution-review-unavailable'], () => undefined);
  }
  attempt('planned-repair', [...common(),
    ...(execution && !(execution.replay && execution.planRevision === undefined)
      ? ['versioned-execution-candidate-prepared'] : []),
    ...(!tools.includes('edit_file') && !(motionClock && tools.includes('read_file')) ? ['repair-tool-unavailable'] : []),
  ], reasons => {
    const current = workflows.goal(owner, sessionId), plan = currentPlan();
    const active = activePlanStep(plan, source!.sha256, planCompletionBinding(current)), target = active?.editTarget;
    const contractRepair = gameContractRepairFocusAllowed(o.contractGate, active, o.contractInUse());
    const intendedEdit = target && plannedRepairStep(active, source!.sha256);
    const clockSite = target && motionClockRepairSite(latestProbe, source!, target, motionClock);
    const clockReadOnly = !!clockSite && !intendedEdit, step = intendedEdit || (clockReadOnly ? active?.text : undefined);
    const blockers = [...authority(current, true),
      ...(!['continue', 'change_strategy', 'verify'].includes(current?.runtime?.action ?? '') ? ['runtime-action-not-executable'] : []),
      ...(!plan || plan.goalId !== current?.id || plan.contractHash !== current?.contractHash ? ['current-plan-binding-missing'] : []),
      ...(!active ? ['active-ready-plan-step-missing'] : []), ...(!step || !target ? ['planned-repair-target-missing'] : []),
      ...dependencyReasons(plan, current),
      ...(target?.path === GAME_CONTRACT_PATH && !contractRepair ? ['contract-write-protected'] : []),
    ];
    if (blockers.length) { reasons.push(...blockers); return; }
    if (leases().some(l => overlaps(l.path, target!.path))) { reasons.push('repair-path-leased'); return; }
    if (!clockReadOnly && !guard(current!, 'edit_file', { path: target!.path }, [target!.path])) {
      reasons.push('repair-edit-guard-rejected'); return;
    }
    const wiring = o.motionWiring;
    const motionEdit = wiring && active?.id === wiring.stepId && wiring.sourceVersion === source!.sha256 &&
      wiring.target.path === target!.path && wiring.probe?.observedCalls === 0 && !clockSite &&
      !browserReferenceRepairSite(latestProbe, source!, target!)
      ? { stepId: wiring.stepId, manifestPath: wiring.runtime.manifestPath, manifestSha256: wiring.runtime.manifestSha256,
        runtimeSha256: wiring.runtime.sha256, importSpecifier: wiring.importSpecifier } : undefined;
    const baseKey = executionFocusKey(current!.id, current!.contractHash!, source!.sha256, current!.runtime!.environmentVersion!);
    const key = motionEdit ? executionMotionWiringKey(baseKey, motionEdit) : baseKey;
    const dependencies = !clockReadOnly && tools.includes('read_file') ? target!.contextPaths?.flatMap(path => {
      if (path === motionEdit?.manifestPath) return [];
      const file = source!.files.find(item => item.path === path);
      if (!file) { reasons.push('declared-dependency-file-missing'); return []; }
      if (hasExecutionFocus(store, owner, executionDependencyKey(key, path, file.sha256))) {
        reasons.push('dependency-read-claim-already-recorded'); return [];
      }
      if (!guard(current!, 'read_file', { path, offset: 0, limit: 4000 })) {
        reasons.push('dependency-read-guard-rejected'); return [];
      }
      return [file];
    }) : undefined;
    const runtimeSite = clockSite ?? browserReferenceRepairSite(latestProbe, source!, target!);
    if (!clockReadOnly && !dependencies?.length &&
      hasExecutionFocus(store, owner, executionRepairKey(key, true, target!, runtimeSite))) {
      reasons.push('repair-claim-already-recorded'); return;
    }
    const prior = playtests.goalPlaytests(owner, current!, { sourceSha256: source!.sha256 })[0];
    const repair = { step: step!, editTarget: target!, planRevision: plan!.revision, clockReadOnly,
      planStepId: active!.id, planStepDefinitionHash: planStepDefinitionHash(active!),
      ...(contractRepair ? { contractRepair: true as const } : {}), ...(motionEdit ? { motionWiring: motionEdit } : {}),
      ...(runtimeSite ? { runtimeSite } : {}), ...(prior ? { playtestId: prior.id, inputActions: prior.inputActions } : {}) };
    const focus = goalExecutionFocus({ key, workingSet: workingSet(current!, true, [repair]), tools,
      canEdit: path => !clockReadOnly && path === target!.path,
      canReadTarget: (args, readKey) => {
        const claimed = hasExecutionFocus(store, owner, readKey);
        const allowed = !claimed && guard(current!, 'read_file', args);
        if (!allowed) reasons.push(claimed ? 'target-read-claim-already-recorded' : 'target-read-guard-rejected');
        return allowed;
      }, plannedRepairs: [repair], readDependencies: dependencies,
    });
    if (!focus) reasons.push('current-repair-pages-or-target-incomplete');
    return focus;
  });
  const mainFiles = o.observeMainFiles();
  attempt('main-file-creation', [...idle(), ...(!mainFiles ? ['sealed-main-file-scope-missing'] : []),
    ...(!tools.includes('write_file') ? ['write-tool-unavailable'] : [])], reasons => {
    const current = workflows.goal(owner, sessionId), plan = currentPlan(),
      step = activePlanStep(plan, source!.sha256, planCompletionBinding(current));
    const path = plannedMissingMainFile(step, mainFiles!.missingPaths);
    const blockers = [...authority(current, true),
      ...(!plan || plan.goalId !== current?.id || plan.contractHash !== current?.contractHash ? ['current-plan-binding-missing'] : []),
      ...(!path || !step ? ['planned-missing-main-file-target-missing'] : []),
      ...dependencyReasons(plan, current),
    ];
    if (blockers.length) { reasons.push(...blockers); return; }
    if (leases().some(l => overlaps(l.path, path!))) { reasons.push('creation-path-leased'); return; }
    const key = executionFocusKey(current!.id, current!.contractHash!, source!.sha256, current!.runtime!.environmentVersion!);
    if (hasExecutionFocus(store, owner, executionCreationKey(key, path!))) { reasons.push('creation-claim-already-recorded'); return; }
    if (!guard(current!, 'write_file', { path, createOnly: true }, [path!])) { reasons.push('creation-write-guard-rejected'); return; }
    const priority = plannedRepairReadPriority([step!.text]);
    const focus = goalExecutionFocus({ key, workingSet: goalWorkingSet({
      ...o.workingSet, store, goal: current!, source: source!, includeCurrentRun: true,
      prioritizeRead: entry => typeof entry.path === 'string' && mainFiles!.presentPaths.includes(entry.path) ? priority(entry) + 1 : 0,
    }), tools: ['write_file'], canEdit: () => false,
      plannedCreation: { path: path!, step: step!, planRevision: plan!.revision, presentPaths: mainFiles!.presentPaths } });
    if (!focus) reasons.push('current-main-dependency-pages-missing');
    return focus;
  });
  if (verificationRequired) {
    const ready = !!execution && !execution.read && !execution.editTarget && !execution.editBinding &&
      !execution.createTarget && execution.tools.some(name => ['run_browser_playtest', 'run_godot_playtest'].includes(name));
    const checks = records.filter(r => ['structured-native-replay', 'structured-browser-replay', 'browser-replay',
      'first-godot-playtest', 'first-browser-playtest'].includes(String(r.facts.operation)));
    const record = preparationRecord('execution', ready ? 'ready' : 'blocked',
      ready ? ['current-version-verification-selected'] : [
        'verification-deferred', ...checks.flatMap(r => r.reasons.map(reason => `${r.facts.operation}:${reason}`)),
      ], { operation: 'verification-scheduling', validationDebt: o.collaborationGoal?.runtime?.validationDebt,
        sourceVersion: source?.sha256, key: execution?.key,
        selectedOperation: execution?.tools[0], disposition: ready ? 'selected' : 'deferred',
        acceptanceGranted: false }, 'execution');
    records.push(record); o.onRecord?.(record);
  }
  return { execution, mainFiles, records };
}
