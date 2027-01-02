import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask, SubagentCancellation } from '../../packages/shared/collaboration.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { observeUnexecutedSubagentCalls } from './unexecuted-subagent-call.ts';

export const SUBAGENT_ATTEMPT_KIND = 'subagent-execution-attempt';
export const SUBAGENT_STOP_KIND = 'subagent-attempt-stop';
export const SUBAGENT_QUEUED_RECOVERY_KIND = 'subagent-queued-recovery';
export interface SubagentQueuedRecovery {
  id: string;
  version: 1;
  ownerId: string;
  taskId: string;
  parentRunId: string;
  originalTask: SubAgentTask & { branchProjectId?: string };
  originalTaskSha256: string;
  cancellationSha256: string;
  baselineSourceSha256: string;
  mainSourceSha256: string;
  at: string;
  sha256: string;
}
export interface SubagentExecutionAttempt {
  id: string;
  ownerId: string;
  taskId: string;
  agentId: string;
  projectId: string;
  sessionId: string;
  goalBinding?: SubAgentTask['goalBinding'];
  attempt: NonNullable<SubAgentTask['runtimeAttempt']>;
  sourceSha256: string;
  sha256: string;
}
export const recoveryDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = (value: string) => createHash('sha256').update(value).digest('hex');
const recoverableStops = new Set(['SERVICE_SHUTDOWN', 'SERVICE_RESTART', 'LEASE_FENCED']);
const recoverableHostStop = (stop: SubagentCancellation | undefined) =>
  stop?.origin === 'host' && recoverableStops.has(stop.code || '');
const invalid = (message: string): never => {
  throw Object.assign(Error(message), { statusCode: 409 });
};

export function readSubagentAttemptStop(
  store: Pick<Store, 'get'>,
  owner: string,
  task: SubAgentTask,
): SubagentCancellation | undefined {
  if (!task.interruptionRef || !task.runtimeAttempt) return;
  const record = store.get<{
    id: string;
    ownerId: string;
    taskId: string;
    attemptId: string;
    cancellation: SubagentCancellation;
    sha256: string;
  }>(SUBAGENT_STOP_KIND, task.interruptionRef, owner);
  if (!record) return;
  const { sha256, ...unsigned } = record;
  if (
    recoveryDigest(unsigned) !== sha256 ||
    record.id !== task.interruptionRef ||
    record.ownerId !== owner ||
    record.taskId !== task.id ||
    record.attemptId !== task.runtimeAttempt.id
  )
    return;
  return record.cancellation;
}

function validAttempt(record: SubagentExecutionAttempt, owner: string, task: SubAgentTask) {
  const { sha256, ...unsigned } = record;
  return recoveryDigest(unsigned) === sha256 && record.ownerId === owner && record.taskId === task.id &&
    record.agentId === (task.agentId || task.id) && record.projectId === task.projectId &&
    record.sessionId === task.sessionId && !!record.attempt && record.id === record.attempt.id &&
    Number.isSafeInteger(record.attempt.number) && record.attempt.number >= 1 &&
    record.goalBinding?.goalId === task.goalBinding?.goalId &&
    record.goalBinding?.contractHash === task.goalBinding?.contractHash;
}

const queuedAssignment = (task: SubAgentTask) => ({
  id: task.id, agentId: task.agentId, projectId: task.projectId, sessionId: task.sessionId,
  parentRunId: task.parentRunId, goalBinding: task.goalBinding, sourceBinding: task.sourceBinding,
  orchestrationId: task.orchestrationId, role: task.role, objective: task.objective,
  acceptance: task.acceptance, writePaths: task.writePaths, dependsOn: task.dependsOn,
});

export function readQueuedSubagentRecovery(
  store: Pick<Store, 'get'>, owner: string, task: SubAgentTask,
): SubagentQueuedRecovery | undefined {
  if (!task.queuedRecoveryRef) return;
  const record = store.get<SubagentQueuedRecovery>(
    SUBAGENT_QUEUED_RECOVERY_KIND, task.queuedRecoveryRef, owner,
  );
  const cancellation = store.get<{
    sha256: string; cancellation: SubagentCancellation; ownerId: string;
    id: string; projectId: string; sessionId: string; parentRunId: string;
    goalBinding?: SubAgentTask['goalBinding'];
  }>('subagent-cancellation', task.id, owner);
  if (!record || !cancellation || !record.originalTask || !task.cancellation ||
      !record.originalTask.cancellation || !Array.isArray(record.originalTask.changes)) return;
  const { sha256, ...unsigned } = record,
    { sha256: stopSha, ...stopUnsigned } = cancellation,
    original = record.originalTask;
  if (
    sha256 !== recoveryDigest(unsigned) || record.version !== 1 ||
    record.id !== task.queuedRecoveryRef || record.ownerId !== owner || record.taskId !== task.id ||
    original.status !== 'interrupted' || original.turns !== 0 || original.runtimeAttempt ||
    original.memory || original.branchProjectId || original.baseSha256 || original.branchSha256 ||
    original.changes.length || original.userStop || original.handoff || original.noDeliveryReceiptRef ||
    record.originalTaskSha256 !== recoveryDigest(original) ||
    recoveryDigest(queuedAssignment(original)) !== recoveryDigest(queuedAssignment(task)) ||
    stopSha !== recoveryDigest(stopUnsigned) || record.cancellationSha256 !== stopSha ||
    cancellation.id !== task.id || cancellation.ownerId !== owner ||
    cancellation.projectId !== task.projectId || cancellation.sessionId !== task.sessionId ||
    cancellation.parentRunId !== task.parentRunId ||
    cancellation.goalBinding?.goalId !== task.goalBinding?.goalId ||
    cancellation.goalBinding?.contractHash !== task.goalBinding?.contractHash ||
    recoveryDigest(cancellation.cancellation) !== recoveryDigest(task.cancellation) ||
    recoveryDigest(original.cancellation) !== recoveryDigest(task.cancellation) ||
    !recoverableHostStop(cancellation.cancellation) ||
    record.baselineSourceSha256 !== task.sourceBinding?.sourceSha256
  ) return;
  return record;
}

/** perform persists an attempt before running any child model/tool. Refuse
 * partial initialization as well: absence of a Task pointer alone is not proof. */
export function assertNeverStartedSubagent(
  store: Pick<Store, 'get' | 'db'>, owner: string, task: SubAgentTask & { branchProjectId?: string },
  cancellation: SubagentCancellation | undefined,
) {
  if (
    task.status !== 'interrupted' || task.turns !== 0 || !task.agentId ||
    task.runtimeAttempt || task.memory || task.branchProjectId || task.baseSha256 ||
    task.branchSha256 || task.interruptionRef || task.progressCheckpoint ||
    task.changes.length || task.userStop || task.handoff || task.noDeliveryReceiptRef ||
    !recoverableHostStop(cancellation) || !task.sourceBinding || !task.orchestrationId ||
    store.get('project', task.id, owner) || store.get('subagent-base', task.id, owner) ||
    store.get('trace-head', task.id, owner) || store.get('subagent-user-stop', task.id, owner) ||
    (task.queuedRecoveryRef && !readQueuedSubagentRecovery(store, owner, task))
  ) invalid('排队任务没有可核验的首次启动边界，未恢复或重建私有工程');
  const evidence = store.db.prepare(`SELECT 1 FROM records WHERE owner=? AND (
    (kind IN ('subagent-execution-attempt','subagent-memory-head',
      'subagent-memory-checkpoint','subagent-memory-actor') AND
      (json_extract(data,'$.taskId')=? OR json_extract(data,'$.binding.taskId')=?)) OR
    (kind='tool-detail' AND (json_extract(data,'$.runId')=? OR json_extract(data,'$.sessionId')=?))
    ) LIMIT 1`).get(owner, task.id, task.id, task.id, task.id);
  if (evidence) invalid('排队任务已有执行或记忆归档，不能按从未启动处理');
}

/** The first cancellation stays in the historical record. Only a proven host
 * stop on the preceding attempt can coexist with a newly reported delivery. */
export function subagentDeliveryStopped(store: Pick<Store, 'get'>, owner: string, task: SubAgentTask) {
  if (task.userStop || store.get('subagent-user-stop', task.id, owner)) return true;
  const active = task.runtimeAttempt;
  if (active && store.get(SUBAGENT_STOP_KIND, recoveryDigest({ owner, taskId: task.id, attemptId: active.id }), owner))
    return true;
  if (!task.cancellation && !task.interruptionRef) return false;
  if (active?.queuedRecoveryRef) {
    const recovery = readQueuedSubagentRecovery(store, owner, task);
    const first = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, active.id, owner);
    return !recovery || !first || !validAttempt(first, owner, task) ||
      recoveryDigest(first.attempt) !== recoveryDigest(active) ||
      active.queuedRecoveryRef !== recovery.id || active.number !== 1 ||
      !!active.previousAttemptId || !!active.resumedFrom ||
      active.parentRunId !== recovery.parentRunId ||
      first.sourceSha256 !== recovery.baselineSourceSha256;
  }
  if (!recoverableHostStop(task.cancellation) || !active?.resumedFrom || !active.previousAttemptId) return true;
  const resumed = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, active.id, owner);
  const preceding = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, active.previousAttemptId, owner);
  if (!resumed || !preceding || !validAttempt(resumed, owner, task) || !validAttempt(preceding, owner, task) ||
      recoveryDigest(resumed.attempt) !== recoveryDigest(active) ||
      preceding.id !== active.previousAttemptId || preceding.attempt.number + 1 !== active.number)
    return true;
  return !recoverableHostStop(readSubagentAttemptStop(store, owner, { ...task, runtimeAttempt: preceding.attempt }));
}

/** Original task IDs stay eligible for legacy receipts. A new attempt is an
 * independent request namespace; neither a model nor another role can add one. */
export function subagentExecutionRuns(
  store: Pick<Store, 'get' | 'list'>,
  owner: string,
  task: SubAgentTask,
): Set<string> {
  const runs = new Set([task.id]);
  const records = store
    .list<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, owner)
    .filter((record) => record.taskId === task.id);
  for (const record of records) {
    if (!validAttempt(record, owner, task))
      invalid('子 Agent 执行尝试记录损坏或范围不符，未猜测恢复请求归属');
    runs.add(record.id);
  }
  if (task.runtimeAttempt) {
    const current = records.find((record) => record.id === task.runtimeAttempt!.id);
    if (!current || recoveryDigest(current.attempt) !== recoveryDigest(task.runtimeAttempt))
      invalid('当前子 Agent 执行尝试缺少宿主记录');
  }
  return runs;
}

export function assertRecoverableSubagent(
  task: SubAgentTask,
  cancellation: SubagentCancellation | undefined,
) {
  if (
    task.status !== 'interrupted' ||
    !task.agentId ||
    !task.memory ||
    !task.runtimeAttempt ||
    task.userStop ||
    task.noDeliveryReceiptRef ||
    task.handoff ||
    !recoverableHostStop(cancellation)
  )
    invalid('仅可接续有完整独立记忆的已知服务或租约中断；取消、未知结果或无进展交接不能自动复活');
}

export function assertSubagentTranscriptBoundary(messages: readonly AgentMessage[]) {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === 'assistant') {
      if (pending.size) invalid('子 Agent 消息含未配对工具调用，未重放原调用');
      for (const part of message.content)
        if (part.type === 'toolCall') {
          if (pending.has(part.id)) invalid('子 Agent 消息含重复工具调用ID');
          pending.add(part.id);
        }
    } else if (message.role === 'toolResult') {
      if (!pending.delete(message.toolCallId)) invalid('子 Agent 工具结果缺少同一消息中的真实调用');
    } else if (message.role === 'user' && pending.size)
      invalid('子 Agent 恢复边界跨越未完成工具批次');
  }
  if (pending.size) invalid('子 Agent 检查点不是完整工具消息边界');
}

const readOnly = new Set([
  'list_files',
  'read_file',
  'search_project',
  'inspect_module_links',
  'inspect_project',
  'asset_inventory',
  'read_skill_resource', 'search_capabilities',
  'read_tool_result',
  'read_engine_log',
  'read_playtest_log',
  'list_game_previews',
  'list_references',
  'get_media_job',
  'wait_media_job',
  'get_perception_result',
  'inspect_game_asset_pixels',
  'read_subagent_memory',
  'update_subagent_memory',
]);

/** An unfinished write or submission is not replayable history. Even a complete
 * archive is merely observed data; current source/backend reconciliation is
 * separately mandatory before the host resumes a worker. */
export function subagentRecoveryArchives(
  store: Pick<Store, 'get' | 'list' | 'db'>,
  owner: string,
  task: SubAgentTask,
) {
  const runs = subagentExecutionRuns(store, owner, task);
  const receipts = store
    .list<ToolDetail>('tool-detail', owner)
    .filter(
      (detail) =>
        detail.projectId === task.id && detail.sessionId === task.id && runs.has(detail.runId),
    );
  const pending: ToolDetail[] = [];
  for (const detail of receipts) {
    const payload = store.get<{ text: string }>('tool-payload', detail.id, owner);
    if (!payload || textHash(payload.text) !== detail.sha256 || detail.ownerId !== owner)
      invalid('子 Agent 原始工具归档缺失或哈希不符，不能恢复为可信历史');
    if (!readOnly.has(detail.name) && ['running', 'unknown'].includes(detail.state))
      pending.push(detail);
  }
  const unexecuted = observeUnexecutedSubagentCalls(store, owner, task, runs, pending);
  const proven = new Set(unexecuted.map((proof) => proof.archiveRef));
  const unresolved = pending
    .filter((detail) => !proven.has(detail.id))
    .map((detail) => ({
      ref: detail.id,
      name: detail.name,
      runId: detail.runId,
      toolCallId: detail.toolCallId,
    }));
  return {
    runs,
    archiveCount: receipts.length,
    unresolved,
    unexecuted,
    dataOnly: true as const,
    replayAllowed: false as const,
  };
}
