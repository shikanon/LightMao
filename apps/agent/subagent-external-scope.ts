import { createHash } from 'node:crypto';
import { TOOL_CONTEXT_INDEX, TOOL_CONTEXT_JSON, type Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  subagentExecutionRuns,
  recoveryDigest,
  type SubagentExecutionAttempt,
} from './subagent-recovery.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import {
  isEmptyGameArtAttempt,
  readSubagentExecutionScope,
  subagentDigest,
} from './subagent-no-delivery.ts';
import { subagentToolNames } from './collaboration-policy.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { readSubagentSourceReview, sourceReviewProjection } from './subagent-source-review.ts';
import { readGoalContractLineage } from './goal-contract-lineage.ts';

const localKinds = [
  'attachment-perception-intent',
  'image-observation-intent',
  'visual-assessment-intent',
  'visual-comparison-intent',
  'playtest-audio-observation-intent',
  'generation-budget-reservation',
  'generation-prompt-review-intent',
] as const;
type LocalKind = (typeof localKinds)[number];
type ReadStore = Pick<Store, 'get' | 'list' | 'db'>;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = (v: unknown) => subagentDigest(v);
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const id = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v);
const terminal = new Set(['completed', 'failed', 'cancelled', 'not_started']);

/** Trusted output of the owner's authenticated Goal pending facade, never model
 * arguments. Native jobs retain their actual scope and explicit auth origin.
 * Local receipts retain their original row locator even when the DTO lacks runId. */
export interface HostPendingExternal {
  id: string;
  status: string;
  source?: string;
  intentId?: string;
  requestId?: string;
  jobId?: string;
  projectId?: string;
  sessionId?: string;
  runId?: string;
  taskId?: string;
  ownerId?: string;
  hostAuthenticatedOwnerId?: string;
  originClass?: 'authenticated-generation' | 'authenticated-perception';
  goalScope?: 'current' | 'ambiguous';
  origin?: { kind: LocalKind; id: string; sha256?: string };
}
export interface SubagentSourceExternalInput {
  store: ReadStore;
  ownerId: string;
  task: SubAgentTask;
  goal: AgentGoal;
  mainRunId: string;
  decision: 'reject' | 'rework';
  emptyGameArtAttempt?: true;
  pending: readonly HostPendingExternal[];
  /** True only after the host has complete pending history + all local intent
   * sources. An incomplete snapshot cannot certify absence of Task effects. */
  pendingComplete: boolean;
  backendOrigin?: string;
  activity: {
    workerAttached: boolean;
    workerStarted: boolean;
    merging: boolean;
    cancellationRequested: boolean;
  };
  signal?: AbortSignal;
  source?: EngineSnapshot;
}
interface OriginRef {
  kind: string;
  id: string;
  sha256: string;
}
interface Ownership {
  relation: 'task' | 'unrelated' | 'ambiguous';
  reason: string;
  registeredRun?: { id: string; kind: string; sha256: string; taskId?: string; contractHash?: string };
}
export interface SubagentExternalClassification extends Ownership {
  id: string;
  status: string;
  requestId?: string;
  origin?: OriginRef;
}
export interface SubagentSourceExternalConfirmation {
  protocol: 'subagent-source-external-scope-v1';
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  contractHash: string;
  currentReview?: ReturnType<typeof sourceReviewProjection>;
  taskId: string;
  taskSha256: string;
  privateSourceSha256?: string;
  mainRunId: string;
  decision: 'reject' | 'rework';
  confirmed: boolean;
  reasons: string[];
  executionRunIds: string[];
  execution?: {
    traceId: string;
    traceLastHash: string;
    requestSetSha256: string;
    toolsSha256: string;
  };
  classifications: SubagentExternalClassification[];
  /** Exact owner-scoped original rows, including prompt Head/receipt support. */
  observedOrigins: OriginRef[];
  localTaskEffects: { kind: string; id: string; status: string; sha256: string }[];
  /** Full audit identity includes retained unrelated rows. Not a work ticket. */
  causalEvidenceKey: string;
  /** Readiness ignores unrelated work, current Main, clock and prior failed
   * markers. Reuse cannot buy another forced decision or refresh a defer. */
  readinessKey?: string;
  coverage: 'source-disposition-external-scope-only' | 'empty-game-art-external-scope-only';
  filesApplied: false;
  taskSettled: false;
  grantsPermissions: false;
  grantsReplay: false;
  grantsCompletion: false;
  feeState: 'not-assessed';
}
const minted = new WeakMap<object, { sha256: string; originalRows: OriginRef[];
  source?: EngineSnapshot; reviewSha256?: string }>();
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    Object.freeze(v);
    for (const x of Object.values(v)) freeze(x);
  }
  return v;
}
function row(store: ReadStore, owner: string, kind: string, key: string) {
  const r = store.db
    .prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
    .get(kind, owner, key) as { data: string } | undefined;
  if (!r) return;
  const value = JSON.parse(r.data) as Record<string, any>;
  return value.id === key ? { value, ref: { kind, id: key, sha256: hash(r.data) } } : undefined;
}
function sameScope(v: Record<string, any>, o: Pick<SubagentSourceExternalInput, 'goal'>) {
  return (
    v.projectId === o.goal.projectId && v.sessionId === o.goal.sessionId && v.goalId === o.goal.id
  );
}
function authenticTaskGoal(o: SubagentSourceExternalInput, task: SubAgentTask) {
  if (task.projectId !== o.goal.projectId || task.sessionId !== o.goal.sessionId ||
    task.goalBinding?.goalId !== o.goal.id) return false;
  if (task.goalBinding.contractHash === o.goal.contractHash) return true;
  try {
    readGoalContractLineage(o.store, o.ownerId, { goalId: o.goal.id, sessionId: o.goal.sessionId,
      projectId: o.goal.projectId, originalHash: task.goalBinding.contractHash,
      currentHash: o.goal.contractHash! });
    return !!task.runtimeAttempt &&
      subagentExecutionRuns(o.store, o.ownerId, task).has(task.runtimeAttempt.id);
  } catch { return false; }
}
function registeredRun(
  o: SubagentSourceExternalInput,
  runId: string,
  ownRuns: ReadonlySet<string>,
): Ownership {
  if (ownRuns.has(runId))
    return {
      relation: 'task',
      reason: 'sealed_task_execution',
      registeredRun: { id: runId, kind: 'task-execution', sha256: digest([...ownRuns].sort()) },
    };
  const r = row(o.store, o.ownerId, 'run', runId);
  if (r)
    return sameScope(r.value, o) && r.value.workMode === 'goal'
      ? {
          relation: 'unrelated',
          reason: 'other_registered_goal_main',
          registeredRun: { id: runId, kind: 'run', sha256: r.ref.sha256 },
        }
      : { relation: 'ambiguous', reason: 'foreign_registered_run' };
  const t = row(o.store, o.ownerId, 'subagent-task', runId);
  if (t) {
    const task = t.value as unknown as SubAgentTask;
    return authenticTaskGoal(o, task)
      ? {
          relation: 'unrelated',
          reason: 'other_registered_goal_task',
          registeredRun: {
            id: runId,
            kind: 'subagent-task',
            sha256: t.ref.sha256,
            taskId: task.id,
            contractHash: task.goalBinding!.contractHash,
          },
        }
      : { relation: 'ambiguous', reason: 'foreign_registered_task' };
  }
  const a = row(o.store, o.ownerId, 'subagent-execution-attempt', runId);
  if (a) {
    const { sha256, ...unsigned } = a.value as unknown as SubagentExecutionAttempt;
    const task = row(o.store, o.ownerId, 'subagent-task', unsigned.taskId);
    if (
      recoveryDigest(unsigned) !== sha256 ||
      unsigned.id !== runId ||
      unsigned.attempt.id !== runId ||
      unsigned.ownerId !== o.ownerId ||
      !task ||
      unsigned.projectId !== o.goal.projectId ||
      unsigned.sessionId !== o.goal.sessionId ||
      unsigned.goalBinding?.goalId !== o.goal.id ||
      digest(unsigned.goalBinding) !== digest(task.value.goalBinding) ||
      !authenticTaskGoal(o, task.value as unknown as SubAgentTask)
    )
      return { relation: 'ambiguous', reason: 'invalid_registered_attempt' };
    try {
      if (
        !subagentExecutionRuns(o.store, o.ownerId, task.value as unknown as SubAgentTask).has(runId)
      )
        return { relation: 'ambiguous', reason: 'unregistered_attempt' };
    } catch {
      return { relation: 'ambiguous', reason: 'invalid_registered_attempt' };
    }
    return {
      relation: 'unrelated',
      reason: 'other_registered_goal_task_execution',
      registeredRun: {
        id: runId,
        kind: 'subagent-execution-attempt',
        sha256: a.ref.sha256,
        taskId: unsigned.taskId,
        contractHash: unsigned.goalBinding!.contractHash,
      },
    };
  }
  return { relation: 'ambiguous', reason: 'run_not_registered' };
}
function ownership(
  o: SubagentSourceExternalInput,
  v: Record<string, any>,
  ownRuns: ReadonlySet<string>,
): Ownership {
  if (v.ownerId !== undefined && v.ownerId !== o.ownerId)
    return { relation: 'ambiguous', reason: 'foreign_owner' };
  if (
    v.goalId !== undefined && v.goalId !== o.goal.id
  )
    return { relation: 'ambiguous', reason: 'foreign_goal_or_contract' };
  const direct = v.taskId === o.task.id || v.projectId === o.task.id || v.sessionId === o.task.id;
  if (v.runId !== undefined) {
    if (!id(v.runId)) return { relation: 'ambiguous', reason: 'invalid_run_identity' };
    const r = registeredRun(o, v.runId, ownRuns);
    if (v.contractHash !== undefined &&
      v.contractHash !== (r.relation === 'task' ? o.task.goalBinding?.contractHash :
        r.registeredRun?.contractHash ?? o.goal.contractHash))
      return { relation: 'ambiguous', reason: 'foreign_goal_or_contract' };
    if (direct && r.relation === 'unrelated')
      return { relation: 'ambiguous', reason: 'conflicting_task_and_run_identity' };
    if (r.relation === 'task') {
      if (
        (v.projectId !== undefined && ![o.goal.projectId, o.task.id].includes(v.projectId)) ||
        (v.sessionId !== undefined && ![o.goal.sessionId, o.task.id].includes(v.sessionId))
      )
        return { relation: 'ambiguous', reason: 'task_scope_conflict' };
      return r;
    }
    if (r.relation === 'unrelated') {
      if (
        r.registeredRun?.kind === 'run' &&
        ((v.projectId !== undefined && v.projectId !== o.goal.projectId) ||
          (v.sessionId !== undefined && v.sessionId !== o.goal.sessionId))
      )
        return { relation: 'ambiguous', reason: 'main_scope_conflict' };
      if (
        r.registeredRun?.taskId &&
        ((v.projectId !== undefined &&
          ![o.goal.projectId, r.registeredRun.taskId].includes(v.projectId)) ||
          (v.sessionId !== undefined &&
            ![o.goal.sessionId, r.registeredRun.taskId].includes(v.sessionId)))
      )
        return { relation: 'ambiguous', reason: 'other_task_scope_conflict' };
      return r;
    }
    return r;
  }
  if (direct) return v.contractHash === undefined || v.contractHash === o.task.goalBinding?.contractHash
    ? { relation: 'task', reason: 'explicit_task_private_scope' }
    : { relation: 'ambiguous', reason: 'foreign_goal_or_contract' };
  // Root project/session alone identifies the Goal, not a particular executor.
  return { relation: 'ambiguous', reason: 'executor_identity_missing' };
}
function classify(
  o: SubagentSourceExternalInput,
  p: HostPendingExternal,
  ownRuns: ReadonlySet<string>,
  originals: OriginRef[],
): SubagentExternalClassification {
  const base = { id: p.id, status: p.status, requestId: p.requestId };
  const unknown = (reason: string): SubagentExternalClassification => ({
    ...base,
    relation: 'ambiguous',
    reason,
  });
  if (!id(p.id) || !id(p.status)) return unknown('invalid_pending_metadata');
  if (p.goalScope === 'ambiguous') return unknown('host_goal_scope_ambiguous');
  if (p.ownerId !== undefined && p.ownerId !== o.ownerId) return unknown('foreign_pending_owner');
  let locator = p.origin;
  if (!locator && localKinds.includes(p.source as LocalKind) && id(p.intentId))
    locator = { kind: p.source as LocalKind, id: p.intentId };
  if (!locator && p.source === 'unreconciled-local-generation-intent')
    locator = { kind: 'generation-budget-reservation', id: p.requestId ?? p.id };
  if (locator) {
    if (!localKinds.includes(locator.kind) || !id(locator.id)) return unknown('unsupported_origin');
    const aliases =
      locator.kind === 'generation-prompt-review-intent'
        ? [locator.kind, 'generation-prompt-review']
        : locator.kind === 'generation-budget-reservation'
          ? [locator.kind, 'unreconciled-local-generation-intent']
          : [locator.kind];
    if (
      (p.intentId !== undefined && p.intentId !== locator.id) ||
      (p.source !== undefined && !aliases.includes(p.source))
    )
      return unknown('origin_locator_conflict');
    const r = row(o.store, o.ownerId, locator.kind, locator.id);
    if (!r) return unknown('origin_missing_or_foreign');
    if (locator.sha256 !== undefined && locator.sha256 !== r.ref.sha256)
      return unknown('origin_changed');
    originals.push(r.ref);
    let v = r.value,
      requestId: string | undefined;
    if (locator.kind === 'generation-prompt-review-intent') {
      if (v.id !== locator.id || !hex(v.sha256) || digest(v.value) !== v.sha256)
        return unknown('invalid_sealed_prompt_intent');
      v = v.value;
      if (
        v.id !== locator.id ||
        v.ownerId !== o.ownerId ||
        v.goalId !== o.goal.id ||
        v.goalSessionId !== o.goal.sessionId ||
        !hex(v.contractHash) ||
        !hex(v.contextSha256) ||
        digest(v.context) !== v.contextSha256 ||
        v.context.goalId !== o.goal.id ||
        v.context.contractHash !== v.contractHash ||
        !o.backendOrigin
      )
        return unknown('prompt_intent_scope_invalid');
      try {
        if (new URL(v.backend).origin !== new URL(o.backendOrigin).origin)
          return unknown('foreign_backend');
      } catch {
        return unknown('invalid_backend');
      }
      requestId = 'asset-prompt-review:' + v.id;
      if (p.jobId !== undefined || (p.id !== requestId && p.id !== locator.id)) {
        const head = row(o.store, o.ownerId, 'generation-prompt-review-head', locator.id);
        if (
          !head ||
          head.value.id !== locator.id ||
          !id(head.value.jobId) ||
          !id(head.value.receiptRef) ||
          (p.jobId !== undefined && p.jobId !== head.value.jobId) ||
          p.id !== head.value.jobId
        )
          return unknown('prompt_head_identity_invalid');
        const saved = row(
          o.store,
          o.ownerId,
          'generation-prompt-review-receipt',
          head.value.receiptRef,
        );
        if (
          !saved ||
          saved.value.id !== head.value.receiptRef ||
          digest(saved.value.value) !== saved.value.sha256 ||
          saved.value.value?.intentId !== locator.id
        )
          return unknown('prompt_head_receipt_invalid');
        const job = saved.value.value.job;
        if (
          !job ||
          job.id !== head.value.jobId ||
          job.requestId !== requestId ||
          job.projectId !== v.projectId ||
          job.sessionId !== v.sessionId ||
          job.runId !== v.runId
        )
          return unknown('prompt_head_scope_conflict');
        originals.push(head.ref, saved.ref);
        v = { ...v, jobId: head.value.jobId };
      }
    } else if (locator.kind === 'generation-budget-reservation') {
      if (
        v.id !== locator.id ||
        v.scope !== o.goal.id ||
        !['image', 'video'].includes(v.kind) ||
        v.submitted !== true
      )
        return unknown('reservation_scope_invalid');
      requestId = v.id;
      const separator = requestId!.indexOf(':');
      if (separator < 1 || separator === requestId!.length - 1)
        return unknown('reservation_namespace_missing');
      const runId = requestId!.slice(0, separator),
        callId = requestId!.slice(separator + 1);
      const detail = o.store.db
        .prepare(
          `SELECT id FROM records INDEXED BY ${TOOL_CONTEXT_INDEX} WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND ${TOOL_CONTEXT_JSON.runId}=? AND ${TOOL_CONTEXT_JSON.toolCallId}=? AND ${TOOL_CONTEXT_JSON.name}=? LIMIT 2`,
        )
        .all(o.ownerId, runId, callId, 'generate_' + v.kind);
      if (detail.length !== 1) return unknown('reservation_call_not_registered');
      v = { ...v, runId };
    } else {
      requestId =
        v.requestId ??
        (locator.kind === 'image-observation-intent' ? 'image-observation:' + v.id : v.id);
      if (v.id !== locator.id) return unknown('origin_id_mismatch');
    }
    if (
      !id(requestId) ||
      (p.requestId !== undefined && p.requestId !== requestId) ||
      (p.id !== requestId &&
        p.id !== locator.id &&
        p.id !== v.jobId &&
        !(p.id === p.jobId && id(p.jobId) && p.requestId === requestId)) ||
      (v.jobId !== undefined && p.jobId !== undefined && p.jobId !== v.jobId)
    )
      return unknown('request_identity_mismatch');
    if (v.requestId !== undefined && v.requestId !== requestId)
      return unknown('original_request_identity_mismatch');
    for (const k of ['projectId', 'sessionId', 'runId', 'taskId'] as const)
      if (p[k] !== undefined && v[k] !== undefined && p[k] !== v[k])
        return unknown('dto_origin_scope_conflict');
    return { ...base, requestId, origin: r.ref, ...ownership(o, v, ownRuns) };
  }
  if (
    !['authenticated-generation', 'authenticated-perception'].includes(p.originClass ?? '') ||
    p.hostAuthenticatedOwnerId !== o.ownerId ||
    (p.ownerId !== undefined && p.ownerId !== o.ownerId)
  )
    return unknown('authenticated_origin_missing');
  if (!id(p.projectId) || !id(p.requestId)) return unknown('native_job_identity_missing');
  let v: Record<string, any> = { ...p };
  if (p.originClass === 'authenticated-generation') {
    const separator = p.requestId!.indexOf(':');
    if (separator < 1 || separator === p.requestId!.length - 1)
      return unknown('generation_namespace_missing');
    const prefix = p.requestId!.slice(0, separator);
    if (v.runId !== undefined && v.runId !== prefix) return unknown('generation_run_conflict');
    v = { ...v, runId: prefix };
  }
  return {
    ...base,
    origin: {
      kind: p.originClass!,
      id: p.id,
      sha256: digest({
        id: p.id,
        requestId: p.requestId,
        projectId: p.projectId,
        sessionId: p.sessionId,
        runId: v.runId,
        taskId: p.taskId,
        hostAuthenticatedOwnerId: p.hostAuthenticatedOwnerId,
      }),
    },
    ...ownership(o, v, ownRuns),
  };
}

/** Host-only scope confirmation. It performs no remote requests, writes, status
 * resets, media reconciliation, settlement or permissions changes. */
export function confirmSubagentSourceExternalScope(
  o: SubagentSourceExternalInput,
): Readonly<SubagentSourceExternalConfirmation> {
  o.signal?.throwIfAborted();
  const reasons: string[] = [],
    originals: OriginRef[] = [],
    classifications: SubagentExternalClassification[] = [],
    localTaskEffects: SubagentSourceExternalConfirmation['localTaskEffects'] = [];
  let runIds: string[] = [],
    execution: SubagentSourceExternalConfirmation['execution'];
  let review: ReturnType<typeof readSubagentSourceReview>;
  try { review = readSubagentSourceReview(o.store, o.ownerId, o.task, o.goal, o.source); }
  catch { reasons.push('task_review_scope_unverified'); }
  const current = row(o.store, o.ownerId, 'subagent-task', o.task.id),
    goal = row(o.store, o.ownerId, 'agent-goal', o.goal.id),
    main = row(o.store, o.ownerId, 'run', o.mainRunId),
    project = row(o.store, o.ownerId, 'project', o.goal.projectId);
  if (!['reject', 'rework'].includes(o.decision)) reasons.push('unsupported_decision');
  if (
    !current ||
    digest(current.value) !== digest(o.task) ||
    (current.value.ownerId !== undefined && current.value.ownerId !== o.ownerId) ||
    o.task.projectId !== o.goal.projectId ||
    o.task.sessionId !== o.goal.sessionId ||
    o.task.goalBinding?.goalId !== o.goal.id ||
    o.task.goalBinding.contractHash !== o.goal.contractHash && !review
  )
    reasons.push('task_binding_changed');
  if (
    !goal ||
    goal.value.status !== 'active' ||
    goal.value.currentRunId !== o.mainRunId ||
    goal.value.contractHash !== o.goal.contractHash ||
    goal.value.projectId !== o.goal.projectId ||
    goal.value.sessionId !== o.goal.sessionId ||
    !main ||
    main.value.status !== 'running' ||
    main.value.workMode !== 'goal' ||
    !sameScope(main.value, o)
  )
    reasons.push('current_main_or_goal_inactive');
  if (
    project?.value.access !== 'write' ||
    project.value.status === 'archived' ||
    ['unknown', 'exhausted'].includes(goal?.value.creditState?.status) ||
    ['blocked', 'budget_limited', 'rebase'].includes(goal?.value.runtime?.action)
  )
    reasons.push('host_authorization_held');
  if (
    (!['reported', 'verified'].includes(o.task.status) && !hasStoppedSubagentSource(o.store, o.ownerId, o.task)) ||
    o.task.userStop ||
    (o.task.cancellation && !hasStoppedSubagentSource(o.store, o.ownerId, o.task)) ||
    !o.activity ||
    Object.values(o.activity).some((v) => v !== false) ||
    ['workerAttached', 'workerStarted', 'merging', 'cancellationRequested'].some(
      (k) => !Object.hasOwn(o.activity, k),
    )
  )
    reasons.push('task_not_idle');
  if (
    !hex(o.task.branchSha256) ||
    !hex(o.task.baseSha256) ||
    (o.emptyGameArtAttempt
      ? !isEmptyGameArtAttempt(o.task) || o.decision !== 'rework'
      : !o.task.changes.length) ||
    o.task.sourceBinding?.contractPath !== 'docs/game-contract.json' ||
    !hex(o.task.sourceBinding.contractSha256)
  )
    reasons.push('source_binding_incomplete');
  const leases = o.store.list<{
    projectId: string;
    holder: string;
    releasedAt?: string;
    expiresAt: string;
  }>('shared-lease', o.ownerId);
  if (
    leases.some(
      (l) =>
        l.projectId === o.goal.projectId &&
        l.holder === o.task.id &&
        !(typeof l.releasedAt === 'string' && Number.isFinite(Date.parse(l.releasedAt))) &&
        !(Number.isFinite(Date.parse(l.expiresAt)) && Date.parse(l.expiresAt) <= Date.now()),
    )
  )
    reasons.push('task_lease_active');
  if (o.pendingComplete !== true) reasons.push('pending_snapshot_incomplete');
  try {
    const actualRuns = subagentExecutionRuns(o.store, o.ownerId, o.task);
    runIds = [...actualRuns].sort();
    const observed = readSubagentExecutionScope(o.store, o.ownerId, o.task, o.signal);
    const authorizedArtTools = o.emptyGameArtAttempt && new Set([
      ...subagentToolNames(o.task.role),
      'read_subagent_memory', 'read_subagent_task_context', 'update_subagent_memory', 'read_skill_resource', 'search_capabilities', 'read_tool_result',
    ]);
    if (
      !observed ||
      !(authorizedArtTools
        ? observed.tools.length > 0 && observed.tools.every((tool) => authorizedArtTools.has(tool))
        : hasObservedSourceImplementationScope(o.task, observed.tools))
    )
      reasons.push(o.emptyGameArtAttempt ? 'game_art_execution_unverified' : 'source_only_execution_unverified');
    else
      execution = {
        traceId: observed.traceId,
        traceLastHash: observed.traceLastHash,
        requestSetSha256: observed.requestSetSha256,
        toolsSha256: digest(observed.tools),
      };
    if (o.pending.length > 512) reasons.push('pending_scope_scan_incomplete');
    else
      for (const p of o.pending) {
        o.signal?.throwIfAborted();
        const c = classify(o, p, actualRuns, originals);
        classifications.push(c);
        if (c.relation === 'ambiguous' || (c.relation === 'task' && !terminal.has(c.status)))
          reasons.push(c.relation === 'task' ? 'task_effect_pending' : 'pending_ownership_unknown');
      }
    for (const kind of ['engine-job', 'playtest', 'tool-detail']) {
      const slots = runIds.map(() => '?').join(','),
        args = [o.ownerId, ...runIds, o.task.id, o.task.id],
        sql =
          kind === 'tool-detail'
            ? `SELECT data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX} WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND (${TOOL_CONTEXT_JSON.runId} IN (${slots}) OR ${TOOL_CONTEXT_JSON.projectId}=? OR ${TOOL_CONTEXT_JSON.sessionId}=?)`
            : `SELECT data FROM records INDEXED BY records_owner WHERE kind='${kind}' AND owner=? AND (json_extract(data,'$.runId') IN (${slots}) OR json_extract(data,'$.projectId')=? OR json_extract(data,'$.sessionId')=? OR (json_extract(data,'$.projectId')=? AND (json_extract(data,'$.runId') IS NULL OR json_extract(data,'$.runId')='' OR json_extract(data,'$.runId')=0)))`;
      if (kind !== 'tool-detail') args.push(o.task.projectId);
      const rows = o.store.db.prepare(sql).all(...args) as { data: string }[];
      for (const r of rows) {
        const value = JSON.parse(r.data) as Record<string, any>;
        const status = kind === 'tool-detail' ? value.state : value.status;
        localTaskEffects.push({ kind, id: value.id, status, sha256: digest(value) });
        if (!['completed', 'passed', 'failed', 'cancelled'].includes(status))
          reasons.push('task_local_effect_pending');
      }
    }
  } catch (error) {
    o.signal?.throwIfAborted();
    reasons.push('scope_evidence_invalid');
  }
  const unique = [...new Set(reasons)],
    confirmed = unique.length === 0,
    scope = {
      ownerId: o.ownerId,
      projectId: o.goal.projectId,
      sessionId: o.goal.sessionId,
      goalId: o.goal.id,
      contractHash: o.goal.contractHash!,
      taskId: o.task.id,
      taskSha256: digest(o.task),
      privateSourceSha256: o.task.branchSha256,
    },
    taskEvidence = {
      scope,
      executionRunIds: runIds,
      execution,
      sourceContractSha256: hash(o.task.role.deliveryContract ?? ''),
      localTaskEffects: [...localTaskEffects].sort((a, b) =>
        (a.kind + a.id).localeCompare(b.kind + b.id),
      ),
      relatedExternal: classifications
        .filter((c) => c.relation === 'task')
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
  const { taskSha256: _taskSnapshot, ...stableScope } = scope;
  const readinessFacts = {
    scope: { ...stableScope, contractHash: o.task.goalBinding?.contractHash },
    sourceContractSha256: taskEvidence.sourceContractSha256,
    deliveryBinding: {
      baseSha256: o.task.baseSha256,
      sourceBinding: o.task.sourceBinding,
      writePaths: [...o.task.writePaths].sort(),
      changes: [...o.task.changes].sort((a, b) => a.path.localeCompare(b.path)),
    },
    executionRunIds: runIds,
    execution,
    localTaskEffects: taskEvidence.localTaskEffects.map(({ sha256: _, ...e }) => e),
    relatedExternal: taskEvidence.relatedExternal.map((c) => ({
      id: c.id,
      status: c.status,
      requestId: c.requestId,
      origin: c.origin,
      registeredRun: c.registeredRun,
    })),
  };
  const observedOrigins = [
    ...new Map(originals.map((r) => [r.kind + '\0' + r.id, r])).values(),
  ].sort((a, b) => (a.kind + a.id).localeCompare(b.kind + b.id));
  const proof: SubagentSourceExternalConfirmation = {
    protocol: 'subagent-source-external-scope-v1',
    ...scope,
    ...(review ? { currentReview: sourceReviewProjection(review) } : {}),
    mainRunId: o.mainRunId,
    decision: o.decision,
    confirmed,
    reasons: unique,
    executionRunIds: runIds,
    execution,
    classifications,
    observedOrigins,
    localTaskEffects,
    causalEvidenceKey: digest({ taskEvidence, classifications, observedOrigins }),
    ...(confirmed ? { readinessKey: digest(readinessFacts) } : {}),
    coverage: o.emptyGameArtAttempt
      ? 'empty-game-art-external-scope-only'
      : 'source-disposition-external-scope-only',
    filesApplied: false,
    taskSettled: false,
    grantsPermissions: false,
    grantsReplay: false,
    grantsCompletion: false,
    feeState: 'not-assessed',
  };
  for (const c of classifications)
    if (c.registeredRun && c.registeredRun.kind !== 'task-execution')
      originals.push({
        kind: c.registeredRun.kind,
        id: c.registeredRun.id,
        sha256: c.registeredRun.sha256,
      });
  minted.set(proof, { sha256: digest(proof), originalRows: originals, source: o.source,
    reviewSha256: review?.sha256 });
  return freeze(proof);
}
/** An archived/JSON/model copy is not a fresh confirmation. The existing caller
 * must still verify current directory grants, source CAS and user permissions. */
export function assertFreshSubagentSourceExternalScope(
  proof: Readonly<SubagentSourceExternalConfirmation>,
  o: Pick<
    SubagentSourceExternalInput,
    'store' | 'ownerId' | 'task' | 'goal' | 'mainRunId' | 'decision' | 'emptyGameArtAttempt'
  >,
) {
  const m = minted.get(proof);
  if (
    !m ||
    m.sha256 !== digest(proof) ||
    proof.ownerId !== o.ownerId ||
    proof.taskId !== o.task.id ||
    proof.taskSha256 !== digest(o.task) ||
    proof.goalId !== o.goal.id ||
    proof.projectId !== o.goal.projectId ||
    proof.sessionId !== o.goal.sessionId ||
    proof.contractHash !== o.goal.contractHash ||
    proof.mainRunId !== o.mainRunId ||
    proof.decision !== o.decision ||
    (proof.coverage === 'empty-game-art-external-scope-only') !== (o.emptyGameArtAttempt === true)
  )
    throw Error('Untrusted source external-scope confirmation');
  const task = row(o.store, o.ownerId, 'subagent-task', o.task.id),
    goal = row(o.store, o.ownerId, 'agent-goal', o.goal.id),
    main = row(o.store, o.ownerId, 'run', o.mainRunId);
  if (
    !task ||
    digest(task.value) !== proof.taskSha256 ||
    !goal ||
    goal.value.status !== 'active' ||
    goal.value.currentRunId !== proof.mainRunId ||
    goal.value.contractHash !== proof.contractHash ||
    goal.value.projectId !== proof.projectId ||
    goal.value.sessionId !== proof.sessionId ||
    ['unknown', 'exhausted'].includes(goal.value.creditState?.status) ||
    ['blocked', 'budget_limited', 'rebase'].includes(goal.value.runtime?.action) ||
    !main ||
    main.value.status !== 'running' ||
    main.value.workMode !== 'goal' ||
    !sameScope(main.value, o)
  )
    throw Error('Source external-scope confirmation became stale');
  const project = row(o.store, o.ownerId, 'project', proof.projectId);
  if (project?.value.access !== 'write' || project.value.status === 'archived')
    throw Error('Source external-scope authorization became stale');
  if (m.reviewSha256 && readSubagentSourceReview(o.store, o.ownerId, o.task, o.goal, m.source)?.sha256 !== m.reviewSha256)
    throw Error('Current source review became stale');
  for (const ref of m.originalRows)
    if (row(o.store, o.ownerId, ref.kind, ref.id)?.ref.sha256 !== ref.sha256)
      throw Error('Original external intent changed after confirmation');
  return proof.confirmed;
}
