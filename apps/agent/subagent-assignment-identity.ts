import type { SubAgentTask } from '../../packages/shared/collaboration.ts';

/** Frozen assignment plus its exact execution attempt. Runtime progress,
 * leases and memory pointers advance separately; none can replace a binding. */
export const subagentAssignmentIdentity = (task: SubAgentTask) => ({
  id: task.id, agentId: task.agentId, projectId: task.projectId, sessionId: task.sessionId,
  parentRunId: task.parentRunId, orchestrationId: task.orchestrationId,
  goalBinding: task.goalBinding, sourceBinding: task.sourceBinding, contextPackage: task.contextPackage,
  baseSha256: task.baseSha256, runtimeAttempt: task.runtimeAttempt,
  role: task.role, objective: task.objective, acceptance: task.acceptance,
  writePaths: task.writePaths, dependsOn: task.dependsOn,
  upstreamDeliveries: task.upstreamDeliveries, consumedDependencies: task.consumedDependencies,
  dependencyPreparation: task.dependencyPreparation, stopConditions: task.stopConditions,
  assetHandoffProtocol: task.assetHandoffProtocol, assetHandoffRequirement: task.assetHandoffRequirement,
});

export const subagentFrozenAssignmentIdentity = (task: SubAgentTask) => {
  const { runtimeAttempt: _, ...assignment } = subagentAssignmentIdentity(task);
  return assignment;
};
