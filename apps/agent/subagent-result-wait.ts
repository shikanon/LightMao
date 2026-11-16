import { createHash } from 'node:crypto';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { CollaborationService } from './collaboration.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex');
const object = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
type Scope = { projectId: string; sessionId: string; goalId: string; contractHash: string };
const alive = (observation: unknown, scope: Scope) => object(observation) &&
  observation.source === 'local-collaboration-runtime' && observation.matchesCurrentGoal === true &&
  object(observation.currentGoalBinding) &&
  observation.currentGoalBinding.goalId === scope.goalId &&
  observation.currentGoalBinding.contractHash === scope.contractHash &&
  observation.currentGoalBinding.projectId === scope.projectId &&
  observation.currentGoalBinding.status === 'active' &&
  object(observation.activity) && observation.activity.workerAttached === true &&
  observation.activity.cancellationRequested === false &&
  observation.activity.deliveryStopped === false && observation.activity.merging === false;

/** Only a successful, bounded native wait on the actual still-attached worker
 * is an administrative waiting boundary. Prose, timestamps, queued status and
 * a caller-authored waiting flag are insufficient. No guard is bypassed. */
export function nativeSubagentResultWait(input: {
  name: string;
  args: unknown;
  result: unknown;
  failed: boolean;
  scope: Scope;
  currentTask: (id: string) => SubAgentTask;
  currentObservation: (id: string) => ReturnType<CollaborationService['observation']>;
}) {
  const { name, args, result, scope } = input;
  if (name !== 'get_subagent_result' || input.failed || !object(args) ||
    typeof args.taskId !== 'string' || !Number.isSafeInteger(args.waitSeconds) ||
    args.waitSeconds < 1 || args.waitSeconds > 25 || !object(result) ||
    result.id !== args.taskId || result.projectId !== scope.projectId ||
    result.sessionId !== scope.sessionId || !['queued', 'running'].includes(result.status) ||
    !alive(result.hostObservation, scope)) return;
  try {
    // These readers are supplied by the host, never by model arguments or
    // returned tool data. Normal execution and Goal applicability checks remain.
    const task = input.currentTask(args.taskId), observation = input.currentObservation(args.taskId);
    if (task.id !== args.taskId || task.projectId !== scope.projectId ||
      task.sessionId !== scope.sessionId || !['queued', 'running'].includes(task.status) ||
      task.goalBinding?.goalId !== scope.goalId ||
      !task.runtimeAttempt?.id || result.runtimeAttempt?.id !== task.runtimeAttempt.id ||
      hash(result.goalBinding) !== hash(task.goalBinding) ||
      hash(result.sourceBinding) !== hash(task.sourceBinding) || !alive(observation, scope)) return;
    return {
      protocol: 'lightmao-native-subagent-result-wait-v1' as const,
      taskId: task.id, attemptId: task.runtimeAttempt.id, waitSeconds: args.waitSeconds,
      scope, status: task.status,
      checkpointRef: task.memory?.checkpointId,
      interpretation: 'confirmed native worker wait; no execution failure or playable progress',
      grantsPermissions: false as const, grantsAcceptance: false as const, progressGranted: false as const,
    };
  } catch {
    // Missing, foreign, cancelled or stale work remains ordinary unresolved
    // output/failure. Its original result and all guard ledgers are preserved.
    return;
  }
}
