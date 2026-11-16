import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { CollaborationService } from './collaboration.ts';

export interface ApplySubagentChangesInput {
  service: CollaborationService;
  owner: string;
  project: string;
  session: string;
  run: string;
  taskId: string;
  /** A new current-run observation, never an implicitly reused old image. */
  evidenceId?: string;
  signal: AbortSignal;
}

export interface SubagentVerificationRenewal {
  fromRunId?: string;
  toRunId: string;
  /** Hash/live-evidence freshness does not accept code semantics or quality. */
  qualityAccepted: false;
}

/** Continue an existing file verification across Main checkpoints. Reported
 * tasks are never promoted here. verify/merge remain the authority for Goal,
 * source, monitoring, access, cancellation, leases, CAS and rollback checks. */
export async function applySubagentChanges(
  input: ApplySubagentChangesInput,
): Promise<SubAgentTask & { verificationRenewed?: SubagentVerificationRenewal }> {
  const { service, owner, project, session, run, taskId, signal } = input;
  signal.throwIfAborted();
  const task = service.assertModelTask(owner, project, session, taskId, run);
  let verificationRenewed: SubagentVerificationRenewal | undefined;
  if (task.status === 'verified' && task.verifiedRunId !== run) {
    // In particular, do not pass task.evidenceId: a previous Main's screenshot
    // is not current-run authority, even when source bytes happen to match.
    await service.verify(owner, project, run, taskId, input.evidenceId);
    verificationRenewed = {
      ...(task.verifiedRunId ? { fromRunId: task.verifiedRunId } : {}),
      toRunId: run,
      qualityAccepted: false,
    };
  }
  signal.throwIfAborted();
  service.assertModelTask(owner, project, session, taskId, run);
  const merged = await service.merge(owner, project, run, taskId, signal);
  return { ...merged, ...(verificationRenewed ? { verificationRenewed } : {}) };
}
