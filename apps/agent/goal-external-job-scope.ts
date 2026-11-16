import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, GenerationJob, Run } from '../../packages/shared/types.ts';
import type { PerceptionJob } from '../../packages/shared/perception.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { HostPendingExternal } from './subagent-external-scope.ts';
import {
  SUBAGENT_ATTEMPT_KIND,
  subagentExecutionRuns,
  type SubagentExecutionAttempt,
} from './subagent-recovery.ts';
import { readGoalContractLineage } from './goal-contract-lineage.ts';

type ReadStore = Pick<Store, 'get'> & Partial<Pick<Store, 'list'>>;
export interface GoalExternalJobsInput {
  store: ReadStore;
  ownerId: string;
  goalId: string;
  projectId: string;
  sessionId: string;
  /** Already authenticated current-Goal Main and child execution namespaces. */
  runIds: ReadonlySet<string>;
  generations: readonly GenerationJob[];
  perception: readonly PerceptionJob[];
}
export type GoalExternalJob = HostPendingExternal & {
  goalScope: 'current' | 'ambiguous';
  goalScopeReason: string;
};
type Actor = { goalId: string; projectId: string; sessions: ReadonlySet<string>; taskId?: string };
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 256 &&
  !/[\u0000-\u001f\u007f]/u.test(value);

/** Select only with positive host provenance. A missing executor/list entry is
 * uncertainty, never proof of another Goal, non-submission or settled fees.
 * Input jobs must come from this owner's authenticated backend facade.
 */
export function goalExternalJobs(input: GoalExternalJobsInput): GoalExternalJob[] {
  const { store, ownerId, goalId, projectId, sessionId, runIds } = input;
  const goal = store.get<AgentGoal>('agent-goal', goalId, ownerId);
  if (!goal || goal.id !== goalId || goal.projectId !== projectId || goal.sessionId !== sessionId)
    throw Error('External job facade does not match the owned Goal scope');

  const reads = new Map<string, unknown>();
  const read = <T>(kind: string, key: string): T | undefined => {
    const cacheKey = kind + '\0' + key;
    if (!reads.has(cacheKey)) reads.set(cacheKey, store.get<T>(kind, key, ownerId));
    return reads.get(cacheKey) as T | undefined;
  };
  reads.set('agent-goal\0' + goalId, goal);
  const parentMatches = (key: string | undefined, task: SubAgentTask) => {
    if (!id(key)) return false;
    const parent = read<Run>('run', key);
    return (
      parent?.id === key &&
      parent.workMode === 'goal' &&
      parent.goalId === task.goalBinding?.goalId &&
      parent.projectId === task.projectId &&
      parent.sessionId === task.sessionId
    );
  };
  const actor = (executor: string): Actor | undefined => {
    const run = read<Run>('run', executor);
    if (run?.id === executor && run.workMode === 'goal' && id(run.goalId)) {
      const registeredGoal = read<AgentGoal>('agent-goal', run.goalId);
      if (
        registeredGoal?.id === run.goalId &&
        registeredGoal.projectId === run.projectId &&
        registeredGoal.sessionId === run.sessionId
      )
        return { goalId: run.goalId, projectId: run.projectId, sessions: new Set([run.sessionId]) };
    }
    const attempt = read<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, executor);
    const taskId = attempt?.taskId ?? executor;
    const task = read<SubAgentTask & { ownerId?: string }>('subagent-task', taskId);
    if (
      !task ||
      task.id !== taskId ||
      (task.ownerId !== undefined && task.ownerId !== ownerId) ||
      !task.goalBinding ||
      !parentMatches(task.parentRunId, task) ||
      (task.activeParentRunId && !parentMatches(task.activeParentRunId, task))
    )
      return;
    const registeredGoal = read<AgentGoal>('agent-goal', task.goalBinding.goalId);
    if (
      !registeredGoal ||
      registeredGoal.id !== task.goalBinding.goalId ||
      registeredGoal.projectId !== task.projectId ||
      registeredGoal.sessionId !== task.sessionId ||
      !registeredGoal.contractHash
    )
      return;
    if (registeredGoal.contractHash !== task.goalBinding.contractHash) {
      if (!store.list) return;
      try {
        readGoalContractLineage({ get: store.get.bind(store), list: store.list.bind(store) }, ownerId, {
          goalId: task.goalBinding.goalId, projectId: task.projectId, sessionId: task.sessionId,
          originalHash: task.goalBinding.contractHash, currentHash: registeredGoal.contractHash,
        });
      } catch { return; }
    }
    // The existing verifier can operate on exactly the candidate/current records;
    // never use its default owner-wide attempt list on this request path.
    const attempts = new Map<string, SubagentExecutionAttempt>();
    for (const key of new Set([executor, task.runtimeAttempt?.id].filter(id))) {
      const value = read<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, key);
      if (value) {
        if (
          value.id !== key ||
          value.taskId !== task.id ||
          !parentMatches(value.attempt?.parentRunId, task)
        )
          return;
        attempts.set(key, value);
      }
    }
    try {
      const executions = subagentExecutionRuns(
        {
          get: <T>(kind: string, key: string) => read<T>(kind, key),
          list: <T>(kind: string) =>
            kind === SUBAGENT_ATTEMPT_KIND ? ([...attempts.values()] as T[]) : [],
        },
        ownerId,
        task,
      );
      if (!executions.has(executor)) return;
    } catch {
      return;
    }
    if (
      run &&
      (run.id !== executor ||
        run.goalId !== task.goalBinding.goalId ||
        run.projectId !== task.projectId ||
        ![task.id, task.sessionId].includes(run.sessionId))
    )
      return;
    return {
      goalId: task.goalBinding.goalId,
      projectId: task.projectId,
      taskId: task.id,
      sessions: new Set([task.id, task.sessionId]),
    };
  };

  const output: GoalExternalJob[] = [];
  for (const [family, jobs] of [
    ['authenticated-generation', input.generations],
    ['authenticated-perception', input.perception],
  ] as const)
    for (const original of jobs) {
      const job = { ...original } as unknown as Record<string, unknown>;
      // Host annotations cannot be supplied by a backend row or forged tool data.
      for (const field of [
        'originClass',
        'hostAuthenticatedOwnerId',
        'source',
        'intentId',
        'origin',
        'jobId',
      ])
        delete job[field];
      const authenticated = job.ownerId === undefined || job.ownerId === ownerId;
      const append = (scope: GoalExternalJob['goalScope'], reason: string) =>
        output.push({
          ...job,
          goalScope: scope,
          goalScopeReason: reason,
          ...(authenticated ? { originClass: family, hostAuthenticatedOwnerId: ownerId } : {}),
        } as GoalExternalJob);
      if (!authenticated) {
        append('ambiguous', 'backend_owner_mismatch');
        continue;
      }
      if (id(job.projectId) && job.projectId !== projectId) continue;
      if (!id(job.projectId)) {
        append('ambiguous', 'project_missing');
        continue;
      }
      let executor = job.runId;
      if (family === 'authenticated-generation') {
        const colon = typeof job.requestId === 'string' ? job.requestId.indexOf(':') : -1;
        const prefix =
          colon > 0 && colon < String(job.requestId).length - 1
            ? String(job.requestId).slice(0, colon)
            : undefined;
        if (!id(prefix)) {
          append('ambiguous', 'generation_namespace_missing');
          continue;
        }
        if (executor !== undefined && executor !== prefix) {
          append('ambiguous', 'generation_run_conflict');
          continue;
        }
        executor = prefix;
      }
      if (!id(executor)) {
        append('ambiguous', 'executor_missing');
        continue;
      }
      const registered = actor(executor);
      if (!registered) {
        append('ambiguous', 'executor_not_verified');
        continue;
      }
      if (
        registered.projectId !== projectId ||
        (job.sessionId !== undefined && !registered.sessions.has(String(job.sessionId))) ||
        (job.goalId !== undefined && job.goalId !== registered.goalId) ||
        (job.taskId !== undefined && job.taskId !== registered.taskId)
      ) {
        append('ambiguous', 'executor_scope_conflict');
        continue;
      }
      if (registered.goalId !== goalId) {
        if (runIds.has(executor)) append('ambiguous', 'host_run_set_conflict');
        // Only this positive registered foreign-Goal proof excludes an executor.
        continue;
      }
      append(
        runIds.has(executor) ? 'current' : 'ambiguous',
        runIds.has(executor) ? 'registered_current_goal_executor' : 'executor_not_in_host_scope',
      );
    }
  return output;
}
