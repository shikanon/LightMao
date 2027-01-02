import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';

export const NO_DELIVERY_KIND = 'subagent-no-delivery';
export const METHOD_ATTEMPT_KIND = 'subagent-method-attempt';
export const subagentDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textDigest = (value: string) => createHash('sha256').update(value).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z.string().min(1).max(256);
const binding = z.object({ goalId: id, contractHash: sha }).strict();
const receiptSchema = z
  .object({
    id: sha,
    version: z.literal(1),
    kind: z.literal('no_delivery'),
    ownerId: id,
    projectId: id,
    sessionId: id,
    taskId: id,
    parentRunId: id,
    sourceRunId: id,
    roleId: id,
    goalBinding: binding,
    at: z.iso.datetime(),
    originalTask: z.record(z.string(), z.unknown()),
    originalTaskSha256: sha,
    settledTaskSha256: sha,
    baseSha256: sha,
    branchSha256: sha,
    freshBranchSha256: sha,
    currentSourceSha256: sha,
    currentContractSha256: sha,
    externalStateConfirmed: z.literal(true),
    deliveryAccepted: z.literal(false),
    filesApplied: z.literal(false),
    coverage: z.literal('source-delta-only').optional(),
    cloudArtifacts: z.literal('not-assessed').optional(),
    deliveryScopeSha256: sha.optional(),
    mediaEffects: z.object({ readinessKey: sha, causalEvidenceKey: sha }).strict().optional(),
    sha256: sha,
  })
  .strict();
export type SubagentNoDeliveryReceipt = z.infer<typeof receiptSchema>;
export interface SubagentSettlementProjection {
  settled: boolean;
  sourceDisposition?: {
    decision: 'rework' | 'reject';
    receiptRef: string;
    sha256: string;
    coverage: 'source-delivery-decision-only';
    cloudArtifacts: 'not-assessed';
    runtimeAcceptance: 'not-assessed';
    grantsAcceptance: false;
  };
  noDelivery?: {
    kind: 'no_delivery';
    receiptRef: string;
    sha256: string;
    coverage: 'source-delta-only';
    cloudArtifacts: 'not-assessed';
    mediaEffects?: SubagentNoDeliveryReceipt['mediaEffects'];
  };
}

/** A frozen host game-art attempt can be retired independently of the reusable
 * reviews and media it produced. Only the exact empty text handoff is covered. */
export function isReportedGameArtTask(task: SubAgentTask) {
  return (
    task.status === 'reported' &&
    task.role?.id === 'assets' &&
    task.role.kind === 'implementer' &&
    !!task.orchestrationId &&
    !!task.role.deliveryContract &&
    task.acceptance === task.role.deliveryContract &&
    Array.isArray(task.role.capabilities) &&
    task.role.capabilities.includes('project') &&
    task.role.capabilities.some((capability) => ['image', 'video', 'audio'].includes(capability)) &&
    Array.isArray(task.writePaths) &&
    task.writePaths.length === 1 &&
    task.writePaths[0] === 'handoffs/assets/' &&
    Array.isArray(task.role.writePaths) &&
    task.role.writePaths.includes(task.writePaths[0])
  );
}

export function isEmptyGameArtAttempt(task: SubAgentTask) {
  return (
    isReportedGameArtTask(task) &&
    Array.isArray(task.changes) &&
    task.changes.length === 0 &&
    !!task.baseSha256 &&
    task.baseSha256 === task.branchSha256 &&
    task.sourceBinding?.sourceSha256 === task.baseSha256
  );
}

/** No text/Trace is rewritten. A stale task is settled only by a complete host
 * receipt sealing its exact original and resulting record, never by a model flag. */
export function readNoDeliveryReceipt(
  store: Pick<Store, 'get'>,
  owner: string,
  project: string,
  task: SubAgentTask,
): SubagentNoDeliveryReceipt | undefined {
  if (task.status !== 'stale' || !task.noDeliveryReceiptRef || task.cancellation || task.userStop)
    return;
  const parsed = receiptSchema.safeParse(
    store.get(NO_DELIVERY_KIND, task.noDeliveryReceiptRef, owner),
  );
  if (!parsed.success) return;
  const r = parsed.data,
    { sha256, ...unsigned } = r,
    original = r.originalTask;
  if (
    subagentDigest(unsigned) !== sha256 ||
    r.id !== task.noDeliveryReceiptRef ||
    r.ownerId !== owner ||
    r.projectId !== project ||
    task.projectId !== project ||
    r.taskId !== task.id ||
    r.sessionId !== task.sessionId ||
    r.parentRunId !== task.parentRunId ||
    r.roleId !== task.role.id ||
    r.goalBinding.goalId !== task.goalBinding?.goalId ||
    r.goalBinding.contractHash !== task.goalBinding?.contractHash ||
    original.id !== task.id ||
    original.projectId !== project ||
    original.sessionId !== task.sessionId ||
    original.parentRunId !== task.parentRunId ||
    original.status !== 'reported' ||
    original.cancellation ||
    original.userStop ||
    !Array.isArray(original.changes) ||
    original.changes.length ||
    task.changes.length ||
    (r.mediaEffects !== undefined && !isEmptyGameArtAttempt(original as unknown as SubAgentTask)) ||
    subagentDigest(original) !== r.originalTaskSha256 ||
    subagentDigest(task) !== r.settledTaskSha256 ||
    subagentDigest({
      ...original,
      status: 'stale',
      noDeliveryReceiptRef: r.id,
      updatedAt: r.at,
    }) !== r.settledTaskSha256 ||
    r.baseSha256 !== original.baseSha256 ||
    r.branchSha256 !== original.branchSha256 ||
    r.baseSha256 !== r.branchSha256 ||
    r.baseSha256 !== r.freshBranchSha256 ||
    task.baseSha256 !== r.baseSha256 ||
    task.branchSha256 !== r.branchSha256
  )
    return;
  return r;
}

export interface SubagentExecutionMethod {
  version: 1;
  projectSearchProtocol: 'project-search-v1';
  /** Actual current role/plugin intersection, supplied by the trusted host. */
  tools: readonly string[];
}
export interface ProjectSearchMethodProof {
  version: 1;
  kind: 'new_project_search';
  methodKey: string;
  previousTaskId: string;
  traceId: string;
  traceLastHash: string;
  eventCount: number;
  requestCount: number;
  requestSetSha256: string;
  previousToolsSha256: string;
}
const proofSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal('new_project_search'),
    methodKey: sha,
    previousTaskId: id,
    traceId: id,
    traceLastHash: sha,
    eventCount: z.number().int().min(1).max(20000),
    requestCount: z.number().int().min(1).max(20000),
    requestSetSha256: sha,
    previousToolsSha256: sha,
  })
  .strict();
const attemptSchema = z
  .object({
    id: sha,
    version: z.literal(1),
    kind: z.literal('project_search_v1'),
    ownerId: id,
    projectId: id,
    sessionId: id,
    goalId: id,
    goalContractHash: sha,
    roleId: id,
    workSpecKey: sha,
    methodKey: sha,
    previousTaskId: id,
    proof: proofSchema,
    dispatchId: sha,
    parentRunId: id,
    at: z.iso.datetime(),
    sha256: sha,
  })
  .strict();
export function readProjectSearchAttempt(store: Pick<Store, 'get'>, owner: string, ref: string) {
  const parsed = attemptSchema.safeParse(store.get(METHOD_ATTEMPT_KIND, ref, owner));
  if (!parsed.success) return;
  const r = parsed.data,
    { sha256, ...unsigned } = r;
  if (
    subagentDigest(unsigned) !== sha256 ||
    r.id !== ref ||
    r.ownerId !== owner ||
    r.methodKey !== r.proof.methodKey ||
    r.previousTaskId !== r.proof.previousTaskId ||
    r.previousTaskId !== r.proof.traceId ||
    r.id !==
      subagentDigest([
        'subagent-method-attempt-v1',
        owner,
        r.projectId,
        r.sessionId,
        r.goalId,
        r.roleId,
        r.workSpecKey,
        r.methodKey,
      ])
  )
    return;
  return r;
}
const methodSchema = z
  .object({
    version: z.literal(1),
    projectSearchProtocol: z.literal('project-search-v1'),
    tools: z.array(z.string().min(1).max(128)).min(1).max(256),
  })
  .strict();

/** Prove a mechanism change from complete, hash-verified historical HTTP wire.
 * No provider request, model prose, source edit, timestamp or runtime build hash
 * can manufacture this ticket. A scan-budget failure means unproved, not absent. */
export function readSubagentExecutionScope(
  store: Pick<Store, 'get' | 'db'>,
  owner: string,
  task: SubAgentTask,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const head = store.get<TraceHead>('trace-head', task.id, owner);
  if (
    !head ||
    head.id !== task.id ||
    head.runId !== task.id ||
    head.ownerId !== owner ||
    head.projectId !== task.projectId ||
    head.sessionId !== task.sessionId ||
    head.parentTraceId !== task.parentRunId ||
    head.kind !== 'subagent' ||
    head.status !== 'reported' ||
    (head.goalId !== undefined && head.goalId !== task.goalBinding?.goalId) ||
    !Number.isSafeInteger(head.sequence) ||
    head.sequence < 1 ||
    head.sequence > 20000
  )
    return;
  const events = (
    store.db
      .prepare(
        "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? ORDER BY json_extract(data,'$.sequence') LIMIT ?",
      )
      .all(owner, task.id, head.sequence + 1) as { data: string }[]
  ).map((row) => JSON.parse(row.data) as TraceEvent);
  if (events.length !== head.sequence) return;
  const requests: Array<{ eventId: string; payloadRef: string; sha256: string }> = [];
  const tools = new Set<string>();
  let guided: { spanId: string; names: string[] } | undefined;
  let previous = '',
    totalBytes = 0;
  for (const [index, event] of events.entries()) {
    signal?.throwIfAborted();
    const { hash, ...unsigned } = event;
    if (
      event.sequence !== index + 1 ||
      event.previousHash !== previous ||
      subagentDigest(unsigned) !== hash
    )
      return;
    previous = hash;
    if (!event.payloadRef) {
      if (event.kind === 'model.request') return;
      continue;
    }
    const payload = store.get<{ text: string; sha256: string }>(
      'trace-payload',
      event.payloadRef,
      owner,
    );
    if (
      !payload ||
      typeof payload.text !== 'string' ||
      (totalBytes += Buffer.byteLength(payload.text)) > 64 * 1024 * 1024 ||
      textDigest(payload.text) !== payload.sha256 ||
      payload.sha256 !== event.payloadSha256
    )
      return;
    // Resolve the compact invocation declaration only from its authenticated
    // host projection in this very span. Missing evidence is never a grant.
    if (event.kind === 'context.tools.declared') {
      guided = undefined;
      try {
        const { guidedTools } = JSON.parse(payload.text);
        if (Array.isArray(guidedTools) && guidedTools.length && guidedTools.length <= 256 &&
            guidedTools.every(name => typeof name === 'string' && name.length && name.length <= 128))
          guided = { spanId: event.spanId, names: guidedTools };
      } catch { return; }
    }
    if (event.kind !== 'model.request') continue;
    let wire: unknown;
    try {
      wire = JSON.parse(payload.text);
    } catch {
      return;
    }
    if (
      !wire ||
      typeof wire !== 'object' ||
      !Array.isArray((wire as { messages?: unknown }).messages)
    )
      return;
    const declarations = (wire as { tools?: unknown }).tools;
    if (declarations !== undefined && !Array.isArray(declarations)) return;
    for (const declaration of (declarations || []) as unknown[]) {
      const name = (declaration as { function?: { name?: unknown } })?.function?.name;
      if (typeof name !== 'string' || !name || name.length > 128) return;
      if (name === 'invoke_capability') {
        if (!guided || guided.spanId !== event.spanId) return;
        for (const target of guided.names) tools.add(target);
      } else tools.add(name);
    }
    guided = undefined;
    requests.push({ eventId: event.id, payloadRef: event.payloadRef, sha256: payload.sha256 });
  }
  if (!requests.length || previous !== head.lastHash || events.at(-1)?.kind !== 'run.finished')
    return;
  return {
    traceId: head.id,
    traceLastHash: head.lastHash,
    eventCount: events.length,
    requestCount: requests.length,
    requestSetSha256: subagentDigest(requests),
    tools: [...tools].sort(),
  };
}

export function proveNewProjectSearch(
  store: Pick<Store, 'get' | 'db'>,
  owner: string,
  task: SubAgentTask,
  current: SubagentExecutionMethod | undefined,
  signal?: AbortSignal,
): ProjectSearchMethodProof | undefined {
  signal?.throwIfAborted();
  const method = methodSchema.safeParse(current);
  if (!method.success || !method.data.tools.includes('search_project')) return;
  const scope = readSubagentExecutionScope(store, owner, task, signal);
  if (!scope || scope.tools.includes('search_project')) return;
  return {
    version: 1,
    kind: 'new_project_search',
    methodKey: subagentDigest({
      kind: 'project_search',
      protocol: method.data.projectSearchProtocol,
    }),
    previousTaskId: task.id,
    traceId: scope.traceId,
    traceLastHash: scope.traceLastHash,
    eventCount: scope.eventCount,
    requestCount: scope.requestCount,
    requestSetSha256: scope.requestSetSha256,
    previousToolsSha256: subagentDigest(scope.tools),
  };
}
