import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, CloudBootstrap, PlaytestJob, Project, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { goalEnvironmentProjection } from './goal-observer.ts';
import { readGoalContractLineage } from './goal-contract-lineage.ts';
import {
  gameFunctionalSliceContractKind, originalGameFunctionalSliceContract,
  readGameFunctionalSliceContract, type GameFunctionalSliceContract,
} from './game-functional-slice-contract.ts';
import { readConsumedDependencies, readIntegratedDelivery } from './subagent-dependency-delivery.ts';
import { assertPreparedGameTask } from './game-dependency-wait.ts';
import { subagentAssignmentIdentity } from './subagent-assignment-identity.ts';
import { readGoalTaskApplicability } from './goal-task-constraint-boundary.ts';
import type { PlaytestExecutionContext } from './playtest-execution-boundary.ts';
import { readGamePlaytestSourceGenerations } from './game-playtest-source-generations.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
const textHash = (text: string) => createHash('sha256').update(text).digest('hex');
function must(v: unknown, reason: string): asserts v {
  if (!v) throw Object.assign(Error(reason), { code: 'GAME_PLAYTEST_HOST_CONTEXT_INVALID', statusCode: 409 });
}
/** Prospective host read; it neither creates dispatch/dependency records nor
 * substitutes the parent Goal's identity for a private execution project. */
export function gamePlaytestExecutionContext(input: {
  store: Pick<Store, 'get' | 'list'>; owner: string; projectId: string; sessionId: string; runId: string;
  goalId: string; task?: SubAgentTask; backend: string; hostRuntimeVersion: string;
  readProject: () => Promise<Project>;
  readBootstrap: () => Promise<CloudBootstrap>;
  readContract: () => Promise<string>;
}) {
  const read = async (source: Readonly<EngineSnapshot>, originalJob?: Readonly<PlaytestJob>) => {
    const { store, owner } = input;
    const project = await input.readProject();
    must(project.id === input.projectId, '实际执行工程身份已变化');
    const environment = goalEnvironmentProjection(await input.readBootstrap(),
      input.backend, project.revision ?? 0, input.hostRuntimeVersion);
    const executionRunId = originalJob?.runId ?? input.runId;
    if (originalJob) {
      const savedJob = store.get<PlaytestJob>('playtest', originalJob.id, owner);
      must(savedJob && savedJob.projectId === input.projectId && savedJob.sessionId === input.sessionId &&
        savedJob.runId === executionRunId && savedJob.sourceSha256 === source.sha256 &&
        originalJob.projectId === savedJob.projectId && originalJob.sessionId === savedJob.sessionId &&
        originalJob.runId === savedJob.runId && originalJob.sourceSha256 === savedJob.sourceSha256,
      '原试玩不是同一实际工程、会话、轮次或完整源码');
    }
    const contractText = await input.readContract();
    must(source.files.some(file => file.path === 'docs/game-contract.json' &&
      file.sha256 === textHash(contractText) && file.bytes === Buffer.byteLength(contractText)),
    '实际执行快照缺少相同完整游戏合同');
    // Collect asynchronous physical inputs first. Ordinary Main checkpoints
    // may advance the complete Goal during those reads; authenticate the
    // actual current record in the following synchronous host checks.
    const goal = store.get<AgentGoal>('agent-goal', input.goalId, owner);
    // An already running Child remains bound while Main's supervisor reviews
    // a continuing Goal. This pure read grants no launch/recovery authority;
    // the actual private assignment, attempt and stop fences follow below.
    must(goal?.contractHash && (goal.status === 'active' ||
      !!input.task && goal.status === 'reviewing' && goal.runtime?.action === 'continue'),
    '缺少实际活动Goal规范');
    const selected = store.list<GameFunctionalSliceContract>(gameFunctionalSliceContractKind, owner)
      .filter(record => record.goalId === goal.id && record.projectId === goal.projectId &&
        record.sessionId === goal.sessionId &&
        (!input.task || record.orchestrationId === input.task.orchestrationId));
    const declared = JSON.parse(contractText).functionalSlices;
    must(!Array.isArray(declared) || !declared.length || selected.length > 0,
      '已声明切片缺少实际原派工记录；不能补造历史执行绑定');
    let task: SubAgentTask | undefined;
    if (input.task) {
      must(executionRunId === input.runId, '子任务原试玩不属于相同实际执行尝试');
      task = store.get<SubAgentTask>('subagent-task', input.task.id, owner);
      must(task && hash(subagentAssignmentIdentity(task)) === hash(subagentAssignmentIdentity(input.task)) &&
        task.projectId === goal.projectId && task.sessionId === goal.sessionId &&
        task.id === project.id && task.id === input.sessionId &&
        !!task.runtimeAttempt?.id && task.runtimeAttempt.id === input.runId &&
        task.goalBinding?.goalId === goal.id &&
        task.status === 'running' && !task.userStop && task.cancellation?.origin !== 'user' &&
        !store.get('subagent-user-stop', task.id, owner), '原任务身份、尝试或停止状态已变化');
      must(['original', 'acknowledged'].includes(readGoalTaskApplicability(store, owner, task, goal).state),
        '当前规范不能认证原任务适用性');
    } else {
      must(goal.projectId === input.projectId && goal.sessionId === input.sessionId &&
        goal.currentRunId === input.runId, 'Main执行不是实际当前Goal轮次');
      const caller = store.get<Run>('run', input.runId, owner);
      must(caller?.status === 'running' && caller.goalId === goal.id &&
        caller.projectId === input.projectId && caller.sessionId === input.sessionId,
      '执行检查缺少同Goal、工程和会话的实际当前Main');
      if (executionRunId !== input.runId) {
        const original = store.get<Run>('run', executionRunId!, owner);
        must(original?.status === 'completed' && original.goalId === goal.id &&
          original.projectId === input.projectId && original.sessionId === input.sessionId,
        '跨轮只读检查缺少同Goal实际当前Main和已完成原Main');
      }
    }
    const mainGenerations = !task && selected.length
      ? readGamePlaytestSourceGenerations(store, owner, goal, selected, contractText, source) : undefined;
    const slices = mainGenerations?.slices ?? selected.map(original => {
      const record = task
        ? originalGameFunctionalSliceContract(store, owner, task, contractText)
        : readGameFunctionalSliceContract(store, owner, { ref: original.id, sha256: original.sha256 },
          contractText, {
            ownerId: owner, orchestrationId: original.orchestrationId, projectId: goal.projectId,
            sessionId: goal.sessionId, goalId: goal.id, goalContractHash: original.goalContractHash,
            contractSha256: textHash(contractText), originalSourceSha256: original.originalSourceSha256,
          });
      must(record && record.id === original.id, '缺少相同原派工切片规范');
      const lineage = readGoalContractLineage(store, owner, {
        goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
        originalHash: record.goalContractHash, currentHash: goal.contractHash!,
      });
      const dependencies = task ? [] : record.roles.filter(role =>
        record.definitions.slices.some(slice => slice.modules.some(module => module.owner === role.id)))
        .map(role => {
          const producers = store.list<SubAgentTask>('subagent-task', owner).filter(value =>
            value.orchestrationId === record.orchestrationId && value.role.id === role.id &&
            value.projectId === goal.projectId && value.sessionId === goal.sessionId);
          must(producers.length === 1 && producers[0].status === 'merged',
            '切片职责缺少唯一实际已集成交付');
          const producer = producers[0], delivery = readIntegratedDelivery(store, owner, producer);
          must(delivery.files.every(file => source.files.some(current =>
            current.path === file.path && current.sha256 === file.sha256 && current.bytes === file.bytes)),
          '原切片交付不在实际完整执行源码中');
          return { assignment: subagentAssignmentIdentity(producer), delivery,
            ...(producer.dependsOn.length ? { consumption: readConsumedDependencies(store, owner, producer) } : {}) };
        });
      return { record, lineage, dependencies };
    });
    // Undeclared slices still have the full normative Goal, but no synthesized
    // slice or delivery certificate.
    const lineage = readGoalContractLineage(store, owner, {
      goalId: goal.id, projectId: goal.projectId, sessionId: goal.sessionId,
      originalHash: task?.goalBinding?.contractHash ?? goal.contractHash,
      currentHash: goal.contractHash,
    });
    return {
      protocol: 'game-playtest-host-context-v1',
      execution: { ownerId: owner, projectId: project.id, sessionId: input.sessionId, runId: executionRunId,
        projectRevision: project.revision, engine: project.engine },
      environment, environmentSha256: hash(environment), lineage, contractText,
      sliceCoverage: selected.length ? 'original-declarations' : 'undeclared',
      slices,
      ...(mainGenerations ? { sliceHistory: mainGenerations.sliceHistory } : {}),
      ...(task ? { task: subagentAssignmentIdentity(task),
        ...(task.dependencyPreparation ? { preparation: assertPreparedGameTask(store, owner, task) } : {}),
        ...(task.dependsOn.length ? { consumption: readConsumedDependencies(store, owner, task) } : {}) } : {}),
      grantsPermissions: false, grantsAcceptance: false, wholeGameVerified: false,
    };
  };
  const context = {
    read: (source: Readonly<EngineSnapshot>) => read(source),
    forOriginalExecution: (job: Readonly<PlaytestJob>) => ({
      read: (source: Readonly<EngineSnapshot>) => read(source, job),
    }),
  };
  return context satisfies PlaytestExecutionContext;
}
export type GamePlaytestHostContext = Awaited<ReturnType<
  ReturnType<typeof gamePlaytestExecutionContext>['read']>>;
