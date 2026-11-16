import { createHash } from 'node:crypto';
import {
  TRACE_RECOVERY_INDEX,
  TRACE_RECOVERY_JSON,
  type Store,
} from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';

const KIND = 'unexecuted-subagent-call-v1';
const textHash = (v: string) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => textHash(JSON.stringify(v) ?? 'null');
type ReadStore = Pick<Store, 'get' | 'db'>;
export interface UnexecutedSubagentCall {
  id: string;
  sha256: string;
  protocol: 'unexecuted-subagent-call-v1';
  ownerId: string;
  taskId: string;
  projectId: string;
  sessionId: string;
  goalBinding?: SubAgentTask['goalBinding'];
  executionRunId: string;
  archiveRef: string;
  archiveSha256: string;
  toolCallId: string;
  name: string;
  traceId: string;
  traceSequence: number;
  traceLastHash: string;
  endEventId: string;
  modelResultEventId: string;
  modelResultPayloadSha256: string;
  stopReason: 'aborted' | 'error';
  dispatch: 'not_started';
  replayAllowed: false;
  feeState: 'not-assessed';
  grantsAcceptance: false;
}
const minted = new WeakMap<object, { sha256: string; store: ReadStore }>();

/** Host-only proof, never a model-authored flag or a change to the old archive. */
export function isUnexecutedSubagentCall(
  proof: UnexecutedSubagentCall | undefined,
  owner: string,
  detail: ToolDetail,
) {
  if (!proof) return false;
  const issued = minted.get(proof);
  return (
    !!issued &&
    issued.sha256 === digest(proof) &&
    proof.ownerId === owner &&
    proof.ownerId === detail.ownerId &&
    proof.archiveRef === detail.id &&
    proof.archiveSha256 === detail.sha256 &&
    proof.taskId === detail.projectId &&
    proof.taskId === detail.sessionId &&
    proof.executionRunId === detail.runId &&
    proof.toolCallId === detail.toolCallId &&
    proof.name === detail.name
  );
}

/** Verify a closed original Trace prefix. A later resumed attempt may append
 * events but cannot turn an earlier non-dispatched draft into an old execution.
 * All payloads and links must verify within a bounded, indexed task-only scan. */
export function observeUnexecutedSubagentCalls(
  store: ReadStore,
  owner: string,
  task: SubAgentTask,
  runIds: ReadonlySet<string>,
  details: readonly ToolDetail[],
  signal?: AbortSignal,
): UnexecutedSubagentCall[] {
  signal?.throwIfAborted();
  const head = store.get<TraceHead>('trace-head', task.id, owner);
  if (
    !head ||
    head.id !== task.id ||
    head.ownerId !== owner ||
    head.kind !== 'subagent' ||
    head.runId !== task.id ||
    head.projectId !== task.projectId ||
    head.sessionId !== task.sessionId ||
    head.parentTraceId !== task.parentRunId ||
    (head.goalId !== undefined && head.goalId !== task.goalBinding?.goalId)
  )
    return [];
  const proofs: UnexecutedSubagentCall[] = [];
  let scannedBytes = 0;
  // Excess candidates remain unknown for a later reconciliation; this is a
  // bounded evidence scan, never a bound on the Agent's execution steps.
  for (const detail of details.slice(0, 16)) {
    if (scannedBytes >= 64 * 1024 * 1024) break;
    signal?.throwIfAborted();
    if (
      detail.ownerId !== owner ||
      detail.projectId !== task.id ||
      detail.sessionId !== task.id ||
      !runIds.has(detail.runId) ||
      !['running', 'unknown'].includes(detail.state) ||
      detail.id !== textHash(`${task.id}\0${detail.runId}\0${detail.toolCallId}`)
    )
      continue;
    const id = digest([KIND, owner, detail.id, detail.sha256]),
      old = store.get<UnexecutedSubagentCall>(KIND, id, owner);
    if (old) {
      const { sha256, ...unsigned } = old;
      if (old.id !== id || digest(unsigned) !== sha256) continue;
    }
    const limit = old?.traceSequence ?? head.sequence;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 20000 ||
      limit > head.sequence ||
      (!old && !['interrupted', 'failed'].includes(head.status))
    )
      continue;
    const payload = store.get<{ id: string; text: string }>('tool-payload', detail.id, owner);
    if (!payload || payload.id !== detail.id || textHash(payload.text) !== detail.sha256) continue;
    let archive: { arguments: unknown; result: unknown; status: string };
    try {
      archive = JSON.parse(payload.text);
    } catch {
      continue;
    }
    if (archive.result !== null || archive.status !== 'awaiting_result') continue;
    const events = (
      store.db
        .prepare(
          `SELECT data FROM records INDEXED BY ${TRACE_RECOVERY_INDEX}
       WHERE kind='trace-event' AND owner=? AND ${TRACE_RECOVERY_JSON.traceId}=?
       AND ${TRACE_RECOVERY_JSON.sequence}<=? ORDER BY ${TRACE_RECOVERY_JSON.sequence} LIMIT ?`,
        )
        .all(owner, task.id, limit, limit + 1) as { data: string }[]
    ).map((r) => JSON.parse(r.data) as TraceEvent);
    if (events.length !== limit) continue;
    let previous = '',
      valid = true,
      dispatched = false;
    const results: { event: TraceEvent; value: any }[] = [],
      started = new Set<string>();
    for (const [index, event] of events.entries()) {
      signal?.throwIfAborted();
      const { hash, ...unsigned } = event;
      if (
        event.traceId !== task.id ||
        event.sequence !== index + 1 ||
        event.previousHash !== previous ||
        digest(unsigned) !== hash
      ) {
        valid = false;
        break;
      }
      previous = hash;
      if (event.toolDetailRef === detail.id) dispatched = true;
      if (!event.payloadRef) {
        if (event.kind.startsWith('tool.') || event.kind === 'model.attempt.finished')
          valid = false;
        continue;
      }
      const p = store.get<{ text: string; sha256: string }>(
        'trace-payload',
        event.payloadRef,
        owner,
      );
      if (
        !p ||
        typeof p.text !== 'string' ||
        (scannedBytes += Buffer.byteLength(p.text)) > 64 * 1024 * 1024 ||
        textHash(p.text) !== p.sha256 ||
        p.sha256 !== event.payloadSha256
      ) {
        valid = false;
        break;
      }
      let v: any;
      try {
        v = JSON.parse(p.text);
      } catch {
        valid = false;
        break;
      }
      if (!v || typeof v !== 'object' || Array.isArray(v)) {
        if (event.kind.startsWith('tool.') || event.kind.startsWith('model.attempt.'))
          valid = false;
        continue;
      }
      if (event.kind === 'model.attempt.started') started.add(event.spanId);
      if (
        event.kind.startsWith('tool.') &&
        (v.toolCallId === detail.toolCallId || v.toolDetailRef === detail.id)
      )
        dispatched = true;
      if (event.kind === 'model.attempt.finished') {
        for (const call of Array.isArray(v.content) ? v.content : [])
          if (call.type === 'toolCall' && call.id === detail.toolCallId)
            results.push({ event, value: { ...v, call } });
      }
    }
    const end = events.at(-1),
      result = results[0];
    if (
      !valid ||
      dispatched ||
      results.length !== 1 ||
      !result ||
      !end ||
      end.kind !== 'run.finished' ||
      !['interrupted', 'failed'].includes(end.status || '') ||
      previous !== (old?.traceLastHash ?? head.lastHash) ||
      !started.has(result.event.spanId) ||
      !['aborted', 'error'].includes(result.value.stopReason) ||
      result.event.status !== result.value.stopReason ||
      result.value.call.name !== detail.name ||
      digest(result.value.call.arguments) !== digest(archive.arguments)
    )
      continue;
    const unsigned: Omit<UnexecutedSubagentCall, 'sha256'> = {
      id,
      protocol: KIND,
      ownerId: owner,
      taskId: task.id,
      projectId: task.projectId,
      sessionId: task.sessionId,
      ...(task.goalBinding ? { goalBinding: task.goalBinding } : {}),
      executionRunId: detail.runId,
      archiveRef: detail.id,
      archiveSha256: detail.sha256,
      toolCallId: detail.toolCallId,
      name: detail.name,
      traceId: task.id,
      traceSequence: limit,
      traceLastHash: previous,
      endEventId: end.id,
      modelResultEventId: result.event.id,
      modelResultPayloadSha256: result.event.payloadSha256!,
      stopReason: result.value.stopReason,
      dispatch: 'not_started',
      replayAllowed: false,
      feeState: 'not-assessed',
      grantsAcceptance: false,
    };
    const proof = { ...unsigned, sha256: digest(unsigned) };
    if (old && digest(old) !== digest(proof)) continue;
    const current = store.get<TraceHead>('trace-head', task.id, owner);
    if (!current || current.sequence !== head.sequence || current.lastHash !== head.lastHash)
      continue;
    const text = JSON.stringify(proof);
    store.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      )
      .run(KIND, id, owner, text);
    const saved = store.db
      .prepare('SELECT owner,data FROM records WHERE kind=? AND id=?')
      .get(KIND, id) as { owner: string; data: string };
    if (saved.owner !== owner || saved.data !== text)
      throw Error('UNEXECUTED_CALL_IMMUTABLE_CONFLICT');
    minted.set(proof, { sha256: digest(proof), store });
    proofs.push(proof);
  }
  return proofs;
}
