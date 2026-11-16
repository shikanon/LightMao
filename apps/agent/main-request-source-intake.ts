import { needsMainRequestIntake } from './main-request-intake.ts';
import { readSubagentIntake, type SubagentIntakeInput, type SubagentIntakeResult } from './subagent-intake.ts';
import type { SubagentSourceDeliveryContext } from './subagent-source-delivery-context.ts';
import { preparationRecord } from './main-request-preparation.ts';

export async function prepareMainSourceIntake(input: Omit<SubagentIntakeInput, 'source'> & {
  previous?: SubagentIntakeResult;
  deliveries: readonly SubagentSourceDeliveryContext[];
  blockers: string[];
  readSource: () => Promise<SubagentIntakeInput['source']>;
}) {
  const { previous, deliveries, blockers } = input;
  if (blockers.length) return { intake: previous, refreshed: false,
    record: preparationRecord('intake', 'blocked', blockers, {}, 'integration') };
  if (!deliveries.some(d => d.status === 'available')) return { intake: previous, refreshed: false,
    record: preparationRecord('intake', 'absent', ['available-delivery-missing'], {}, 'integration') };
  // This lazy read retains the original fingerprint/read boundary and does not
  // introduce a write, claim, worker resume or new evidence from old receipts.
  const source = await input.readSource();
  const scope = { ownerId: input.ownerId, projectId: input.projectId, sessionId: input.sessionId,
    runId: input.runId, goalId: input.goalId, contractHash: input.contractHash, currentMainSha256: source.sha256 };
  if (!needsMainRequestIntake({ scope, deliveries, intake: previous })) return {
    intake: previous, refreshed: false,
    record: preparationRecord('intake', previous ? 'reused' : 'absent', ['refresh-not-required'],
      { sourceVersion: source.sha256, intakeSha256: previous?.proof.sha256 }, 'integration'),
  };
  try {
    const intake = await readSubagentIntake({ ...input, source });
    return { intake, refreshed: true, record: preparationRecord('intake',
      intake.proof.receipts.length ? 'ready' : 'absent',
      intake.rejected.map(r => r.code).concat(intake.proof.receipts.length ? [] : ['receipt-missing']),
      { sourceVersion: source.sha256, intakeSha256: intake.proof.sha256,
        receiptCount: intake.proof.receipts.length, rejectedCount: intake.rejected.length }, 'integration') };
  } catch (error) {
    input.signal?.throwIfAborted();
    return { intake: undefined, refreshed: true, error,
      record: preparationRecord('intake', 'unavailable', ['consistent-intake-read-failed'],
        { sourceVersion: source.sha256 }, 'integration') };
  }
}
