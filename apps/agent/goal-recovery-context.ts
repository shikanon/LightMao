import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import {
  ATTEMPT_CONTEXT_INDEX,
  MEMORY_CONTEXT_INDEX,
  RECORD_CONTEXT_JSON,
} from '../../packages/shared/store.ts';
import { type AgentGoal, type ChatMessage, type Run, isHistoricalUser } from '../../packages/shared/types.ts';
import { goalSummaryRecoveryVisibleLimit } from '../../packages/shared/model-budget.ts';
import { SESSION_CONTEXT_SOURCES_SQL } from './sessions.ts';
import {
  modelVisibleSummaryItems,
  standardSummaryVisibleChars,
  storedConversationMemoryItemSchema,
  type StoredConversationMemoryItem,
} from './conversation-summary-lineage.ts';
import { readGoalAmendmentLineage } from './goal-scoped-amendment.ts';

export interface GoalRecoveryContextScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  runId: string;
  contractHash: string;
}
type Ref = { kind: string; id: string; sha256: string; rawSha256?: string };
type Excluded = {
  kind: string;
  id: string;
  runId: string;
  state: string;
  outcome?: string;
  inputArchiveSha256?: string;
  responseArchiveSha256?: string;
};
export interface GoalRecoveryContextVerification {
  protocol: 'goal-recovery-context-v1';
  scope: GoalRecoveryContextScope;
  status: 'verified' | 'deferred' | 'invalid';
  citationsVerified: boolean;
  contextOrigin: 'terminated-run' | 'initial-goal';
  errorClass?: string;
  refs: Ref[];
  source?: { count: number; messagesSha256: string; sourcesSha256: string; idsSha256: string };
  memory?: {
    ref: Ref;
    sourceCount: number;
    sourceHash: string;
    itemsSha256: string;
    workRef: Ref;
    citationRoots: number;
    citationNodes: number;
  };
  excludedSummaries: { total: number; refs: Excluded[]; omitted: number; metadataSha256: string };
  ordinaryPrepareBarrier: {
    status: 'not_observed' | 'present' | 'unknown';
    refs: string[];
    omitted: number;
  };
  normalMainPrepareStillRequired: true;
  grantsSummaryReplay: false;
  grantsAcceptance: false;
  sha256: string;
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => digest(JSON.stringify(value));
// Citation v1 canonicalizes object keys; Work/Memory preserve original JSON order.
function graphHash(value: unknown): string {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(ordered)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, item]) => [key, ordered(item)]),
          )
        : value;
  return hash(ordered(value));
}
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const natural = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();
const outcome = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'sample',
  'unknown',
]);
const origin = z.enum(['goal-supervisor', 'host-diagnostic', 'browser-delegation', 'personal-delegation']).optional();
const messageSchema = z
  .object({
    id,
    role: z.enum(['user', 'assistant']),
    text: z.string(),
    at: z.string(),
    mode: z.enum(['ark', 'demo']),
    runId: id.optional(),
    origin,
    sample: z.boolean().optional(),
  })
  .passthrough();
const leafSource = z
  .object({
    sessionId: id,
    messageId: id,
    role: z.enum(['user', 'assistant']),
    origin,
    messageSha256: sha,
    part: natural,
    parts: positive,
    unitHash: sha,
    byteLimit: positive,
    offset: natural,
    end: natural,
    textSha256: sha,
    outcome,
  })
  .strict();
const nodeScope = z.object({ ownerId: id, projectId: id }).strict();
const nodeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      version: z.literal(1),
      scope: nodeScope,
      kind: z.literal('leaf'),
      source: leafSource,
    })
    .strict(),
  z
    .object({
      version: z.literal(1),
      scope: nodeScope,
      kind: z.literal('branch'),
      children: z.array(sha).min(2).max(4),
    })
    .strict(),
]);
const nodeRecordSchema = z.object({ id: sha, sha256: sha, node: nodeSchema }).strict();
type Source = ChatMessage & { outcome: string };
class ContextFailure extends Error {
  constructor(
    readonly classification: string,
    readonly status: 'invalid' | 'deferred' = 'invalid',
  ) {
    super(classification);
  }
}
function reject(classification: string, status?: 'invalid' | 'deferred'): never {
  throw new ContextFailure(classification, status);
}
function pages(text: string, limit: number) {
  const result: { text: string; offset: number; end: number }[] = [];
  let part = '',
    size = 0,
    offset = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > limit && part) {
      result.push({ text: part, offset, end: offset + part.length });
      offset += part.length;
      part = '';
      size = 0;
    }
    part += char;
    size += bytes;
  }
  result.push({ text: part, offset, end: offset + part.length });
  return result;
}

/** Read-only source/citation witness, not a Main context builder or a retry
 * authorization. It performs only SELECTs within a read savepoint. In particular
 * it never constructs the graph/context services, whose constructors install DDL. */
export function verifyGoalRecoveryContext(input: {
  store: Pick<Store, 'get' | 'db'>;
  scope: GoalRecoveryContextScope;
  signal?: AbortSignal;
}): GoalRecoveryContextVerification {
  const { store, scope, signal } = input;
  const result: Omit<GoalRecoveryContextVerification, 'sha256'> = {
    protocol: 'goal-recovery-context-v1',
    scope: { ...scope },
    status: 'deferred',
    citationsVerified: false,
    contextOrigin: 'terminated-run',
    refs: [],
    excludedSummaries: { total: 0, refs: [], omitted: 0, metadataSha256: hash([]) },
    ordinaryPrepareBarrier: { status: 'unknown', refs: [], omitted: 0 },
    normalMainPrepareStillRequired: true,
    grantsSummaryReplay: false,
    grantsAcceptance: false,
  };
  const cancel = () => {
    if (signal?.aborted) reject('cancelled', 'deferred');
  };
  const read = <T>(kind: string, key: string): { value: T; ref: Ref } => {
    cancel();
    const row = store.db
      .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, key, scope.ownerId) as { data: string } | undefined;
    if (!row) return reject(kind + '_missing');
    let value: T;
    try {
      value = JSON.parse(row.data);
    } catch {
      return reject(kind + '_invalid');
    }
    return { value, ref: { kind, id: key, sha256: hash(value), rawSha256: digest(row.data) } };
  };
  const signed = (value: any, key: string, classification: string) => {
    if (!value || value.id !== key || !sha.safeParse(value.sha256).success) reject(classification);
    const { sha256, ...body } = value;
    if (sha256 !== hash(body)) reject(classification);
  };
  const point = 'goal_recovery_context_' + randomUUID().replaceAll('-', '');
  let savepoint = false;
  try {
    cancel();
    if (
      !z
        .object({
          ownerId: id,
          projectId: id,
          sessionId: id,
          goalId: id,
          runId: id,
          contractHash: sha,
        })
        .strict()
        .safeParse(scope).success
    )
      reject('scope_invalid');
    store.db.exec('SAVEPOINT ' + point);
    savepoint = true;
    const goalRow = read<AgentGoal>('agent-goal', scope.goalId),
      goal = goalRow.value;
    if (
      goal.id !== scope.goalId ||
      goal.projectId !== scope.projectId ||
      goal.sessionId !== scope.sessionId ||
      goal.contractHash !== scope.contractHash ||
      !Number.isSafeInteger(goal.contractVersion) ||
      goal.contractVersion! < 1
    )
      reject('canonical_scope_invalid');
    result.refs.push(goalRow.ref);
    // Exact Goal-prefixed records, not a mutable latest-contract pointer.
    const contracts = store.db
      .prepare(
        "SELECT id,data FROM records WHERE kind='goal-contract' AND owner=? AND id>=? AND id<?",
      )
      .all(scope.ownerId, scope.goalId + ':v', scope.goalId + ':w') as {
      id: string;
      data: string;
    }[];
    if (contracts.length !== goal.contractVersion) reject('canonical_chain_incomplete');
    let previous: string | undefined;
    for (let version = 1; version <= goal.contractVersion!; version++) {
      const key = scope.goalId + ':v' + version,
        row = contracts.find((row) => row.id === key);
      if (!row) reject('canonical_chain_incomplete');
      let contract: any;
      try {
        contract = JSON.parse(row!.data);
      } catch {
        reject('canonical_invalid');
      }
      signed(contract, key, 'canonical_invalid');
      if (
        contract.version !== version ||
        contract.previousHash !== previous ||
        contract.goalId !== scope.goalId ||
        contract.projectId !== scope.projectId ||
        contract.sessionId !== scope.sessionId ||
        !['user-request', 'legacy-baseline'].includes(contract.provenance)
      )
        reject('canonical_chain_invalid');
      previous = contract.sha256;
      if (version === goal.contractVersion) {
        if (
          contract.sha256 !== scope.contractHash ||
          contract.objective !== goal.objective ||
          contract.evidencePolicy !== goal.evidencePolicy ||
          contract.visualMinScore !== (goal.visualMinScore ?? 70) ||
          hash(contract.userConstraints) !== hash(goal.userConstraints || [])
        )
          reject('canonical_invalid');
        result.refs.push({
          kind: 'goal-contract',
          id: key,
          sha256: contract.sha256,
          rawSha256: digest(row!.data),
        });
      }
    }
    const initialGoal = scope.runId === goal.id;
    let old: Run | undefined;
    if (initialGoal) {
      if (goal.currentRunId !== undefined || goal.lastRunId !== undefined)
        reject('initial_goal_not_empty');
      const started = store.db
        .prepare(
          "SELECT id FROM records WHERE kind IN ('run','trace-head') AND owner=? AND json_valid(data)=1 AND json_extract(data,'$.goalId')=? LIMIT 1",
        )
        .get(scope.ownerId, scope.goalId);
      if (started) reject('initial_goal_already_started');
      result.contextOrigin = 'initial-goal';
    } else {
      const oldRow = read<Run>('run', scope.runId);
      old = oldRow.value;
      if (
        old.id !== scope.runId ||
        old.projectId !== scope.projectId ||
        old.sessionId !== scope.sessionId ||
        old.goalId !== scope.goalId ||
        old.mode !== goal.provider
      )
        reject('run_scope_invalid');
      if (old.status === 'running' || !old.endedAt) reject('run_not_terminal', 'deferred');
      if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(old.status))
        reject('run_invalid');
      const traceRow = read<any>('trace-head', scope.runId),
        trace = traceRow.value;
      if (
        trace.id !== scope.runId ||
        trace.runId !== scope.runId ||
        trace.ownerId !== scope.ownerId ||
        trace.projectId !== scope.projectId ||
        trace.sessionId !== scope.sessionId ||
        trace.goalId !== scope.goalId ||
        trace.kind !== 'run'
      )
        reject('run_trace_scope_invalid');
      result.refs.push(oldRow.ref, traceRow.ref);
    }
    const session = store.db
      .prepare(SESSION_CONTEXT_SOURCES_SQL)
      .get(scope.ownerId, scope.sessionId) as
      | { id: string; projectId: string; activeRunId: string | null; messagesJson: string }
      | undefined;
    if (
      !session ||
      session.id !== scope.sessionId ||
      session.projectId !== scope.projectId ||
      typeof session.messagesJson !== 'string'
    )
      reject('session_scope_invalid');
    let messages: ChatMessage[];
    try {
      messages = JSON.parse(session!.messagesJson);
    } catch {
      return reject('source_invalid');
    }
    if (
      !Array.isArray(messages) ||
      messages.some((message) => !messageSchema.safeParse(message).success) ||
      new Set(messages.map((message) => message.id)).size !== messages.length
    )
      reject('source_invalid');
    const ownMessages = messages.filter(
      (message) => message.runId === scope.runId && message.role === 'user',
    );
    if (
      !initialGoal &&
      (ownMessages.length < 1 ||
        ownMessages[0].text !== old!.prompt ||
        ownMessages[0].mode !== old!.mode)
    )
      reject('run_source_invalid');
    if (!initialGoal && ownMessages.length > 1) {
      // A live authenticated amendment joins the original Main run without
      // replacing its prompt. Extra messages need their immutable normative
      // receipt and its original active-run witness; user prose alone cannot
      // extend a run's source authority.
      const amendmentReader: Pick<Store, 'get' | 'list'> = {
        get<T>(kind: string, key: string, owner?: string): T | undefined {
          cancel();
          if (owner !== scope.ownerId) reject('run_source_invalid');
          const row = store.db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
            .get(kind, key, owner) as { data: string } | undefined;
          if (!row) return;
          const value = JSON.parse(row.data) as T;
          if (!result.refs.some(ref => ref.kind === kind && ref.id === key))
            result.refs.push({ kind, id: key, sha256: hash(value), rawSha256: digest(row.data) });
          return value;
        },
        list<T>(kind: string, owner?: string): T[] {
          cancel();
          if (owner !== scope.ownerId) reject('run_source_invalid');
          return (store.db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
            .all(kind, owner) as { data: string }[]).map(row => JSON.parse(row.data) as T);
        },
      };
      try {
        const original = contracts.find(row => row.id === scope.goalId + ':v1')!;
        const amendments = readGoalAmendmentLineage(amendmentReader, scope.ownerId,
          scope.goalId, scope.sessionId, scope.projectId,
          JSON.parse(original.data).sha256, scope.contractHash);
        for (const message of ownMessages.slice(1)) {
          const receipt = amendments.receipts.find(value => value.request.messageId === message.id);
          if (!receipt || receipt.request.text !== message.text || message.mode !== old!.mode ||
            message.sample || message.origin || receipt.originalGoal.currentRunId !== old!.id)
            reject('run_source_invalid');
        }
      } catch (error) {
        if (error instanceof ContextFailure) throw error;
        reject('run_source_invalid');
      }
    }
    if (session!.activeRunId || goal.currentRunId) reject('context_in_use', 'deferred');
    // Forks keep the original run IDs and citation leaves. Only the exact
    // prefix copied through every intervening fork belongs to both sessions.
    // Do not read transcripts or extend the scope of the Goal or its own run.
    const shared = new Map([[scope.sessionId, messages.length]]);
    const positions = new Map(messages.map((message, index) => [message.id, index]));
    let childId = scope.sessionId, childMessages = messages;
    const withinPrefix = (sessionId: string, index: number) => {
      while (!shared.has(sessionId)) {
        cancel();
        const edge = store.db.prepare(`SELECT json_extract(data,'$.parentId') AS parentId,
          json_extract(data,'$.forkPoint') AS forkPoint, json_extract(data,'$.forkRunId') AS forkRunId
          FROM records WHERE kind='session' AND owner=? AND id=?`).get(scope.ownerId, childId);
        if (!edge || typeof edge.parentId !== 'string' || !id.safeParse(edge.parentId).success ||
            shared.has(edge.parentId)) return false;
        const end = childMessages.findIndex(m => m.id === edge.forkPoint);
        const point = childMessages[end];
        if (!point || point.role !== 'assistant' || (point.runId ?? null) !== edge.forkRunId ||
            (!point.runId && !point.sample)) return false;
        if (point.runId) {
          // SessionService.fork verifies or materializes this boundary even
          // for a legacy session. A parentId alone is not proof of a fork.
          const { value: checkpoint, ref } = read<{
            id: string; sessionId: string; projectId: string; messageId: string; messageHash: string;
            refs: string[]; sha256: string; status: string;
          }>('session-checkpoint', point.runId);
          const boundary = read<Run>('run', point.runId).value;
          if (boundary.id !== point.runId || boundary.projectId !== scope.projectId ||
              !boundary.endedAt || boundary.status === 'running' || shared.has(boundary.sessionId) ||
              checkpoint.id !== point.runId || checkpoint.sessionId !== boundary.sessionId ||
              checkpoint.projectId !== scope.projectId || checkpoint.status !== boundary.status ||
              checkpoint.messageId !== point.id || !Array.isArray(checkpoint.refs) ||
              checkpoint.sha256 !== hash(checkpoint.refs) ||
              checkpoint.messageHash !== hash(childMessages.slice(0, end + 1).map(m => m.id))) return false;
          if (!result.refs.some(r => r.kind === ref.kind && r.id === ref.id)) result.refs.push(ref);
        }
        const parent = store.db.prepare(SESSION_CONTEXT_SOURCES_SQL)
          .get(scope.ownerId, edge.parentId) as typeof session;
        if (!parent || parent.id !== edge.parentId || parent.projectId !== scope.projectId ||
            typeof parent.messagesJson !== 'string') return false;
        const previous = JSON.parse(parent.messagesJson) as ChatMessage[];
        if (!Array.isArray(previous) || previous.length <= end ||
            graphHash(previous.slice(0, end + 1)) !== graphHash(childMessages.slice(0, end + 1))) return false;
        shared.set(parent.id, Math.min(shared.get(childId)!, end + 1));
        childId = parent.id;
        childMessages = previous;
      }
      return index < shared.get(sessionId)!;
    };
    const runs = new Map<string, Run>();
    const lastPosition = new Map<string, number>();
    messages.forEach((message, index) => {
      if (!message.sample && message.runId) lastPosition.set(message.runId, index);
    });
    for (const [runId, index] of lastPosition) {
      const run = read<Run>('run', runId).value;
      if (
        run.id !== runId ||
        run.projectId !== scope.projectId ||
        !withinPrefix(run.sessionId, index) ||
        (run.sessionId !== scope.sessionId && (!run.endedAt || run.status === 'running')) ||
        !outcome.safeParse(run.status).success
      )
        reject('source_run_scope_invalid');
      runs.set(runId, run);
    }
    const sources: Source[] = messages.map((message) => ({
      ...message,
      outcome: message.sample
        ? 'sample'
        : message.runId
          ? runs.get(message.runId)!.status
          : 'unknown',
    }));
    result.source = {
      count: sources.length,
      messagesSha256: hash(messages),
      sourcesSha256: hash(sources),
      idsSha256: hash(messages.map((message) => message.id)),
    };
    const candidates =
      !initialGoal && sources.length
        ? (store.db
            .prepare(
              `SELECT id FROM records INDEXED BY ${MEMORY_CONTEXT_INDEX} WHERE kind='conversation-memory' AND owner=? AND json_valid(data)=1 AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.mode}=? AND ${RECORD_CONTEXT_JSON.sourceHead}=? AND ${RECORD_CONTEXT_JSON.sourceCount}>0 AND ${RECORD_CONTEXT_JSON.sourceCount}<=? ORDER BY ${RECORD_CONTEXT_JSON.sourceCount} DESC,rowid DESC LIMIT 1`,
            )
            .all(scope.ownerId, scope.projectId, goal.provider, sources[0].id, sources.length) as {
            id: string;
          }[])
        : [];
    const hint = old?.historyContext?.summaryRef;
    if (hint && !candidates.some((candidate) => candidate.id === hint))
      candidates.push({ id: hint });
    // The archive can have been admitted by an earlier model of this Goal.
    // Validate against the verified working windows already present in the
    // source runs. The next live request has an independent, current budget.
    let visibleMemoryLimit = standardSummaryVisibleChars;
    for (const run of [...runs.values(), old])
      if (run?.workMode === 'goal' && run.goalId === scope.goalId && run.mode === 'ark')
        visibleMemoryLimit = Math.max(
          visibleMemoryLimit,
          goalSummaryRecoveryVisibleLimit(run.historyContext?.budgetTokens),
        );
    let covered = 0;
    for (const candidate of candidates) {
      const row = read<any>('conversation-memory', candidate.id),
        memory = row.value;
      signed(memory, candidate.id, 'memory_invalid');
      if (
        memory.projectId !== scope.projectId ||
        memory.mode !== goal.provider ||
        !Array.isArray(memory.sourceIds) ||
        !memory.sourceIds.length ||
        memory.sourceIds.length > sources.length ||
        memory.sourceIds.some((key: string, i: number) => key !== sources[i].id) ||
        memory.sourceHash !== hash(sources.slice(0, memory.sourceIds.length)) ||
        memory.unconfirmedRuns !==
          new Set(
            sources
              .slice(0, memory.sourceIds.length)
              .filter((source) => source.runId && !['completed', 'sample'].includes(source.outcome))
              .map((source) => source.runId),
          ).size ||
        memory.id !==
          hash({
            owner: scope.ownerId,
            project: scope.projectId,
            sourceHash: memory.sourceHash,
            mode: goal.provider,
            version: 1,
          }) ||
        !Array.isArray(memory.items) ||
        !memory.items.length ||
        memory.items.some(
          (item: unknown) => !storedConversationMemoryItemSchema.safeParse(item).success,
        ) ||
        JSON.stringify(modelVisibleSummaryItems(memory.items)).length > visibleMemoryLimit
      )
        reject('memory_invalid');
      const prefix = new Map(
        sources.slice(0, memory.sourceIds.length).map((source) => [source.id, source]),
      );
      const nodes = new Map<string, boolean>(),
        active = new Set<string>(),
        limits = new Set<number>();
      const resolve = (root: string) => {
        const stack = [{ ref: root, exit: false }];
        while (stack.length) {
          cancel();
          const frame = stack.pop()!;
          if (nodes.has(frame.ref)) continue;
          if (frame.exit) {
            const raw = read<any>('conversation-citation-node', frame.ref).value;
            nodes.set(
              frame.ref,
              raw.node.children.some((child: string) => nodes.get(child)),
            );
            active.delete(frame.ref);
            continue;
          }
          if (active.has(frame.ref)) reject('citation_cycle');
          const record = read<any>('conversation-citation-node', frame.ref).value;
          const parsed = nodeRecordSchema.safeParse(record);
          if (
            !parsed.success ||
            record.id !== frame.ref ||
            record.sha256 !== frame.ref ||
            graphHash(record.node) !== frame.ref ||
            parsed.data.node.scope.ownerId !== scope.ownerId ||
            parsed.data.node.scope.projectId !== scope.projectId
          )
            reject('citation_invalid');
          const node = parsed.data.node;
          if (node.kind === 'branch') {
            if (hash(node.children) !== hash([...new Set(node.children)].sort()))
              reject('citation_invalid');
            active.add(frame.ref);
            stack.push({ ...frame, exit: true });
            for (const child of node.children.toReversed()) stack.push({ ref: child, exit: false });
          } else {
            const witness = node.source,
              source = prefix.get(witness.messageId);
            if (
              !source ||
              !withinPrefix(witness.sessionId, positions.get(source.id)!) ||
              witness.role !== source.role ||
              witness.origin !== source.origin ||
              witness.outcome !== source.outcome ||
              witness.messageSha256 !==
                graphHash(messages[positions.get(source.id)!])
            )
              reject('citation_source_invalid');
            const split = pages(source!.text, witness.byteLimit),
              page = split[witness.part];
            if (
              !page ||
              split.length !== witness.parts ||
              page.offset !== witness.offset ||
              page.end !== witness.end ||
              digest(page.text) !== witness.textSha256 ||
              hash({
                messageId: source!.id,
                role: source!.role,
                part: witness.part,
                parts: witness.parts,
                text: page.text,
                outcome: source!.outcome,
              }) !== witness.unitHash
            )
              reject('citation_source_invalid');
            limits.add(witness.byteLimit);
            nodes.set(frame.ref, isHistoricalUser(source!));
          }
        }
        return nodes.get(root)!;
      };
      let roots = 0;
      for (const item of memory.items as StoredConversationMemoryItem[]) {
        let user: boolean;
        if ('citationRef' in item) {
          roots++;
          user = resolve(item.citationRef);
        } else {
          if (item.sourceIds.some((key) => !prefix.has(key))) reject('citation_source_invalid');
          user = item.sourceIds.some(
            (key) => isHistoricalUser(prefix.get(key)!),
          );
        }
        if (['goal', 'constraint'].includes(item.kind) && !user)
          reject('citation_authority_invalid');
      }
      const budget = old?.historyContext?.budgetTokens;
      if (!limits.size)
        limits.add(
          Number.isSafeInteger(budget) && budget! >= 16384
            ? Math.min(4000, Math.floor(Math.min(500000, budget! - 4096 - 1024) / 6))
            : 4000,
        );
      let workRef: Ref | undefined;
      for (const limit of limits) {
        const unitHashes = sources.slice(0, memory.sourceIds.length).flatMap((source) => {
          const split = pages(source.text, limit);
          return split.map((page, part) =>
            hash({
              messageId: source.id,
              role: source.role,
              part,
              parts: split.length,
              text: page.text,
              outcome: source.outcome,
            }),
          );
        });
        const workId = hash({
          owner: scope.ownerId,
          project: scope.projectId,
          units: unitHashes,
          mode: goal.provider,
        });
        const row = store.db
          .prepare("SELECT data FROM records WHERE kind='conversation-work' AND id=? AND owner=?")
          .get(workId, scope.ownerId) as { data: string } | undefined;
        if (!row) continue;
        const work = JSON.parse(row.data);
        signed(work, workId, 'memory_work_invalid');
        if (
          work.projectId !== scope.projectId ||
          work.mode !== goal.provider ||
          hash(work.unitHashes) !== hash(unitHashes) ||
          hash(work.items) !== hash(memory.items)
        )
          reject('memory_work_invalid');
        workRef = {
          kind: 'conversation-work',
          id: workId,
          sha256: work.sha256,
          rawSha256: digest(row.data),
        };
        break;
      }
      if (!workRef) reject('memory_work_unavailable', 'deferred');
      if (!result.memory) {
        covered = memory.sourceIds.length;
        result.memory = {
          ref: { ...row.ref, sha256: memory.sha256 },
          sourceCount: covered,
          sourceHash: memory.sourceHash,
          itemsSha256: hash(memory.items),
          workRef,
          citationRoots: roots,
          citationNodes: nodes.size,
        };
        result.refs.push(result.memory.ref, workRef);
      }
    }
    if (
      store.db
        .prepare(
          `SELECT 1 FROM records INDEXED BY ${ATTEMPT_CONTEXT_INDEX} WHERE kind IN ('conversation-attempt','conversation-recomposition-attempt') AND owner=? AND json_valid(data)=0 LIMIT 1`,
        )
        .get(scope.ownerId)
    )
      reject('summary_metadata_invalid');
    const excludedRows = store.db
      .prepare(
        `SELECT kind,id,json_extract(data,'$.runId') AS runId,json_extract(data,'$.state') AS state,json_extract(data,'$.outcome') AS outcome,json_extract(data,'$.inputArchiveSha256') AS inputArchiveSha256,json_extract(data,'$.responseArchiveSha256') AS responseArchiveSha256 FROM records INDEXED BY ${ATTEMPT_CONTEXT_INDEX} WHERE kind IN ('conversation-attempt','conversation-recomposition-attempt') AND owner=? AND json_valid(data)=1 AND ${RECORD_CONTEXT_JSON.projectId}=? AND ${RECORD_CONTEXT_JSON.sessionId}=? ORDER BY rowid`,
      )
      .all(scope.ownerId, scope.projectId, scope.sessionId) as Excluded[];
    const excluded = excludedRows.map(
      (attempt) =>
        Object.fromEntries(
          Object.entries(attempt).filter(([, value]) => value !== null),
        ) as Excluded,
    );
    for (const attempt of excluded) {
      if (
        !id.safeParse(attempt.id).success ||
        !id.safeParse(attempt.runId).success ||
        !['started', 'validated', 'failed', 'cancelled'].includes(attempt.state) ||
        (attempt.outcome !== undefined &&
          !['complete', 'known_length', 'http_error', 'unknown', 'timeout', 'cancelled'].includes(
            attempt.outcome,
          )) ||
        [attempt.inputArchiveSha256, attempt.responseArchiveSha256].some(
          (value) => value !== undefined && !sha.safeParse(value).success,
        )
      )
        reject('summary_metadata_invalid');
    }
    const unadopted = excluded.filter((attempt) => attempt.state !== 'validated');
    const blocked = unadopted.filter((attempt) => {
      const at = sources.findIndex((source) => source.runId === attempt.runId);
      if (attempt.kind === 'conversation-attempt' && at >= 0 && at < covered) return false;
      return !['complete', 'http_error', 'known_length'].includes(attempt.outcome || '');
    });
    const uncertain = unadopted.some(
      (attempt) =>
        attempt.kind === 'conversation-recomposition-attempt' || attempt.outcome === 'known_length',
    );
    // Submission archives, including validated Work not committed to a Memory,
    // never become the recovery context. Prioritize unresolved metadata in the
    // bounded report; the complete original rows stay untouched in their kinds.
    const shown = [
      ...unadopted.slice(-16),
      ...excluded
        .filter((attempt) => attempt.state === 'validated')
        .slice(-(16 - Math.min(16, unadopted.length))),
    ].slice(0, 16);
    result.excludedSummaries = {
      total: excluded.length,
      refs: shown,
      omitted: Math.max(0, excluded.length - shown.length),
      metadataSha256: hash(excluded),
    };
    result.ordinaryPrepareBarrier = {
      status: blocked.length ? 'present' : uncertain ? 'unknown' : 'not_observed',
      refs: blocked.slice(-16).map((attempt) => attempt.kind + ':' + attempt.id),
      omitted: Math.max(0, blocked.length - 16),
    };
    result.status = 'verified';
    result.citationsVerified = true;
  } catch (error) {
    result.status = error instanceof ContextFailure ? error.status : 'invalid';
    result.errorClass =
      error instanceof ContextFailure
        ? error.classification
        : error instanceof SyntaxError
          ? 'record_invalid'
          : 'context_unavailable';
    result.citationsVerified = false;
  } finally {
    if (savepoint) {
      store.db.exec('ROLLBACK TO ' + point);
      store.db.exec('RELEASE ' + point);
    }
  }
  return { ...result, sha256: hash(result) };
}
