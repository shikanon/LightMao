import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import {
  SUBAGENT_DISPOSITION_KINDS as kinds,
  subagentDispositionArtifactSchema,
  subagentDispositionInputSchema,
  subagentDispositionScopeSchema,
  subagentDispositionWitnessSchema,
  type SubagentDispositionArtifact,
  type SubagentDispositionHead,
  type SubagentDispositionRead,
  type SubagentDispositionReceipt,
  type SubagentDispositionRecord,
  type SubagentDispositionRecordResult,
  type SubagentDispositionScope,
  type ValidateDispositionWitness,
} from '../../packages/shared/subagent-disposition.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const sequence = z.number().int().positive().safe();
const flags = {
  coverage: z.literal('source-delivery-decision-only'),
  cloudArtifacts: z.literal('not-assessed'),
  runtimeAcceptance: z.literal('not-assessed'),
  grantsAcceptance: z.literal(false),
  grantsPermissions: z.literal(false),
};
const observation = {
  coverage: 'source-delivery-decision-only',
  cloudArtifacts: 'not-assessed',
  runtimeAcceptance: 'not-assessed',
  grantsAcceptance: false,
  grantsPermissions: false,
} as const;
function assertCurrentReview(witness: SubagentDispositionRecord['witness'], scope: SubagentDispositionScope) {
  const review = witness.currentReview;
  if (!review) return;
  const { sha256, ...body } = review;
  must(createHash('sha256').update(JSON.stringify(body)).digest('hex') === sha256 && review.ownerId === scope.ownerId &&
    eq(review.originalGoalBinding, { goalId: scope.goalId, contractHash: scope.contractHash }) &&
    review.taskId === witness.taskId && review.taskSha256 === witness.taskSha256 &&
    review.currentGoalHash === review.currentContract.sha256 &&
    review.currentContract.goalId === scope.goalId && review.currentContract.projectId === scope.projectId &&
    review.currentContract.sessionId === scope.sessionId &&
    review.currentMainRunId === witness.currentMainRunId &&
    review.currentMainSourceSha256 === witness.currentMainSourceSha256,
  'SUBAGENT_DISPOSITION_SCOPE', 'Current review must retain the original ledger and actual Main/source');
}
const receiptSchema: z.ZodType<SubagentDispositionReceipt> = z
  .object({
    version: z.literal(1),
    id: sha,
    attemptId: sha,
    scope: subagentDispositionScopeSchema,
    artifact: subagentDispositionArtifactSchema,
    sequence,
    previous: z.object({ id: sha, sha256: sha }).strict().nullable(),
    callId: id,
    callKey: sha,
    input: subagentDispositionInputSchema,
    inputSha256: sha,
    witness: subagentDispositionWitnessSchema,
    witnessSha256: sha,
    at: z.iso.datetime(),
    dataOnly: z.literal(true),
    ...flags,
    filesApplied: z.literal(false),
    taskStatusChanged: z.literal(false),
    workerCancelled: z.literal(false),
    sha256: sha,
  })
  .strict();
const headSchema: z.ZodType<SubagentDispositionHead> = z
  .object({
    version: z.literal(1),
    id: sha,
    scope: subagentDispositionScopeSchema,
    artifact: subagentDispositionArtifactSchema,
    sequence,
    receiptRef: sha,
    receiptSha256: sha,
    sha256: sha,
  })
  .strict();
const callSchema = z
  .object({
    version: z.literal(1),
    id: sha,
    attemptId: sha,
    scope: subagentDispositionScopeSchema,
    currentMainRunId: id,
    callId: id,
    inputSha256: sha,
    witnessSha256: sha,
    receiptRef: sha,
    receiptSha256: sha,
    sha256: sha,
  })
  .strict();
const recordSchema = z
  .object({
    callId: id,
    input: subagentDispositionInputSchema,
    witness: subagentDispositionWitnessSchema,
    expectedHeadSha256: sha.nullable(),
  })
  .strict();
type Call = z.infer<typeof callSchema>;
type Row = { id: string; owner: string; data: string };
type State = {
  view: SubagentDispositionRead;
  headRaw?: string;
  chain: Map<string, SubagentDispositionReceipt>;
};

export class SubagentDispositionError extends Error {
  readonly statusCode = 409;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SubagentDispositionError';
  }
}
function must(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new SubagentDispositionError(code, message);
}
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
        )
      : value;
export const subagentDispositionDigest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
const eq = (a: unknown, b: unknown) =>
  subagentDispositionDigest(a) === subagentDispositionDigest(b);
function parsed<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  must(result.success, 'SUBAGENT_DISPOSITION_INVALID', label + ' is invalid');
  return result.data;
}
function json(row: Row): unknown {
  try {
    return JSON.parse(row.data);
  } catch {
    throw new SubagentDispositionError(
      'SUBAGENT_DISPOSITION_CORRUPT',
      'Disposition record is not valid JSON',
    );
  }
}
function checkSeal(value: { sha256: string }) {
  const { sha256, ...body } = value;
  must(
    subagentDispositionDigest(body) === sha256,
    'SUBAGENT_DISPOSITION_CORRUPT',
    'Disposition hash differs',
  );
}
function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
const isClosed = (receipt: SubagentDispositionReceipt | null) =>
  receipt?.input.decision === 'reject' || receipt?.input.decision === 'rework';

/** No Main/source/manifest identity here: a closed source attempt survives unrelated Main edits. */
export function subagentDispositionAttemptId(
  rawScope: SubagentDispositionScope,
  rawArtifact: SubagentDispositionArtifact,
) {
  const scope = parsed(subagentDispositionScopeSchema, rawScope, 'Disposition scope');
  const artifact = parsed(subagentDispositionArtifactSchema, rawArtifact, 'Disposition artifact');
  return subagentDispositionDigest({ version: 'subagent-source-disposition-v1', scope, artifact });
}
function callKey(scope: SubagentDispositionScope, currentMainRunId: string, callId: string) {
  return subagentDispositionDigest({
    version: 'subagent-disposition-call-v1',
    scope,
    currentMainRunId,
    callId,
  });
}
function receiptId(
  value: Pick<
    SubagentDispositionReceipt,
    'attemptId' | 'sequence' | 'callKey' | 'inputSha256' | 'witnessSha256' | 'previous'
  >,
) {
  return subagentDispositionDigest({
    version: 'subagent-disposition-receipt-v1',
    attemptId: value.attemptId,
    sequence: value.sequence,
    callKey: value.callKey,
    inputSha256: value.inputSha256,
    witnessSha256: value.witnessSha256,
    previous: value.previous,
  });
}

/** Stores decisions only. It cannot merge, cancel, change Task status, dispatch,
 * reconcile media, grant permissions, or accept a game. The mandatory validator
 * is trusted host code and must be synchronous and read-only. */
export class SubagentDispositionService {
  constructor(
    private store: Store,
    private clock: () => string = () => new Date().toISOString(),
  ) {
    for (const [name, kind] of [
      ['receipt', kinds.receipt],
      ['call', kinds.call],
    ] as const)
      this.store.db.exec(`
        CREATE TRIGGER IF NOT EXISTS immutable_subagent_disposition_${name}_update
        BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
        BEGIN SELECT RAISE(ABORT,'immutable subagent disposition'); END;
        CREATE TRIGGER IF NOT EXISTS immutable_subagent_disposition_${name}_delete
        BEFORE DELETE ON records WHEN OLD.kind='${kind}'
        BEGIN SELECT RAISE(ABORT,'immutable subagent disposition'); END;`);
    this.store.db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_disposition_head_delete
      BEFORE DELETE ON records WHEN OLD.kind='${kinds.head}'
      BEGIN SELECT RAISE(ABORT,'immutable subagent disposition head'); END;`);
  }

  private row(kind: string, value: string, owner: string): Row | undefined {
    const row = this.store.db
      .prepare('SELECT id,owner,data FROM records WHERE kind=? AND id=?')
      .get(kind, value) as Row | undefined;
    must(
      !row || row.owner === owner,
      'SUBAGENT_DISPOSITION_SCOPE',
      'Disposition record belongs to another owner',
    );
    return row;
  }
  private rows(kind: string, attemptId: string, owner: string): Row[] {
    return this.store.db
      .prepare(
        "SELECT id,owner,data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.attemptId')=?",
      )
      .all(kind, owner, attemptId) as Row[];
  }

  private state(scope: SubagentDispositionScope, artifact: SubagentDispositionArtifact): State {
    const attemptId = subagentDispositionAttemptId(scope, artifact);
    const headRow = this.row(kinds.head, attemptId, scope.ownerId);
    const receiptRows = this.rows(kinds.receipt, attemptId, scope.ownerId);
    const callRows = this.rows(kinds.call, attemptId, scope.ownerId);
    const chain = new Map<string, SubagentDispositionReceipt>();
    if (!headRow) {
      must(
        !receiptRows.length && !callRows.length,
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Disposition history exists without its head',
      );
      return {
        view: { attemptId, head: null, receipt: null, closed: false, ...observation },
        chain,
      };
    }
    const head = parsed(headSchema, json(headRow), 'Disposition head');
    checkSeal(head);
    must(
      head.id === attemptId && eq(head.scope, scope) && eq(head.artifact, artifact),
      'SUBAGENT_DISPOSITION_SCOPE',
      'Disposition head scope differs',
    );
    must(
      receiptRows.length === head.sequence && callRows.length === head.sequence,
      'SUBAGENT_DISPOSITION_CORRUPT',
      'Disposition history is incomplete or orphaned',
    );
    const calls = new Map<string, Call>();
    for (const row of callRows) {
      const call = parsed(callSchema, json(row), 'Disposition call');
      checkSeal(call);
      must(
        call.id === row.id && call.attemptId === attemptId && eq(call.scope, scope),
        'SUBAGENT_DISPOSITION_SCOPE',
        'Disposition call scope differs',
      );
      must(
        call.id === callKey(scope, call.currentMainRunId, call.callId),
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Disposition call identity differs',
      );
      calls.set(call.id, call);
    }
    for (const row of receiptRows) {
      const receipt = parsed(receiptSchema, json(row), 'Disposition receipt');
      checkSeal(receipt);
      const witness = receipt.witness;
      assertCurrentReview(witness, scope);
      must(
        receipt.id === row.id &&
          receipt.id === receiptId(receipt) &&
          receipt.attemptId === attemptId &&
          eq(receipt.scope, scope) &&
          eq(receipt.artifact, artifact),
        'SUBAGENT_DISPOSITION_SCOPE',
        'Disposition receipt identity differs',
      );
      must(
        receipt.input.taskId === artifact.taskId &&
          witness.taskId === artifact.taskId &&
          witness.taskSha256 === artifact.taskSha256 &&
          witness.privateSourceSha256 === artifact.privateSourceSha256,
        'SUBAGENT_DISPOSITION_SCOPE',
        'Disposition task artifact differs',
      );
      must(
        receipt.inputSha256 === subagentDispositionDigest(receipt.input) &&
          receipt.witnessSha256 === subagentDispositionDigest(witness),
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Disposition input or witness hash differs',
      );
      must(
        witness.settlementEligible || receipt.input.decision === 'defer',
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Non-source obligations cannot be closed',
      );
      const call = calls.get(receipt.callKey);
      must(
        call &&
          receipt.callKey === callKey(scope, witness.currentMainRunId, receipt.callId) &&
          call.receiptRef === receipt.id &&
          call.receiptSha256 === receipt.sha256 &&
          call.callId === receipt.callId &&
          call.currentMainRunId === witness.currentMainRunId &&
          call.inputSha256 === receipt.inputSha256 &&
          call.witnessSha256 === receipt.witnessSha256,
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Disposition call and receipt are not bound',
      );
      chain.set(receipt.id, receipt);
    }
    let cursor: { id: string; sha256: string } | null = {
      id: head.receiptRef,
      sha256: head.receiptSha256,
    };
    const seen = new Set<string>();
    for (let number = head.sequence; number > 0; number--) {
      const receipt: SubagentDispositionReceipt | undefined = cursor
        ? chain.get(cursor.id)
        : undefined;
      must(
        receipt &&
          !seen.has(receipt.id) &&
          receipt.sha256 === cursor?.sha256 &&
          receipt.sequence === number,
        'SUBAGENT_DISPOSITION_CORRUPT',
        'Disposition hash chain is incomplete',
      );
      must(
        number === head.sequence || !isClosed(receipt),
        'SUBAGENT_DISPOSITION_CORRUPT',
        'A closed source attempt was reopened',
      );
      seen.add(receipt.id);
      cursor = receipt.previous;
    }
    must(
      cursor === null && seen.size === chain.size,
      'SUBAGENT_DISPOSITION_CORRUPT',
      'Disposition chain has missing or extra history',
    );
    const receipt = chain.get(head.receiptRef)!;
    return {
      view: { attemptId, head, receipt, closed: isClosed(receipt), ...observation },
      headRaw: headRow.data,
      chain,
    };
  }

  read(
    scope: SubagentDispositionScope,
    artifact: SubagentDispositionArtifact,
  ): SubagentDispositionRead {
    scope = parsed(subagentDispositionScopeSchema, scope, 'Disposition scope');
    artifact = parsed(subagentDispositionArtifactSchema, artifact, 'Disposition artifact');
    const name = 'subagent_disposition_read_' + randomUUID().replaceAll('-', '');
    this.store.db.exec('SAVEPOINT ' + name);
    try {
      const view = this.state(scope, artifact).view;
      this.store.db.exec('RELEASE ' + name);
      return view;
    } catch (error) {
      this.store.db.exec('ROLLBACK TO ' + name);
      this.store.db.exec('RELEASE ' + name);
      throw error;
    }
  }

  record(
    scope: SubagentDispositionScope,
    request: SubagentDispositionRecord,
    validateWitness: ValidateDispositionWitness,
  ): SubagentDispositionRecordResult {
    scope = parsed(subagentDispositionScopeSchema, scope, 'Disposition scope');
    request = parsed(recordSchema, request, 'Disposition record request');
    must(
      typeof validateWitness === 'function',
      'SUBAGENT_DISPOSITION_WITNESS',
      'A real host witness validator is required',
    );
    const { witness, input } = request;
    assertCurrentReview(witness, scope);
    must(
      input.taskId === witness.taskId,
      'SUBAGENT_DISPOSITION_SCOPE',
      'Model task and host task differ',
    );
    must(
      witness.settlementEligible || input.decision === 'defer',
      'SUBAGENT_DISPOSITION_WITNESS',
      'Only defer is allowed for non-source obligations',
    );
    const artifact = {
      taskId: witness.taskId,
      taskSha256: witness.taskSha256,
      privateSourceSha256: witness.privateSourceSha256,
    };
    const attemptId = subagentDispositionAttemptId(scope, artifact);
    const key = callKey(scope, witness.currentMainRunId, request.callId);
    const inputSha256 = subagentDispositionDigest(input),
      witnessSha256 = subagentDispositionDigest(witness);
    let begun = false;
    try {
      this.store.db.exec('BEGIN IMMEDIATE');
      begun = true;
      const before = this.state(scope, artifact);
      const valid: unknown = validateWitness(freeze(scope), freeze(input), freeze(witness));
      must(
        valid === true,
        'SUBAGENT_DISPOSITION_WITNESS',
        'Host witness validation did not synchronously confirm this decision',
      );
      // The validator must be read-only. Detect a changed head before any write.
      const current = this.state(scope, artifact);
      must(
        current.headRaw === before.headRaw,
        'SUBAGENT_DISPOSITION_CAS',
        'Disposition head changed during witness validation',
      );
      const oldCall = this.row(kinds.call, key, scope.ownerId);
      if (oldCall) {
        const call = parsed(callSchema, json(oldCall), 'Disposition call');
        checkSeal(call);
        must(
          call.attemptId === attemptId &&
            call.inputSha256 === inputSha256 &&
            call.witnessSha256 === witnessSha256 &&
            eq(call.scope, scope) &&
            call.currentMainRunId === witness.currentMainRunId &&
            call.callId === request.callId,
          'SUBAGENT_DISPOSITION_IDEMPOTENCY',
          'The same Main/callId cannot change its input or witness',
        );
        const receipt = current.chain.get(call.receiptRef);
        must(
          receipt?.sha256 === call.receiptSha256,
          'SUBAGENT_DISPOSITION_CORRUPT',
          'Idempotent call has no complete original history',
        );
        this.store.db.exec('COMMIT');
        begun = false;
        return { ...current.view, recordedReceipt: receipt, replayed: true };
      }
      must(
        !current.view.closed,
        'SUBAGENT_DISPOSITION_CLOSED',
        'This immutable source delivery attempt is already closed',
      );
      must(
        request.expectedHeadSha256 === (current.view.head?.sha256 ?? null),
        'SUBAGENT_DISPOSITION_CAS',
        'Disposition head no longer matches the expected SHA',
      );
      const prior = current.view.head;
      const body = {
        version: 1 as const,
        attemptId,
        scope,
        artifact,
        sequence: (prior?.sequence ?? 0) + 1,
        previous: prior ? { id: prior.receiptRef, sha256: prior.receiptSha256 } : null,
        callId: request.callId,
        callKey: key,
        input,
        inputSha256,
        witness,
        witnessSha256,
        at: this.clock(),
        dataOnly: true as const,
        ...observation,
        filesApplied: false as const,
        taskStatusChanged: false as const,
        workerCancelled: false as const,
      };
      const identified = { id: receiptId(body), ...body };
      const receipt = parsed(
        receiptSchema,
        { ...identified, sha256: subagentDispositionDigest(identified) },
        'New disposition receipt',
      );
      const headBody = {
        version: 1 as const,
        id: attemptId,
        scope,
        artifact,
        sequence: receipt.sequence,
        receiptRef: receipt.id,
        receiptSha256: receipt.sha256,
      };
      const head = { ...headBody, sha256: subagentDispositionDigest(headBody) };
      const callBody = {
        version: 1 as const,
        id: key,
        attemptId,
        scope,
        currentMainRunId: witness.currentMainRunId,
        callId: request.callId,
        inputSha256,
        witnessSha256,
        receiptRef: receipt.id,
        receiptSha256: receipt.sha256,
      };
      const call = { ...callBody, sha256: subagentDispositionDigest(callBody) };
      const insert = this.store.db.prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)',
      );
      insert.run(kinds.receipt, receipt.id, scope.ownerId, JSON.stringify(receipt));
      if (current.headRaw === undefined)
        insert.run(kinds.head, attemptId, scope.ownerId, JSON.stringify(head));
      else {
        const changed = this.store.db
          .prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=? AND data=?')
          .run(JSON.stringify(head), kinds.head, attemptId, scope.ownerId, current.headRaw);
        must(
          changed.changes === 1,
          'SUBAGENT_DISPOSITION_CAS',
          'Disposition head compare-and-swap failed',
        );
      }
      insert.run(kinds.call, key, scope.ownerId, JSON.stringify(call));
      const recorded = this.state(scope, artifact).view;
      this.store.db.exec('COMMIT');
      begun = false;
      return { ...recorded, recordedReceipt: receipt, replayed: false };
    } catch (error) {
      if (begun) this.store.db.exec('ROLLBACK');
      if (error instanceof Error && /database is (?:locked|busy)/iu.test(error.message))
        throw new SubagentDispositionError(
          'SUBAGENT_DISPOSITION_CAS',
          'Another Store owns the disposition transaction',
        );
      throw error;
    }
  }
}
