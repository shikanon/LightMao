import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { readGoalAmendmentLineage } from './goal-scoped-amendment.ts';
import { sameSubagentAssignmentAcrossRecovery } from './subagent-recovery-lineage.ts';
import { SubagentTaskContexts } from './subagent-task-context.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';

type ReadStore = Pick<Store, 'get' | 'list' | 'db'>;
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function must(v: unknown): asserts v {
  if (!v) throw Object.assign(Error('原交付的当前审阅规范、尝试、Main身份或状态无法认证'),
    { code: 'SUBAGENT_SOURCE_REVIEW_SCOPE', statusCode: 409 });
}
export const subagentSourceLedgerScope = (ownerId: string, task: SubAgentTask) => {
  must(task.goalBinding);
  return { ownerId, projectId: task.projectId, sessionId: task.sessionId,
    goalId: task.goalBinding.goalId, contractHash: task.goalBinding.contractHash };
};

/** Current review provenance only. Never acknowledges an update or grants
 * execution/integration; all original task and ledger identities stay intact. */
export function readSubagentSourceReview(store: ReadStore, owner: string,
  task: SubAgentTask, goal: AgentGoal | undefined, source?: EngineSnapshot) {
  must(goal?.contractHash && task.goalBinding && task.projectId === goal.projectId &&
    task.sessionId === goal.sessionId && task.goalBinding.goalId === goal.id &&
    ['active', 'reviewing'].includes(goal.status) &&
    digest(store.get('agent-goal', goal.id, owner)) === digest(goal) &&
    digest(store.get('subagent-task', task.id, owner)) === digest(task) &&
    !task.userStop && task.cancellation?.origin !== 'user' &&
    !store.get('subagent-user-stop', task.id, owner));
  // Preserve ordinary same-version readers, including genuine legacy tasks.
  if (goal.contractHash === task.goalBinding.contractHash) return undefined;
  const lineage = readGoalAmendmentLineage(store, owner, goal.id, task.sessionId,
    task.projectId, task.goalBinding.contractHash, goal.contractHash);
  const specification = SubagentTaskContexts.authenticateRecord(store, owner, task,
    task.contextPackage?.ref, true);
  must(task.runtimeAttempt && subagentExecutionRuns(store, owner, task).has(task.runtimeAttempt.id));
  const updates = lineage.receipts.map(receipt => {
    const original = receipt.tasks.find(value => value.taskId === task.id);
    const update = receipt.taskUpdates.find(value => value.taskId === task.id);
    must(original && update &&
      sameSubagentAssignmentAcrossRecovery(store, owner, original.originalTask, task));
    return { ref: update.ref, sha256: update.sha256 };
  });
  must(source && digest(source.files) === source.sha256 &&
    new Set(source.files.map(f => f.path)).size === source.files.length);
  const main = goal.currentRunId && store.get<Run>('run', goal.currentRunId, owner);
  must(main && main.status === 'running' && main.workMode === 'goal' &&
    main.goalId === goal.id && main.projectId === task.projectId && main.sessionId === task.sessionId);
  const body = {
    protocol: 'subagent-current-source-review-v1' as const,
    ownerId: owner, taskId: task.id, taskSha256: digest(task),
    originalGoalBinding: { ...task.goalBinding }, originalAttemptId: task.runtimeAttempt.id,
    originalSpecification: { ref: specification.id, sha256: specification.sha256 },
    currentGoalHash: goal.contractHash, currentContract: lineage.lineage.current,
    lineageSha256: lineage.lineage.sha256, updates,
    currentMainRunId: main.id, currentMainSourceSha256: source.sha256,
    currentSourceSha256: digest(source),
    reviewOnly: true as const, grantsCompatibility: false as const,
    grantsPermissions: false as const, grantsAcceptance: false as const,
  };
  return { ...body, sha256: digest(body) };
}
export type SubagentSourceReview = NonNullable<ReturnType<typeof readSubagentSourceReview>>;
export function sourceReviewProjection(review: SubagentSourceReview | undefined) {
  return review && { protocol: review.protocol, sha256: review.sha256,
    originalGoalBinding: review.originalGoalBinding, currentGoalHash: review.currentGoalHash,
    currentMainRunId: review.currentMainRunId, currentMainSourceSha256: review.currentMainSourceSha256,
    lineageSha256: review.lineageSha256, reviewOnly: true as const,
    grantsCompatibility: false as const, grantsPermissions: false as const, grantsAcceptance: false as const };
}
