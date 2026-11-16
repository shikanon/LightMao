import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Project, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SubagentMemoryCheckpoint } from '../../packages/shared/subagent-memory.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { subagentAssignmentIdentity, subagentFrozenAssignmentIdentity } from './subagent-assignment-identity.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';
import { recoveryDigest as digest, SUBAGENT_ATTEMPT_KIND, SUBAGENT_STOP_KIND,
  readSubagentAttemptStop, assertRecoverableSubagent, subagentExecutionRuns,
  assertSubagentTranscriptBoundary, type SubagentExecutionAttempt } from './subagent-recovery.ts';
import { readHistoricalGoalAmendmentLineage, goalTaskConstraintUpdateKind } from './goal-scoped-amendment.ts';
import { goalTaskConstraintSourceReasons, type GoalTaskConstraintBoundary } from './goal-task-constraint-boundary.ts';

export const subagentRecoveryLineageKind = 'subagent-recovery-lineage-v1';
type Task = SubAgentTask & { baselineRoot?: string };
type Reader = Pick<Store, 'get' | 'list'>;
const same = (a: unknown, b: unknown) => digest(a ?? null) === digest(b ?? null);
const lineageId = (owner: string, attemptId: string) => digest([subagentRecoveryLineageKind, owner, attemptId]);
function must(value: unknown, message: string): asserts value {
  if (!value) throw Object.assign(Error(message), { code: 'SUBAGENT_RECOVERY_LINEAGE_INVALID', statusCode: 409 });
}
export interface SubagentRecoveryPreparation {
  previousTask: Task;
  restoredCheckpoint: { ref: string; sha256: string };
  currentGoal?: AgentGoal;
  mainRun: Run;
  mainProject: Project;
  privateProject: Project;
  baseline: EngineSnapshot;
  main: EngineSnapshot;
  branch: EngineSnapshot;
  constraintBoundary?: { ref: string; sha256: string; currentGoalHash: string };
}
export interface SubagentRecoveryLineage extends SubagentRecoveryPreparation {
  protocol: typeof subagentRecoveryLineageKind;
  id: string;
  sha256: string;
  ownerId: string;
  taskId: string;
  previousTaskSha256: string;
  previousAttempt: SubagentExecutionAttempt;
  previousStop: unknown;
  attempt: SubagentExecutionAttempt;
  startingCheckpoint: { ref: string; sha256: string };
  createdAt: string;
  replayedTools: false;
  copiedAcknowledgement: false;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export function installSubagentRecoveryLineageRecords(store: Store) {
  store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS immutable_subagent_recovery_lineage_update
    BEFORE UPDATE ON records WHEN OLD.kind='${subagentRecoveryLineageKind}'
    BEGIN SELECT RAISE(ABORT,'immutable subagent recovery lineage'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_subagent_recovery_lineage_delete
    BEFORE DELETE ON records WHEN OLD.kind='${subagentRecoveryLineageKind}'
    BEGIN SELECT RAISE(ABORT,'immutable subagent recovery lineage'); END;`);
}
function authenticateEdge(store: Reader, owner: string, task: Task,
  record: SubagentRecoveryLineage, expected: NonNullable<Task['runtimeAttempt']>) {
  const { id, sha256, ...body } = record, prior = record.previousTask;
  must(prior && prior.runtimeAttempt && prior.memory && prior.interruptionRef && prior.status === 'interrupted' &&
    record.protocol === subagentRecoveryLineageKind && digest(body) === sha256 &&
    id === lineageId(owner, expected.id) && record.ownerId === owner && record.taskId === task.id &&
    record.previousTaskSha256 === digest(prior) &&
    same(subagentFrozenAssignmentIdentity(prior), subagentFrozenAssignmentIdentity(task)) &&
    prior.baselineRoot === task.baselineRoot && !prior.userStop && prior.cancellation?.origin === 'host' &&
    !prior.sourceSubmission && !prior.assetProduction && !prior.handoff && !prior.noDeliveryReceiptRef &&
    record.replayedTools === false && record.copiedAcknowledgement === false &&
    record.grantsPermissions === false && record.grantsAcceptance === false,
  '恢复链不能更换原完整Assignment、基线、停止语义或已封存交付');
  const next = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, expected.id, owner),
    previous = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, prior.runtimeAttempt.id, owner);
  must(next && previous && same(next, record.attempt) && same(previous, record.previousAttempt) &&
    same(next.attempt, expected) && same(previous.attempt, prior.runtimeAttempt) &&
    expected.previousAttemptId === previous.id && expected.number === previous.attempt.number + 1 &&
    expected.resumedFrom === record.restoredCheckpoint.ref && !expected.queuedRecoveryRef &&
    next.sourceSha256 === record.branch.sha256,
  '恢复链缺少真实相邻attempt、原恢复检查点或实际私有源码');
  // Authenticates host attempt envelopes without depending on mutable progress.
  subagentExecutionRuns(store, owner, { ...task, runtimeAttempt: expected });
  const stopId = digest({ owner, taskId: task.id, attemptId: previous.id });
  must(prior.interruptionRef === stopId &&
    same(store.get(SUBAGENT_STOP_KIND, stopId, owner), record.previousStop),
  '恢复链缺少真实前一attempt停止凭据');
  assertRecoverableSubagent(prior, readSubagentAttemptStop(store, owner, prior));
  const first = store.get<{
    id: string; ownerId: string; projectId: string; sessionId: string; parentRunId: string;
    goalBinding?: Task['goalBinding']; cancellation: Task['cancellation']; sha256: string;
  }>('subagent-cancellation', task.id, owner);
  must(first, '恢复链缺少原首次取消凭据');
  const { sha256: firstSha, ...firstBody } = first;
  must(digest(firstBody) === firstSha && first.id === task.id && first.ownerId === owner &&
    first.projectId === task.projectId && first.sessionId === task.sessionId && first.parentRunId === task.parentRunId &&
    same(first.goalBinding, task.goalBinding) && same(first.cancellation, prior.cancellation),
  '恢复链不能替换原首次宿主停止');
  const binding = bindSubagentMemory(owner, prior, { actorId: prior.agentId });
  const from = SubagentMemoryService.authenticateCheckpoint(store, binding, record.restoredCheckpoint.ref),
    starting = SubagentMemoryService.authenticateCheckpoint(store, binding, record.startingCheckpoint.ref),
    oldPointer = SubagentMemoryService.authenticateCheckpoint(store, binding, prior.memory.checkpointId);
  must(from.sha256 === record.restoredCheckpoint.sha256 && starting.sha256 === record.startingCheckpoint.sha256 &&
    from.boundary.attemptId === previous.id && from.revision >= prior.memory.revision &&
    oldPointer.boundary.attemptId === previous.id && oldPointer.revision === prior.memory.revision &&
    starting.boundary.attemptId === expected.id && starting.boundary.kind === 'request_boundary' &&
    starting.previousCheckpointId === from.id && starting.revision === from.revision + 1 &&
    starting.boundary.turn === from.boundary.turn && same(starting.source, from.source) &&
    same(starting.transcript, from.transcript) &&
    from.source.baseSha256 === task.baseSha256 && from.source.branchSha256 === record.branch.sha256 &&
    from.source.contractSha256 === task.sourceBinding?.contractSha256,
  '恢复链的完整旧指针、最新检查点或持久新attempt起点不符');
  // Authenticate every intermediate committed checkpoint in the crash window.
  let cursor = from;
  const seen = new Set<string>();
  while (cursor.id !== oldPointer.id) {
    must(!seen.has(cursor.id) && cursor.previousCheckpointId && cursor.revision > oldPointer.revision,
      '恢复链不能跳过新记忆提交或回滚旧指针');
    seen.add(cursor.id);
    const preceding = SubagentMemoryService.authenticateCheckpoint(store, binding, cursor.previousCheckpointId);
    must(preceding.revision + 1 === cursor.revision && preceding.boundary.attemptId === previous.id,
      '恢复链的同attempt记忆前驱不连续');
    cursor = preceding;
  }
  const bytes = SubagentMemoryService.authenticateTranscript(store, binding, from);
  SubagentMemoryService.authenticateTranscript(store, binding, starting);
  assertSubagentTranscriptBoundary(JSON.parse(bytes.toString('utf8')));
  const { hostProgress: _fromHost, ...fromState } = from.state;
  const { hostProgress: _startingHost, ...startingState } = starting.state;
  must(same(fromState, startingState), '恢复起点不能替换原语义记忆、外部任务或未知项');
  for (const snapshot of [record.baseline, record.main, record.branch])
    must(digest(snapshot.files) === snapshot.sha256 &&
      snapshot.totalBytes === snapshot.files.reduce((n, file) => n + file.bytes, 0) &&
      new Set(snapshot.files.map(file => file.path)).size === snapshot.files.length,
    '恢复链缺少完整源码包');
  const main = store.get<Run>('run', record.mainRun.id, owner);
  must(record.mainRun.status === 'running' && main &&
    main.projectId === task.projectId && main.sessionId === task.sessionId &&
    main.goalId === task.goalBinding?.goalId &&
    expected.parentRunId === record.mainRun.id &&
    record.mainRun.projectId === task.projectId && record.mainRun.sessionId === task.sessionId &&
    record.mainRun.goalId === task.goalBinding?.goalId &&
    record.mainProject.id === task.projectId && record.privateProject.id === task.id &&
    (record.privateProject as Project & { internalTaskId?: string }).internalTaskId === task.id &&
    same(store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot, record.baseline),
  '恢复链的真实Main、私有目录或原始基线不符');
  must(record.currentGoal?.id === task.goalBinding?.goalId &&
    (!record.currentGoal || record.currentGoal.projectId === task.projectId &&
      record.currentGoal.sessionId === task.sessionId && record.currentGoal.currentRunId === record.mainRun.id),
  '恢复链的Goal与真实主运行不符');
  if (record.currentGoal?.contractHash !== task.goalBinding?.contractHash) {
    const boundary = record.constraintBoundary && store.get<GoalTaskConstraintBoundary>(
      'goal-task-constraint-boundary-v1', record.constraintBoundary.ref, owner);
    must(boundary && boundary.sha256 === record.constraintBoundary!.sha256 &&
      boundary.currentGoalHash === record.currentGoal!.contractHash &&
      boundary.currentGoalHash === record.constraintBoundary!.currentGoalHash &&
      boundary.state === 'acknowledged' && boundary.boundary.kind === 'host-recovery-preparation' &&
      boundary.boundary.attemptId === previous.id && boundary.boundary.runId === record.mainRun.id &&
      same(subagentAssignmentIdentity(boundary.originalTask), subagentAssignmentIdentity(prior)) &&
      same(boundary.sources.main.snapshot, record.main) && same(boundary.sources.branch.snapshot, record.branch),
    '跨约束恢复缺少独立的真实宿主准备边界，不能复制旧attempt确认');
    const { id: boundaryId, sha256: boundarySha, ...boundaryBody } = boundary;
    const lineage = readHistoricalGoalAmendmentLineage(store, owner, task.goalBinding!.goalId,
      task.sessionId, task.projectId, task.goalBinding!.contractHash, record.currentGoal!.contractHash!);
    must(lineage.entirelyLocal && lineage.receipts.length &&
      digest(boundaryBody) === boundarySha &&
      boundaryId === digest(['goal-task-constraint-boundary-v1', owner, boundarySha]) &&
      boundary.ownerId === owner && boundary.taskId === task.id &&
      boundary.originalGoalHash === task.goalBinding!.contractHash &&
      boundary.originalTaskSha256 === digest(boundary.originalTask) &&
      same(boundary.currentContract, lineage.lineage.current) && boundary.lineageSha256 === lineage.lineage.sha256 &&
      record.currentGoal!.objective === lineage.lineage.current.objective &&
      record.currentGoal!.contractVersion === lineage.lineage.current.version &&
      same(record.currentGoal!.userConstraints ?? [], lineage.lineage.current.userConstraints) &&
      record.currentGoal!.evidencePolicy === lineage.lineage.current.evidencePolicy &&
      (record.currentGoal!.visualMinScore ?? 70) === lineage.lineage.current.visualMinScore &&
      boundary.modelReadAllConstraints === false && boundary.filesApplied === false &&
      boundary.grantsPermissions === false && boundary.grantsAcceptance === false &&
      same(boundary.mainProject, record.mainProject) && same(boundary.privateProject, record.privateProject) &&
      same(boundary.sources.baseline.snapshot, record.baseline),
    '恢复链的准备边界完整字节、规范前驱或原目录身份不符');
    const selected = lineage.receipts.map(receipt => {
      const impact = receipt.tasks.find(value => value.taskId === task.id)!;
      const pointer = receipt.taskUpdates.find(value => value.taskId === task.id)!;
      const update = pointer && store.get<any>(goalTaskConstraintUpdateKind, pointer.ref, owner);
      must(impact && update && pointer &&
        same(subagentFrozenAssignmentIdentity(impact.originalTask), subagentFrozenAssignmentIdentity(prior)),
      '恢复链准备边界缺少原完整Assignment和实际约束更新');
      return { receipt, impact, update, pointer: { ref: pointer.ref, sha256: pointer.sha256 } };
    });
    must(same(boundary.updates, selected.map(value => value.pointer)) &&
      same(goalTaskConstraintSourceReasons(prior, lineage, selected, boundary.sources, boundary.mainContractText), []) &&
      same(boundary.reasons, []),
    '恢复链不能通过修补哈希将受影响源码变成独立恢复');
  } else must(!record.constraintBoundary, '同规范恢复不能借用额外约束边界');
  return prior;
}

/** Complete predecessor chain, read-only historical identity. Does not resume
 * a worker or acknowledge current constraints. Every edge retains its original
 * stop, messages, semantic memory, source and distinct starting checkpoint. */
export function readSubagentRecoveryLineage(store: Reader, owner: string, task: Task) {
  must(task.runtimeAttempt && subagentExecutionRuns(store, owner, task).has(task.runtimeAttempt.id),
    '恢复链缺少当前真实执行attempt');
  const edges: SubagentRecoveryLineage[] = [];
  let expected = task.runtimeAttempt, identityTask = task;
  const seen = new Set<string>();
  while (expected.number > 1) {
    must(!seen.has(expected.id), '恢复attempt链不能循环');
    seen.add(expected.id);
    const record = store.get<SubagentRecoveryLineage>(subagentRecoveryLineageKind, lineageId(owner, expected.id), owner);
    must(record, '恢复attempt缺少独立宿主继承记录；未猜测旧确认归属');
    identityTask = authenticateEdge(store, owner, identityTask, record, expected);
    edges.push(record); expected = identityTask.runtimeAttempt!;
  }
  must(expected.number === 1 && !expected.previousAttemptId && !expected.resumedFrom,
    '恢复链没有真实首次执行边界');
  const attempts = subagentExecutionRuns(store, owner, task);
  must(attempts.size === edges.length + 2 &&
    [...attempts].every(id => id === task.id || id === expected.id || edges.some(edge => edge.attempt.id === id)),
  '恢复链不能省略注册attempt、引入分叉或只认证最近一次恢复');
  return { edges, originalTask: identityTask };
}

/** Authenticate a supplied current or historical assignment against the actual
 * host Task. A public projection may omit the private root; only the exact host
 * assignment can supply it. This reader never publishes or constructs an
 * attempt, repairs a pointer, or adopts a caller's replacement assignment. */
export function authenticateSubagentRecoveryAssignment(store: Reader, owner: string, task: Task): Task {
  const current = store.get<Task>('subagent-task', task.id, owner);
  must(current && same(subagentFrozenAssignmentIdentity(task), subagentFrozenAssignmentIdentity(current)) &&
    (task.baselineRoot === undefined || task.baselineRoot === current.baselineRoot),
  '恢复规范的原完整Assignment或实际宿主基线目录不符');
  const chain = (current.runtimeAttempt?.number ?? 0) > 1
    ? readSubagentRecoveryLineage(store, owner, current) : undefined;
  must(same(subagentAssignmentIdentity(task), subagentAssignmentIdentity(current)) ||
    chain?.edges.some(edge => same(subagentAssignmentIdentity(task), subagentAssignmentIdentity(edge.previousTask))),
  '恢复规范不属于当前真实attempt或已认证原完整继承链');
  return { ...task, ...(current.baselineRoot === undefined ? {} : { baselineRoot: current.baselineRoot }) };
}

export function sameSubagentAssignmentAcrossRecovery(store: Reader, owner: string,
  original: Task, current: Task): boolean {
  if (!same(subagentFrozenAssignmentIdentity(original), subagentFrozenAssignmentIdentity(current)) ||
    original.baselineRoot !== current.baselineRoot) return false;
  if (same(subagentAssignmentIdentity(original), subagentAssignmentIdentity(current))) {
    if ((current.runtimeAttempt?.number ?? 0) > 1) readSubagentRecoveryLineage(store, owner, current);
    return true;
  }
  const chain = readSubagentRecoveryLineage(store, owner, current);
  return chain.edges.some(edge => same(subagentAssignmentIdentity(edge.previousTask),
    subagentAssignmentIdentity(original)) && edge.previousTask.baselineRoot === original.baselineRoot);
}

/** Called only inside the existing starting-checkpoint transaction. */
export function commitSubagentRecoveryLineage(store: Store, owner: string,
  preparation: SubagentRecoveryPreparation, attempt: SubagentExecutionAttempt,
  starting: SubagentMemoryCheckpoint, runningTask: Task) {
  const previous = preparation.previousTask;
  const previousAttempt = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, previous.runtimeAttempt!.id, owner)!;
  const body = { ...preparation, protocol: subagentRecoveryLineageKind, ownerId: owner, taskId: previous.id,
    previousTaskSha256: digest(previous), previousAttempt,
    previousStop: store.get(SUBAGENT_STOP_KIND, previous.interruptionRef!, owner), attempt,
    startingCheckpoint: { ref: starting.id, sha256: starting.sha256 }, createdAt: starting.createdAt,
    replayedTools: false as const, copiedAcknowledgement: false as const,
    grantsPermissions: false as const, grantsAcceptance: false as const };
  const record = { ...body, protocol: subagentRecoveryLineageKind,
    id: lineageId(owner, attempt.id), sha256: digest(body) } as SubagentRecoveryLineage;
  authenticateEdge(store, owner, runningTask, record, attempt.attempt);
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
    .run(subagentRecoveryLineageKind, record.id, owner, JSON.stringify(record));
  readSubagentRecoveryLineage(store, owner, runningTask);
  return record;
}
