import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, Project, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SubagentDispositionRead } from '../../packages/shared/subagent-disposition.ts';
import type { CollaborationService } from './collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { SubagentSourceDeliveryContext } from './subagent-source-delivery-context.ts';
import type { SubagentSourceExternalConfirmation } from './subagent-external-scope.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import { readSubagentExecutionScope } from './subagent-no-delivery.ts';
import { readSubagentSourceSubmission } from './subagent-source-submission.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import { overlaps } from './resource-leases.ts';
import { executionFocusPayload } from './goal-execution-focus.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v) ?? 'null').digest('hex');
export const SOURCE_INTEGRATION_FOCUS_KIND = 'subagent-source-integration-focus';
export interface SourceIntegrationFocus {
  protocol: 'LIGHTMAO_SOURCE_INTEGRATION_FOCUS_V1';
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  projectAuthoritySha256: string;
  sourceVersion: string;
  planRevision: number;
  taskId: string;
  taskSha256: string;
  privateSourceSha256: string;
  submission: { ref: string; sha256: string };
  disposition: { ref: string; sha256: string };
  relevantFilesSha256: string;
  stage: 'verify' | 'merge';
  tools: ['verify_subagent_result'] | ['apply_subagent_changes'];
  metadataTask: { taskId: string; tool: 'verify_subagent_result' | 'apply_subagent_changes' };
  key: string;
  text: string;
  grantsAcceptance: false;
}
export interface SourceIntegrationState {
  ownerId: string;
  goal: AgentGoal;
  run: Run;
  plan?: AgentPlan;
  project: Project;
  task: SubAgentTask & { ownerId: string };
  source: EngineSnapshot;
  delivery?: SubagentSourceDeliveryContext;
  disposition?: SubagentDispositionRead;
  external?: Readonly<SubagentSourceExternalConfirmation>;
  activity: ReturnType<CollaborationService['observation']>['activity'];
  effectsSettled: boolean;
  leases: { path: string; holder: string }[];
  tools: readonly string[];
  allowed: boolean;
}
const minted = new WeakMap<SourceIntegrationFocus, string>();
const issued = (f: SourceIntegrationFocus) => minted.get(f) === digest(f);
const projectAuthority = (p: Project) => digest({
  id: p.id, root: p.root, rootIdentity: p.rootIdentity, access: p.access, status: p.status,
});
/** An opportunity belongs to the original decision, stage and actual relevant
 * bytes. A new Main, plan timestamp or unrelated file never releases it. */
const claimKey = (f: Pick<SourceIntegrationFocus, 'ownerId' | 'projectId' | 'sessionId' |
  'goalId' | 'contractHash' | 'taskId' | 'privateSourceSha256' | 'submission' |
  'disposition' | 'stage' | 'relevantFilesSha256'>) => digest([
  SOURCE_INTEGRATION_FOCUS_KIND, f.ownerId, f.projectId, f.sessionId, f.goalId,
  f.contractHash, f.taskId, f.privateSourceSha256, f.submission, f.disposition,
  f.stage, f.relevantFilesSha256,
]);

/** Only an original Main integration decision and authenticated source-only
 * delivery can qualify. This merely selects existing tools; no source is
 * synthesized, Task mutated, decision inferred or acceptance granted. */
export function sourceIntegrationFocus(
  store: Pick<Store, 'get' | 'list' | 'db'>, s: SourceIntegrationState,
): SourceIntegrationFocus | undefined {
  const { goal, run, plan, project, task, source, delivery: d, disposition, external, activity } = s;
  const receipt = disposition?.receipt;
  const stoppedSource = hasStoppedSubagentSource(store, s.ownerId, task);
  if (!s.allowed || run.status !== 'running' || run.workMode !== 'goal' ||
    run.projectId !== project.id || run.sessionId !== goal.sessionId || run.goalId !== goal.id ||
    goal.status !== 'active' || goal.currentRunId !== run.id || !goal.contractHash ||
    goal.projectId !== project.id || goal.runtime?.sourceVersion !== source.sha256 ||
    ['unknown', 'exhausted'].includes(goal.creditState?.status ?? '') ||
    ['blocked', 'budget_limited', 'rebase'].includes(goal.runtime?.action ?? '') ||
    project.access !== 'write' || project.status === 'archived' ||
    !plan || plan.goalId !== goal.id || plan.contractHash !== goal.contractHash ||
    digest(source.files) !== source.sha256 ||
    task.ownerId !== s.ownerId || task.projectId !== project.id || task.sessionId !== goal.sessionId ||
    task.goalBinding?.goalId !== goal.id || task.goalBinding.contractHash !== goal.contractHash ||
    (!['reported', 'verified'].includes(task.status) && !stoppedSource) ||
    (task.cancellation && !stoppedSource) || task.userStop ||
    task.monitorSourceId || task.progressCheckpoint?.waitingExternal ||
    activity.workerAttached || activity.workerStarted || activity.merging ||
    activity.cancellationRequested || (activity.deliveryStopped && !stoppedSource) || !s.effectsSettled ||
    s.leases.some(l => l.holder === task.id || task.changes.some(c => overlaps(l.path, c.path))) ||
    !receipt || disposition!.closed || receipt.input.decision !== 'integrate_requested' ||
    receipt.scope.ownerId !== s.ownerId || receipt.scope.projectId !== project.id ||
    receipt.scope.sessionId !== goal.sessionId || receipt.scope.goalId !== goal.id ||
    receipt.scope.contractHash !== goal.contractHash || receipt.artifact.taskId !== task.id ||
    receipt.artifact.privateSourceSha256 !== task.branchSha256 ||
    !d || d.status !== 'available' || d.taskId !== task.id || d.taskSha256 !== digest(task) ||
    d.taskStatus !== task.status || d.goalId !== goal.id || d.contractHash !== goal.contractHash ||
    d.privateSourceSha256 !== task.branchSha256 || d.baseSourceSha256 !== task.baseSha256 ||
    !d.manifest || !d.currentRelevantFilesSha256 || d.omittedFiles !== 0 ||
    !d.files?.length || d.files.length !== task.changes.length ||
    d.files.some(f => f.mainRelation !== 'matches_before' ||
      (source.files.find(x => x.path === f.path)?.sha256 ?? null) !== f.mainSha256 ||
      !task.changes.some(c => c.path === f.path && c.before === f.beforeSha256 && c.after === f.afterSha256)) ||
    digest(d.files.map(f => [f.path, f.mainSha256])) !== d.currentRelevantFilesSha256 ||
    d.previousDisposition?.receiptRef !== receipt.id || d.previousDisposition.sha256 !== receipt.sha256 ||
    d.previousDisposition.decision !== 'integrate_requested' ||
    !external?.confirmed || external.protocol !== 'subagent-source-external-scope-v1' ||
    external.ownerId !== s.ownerId || external.projectId !== project.id ||
    external.sessionId !== goal.sessionId || external.goalId !== goal.id ||
    external.contractHash !== goal.contractHash || external.taskId !== task.id ||
    external.taskSha256 !== digest(task) || external.privateSourceSha256 !== task.branchSha256 ||
    external.mainRunId !== run.id ||
    !task.sourceBinding || source.files.find(f => f.path === task.sourceBinding!.contractPath)?.sha256 !==
      task.sourceBinding.contractSha256)
    return;
  // This proof certifies absence of Task external effects, not merge authority.
  // The ordinary verify/apply guards remain the only execution authority.
  const execution = readSubagentExecutionScope(store, s.ownerId, task);
  if (!hasObservedSourceImplementationScope(task, execution?.tools)) return;
  let submission;
  try { submission = readSubagentSourceSubmission(store, s.ownerId, task); } catch { return; }
  if (!d.sourceSubmission || d.sourceSubmission.ref !== submission.id ||
    d.sourceSubmission.sha256 !== submission.sha256 || submission.sourceSha256 !== task.branchSha256)
    return;
  const stage = task.status === 'verified' ? 'merge' : 'verify';
  if (stage === 'merge' && task.verifiedRunId !== run.id) return;
  const tool = stage === 'verify' ? 'verify_subagent_result' : 'apply_subagent_changes';
  if (!s.tools.includes(tool)) return;
  const focus: SourceIntegrationFocus = {
    protocol: 'LIGHTMAO_SOURCE_INTEGRATION_FOCUS_V1', ownerId: s.ownerId,
    projectId: project.id, sessionId: goal.sessionId, runId: run.id,
    goalId: goal.id, contractHash: goal.contractHash, sourceVersion: source.sha256,
    projectAuthoritySha256: projectAuthority(project),
    planRevision: plan.revision, taskId: task.id, taskSha256: digest(task),
    privateSourceSha256: task.branchSha256!,
    submission: { ref: submission.id, sha256: submission.sha256 },
    disposition: { ref: receipt.id, sha256: receipt.sha256 },
    relevantFilesSha256: d.currentRelevantFilesSha256, stage,
    tools: [tool] as SourceIntegrationFocus['tools'], metadataTask: { taskId: task.id, tool },
    key: '', text: '', grantsAcceptance: false,
  };
  focus.key = claimKey(focus);
  focus.text = 'Main已对这份原源码交付明确请求integrate_requested。' +
    (stage === 'verify' ? '本次调用原verify_subagent_result核对当前源码。'
      : '原核验已绑定当前Main；本次调用原apply_subagent_changes执行版本和锁检查及CAS合并。') +
    '调用时传下面的原taskId，不改参数。失败保留原回执并恢复常规工具；不得把核验、合并或子任务结算当作游戏完成。' +
    '\n' + JSON.stringify({ ...focus, text: undefined,
      files: d.files, remaining: submission.remaining, requiredMainWork: submission.requiredMainWork,
      next: '继续唯一入口接线、原生静态检查、真实操作及整局画面/动作/同步音轨核验。',
    }).replaceAll('<', '\\u003c');
  minted.set(focus, digest(focus));
  return focus;
}
export function hasSourceIntegrationFocus(store: Pick<Store, 'get'>, owner: string, focus: SourceIntegrationFocus) {
  return !!store.get(SOURCE_INTEGRATION_FOCUS_KIND, focus.key, owner);
}
/** Fast same-scope check at synchronous onPayload. BeforeToolCall additionally
 * rereads the complete source and delivery and recollects external effects. */
export function sourceIntegrationAuthorityCurrent(
  focus: SourceIntegrationFocus, current: {
    goal?: AgentGoal; run?: Run; plan?: AgentPlan; project?: Project; task?: SubAgentTask;
    disposition?: SubagentDispositionRead; allowed: boolean; idle: boolean;
  },
) {
  const { goal, run, plan, project, task, disposition } = current;
  return issued(focus) && current.allowed && current.idle &&
    goal?.status === 'active' && goal.currentRunId === focus.runId &&
    goal.id === focus.goalId && goal.contractHash === focus.contractHash &&
    goal.projectId === focus.projectId && goal.sessionId === focus.sessionId &&
    goal.runtime?.sourceVersion === focus.sourceVersion &&
    !['blocked', 'budget_limited', 'rebase'].includes(goal.runtime?.action ?? '') &&
    !['unknown', 'exhausted'].includes(goal.creditState?.status ?? '') &&
    run?.status === 'running' && run.id === focus.runId && run.workMode === 'goal' &&
    run.projectId === focus.projectId && run.sessionId === focus.sessionId && run.goalId === focus.goalId &&
    plan?.goalId === focus.goalId && plan.contractHash === focus.contractHash &&
    plan.revision === focus.planRevision && project?.id === focus.projectId &&
    project.access === 'write' && project.status !== 'archived' &&
    projectAuthority(project) === focus.projectAuthoritySha256 &&
    !!task && digest(task) === focus.taskSha256 &&
    disposition?.closed === false && disposition.receipt?.id === focus.disposition.ref &&
    disposition.receipt.sha256 === focus.disposition.sha256;
}
export function sourceIntegrationFocusCurrent(focus: SourceIntegrationFocus, fresh: SourceIntegrationFocus | undefined) {
  return !!fresh && issued(focus) && issued(fresh) && digest(focus) === digest(fresh);
}
/** Diagnostic only: retain the exact existing comparison and disclose fixed
 * field names, never source text or authority to release a consumed claim. */
export function sourceIntegrationFocusComparison(
  focus: SourceIntegrationFocus, fresh: SourceIntegrationFocus | undefined,
) {
  const fields: (keyof SourceIntegrationFocus)[] = [
    'protocol', 'ownerId', 'projectId', 'sessionId', 'runId', 'goalId',
    'contractHash', 'projectAuthoritySha256', 'sourceVersion', 'planRevision',
    'taskId', 'taskSha256', 'privateSourceSha256', 'submission', 'disposition',
    'relevantFilesSha256', 'stage', 'tools', 'metadataTask', 'key', 'text', 'grantsAcceptance',
  ];
  return {
    selectedIssued: issued(focus), freshAvailable: !!fresh, freshIssued: !!fresh && issued(fresh),
    matchesCurrent: sourceIntegrationFocusCurrent(focus, fresh),
    changedFields: fresh ? fields.filter(field => digest(focus[field]) !== digest(fresh[field])) : [],
  };
}
export function sourceIntegrationAllows(focus: SourceIntegrationFocus, name: string, args: unknown) {
  return issued(focus) && name === focus.metadataTask.tool && !!args && typeof args === 'object' &&
    !Array.isArray(args) && Object.keys(args).length === 1 &&
    (args as { taskId?: unknown }).taskId === focus.taskId;
}
export function claimSourceIntegrationFocus(
  store: Pick<Store, 'db'>, owner: string, runId: string, focus: SourceIntegrationFocus,
) {
  if (!issued(focus) || owner !== focus.ownerId || runId !== focus.runId || focus.key !== claimKey(focus))
    return false;
  return store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING')
    .run(SOURCE_INTEGRATION_FOCUS_KIND, focus.key, owner, JSON.stringify({
      id: focus.key, ...focus, text: undefined, dispatched: true, executesTool: false,
    })).changes === 1;
}
export function sourceIntegrationFocusPayload(payload: unknown, focus: SourceIntegrationFocus) {
  if (!issued(focus)) return;
  const projected = executionFocusPayload(payload, focus);
  if (!projected) return;
  return { ...projected, tools: projected.tools.map(tool => ({
    ...tool, function: { ...tool.function,
      description: focus.stage === 'verify'
        ? '按Main原集成决定核验指定封存源码与当前工程；未授予运行或质量验收。'
        : '按Main原集成决定合并本轮已核验源码；保留原权限、版本与CAS检查及全部未完事项。',
    },
  })) };
}
