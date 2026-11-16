import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import {
  gameAssetMotionRuntimeFocus, gameAssetMotionPrepareFocus, gameAssetMotionAssemblyPlanFocus,
  gameAssetHandoffFocus, gameAssetMergeFocus, gameAssetConsumerWiringRepair,
  gameAssetAssemblyPlanFocus, gameAssetMotionWiring, gameAssetGodotMotionWiring,
  type GameAssetHandoffFocus,
} from './game-asset-handoff-focus.ts';
import { executionAssemblyKey, goalExecutionFocus, hasExecutionFocus, plannedRepairReadPriority,
  type GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalWorkingSet } from './goal-working-set.ts';
import type { gameMediaInventory } from './game-media-inventory.ts';
import type { PlaytestService } from './playtests.ts';
import { goalDigest } from './long-horizon.ts';
import { preparationRecord, type MainPreparationRecord } from './main-request-preparation.ts';
import { planCompletionBinding } from './structured-plan.ts';

type HandoffInput = Parameters<typeof gameAssetHandoffFocus>[0];
type WorkingSetInput = Parameters<typeof goalWorkingSet>[0];
/** Host supplies original permission/lease guards and scoped receipt readers.
 * This stage only constructs candidates, never claims, installs or submits. */
export function prepareMainAssetCandidates(o: {
  input: HandoffInput;
  execution?: GoalExecutionFocus;
  goal: AgentGoal;
  plan?: AgentPlan;
  inventory: ReturnType<typeof gameMediaInventory>;
  engine: string;
  focusAllowed: boolean;
  needsPlanRefresh: boolean;
  rebasePlanReady: boolean;
  failureNeedsPlanRefresh: boolean;
  writerAuthorized: boolean;
  canPlanAssetAssembly: boolean;
  canPrepare: (args: { outputDir: string }) => boolean;
  canEdit: (path: string) => boolean;
  canRead: NonNullable<Parameters<typeof goalExecutionFocus>[0]['canReadTarget']>;
  canPlan: (steps: AgentPlan['steps']) => boolean;
  canSettle: Parameters<typeof gameAssetMergeFocus>[0]['canSettle'];
  nativeMotionInput?: Pick<Parameters<typeof gameAssetGodotMotionWiring>[0],
    'readGodotPrepared' | 'readPlaytest' | 'readGodotEntry'>;
  playtests: Pick<PlaytestService, 'goalPlaytests'>;
  runIds: ReadonlySet<string>;
  latestGoalProbe?: ReturnType<PlaytestService['goalPlaytests']>[number];
  reuse?: { playtestId: string; observation?: Parameters<typeof gameAssetConsumerWiringRepair>[0]['observation'] };
  workingSet: Pick<WorkingSetInput, 'store' | 'scope' | 'recentMain' | 'maxBytes'>;
  guardEdit: (path: string) => boolean;
}) {
  const { goal, plan, inventory, engine, focusAllowed, canPlanAssetAssembly } = o;
  const input = { ...o.input, completionBinding: planCompletionBinding(goal) };
  const { source, owner } = input;
  const store = o.workingSet.store;
  const scope = { goalId: goal.id, contractHash: goal.contractHash!,
    sessionId: goal.sessionId, projectId: goal.projectId };
  const planningForAuthorizedWriter = o.needsPlanRefresh && !o.rebasePlanReady &&
    !o.failureNeedsPlanRefresh && o.writerAuthorized;
  const records: MainPreparationRecord[] = [];
  let handoff: GameAssetHandoffFocus | undefined, execution = o.execution;
  let motionWiring: NonNullable<ReturnType<typeof gameAssetMotionWiring>>['work'] | undefined;
  let godotMotionWiring: NonNullable<ReturnType<typeof gameAssetGodotMotionWiring>>['work'] | undefined;
  let rolloverMotion: { stepId: string; planRevision: number; sourceVersion: string } | undefined;
  const attempt = (name: string, eligible: boolean, build: () => GameAssetHandoffFocus | undefined) => {
    if (handoff) return;
    const focus = eligible ? build() : undefined;
    records.push(preparationRecord('asset', focus ? 'ready' : eligible ? 'absent' : 'blocked',
      focus ? [] : [eligible ? `${name}-evidence-or-guard-incomplete` : `${name}-prerequisite-missing`],
      { operation: name, key: focus?.key, mode: focus?.mode, sourceVersion: source.sha256 }, 'asset'));
    handoff = focus;
  };
  const motionInput = plan && { ...input, plan, scope, readPrepared: inventory.scopedPreparedMotionByManifest };
  if (motionInput && o.nativeMotionInput && goal.evidencePolicy === 'playtest' && inventory.hasScopedPreparedMotion) {
    const wiring = gameAssetGodotMotionWiring({
      ...motionInput, ...o.nativeMotionInput,
      planningForAuthorizedWriter, canEdit: o.canEdit,
    });
    godotMotionWiring = wiring?.work;
    attempt('godot-motion-resume', canPlanAssetAssembly, () =>
      wiring?.resume && o.canPlan(wiring.resume.assemblyPlan.steps) ? wiring.resume : undefined);
  }
  if (motionInput && ['Web', 'Three.js'].includes(engine) &&
    goal.evidencePolicy === 'playtest' && inventory.hasScopedPreparedMotion) {
    const wiring = engine === 'Web' ? gameAssetMotionWiring({
      ...motionInput, planningForAuthorizedWriter, readRuntime: inventory.scopedCanvasMotionByManifest,
      readProbe: (manifestPath, manifestSha256) =>
        o.latestGoalProbe?.sourceSha256 === source.sha256 && ['failed', 'interrupted'].includes(o.latestGoalProbe.status)
          ? undefined : o.playtests.goalPlaytests(owner, goal, {}).find(job =>
            job.motionProbe?.manifestPath === manifestPath && job.motionProbe.manifestSha256 === manifestSha256 &&
            !!job.runId && o.runIds.has(job.runId)),
      canEdit: o.canEdit,
    }) : undefined;
    motionWiring = wiring?.work;
    if (motionWiring?.stepStatus === 'in_progress' && motionWiring.probe?.observedCalls === 0 &&
      motionWiring.probe.moduleOrAtlasRequested === false && o.needsPlanRefresh &&
      !o.rebasePlanReady && !o.failureNeedsPlanRefresh)
      rolloverMotion = { stepId: motionWiring.stepId, planRevision: plan!.revision, sourceVersion: source.sha256 };
    attempt('motion-resume', canPlanAssetAssembly, () =>
      wiring?.resume && o.canPlan(wiring.resume.assemblyPlan.steps) ? wiring.resume : undefined);
    attempt('motion-runtime', focusAllowed, () =>
      gameAssetMotionRuntimeFocus({ ...motionInput, engine, canInstall: o.canPrepare }));
  }
  attempt('motion-prepare', focusAllowed, () => gameAssetMotionPrepareFocus({
    ...input, readImport: inventory.scopedImport, readPreparation: inventory.currentVideoPreparation,
    canPrepare: o.canPrepare,
  }));
  attempt('motion-assembly-plan', canPlanAssetAssembly && inventory.hasScopedPreparedMotion && !!plan, () =>
    gameAssetMotionAssemblyPlanFocus({
      ...input, engine, plan: plan!, readPrepared: inventory.scopedPreparedMotion,
      planningForAuthorizedWriter, ...(o.nativeMotionInput ?? {}),
      readPlaytest: o.nativeMotionInput?.readPlaytest ?? (() =>
        o.playtests.goalPlaytests(owner, goal, { sourceSha256: source.sha256 })[0] ??
        o.playtests.goalPlaytests(owner, goal, {}).find(job => job.runId && o.runIds.has(job.runId) &&
          job.resourceLoads?.coverage === 'observed')),
      canEdit: o.canEdit,
    }));
  attempt('import', focusAllowed, () => gameAssetHandoffFocus(input));
  attempt('merge', focusAllowed && !!o.reuse?.observation?.drawings && goal.evidencePolicy === 'playtest' &&
    input.tools.some(name => ['verify_subagent_result', 'apply_subagent_changes'].includes(name)), () => {
    const playtest = o.playtests.goalPlaytests(owner, goal, { sourceSha256: source.sha256 })[0];
    return playtest ? gameAssetMergeFocus({ ...input, playtest, observation: o.reuse!.observation!,
      readImport: inventory.scopedImport, canSettle: o.canSettle }) : undefined;
  });
  if (!handoff && (canPlanAssetAssembly || focusAllowed)) {
    const playtest = plan && o.playtests.goalPlaytests(owner, goal, { sourceSha256: source.sha256 })[0];
    const wiring = focusAllowed && plan && playtest && goal.runtime?.sourceVersion === source.sha256 &&
      o.reuse?.playtestId === playtest.id ? gameAssetConsumerWiringRepair({
        ...input, plan, playtest, observation: o.reuse.observation, readImport: inventory.scopedImport,
      }) : undefined;
    if (wiring && !hasExecutionFocus(store, owner, executionAssemblyKey(wiring.key))) {
      const { key, repair } = wiring;
      const focus = goalExecutionFocus({
        key, workingSet: goalWorkingSet({ ...o.workingSet, goal, source, includeCurrentRun: true,
          prioritizeRead: plannedRepairReadPriority([repair]) }),
        tools: input.tools, plannedRepairs: [repair],
        canEdit: path => path === repair.editTarget.path && o.guardEdit(path),
        canReadTarget: o.canRead,
      });
      if (focus && !hasExecutionFocus(store, owner, focus.key)) execution = focus;
    }
    attempt('assembly-plan', !!plan && !!playtest && canPlanAssetAssembly && !execution, () =>
      gameAssetAssemblyPlanFocus({ ...input, plan: plan!, playtest: playtest!, readImport: inventory.scopedImport }));
  }
  // Retain which sealed inputs were rejected before any candidate was minted.
  if (!handoff) records.push(preparationRecord('asset', 'absent', [
    ...(inventory.sourceSha256 !== source.sha256 ? ['inventory-source-mismatch'] : []),
    ...(!input.deliveries.some(d => d.gameAssetHandoffs?.length) ? ['sealed-asset-manifest-missing'] : []),
    ...(input.deliveries.some(d => d.gameAssetHandoffIssues?.length) ? ['sealed-asset-manifest-invalid'] : []),
    ...(input.deliveries.some(d => (d.relationCounts?.conflict ?? 0) > 0) ? ['delivery-source-conflict'] : []),
    'asset-pipeline-no-candidate',
  ], { sourceVersion: source.sha256, planRevision: plan?.revision,
    deliveriesSha256: goalDigest(input.deliveries.map(d => [d.taskId, d.taskSha256, d.privateSourceSha256])) }, 'asset'));
  return { handoff, execution, motionWiring, godotMotionWiring, rolloverMotion, records };
}
