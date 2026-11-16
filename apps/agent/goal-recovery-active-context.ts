import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import { ATTEMPT_CONTEXT_INDEX, RECORD_CONTEXT_JSON } from '../../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, ChatMessage, Run } from '../../packages/shared/types.ts';
import type { TraceHead, TraceEvent } from '../../packages/shared/trace.ts';
import type { WorkflowService } from './workflows.ts';
import {
  failureRecoveryProjection,
  readGoalFailureRecoveryJournal,
} from './goal-failure-recovery.ts';
import {
  verifyGoalRecoveryContext,
  type GoalRecoveryContextScope,
  type GoalRecoveryContextVerification,
} from './goal-recovery-context.ts';
import { SESSION_CONTEXT_SOURCES_SQL } from './sessions.ts';

export const GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND = 'goal-recovery-context-envelope';
type Reader = Pick<Store, 'db' | 'get'>;
type Recovery = NonNullable<ReturnType<WorkflowService['failureRecovery']>>;
type RawRef = { kind: string; id: string; rawSha256: string };
type TraceWitness = {
  runId: string;
  sequence: number;
  lastHash: string;
  headerSha256: string;
  prefixSha256: string;
};
interface Envelope {
  id: string;
  protocol: 'goal-recovery-context-envelope-v1';
  scope: GoalRecoveryContextScope;
  verification: GoalRecoveryContextVerification;
  protectedGoalSha256: string;
  originalRefs: RawRef[];
  trace?: TraceWitness;
  sha256: string;
}
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const scopeSchema = z
  .object({
    ownerId: id,
    projectId: id,
    sessionId: id,
    goalId: id,
    runId: id,
    contractHash: sha,
  })
  .strict();
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => digest(JSON.stringify(value));
function fail(classification: string): never {
  throw Object.assign(new Error('恢复上下文核验失败：' + classification), {
    code: 'GOAL_RECOVERY_CONTEXT_INVALID',
    classification,
    statusCode: 409,
    submission: 'not_started',
  });
}
function cancel(signal?: AbortSignal) {
  // A deadline/cancellation says nothing about the integrity of stored facts.
  // Keep it distinct: the host must defer its read-only check, not permanently
  // quarantine an otherwise valid Goal as corrupted.
  if (signal?.aborted)
    throw Object.assign(new Error('恢复上下文核对已取消，等待重新核对。'), {
      code: 'GOAL_RECOVERY_CONTEXT_DEFERRED',
      classification: 'cancelled',
      submission: 'not_started',
    });
}
function read<T>(store: Reader, owner: string, kind: string, key: string) {
  const row = store.db
    .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
    .get(kind, key, owner) as { data: string } | undefined;
  if (!row) return fail(kind + '_missing');
  let value: T;
  try {
    value = JSON.parse(row.data);
  } catch {
    return fail(kind + '_invalid');
  }
  return { value, ref: { kind, id: key, rawSha256: digest(row.data) } };
}
function protectedGoal(goal: AgentGoal) {
  return {
    id: goal.id,
    projectId: goal.projectId,
    sessionId: goal.sessionId,
    objective: goal.objective,
    provider: goal.provider,
    evidencePolicy: goal.evidencePolicy,
    visualMinScore: goal.visualMinScore ?? 70,
    contractHash: goal.contractHash,
    contractVersion: goal.contractVersion,
    contractProvenance: goal.contractProvenance,
    userConstraints: goal.userConstraints || [],
    acceptanceAnchors: goal.acceptanceAnchors || [],
    outlineHash: goal.outlineHash,
    referenceIds: (goal as AgentGoal & { referenceIds?: unknown }).referenceIds,
  };
}
function sessionSources(store: Reader, scope: GoalRecoveryContextScope) {
  const row = store.db.prepare(SESSION_CONTEXT_SOURCES_SQL).get(scope.ownerId, scope.sessionId) as
    { id: string; projectId: string; activeRunId: string | null; messagesJson: string } | undefined;
  if (
    !row ||
    row.id !== scope.sessionId ||
    row.projectId !== scope.projectId ||
    typeof row.messagesJson !== 'string'
  )
    return fail('session_scope_invalid');
  let messages: ChatMessage[];
  try {
    messages = JSON.parse(row.messagesJson);
  } catch {
    return fail('source_invalid');
  }
  if (
    !Array.isArray(messages) ||
    messages.some(
      (message) =>
        !message ||
        !id.safeParse(message.id).success ||
        !['user', 'assistant'].includes(message.role) ||
        typeof message.text !== 'string' ||
        typeof message.at !== 'string' ||
        !['ark', 'demo'].includes(message.mode),
    ) ||
    new Set(messages.map((message) => message.id)).size !== messages.length
  )
    fail('source_invalid');
  return { ...row, messages };
}
/** Exactly the verifier's ordered projection. Unknown/uncommitted bodies never
 * become source authority; only changes to their scoped state/hash references
 * invalidate this witness. This deliberately does not SELECT their raw data. */
function summaryMetadata(store: Reader, scope: GoalRecoveryContextScope) {
  if (
    store.db
      .prepare(
        `SELECT 1 FROM records INDEXED BY ${ATTEMPT_CONTEXT_INDEX} WHERE kind IN ('conversation-attempt','conversation-recomposition-attempt') AND owner=? AND json_valid(data)=0 LIMIT 1`,
      )
      .get(scope.ownerId)
  )
    fail('summary_metadata_changed');
  const rows = store.db
    .prepare(
      `SELECT kind,id,json_extract(data,'$.runId') AS runId,json_extract(data,'$.state') AS state,json_extract(data,'$.outcome') AS outcome,json_extract(data,'$.inputArchiveSha256') AS inputArchiveSha256,json_extract(data,'$.responseArchiveSha256') AS responseArchiveSha256 FROM records INDEXED BY ${ATTEMPT_CONTEXT_INDEX} WHERE kind IN ('conversation-attempt','conversation-recomposition-attempt') AND owner=? AND json_valid(data)=1 AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.sessionId}=? ORDER BY rowid`,
    )
    .all(scope.ownerId, scope.projectId, scope.sessionId);
  const metadata = rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
  );
  return { total: metadata.length, sha256: hash(metadata) };
}
/** The mutable head may advance, but every event through the sealed sequence
 * must still be the same hash-bound prefix. No model payload is adopted here. */
function traceWitness(
  store: Reader,
  scope: GoalRecoveryContextScope,
  signal?: AbortSignal,
): TraceWitness {
  const head = read<TraceHead>(store, scope.ownerId, 'trace-head', scope.runId).value;
  if (
    head.id !== scope.runId ||
    head.runId !== scope.runId ||
    head.ownerId !== scope.ownerId ||
    head.projectId !== scope.projectId ||
    head.sessionId !== scope.sessionId ||
    head.goalId !== scope.goalId ||
    head.kind !== 'run' ||
    !Number.isSafeInteger(head.sequence) ||
    head.sequence < 1 ||
    !sha.safeParse(head.lastHash).success
  )
    fail('run_trace_scope_invalid');
  const rows = store.db
    .prepare(
      "SELECT id,data FROM records WHERE kind='trace-event' AND owner=? AND json_valid(data)=1 AND json_extract(data,'$.traceId')=? ORDER BY json_extract(data,'$.sequence')",
    )
    .all(scope.ownerId, scope.runId) as { id: string; data: string }[];
  let previousHash = '',
    status = 'running';
  const prefix: { id: string; hash: string }[] = [];
  for (const row of rows) {
    cancel(signal);
    const event = JSON.parse(row.data) as TraceEvent,
      { hash: eventHash, ...body } = event;
    if (
      event.id !== row.id ||
      event.traceId !== scope.runId ||
      event.sequence !== prefix.length + 1 ||
      event.previousHash !== previousHash ||
      hash(body) !== eventHash ||
      typeof event.at !== 'string' ||
      typeof event.kind !== 'string'
    )
      fail('run_trace_chain_invalid');
    if (event.kind.startsWith('run.') && event.kind !== 'run.started')
      status = event.status || 'interrupted';
    prefix.push({ id: event.id, hash: eventHash });
    previousHash = eventHash;
  }
  if (
    prefix.length !== head.sequence ||
    previousHash !== head.lastHash ||
    head.updatedAt !== (rows.length && (JSON.parse(rows.at(-1)!.data) as TraceEvent).at) ||
    head.status !== status
  )
    fail('run_trace_head_invalid');
  const { sequence, lastHash, updatedAt: _, status: __, ...header } = head;
  return {
    runId: scope.runId,
    sequence,
    lastHash,
    headerSha256: hash(header),
    prefixSha256: hash(prefix),
  };
}
function assertTraceExtension(
  store: Reader,
  scope: GoalRecoveryContextScope,
  sealed: TraceWitness,
  signal?: AbortSignal,
) {
  const current = traceWitness(store, scope, signal);
  if (current.headerSha256 !== sealed.headerSha256 || current.sequence < sealed.sequence)
    fail('run_trace_prefix_changed');
  const rows = store.db
    .prepare(
      "SELECT id,data FROM records WHERE kind='trace-event' AND owner=? AND json_valid(data)=1 AND json_extract(data,'$.traceId')=? AND json_extract(data,'$.sequence')<=? ORDER BY json_extract(data,'$.sequence')",
    )
    .all(scope.ownerId, scope.runId, sealed.sequence) as { id: string; data: string }[];
  const prefix = rows.map((row) => ({
    id: row.id,
    hash: (JSON.parse(row.data) as TraceEvent).hash,
  }));
  if (
    prefix.length !== sealed.sequence ||
    prefix.at(-1)?.hash !== sealed.lastHash ||
    hash(prefix) !== sealed.prefixSha256
  )
    fail('run_trace_prefix_changed');
}
function inSnapshot<T>(store: Reader, signal: AbortSignal | undefined, callback: () => T): T {
  cancel(signal);
  const point = 'goal_active_context_' + randomUUID().replaceAll('-', '');
  store.db.exec('SAVEPOINT ' + point);
  try {
    const value = callback();
    cancel(signal);
    store.db.exec('RELEASE ' + point);
    return value;
  } catch (error) {
    store.db.exec('ROLLBACK TO ' + point);
    store.db.exec('RELEASE ' + point);
    if (
      ['GOAL_RECOVERY_CONTEXT_INVALID', 'GOAL_RECOVERY_CONTEXT_DEFERRED'].includes(
        (error as { code?: string } | null)?.code || '',
      )
    )
      throw error;
    return fail('context_witness_invalid');
  }
}

/** Only this host producer writes a new envelope. Existing Goal/Run/summary/
 * source rows are read unchanged. Invalid/deferred checks produce no record. */
export function sealGoalRecoveryContext(input: {
  store: Reader;
  scope: GoalRecoveryContextScope;
  signal?: AbortSignal;
}): { verification: GoalRecoveryContextVerification; ref?: string } {
  const { store, scope, signal } = input;
  return inSnapshot(store, signal, () => {
    const verification = verifyGoalRecoveryContext(input);
    if (verification.status !== 'verified') return { verification };
    scopeSchema.parse(scope);
    const goal = read<AgentGoal>(store, scope.ownerId, 'agent-goal', scope.goalId).value;
    const session = sessionSources(store, scope);
    if (
      hash(session.messages) !== verification.source?.messagesSha256 ||
      session.messages.length !== verification.source.count
    )
      fail('source_changed_during_seal');
    const refs = new Map<string, RawRef>();
    const capture = (kind: string, key: string) => {
      cancel(signal);
      const record = read<any>(store, scope.ownerId, kind, key);
      refs.set(kind + ':' + key, record.ref);
      return record.value;
    };
    for (const ref of verification.refs)
      if (!['agent-goal', 'trace-head'].includes(ref.kind)) capture(ref.kind, ref.id);
    for (let version = 1; version <= goal.contractVersion!; version++)
      capture('goal-contract', goal.id + ':v' + version);
    for (const runId of new Set(
      session.messages
        .filter((message) => !message.sample && message.runId)
        .map((message) => message.runId!),
    ))
      capture('run', runId);
    if (verification.memory) {
      const memory = capture('conversation-memory', verification.memory.ref.id);
      const stack = memory.items.flatMap((item: { citationRef?: string }) =>
        item.citationRef ? [item.citationRef] : [],
      ) as string[];
      const visited = new Set<string>();
      while (stack.length) {
        const key = stack.pop()!;
        if (visited.has(key)) continue;
        visited.add(key);
        const record = capture('conversation-citation-node', key);
        if (record.node.kind === 'branch') stack.push(...record.node.children);
      }
    }
    const metadata = summaryMetadata(store, scope);
    if (
      metadata.sha256 !== verification.excludedSummaries.metadataSha256 ||
      metadata.total !== verification.excludedSummaries.total
    )
      fail('summary_metadata_changed');
    const body = {
      protocol: 'goal-recovery-context-envelope-v1' as const,
      scope: { ...scope },
      verification,
      protectedGoalSha256: hash(protectedGoal(goal)),
      originalRefs: [...refs.values()],
      ...(verification.contextOrigin === 'terminated-run'
        ? { trace: traceWitness(store, scope, signal) }
        : {}),
    };
    const unsigned = { id: hash(body), ...body },
      envelope: Envelope = { ...unsigned, sha256: hash(unsigned) };
    store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_goal_recovery_context_envelope_update BEFORE UPDATE ON records WHEN OLD.kind='${GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND}' BEGIN SELECT RAISE(ABORT,'immutable goal recovery context envelope'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_goal_recovery_context_envelope_delete BEFORE DELETE ON records WHEN OLD.kind='${GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND}' BEGIN SELECT RAISE(ABORT,'immutable goal recovery context envelope'); END;`);
    store.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      )
      .run(
        GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND,
        envelope.id,
        scope.ownerId,
        JSON.stringify(envelope),
      );
    if (
      !isDeepStrictEqual(
        read<Envelope>(store, scope.ownerId, GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, envelope.id)
          .value,
        envelope,
      )
    )
      fail('envelope_conflict');
    return { verification, ref: GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND + ':' + envelope.id };
  });
}

/** Read-only active-bound proof. A caller-supplied projection cannot substitute
 * for the actual verified activation journal and its sealed observation ref. */
export function readActiveGoalRecoveryContext(input: {
  store: Reader;
  scope: GoalRecoveryContextScope;
  recovery: Recovery;
  signal?: AbortSignal;
}): GoalRecoveryContextVerification {
  const { store, scope, recovery, signal } = input;
  return inSnapshot(store, signal, () => {
    scopeSchema.parse(scope);
    const goal = read<AgentGoal>(store, scope.ownerId, 'agent-goal', scope.goalId).value;
    if (
      goal.id !== scope.goalId ||
      goal.projectId !== scope.projectId ||
      goal.sessionId !== scope.sessionId ||
      goal.contractHash !== scope.contractHash ||
      goal.currentRunId !== scope.runId ||
      goal.status !== 'active'
    )
      fail('active_goal_scope_invalid');
    const latest = readGoalFailureRecoveryJournal(store, scope.ownerId, goal);
    const plan = store.get<AgentPlan>('agent-plan', scope.sessionId, scope.ownerId);
    if (
      !latest ||
      latest.event !== 'activated' ||
      latest.state.status !== 'active' ||
      !latest.observation ||
      latest.state.snapshotHash !== hash(latest.observation) ||
      !isDeepStrictEqual(recovery, failureRecoveryProjection(latest, plan?.revision || 0))
    )
      fail('activation_invalid');
    const observation = latest.observation;
    if (
      observation.goalId !== scope.goalId ||
      observation.projectId !== scope.projectId ||
      observation.sessionId !== scope.sessionId ||
      observation.contractHash !== scope.contractHash ||
      observation.sourceRunId !== latest.state.sourceRunId ||
      !observation.canonicalVerified ||
      !observation.citationsVerified ||
      observation.permissions !== 'authorized' ||
      observation.connectivity !== 'available'
    )
      fail('activation_scope_invalid');
    const matching = (observation.observationRefs || []).filter((ref) =>
      ref.startsWith(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND + ':'),
    );
    if (matching.length !== 1) fail('envelope_reference_invalid');
    const key = matching[0].slice(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND.length + 1);
    if (!sha.safeParse(key).success) fail('envelope_reference_invalid');
    const envelope = read<Envelope>(
      store,
      scope.ownerId,
      GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND,
      key,
    ).value;
    const { sha256, ...unsigned } = envelope,
      { id: envelopeId, ...body } = unsigned;
    const verification = envelope.verification;
    const { sha256: verificationHash, ...verificationBody } = verification;
    if (
      envelope.id !== key ||
      hash(body) !== envelopeId ||
      hash(unsigned) !== sha256 ||
      envelope.protocol !== 'goal-recovery-context-envelope-v1' ||
      verification.protocol !== 'goal-recovery-context-v1' ||
      verification.status !== 'verified' ||
      verification.citationsVerified !== true ||
      hash(verificationBody) !== verificationHash ||
      !isDeepStrictEqual(envelope.scope, { ...scope, runId: latest.state.sourceRunId }) ||
      !isDeepStrictEqual(envelope.scope, verification.scope) ||
      hash(protectedGoal(goal)) !== envelope.protectedGoalSha256 ||
      scope.runId === envelope.scope.runId
    )
      fail('envelope_invalid');
    const metadata = summaryMetadata(store, envelope.scope);
    if (
      metadata.sha256 !== verification.excludedSummaries.metadataSha256 ||
      metadata.total !== verification.excludedSummaries.total
    )
      fail('summary_metadata_changed');
    for (const ref of envelope.originalRefs) {
      cancel(signal);
      if (read(store, scope.ownerId, ref.kind, ref.id).ref.rawSha256 !== ref.rawSha256)
        fail('original_reference_changed');
    }
    const session = sessionSources(store, scope),
      source = verification.source;
    if (
      !source ||
      session.activeRunId !== scope.runId ||
      session.messages.length <= source.count ||
      hash(session.messages.slice(0, source.count)) !== source.messagesSha256 ||
      hash(session.messages.slice(0, source.count).map((message) => message.id)) !==
        source.idsSha256
    )
      fail('source_prefix_changed');
    const run = read<Run>(store, scope.ownerId, 'run', scope.runId).value;
    const suffix = session.messages.slice(source.count);
    if (
      run.id !== scope.runId ||
      run.goalId !== scope.goalId ||
      run.projectId !== scope.projectId ||
      run.sessionId !== scope.sessionId ||
      run.status !== 'running' ||
      run.mode !== goal.provider ||
      run.workMode !== 'goal' ||
      run.endedAt !== undefined ||
      suffix.some(
        (message) => message.runId !== scope.runId || message.mode !== run.mode || message.sample,
      ) ||
      suffix.filter((message) => message.role === 'user').length !== 1 ||
      suffix[0].role !== 'user' ||
      suffix[0].text !== run.prompt
    )
      fail('current_run_source_invalid');
    // Bind the actual new Main Trace, without accepting child or fabricated Run scope.
    traceWitness(store, scope, signal);
    if (verification.contextOrigin === 'terminated-run') {
      if (!envelope.trace || envelope.trace.runId !== envelope.scope.runId)
        fail('run_trace_witness_missing');
      assertTraceExtension(store, envelope.scope, envelope.trace, signal);
    } else if (
      verification.contextOrigin !== 'initial-goal' ||
      envelope.trace ||
      envelope.scope.runId !== goal.id
    )
      fail('initial_goal_witness_invalid');
    return structuredClone(verification);
  });
}
