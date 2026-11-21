import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { PlaytestJob } from '../../packages/shared/types.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { assertCompleteFunctionalSliceSource } from './game-functional-slice-source.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex');
const startKind = 'playtest-execution-start-v1';
const finishKind = 'playtest-execution-finish-v1';
type Pointer = { ref: string; sha256: string };
type Scope = { ownerId: string; projectId: string; sessionId: string; runId?: string; playtestId: string };
/** Only a host closure can supply this reader. Tokens, credentials and mutable
 * model prose never enter the retained environment/record projection. */
export interface PlaytestExecutionContext {
  read: (source: Readonly<EngineSnapshot>) => Promise<unknown>;
  /** Read-only original execution scope, authenticated by the current host.
   * Starting/finishing an execution always uses read, never this projection. */
  forOriginalExecution?: (job: Readonly<PlaytestJob>) => PlaytestExecutionContext;
}
type Capture = {
  source: EngineSnapshot;
  activityBefore: ReturnType<IsolatedExecutor['fileSourceBoundary']>;
  activityAfter: ReturnType<IsolatedExecutor['fileSourceBoundary']>;
  context?: unknown;
  contextFailure?: { code?: string; message?: string };
  reason?: string;
};
type Start = {
  id: string; sha256: string; protocol: typeof startKind; scope: Scope;
  capture: Capture; capturedAt: string; grantsAcceptance: false; grantsPermissions: false;
};
type Finish = {
  id: string; sha256: string; protocol: typeof finishKind; scope: Scope;
  start: Pointer; capture?: Capture; runtimeSnapshot?: EngineSnapshot;
  status: 'stable' | 'unknown'; reason?: string; outcome: PlaytestJob['status'];
  sourceSha256: string; capturedAt: string; grantsAcceptance: false; grantsPermissions: false;
  artifacts: {
    requestSha256?: string; traceSha256?: string; traceBytes?: number;
    inputSha256?: string; inputBytes?: number;
    captures: Array<{ id: string; sha256: string; bytes: number }>;
  };
};
type ReadStore = Pick<Store, 'get'>;
function must(v: unknown, reason: string): asserts v {
  if (!v) throw Object.assign(Error(reason), { code: 'PLAYTEST_EXECUTION_BOUNDARY_INVALID', statusCode: 409 });
}
const body = (record: Start | Finish) => {
  const { id: _, sha256: __, ...value } = record; return value;
};
export function installPlaytestExecutionBoundaryRecords(store: Store) {
  for (const kind of [startKind, finishKind])
    store.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${kind.replaceAll('-', '_')}_scope
      ON records(owner,json_extract(data,'$.scope.playtestId')) WHERE kind='${kind}';
      CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_update
      BEFORE UPDATE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable playtest execution boundary'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_${kind.replaceAll('-', '_')}_delete
      BEFORE DELETE ON records WHEN OLD.kind='${kind}'
      BEGIN SELECT RAISE(ABORT,'immutable playtest execution boundary'); END;`);
}
function commit<T extends Omit<Start | Finish, 'id' | 'sha256'>>(store: Store, value: T) {
  const sha256 = hash(value), record = { ...value,
    id: hash([value.protocol, value.scope.ownerId, sha256]), sha256 };
  store.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
    .run(value.protocol, record.id, value.scope.ownerId, JSON.stringify(record));
  return record;
}
const scope = (ownerId: string, job: PlaytestJob): Scope => ({
  ownerId, projectId: job.projectId, sessionId: job.sessionId, runId: job.runId, playtestId: job.id,
});
async function capture(executor: IsolatedExecutor, root: string, context: PlaytestExecutionContext,
  signal?: AbortSignal): Promise<Capture> {
  signal?.throwIfAborted();
  const activityBefore = executor.fileSourceBoundary(root);
  const source = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, signal);
  // Even incomplete manifests remain original evidence. They never qualify as stable.
  const value: Capture = { source, activityBefore, activityAfter: activityBefore };
  try { assertCompleteFunctionalSliceSource(source); }
  catch { value.reason = 'complete-source-unavailable'; }
  try { value.context = structuredClone(await context.read(structuredClone(source))); }
  catch (error) {
    value.reason ??= 'authenticated-host-context-unavailable';
    const failure = error instanceof Error ? error as Error & { code?: string } : undefined;
    value.contextFailure = {
      ...(failure?.code && /^[A-Z0-9_]{1,96}$/u.test(failure.code) ? { code: failure.code } : {}),
      ...(failure?.message ? { message: safeDiagnosticText(failure.message, 320) } : {}),
    };
  }
  value.activityAfter = executor.fileSourceBoundary(root);
  if (activityBefore.inFlight || value.activityAfter.inFlight ||
    hash(activityBefore) !== hash(value.activityAfter)) value.reason ??= 'source-write-during-capture';
  signal?.throwIfAborted();
  return value;
}
export async function beginPlaytestExecutionBoundary(input: {
  store: Store; executor: IsolatedExecutor; root: string; owner: string; job: PlaytestJob;
  context?: PlaytestExecutionContext; signal?: AbortSignal;
}): Promise<Start | undefined> {
  const { store, executor, root, owner, job, context, signal } = input;
  job.executionBoundary = { status: 'unknown', reason: 'host-binding-unavailable', grantsAcceptance: false };
  if (!context) return;
  try {
    const original = await capture(executor, root, context, signal);
    const record = commit(store, { protocol: startKind, scope: scope(owner, job), capture: original,
      capturedAt: new Date().toISOString(), grantsAcceptance: false, grantsPermissions: false }) as Start;
    job.executionBoundary = { status: 'unknown', reason: original.reason ?? 'execution-not-sealed',
      start: { ref: record.id, sha256: record.sha256 }, grantsAcceptance: false };
    return record;
  } catch {
    job.executionBoundary.reason = 'execution-start-unavailable';
  }
}
export async function finishPlaytestExecutionBoundary(input: {
  store: Store; executor: IsolatedExecutor; root: string; owner: string; job: PlaytestJob;
  context?: PlaytestExecutionContext; start?: Start; runtimeSnapshot?: EngineSnapshot;
  traceSha256?: string;
  traceBytes?: number;
}) {
  const { store, executor, root, owner, job, context, start, runtimeSnapshot } = input;
  if (!start || !context) return;
  let after: Capture | undefined, reason = start.capture.reason;
  try { after = await capture(executor, root, context); }
  catch { reason ??= 'execution-finish-unavailable'; }
  reason ??= after?.reason;
  if (job.status !== 'passed') reason ??= 'execution-not-passed';
  if (!input.traceSha256 || !(job.browserInputLog || job.nativeInputRecipe))
    reason ??= 'original-execution-artifacts-unavailable';
  if (!after || hash(start.capture.source) !== hash(after.source))
    reason ??= 'complete-source-changed';
  if (after && (hash(start.capture.activityBefore) !== hash(after.activityAfter) ||
    after.activityAfter.inFlight)) reason ??= 'source-write-during-execution';
  if (after && hash(start.capture.context) !== hash(after.context))
    reason ??= 'host-context-changed';
  try {
    must(runtimeSnapshot, 'runtime-snapshot-unavailable');
    assertCompleteFunctionalSliceSource(runtimeSnapshot);
    must(hash(runtimeSnapshot) === hash(start.capture.source) &&
      runtimeSnapshot.sha256 === job.sourceSha256, 'runtime-snapshot-mismatch');
  } catch { reason ??= 'runtime-snapshot-unavailable-or-different'; }
  const record = commit(store, { protocol: finishKind, scope: scope(owner, job),
    start: { ref: start.id, sha256: start.sha256 },
    ...(after ? { capture: after } : {}), ...(runtimeSnapshot ? { runtimeSnapshot } : {}),
    status: reason ? 'unknown' : 'stable', ...(reason ? { reason } : {}), outcome: job.status,
    sourceSha256: job.sourceSha256, capturedAt: new Date().toISOString(),
    artifacts: {
      requestSha256: job.engineJobId ? job.nativeRequestSha256 : job.browserRequestSha256,
      traceSha256: input.traceSha256,
      traceBytes: input.traceBytes,
      inputSha256: job.engineJobId ? job.nativeInputRecipe?.sha256 : job.browserInputLog?.sha256,
      inputBytes: job.engineJobId ? job.nativeInputRecipe?.bytes : job.browserInputLog?.bytes,
      captures: (job.captures ?? []).map(({ id, sha256, bytes }) => ({ id, sha256, bytes })),
    },
    grantsAcceptance: false, grantsPermissions: false }) as Finish;
  job.executionBoundary = { status: record.status, ...(reason ? { reason } : {}),
    start: record.start, finish: { ref: record.id, sha256: record.sha256 }, grantsAcceptance: false };
}
/** Original immutable execution evidence, not a claim about the current
 * project or an input/state/pixels/PCM semantic synchronization verdict. */
export async function readPlaytestExecutionRecords(store: ReadStore, owner: string, job: PlaytestJob,
  verifyArtifacts?: (artifacts: Finish['artifacts']) => Promise<void>) {
  const summary = job.executionBoundary;
  if (!summary?.start || !summary.finish) return {
    protocol: 'original-playtest-execution-page-v1', historicalOnly: true,
    status: 'unknown', reason: summary?.reason ?? 'historical-execution-binding-unavailable',
    grantsAcceptance: false, grantsPermissions: false,
  };
  const authenticate = <T extends Start | Finish>(kind: string, pointer: Pointer): T => {
    const record = store.get<T>(kind, pointer.ref, owner);
    must(record && record.id === pointer.ref && record.sha256 === pointer.sha256 &&
      hash(body(record)) === record.sha256 &&
      record.id === hash([kind, owner, record.sha256]) &&
      hash(record.scope) === hash(scope(owner, job)) &&
      record.grantsAcceptance === false && record.grantsPermissions === false,
    '原执行边界的完整记录、身份或SHA无法认证');
    return record;
  };
  const start = authenticate<Start>(startKind, summary.start);
  const finish = authenticate<Finish>(finishKind, summary.finish);
  must(hash(finish.start) === hash(summary.start) && finish.sourceSha256 === job.sourceSha256 &&
    finish.outcome === job.status && summary.status === finish.status && summary.reason === finish.reason,
  '原执行结果或前驱记录已变化');
  if (finish.status === 'stable') {
    must(finish.capture && finish.runtimeSnapshot && !start.capture.reason && !finish.capture.reason &&
      finish.outcome === 'passed' && hash(start.capture.source) === hash(finish.capture.source) &&
      hash(start.capture.source) === hash(finish.runtimeSnapshot) &&
      hash(start.capture.context) === hash(finish.capture.context) && start.capture.context !== undefined &&
      hash(start.capture.activityBefore) === hash(start.capture.activityAfter) &&
      hash(start.capture.activityBefore) === hash(finish.capture.activityBefore) &&
      hash(start.capture.activityBefore) === hash(finish.capture.activityAfter) &&
      start.capture.activityBefore.inFlight === 0, '原执行稳定性条件不完整');
    assertCompleteFunctionalSliceSource(start.capture.source);
  }
  if (!verifyArtifacts) return { protocol: 'original-playtest-execution-page-v1', historicalOnly: true,
    status: 'unknown', reason: 'original-artifact-reader-unavailable',
    grantsAcceptance: false, grantsPermissions: false };
  try { await verifyArtifacts(finish.artifacts); }
  catch { return { protocol: 'original-playtest-execution-page-v1', historicalOnly: true,
    status: 'unknown', reason: 'original-execution-artifacts-unavailable',
    grantsAcceptance: false, grantsPermissions: false }; }
  return { status: finish.status, start, finish } as const;
}
export async function readPlaytestExecutionBoundary(store: ReadStore, owner: string, job: PlaytestJob,
  offset = 0, snapshot?: string, verifyArtifacts?: (artifacts: Finish['artifacts']) => Promise<void>) {
  const original = await readPlaytestExecutionRecords(store, owner, job, verifyArtifacts);
  if (!original.start || !original.finish) return original;
  const { start, finish } = original;
  const text = JSON.stringify({ start, finish });
  const sha256 = hash({ start, finish });
  must(Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length &&
    (snapshot === undefined || snapshot === sha256) && (offset === 0 || snapshot === sha256),
  '执行边界页需要原snapshot和有效字符游标');
  const end = Math.min(offset + 3000, text.length);
  return { protocol: 'original-playtest-execution-page-v1', status: finish.status,
    reason: undefined, historicalOnly: true, snapshot: sha256, offset, totalChars: text.length,
    nextOffset: end < text.length ? end : null, complete: end === text.length,
    text: text.slice(offset, end), grantsAcceptance: false, grantsPermissions: false };
}
