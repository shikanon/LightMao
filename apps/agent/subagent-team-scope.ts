import type { Store } from '../../packages/shared/store.ts';
import type { Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';

type CollaborationScope = Pick<Run, 'sessionId' | 'projectId' | 'expertTeamId'>;

/** A task cannot be reclassified by a later change to the conversation's
 * selected team. Pre-scope records may be resolved only from the original
 * parent. A missing legacy scope cannot match an explicit general run (null). */
export function subagentInScope(
  store: Store,
  owner: string,
  task: SubAgentTask,
  scope: CollaborationScope | undefined,
) {
  if (scope && (task.projectId !== scope.projectId || task.sessionId !== scope.sessionId))
    return false;
  if (task.expertTeamId !== undefined) return task.expertTeamId === scope?.expertTeamId;
  const parent = store.get<Run>('run', task.parentRunId, owner);
  if (
    parent &&
    (parent.id !== task.parentRunId ||
      parent.sessionId !== task.sessionId ||
      parent.projectId !== task.projectId)
  )
    return false;
  return parent?.expertTeamId === scope?.expertTeamId;
}
