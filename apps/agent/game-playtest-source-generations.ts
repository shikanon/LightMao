import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import {
  readGameFunctionalSliceContractRecord, readGameFunctionalSliceContract,
  type GameFunctionalSliceContract, type GameFunctionalSliceContractPointer,
} from './game-functional-slice-contract.ts';
import { assertPreparedGameTask, readGameDependencyWait, type GameDependencyPointer } from './game-dependency-wait.ts';
import { readIntegratedDelivery, readConsumedDependencies, assertUpstreamSnapshot } from './subagent-dependency-delivery.ts';
import { readGoalContractLineage } from './goal-contract-lineage.ts';
import { readGoalTaskApplicability } from './goal-task-constraint-boundary.ts';
import { readGameContractMigration } from './game-contract-migration.ts';
import { assertSubagentSubmittedSource } from './subagent-source-submission.ts';
import { subagentAssignmentIdentity } from './subagent-assignment-identity.ts';

type ReadStore = Pick<Store, 'get' | 'list'>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function must(value: unknown, message: string): asserts value {
  if (!value) throw Object.assign(Error(message), { code: 'GAME_PLAYTEST_HOST_CONTEXT_INVALID', statusCode: 409 });
}
interface Dispatch {
  id: string; ownerId?: string; version: number; projectId: string; sessionId: string;
  goalId: string; goalContractHash: string; contractSha256: string; sourceSha256?: string;
  parentRunId: string; taskIds: string[]; taskRoles?: string[]; historicalIntentId?: string;
  deliveryKey?: string; functionalSliceContract?: GameFunctionalSliceContractPointer;
  dependencyWaits?: GameDependencyPointer[];
}
function snapshot(source: EngineSnapshot) {
  must(source && hash(source.files) === source.sha256 &&
    new Set(source.files.map(file => file.path)).size === source.files.length &&
    source.excludedCount === 0 && source.excluded.length === 0 &&
    source.totalBytes === source.files.reduce((sum, file) => sum + file.bytes, 0),
  '源码代际缺少完整原基线');
  return source;
}
const contains = (source: EngineSnapshot, files: EngineSnapshot['files']) => files.every(file =>
  source.files.some(current => current.path === file.path &&
    current.sha256 === file.sha256 && current.bytes === file.bytes));

/** Pure host read of original dispatches and actual source ancestry. A contract
 * hash or timestamp cannot choose a source generation or replace a contributor. */
export function readGamePlaytestSourceGenerations(store: ReadStore, owner: string, goal: AgentGoal,
  originals: GameFunctionalSliceContract[], contractText: string, source: EngineSnapshot) {
  snapshot(source);
  const initialId = hash(['game-collaboration-v1', owner, goal.projectId, goal.sessionId, goal.id]);
  const initial = store.get<Dispatch>('game-collaboration-dispatch', initialId, owner);
  const allTasks = store.list<SubAgentTask>('subagent-task', owner);
  const generations = originals.map(original => {
    const dispatch = store.get<Dispatch>('game-collaboration-dispatch', original.orchestrationId, owner) ??
      store.get<Dispatch>('game-collaboration-remaining-dispatch', original.orchestrationId, owner);
    must(dispatch && dispatch.ownerId === owner && dispatch.version === 1 &&
      dispatch.projectId === goal.projectId && dispatch.sessionId === goal.sessionId &&
      dispatch.goalId === goal.id && dispatch.functionalSliceContract?.ref === original.id &&
      dispatch.functionalSliceContract.sha256 === original.sha256 &&
      (dispatch.id === initialId || initial && dispatch.historicalIntentId === initial.id &&
        dispatch.id === hash(['game-collaboration-remaining-v1', owner, goal.projectId,
          goal.sessionId, goal.id, dispatch.goalContractHash, dispatch.deliveryKey])),
    '切片规范缺少真实原派工指针或初始派工谱系');
    const record = readGameFunctionalSliceContractRecord(store, owner, dispatch.functionalSliceContract, {
      ownerId: owner, orchestrationId: dispatch.id, projectId: dispatch.projectId,
      sessionId: dispatch.sessionId, goalId: dispatch.goalId,
      goalContractHash: dispatch.goalContractHash, contractSha256: dispatch.contractSha256,
      originalSourceSha256: dispatch.sourceSha256!,
    });
    const tasks = allTasks.filter(task => task.orchestrationId === dispatch.id);
    must(Array.isArray(dispatch.taskIds) && new Set(dispatch.taskIds).size === dispatch.taskIds.length &&
      tasks.every(task => dispatch.taskIds.includes(task.id)) &&
      dispatch.taskIds.every(id => tasks.some(task => task.id === id)),
    '原派工任务目录缺失或存在未绑定任务');
    const waits = (dispatch.dependencyWaits ?? []).map(pointer => {
      const wait = readGameDependencyWait(store, owner, pointer);
      must(wait.orchestrationId === dispatch.id && wait.projectId === goal.projectId &&
        wait.sessionId === goal.sessionId && wait.goalId === goal.id &&
        wait.goalContractHash === record.goalContractHash &&
        wait.contractSha256 === record.contractSha256 &&
        wait.originalSourceSha256 === record.originalSourceSha256 &&
        wait.parentRunId === dispatch.parentRunId, '原等待任务与派工绑定不符');
      return wait;
    });
    const roles = [...tasks.map(task => task.role.id),
      ...waits.filter(wait => !tasks.some(task => task.id === wait.taskId)).map(wait => wait.assignment.roleId)];
    must(new Set(roles).size === roles.length && roles.every(id => record.roles.some(role => role.id === id)) &&
      (!dispatch.taskRoles || hash([...dispatch.taskRoles].sort()) === hash([...roles].sort())),
    '原派工实际角色目录缺失、重复或超出完整冻结职责');
    for (const task of tasks) {
      const prepared = task.dependencyPreparation ? assertPreparedGameTask(store, owner, task) : undefined;
      const role = record.roles.find(role => role.id === task.role.id);
      must(task.projectId === goal.projectId && task.sessionId === goal.sessionId &&
        task.goalBinding?.goalId === goal.id && task.goalBinding.contractHash === record.goalContractHash &&
        task.sourceBinding?.contractSha256 === record.contractSha256 && role &&
        task.writePaths.every(path => role.writePaths.includes(path)) &&
        (prepared ? prepared.wait.originalSourceSha256 === record.originalSourceSha256 &&
          prepared.wait.parentRunId === dispatch.parentRunId &&
          task.parentRunId === prepared.preparation.preparedByRunId &&
          waits.some(wait => wait.id === prepared.wait.id)
          : task.sourceBinding.sourceSha256 === record.originalSourceSha256 &&
            task.parentRunId === dispatch.parentRunId),
      '源码贡献任务不属于原派工职责、基线或父运行');
    }
    const deliveries = tasks.filter(task => task.status === 'merged').map(task => ({
      task, delivery: readIntegratedDelivery(store, owner, task),
      ...(task.dependsOn.length ? { consumption: readConsumedDependencies(store, owner, task) } : {}),
    }));
    // Most dispatches have an immediate producer. Prepared-only dispatches
    // retain their original baseline by reversing only authenticated same-
    // dispatch upstream checkpoints in their complete consumed snapshot.
    const baselines = tasks.flatMap(task => {
      const base = store.get<{ snapshot: EngineSnapshot }>('subagent-base', task.id, owner)?.snapshot;
      if (!base) return [];
      snapshot(base);
      must(base.sha256 === task.sourceBinding?.sourceSha256 && base.sha256 === task.baseSha256,
        '原任务完整基线与绑定不符');
      if (base.sha256 === record.originalSourceSha256) return [base];
      if (!task.dependencyPreparation) return [];
      const files = new Map(base.files.map(file => [file.path, file]));
      const pending = [...task.dependsOn], visited = new Set<string>();
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const parent = tasks.find(value => value.id === id);
        if (!parent) continue; // Earlier generations are already original input.
        const delivery = readIntegratedDelivery(store, owner, parent);
        const point = store.get<{ files: Array<{ path: string; before: string | null }> }>(
          'shared-checkpoint', delivery.checkpointId, owner)!;
        for (const file of delivery.files) {
          must(files.get(file.path)?.sha256 === file.sha256 && files.get(file.path)?.bytes === file.bytes,
            '准备基线缺少同派工实际上游交付');
          const before = point.files.find(value => value.path === file.path)!.before;
          if (before === null) files.delete(file.path);
          else files.set(file.path, { path: file.path, bytes: Buffer.byteLength(before),
            sha256: createHash('sha256').update(before).digest('hex') });
        }
        pending.push(...parent.dependsOn);
      }
      const originalFiles = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const restored = { files: originalFiles, sha256: hash(originalFiles),
        totalBytes: originalFiles.reduce((sum, file) => sum + file.bytes, 0), excluded: [], excludedCount: 0 };
      return restored.sha256 === record.originalSourceSha256 ? [restored] : [];
    });
    must(!baselines.length || baselines.every(base => base.sha256 === baselines[0].sha256 &&
      hash(base.files) === hash(baselines[0].files)),
      '同派工原基线不一致');
    const lineage = readGoalContractLineage(store, owner, {
      goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
      originalHash: record.goalContractHash, currentHash: goal.contractHash!,
    });
    return { record, lineage, dispatch, tasks, deliveries, baseline: baselines[0] };
  });
  const parents = new Map(generations.map(next => [next.record.id, generations.filter(prior =>
    prior !== next && next.baseline && prior.deliveries.length &&
    contains(next.baseline, prior.deliveries.flatMap(value => value.delivery.files)) &&
    prior.deliveries.some(value => value.delivery.files.some(file =>
      file.sha256 !== file.beforeSha256))).map(prior => prior.record.id)]));
  function ancestors(id: string, active = new Set<string>(), done = new Set<string>()): Set<string> {
    must(!active.has(id), '源码代际存在循环或不可区分的交付');
    if (done.has(id)) return done;
    active.add(id);
    for (const parent of parents.get(id) ?? []) {
      ancestors(parent, active, done); done.add(parent);
    }
    active.delete(id);
    return done;
  }
  const ancestry = new Map(generations.map(value => [value.record.id, ancestors(value.record.id)]));
  const currentHash = createHash('sha256').update(contractText).digest('hex');
  const candidates = generations.filter(value => value.record.contractSha256 === currentHash);
  const newest = candidates.filter(value => !candidates.some(other =>
    other !== value && ancestry.get(other.record.id)!.has(value.record.id)));
  must(newest.length === 1, '当前声明缺少唯一可认证的源码代际，不能按时间或合同哈希选择');
  const selected = newest[0];
  must(selected.baseline, '当前派工缺少完整原源码基线');
  readGameFunctionalSliceContract(store, owner, { ref: selected.record.id, sha256: selected.record.sha256 },
    contractText, selected.record);
  const modules = [...new Map(selected.record.definitions.slices.flatMap(slice =>
    slice.modules).map(module => [module.id, module])).values()];
  const contributors = new Map<string, typeof selected.deliveries[number]>();
  for (const module of modules) {
    must(module.paths.every(path => source.files.some(file => file.path === path)), '实际源码缺少完整切片模块');
    if (module.owner === 'main') continue;
    const assigned = selected.tasks.find(task => task.role.id === module.owner);
    let producer = assigned && selected.deliveries.find(value => value.task.id === assigned.id);
    if (assigned) must(producer, '当前代际已派职责缺少实际集成交付，不能用旧交付代替');
    else {
      must(!(selected.dispatch.taskRoles ?? []).includes(module.owner),
        '当前代际职责仍在等待实际交付');
      const inherited = generations.filter(value => ancestry.get(selected.record.id)!.has(value.record.id))
        .flatMap(value => value.deliveries.filter(delivery => delivery.task.role.id === module.owner &&
          value.record.definitions.slices.some(slice => slice.modules.some(prior =>
            prior.id === module.id && prior.sha256 === module.sha256 && hash(prior.paths) === hash(module.paths))) &&
          contains(selected.baseline!, delivery.delivery.files) && contains(source, delivery.delivery.files))
          .map(delivery => ({ generation: value, delivery })));
      const maximal = inherited.filter(value => !inherited.some(other => other !== value &&
        ancestry.get(other.generation.record.id)!.has(value.generation.record.id)));
      must(maximal.length === 1, '未重派模块缺少唯一实际基线继承来源');
      producer = maximal[0].delivery;
    }
    const submission = assertSubagentSubmittedSource(store, owner, producer!.task);
    must(contains(source, producer!.delivery.files) && module.paths.every(path =>
      (submission?.files ?? producer!.delivery.files).some(file =>
        file.path === path && contains(source, [file]))), '模块完整源码或实际角色交付已变化');
    const applicability = readGoalTaskApplicability(store, owner, producer!.task, goal, source);
    must(['original', 'acknowledged'].includes(applicability.state), '模块交付缺少当前完整Goal适用性');
    if (producer!.task.sourceBinding!.contractSha256 !== currentHash)
      must(readGameContractMigration(store, owner, producer!.task, currentHash, source),
        '继承模块缺少当前完整源码的兼容合同证据');
    if (producer!.task.dependsOn.length) assertUpstreamSnapshot(store, owner, producer!.task, source);
    contributors.set(producer!.task.id, producer!);
  }
  const dependencies = [...contributors.values()].map(value => ({
    assignment: subagentAssignmentIdentity(value.task), delivery: value.delivery,
    ...(value.consumption ? { consumption: value.consumption } : {}),
  }));
  return {
    slices: [{ record: selected.record, lineage: selected.lineage, dependencies }],
    sliceHistory: generations.map(value => ({
      record: value.record, lineage: value.lineage,
      dispatch: { id: value.dispatch.id, parentRunId: value.dispatch.parentRunId,
        ...(value.dispatch.historicalIntentId ? { historicalIntentId: value.dispatch.historicalIntentId } : {}),
        taskIds: value.dispatch.taskIds, taskRoles: value.dispatch.taskRoles ?? value.record.roles.map(role => role.id) },
      ...(value.baseline ? { baseline: value.baseline } : {}),
      sourceAncestors: [...ancestry.get(value.record.id)!].sort(),
      assignments: value.tasks.map(subagentAssignmentIdentity),
      deliveries: value.deliveries.map(value => ({ assignment: subagentAssignmentIdentity(value.task),
        delivery: value.delivery, ...(value.consumption ? { consumption: value.consumption } : {}) })),
      referenceOnly: true, grantsPermissions: false, grantsAcceptance: false,
    })),
  };
}
