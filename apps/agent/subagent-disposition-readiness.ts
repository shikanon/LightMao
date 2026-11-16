import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { SubagentDispositionRead } from '../../packages/shared/subagent-disposition.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';
import type { SubagentIntakeReceipt } from './subagent-intake.ts';
import { subagentDigest } from './subagent-no-delivery.ts';
import {
  assertFreshSubagentSourceExternalScope,
  type SubagentSourceExternalConfirmation,
} from './subagent-external-scope.ts';
import {
  isOpenSubagentDefer,
  readSubagentDeferReassessment,
  validSubagentReassessment,
  SUBAGENT_REASSESSMENT_ATTEMPT_KIND,
  type SubagentDispositionReassessment,
} from './subagent-disposition-reassessment.ts';

type Scope = SubagentDispositionReassessment['scope'];
type Artifact = SubagentDispositionReassessment['artifact'];
type ReadStore = Pick<Store, 'get' | 'list' | 'db'>;
const scopeKeys = ['ownerId', 'projectId', 'sessionId', 'goalId', 'contractHash'] as const;
const equal = (a: unknown, b: unknown) => subagentDigest(a) === subagentDigest(b);
const sameScope = (a: Scope, b: Scope) => scopeKeys.every((k) => a[k] === b[k]);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const externalRefusal =
  '原外部任务、当前插件权限或实时回执尚未确认；只能记录defer，不能关闭交付尝试。';

/** A new host-readiness opportunity, not a reset of an old failed source ticket.
 * The original native call and the fresh branded Task proof are both required. */
export interface SubagentDispositionReadiness {
  version: 'external-scope-defer-readiness-v1';
  workKey: string;
  scope: Scope;
  artifact: Artifact;
  mainRunId: string;
  currentIntakeSha256: string;
  priorReceiptRef: string;
  priorReceiptSha256: string;
  priorHeadSha256: string;
  previousAttempt: {
    id: string;
    sha256: string;
    toolDetailRef: string;
    toolPayloadSha256: string;
    attemptedTraceEventId: string;
  };
  readinessKey: string;
  causalEvidenceKey: string;
  externalCoverage: 'source-disposition-external-scope-only';
  feesOfRetainedUnknown: 'not-assessed';
  progressGranted: false;
  grantsAcceptance: false;
  grantsPermissions: false;
  grantsReplay: false;
}
type Original = { kind: string; id: string; sha256: string };
const minted = new WeakMap<
  object,
  { sha256: string; fresh: () => boolean; originalsFresh: () => boolean }
>();
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    Object.freeze(v);
    for (const x of Object.values(v)) freeze(x);
  }
  return v;
}
function workKey(e: Pick<SubagentDispositionReadiness, 'scope' | 'artifact' | 'readinessKey'>) {
  return subagentDigest({
    version: 'external-scope-defer-readiness-v1',
    scope: Object.fromEntries(scopeKeys.map((k) => [k, e.scope[k]])),
    artifact: e.artifact,
    readinessKey: e.readinessKey,
  });
}
function raw(store: ReadStore, owner: string, kind: string, id: string) {
  const r = store.db
    .prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
    .get(kind, owner, id) as { data: string } | undefined;
  return r && { value: JSON.parse(r.data), ref: { kind, id, sha256: hash(r.data) } };
}

/** Point reads only. No remote requests, scans, writes, status resets or replay. */
export function readSubagentReadinessReassessment(o: {
  store: ReadStore;
  scope: Scope & { runId: string };
  task: SubAgentTask;
  state: SubagentDispositionRead;
  receipt: SubagentIntakeReceipt;
  currentIntakeSha256: string;
  confirmation: Readonly<SubagentSourceExternalConfirmation>;
}): Readonly<SubagentDispositionReadiness> | undefined {
  try {
    const { store, scope, task, state, confirmation: c } = o;
    if (
      !isOpenSubagentDefer(state, scope, task, subagentDigest(task)) ||
      c.confirmed !== true ||
      !sha(c.readinessKey) ||
      c.taskId !== task.id ||
      c.mainRunId !== scope.runId ||
      c.coverage !== 'source-disposition-external-scope-only' ||
      c.grantsCompletion !== false ||
      c.grantsReplay !== false ||
      c.feeState !== 'not-assessed'
    )
      return;
    const goal = store.get<AgentGoal>('agent-goal', scope.goalId, scope.ownerId);
    if (!goal) return;
    const fresh = () =>
      assertFreshSubagentSourceExternalScope(c, {
        store,
        ownerId: scope.ownerId,
        task,
        goal,
        mainRunId: scope.runId,
        decision: c.decision,
      });
    if (!fresh()) return;
    const e = readSubagentDeferReassessment({ ...o, inspectConsumed: true });
    if (!e) return;
    const prior = raw(store, scope.ownerId, SUBAGENT_REASSESSMENT_ATTEMPT_KIND, e.workKey);
    if (!prior) return;
    const { sha256, ...attempt } = prior.value;
    if (
      sha256 !== subagentDigest(attempt) ||
      attempt.id !== e.workKey ||
      attempt.version !== 1 ||
      !sameScope(attempt.scope, scope) ||
      !equal(attempt.artifact, e.artifact) ||
      attempt.outcome !== 'invoked' ||
      attempt.toolState !== 'failed' ||
      attempt.toolIsError !== true ||
      attempt.decisionSuccess !== 'not-assessed' ||
      attempt.progressGranted !== false ||
      attempt.grantsAcceptance !== false ||
      attempt.grantsPermissions !== false ||
      !validSubagentReassessment(attempt.evidence, state, scope, e.artifact) ||
      attempt.evidence.workKey !== e.workKey
    )
      return;
    const run = raw(store, scope.ownerId, 'run', attempt.sourceRunId),
      detail = raw(store, scope.ownerId, 'tool-detail', attempt.toolDetailRef),
      payload = raw(store, scope.ownerId, 'tool-payload', attempt.toolDetailRef),
      event = raw(store, scope.ownerId, 'trace-event', attempt.attemptedTrace?.id),
      eventPayload = event && raw(store, scope.ownerId, 'trace-payload', event.value.payloadRef),
      head = raw(store, scope.ownerId, 'trace-head', attempt.sourceRunId);
    if (!run || !detail || !payload || !event || !eventPayload || !head) return;
    const r = run.value as Run,
      d = detail.value as ToolDetail,
      t = event.value as TraceEvent,
      h = head.value as TraceHead;
    if (
      r.id !== attempt.sourceRunId ||
      r.workMode !== 'goal' ||
      r.goalId !== scope.goalId ||
      r.projectId !== scope.projectId ||
      r.sessionId !== scope.sessionId ||
      d.name !== 'record_subagent_disposition' ||
      d.ownerId !== scope.ownerId ||
      d.runId !== r.id ||
      d.projectId !== scope.projectId ||
      d.sessionId !== scope.sessionId ||
      d.state !== 'failed' ||
      d.isError !== true ||
      d.sha256 !== attempt.toolPayloadSha256 ||
      hash(payload.value.text) !== d.sha256 ||
      d.summary.replace(/^Error:\s*/u, '').trim() !== externalRefusal ||
      t.kind !== 'goal.subagent_disposition_work.attempted' ||
      t.traceId !== r.id ||
      t.toolDetailRef !== d.id ||
      t.hash !== attempt.attemptedTrace.hash ||
      t.payloadRef !== attempt.attemptedTrace.payloadRef ||
      t.payloadSha256 !== attempt.attemptedTrace.payloadSha256 ||
      hash(eventPayload.value.text) !== t.payloadSha256 ||
      eventPayload.value.sha256 !== t.payloadSha256 ||
      h.kind !== 'run' ||
      h.runId !== r.id ||
      h.goalId !== scope.goalId ||
      h.projectId !== scope.projectId ||
      h.sessionId !== scope.sessionId ||
      h.sequence < t.sequence
    )
      return;
    const { hash: eventHash, ...eventBody } = t;
    if (subagentDigest(eventBody) !== eventHash) return;
    const p = JSON.parse(payload.value.text),
      called = JSON.parse(eventPayload.value.text);
    const error = p.result?.content
      ?.filter((x: any) => x.type === 'text')
      .map((x: any) => x.text)
      .join('\n')
      .replace(/^Error:\s*/u, '')
      .trim();
    if (
      p.arguments?.taskId !== task.id ||
      !['reject', 'rework'].includes(p.arguments?.decision) ||
      p.isError !== true ||
      error !== externalRefusal ||
      called.workKey !== e.workKey ||
      called.attemptKey !== e.workKey ||
      called.taskId !== task.id ||
      called.isError !== true
    )
      return;
    const value: SubagentDispositionReadiness = {
      version: 'external-scope-defer-readiness-v1',
      workKey: '',
      scope: e.scope,
      artifact: e.artifact,
      mainRunId: scope.runId,
      currentIntakeSha256: o.currentIntakeSha256,
      priorReceiptRef: state.receipt!.id,
      priorReceiptSha256: state.receipt!.sha256,
      priorHeadSha256: state.head!.sha256,
      previousAttempt: {
        id: e.workKey,
        sha256,
        toolDetailRef: d.id,
        toolPayloadSha256: d.sha256,
        attemptedTraceEventId: t.id,
      },
      readinessKey: c.readinessKey,
      causalEvidenceKey: c.causalEvidenceKey,
      externalCoverage: c.coverage,
      feesOfRetainedUnknown: 'not-assessed',
      progressGranted: false,
      grantsAcceptance: false,
      grantsPermissions: false,
      grantsReplay: false,
    };
    value.workKey = workKey(value);
    // Presence (even a damaged record) is never proof of an unused opportunity.
    if (store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, value.workKey, scope.ownerId)) return;
    const originals: Original[] = [prior, detail, payload, event, eventPayload].map((r) => r.ref);
    const originalsFresh = () =>
      originals.every((r) => raw(store, scope.ownerId, r.kind, r.id)?.ref.sha256 === r.sha256);
    minted.set(value, { sha256: subagentDigest(value), fresh, originalsFresh });
    return freeze(value);
  } catch {
    return;
  }
}

export function validSubagentReadinessReassessment(
  e: SubagentDispositionReadiness | undefined,
  state: SubagentDispositionRead,
  scope: Scope & { runId: string },
  artifact: Artifact,
) {
  try {
    return (
      !!e &&
      validSubagentReadinessSelection(e, scope, artifact) &&
      isOpenSubagentDefer(
        state,
        scope,
        { id: artifact.taskId, branchSha256: artifact.privateSourceSha256 },
        artifact.taskSha256,
      ) &&
      e.priorReceiptRef === state.receipt?.id &&
      e.priorReceiptSha256 === state.receipt?.sha256 &&
      e.priorHeadSha256 === state.head?.sha256 &&
      minted.get(e)!.fresh()
    );
  } catch {
    return false;
  }
}
/** Invocation recording happens after the tool, so it must not require the old
 * defer to remain open. The branded selection and original native bytes stay
 * mandatory; the existing journal separately verifies the new actual call. */
export function validSubagentReadinessSelection(
  e: SubagentDispositionReadiness,
  scope: Scope & { runId: string },
  artifact: Artifact,
) {
  const m = minted.get(e);
  return (
    !!m &&
    m.sha256 === subagentDigest(e) &&
    m.originalsFresh() &&
    e.version === 'external-scope-defer-readiness-v1' &&
    sameScope(e.scope, scope) &&
    e.mainRunId === scope.runId &&
    equal(e.artifact, artifact) &&
    e.workKey === workKey(e)
  );
}
