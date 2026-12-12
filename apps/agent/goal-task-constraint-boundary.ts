import { createHash } from 'node:crypto';
import { expectedWorkspaceRoot } from './subagent-workspace.ts';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Project } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { ProjectService } from './projects.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { readGoalAmendmentLineage, readHistoricalGoalAmendmentLineage, goalTaskConstraintUpdateKind,
  type GoalTaskConstraintUpdate } from './goal-scoped-amendment.ts';
import { analyzeGameContractImpact, type GameContractSources } from './game-contract-migration.ts';
import { collectContractSourcePacket } from './game-contract-source-dependencies.ts';
import { subagentExecutionRuns, assertRecoverableSubagent, readSubagentAttemptStop } from './subagent-recovery.ts';
import { overlaps } from './resource-leases.ts';
import { subagentAssignmentIdentity } from './subagent-assignment-identity.ts';
import { sameSubagentAssignmentAcrossRecovery, authenticateSubagentRecoveryAssignment } from './subagent-recovery-lineage.ts';

export const goalTaskConstraintBoundaryKind = 'goal-task-constraint-boundary-v1';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = (text: string) => createHash('sha256').update(text).digest('hex');
const same = (a: unknown, b: unknown) => digest(a ?? null) === digest(b ?? null);
function must(value: unknown, message: string): asserts value {
  if (!value) throw Object.assign(Error(message), { code: 'GOAL_TASK_CONSTRAINT_BOUNDARY_INVALID', statusCode: 409 });
}
type Task = SubAgentTask & { baselineRoot?: string };
// Runtime progress may advance. Assignment, execution attempt, consumed
// dependencies and source identity may not be rewritten by an acknowledgement.
export const goalTaskAssignmentIdentity = subagentAssignmentIdentity;
const identity = goalTaskAssignmentIdentity;
type Lineage = ReturnType<typeof readGoalAmendmentLineage>;
export interface GoalTaskConstraintBoundary {
  id: string;
  sha256: string;
  protocol: typeof goalTaskConstraintBoundaryKind;
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  originalTask: Task;
  originalTaskSha256: string;
  originalGoalHash: string;
  currentGoalHash: string;
  currentContract: Lineage['lineage']['current'];
  lineageSha256: string;
  updates: Array<{ ref: string; sha256: string }>;
  boundary: { kind: 'worker-safe-boundary' | 'main-verification' | 'host-recovery-preparation'; attemptId: string; runId: string };
  mainProject: Project;
  privateProject: Project;
  mainContractText: string;
  sources: GameContractSources;
  state: 'acknowledged' | 'invalidated';
  reasons: string[];
  createdAt: string;
  modelReadAllConstraints: false;
  filesApplied: false;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export function installGoalTaskConstraintBoundaryRecords(store: Store) {
  store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS immutable_goal_task_constraint_boundary_update
    BEFORE UPDATE ON records WHEN OLD.kind='${goalTaskConstraintBoundaryKind}'
    BEGIN SELECT RAISE(ABORT,'immutable constraint boundary'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_goal_task_constraint_boundary_delete
    BEFORE DELETE ON records WHEN OLD.kind='${goalTaskConstraintBoundaryKind}'
    BEGIN SELECT RAISE(ABORT,'immutable constraint boundary'); END;`);
}
function currentLineage(store: Pick<Store, 'get' | 'list'>, owner: string, task: Task) {
  const goal = task.goalBinding && store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner);
  must(goal?.contractHash && task.goalBinding && goal.id === task.goalBinding.goalId &&
    goal.projectId === task.projectId && goal.sessionId === task.sessionId &&
    !task.userStop && task.cancellation?.origin !== 'user' &&
    !store.get('subagent-user-stop', task.id, owner) &&
    !['cancelled', 'stale', 'contradicted'].includes(task.status),
  '约束更新不能恢复显式停止、已失效或不同目标的任务');
  const current = store.get<Task>('subagent-task', task.id, owner);
  must(current && same(identity(current), identity(task)) &&
    !current.userStop && current.cancellation?.origin !== 'user' &&
    !store.get('subagent-user-stop', task.id, owner) &&
    !['cancelled', 'stale', 'contradicted'].includes(current.status),
  '约束更新的原Task、尝试、职责、基线或已消费依赖已变化');
  return readGoalAmendmentLineage(store, owner, goal.id, task.sessionId, task.projectId,
    task.goalBinding.contractHash, goal.contractHash);
}
function updates(store: Pick<Store, 'get' | 'list'>, owner: string, task: Task, lineage: Lineage) {
  must(lineage.entirelyLocal && lineage.receipts.length > 0 && task.runtimeAttempt &&
    task.contextPackage && task.sourceBinding && task.baseSha256 &&
    subagentExecutionRuns(store, owner, task).has(task.runtimeAttempt.id),
  '全局修订或缺少原完整规格/执行基线的队列不能继承局部继续例外');
  return lineage.receipts.map(receipt => {
    const impact = receipt.tasks.find(value => value.taskId === task.id);
    const pointer = receipt.taskUpdates.find(value => value.taskId === task.id);
    const update = pointer && store.get<GoalTaskConstraintUpdate>(goalTaskConstraintUpdateKind, pointer.ref, owner);
    must(impact && update && pointer && sameSubagentAssignmentAcrossRecovery(store, owner, impact.originalTask, task),
      '当前约束链缺少本任务的原身份或完整待更新规范');
    return { receipt, impact, update, pointer: { ref: pointer.ref, sha256: pointer.sha256 } };
  });
}
export function goalTaskConstraintSourceReasons(task: Task, lineage: Lineage,
  selected: ReturnType<typeof updates>, sources: GameContractSources, mainContractText: string) {
  const reasons: string[] = [];
  for (const { receipt, impact } of selected) {
    if (impact.classification !== 'unaffected-candidate')
      reasons.push(...impact.reasons, 'amendment-does-not-prove-independent-task');
    must(receipt.request.scope.kind === 'local' && impact.originalContractText,
      '安全边界缺少原完整开发合同和已认证局部范围');
    const actual = analyzeGameContractImpact(impact.originalContractText, mainContractText,
      task, sources, receipt.request.scope, impact.impact?.protocol);
    if (!actual.compatible) reasons.push(...actual.reasons);
    const affected = new Set(receipt.tasks.flatMap(value => value.impact?.affectedModules ?? []));
    for (const module of actual.consumedModules) if (affected.has(module))
      reasons.push('consumes-authenticated-amendment-closure:' + module);
    const paths = new Set([...actual.consumedPaths,
      ...sources.baseline.snapshot.files.filter(file => task.writePaths.some(path => overlaps(path, file.path)))
        .map(file => file.path),
      ...sources.main.snapshot.files.filter(file => task.writePaths.some(path => overlaps(path, file.path)))
        .map(file => file.path)]);
    for (const path of paths) {
      const before = sources.baseline.snapshot.files.find(file => file.path === path)?.sha256;
      const now = sources.main.snapshot.files.find(file => file.path === path)?.sha256;
      const change = task.changes.find(value => value.path === path);
      if (before !== now && !(['verified', 'merged'].includes(task.status) &&
          change && change.before === (before ?? null) && change.after === now))
        reasons.push('current-main-responsibility-or-consumed-source-changed:' + path);
    }
  }
  must(sources.main.snapshot.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 ===
    textHash(mainContractText) &&
    sources.baseline.snapshot.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 ===
      task.sourceBinding!.contractSha256 &&
    sources.branch.snapshot.files.find(file => file.path === task.sourceBinding!.contractPath)?.sha256 ===
      task.sourceBinding!.contractSha256, '安全边界的Main、原基线或实际私有合同完整SHA不符');
  return [...new Set(reasons)].sort();
}
function authenticateBoundary(store: Pick<Store, 'get' | 'list'>, owner: string, task: Task,
  lineage: Lineage, record: GoalTaskConstraintBoundary, historical = false) {
  const { id, sha256, ...body } = record;
  const currentTask = store.get<Task>('subagent-task', task.id, owner);
  must(currentTask, '安全边界的原宿主Task已缺失');
  const supplied = authenticateSubagentRecoveryAssignment(store, owner, task);
  const selected = updates(store, owner, historical ? currentTask : supplied, lineage);
  const originalMatches = historical
    ? sameSubagentAssignmentAcrossRecovery(store, owner, record.originalTask, currentTask)
    : same(identity(record.originalTask), identity(supplied)) && same(identity(currentTask), identity(supplied));
  must(digest(body) === sha256 && id === digest([goalTaskConstraintBoundaryKind, owner, sha256]) &&
    record.protocol === goalTaskConstraintBoundaryKind &&
    record.ownerId === owner && record.taskId === task.id && record.projectId === task.projectId &&
    record.sessionId === task.sessionId && record.goalId === task.goalBinding!.goalId &&
    record.originalTaskSha256 === digest(record.originalTask) &&
    originalMatches &&
    record.originalTask.baselineRoot === store.get<Task>('subagent-task', task.id, owner)?.baselineRoot &&
    record.originalGoalHash === task.goalBinding!.contractHash &&
    record.currentGoalHash === lineage.lineage.current.sha256 &&
    same(record.currentContract, lineage.lineage.current) && record.lineageSha256 === lineage.lineage.sha256 &&
    same(record.updates, selected.map(value => value.pointer)) &&
    record.boundary.attemptId === record.originalTask.runtimeAttempt?.id &&
    (historical || record.boundary.attemptId === supplied.runtimeAttempt!.id) &&
    ['worker-safe-boundary', 'main-verification', 'host-recovery-preparation'].includes(record.boundary.kind) &&
    record.filesApplied === false && record.modelReadAllConstraints === false &&
    record.grantsPermissions === false && record.grantsAcceptance === false &&
    same(store.get('project', task.projectId, owner), record.mainProject) &&
    same(store.get('project', task.id, owner), record.privateProject) &&
    same(store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot,
      record.sources.baseline.snapshot),
  '安全边界凭据的完整字节、规范链、原Task或目录授权不符');
  const reasons = goalTaskConstraintSourceReasons(record.originalTask, lineage, selected, record.sources, record.mainContractText);
  must(same(reasons, record.reasons) &&
    record.state === (reasons.length ? 'invalidated' : 'acknowledged'),
  '安全边界继续/失效结论不能偏离原规范和实际源码');
}

/** History only. The original update prefix, task, attempt and actual source
 * packets remain authenticated after a later amendment. This does not prove
 * applicability to the current Goal or any supplied current Main snapshot. */
export function readHistoricalGoalTaskConstraintBoundary(store: Pick<Store, 'get' | 'list'>,
  owner: string, task: Task, pointer: { ref: string; sha256: string }) {
  const record = store.get<GoalTaskConstraintBoundary>(goalTaskConstraintBoundaryKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 && task.goalBinding,
    '历史安全边界的原指针或完整凭据缺失');
  const lineage = readHistoricalGoalAmendmentLineage(store, owner, task.goalBinding.goalId,
    task.sessionId, task.projectId, task.goalBinding.contractHash, record.currentGoalHash);
  authenticateBoundary(store, owner, task, lineage, record, true);
  must(record.state === 'acknowledged', '历史安全边界没有确认原职责兼容');
  return record;
}
/** Read-only applicability, never a restart/adoption permission. Physical
 * source authentication belongs to consume at the existing async boundary.
 * Consumers that have a current Main snapshot must supply that exact snapshot. */
export function readGoalTaskConstraintBoundary(store: Pick<Store, 'get' | 'list'>, owner: string,
  task: Task, source?: EngineSnapshot, ref?: string): GoalTaskConstraintBoundary | undefined {
  const goal = task.goalBinding && store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner);
  if (!goal || goal.contractHash === task.goalBinding?.contractHash) return;
  const lineage = currentLineage(store, owner, task);
  const records = ref ? [store.get<GoalTaskConstraintBoundary>(goalTaskConstraintBoundaryKind, ref, owner)]
    : store.list<GoalTaskConstraintBoundary>(goalTaskConstraintBoundaryKind, owner)
      .filter(value => value.taskId === task.id && value.currentGoalHash === goal.contractHash &&
        value.boundary.attemptId === task.runtimeAttempt!.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  for (const record of records) {
    if (!record) continue;
    must(!ref || ref === record.id, '安全边界不是请求的原指针');
    authenticateBoundary(store, owner, task, lineage, record);
    if (record.state !== 'acknowledged') return;
    if (source && !same(source, record.sources.main.snapshot)) continue;
    return record;
  }
}

export interface GoalTaskApplicability {
  protocol: 'goal-task-applicability-v1';
  state: 'original' | 'acknowledged' | 'historical' | 'unknown';
  originalGoalBinding: SubAgentTask['goalBinding'] | null;
  currentGoalBinding: { goalId: string; contractHash: string } | null;
  /** An observation without a supplied physical snapshot cannot authorize a
   * source consumer. Execution still uses the existing async safe boundary. */
  scope: 'goal-binding-only' | 'recorded-boundary' | 'supplied-main-snapshot';
  witness?: {
    ref: string; sha256: string; lineageSha256: string;
    mainSourceSha256: string; gameContractSha256: string;
  };
  referenceOnly: true;
  grantsPermissions: false;
  grantsAcceptance: false;
}

/** Common read-only index projection. Historical obligations are retained even
 * when their current applicability is missing, invalidated or corrupt. This
 * never acknowledges an update, changes a Task, or revives an old queue. */
export function readGoalTaskApplicability(store: Pick<Store, 'get' | 'list'>, owner: string,
  task: Task, goal: AgentGoal | undefined, source?: EngineSnapshot): GoalTaskApplicability {
  const result: GoalTaskApplicability = {
    protocol: 'goal-task-applicability-v1', state: 'historical',
    originalGoalBinding: task.goalBinding ? { ...task.goalBinding } : null,
    currentGoalBinding: goal?.contractHash ? { goalId: goal.id, contractHash: goal.contractHash } : null,
    scope: 'goal-binding-only', referenceOnly: true, grantsPermissions: false, grantsAcceptance: false,
  };
  if (!task.goalBinding || !goal?.contractHash || task.goalBinding.goalId !== goal.id ||
    task.projectId !== goal.projectId || task.sessionId !== goal.sessionId) return result;
  try {
    must(same(store.get('agent-goal', goal.id, owner), goal),
      '索引的当前Goal不是宿主实际完整记录');
    if (source) must(digest(source.files) === source.sha256 &&
      new Set(source.files.map(file => file.path)).size === source.files.length,
    '索引缺少当前完整Main快照');
    if (task.goalBinding.contractHash === goal.contractHash) {
      result.state = 'original';
      return result;
    }
    if (task.userStop || task.cancellation?.origin === 'user' ||
      store.get('subagent-user-stop', task.id, owner) ||
      ['cancelled', 'stale', 'contradicted'].includes(task.status)) return result;
    const record = readGoalTaskConstraintBoundary(store, owner, task, source);
    if (!record) return result;
    result.state = 'acknowledged';
    result.scope = source ? 'supplied-main-snapshot' : 'recorded-boundary';
    result.witness = { ref: record.id, sha256: record.sha256, lineageSha256: record.lineageSha256,
      mainSourceSha256: record.sources.main.snapshot.sha256,
      gameContractSha256: textHash(record.mainContractText) };
    return result;
  } catch {
    result.state = 'unknown';
    return result;
  }
}

export class GoalTaskConstraintBoundaries {
  constructor(private readonly options: {
    store: Store; executor: IsolatedExecutor; projects: ProjectService; dataDir: string;
  }) { installGoalTaskConstraintBoundaryRecords(options.store); }
  /** Existing tool/request/verification callback only. This does not change
   * Task/attempt/specification or consumed records. Reads are optimistic and
   * checked again after collection; caller retains its ordinary serialized
   * before-write and transaction checks. Never reacquire the caller's lock. */
  async consume(owner: string, raw: Task, boundary: GoalTaskConstraintBoundary['boundary'],
    signal?: AbortSignal) {
    const { store, projects, executor, dataDir } = this.options;
    const goal = raw.goalBinding && store.get<AgentGoal>('agent-goal', raw.goalBinding.goalId, owner);
    if (!goal || goal.contractHash === raw.goalBinding?.contractHash) return;
    signal?.throwIfAborted();
    const task = store.get<Task>('subagent-task', raw.id, owner)!;
    must(task && same(identity(task), identity(raw)) && boundary.attemptId === task.runtimeAttempt?.id,
      '安全边界不是原任务当前的已启动执行尝试');
    if (boundary.kind === 'worker-safe-boundary')
      must(boundary.runId === task.runtimeAttempt.id, '工作者边界必须属于原宿主执行尝试');
    else {
      const run = store.get<{ status: string; goalId?: string; projectId: string; sessionId: string }>(
        'run', boundary.runId, owner);
      must(run?.status === 'running' && run.goalId === goal.id &&
        run.projectId === task.projectId && run.sessionId === task.sessionId &&
        goal.status === 'active' && goal.currentRunId === boundary.runId,
      '当前Main核验边界与真实活动运行不符');
      if (boundary.kind === 'host-recovery-preparation') {
        assertRecoverableSubagent(task, readSubagentAttemptStop(store, owner, task));
        must(!task.sourceSubmission && !task.assetProduction,
          '恢复准备不能重新启动已封存的子模型交付');
      }
    }
    const lineage = currentLineage(store, owner, task), selected = updates(store, owner, task, lineage);
    must(task.baselineRoot && task.orchestrationId &&
      !/[\\/\u0000-\u001f\u007f]/u.test(task.id) &&
      !/[\\/\u0000-\u001f\u007f]/u.test(task.orchestrationId) &&
      ![owner, task.id, task.orchestrationId].some(value => value === '.' || value === '..') &&
      !/[\\/\u0000-\u001f\u007f]/u.test(owner),
    '约束更新缺少原宿主实际目录身份');
    const main = await projects.requireAccess(task.projectId, owner, false);
    const branch = await projects.requireAccess(task.id, owner, false);
    must((branch as Project & { internalTaskId?: string }).internalTaskId === task.id &&
      await realpath(branch.root) === await expectedWorkspaceRoot(dataDir, owner, task, branch.workspaceArchived) &&
      await realpath(task.baselineRoot) === await realpath(join(dataDir,
        'collaboration-baselines', owner, task.orchestrationId, 'project')),
    '约束更新不能使用其他项目或私有基线');
    const mainProject = store.get<Project>('project', task.projectId, owner)!,
      privateProject = store.get<Project>('project', task.id, owner)!;
    const baseline = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
    must(baseline && baseline.sha256 === task.baseSha256 &&
      baseline.sha256 === task.sourceBinding!.sourceSha256, '约束更新缺少原实际基线');
    const roots = [task.baselineRoot, main.root, branch.root];
    const activity = roots.map(root => executor.fileSourceBoundary(root));
    must(activity.every(value => value.inFlight === 0),
      '安全边界仍有原生源码变更运行，未确认更新');
    // Independent read-only roots can be collected together. Wait for every
    // worker to settle even on rejection; no failed read outlives this boundary
    // and races the caller's subsequent recovery or source repair.
    const settled = <T>(result: PromiseSettledResult<T>): T => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    };
    const collectCurrent = async (root: string) => collectContractSourcePacket(executor, root,
      await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal), signal);
    const packets = await Promise.allSettled([
      collectContractSourcePacket(executor, task.baselineRoot, baseline, signal),
      collectCurrent(main.root), collectCurrent(branch.root),
    ]);
    const sources: GameContractSources = {
      baseline: settled(packets[0]), main: settled(packets[1]), branch: settled(packets[2]),
    };
    const mainContractText = await executor.file<string>(main.root, false, 'read_file',
      { path: task.sourceBinding!.contractPath }, signal);
    if (['reported', 'verified', 'merged'].includes(task.status))
      must(task.branchSha256 === sources.branch.snapshot.sha256, '安全边界私有交付源码已变化');
    const reasons = goalTaskConstraintSourceReasons(task, lineage, selected, sources, mainContractText);
    const finalSnapshots = await Promise.allSettled(roots.map(root =>
      executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal)));
    for (const [index, packet] of [sources.baseline, sources.main, sources.branch].entries())
      must(same(settled(finalSnapshots[index]), packet.snapshot),
        '安全边界完整采集后原始/Main/私有源码变化，未确认更新');
    signal?.throwIfAborted();
    must(roots.every((root, index) => same(executor.fileSourceBoundary(root), activity[index])),
      '安全边界源码采集期间有原生写入或未知写入结束，未确认更新');
    must(same(store.get('subagent-task', task.id, owner), task) &&
      same(store.get('project', task.projectId, owner), mainProject) &&
      same(store.get('project', task.id, owner), privateProject) &&
      same(currentLineage(store, owner, task).lineage, lineage.lineage),
    '安全边界提交前原Task、目录授权或完整Goal版本变化');
    const existing = readGoalTaskConstraintBoundary(store, owner, task, sources.main.snapshot);
    if (existing && same(existing.sources, sources) && same(existing.boundary, boundary)) return existing;
    const body = {
      protocol: goalTaskConstraintBoundaryKind as typeof goalTaskConstraintBoundaryKind, ownerId: owner, taskId: task.id,
      projectId: task.projectId, sessionId: task.sessionId, goalId: goal.id,
      originalTask: task, originalTaskSha256: digest(task), originalGoalHash: task.goalBinding!.contractHash,
      currentGoalHash: goal.contractHash!, currentContract: lineage.lineage.current,
      lineageSha256: lineage.lineage.sha256, updates: selected.map(value => value.pointer),
      boundary, mainProject, privateProject, mainContractText, sources,
      state: reasons.length ? 'invalidated' as const : 'acknowledged' as const,
      reasons, createdAt: new Date().toISOString(), modelReadAllConstraints: false as const,
      filesApplied: false as const, grantsPermissions: false as const, grantsAcceptance: false as const,
    };
    const sha256 = digest(body), record: GoalTaskConstraintBoundary = {
      id: digest([goalTaskConstraintBoundaryKind, owner, sha256]), sha256, ...body,
    };
    store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
      .run(goalTaskConstraintBoundaryKind, record.id, owner, JSON.stringify(record));
    return record;
  }
}
