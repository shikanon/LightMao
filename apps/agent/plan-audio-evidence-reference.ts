import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, PlanStep } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { readAudioCoverageHandoff } from './audio-coverage-handoff.ts';

/** Resolve an address, never evidence. A complete native status must have
 * actually reached this Goal's Main, with matching project/reference pins.
 * Completion still rereads original jobs, capture bytes, source and timeline. */
export function planAudioEvidenceReference(
  store: Store, ownerId: string, goal: AgentGoal | undefined, step: PlanStep,
): string | undefined {
  const target = step.target;
  if (!goal || goal.status !== 'active' || !goal.currentRunId ||
      !goal.runtime?.sourceVersion || !goal.runtime.environmentVersion ||
      step.action !== 'assess' || target?.kind !== 'audio' || target.scope !== 'whole-game' ||
      target.sourceVersion !== goal.runtime.sourceVersion ||
      !target.referenceId || !target.referenceVersion) return;
  const reference = store.get<ReferenceMedia>('reference-media', target.referenceId, ownerId);
  if (!reference || reference.projectId !== goal.projectId || reference.status !== 'ready' ||
      reference.sha256 !== target.referenceVersion) return;
  // Address lookup must not depend on a conversational context budget.
  const handoff = readAudioCoverageHandoff(store, {
    ownerId, projectId: goal.projectId, sessionId: goal.sessionId, runId: goal.currentRunId,
  }, goal, 4 * 1024 * 1024);
  if (!handoff || handoff.rejectedArchives || handoff.omittedForBudget) return;
  const item = handoff.items.find(item => item.referenceId === target.referenceId &&
    item.referenceVersion === target.referenceVersion && item.sourceRelation === 'matches_current' &&
    item.completeRecordedAudio === true && typeof item.audioAssessmentRef === 'string');
  return item?.audioAssessmentRef as string | undefined;
}
