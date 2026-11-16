import type { AgentGoal, AgentPlan } from '../../packages/shared/types.ts';
import { planCompletionBinding, validPlanCompletion } from './structured-plan.ts';

/** A version-scoped view of host receipts, not a new acceptance channel.
 * Tested assertions and sampled media do not cover unobserved game rules. */
export function gameStageState(goal: AgentGoal, plan?: AgentPlan) {
  const runtime = goal.runtime, source = runtime?.sourceVersion, environment = runtime?.environmentVersion;
  const current = source && environment ? runtime.verifiedEvidence.filter(e =>
    e.sourceVersion === source && e.environmentVersion === environment) : [];
  const calibrated = plan?.goalId === goal.id && plan.contractHash === goal.contractHash &&
    plan.sessionId === goal.sessionId && plan.projectId === goal.projectId
    ? plan.steps.filter(s => s.status === 'completed' && validPlanCompletion(s, planCompletionBinding(goal))) : [];
  const refs = (kind: string) => current.filter(e => e.kind === kind).map(e => e.ref);
  const input = refs('playtest'), engine = refs('engine-job');
  // Generic engine receipts can be import/compile/script checks. Their kind
  // alone cannot attest that a game entry loaded or received player input.
  const entry = input.length ? 'observed-in-playtest' : 'unknown';
  const nextGate = !input.length ? 'current-version-input-playtest' : 'core-loop-and-uncovered-rules';
  return {
    protocol: 'lightmao-game-stage-state-v1' as const,
    goalId: goal.id, contractHash: goal.contractHash, sourceVersion: source, environmentVersion: environment,
    checkpointId: runtime?.checkpointId,
    engineering: runtime?.activity,
    verificationRequired: (runtime?.validationDebt ?? 0) >= 4,
    validationDebt: runtime?.validationDebt ?? 0,
    entry: { status: entry, evidenceRefs: input },
    engineeringExecutionRefs: engine,
    input: { status: input.length ? 'tested-assertions-passed' : 'unknown', evidenceRefs: input,
      scope: 'confirmed-input-and-supplied-assertions; state-declarations-remain-untrusted' },
    coreLoop: { status: 'unknown', reason: 'no-independent-required-rule-coverage-receipt' },
    visual: { status: refs('visual-assessment').length ? 'sampled-evidence' : 'unknown',
      evidenceRefs: refs('visual-assessment') },
    motion: { status: refs('motion-assessment').length ? 'sampled-visible-phases-only' : 'unknown',
      evidenceRefs: refs('motion-assessment'), continuousMotion: 'unknown' },
    audio: { status: refs('audio-assessment').length ? 'whole-reference-audio-evidence' : 'unknown',
      evidenceRefs: refs('audio-assessment'), synchronization: 'unknown' },
    calibratedStepIds: calibrated.map(s => s.id),
    nextGate, wholeGameVerified: false as const, grantsPermissions: false as const, grantsAcceptance: false as const,
  };
}
export type GameStageState = ReturnType<typeof gameStageState>;
