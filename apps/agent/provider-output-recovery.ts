import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, ModelConfig, Run } from '../../packages/shared/types.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';
import {
  outputLimitHash,
  verifyProviderOutputLimitHint,
  type ProviderOutputLimitObservation,
} from '../../packages/shared/provider-output-limit.ts';
import { readGoalFailureRecoveryJournal } from './goal-failure-recovery.ts';

const digest = (value: unknown) => outputLimitHash(JSON.stringify(value));
export const OUTPUT_LIMIT_TRACE_INDEX = 'provider_output_trace_scope_v1';
export const OUTPUT_LIMIT_ATTEMPT_INDEX = 'provider_output_attempt_v1';
const traceId = "CASE WHEN json_valid(data) THEN json_extract(data,'$.traceId') END";
const sequence = "CASE WHEN json_valid(data) THEN json_extract(data,'$.sequence') END";
const eventKind = "CASE WHEN json_valid(data) THEN json_extract(data,'$.kind') END";
const spanId = "CASE WHEN json_valid(data) THEN json_extract(data,'$.spanId') END";
const attemptKinds = `(${eventKind}) IN ('model.output_limit.observed','model.attempt.started','model.attempt.finished')`;
export const OUTPUT_LIMIT_TRACE_RANGE_SQL = `SELECT data FROM records INDEXED BY ${OUTPUT_LIMIT_TRACE_INDEX} WHERE kind='trace-event' AND owner=? AND (${traceId})=? AND (${sequence}) BETWEEN ? AND ? ORDER BY (${sequence})`;
/** Metadata-only indexes, installed at host startup; no original record changes. */
export function installProviderOutputRecoveryIndex(store: Pick<Store, 'db'>) {
  store.db.exec(
    `CREATE INDEX IF NOT EXISTS ${OUTPUT_LIMIT_TRACE_INDEX} ON records(owner,${traceId},${sequence}) WHERE kind='trace-event'`,
  );
  store.db.exec(
    `CREATE INDEX IF NOT EXISTS ${OUTPUT_LIMIT_ATTEMPT_INDEX} ON records(owner,${traceId},${eventKind},${spanId},${sequence}) WHERE kind='trace-event' AND ${attemptKinds}`,
  );
}

/** Read only the failed Main selected by the real recovery journal. Tool text,
 * legacy400s, summaries and another owner's/run's hint cannot supply this budget. */
export function readProviderOutputLimitForRecovery(input: {
  store: Pick<Store, 'get' | 'db'>;
  ownerId: string;
  goal: AgentGoal;
  currentRunId: string;
  model: ModelConfig;
  apiUrl: string;
  token: string;
}) {
  const { store, ownerId: owner, goal, currentRunId, model } = input;
  if (goal.status !== 'active' || goal.currentRunId !== currentRunId || !goal.contractHash) return;
  const current = store.get<Run>('run', currentRunId, owner);
  if (
    !current ||
    current.status !== 'running' ||
    current.workMode !== 'goal' ||
    current.goalId !== goal.id ||
    current.sessionId !== goal.sessionId ||
    current.projectId !== goal.projectId
  )
    return;
  const recovery = readGoalFailureRecoveryJournal(store, owner, goal);
  if (!recovery || recovery.state.status !== 'active') return;
  const sourceId = recovery.state.sourceRunId;
  if (sourceId === currentRunId || sourceId === goal.id) return;
  const source = store.get<Run>('run', sourceId, owner);
  if (
    !source ||
    !['failed', 'interrupted'].includes(source.status) ||
    source.workMode !== 'goal' ||
    source.goalId !== goal.id ||
    source.sessionId !== goal.sessionId ||
    source.projectId !== goal.projectId
  )
    return;
  const hintRow = store.db
    .prepare(
      `SELECT data FROM records INDEXED BY ${OUTPUT_LIMIT_ATTEMPT_INDEX} WHERE kind='trace-event' AND ${attemptKinds} AND owner=? AND (${traceId})=? AND (${eventKind})='model.output_limit.observed' ORDER BY (${sequence}) DESC LIMIT 1`,
    )
    .get(owner, sourceId);
  if (!hintRow) return;
  const selected = JSON.parse(String(hintRow.data)) as TraceEvent;
  function boundary(kind: string) {
    const row = store.db
      .prepare(
        `SELECT data FROM records INDEXED BY ${OUTPUT_LIMIT_ATTEMPT_INDEX} WHERE kind='trace-event' AND ${attemptKinds} AND owner=? AND (${traceId})=? AND (${eventKind})=? AND (${spanId})=? ORDER BY (${sequence}) DESC LIMIT 1`,
      )
      .get(owner, sourceId, kind, selected.spanId);
    return row && (JSON.parse(String(row.data)) as TraceEvent);
  }
  const first = boundary('model.attempt.started');
  const last = boundary('model.attempt.finished');
  if (!first || !last || first.sequence >= selected.sequence || selected.sequence >= last.sequence)
    return;
  const rows = store.db
    .prepare(OUTPUT_LIMIT_TRACE_RANGE_SQL)
    .all(owner, sourceId, first.sequence, last.sequence);
  const events = rows.map((row) => JSON.parse(String(row.data)) as TraceEvent);
  if (
    events.length !== last.sequence - first.sequence + 1 ||
    events[0]?.id !== first.id ||
    events.at(-1)?.id !== last.id ||
    !events.some((value) => value.id === selected.id && value.hash === selected.hash)
  )
    return;
  let previous = first.previousHash;
  for (let index = 0; index < events.length; index++) {
    const { hash, ...body } = events[index];
    if (
      body.traceId !== sourceId ||
      body.sequence !== first.sequence + index ||
      body.previousHash !== previous ||
      digest(body) !== hash
    )
      return;
    previous = hash;
  }
  const head = store.get<TraceHead>('trace-head', sourceId, owner);
  if (
    !head ||
    head.kind !== 'run' ||
    head.ownerId !== owner ||
    head.projectId !== goal.projectId ||
    head.sessionId !== goal.sessionId ||
    head.goalId !== goal.id ||
    head.sequence < last.sequence ||
    head.status !== source.status
  )
    return;
  function payload(event: TraceEvent | undefined) {
    if (!event?.payloadRef) return;
    const value = store.get<{ text: string; sha256: string }>(
      'trace-payload',
      event.payloadRef,
      owner,
    );
    if (
      !value ||
      value.sha256 !== event.payloadSha256 ||
      outputLimitHash(value.text) !== value.sha256
    )
      return;
    return JSON.parse(value.text);
  }
  for (const event of events.toReversed()) {
    if (event.kind !== 'model.output_limit.observed') continue;
    const observation = payload(event) as ProviderOutputLimitObservation | undefined;
    const hint = verifyProviderOutputLimitHint(observation?.hint, input.token);
    if (
      !hint ||
      !observation ||
      observation.complete !== true ||
      observation.grantsRetry !== false ||
      observation.feeState !== 'unverified' ||
      observation.gatewayOrigin !== new URL(input.apiUrl).origin ||
      hint.modelId !== model.modelId ||
      hint.modelRevision !== (model.revision || 0) ||
      hint.scope.ownerId !== owner ||
      hint.scope.projectId !== goal.projectId ||
      hint.scope.sessionId !== goal.sessionId ||
      hint.scope.goalId !== goal.id ||
      hint.scope.contractHash !== goal.contractHash ||
      hint.scope.sourceRunId !== sourceId ||
      event.spanId !== hint.scope.spanId
    )
      continue;
    const same = events.filter((value) => value.spanId === event.spanId);
    const start = payload(same.find((value) => value.kind === 'model.attempt.started'));
    const request = payload(same.find((value) => value.kind === 'model.request'));
    const httpRequest = payload(same.find((value) => value.kind === 'model.http_request'));
    const response = payload(same.find((value) => value.kind === 'model.http_response'));
    const finished = payload(same.find((value) => value.kind === 'model.attempt.finished'));
    if (
      start?.phase !== 'conversation' ||
      start.provider !== 'lightmao:' + model.modelId ||
      request?.max_tokens !== hint.requestedMaxTokens ||
      request.model !== 'doubao' ||
      request.messages?.some(
        (message: { role: string; content: unknown }) =>
          ['system', 'developer'].includes(message.role) &&
          JSON.stringify(message.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      ) ||
      httpRequest?.requestBody?.sha256 !== observation.requestBodySha256 ||
      observation.requestBodySha256 !== hint.gatewayBodySha256 ||
      response?.status !== 400 ||
      response.headers?.requestId !== hint.gatewayRequestId ||
      response.body?.complete !== true ||
      response.body.sha256 !== observation.responseBodySha256 ||
      response.body.observedBytes !== observation.responseBodyBytes ||
      finished?.stopReason !== 'error'
    )
      continue;
    return {
      observation,
      evidenceRef: event.id,
      evidenceSha256: event.hash,
      recoveryEventId: recovery.id,
      sourceRunId: sourceId,
      observedMaxTokens: hint.observedMaxTokens,
      modelId: hint.modelId,
      modelRevision: hint.modelRevision,
    };
  }
}
