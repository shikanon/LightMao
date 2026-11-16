import type { AgentGoal } from '../../packages/shared/types.ts';
import { observeSubagentDispositionWork, hasUnreviewedDispositionIntake } from './subagent-disposition-work-host.ts';
import { selectSubagentDispositionWork, type SubagentDispositionWorkScope } from './subagent-disposition-work.ts';
import { preparationRecord } from './main-request-preparation.ts';
type ObservationInput = Parameters<typeof observeSubagentDispositionWork>[0];

/** Read and select an existing disposition opportunity. Main still chooses
 * the disposition; this stage cannot accept a report, merge or release claims. */
export async function prepareMainDisposition(o: Pick<ObservationInput,
  'store' | 'service' | 'intake' | 'externalReadiness' | 'signal'> & {
  ownerId: string; projectId: string; sessionId: string; runId: string;
  goal?: AgentGoal; blockers: string[]; selectedAttemptKeys: ReadonlySet<string>;
  readSource: () => Promise<ObservationInput['source']>;
}) {
  if (o.blockers.length) return { work: undefined, scope: undefined,
    record: preparationRecord('disposition', 'blocked', o.blockers, {}, 'disposition') };
  try {
    const scopeBase = { ownerId: o.ownerId, projectId: o.projectId, sessionId: o.sessionId,
      goalId: o.goal!.id, contractHash: o.goal!.contractHash! };
    if (!hasUnreviewedDispositionIntake({ ...o, scope: scopeBase })) return {
      work: undefined, scope: undefined, record: preparationRecord('disposition', 'absent',
        ['unreviewed-intake-missing'], { intakeSha256: o.intake?.proof.sha256 }, 'disposition'),
    };
    const source = await o.readSource();
    const scope: SubagentDispositionWorkScope = { ...scopeBase, runId: o.runId, mainSourceSha256: source.sha256 };
    const observed = observeSubagentDispositionWork({ ...o, source, scope, enabled: true });
    const work = selectSubagentDispositionWork({ scope, ...observed, selectedAttemptKeys: o.selectedAttemptKeys });
    return { work, scope, record: preparationRecord('disposition', work ? 'ready' : 'absent',
      work ? [] : ['disposition-evidence-or-attempt-unavailable'],
      { sourceVersion: source.sha256, candidateCount: observed.candidates.length,
        intakeSha256: o.intake?.proof.sha256, attemptKey: work?.attemptKey }, 'disposition') };
  } catch (error) {
    o.signal?.throwIfAborted();
    return { work: undefined, scope: undefined, error,
      record: preparationRecord('disposition', 'unavailable', ['consistent-disposition-read-failed'], {}, 'disposition') };
  }
}
