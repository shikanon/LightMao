import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { CollaborationRole, SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { gameDependencyGraph } from './game-dependency-graph.ts';
import { gameFunctionalSlices, type GameFunctionalSlices } from './game-functional-slices.ts';
import { overlaps } from './resource-leases.ts';
import { assertPreparedGameTask } from './game-dependency-wait.ts';

export const gameFunctionalSliceContractKind = 'game-functional-slice-contract-v1';
export type GameFunctionalSliceContractPointer = { ref: string; sha256: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = (text: string) => createHash('sha256').update(text).digest('hex');
type ReadStore = Pick<Store, 'get' | 'list'>;
function must(value: unknown, message: string): asserts value {
  if (!value) throw Object.assign(Error(message), {
    code: 'GAME_FUNCTIONAL_SLICE_CONTRACT_INVALID', statusCode: 409,
  });
}
interface Binding {
  ownerId: string;
  orchestrationId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  goalContractHash: string;
  contractSha256: string;
  originalSourceSha256: string;
}
export interface GameFunctionalSliceContract extends Binding {
  id: string;
  sha256: string;
  protocol: typeof gameFunctionalSliceContractKind;
  engine: 'web' | 'godot';
  entry: string;
  roles: CollaborationRole[];
  mainPaths: string[];
  definitions: GameFunctionalSlices;
  createdAt: string;
  grantsPermissions: false;
  grantsAcceptance: false;
}
const body = (record: GameFunctionalSliceContract) => {
  const { id: _, sha256: __, ...value } = record; return value;
};
export function installGameFunctionalSliceContractRecords(store: Store) {
  store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS game_functional_slice_contract_orchestration_v1
    ON records(owner,json_extract(data,'$.orchestrationId'))
    WHERE kind='game-functional-slice-contract-v1';
    CREATE TRIGGER IF NOT EXISTS immutable_game_functional_slice_contract_update
    BEFORE UPDATE ON records WHEN OLD.kind='game-functional-slice-contract-v1'
    BEGIN SELECT RAISE(ABORT,'immutable functional slice contract'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_game_functional_slice_contract_delete
    BEFORE DELETE ON records WHEN OLD.kind='game-functional-slice-contract-v1'
    BEGIN SELECT RAISE(ABORT,'immutable functional slice contract'); END;`);
}
/** Initial host dispatch only. Exact original declarations and actual parsed
 * ownership are retained; no input, frame, PCM or progress is invented here. */
export function freezeGameFunctionalSliceContract(store: Store, input: Binding & {
  contractText: string;
  snapshot: EngineSnapshot;
  engine: 'web' | 'godot';
  entry: string;
  roles: readonly CollaborationRole[];
  mainPaths: readonly string[];
}): GameFunctionalSliceContractPointer | undefined {
  const contract = JSON.parse(input.contractText) as Record<string, unknown>;
  const definitions = gameFunctionalSlices(contract, {
    engine: input.engine, entry: input.entry, roles: input.roles,
    mainPaths: input.mainPaths,
    dependencyGraph: gameDependencyGraph(contract, input.roles, input.mainPaths),
  });
  if (definitions.coverage === 'undeclared') return;
  must(textHash(input.contractText) === input.contractSha256 &&
    input.snapshot.sha256 === input.originalSourceSha256 &&
    hash(input.snapshot.files) === input.snapshot.sha256 &&
    input.snapshot.excludedCount === 0 &&
    input.snapshot.excluded.length === 0 &&
    input.snapshot.totalBytes === input.snapshot.files.reduce((sum, file) => sum + file.bytes, 0) &&
    input.snapshot.files.some(file => file.path === 'docs/game-contract.json' &&
      file.sha256 === input.contractSha256 && file.bytes === Buffer.byteLength(input.contractText)),
  '功能切片声明缺少实际原合同和完整派工快照');
  const value = {
    protocol: gameFunctionalSliceContractKind,
    ownerId: input.ownerId, orchestrationId: input.orchestrationId,
    projectId: input.projectId, sessionId: input.sessionId, goalId: input.goalId,
    goalContractHash: input.goalContractHash, contractSha256: input.contractSha256,
    originalSourceSha256: input.originalSourceSha256,
    engine: input.engine, entry: input.entry, roles: structuredClone([...input.roles]),
    mainPaths: [...input.mainPaths], definitions,
    createdAt: new Date().toISOString(), grantsPermissions: false as const, grantsAcceptance: false as const,
  };
  // A resumed/competing dispatch must reuse its authentic original record.
  // Timestamps never authorize a replacement for changed declarations.
  const originals = store.list<GameFunctionalSliceContract>(gameFunctionalSliceContractKind, input.ownerId)
    .filter(record => record.orchestrationId === input.orchestrationId);
  must(originals.length <= 1, '原派工存在多个功能切片规范');
  if (originals.length) {
    const original = originals[0];
    readGameFunctionalSliceContract(store, input.ownerId, { ref: original.id, sha256: original.sha256 },
      input.contractText, input);
    const { createdAt: _old, ...before } = body(original);
    const { createdAt: _new, ...after } = value;
    must(hash(before) === hash(after), '不能改写原派工的功能切片声明或职责');
    return { ref: original.id, sha256: original.sha256 };
  }
  const sha256 = hash(value), id = hash([gameFunctionalSliceContractKind, input.ownerId, sha256]);
  const record = { ...value, id, sha256 };
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
    .run(gameFunctionalSliceContractKind, id, input.ownerId, JSON.stringify(record));
  readGameFunctionalSliceContract(store, input.ownerId, { ref: id, sha256 }, input.contractText, input);
  return { ref: id, sha256 };
}
/** Pure original-record reader. It does not install triggers, amend a task,
 * authorize recovery, release dependency waiting or establish current quality. */
export function readGameFunctionalSliceContractRecord(store: ReadStore, owner: string,
  pointer: GameFunctionalSliceContractPointer, expected: Binding) {
  const record = store.get<GameFunctionalSliceContract>(gameFunctionalSliceContractKind, pointer.ref, owner);
  must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
    record.protocol === gameFunctionalSliceContractKind && record.ownerId === owner &&
    hash(body(record)) === record.sha256 &&
    record.id === hash([gameFunctionalSliceContractKind, owner, record.sha256]) &&
    record.grantsPermissions === false && record.grantsAcceptance === false,
  '原功能切片规范无法认证');
  for (const key of ['ownerId', 'orchestrationId', 'projectId', 'sessionId', 'goalId',
    'goalContractHash', 'contractSha256', 'originalSourceSha256'] as const)
    must(record[key] === expected[key], '功能切片规范与原派工身份或版本不符：' + key);
  return record;
}
export function readGameFunctionalSliceContract(store: ReadStore, owner: string,
  pointer: GameFunctionalSliceContractPointer, contractText: string, expected: Binding) {
  const record = readGameFunctionalSliceContractRecord(store, owner, pointer, expected);
  must(textHash(contractText) === record.contractSha256, '原功能切片合同字节已变化');
  const contract = JSON.parse(contractText) as Record<string, unknown>;
  const definitions = gameFunctionalSlices(contract, {
    engine: record.engine, entry: record.entry, roles: record.roles, mainPaths: record.mainPaths,
    dependencyGraph: gameDependencyGraph(contract, record.roles, record.mainPaths),
  });
  must(definitions.coverage === 'declared-only' && hash(definitions) === hash(record.definitions),
    '完整原切片声明、模块owner或事件接口版本不符');
  return record;
}
/** Match the immutable original dispatch, including the original pre-upstream
 * snapshot for a host-prepared consumer. New consumer bytes stay separate. */
export function originalGameFunctionalSliceContract(store: ReadStore, owner: string,
  task: SubAgentTask, contractText: string) {
  if (!task.orchestrationId) return;
  const records = store.list<GameFunctionalSliceContract>(gameFunctionalSliceContractKind, owner)
    .filter(record => record.orchestrationId === task.orchestrationId);
  if (!records.length) return; // Legacy dispatches are never silently upgraded.
  must(records.length === 1 && task.goalBinding && task.sourceBinding,
    '任务缺少唯一原切片规范或原Goal/源码绑定');
  const originalSourceSha256 = task.dependencyPreparation
    ? assertPreparedGameTask(store, owner, task).wait.originalSourceSha256
    : task.sourceBinding.sourceSha256;
  const record = readGameFunctionalSliceContract(store, owner,
    { ref: records[0].id, sha256: records[0].sha256 }, contractText, {
      ownerId: owner, orchestrationId: task.orchestrationId, projectId: task.projectId,
      sessionId: task.sessionId, goalId: task.goalBinding.goalId,
      goalContractHash: task.goalBinding.contractHash,
      contractSha256: task.sourceBinding.contractSha256, originalSourceSha256,
    });
  const role = record.roles.find(role => role.id === task.role.id);
  must(role && task.writePaths.every(path => role.writePaths.includes(path)),
    '任务职责不能扩展原切片派工的角色范围');
  return record;
}
export function gameFunctionalSliceRequirements(record: GameFunctionalSliceContract,
  writePaths?: readonly string[]) {
  const relevant = record.definitions.slices.filter(slice => !writePaths ||
    slice.modules.some(module => module.paths.some(path => writePaths.some(scope => overlaps(path, scope)))));
  return {
    protocol: 'lightmao-game-functional-slice-requirements-v1' as const,
    originalContract: { ref: record.id, sha256: record.sha256,
      contractSha256: record.contractSha256, sourceSha256: record.originalSourceSha256 },
    scope: writePaths ? 'role-related-original-declarations' : 'complete-original-declarations',
    slices: relevant.map(slice => ({
      id: slice.declaration.id, sha256: slice.sha256, field: 'functional-slice:' + slice.declaration.id,
      moduleIds: slice.modules.map(module => module.id), eventIds: slice.events.map(event => event.id),
      integrationPaths: slice.declaration.integrationPaths,
      checks: slice.declaration.checks.map(check => ({
        id: check.id, kind: check.kind, inputIds: check.inputIds, status: 'unknown' as const,
        reason: 'no-authenticated-integrated-input-state-pixels-pcm-observation',
      })),
      unknowns: slice.declaration.unknowns,
    })),
    wholeGameVerified: false as const, grantsPermissions: false as const, grantsAcceptance: false as const,
  };
}
