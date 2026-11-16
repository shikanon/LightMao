import type { AgentGoal } from '../../packages/shared/types.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { CollaborationService } from './collaboration.ts';
import type { SubagentChangesService } from './subagent-changes.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import { preparationRecord, type MainPreparationRecord } from './main-request-preparation.ts';

/** Preserve the original two-delivery request boundary; record excluded work
 * without reading or mutating those tasks. Worker reports remain untrusted. */
export async function prepareMainSourceDeliveries(o: {
  store: Store;
  service: Pick<CollaborationService, 'get' | 'taskSettlement' | 'sourceDeliveryContext'> &
    Partial<Pick<CollaborationService, 'goalApplicability'>>;
  owner: string; projectId: string; sessionId: string;
  goal?: AgentGoal; progressReport: boolean;
  tasks: ReturnType<CollaborationService['view']>['tasks'];
  changes: SubagentChangesService; signal?: AbortSignal;
}) {
  const records: MainPreparationRecord[] = [];
  const deliveries: NonNullable<Awaited<ReturnType<CollaborationService['sourceDeliveryContext']>>>[] = [];
  if (!o.goal || o.progressReport) return { deliveries, records: [
    preparationRecord('source-deliveries', 'blocked', [o.progressReport ? 'progress-report' : 'goal-missing'], {}, 'integration'),
  ] };
  const eligible = o.tasks.filter(task => {
    const reasons = [
      ...(!(['reported', 'verified'].includes(task.status) ||
        hasStoppedSubagentSource(o.store, o.owner, o.service.get(o.owner, o.projectId, task.id)))
        ? ['sealed-task-not-ready'] : []),
      ...(!task.changes.length ? ['source-changes-missing'] : []),
      ...(task.goalBinding?.goalId !== o.goal!.id
        ? ['task-goal-binding-mismatch'] : []),
    ];
    // Retain the original cheap-filter ordering before ledger reads.
    if (!reasons.length && o.service.taskSettlement(o.owner, o.projectId, task.id).settled)
      reasons.push('task-already-settled');
    if (reasons.length) records.push(preparationRecord('source-deliveries', 'absent', reasons,
      { taskId: task.id }, 'integration'));
    return !reasons.length;
  });
  for (const [index, task] of eligible.entries()) {
    if (index >= 2) {
      records.push(preparationRecord('source-deliveries', 'blocked', ['request-delivery-limit'],
        { taskId: task.id }, 'integration'));
      continue;
    }
    const delivery = await o.service.sourceDeliveryContext(o.owner, o.projectId, o.sessionId,
      task.id, o.changes, o.signal);
    if (delivery) deliveries.push(delivery);
    records.push(preparationRecord('source-deliveries', delivery?.status === 'available' ? 'ready' : 'absent',
      delivery?.status === 'available' ? [] : [delivery?.reason || 'sealed-delivery-missing'],
      { taskId: task.id, taskSha256: delivery?.taskSha256, privateSourceSha256: delivery?.privateSourceSha256 },
      'integration'));
  }
  if (!o.tasks.length) records.push(preparationRecord('source-deliveries', 'absent', ['task-missing'], {}, 'integration'));
  return { deliveries, records };
}
