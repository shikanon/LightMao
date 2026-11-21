import { goalDigest } from './long-horizon.ts';
import { gameAssetHandoffPlanRevision } from './game-asset-handoff-focus.ts';
import type { MainRequestFocusCandidates, MainRequestFocusScope } from './main-preflight-focus.ts';
import { absentPreparationReasons, verifyMainPreparation } from './main-request-preparation.ts';

export type MainActionKind = 'integration' | 'asset' | 'refresh-plan' | 'execution' | 'disposition' | 'continue';
export interface MainActionCandidate {
  kind: MainActionKind;
  key: string;
  priority: number;
  reasons: string[];
}
export interface MainActionSnapshot {
  protocol: 'lightmao-main-action-snapshot-v1';
  runId: string;
  goal?: MainRequestFocusScope['goal'];
  planRevision?: number;
  needsPlanRefresh: boolean;
  dispositionWork: boolean;
  planIntent?: MainRequestFocusScope['planIntent'];
  preparation?: MainRequestFocusScope['preparation'];
  dependencyCalibration?: MainRequestFocusScope['dependencyCalibration'];
  gameStage?: MainRequestFocusScope['gameStage'];
  candidates: MainActionCandidate[];
  sha256: string;
}
export interface MainActionDecision {
  protocol: 'lightmao-main-action-decision-v1';
  snapshot: MainActionSnapshot;
  candidates: (MainActionCandidate & { status: 'selected' | 'deferred' | 'unavailable'; reason: string })[];
  selected?: { kind: MainActionKind; key: string };
  sha256: string;
}
function immutable<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) immutable(item);
    Object.freeze(value);
  }
  return value;
}
/** Read current host facts exactly once. The snapshot carries no callbacks,
 * permission grants, source bytes or claims that replay could execute. */
export function mainActionSnapshot(prepared: MainRequestFocusCandidates, scope: MainRequestFocusScope): MainActionSnapshot {
  if (scope.preparation) verifyMainPreparation(scope.preparation, scope.runId);
  const goal = scope.goal;
  const common = !goal ? ['goal-missing'] : [
    ...(goal.status !== 'active' ? ['goal-not-active'] : []),
    ...(goal.currentRunId !== scope.runId ? ['run-not-current'] : []),
  ];
  const candidates: MainActionCandidate[] = [];
  const add = (kind: MainActionKind, key: string, priority: number, reasons: string[]) =>
    candidates.push({ kind, key, priority, reasons: [...common, ...reasons,
      ...(kind === 'integration' || kind === 'asset' || kind === 'execution'
        ? scope.focusUnavailable?.[kind] ? [scope.focusUnavailable[kind]!] : [] : [])] });
  const { integration: i, handoff: h, execution: e } = prepared;
  const source = (version: string) => goal?.sourceVersion !== version ? ['source-version-changed'] : [];
  const contract = (id: string, hash: string) => [
    ...(goal?.id !== id ? ['goal-id-changed'] : []),
    ...(goal?.contractHash !== hash ? ['contract-changed'] : []),
  ];
  const revision = (value?: number) => value !== undefined && value !== scope.planRevision
    ? ['plan-revision-changed'] : [];
  const refresh = scope.needsPlanRefresh ? ['plan-refresh-required'] : [];
  const disposition = scope.dispositionWork ? ['disposition-in-progress'] : [];
  if (i) add('integration', i.key, 100, [
    ...disposition, ...refresh, ...source(i.sourceVersion), ...contract(i.goalId, i.contractHash),
    ...revision(i.planRevision), ...(i.runId !== scope.runId ? ['integration-run-changed'] : []),
    ...(scope.integrationAllowed === false ? ['integration-authority-changed'] : []),
    ...(scope.integrationClaimed?.(i) ? ['claim-already-recorded'] : []),
  ]);
  else add('integration', 'unprepared-integration', 100, ['candidate-not-prepared',
    ...absentPreparationReasons(scope.preparation, 'integration')]);
  if (h) add('asset', h.key, 90, [
    ...disposition, ...source(h.sourceVersion), ...contract(h.goalId, h.contractHash),
    ...revision(gameAssetHandoffPlanRevision(h)),
    ...(scope.needsPlanRefresh && !(h.mode === 'assembly-plan' && !scope.rebasePlanReady &&
      !scope.failureNeedsPlanRefresh) ? refresh : []),
    ...(scope.handoffClaimed(h) ? ['claim-already-recorded'] : []),
  ]);
  else add('asset', 'unprepared-asset', 90, ['candidate-not-prepared',
    ...absentPreparationReasons(scope.preparation, 'asset')]);
  if (scope.needsPlanRefresh) add('refresh-plan', 'refresh-plan', 80, [...disposition]);
  const verificationFirst = !!e?.functionalSliceRead || !!scope.gameStage?.verificationRequired && !!e &&
    !e.read && !e.editTarget && !e.editBinding && !e.createTarget &&
    e.tools.some(name => ['run_browser_playtest', 'run_godot_playtest'].includes(name));
  if (e) add('execution', e.key, verificationFirst ? 95 : 70, [
    ...disposition, ...refresh, ...source(e.sourceVersion), ...revision(e.planRevision),
    ...(e.planOperation ? contract(e.planOperation.goalId, e.planOperation.contractHash) : []),
    ...(e.structuredRead ? [
      ...contract(e.structuredRead.goalId, e.structuredRead.contractHash),
      ...(e.structuredRead.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.structuredRead.checkpointId !== goal?.checkpointId ? ['structured-read-checkpoint-changed'] : []),
      ...(e.structuredRead.stepId !== scope.planIntent?.stepId ? ['structured-read-plan-step-changed'] : []),
      ...(scope.planIntent?.action !== 'read' || scope.planIntent.target?.path !== e.read?.path
        ? ['structured-read-plan-target-changed'] : []),
    ] : []),
    ...(e.functionalSliceRead ? [
      ...contract(e.functionalSliceRead.goalId, e.functionalSliceRead.contractHash),
      ...(e.functionalSliceRead.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.functionalSliceRead.stepId !== scope.planIntent?.stepId ||
        scope.planIntent?.action !== 'playtest' ? ['slice-read-plan-step-changed'] : []),
    ] : []),
    ...(e.resultRead ? [
      ...contract(e.resultRead.goalId, e.resultRead.contractHash),
      ...(e.resultRead.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.resultRead.stepId !== scope.planIntent?.stepId ? ['motion-plan-step-changed'] : []),
    ] : []),
    ...(e.eventRead ? [
      ...contract(e.eventRead.goalId, e.eventRead.contractHash),
      ...(e.eventRead.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.eventRead.stepId !== scope.planIntent?.stepId ? ['event-plan-step-changed'] : []),
      ...(!scope.planIntent?.target?.eventPacket ||
        goalDigest(scope.planIntent.target.eventPacket) !== goalDigest(e.eventRead.packet)
        ? ['event-plan-packet-changed'] : []),
    ] : []),
    ...(e.audioCoverageRead ? [
      ...contract(e.audioCoverageRead.goalId, e.audioCoverageRead.contractHash),
      ...(e.audioCoverageRead.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.audioCoverageRead.stepId !== scope.planIntent?.stepId ? ['audio-plan-step-changed'] : []),
      ...(scope.planIntent?.action !== 'assess' || scope.planIntent.target?.kind !== 'audio' ||
        scope.planIntent.target.scope !== 'whole-game' ||
        scope.planIntent.target.referenceId !== e.audioCoverageRead.referenceId ||
        scope.planIntent.target.referenceVersion !== e.audioCoverageRead.referenceVersion ||
        scope.planIntent.target.sourceVersion !== e.sourceVersion ? ['audio-plan-target-changed'] : []),
    ] : []),
    ...(e.firstGodotPlaytest ? [
      ...contract(e.firstGodotPlaytest.goalId, e.firstGodotPlaytest.contractHash),
      ...(e.firstGodotPlaytest.runId !== scope.runId ? ['playtest-run-changed'] : []),
    ] : []),
    ...(e.firstPlaytest?.binding ? [
      ...contract(e.firstPlaytest.binding.goalId, e.firstPlaytest.binding.contractHash),
      ...(e.firstPlaytest.binding.runId !== scope.runId ? ['playtest-run-changed'] : []),
      ...(e.firstPlaytest.binding.environmentVersion !== goal?.environmentVersion ? ['environment-version-changed'] : []),
      ...(e.firstPlaytest.checkpointId !== goal?.checkpointId ? ['playtest-checkpoint-changed'] : []),
      ...(e.planStepId !== scope.planIntent?.stepId || scope.planIntent?.action !== 'playtest' ||
        scope.planIntent.target?.engine !== 'browser' || scope.planIntent.target.replayOf
        ? ['playtest-plan-target-changed'] : []),
    ] : []),
    ...(e.reviewId ? (goal?.reviewId !== e.reviewId ? ['review-changed'] : [])
      : (!(e.createTarget || e.editTarget || e.replay || e.planOperation || e.firstGodotPlaytest || e.firstPlaytest?.binding || e.resultRead || e.eventRead || e.audioCoverageRead || e.structuredRead || e.functionalSliceRead) ||
          e.planRevision === undefined ? ['execution-binding-missing'] : [])),
    ...(scope.executionClaimed(e.key) ? ['claim-already-recorded'] : []),
    ...(scope.dependenciesReady === false ? ['plan-dependency-incomplete'] : []),
    ...(scope.dependencyProblems || []),
  ]);
  else add('execution', 'unprepared-execution', 70, ['candidate-not-prepared',
    ...absentPreparationReasons(scope.preparation, 'execution')]);
  if (scope.dispositionWork) add('disposition', 'disposition', 60, []);
  add('continue', 'continue', 0, [...disposition, ...refresh]);
  const body = { protocol: 'lightmao-main-action-snapshot-v1' as const, runId: scope.runId,
    goal: goal ? structuredClone(goal) : undefined, planRevision: scope.planRevision,
    needsPlanRefresh: scope.needsPlanRefresh, dispositionWork: scope.dispositionWork, candidates };
  const withIntent = scope.planIntent ? { ...body, planIntent: structuredClone(scope.planIntent) } : body;
  const withPreparation = scope.preparation ? { ...withIntent, preparation: structuredClone(scope.preparation) } : withIntent;
  const calibrated = scope.dependencyCalibration
    ? { ...withPreparation, dependencyCalibration: structuredClone(scope.dependencyCalibration) } : withPreparation;
  const staged = scope.gameStage ? { ...calibrated, gameStage: structuredClone(scope.gameStage) } : calibrated;
  return immutable(JSON.parse(JSON.stringify({ ...staged, sha256: goalDigest(staged) })));
}
/** Pure, deterministic and replayable priority arbitration. Deferred reasons
 * identify the selected action; unavailable reasons retain every failed guard. */
export function arbitrateMainActions(snapshot: MainActionSnapshot): MainActionDecision {
  if (snapshot.preparation) verifyMainPreparation(snapshot.preparation, snapshot.runId);
  const { sha256, ...body } = snapshot;
  if (goalDigest(body) !== sha256) throw Error('动作状态快照哈希不匹配');
  const ordered = [...snapshot.candidates].sort((a, b) => b.priority - a.priority || a.key.localeCompare(b.key));
  const first = ordered.find(c => !c.reasons.length);
  const result = { protocol: 'lightmao-main-action-decision-v1' as const, snapshot,
    selected: first && { kind: first.kind, key: first.key },
    candidates: ordered.map(c => ({ ...c,
      status: c.reasons.length ? 'unavailable' as const : c === first ? 'selected' as const : 'deferred' as const,
      reason: c.reasons.length ? c.reasons.join(',') : c === first ? 'highest-ready-priority'
        : `higher-priority:${first?.kind}:${first?.key}`,
    })),
  };
  return immutable({ ...result, sha256: goalDigest(result) });
}
export function mainActionAvailable(prepared: MainRequestFocusCandidates, decision: MainActionDecision): MainRequestFocusCandidates {
  const ready = (kind: MainActionKind) => decision.candidates.some(c => c.kind === kind && c.status !== 'unavailable');
  return { integration: ready('integration') ? prepared.integration : undefined,
    handoff: ready('asset') ? prepared.handoff : undefined,
    execution: ready('execution') ? prepared.execution : undefined,
    ...(decision.candidates.some(c => c.kind === 'execution' && c.priority === 95 && c.status !== 'unavailable')
      ? { verificationFirst: true as const } : {}),
  };
}
export function mainActionObservation(decision: MainActionDecision, stage: 'projection' | 'claim' | 'execution',
  kind: MainActionKind, key: string, outcome: 'ready' | 'rejected' | 'consumed', reason: string) {
  return { protocol: 'lightmao-main-action-observation-v1', decisionSha256: decision.sha256,
    snapshotSha256: decision.snapshot.sha256, stage, kind, key, outcome, reason,
    executesTool: stage === 'execution' && outcome === 'consumed', grantsAcceptance: false, progressGranted: false };
}
