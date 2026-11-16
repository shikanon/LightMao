import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { assertSubagentSubmittedSource } from './subagent-source-submission.ts';
import { readSubagentAttemptStop, recoveryDigest, subagentExecutionRuns } from './subagent-recovery.ts';
import { readSubagentExecutionScope } from './subagent-no-delivery.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';

/** Authentic original source and host-stop provenance for read/review only.
 * No worker continuation, permission, decision, status transition or acceptance
 * is granted. Callers still check current Goal/Main, real bytes and their own
 * native operation guards. An explicit user veto always wins. */
export function hasStoppedSubagentSource(
  store: Pick<Store, 'get' | 'list' | 'db'>, owner: string, task: SubAgentTask,
) {
  try {
    if (!['interrupted', 'verified', 'merged'].includes(task.status) ||
      task.userStop || store.get('subagent-user-stop', task.id, owner) ||
      !task.goalBinding || !task.runtimeAttempt || !task.sourceSubmission) return false;
    const cancellation = store.get<any>('subagent-cancellation', task.id, owner);
    if (!cancellation) return false;
    const { sha256, ...body } = cancellation;
    if (sha256 !== recoveryDigest(body) || body.id !== task.id || body.ownerId !== owner ||
      body.projectId !== task.projectId || body.sessionId !== task.sessionId ||
      body.parentRunId !== task.parentRunId ||
      recoveryDigest(body.goalBinding) !== recoveryDigest(task.goalBinding) ||
      recoveryDigest(body.cancellation) !== recoveryDigest(task.cancellation)) return false;
    const stop = readSubagentAttemptStop(store, owner, task);
    if (stop?.origin !== 'host' ||
      !['SERVICE_SHUTDOWN', 'SERVICE_RESTART', 'LEASE_FENCED'].includes(stop.code ?? '') ||
      task.cancellation?.origin !== 'host' ||
      !['SERVICE_SHUTDOWN', 'SERVICE_RESTART', 'LEASE_FENCED'].includes(task.cancellation.code ?? '') ||
      task.interruptionRef !== recoveryDigest({ owner, taskId: task.id, attemptId: task.runtimeAttempt.id }))
      return false;
    subagentExecutionRuns(store, owner, task);
    if (!assertSubagentSubmittedSource(store, owner, task)) return false;
    return hasObservedSourceImplementationScope(task, readSubagentExecutionScope(store, owner, task)?.tools);
  } catch { return false; }
}
