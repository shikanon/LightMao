import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';

export const gameDependencyWaitKind = 'game-dependency-wait-v1';
export const gameDependencyPreparationKind = 'game-dependency-preparation-v1';
export type GameDependencyPointer = { ref: string; sha256: string };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const body = <T extends { id: string; sha256: string }>(record: T) => {
  const { id: _, sha256: __, ...value } = record; return value;
};
const must = (v: unknown, message: string): void => {
  if (!v) throw Object.assign(Error(message), { statusCode: 409, code: 'GAME_DEPENDENCY_WAIT_INVALID' });
};
export interface GameDependencyWait {
  id: string;
  sha256: string;
  protocol: typeof gameDependencyWaitKind;
  ownerId: string;
  orchestrationId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  parentRunId: string;
  goalId: string;
  goalContractHash: string;
  originalSourceSha256: string;
  contractSha256: string;
  window: number;
  planRevision: number;
  dependsOnRoles: string[];
  assignment: {
    roleId: string;
    objective: string;
    acceptance: string;
    writePaths: string[];
    checkpointEveryTurns: 4;
  };
  createdAt: string;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export interface GameDependencyPreparation {
  id: string;
  sha256: string;
  protocol: typeof gameDependencyPreparationKind;
  ownerId: string;
  wait: GameDependencyPointer;
  taskId: string;
  originalSourceSha256: string;
  /** Unique capture directory; competing hosts never overwrite a baseline. */
  baselineId: string;
  snapshot: EngineSnapshot;
  dependsOn: string[];
  upstreamDeliveries: NonNullable<SubAgentTask['upstreamDeliveries']>;
  preparedByRunId: string;
  createdAt: string;
  grantsPermissions: false;
  grantsAcceptance: false;
}
export function installGameDependencyWaitRecords(store: Store) {
  store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS game_dependency_preparation_wait_v1
    ON records(owner,json_extract(data,'$.wait.ref'))
    WHERE kind='game-dependency-preparation-v1';`);
  for (const kind of [gameDependencyWaitKind, gameDependencyPreparationKind])
    store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_update
      BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable game dependency preparation'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_delete
      BEFORE DELETE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable game dependency preparation'); END;`);
}
function commit<T extends { protocol: string; ownerId: string }>(store: Store, value: T) {
  const sha256 = hash(value), record = { id: hash([value.protocol, value.ownerId, sha256]), sha256, ...value };
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(value.protocol, record.id, value.ownerId, JSON.stringify(record));
  must(hash(store.get(value.protocol, record.id, value.ownerId)) === hash(record), '等待或准备记录冲突');
  return record;
}
export function createGameDependencyWait(store: Store,
  value: Omit<GameDependencyWait, 'id' | 'sha256' | 'protocol' | 'taskId' | 'createdAt' | 'grantsPermissions' | 'grantsAcceptance'>) {
  return commit(store, { ...value, protocol: gameDependencyWaitKind, taskId: randomUUID(),
    createdAt: new Date().toISOString(), grantsPermissions: false as const, grantsAcceptance: false as const });
}
export function createGameDependencyPreparation(store: Store, wait: GameDependencyWait,
  snapshot: EngineSnapshot, dependencies: Pick<SubAgentTask, 'dependsOn' | 'upstreamDeliveries'>,
  preparedByRunId: string, baselineId: string) {
  return commit(store, { protocol: gameDependencyPreparationKind, ownerId: wait.ownerId,
    wait: { ref: wait.id, sha256: wait.sha256 }, taskId: wait.taskId,
    originalSourceSha256: wait.originalSourceSha256, snapshot,
    baselineId,
    dependsOn: dependencies.dependsOn, upstreamDeliveries: dependencies.upstreamDeliveries!,
    preparedByRunId, createdAt: new Date().toISOString(),
    grantsPermissions: false as const, grantsAcceptance: false as const });
}
function read<T extends { id: string; sha256: string; protocol: string; ownerId: string;
  grantsPermissions: false; grantsAcceptance: false }>(store: Pick<Store, 'get'>, owner: string, protocol: string,
  pointer: GameDependencyPointer): T {
  const record = store.get<T>(protocol, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    record.protocol === protocol && record.ownerId === owner && hash(body(record)) === record.sha256 &&
    record.id === hash([protocol, owner, record.sha256]) &&
    record.grantsPermissions === false && record.grantsAcceptance === false, '等待或准备原始记录无法认证');
  return record!;
}
export const readGameDependencyWait = (store: Pick<Store, 'get'>, owner: string, pointer: GameDependencyPointer) =>
  read<GameDependencyWait>(store, owner, gameDependencyWaitKind, pointer);
export function readGameDependencyPreparation(store: Pick<Store, 'get'>, owner: string, pointer: GameDependencyPointer) {
  const preparation = read<GameDependencyPreparation>(store, owner, gameDependencyPreparationKind, pointer);
  const wait = readGameDependencyWait(store, owner, preparation.wait);
  must(preparation.taskId === wait.taskId && preparation.originalSourceSha256 === wait.originalSourceSha256 &&
    /^[a-f0-9]{64}$/u.test(preparation.baselineId) &&
    hash(preparation.snapshot.files) === preparation.snapshot.sha256 &&
    preparation.snapshot.excludedCount === 0 && preparation.dependsOn.length > 0 &&
    preparation.snapshot.totalBytes === preparation.snapshot.files.reduce((n, f) => n + f.bytes, 0) &&
    preparation.snapshot.files.some(f => f.path === 'docs/game-contract.json' && f.sha256 === wait.contractSha256),
    '准备记录的原始等待身份或完整快照不符');
  return { preparation, wait };
}
export function assertPreparedGameTask(store: Pick<Store, 'get'>, owner: string, task: SubAgentTask) {
  must(task.dependencyPreparation, '下游缺少原始准备记录');
  const { wait, preparation } = readGameDependencyPreparation(store, owner, task.dependencyPreparation!);
  must(task.id === wait.taskId && task.orchestrationId === wait.orchestrationId &&
    task.projectId === wait.projectId && task.sessionId === wait.sessionId &&
    task.goalBinding?.goalId === wait.goalId && task.goalBinding.contractHash === wait.goalContractHash &&
    task.sourceBinding?.contractSha256 === wait.contractSha256 &&
    task.sourceBinding.sourceSha256 === preparation.snapshot.sha256 &&
    task.window === wait.window && task.role.id === wait.assignment.roleId &&
    task.objective === wait.assignment.objective && task.acceptance === wait.assignment.acceptance &&
    hash(task.writePaths) === hash(wait.assignment.writePaths) &&
    hash(task.dependsOn) === hash(preparation.dependsOn) &&
    hash(task.upstreamDeliveries) === hash(preparation.upstreamDeliveries) &&
    (task.baseSha256 === undefined || task.baseSha256 === preparation.snapshot.sha256),
    '下游任务与原等待职责或已准备依赖版本不符');
  return { preparation, wait };
}
export function dispatchTaskSourceMatches(store: Store, owner: string,
  intent: { id: string; sourceSha256?: string; contractSha256: string }, task: SubAgentTask) {
  if (!task.dependencyPreparation) return task.sourceBinding?.sourceSha256 === intent.sourceSha256 &&
    (task.baseSha256 === undefined || task.baseSha256 === intent.sourceSha256);
  try {
    const { wait } = assertPreparedGameTask(store, owner, task);
    return wait.orchestrationId === intent.id && wait.originalSourceSha256 === intent.sourceSha256 &&
      wait.contractSha256 === intent.contractSha256;
  } catch { return false; }
}
