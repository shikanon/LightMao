import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
type ReadStore = Pick<Store, 'get' | 'list'>;
import type { SubAgentTask, SharedCheckpoint } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import { overlaps } from './resource-leases.ts';
import { assertSubagentSubmittedSource } from './subagent-source-submission.ts';
import { assertGameAssetProduction } from './game-asset-production.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { assertPreparedGameTask } from './game-dependency-wait.ts';
import { readGameContractMigration, readHistoricalGameContractMigration,
  type GameContractMigration } from './game-contract-migration.ts';
import { readGoalTaskApplicability, readHistoricalGoalTaskConstraintBoundary } from './goal-task-constraint-boundary.ts';
import { authenticateSubagentRecoveryAssignment } from './subagent-recovery-lineage.ts';
import { countSubagentFileLines } from './subagent-delivery-scope.ts';

export const integratedDeliveryKind = 'subagent-integrated-delivery-v1';
export const verifiedPrerequisiteKind = 'subagent-verified-prerequisite-v1';
export const consumedDependenciesKind = 'subagent-consumed-dependencies-v1';
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function must(v: unknown, message: string): asserts v {
  if (!v) throw Object.assign(Error(message), { code: 'SUBAGENT_DEPENDENCY_INVALID', statusCode: 409 });
}
type Pointer = { taskId: string; ref: string; sha256: string };
const taskBinding = (owner: string, task: SubAgentTask) => digest({
  owner, id: task.id, projectId: task.projectId, sessionId: task.sessionId,
  role: task.role, objective: task.objective, acceptance: task.acceptance,
  writePaths: task.writePaths, dependsOn: task.dependsOn, goalBinding: task.goalBinding,
  sourceBinding: task.sourceBinding, baseSha256: task.baseSha256,
  upstreamDeliveries: task.upstreamDeliveries,
  ...(task.dependencyPreparation ? { dependencyPreparation: task.dependencyPreparation } : {}),
});
export interface IntegratedDelivery {
  id: string;
  sha256: string;
  protocol: typeof integratedDeliveryKind;
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  taskBindingSha256: string;
  attemptId?: string;
  goalBinding?: SubAgentTask['goalBinding'];
  contractSha256?: string;
  baseSha256: string;
  branchSha256: string;
  integratedSourceSha256: string;
  checkpointId: string;
  verifier: { runId: string; at: string; sourceSha256: string };
  files: Array<{ path: string; beforeSha256: string | null; sha256: string; bytes: number }>;
  /** Deleted pre-existing files, kept separate because they have no post-merge bytes. */
  deletedFiles?: Array<{ path: string; beforeSha256: string; beforeLines: number | null }>;
  interfaces: {
    versionSha256: string;
    declarations: Record<string, unknown>;
    status: 'contract-declarations-only' | 'unknown';
  };
  sourceSubmission?: SubAgentTask['sourceSubmission'];
  assetProduction?: SubAgentTask['assetProduction'];
  /** Explicit compatible current-contract lineage, preserving original bindings. */
  contractMigration?: { ref: string; sha256: string; currentContractSha256: string };
  /** Explicit current Main check of a historical merge. Original task,
   * attempt, verifier and checkpoint are retained; no files are reapplied. */
  revalidation?: {
    protocol: 'subagent-integrated-revalidation-v1';
    originalTask: SubAgentTask;
    originalTaskSha256: string;
    originalCheckpointSha256: string;
    baselineSha256: string;
    privateSourceSha256: string;
    verifier: IntegratedDelivery['verifier'];
    monitorEvidenceId?: string;
    filesApplied: false;
  };
  createdAt: string;
  grantsAcceptance: false;
}
export interface ConsumedDependencies {
  id: string;
  sha256: string;
  protocol: typeof consumedDependenciesKind;
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  taskBindingSha256: string;
  baselineSha256: string;
  deliveries: DependencyDelivery[];
  /** New consumption can pin historical deliveries plus a distinct witness
   * for the actual current Main. Original delivery objects remain unchanged. */
  applicability?: DependencyApplicability[];
  createdAt: string;
  verification: 'actual-private-snapshot';
  grantsPermissions: false;
  grantsAcceptance: false;
}
interface DependencyApplicability {
  taskId: string;
  delivery: { ref: string; sha256: string };
  originalGoalBinding: SubAgentTask['goalBinding'];
  consumedGoalBinding: SubAgentTask['goalBinding'];
  contractSha256: string;
  mainSourceSha256: string;
  goalBoundary?: { ref: string; sha256: string };
  contractMigration?: IntegratedDelivery['contractMigration'];
  grantsPermissions: false;
  grantsAcceptance: false;
}
/** No source files were produced. The complete reviewed snapshot and result
 * identity remain explicit; this never pretends to be a source merge. */
export interface VerifiedPrerequisite {
  id: string;
  sha256: string;
  protocol: typeof verifiedPrerequisiteKind;
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  taskBindingSha256: string;
  attemptId: string;
  goalBinding?: SubAgentTask['goalBinding'];
  contractSha256?: string;
  baseSha256: string;
  branchSha256: string;
  reviewedSnapshot: EngineSnapshot;
  resultSha256: string;
  verifier: IntegratedDelivery['verifier'];
  files: [];
  interfaces: IntegratedDelivery['interfaces'];
  createdAt: string;
  filesApplied: false;
  grantsAcceptance: false;
}
export type DependencyDelivery = IntegratedDelivery | VerifiedPrerequisite;
const resultBinding = (task: SubAgentTask) => digest({
  summary: task.summary, evidenceId: task.evidenceId, memory: task.memory, turns: task.turns,
});
const body = <T extends { id: string; sha256: string }>(v: T) => {
  const { id: _, sha256: __, ...result } = v;
  return result;
};
function publicIdentity(task: SubAgentTask) {
  const { ownerId: _, baselineRoot: __, branchProjectId: ___, ...identity } = task as SubAgentTask & {
    ownerId?: string; baselineRoot?: string; branchProjectId?: string;
  };
  return identity;
}
function withoutDelivery(task: SubAgentTask) {
  const { integratedDelivery: _, updatedAt: __, ...identity } = publicIdentity(task);
  return identity;
}
function assertRecordedAttempt(store: ReadStore, owner: string, task: SubAgentTask) {
  try {
    if ((task.runtimeAttempt?.number ?? 0) > 1 ||
      (store.get<SubAgentTask>('subagent-task', task.id, owner)?.runtimeAttempt?.number ?? 0) > 1)
      authenticateSubagentRecoveryAssignment(store, owner, task);
    if (task.dependencyPreparation) assertPreparedGameTask(store, owner, task);
    must(task.runtimeAttempt && subagentExecutionRuns(store, owner, task).has(task.runtimeAttempt.id),
      `依赖缺少原宿主执行尝试记录：${task.id}`);
  } catch (error) {
    throw Object.assign(Error(`依赖的原宿主执行尝试无法认证：${task.id}；${(error as Error).message}`),
      { code: 'SUBAGENT_DEPENDENCY_INVALID', statusCode: 409 });
  }
}
function seal<T extends object>(protocol: string, owner: string, value: T) {
  const sha256 = digest(value);
  return { id: digest([protocol, owner, sha256]), sha256, ...value };
}
export function installDependencyDeliveryRecords(store: Store) {
  for (const kind of [integratedDeliveryKind, verifiedPrerequisiteKind, consumedDependenciesKind]) {
    // Both names are fixed host constants, never user input.
    store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_update
      BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable dependency delivery'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_delete
      BEFORE DELETE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable dependency delivery'); END;`);
  }
}
export function commitDependencyRecord(store: Store, record: DependencyDelivery | ConsumedDependencies) {
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(record.protocol, record.id, record.ownerId, JSON.stringify(record));
  must(digest(store.get(record.protocol, record.id, record.ownerId)) === digest(record),
    '依赖交付不可变记录冲突，未覆盖原版本');
}
function interfaces(task: SubAgentTask, snapshot: EngineSnapshot, contractText?: string): IntegratedDelivery['interfaces'] {
  let declarations: Record<string, unknown> = {};
  if (task.sourceBinding) {
    must(typeof contractText === 'string' && digestText(contractText) === task.sourceBinding.contractSha256 &&
      snapshot.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === task.sourceBinding.contractSha256,
      '接口版本缺少原冻结合同字节');
    const contract = JSON.parse(contractText);
    must(contract && typeof contract === 'object' && !Array.isArray(contract), '接口合同不是完整对象');
    const modules = contract.modules && typeof contract.modules === 'object' && !Array.isArray(contract.modules)
      ? Object.fromEntries(Object.entries(contract.modules).filter(([, value]: [string, any]) =>
          value && typeof value === 'object' && value.owner === task.role.id)) : {};
    declarations = { modules, shared: Object.fromEntries(
      ['events', 'time', 'timeline', 'timeUnit', 'units', 'coordinates', 'coordinateSystem',
        'entities', 'resources', 'interfaces'].filter(key => contract[key] !== undefined)
        .map(key => [key, contract[key]])) };
  }
  return { versionSha256: digest(declarations), declarations,
    status: task.sourceBinding ? 'contract-declarations-only' : 'unknown' };
}
function assertSnapshot(snapshot: EngineSnapshot) {
  must(snapshot && digest(snapshot.files) === snapshot.sha256 &&
    snapshot.totalBytes === snapshot.files.reduce((n, f) => n + f.bytes, 0) &&
    snapshot.files.every((f, i) => /^[a-f0-9]{64}$/u.test(f.sha256) &&
      Number.isSafeInteger(f.bytes) && f.bytes >= 0 && (!i || snapshot.files[i - 1].path < f.path)),
    '依赖快照清单的SHA、长度或顺序不符');
}
/** Sealed only after Main's existing verify/CAS merge and actual post-write hash.
 * Version equality certifies provenance; it never certifies gameplay semantics. */
export function buildIntegratedDelivery(owner: string, task: SubAgentTask, point: SharedCheckpoint,
  snapshot: EngineSnapshot, contractText?: string, migration?: GameContractMigration): IntegratedDelivery {
  assertSnapshot(snapshot);
  must(task.status === 'verified' && task.verifiedRunId && task.verifiedAt &&
    task.verifiedProjectSha256 && task.baseSha256 && task.branchSha256 &&
    point.taskId === task.id && point.projectId === task.projectId &&
    point.files.length === task.changes.length && point.files.length > 0,
    '集成交付缺少实际Main核验和原合并检查点');
  const files: IntegratedDelivery['files'] = [];
  const deletedFiles: NonNullable<IntegratedDelivery['deletedFiles']> = [];
  task.changes.forEach((change, index) => {
    const file = snapshot.files.find(f => f.path === change.path), original = point.files[index];
    must(original.path === change.path &&
      original.beforeSha256 === change.before && original.afterSha256 === change.after &&
      // A null `before` marks an idempotent already-missing delete; its sha
      // binding was already checked above, so no byte digest is available.
      (original.before === null || digestText(original.before) === change.before),
      'Main合并检查点与原交付不一致');
    if (change.after === null) {
      // Delete: the integrated tree must no longer contain the path.
      must(!file, '删除项在Main合并后仍存在，交付字节与检查点不符');
      must(change.before !== null, '删除项缺少基准哈希');
      deletedFiles.push({
        path: change.path,
        beforeSha256: change.before,
        beforeLines: original.before === null ? null : countSubagentFileLines(original.before),
      });
      return;
    }
    must(file && file.sha256 === change.after,
      'Main合并后的实际字节或检查点与原交付不一致');
    files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256, beforeSha256: change.before });
  });
  if (migration) must(migration.taskId === task.id && migration.ownerId === owner &&
    migration.originalContract.sha256 === task.sourceBinding?.contractSha256 &&
    digestText(contractText!) === migration.currentContract.sha256 &&
    snapshot.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 === migration.currentContract.sha256,
    '集成迁移与原任务或当前合同不符');
  return seal(integratedDeliveryKind, owner, {
    protocol: integratedDeliveryKind, ownerId: owner, taskId: task.id, projectId: task.projectId,
    sessionId: task.sessionId, taskBindingSha256: taskBinding(owner, task),
    ...(task.runtimeAttempt ? { attemptId: task.runtimeAttempt.id } : {}),
    ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
    ...(task.sourceBinding ? { contractSha256: task.sourceBinding.contractSha256 } : {}),
    baseSha256: task.baseSha256, branchSha256: task.branchSha256,
    integratedSourceSha256: snapshot.sha256, checkpointId: point.id,
    verifier: { runId: task.verifiedRunId, at: task.verifiedAt, sourceSha256: task.verifiedProjectSha256 },
    files,
    ...(deletedFiles.length ? { deletedFiles } : {}),
    interfaces: interfaces(task, migration?.baseline ?? snapshot, migration?.originalContract.text ?? contractText),
    ...(migration ? { contractMigration: { ref: migration.id, sha256: migration.sha256,
      currentContractSha256: migration.currentContract.sha256 } } : {}),
    ...(task.sourceSubmission ? { sourceSubmission: task.sourceSubmission } : {}),
    ...(task.assetProduction ? { assetProduction: task.assetProduction } : {}),
    createdAt: new Date().toISOString(), grantsAcceptance: false as const,
  });
}
const digestText = (text: string) => createHash('sha256').update(text).digest('hex');
/** Used only after current Main has read both actual trees. This compatibility
 * path requires the original native source submission and full baseline; old
 * merged status, rewritten SHA or a recreated empty history cannot qualify. */
export function buildRevalidatedIntegratedDelivery(store: ReadStore, owner: string, task: SubAgentTask,
  point: SharedCheckpoint, snapshot: EngineSnapshot, branch: EngineSnapshot,
  verifier: IntegratedDelivery['verifier'], contractText?: string, monitorEvidenceId?: string): IntegratedDelivery {
  assertSnapshot(snapshot);
  assertSnapshot(branch);
  must(task.status === 'merged' && !task.integratedDelivery && task.sourceSubmission &&
    !task.userStop && task.cancellation?.origin !== 'user' && !task.noDeliveryReceiptRef &&
    task.runtimeAttempt && task.baseSha256 && task.branchSha256 &&
    task.verifiedRunId && task.verifiedAt && task.verifiedProjectSha256 &&
    branch.sha256 === task.branchSha256 && point.status === 'applied',
    '旧集成缺少原宿主源码提交、执行或已应用检查点；未根据历史状态补证');
  assertRecordedAttempt(store, owner, task);
  assertSubagentSubmittedSource(store, owner, task, branch);
  assertGameAssetProduction(store, owner, task, branch);
  const base = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
  must(base && base.sha256 === task.baseSha256 &&
    (!task.sourceBinding || task.sourceBinding.sourceSha256 === base.sha256) &&
    task.verifiedProjectSha256 === base.sha256, '旧集成的原完整起点与历史Main核验版本无法认证');
  assertSnapshot(base);
  const before = new Map(base.files.map(f => [f.path, f]));
  const after = new Map(branch.files.map(f => [f.path, f]));
  const delta = [...new Set([...before.keys(), ...after.keys()])].sort().filter(path =>
    before.get(path)?.sha256 !== after.get(path)?.sha256);
  must(delta.length === task.changes.length && delta.every(path => {
    const change = task.changes.find(f => f.path === path);
    return change && change.before === (before.get(path)?.sha256 ?? null) &&
      change.after === (after.get(path)?.sha256 ?? null);
  }), '旧集成的完整私有工程与原变更清单不符');
  must(point.taskId === task.id && point.projectId === task.projectId &&
    point.files.length > 0 && point.files.length === task.changes.length,
    '旧集成缺少原合并文件检查点');
  const files: IntegratedDelivery['files'] = [];
  const deletedFiles: NonNullable<IntegratedDelivery['deletedFiles']> = [];
  task.changes.forEach((change, index) => {
    const file = snapshot.files.find(f => f.path === change.path), original = point.files[index];
    must(original.path === change.path && original.beforeSha256 === change.before &&
      original.afterSha256 === change.after &&
      (original.before === null || digestText(original.before) === change.before),
      `当前Main检查点与原集成不符：${change.path}`);
    if (change.after === null) {
      must(!file && !after.get(change.path), `删除项仍存在于Main或私有副本：${change.path}`);
      must(change.before !== null, '删除项缺少基准哈希');
      deletedFiles.push({
        path: change.path,
        beforeSha256: change.before,
        beforeLines: original.before === null ? null : countSubagentFileLines(original.before),
      });
      return;
    }
    must(file && file.sha256 === change.after && file.bytes === after.get(change.path)?.bytes,
      `当前Main字节与原集成或检查点不符：${change.path}`);
    files.push({ path: file.path, bytes: file.bytes, sha256: file.sha256, beforeSha256: change.before });
  });
  must(verifier.sourceSha256 === snapshot.sha256 && verifier.runId && verifier.at,
    '旧集成重新核验缺少当前Main和实际工程版本');
  const originalTask = publicIdentity(task);
  return seal(integratedDeliveryKind, owner, {
    protocol: integratedDeliveryKind, ownerId: owner, taskId: task.id, projectId: task.projectId,
    sessionId: task.sessionId, taskBindingSha256: taskBinding(owner, task),
    attemptId: task.runtimeAttempt.id,
    ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
    ...(task.sourceBinding ? { contractSha256: task.sourceBinding.contractSha256 } : {}),
    baseSha256: task.baseSha256, branchSha256: task.branchSha256,
    integratedSourceSha256: snapshot.sha256, checkpointId: point.id,
    verifier: { runId: task.verifiedRunId, at: task.verifiedAt, sourceSha256: task.verifiedProjectSha256 },
    files,
    ...(deletedFiles.length ? { deletedFiles } : {}),
    interfaces: interfaces(task, snapshot, contractText), sourceSubmission: task.sourceSubmission,
    ...(task.assetProduction ? { assetProduction: task.assetProduction } : {}),
    revalidation: { protocol: 'subagent-integrated-revalidation-v1' as const,
      originalTask, originalTaskSha256: digest(originalTask), originalCheckpointSha256: digest(point),
      baselineSha256: base.sha256, privateSourceSha256: branch.sha256, verifier,
      ...(monitorEvidenceId ? { monitorEvidenceId } : {}),
      filesApplied: false as const },
    createdAt: new Date().toISOString(), grantsAcceptance: false as const,
  });
}
export function buildVerifiedPrerequisite(owner: string, task: SubAgentTask,
  snapshot: EngineSnapshot, contractText?: string): VerifiedPrerequisite {
  assertSnapshot(snapshot);
  must(task.status === 'verified' && task.role.kind !== 'implementer' &&
    !task.writePaths.length && !task.changes.length && task.runtimeAttempt &&
    !task.userStop && !task.cancellation && !task.noDeliveryReceiptRef &&
    task.verifiedRunId && task.verifiedAt && task.verifiedProjectSha256 === snapshot.sha256 &&
    task.baseSha256 === snapshot.sha256 && task.branchSha256 === task.baseSha256,
    '零文件前置结果缺少实际Main核验、原执行或完整审阅版本');
  return seal(verifiedPrerequisiteKind, owner, {
    protocol: verifiedPrerequisiteKind, ownerId: owner, taskId: task.id,
    projectId: task.projectId, sessionId: task.sessionId, taskBindingSha256: taskBinding(owner, task),
    attemptId: task.runtimeAttempt.id,
    ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
    ...(task.sourceBinding ? { contractSha256: task.sourceBinding.contractSha256 } : {}),
    baseSha256: task.baseSha256, branchSha256: task.branchSha256,
    reviewedSnapshot: snapshot, resultSha256: resultBinding(task),
    verifier: { runId: task.verifiedRunId, at: task.verifiedAt, sourceSha256: snapshot.sha256 },
    files: [] as [], interfaces: interfaces(task, snapshot, contractText),
    createdAt: new Date().toISOString(), filesApplied: false as const, grantsAcceptance: false as const,
  });
}
function readVerifiedPrerequisiteRecord(store: ReadStore, owner: string, task: SubAgentTask): VerifiedPrerequisite {
  const pointer = task.verifiedPrerequisite;
  must(task.status === 'verified' && task.role.kind !== 'implementer' &&
    !task.writePaths.length && !task.changes.length && !task.userStop && !task.cancellation &&
    !task.noDeliveryReceiptRef && pointer, '依赖没有可认证的零文件Main核验，不能仅凭结算状态启动');
  const record = store.get<VerifiedPrerequisite>(verifiedPrerequisiteKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    record.protocol === verifiedPrerequisiteKind && digest(body(record)) === record.sha256 &&
    record.id === digest([record.protocol, owner, record.sha256]) &&
    record.ownerId === owner && record.taskId === task.id && record.projectId === task.projectId &&
    record.sessionId === task.sessionId && record.taskBindingSha256 === taskBinding(owner, task) &&
    record.attemptId === task.runtimeAttempt?.id && record.baseSha256 === task.baseSha256 &&
    record.branchSha256 === task.branchSha256 && record.branchSha256 === record.baseSha256 &&
    record.resultSha256 === resultBinding(task) &&
    digest(record.goalBinding ?? null) === digest(task.goalBinding ?? null) &&
    record.contractSha256 === task.sourceBinding?.contractSha256 &&
    record.verifier.runId === task.verifiedRunId && record.verifier.at === task.verifiedAt &&
    record.verifier.sourceSha256 === task.verifiedProjectSha256 &&
    record.reviewedSnapshot.sha256 === record.verifier.sourceSha256 &&
    record.interfaces.versionSha256 === digest(record.interfaces.declarations) &&
    record.files.length === 0 && record.filesApplied === false && record.grantsAcceptance === false,
    '零文件依赖的原执行、结果或Main核验版本无法认证');
  assertSnapshot(record.reviewedSnapshot);
  assertRecordedAttempt(store, owner, task);
  return record;
}
function readIntegratedDeliveryRecord(store: ReadStore, owner: string, task: SubAgentTask): IntegratedDelivery {
  const pointer = task.integratedDelivery;
  must(task.status === 'merged' && !task.userStop && task.cancellation?.origin !== 'user' &&
    !task.noDeliveryReceiptRef && pointer,
    '依赖没有可认证的Main集成交付，不能仅凭结算状态启动；真实旧源码提交与合并检查点须由当前Main调用verify_subagent_result重新核验');
  const record = store.get<IntegratedDelivery>(integratedDeliveryKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    record.protocol === integratedDeliveryKind && digest(body(record)) === record.sha256 &&
    record.id === digest([record.protocol, owner, record.sha256]) &&
    record.ownerId === owner && record.taskId === task.id && record.projectId === task.projectId &&
    record.sessionId === task.sessionId && record.taskBindingSha256 === taskBinding(owner, task) &&
    record.attemptId === task.runtimeAttempt?.id && record.checkpointId === task.checkpointId &&
    record.baseSha256 === task.baseSha256 && record.branchSha256 === task.branchSha256 &&
    record.verifier.runId === task.verifiedRunId && record.verifier.at === task.verifiedAt &&
    record.verifier.sourceSha256 === task.verifiedProjectSha256 &&
    digest(record.goalBinding ?? null) === digest(task.goalBinding ?? null) &&
    record.contractSha256 === task.sourceBinding?.contractSha256 &&
    record.interfaces.versionSha256 === digest(record.interfaces.declarations) &&
    digest(record.sourceSubmission ?? null) === digest(task.sourceSubmission ?? null) &&
    digest(record.assetProduction ?? null) === digest(task.assetProduction ?? null) &&
    record.grantsAcceptance === false, '依赖交付回执的来源、任务或接口版本无法认证');
  assertSubagentSubmittedSource(store, owner, task);
  assertGameAssetProduction(store, owner, task);
  assertRecordedAttempt(store, owner, task);
  if (record.contractMigration) {
    const migration = readHistoricalGameContractMigration(store, owner, task, record.contractMigration);
    must(migration?.id === record.contractMigration.ref && migration.sha256 === record.contractMigration.sha256,
      '集成交付的局部兼容迁移来源无法认证');
  }
  const point = store.get<SharedCheckpoint & { ownerId: string }>('shared-checkpoint', record.checkpointId, owner);
  must(point && point.ownerId === owner && point.status === 'applied' && point.taskId === task.id &&
    point.projectId === task.projectId && point.files.length === record.files.length &&
    record.files.every((file, i) => {
      const original = point.files[i], change = task.changes[i];
      return original && change && original.path === file.path && change.path === file.path &&
        original.afterSha256 === file.sha256 && change.after === file.sha256 &&
        original.beforeSha256 === file.beforeSha256 && change.before === file.beforeSha256 &&
        (original.before === null ? null : digestText(original.before)) === file.beforeSha256;
    }), '依赖的原合并检查点已回滚、损坏或与原文件不符');
  if (record.revalidation) {
    const r = record.revalidation;
    must(r.protocol === 'subagent-integrated-revalidation-v1' &&
      digest(r.originalTask) === r.originalTaskSha256 &&
      digest(withoutDelivery(r.originalTask)) === digest(withoutDelivery(task)) &&
      !r.originalTask.integratedDelivery && r.originalTask.status === 'merged' &&
      r.originalCheckpointSha256 === digest(point) &&
      r.baselineSha256 === task.baseSha256 && r.privateSourceSha256 === task.branchSha256 &&
      r.verifier.sourceSha256 === record.integratedSourceSha256 &&
      r.filesApplied === false && !!r.verifier.runId && !!r.verifier.at,
      '旧集成重新核验凭据的原身份、检查点或当前Main版本无法认证');
  }
  return record;
}
function sameBindings(a: SubAgentTask, b: SubAgentTask) {
  return digest(a.goalBinding ?? null) === digest(b.goalBinding ?? null) &&
    a.sourceBinding?.contractSha256 === b.sourceBinding?.contractSha256;
}
function currentApplicability(store: ReadStore, owner: string, consumer: SubAgentTask,
  upstream: SubAgentTask, delivery: DependencyDelivery, source: EngineSnapshot): DependencyApplicability {
  assertSnapshot(source);
  const goal = consumer.goalBinding && store.get<AgentGoal>('agent-goal', consumer.goalBinding.goalId, owner);
  const target = upstream.sourceBinding && source.files.find(file =>
    file.path === upstream.sourceBinding!.contractPath)?.sha256;
  const applicability = readGoalTaskApplicability(store, owner, upstream, goal, source);
  must(goal?.contractHash && target && upstream.goalBinding?.goalId === goal.id &&
    ['original', 'acknowledged'].includes(applicability.state) &&
    (applicability.state !== 'acknowledged' || applicability.scope === 'supplied-main-snapshot'),
  `历史依赖缺少当前真实Main与完整Goal的独立适用性：${upstream.id}`);
  const migration = target !== upstream.sourceBinding!.contractSha256
    ? readGameContractMigration(store, owner, upstream, target, source) : undefined;
  must(target === upstream.sourceBinding!.contractSha256 || migration,
    `历史依赖缺少当前Main开发合同的兼容迁移：${upstream.id}`);
  return { taskId: upstream.id, delivery: { ref: delivery.id, sha256: delivery.sha256 },
    originalGoalBinding: upstream.goalBinding, consumedGoalBinding: {
      goalId: goal.id, contractHash: goal.contractHash,
    }, contractSha256: target, mainSourceSha256: source.sha256,
    ...(applicability.witness ? { goalBoundary: {
      ref: applicability.witness.ref, sha256: applicability.witness.sha256,
    } } : {}),
    ...(migration ? { contractMigration: { ref: migration.id, sha256: migration.sha256,
      currentContractSha256: target } } : {}),
    grantsPermissions: false, grantsAcceptance: false };
}
function authenticateConsumedApplicability(store: ReadStore, owner: string, consumer: SubAgentTask,
  upstream: SubAgentTask, delivery: DependencyDelivery, witness: DependencyApplicability, source: EngineSnapshot) {
  const target = consumer.sourceBinding?.contractSha256;
  must(witness.taskId === upstream.id && witness.delivery.ref === delivery.id &&
    witness.delivery.sha256 === delivery.sha256 &&
    digest(witness.originalGoalBinding) === digest(upstream.goalBinding) &&
    digest(witness.consumedGoalBinding) === digest(consumer.goalBinding) &&
    witness.contractSha256 === target && witness.mainSourceSha256 === source.sha256 &&
    witness.grantsPermissions === false && witness.grantsAcceptance === false &&
    upstream.sourceBinding?.contractPath === consumer.sourceBinding?.contractPath &&
    source.files.find(file => file.path === consumer.sourceBinding!.contractPath)?.sha256 === target,
  `原依赖消费的当前适用性与原Goal、合同或完整消费基线不符：${consumer.id}/${upstream.id}`);
  if (upstream.goalBinding?.contractHash !== consumer.goalBinding?.contractHash) {
    must(witness.goalBoundary, `原依赖消费缺少独立约束边界：${upstream.id}`);
    const boundary = readHistoricalGoalTaskConstraintBoundary(store, owner, upstream, witness.goalBoundary);
    must(boundary.currentGoalHash === consumer.goalBinding!.contractHash &&
      digest(boundary.sources.main.snapshot) === digest(source),
    `原依赖消费的约束边界不是实际完整消费基线：${upstream.id}`);
  } else must(!witness.goalBoundary, '同一原Goal消费不能附加不匹配的更新边界');
  if (upstream.sourceBinding?.contractSha256 !== target) {
    must(witness.contractMigration, `原依赖消费缺少合同迁移：${upstream.id}`);
    readHistoricalGameContractMigration(store, owner, upstream, witness.contractMigration, source);
  } else must(!witness.contractMigration, '同一原接口消费不能附加不匹配的迁移');
}
function upstreamRecords(store: ReadStore, owner: string, task: SubAgentTask,
  consumption?: { record: ConsumedDependencies; snapshot: EngineSnapshot }, current?: EngineSnapshot) {
  must(new Set(task.dependsOn).size === task.dependsOn.length, '依赖任务不能重复');
  return task.dependsOn.map(id => {
    const upstream = store.get<SubAgentTask>('subagent-task', id, owner);
    must(upstream && upstream.projectId === task.projectId && upstream.sessionId === task.sessionId &&
      !upstream.changes.some(file => task.writePaths.some(scope => overlaps(scope, file.path))),
      '依赖任务的项目、会话或读写边界不符');
    const delivery = upstream.status === 'verified' && !upstream.changes.length
      ? readVerifiedPrerequisiteRecord(store, owner, upstream) : readIntegratedDeliveryRecord(store, owner, upstream);
    if (!sameBindings(upstream, task)) {
      const witness = consumption?.record.applicability?.find(value => value.taskId === upstream.id);
      if (witness) authenticateConsumedApplicability(store, owner, task, upstream, delivery, witness, consumption!.snapshot);
      else {
        must(!consumption && current && task.goalBinding && task.goalBinding.contractHash ===
          store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner)?.contractHash &&
          task.sourceBinding?.contractSha256 === current.files.find(file =>
            file.path === task.sourceBinding!.contractPath)?.sha256,
        '依赖任务的原Goal或合同不同，缺少实际当前Main或原完整消费适用性');
        currentApplicability(store, owner, task, upstream, delivery, current);
      }
    }
    return { task: upstream, delivery, pointer: { taskId: id, ref: delivery.id, sha256: delivery.sha256 } };
  });
}
interface DependencyNode {
  task: SubAgentTask;
  delivery?: DependencyDelivery;
  upstream: ReturnType<typeof upstreamRecords>;
  consumption?: { record: ConsumedDependencies; snapshot: EngineSnapshot };
}
type DependencyGraph = Map<string, DependencyNode>;

/** Authenticate the original private baseline without consulting mutable Main.
 * Graph validation below separately authenticates every inherited delivery. */
function readConsumptionRecord(store: ReadStore, owner: string, task: SubAgentTask) {
  const pointer = task.consumedDependencies;
  must(pointer, `依赖消费者缺少实际私有快照消费回执：${task.id}`);
  const record = store.get<ConsumedDependencies>(consumedDependenciesKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    record.protocol === consumedDependenciesKind && digest(body(record)) === record.sha256 &&
    record.id === digest([record.protocol, owner, record.sha256]) &&
    record.ownerId === owner && record.taskId === task.id && record.projectId === task.projectId &&
    record.sessionId === task.sessionId && record.taskBindingSha256 === taskBinding(owner, task) &&
    record.baselineSha256 === task.baseSha256 && record.verification === 'actual-private-snapshot' &&
    record.grantsPermissions === false && record.grantsAcceptance === false,
    `消费回执的字节、基线或当前任务作用域无法认证：${task.id}`);
  const base = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner);
  must(base && base.snapshot.sha256 === record.baselineSha256,
    `消费回执的原始私有快照缺失或完整基线SHA已变化：${task.id}`);
  assertSnapshot(base.snapshot);
  return { record, snapshot: base.snapshot };
}

/** Iterative DFS: original task, receipt and consumption identities at every
 * edge; shared ancestors are authenticated once, cycles fail before execution.
 * No new receipt is synthesized for old status-only tasks. */
function dependencyGraph(store: ReadStore, owner: string, task: SubAgentTask,
  pinnedRoot: boolean, consumedRoot = false, current?: EngineSnapshot): DependencyGraph {
  const graph: DependencyGraph = new Map(), active = new Set<string>();
  const pending: Array<{ task: SubAgentTask; delivery?: DependencyDelivery; exit?: boolean }> = [{ task }];
  while (pending.length) {
    const next = pending.pop()!, id = next.task.id;
    if (next.exit) { active.delete(id); continue; }
    must(!active.has(id), `依赖图存在循环，未启动或接纳消费者：${id}`);
    if (graph.has(id)) continue;
    if ((next.task.runtimeAttempt?.number ?? 0) > 1 ||
      (store.get<SubAgentTask>('subagent-task', id, owner)?.runtimeAttempt?.number ?? 0) > 1)
      authenticateSubagentRecoveryAssignment(store, owner, next.task);
    const consumption = next.task.dependsOn.length &&
      (id !== task.id || consumedRoot || next.task.consumedDependencies)
      ? readConsumptionRecord(store, owner, next.task) : undefined;
    const upstream = upstreamRecords(store, owner, next.task, consumption, id === task.id ? current : undefined);
    if (id !== task.id || pinnedRoot)
      must(digest(upstream.map(u => u.pointer)) === digest(next.task.upstreamDeliveries || []),
        `上游交付版本已变化，须明确重建依赖快照：${id}`);
    graph.set(id, { task: next.task, delivery: next.delivery, upstream, consumption });
    active.add(id);
    pending.push({ ...next, exit: true });
    for (const parent of upstream) pending.push({ task: parent.task, delivery: parent.delivery });
  }
  for (const node of graph.values()) {
    if (node.delivery)
      must(!node.delivery.files.some(file => task.writePaths.some(scope => overlaps(scope, file.path))),
        `传递依赖的读写边界不符：${task.id}/${node.task.id}`);
    if (!node.consumption) continue;
    const applicability = node.consumption.record.applicability || [];
    must(new Set(applicability.map(value => value.taskId)).size === applicability.length &&
      digest(applicability.map(value => value.taskId).sort()) === digest(node.upstream
        .filter(value => !sameBindings(value.task, node.task)).map(value => value.task.id).sort()),
    `消费回执的独立适用性目录缺失或重复：${node.task.id}`);
    must(digest(node.upstream.map(u => u.delivery)) === digest(node.consumption.record.deliveries),
      `消费回执与原始上游交付不一致：${node.task.id}`);
    must(node.upstream.every(u => u.delivery.protocol !== verifiedPrerequisiteKind ||
      u.delivery.reviewedSnapshot.sha256 === node.consumption!.snapshot.sha256),
      `零文件前置结果不是原完整消费基线的Main核验：${node.task.id}`);
    assertGraphSnapshot(graph, node.task, node.consumption.snapshot);
  }
  return graph;
}

function assertGraphSnapshot(graph: DependencyGraph, task: SubAgentTask, snapshot: EngineSnapshot) {
  assertSnapshot(snapshot);
  const files = new Map(snapshot.files.map(f => [f.path, f]));
  const seen = new Set<string>();
  const pending = [{ taskId: task.id, writePaths: task.writePaths, chain: [task.id] }];
  while (pending.length) {
    const next = pending.pop()!;
    const key = digest([next.taskId, [...new Set(next.writePaths)].sort()]);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const upstream of graph.get(next.taskId)!.upstream) {
      const delivery = upstream.delivery, chain = [...next.chain, upstream.task.id].join(' → ');
      for (const file of delivery.files)
        must(files.get(file.path)?.sha256 === file.sha256 && files.get(file.path)?.bytes === file.bytes,
          `依赖快照缺少已核验上游字节或版本已变化：${chain}/${file.path}`);
      if (delivery.protocol === verifiedPrerequisiteKind) {
        // Each already authenticated descendant may have produced its own
        // output since this review. Everything outside those scopes remains
        // exactly reviewed, including additions, removals and byte lengths.
        const unrelated = (f: EngineSnapshot['files'][number]) =>
          !next.writePaths.some(scope => overlaps(scope, f.path));
        must(digest(snapshot.files.filter(unrelated)) === digest(delivery.reviewedSnapshot.files.filter(unrelated)),
          `零文件审阅所依据的非本任务源码已变化，须由Main重新核验：${chain}`);
      }
      pending.push({ taskId: upstream.task.id,
        writePaths: [...next.writePaths, ...upstream.task.writePaths], chain: [...next.chain, upstream.task.id] });
    }
  }
}

export function readVerifiedPrerequisite(store: ReadStore, owner: string, task: SubAgentTask): VerifiedPrerequisite {
  const record = readVerifiedPrerequisiteRecord(store, owner, task);
  dependencyGraph(store, owner, task, true, true);
  return record;
}
export function readIntegratedDelivery(store: ReadStore, owner: string, task: SubAgentTask): IntegratedDelivery {
  const record = readIntegratedDeliveryRecord(store, owner, task);
  dependencyGraph(store, owner, task, true, true);
  return record;
}
export function selectUpstreamDeliveries(store: ReadStore, owner: string, task: SubAgentTask,
  current?: EngineSnapshot): Pointer[] {
  const graph = dependencyGraph(store, owner, task, false, false, current);
  if (current) assertCurrentGraphApplicability(store, owner, task, graph, current);
  return graph.get(task.id)!.upstream.map(u => u.pointer);
}
function assertCurrentGraphApplicability(store: ReadStore, owner: string, task: SubAgentTask,
  graph: DependencyGraph, source: EngineSnapshot) {
  const goal = task.goalBinding && store.get<AgentGoal>('agent-goal', task.goalBinding.goalId, owner);
  for (const node of graph.values()) {
    if (!node.delivery) continue;
    if (node.task.goalBinding?.contractHash !== goal?.contractHash ||
      node.task.sourceBinding?.contractSha256 !== (node.task.sourceBinding && source.files.find(file =>
        file.path === node.task.sourceBinding!.contractPath)?.sha256))
      currentApplicability(store, owner, task, node.task, node.delivery, source);
  }
}
export function assertUpstreamSnapshot(store: ReadStore, owner: string, task: SubAgentTask,
  snapshot: EngineSnapshot, scope: 'current-main' | 'historical-input' = 'current-main'): DependencyDelivery[] {
  const graph = dependencyGraph(store, owner, task, true, false, snapshot);
  assertGraphSnapshot(graph, task, snapshot);
  if (scope === 'current-main') assertCurrentGraphApplicability(store, owner, task, graph, snapshot);
  return graph.get(task.id)!.upstream.map(u => u.delivery);
}
export function buildConsumedDependencies(store: ReadStore, owner: string, task: SubAgentTask,
  snapshot: EngineSnapshot): ConsumedDependencies {
  const deliveries = assertUpstreamSnapshot(store, owner, task, snapshot);
  must(deliveries.length > 0 && snapshot.sha256 === task.baseSha256, '消费回执必须绑定实际私有基线');
  must(deliveries.every(d => d.protocol !== verifiedPrerequisiteKind ||
    d.reviewedSnapshot.sha256 === snapshot.sha256), '零文件前置结果不是当前完整消费基线的Main核验');
  const applicability = task.dependsOn.flatMap(id => {
    const upstream = store.get<SubAgentTask>('subagent-task', id, owner)!;
    return sameBindings(upstream, task) ? [] : [currentApplicability(
      store, owner, task, upstream, deliveries.find(value => value.taskId === id)!, snapshot)];
  });
  return seal(consumedDependenciesKind, owner, {
    protocol: consumedDependenciesKind, ownerId: owner, taskId: task.id,
    projectId: task.projectId, sessionId: task.sessionId, taskBindingSha256: taskBinding(owner, task),
    baselineSha256: snapshot.sha256, deliveries,
    ...(applicability.length ? { applicability } : {}), createdAt: new Date().toISOString(),
    verification: 'actual-private-snapshot' as const, grantsPermissions: false as const,
    grantsAcceptance: false as const,
  });
}
export function readConsumedDependencies(store: ReadStore, owner: string, task: SubAgentTask): ConsumedDependencies {
  const graph = dependencyGraph(store, owner, task, true, true);
  const consumption = graph.get(task.id)!.consumption;
  must(consumption, '依赖消费者缺少实际私有快照消费回执');
  return consumption.record;
}
