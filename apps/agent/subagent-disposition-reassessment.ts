import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SubagentDispositionRead } from '../../packages/shared/subagent-disposition.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';
import type { SubagentIntakeReceipt, SubagentIntakeResult } from './subagent-intake.ts';
import type { SelectedSubagentDispositionWork } from './subagent-disposition-work.ts';
import { subagentDigest } from './subagent-no-delivery.ts';
import { subagentDispositionAttemptId, subagentDispositionDigest } from './subagent-disposition.ts';
import { validSubagentReadinessSelection } from './subagent-disposition-readiness.ts';
import { readHistoricalGoalAmendmentLineage } from './goal-scoped-amendment.ts';

export const SUBAGENT_REASSESSMENT_ATTEMPT_KIND = 'subagent-disposition-reassessment-attempt';
type Scope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  contractHash: string;
};
type ReadStore = Pick<Store, 'get'>;
const textHash = (text: string) => createHash('sha256').update(text).digest('hex');
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const equal = (a: unknown, b: unknown) => subagentDigest(a) === subagentDigest(b);
const scopeKeys = ['ownerId', 'projectId', 'sessionId', 'goalId', 'contractHash'] as const;
const sameScope = (a: Scope, b: Scope) => scopeKeys.every((k) => a[k] === b[k]);
export interface SubagentDispositionReassessment {
  version: 'changed-path-defer-reassessment-v1';
  workKey: string;
  scope: Scope;
  artifact: { taskId: string; taskSha256: string; privateSourceSha256: string };
  priorReceiptRef: string;
  priorReceiptSha256: string;
  priorHeadSha256: string;
  previousIntake: { ref: string; sha256: string };
  currentIntakeSha256: string;
  files: {
    path: string;
    beforeSha256: string | null;
    afterSha256: string | null;
    previousMainSha256: string | null;
    mainSha256: string | null;
  }[];
}

export function isOpenSubagentDefer(
  state: SubagentDispositionRead | undefined,
  scope: Scope,
  task: Pick<SubAgentTask, 'id' | 'branchSha256'>,
  taskSha256: string,
) {
  try {
    if (
      !state?.head ||
      !state.receipt ||
      state.closed !== false ||
      state.receipt.input.decision !== 'defer' ||
      state.grantsAcceptance !== false ||
      state.grantsPermissions !== false
    )
      return false;
    const { sha256: rs, ...r } = state.receipt,
      { sha256: hs, ...h } = state.head;
    const artifact = { taskId: task.id, taskSha256, privateSourceSha256: task.branchSha256! };
    const ledgerScope = Object.fromEntries(scopeKeys.map((k) => [k, scope[k]])) as Scope;
    return (
      sha(task.branchSha256) &&
      subagentDispositionDigest(r) === rs &&
      subagentDispositionDigest(h) === hs &&
      sameScope(state.receipt.scope, scope) &&
      sameScope(state.head.scope, scope) &&
      equal(state.receipt.artifact, artifact) &&
      equal(state.head.artifact, artifact) &&
      state.head.receiptRef === state.receipt.id &&
      state.head.receiptSha256 === rs &&
      state.head.sequence === state.receipt.sequence &&
      state.attemptId === subagentDispositionAttemptId(ledgerScope, artifact)
    );
  } catch {
    return false;
  }
}
function workKey(e: Pick<SubagentDispositionReassessment, 'scope' | 'artifact' | 'files'>) {
  // No Run, clock, global project hash, previous receipt, prose or previous Main
  // hash: another defer or an A→B→A source oscillation cannot refresh this ticket.
  const scope = Object.fromEntries(scopeKeys.map((k) => [k, e.scope[k]]));
  return subagentDigest({
    version: 'changed-path-defer-reassessment-v1',
    scope,
    artifact: e.artifact,
    files: e.files.map(({ previousMainSha256: _, ...f }) => f),
  });
}
export function validSubagentReassessment(
  e: SubagentDispositionReassessment | undefined,
  state: SubagentDispositionRead,
  scope: Scope,
  artifact: SubagentDispositionReassessment['artifact'],
) {
  return (
    !!e &&
    isOpenSubagentDefer(
      state,
      scope,
      { id: artifact.taskId, branchSha256: artifact.privateSourceSha256 },
      artifact.taskSha256,
    ) &&
    e.version === 'changed-path-defer-reassessment-v1' &&
    sameScope(e.scope, scope) &&
    equal(e.artifact, artifact) &&
    e.workKey === workKey(e) &&
    e.priorReceiptRef === state.receipt?.id &&
    e.priorReceiptSha256 === state.receipt?.sha256 &&
    e.priorHeadSha256 === state.head?.sha256 &&
    typeof e.previousIntake.ref === 'string' &&
    e.previousIntake.ref.length > 0 &&
    sha(e.previousIntake.sha256) &&
    sha(e.currentIntakeSha256) &&
    e.files.length > 0 &&
    e.files.length <= 128 &&
    e.files.every(
      (f) =>
        typeof f.path === 'string' &&
        f.path.length > 0 &&
        [f.beforeSha256, f.afterSha256, f.previousMainSha256, f.mainSha256].every(
          (v) => v === null || sha(v),
        ),
    ) &&
    e.files.some((f) => f.previousMainSha256 !== f.mainSha256)
  );
}
function filesMatch(receipt: SubagentIntakeReceipt, task: SubAgentTask) {
  if (
    receipt.totalFiles !== task.changes.length ||
    receipt.files.length !== task.changes.length ||
    new Set(receipt.files.map((f) => f.path)).size !== task.changes.length
  )
    return false;
  return task.changes.every((c) =>
    receipt.files.some(
      (f) =>
        f.path === c.path &&
        f.beforeSha256 === c.before &&
        f.afterSha256 === c.after &&
        (f.mainSha256 === null || sha(f.mainSha256)),
    ),
  );
}
/** Read an existing immutable Main intake cited by the authentic defer. Missing
 * old bytes/metadata never count as new evidence. No private Trace scan or I/O. */
export function readSubagentDeferReassessment(o: {
  store: ReadStore;
  scope: Scope;
  task: SubAgentTask;
  state: SubagentDispositionRead;
  receipt: SubagentIntakeReceipt;
  currentIntakeSha256: string;
  /** A host reader may inspect the original evidence after consumption. It
   * cannot select/refresh that source ticket; callers must authenticate a
   * different readiness proof and keep its own persistent work identity. */
  inspectConsumed?: boolean;
}): SubagentDispositionReassessment | undefined {
  const { store, scope, task, state, receipt } = o;
  if (
    !isOpenSubagentDefer(state, scope, task, subagentDigest(task)) ||
    !sha(o.currentIntakeSha256) ||
    receipt.taskId !== task.id ||
    receipt.taskSha256 !== subagentDigest(task) ||
    receipt.privateSha256 !== task.branchSha256 ||
    !filesMatch(receipt, task)
  )
    return;
  const scopeOnly = Object.fromEntries(scopeKeys.map((k) => [k, scope[k]])) as Scope;
  const artifact = {
    taskId: task.id,
    taskSha256: receipt.taskSha256,
    privateSourceSha256: receipt.privateSha256,
  };
  const currentFiles = [...receipt.files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => ({
      path: f.path,
      beforeSha256: f.beforeSha256,
      afterSha256: f.afterSha256,
      previousMainSha256: null,
      mainSha256: f.mainSha256,
    }));
  if (
    !o.inspectConsumed &&
    store.get(
      SUBAGENT_REASSESSMENT_ATTEMPT_KIND,
      workKey({ scope: scopeOnly, artifact, files: currentFiles }),
      scope.ownerId,
    )
  )
    return;
  const prior = state.receipt!;
  let bytes = 0;
  for (const ref of prior.witness.evidenceRefs) {
    if (ref.kind !== 'trace-payload') continue;
    const archived = store.get<{ id: string; text: string; sha256: string }>(
      'trace-payload',
      ref.ref,
      scope.ownerId,
    );
    if (
      !archived ||
      typeof archived.text !== 'string' ||
      (bytes += Buffer.byteLength(archived.text)) > 8 * 1024 * 1024 ||
      archived.id !== ref.ref ||
      archived.sha256 !== ref.sha256 ||
      textHash(archived.text) !== ref.sha256
    )
      return;
    let parsed: SubagentIntakeResult;
    try {
      parsed = JSON.parse(archived.text);
    } catch {
      return;
    }
    if (parsed?.proof?.version !== 'subagent-intake-v1') continue;
    const { sha256: seal, ...proof } = parsed.proof;
    if (
      subagentDigest(proof) !== seal ||
      !sameScope(proof, { ...scope, contractHash: prior.witness.currentReview?.currentGoalHash ?? scope.contractHash }) ||
      proof.runId !== prior.witness.currentMainRunId ||
      proof.currentMainSha256 !== prior.witness.currentMainSourceSha256
    )
      return;
    if (prior.witness.currentReview) {
      const review = prior.witness.currentReview;
      const { sha256: seal, ...body } = review;
      try {
        const historical = readHistoricalGoalAmendmentLineage(
          store as Pick<Store, 'get' | 'list'>, scope.ownerId, scope.goalId, scope.sessionId,
          scope.projectId, scope.contractHash, review.currentGoalHash);
        if (subagentDigest(body) !== seal || review.taskSha256 !== receipt.taskSha256 ||
          review.originalGoalBinding.contractHash !== scope.contractHash ||
          review.currentMainRunId !== prior.witness.currentMainRunId ||
          review.currentMainSourceSha256 !== prior.witness.currentMainSourceSha256 ||
          !equal(historical.lineage.current, review.currentContract) ||
          historical.lineage.sha256 !== review.lineageSha256) return;
      } catch { return; }
    }
    const old = proof.receipts.filter(
      (r) =>
        r.taskId === task.id &&
        r.taskSha256 === receipt.taskSha256 &&
        r.privateSha256 === receipt.privateSha256 &&
        r.manifestRef === prior.witness.manifest.ref,
    );
    if (old.length !== 1 || !filesMatch(old[0], task)) return;
    const { sha256: oldSeal, ...oldBody } = old[0],
      { sha256: currentSeal, ...currentBody } = receipt;
    if (subagentDigest(oldBody) !== oldSeal || subagentDigest(currentBody) !== currentSeal) return;
    const files = [...receipt.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((f) => ({
        path: f.path,
        beforeSha256: f.beforeSha256,
        afterSha256: f.afterSha256,
        previousMainSha256: old[0].files.find((p) => p.path === f.path)!.mainSha256,
        mainSha256: f.mainSha256,
      }));
    if (!files.some((f) => f.previousMainSha256 !== f.mainSha256)) return;
    const body = {
      version: 'changed-path-defer-reassessment-v1' as const,
      scope: Object.fromEntries(scopeKeys.map((k) => [k, scope[k]])) as Scope,
      artifact: {
        taskId: task.id,
        taskSha256: receipt.taskSha256,
        privateSourceSha256: receipt.privateSha256,
      },
      priorReceiptRef: prior.id,
      priorReceiptSha256: prior.sha256,
      priorHeadSha256: state.head!.sha256,
      previousIntake: { ref: ref.ref, sha256: ref.sha256 },
      currentIntakeSha256: o.currentIntakeSha256,
      files,
    };
    const evidence = { ...body, workKey: workKey(body) };
    // Presence (including damage) is never interpreted as an unused ticket.
    if (
      !o.inspectConsumed &&
      store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, evidence.workKey, scope.ownerId)
    )
      return;
    return evidence;
  }
}

/** Install only at a writable host boundary. Read-only evidence readers above
 * never construct services, migrate records, install indexes or write cache. */
export function installSubagentReassessmentAttemptStore(store: Pick<Store, 'db'>) {
  store.db
    .exec(`CREATE TRIGGER IF NOT EXISTS immutable_subagent_reassessment_update BEFORE UPDATE ON records WHEN OLD.kind='${SUBAGENT_REASSESSMENT_ATTEMPT_KIND}' BEGIN SELECT RAISE(ABORT,'immutable source reassessment attempt'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_subagent_reassessment_delete BEFORE DELETE ON records WHEN OLD.kind='${SUBAGENT_REASSESSMENT_ATTEMPT_KIND}' BEGIN SELECT RAISE(ABORT,'immutable source reassessment attempt'); END;`);
}
/** Record a tool invocation, including failed/unknown outcome, only after its
 * complete ToolPayload and immutable attempted Trace exist. Never claims that
 * the model's decision was committed, applied, accepted or successful. */
export function recordSubagentDispositionReassessmentAttempt(o: {
  store: Store;
  ownerId: string;
  selected: SelectedSubagentDispositionWork;
  toolDetailRef: string;
  attemptedTraceEventId: string;
  signal?: AbortSignal;
}) {
  o.signal?.throwIfAborted();
  const { store, selected } = o,
    e = selected.candidate.reassessment ?? selected.candidate.readinessReassessment;
  if (
    !e ||
    !sameScope(e.scope, selected.candidate.ledgerScope ?? selected.scope) ||
    selected.workKey !== e.workKey ||
    selected.attemptKey !== e.workKey ||
    e.scope.ownerId !== o.ownerId ||
    (e.version === 'changed-path-defer-reassessment-v1'
      ? e.workKey !== workKey(e)
      : !validSubagentReadinessSelection(e, { ...(selected.candidate.ledgerScope ?? selected.scope), runId: selected.scope.runId }, {
          taskId: selected.candidate.taskId,
          taskSha256: selected.candidate.taskSha256,
          privateSourceSha256: selected.candidate.privateSourceSha256,
        }))
  )
    throw Error('Invalid reassessment selection');
  const s = selected.scope,
    task = store.get<SubAgentTask>('subagent-task', e.artifact.taskId, o.ownerId),
    main = store.get<Run>('run', s.runId, o.ownerId),
    goal = store.get<AgentGoal>('agent-goal', s.goalId, o.ownerId);
  if (
    !task ||
    subagentDigest(task) !== e.artifact.taskSha256 ||
    !main ||
    main.workMode !== 'goal' ||
    main.goalId !== s.goalId ||
    main.projectId !== s.projectId ||
    main.sessionId !== s.sessionId ||
    goal?.contractHash !== s.contractHash ||
    goal.projectId !== s.projectId ||
    goal.sessionId !== s.sessionId
  )
    throw Error('Reassessment invocation scope changed');
  const detail = store.get<ToolDetail>('tool-detail', o.toolDetailRef, o.ownerId),
    p = store.get<{ text: string }>('tool-payload', o.toolDetailRef, o.ownerId),
    event = store.get<TraceEvent>('trace-event', o.attemptedTraceEventId, o.ownerId),
    head = store.get<TraceHead>('trace-head', s.runId, o.ownerId);
  if (
    !detail ||
    detail.name !== 'record_subagent_disposition' ||
    detail.ownerId !== o.ownerId ||
    detail.projectId !== s.projectId ||
    detail.sessionId !== s.sessionId ||
    detail.runId !== s.runId ||
    !['completed', 'failed', 'unknown'].includes(detail.state) ||
    !p ||
    textHash(p.text) !== detail.sha256 ||
    !event ||
    event.kind !== 'goal.subagent_disposition_work.attempted' ||
    event.traceId !== s.runId ||
    event.toolDetailRef !== detail.id ||
    !head ||
    head.kind !== 'run' ||
    head.goalId !== s.goalId ||
    head.projectId !== s.projectId ||
    head.sessionId !== s.sessionId
  )
    throw Error('Missing native reassessment invocation');
  const args = JSON.parse(p.text).arguments,
    ep =
      event.payloadRef &&
      store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef, o.ownerId);
  if (
    args?.taskId !== task.id ||
    JSON.parse(p.text).isError !== detail.isError ||
    !ep ||
    ep.sha256 !== event.payloadSha256 ||
    textHash(ep.text) !== ep.sha256
  )
    throw Error('Reassessment invocation payload mismatch');
  const called = JSON.parse(ep.text);
  if (
    called.workKey !== e.workKey ||
    called.taskId !== task.id ||
    called.attemptKey !== selected.attemptKey ||
    called.isError !== detail.isError
  )
    throw Error('Attempted event does not bind this work');
  const rows = store.db
    .prepare(
      "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? ORDER BY json_extract(data,'$.sequence') LIMIT 10001",
    )
    .all(o.ownerId, s.runId) as { data: string }[];
  let previous = '';
  if (rows.length !== head.sequence || rows.length > 10000)
    throw Error('Incomplete invocation Trace');
  for (let i = 0; i < rows.length; i++) {
    const { hash, ...body } = JSON.parse(rows[i].data) as TraceEvent;
    if (
      body.sequence !== i + 1 ||
      body.traceId !== s.runId ||
      body.previousHash !== previous ||
      subagentDigest(body) !== hash
    )
      throw Error('Invalid invocation Trace');
    previous = hash;
  }
  if (previous !== head.lastHash) throw Error('Invocation Trace head mismatch');
  const body = {
    id: e.workKey,
    version: 1,
    scope: e.scope,
    artifact: e.artifact,
    evidence: e,
    sourceRunId: s.runId,
    toolDetailRef: detail.id,
    toolPayloadSha256: detail.sha256,
    attemptedTrace: {
      id: event.id,
      hash: event.hash,
      payloadRef: event.payloadRef,
      payloadSha256: event.payloadSha256,
    },
    at: event.at,
    outcome: 'invoked' as const,
    toolState: detail.state,
    toolIsError: detail.isError,
    decisionSuccess: 'not-assessed' as const,
    progressGranted: false as const,
    grantsAcceptance: false as const,
    grantsPermissions: false as const,
  };
  installSubagentReassessmentAttemptStore(store);
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const existing = store.get<typeof body & { sha256: string }>(
      SUBAGENT_REASSESSMENT_ATTEMPT_KIND,
      e.workKey,
      o.ownerId,
    );
    if (existing) {
      const { sha256, ...raw } = existing;
      if (
        subagentDigest(raw) !== sha256 ||
        !sameScope(raw.scope, e.scope) ||
        !equal(raw.artifact, e.artifact)
      )
        throw Error('Damaged reassessment attempt');
      store.db.exec('COMMIT');
      return existing;
    }
    const record = { ...body, sha256: subagentDigest(body) };
    store.put(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, o.ownerId, record);
    store.db.exec('COMMIT');
    return record;
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
