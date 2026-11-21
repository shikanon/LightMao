import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { readIntegratedDelivery, assertUpstreamSnapshot } from './subagent-dependency-delivery.ts';

/** Choose an existing actual producer. A same-dispatch assignment always takes
 * precedence, including a still-running one. Historical statuses and dates are
 * not evidence that their delivered files remain the current dependency. */
export function selectGameDependencyProducer(input: {
  store: Pick<Store, 'get' | 'list'>; owner: string; tasks: SubAgentTask[];
  orchestrationId: string; projectId: string; sessionId: string;
  goalId: string; goalContractHash: string; contractSha256: string;
  roleId: string; source: EngineSnapshot;
}): SubAgentTask {
  const { store, owner, source } = input;
  const fail = () => {
    throw Object.assign(Error('upstream_producer_missing_or_ambiguous:' + input.roleId),
      { code: 'GAME_DEPENDENCY_PRODUCER_INVALID', statusCode: 409 });
  };
  if (createHash('sha256').update(JSON.stringify(source.files)).digest('hex') !== source.sha256 ||
    new Set(source.files.map(file => file.path)).size !== source.files.length ||
    !source.files.some(file => file.path === 'docs/game-contract.json' &&
      file.sha256 === input.contractSha256)) return fail();
  const sameRole = input.tasks.filter(task => task.role.id === input.roleId &&
    task.projectId === input.projectId && task.sessionId === input.sessionId);
  const siblings = sameRole.filter(task => task.orchestrationId === input.orchestrationId);
  if (siblings.length) {
    if (siblings.length !== 1) return fail();
    return siblings[0]; // Ordinary sealed upstream validation still follows.
  }
  const valid = sameRole.filter(task => {
    if (task.goalBinding?.goalId !== input.goalId ||
      task.goalBinding.contractHash !== input.goalContractHash ||
      task.sourceBinding?.contractSha256 !== input.contractSha256 || task.status !== 'merged')
      return false;
    try {
      const delivery = readIntegratedDelivery(store, owner, task);
      if (!delivery.files.length || !delivery.files.every(file => source.files.some(current =>
        current.path === file.path && current.sha256 === file.sha256 && current.bytes === file.bytes)))
        return false;
      // A consumer delivery whose own outputs match may still have consumed a
      // superseded producer. Validate its entire sealed graph against Main.
      assertUpstreamSnapshot(store, owner, task, source);
      return true;
    } catch {
      // An unauthenticated historical row is never selected or re-certified.
      return false;
    }
  });
  if (valid.length !== 1) return fail();
  return valid[0];
}
