import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { PlanAction, PlanTarget, PlanStep } from '../../packages/shared/types.ts';
import type { MainPreparationSnapshot } from './main-request-preparation.ts';
import type { PlanDependencyCalibration } from './plan-dependency-calibration.ts';
import type { GameStageState } from './game-stage-state.ts';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai';
import { executionFocusPayload, type GoalExecutionFocus } from './goal-execution-focus.ts';
import {
  arbitrateMainActions, mainActionSnapshot, mainActionAvailable, mainActionObservation,
  type MainActionDecision,
} from './main-action-arbitration.ts';
import {
  sourceIntegrationFocusPayload, type SourceIntegrationFocus,
} from './subagent-source-integration-focus.ts';
import {
  gameAssetHandoffImportWireParameters,
  gameAssetMotionPrepareWireParameters,
  type GameAssetHandoffFocus,
} from './game-asset-handoff-focus.ts';

/** These candidates have already passed the host's current Goal, source, plan,
 * claim availability and quarantine checks. Projection never claims a focus. */
export interface MainRequestFocusCandidates {
  integration?: SourceIntegrationFocus;
  handoff?: GameAssetHandoffFocus;
  execution?: GoalExecutionFocus;
  verificationFirst?: true;
}

export interface MainRequestFocusScope {
  runId: string;
  goal?: {
    id: string;
    status: string;
    currentRunId?: string;
    contractHash?: string;
    sourceVersion?: string;
    environmentVersion?: string;
    checkpointId?: string;
    reviewId?: string;
  };
  planRevision?: number;
  needsPlanRefresh: boolean;
  rebasePlanReady: boolean;
  failureNeedsPlanRefresh: boolean;
  dispositionWork: boolean;
  integrationAllowed?: boolean;
  dependenciesReady?: boolean;
  dependencyCalibration?: PlanDependencyCalibration;
  dependencyProblems?: string[];
  gameStage?: GameStageState;
  focusUnavailable?: Partial<Record<'integration' | 'asset' | 'execution', string>>;
  preparation?: MainPreparationSnapshot;
  planIntent?: { stepId: string; origin: 'structured' | 'legacy-prose'; action?: PlanAction; target?: PlanTarget;
    dependsOn?: string[]; expectedEvidence?: PlanStep['expectedEvidence'] };
  integrationClaimed?: (focus: SourceIntegrationFocus) => boolean;
  handoffClaimed: (focus: GameAssetHandoffFocus) => boolean;
  executionClaimed: (key: string) => boolean;
}

/** Share current-state eligibility between preflight and final wire selection.
 * Claim callbacks are read-only. The final atomic claim remains authoritative. */
export function availableMainRequestFocus(
  prepared: MainRequestFocusCandidates, scope: MainRequestFocusScope,
): MainRequestFocusCandidates {
  return mainActionAvailable(prepared, arbitrateMainActions(mainActionSnapshot(prepared, scope)));
}

/** Share the final wire declaration with history budgeting. Native onPayload
 * still rechecks the host state and atomically claims only a viable request. */
type FocusPayload = NonNullable<ReturnType<typeof executionFocusPayload>> & Record<string, unknown>;
export function mainRequestFocusPayload(
  payload: unknown, candidates: MainRequestFocusCandidates,
): { kind: 'asset'; focus: GameAssetHandoffFocus; payload: FocusPayload } |
  { kind: 'integration'; focus: SourceIntegrationFocus; payload: FocusPayload } |
  { kind: 'execution'; focus: GoalExecutionFocus; payload: FocusPayload } | undefined {
  const { integration, handoff, execution } = candidates;
  if (integration) {
    const projected = sourceIntegrationFocusPayload(payload, integration);
    if (projected) return { kind: 'integration' as const, focus: integration, payload: projected };
  }
  if (candidates.verificationFirst && execution) {
    const projected = executionFocusPayload(payload, execution);
    if (projected) return { kind: 'execution' as const, focus: execution, payload: projected };
  }
  if (handoff) {
    const projected = executionFocusPayload(payload, handoff);
    if (projected) {
      const tools = handoff.mode === 'import'
        ? projected.tools.map(tool => ({ ...tool, function: { ...tool.function,
            description: '导入当前核对的封存素材。单一候选传空对象，多个候选只传assetId。',
            parameters: gameAssetHandoffImportWireParameters(handoff),
          } }))
        : handoff.mode === 'motion-prepare' || handoff.mode === 'motion-runtime'
          ? projected.tools.map(tool => ({ ...tool, function: { ...tool.function,
              description: handoff.mode === 'motion-runtime'
                ? '安装当前已核验图集的Canvas模块。调用时传空对象。'
                : '加工当前宿主已绑定的已导入视频。可选动画配置使用当前声明。',
              parameters: handoff.mode === 'motion-runtime'
                ? { type: 'object', properties: {}, additionalProperties: false }
                : gameAssetMotionPrepareWireParameters(tool.function.parameters),
            } }))
          : projected.tools;
      return { kind: 'asset' as const, focus: handoff, payload: { ...projected, tools } };
    }
  }
  if (execution) {
    const projected = executionFocusPayload(payload, execution);
    if (projected) return { kind: 'execution' as const, focus: execution, payload: projected };
  }
}

/** Snapshot -> candidates -> arbitration -> final projection -> atomic claim.
 * A failed projection/claim is an observation, never execution progress. */
export function selectMainRequestFocus(payload: unknown, host: {
  current: () => { prepared: MainRequestFocusCandidates; scope: MainRequestFocusScope };
  finalize: (payload: FocusPayload) => FocusPayload;
  claim: (selected: NonNullable<ReturnType<typeof mainRequestFocusPayload>>) => boolean;
  observe: (decision: MainActionDecision, observation?: ReturnType<typeof mainActionObservation>) => void;
}) {
  const unavailable: MainRequestFocusScope['focusUnavailable'] = {};
  for (let attempt = 0; attempt < 3; attempt++) {
    const { prepared, scope } = host.current();
    const decision = arbitrateMainActions(mainActionSnapshot(prepared, { ...scope, focusUnavailable: unavailable }));
    host.observe(decision);
    const available = mainActionAvailable(prepared, decision);
    const selected = mainRequestFocusPayload(payload, available);
    if (!selected) {
      for (const c of decision.candidates.filter(c => c.status !== 'unavailable' &&
        ['integration', 'asset', 'execution'].includes(c.kind)))
        host.observe(decision, mainActionObservation(decision, 'projection', c.kind, c.key,
          'rejected', 'host-anchor-or-tool-declaration-missing'));
      return { decision, selected: undefined };
    }
    // Payload projection may skip a higher ready candidate with a missing
    // host anchor/capability. Retain that reason in the final replay snapshot.
    const higher = decision.candidates.filter(c => c.status !== 'unavailable' &&
      c.priority > decision.candidates.find(c => c.key === selected.focus.key && c.kind === selected.kind)!.priority &&
      (c.kind === 'integration' || c.kind === 'asset' || c.kind === 'execution'));
    if (higher.length) {
      for (const c of higher) {
        unavailable[c.kind as keyof typeof unavailable] = 'host-anchor-or-tool-declaration-missing';
        host.observe(decision, mainActionObservation(decision, 'projection', c.kind, c.key,
          'rejected', 'host-anchor-or-tool-declaration-missing'));
      }
      continue;
    }
    let final: FocusPayload;
    try { final = host.finalize(selected.payload); }
    catch (error) {
      host.observe(decision, mainActionObservation(decision, 'projection', selected.kind, selected.focus.key,
        'rejected', 'final-request-budget-rejected'));
      throw error;
    }
    if (host.claim(selected)) {
      host.observe(decision, mainActionObservation(decision, 'claim', selected.kind, selected.focus.key,
        'ready', 'atomic-claim-recorded'));
      return { decision, selected: { ...selected, payload: final } };
    }
    unavailable[selected.kind] = 'atomic-claim-rejected';
    host.observe(decision, mainActionObservation(decision, 'claim', selected.kind, selected.focus.key,
      'rejected', 'atomic-claim-rejected'));
  }
  const { prepared, scope } = host.current();
  const decision = arbitrateMainActions(mainActionSnapshot(prepared, { ...scope, focusUnavailable: unavailable }));
  host.observe(decision);
  return { decision, selected: undefined };
}

/** Budget only the already-authorized final declaration. Do not change native
 * messages, executable tools, source selections, request caps or claim records.
 * Missing anchors/tools retain the broad budget; the final wire guard is intact. */
export function mainPreflightTools(messages: AgentMessage[], candidates: MainRequestFocusCandidates) {
  const tools = getCurrentTools(messages);
  const projected = mainRequestFocusPayload({
    messages: [{ role: 'system', content: getCurrentSystemPrompt(messages) }],
    tools: tools.map(tool => ({ type: 'function', function: tool })),
  }, candidates);
  return projected ? projected.payload.tools.map(tool => tool.function) : tools;
}
