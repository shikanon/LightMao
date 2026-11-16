import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';
import type {
  HostDispositionWitness,
  SubagentDispositionScope,
} from '../../packages/shared/subagent-disposition.ts';
import type { SubagentChangesService } from './subagent-changes.ts';
import type { SubagentIntakeResult } from './subagent-intake.ts';
import { privateChangePageBinding } from './read-coverage.ts';
import { hasObservedSourceImplementationScope } from './subagent-source-contract.ts';
import { readSubagentExecutionScope, subagentDigest } from './subagent-no-delivery.ts';
import { hasStoppedSubagentSource } from './subagent-stopped-source.ts';
import type { SubagentSourceReview } from './subagent-source-review.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fail = (message: string): never => {
  throw Object.assign(Error(message), { statusCode: 409, code: 'SUBAGENT_DISPOSITION_EVIDENCE' });
};
type Page = HostDispositionWitness['textPages'][number] & { text: string };
type Evidence = HostDispositionWitness['evidenceRefs'][number];

/** Read one authenticated Main trace without constructing a TraceService (whose
 * startup recovery would interrupt live runs). No reports or model-authored
 * hashes qualify as evidence. A scan limit is an unproved read, never absence. */
function trace(store: Store, scope: SubagentDispositionScope, runId: string) {
  const head = store.get<TraceHead>('trace-head', runId, scope.ownerId);
  if (
    !head ||
    head.kind !== 'run' ||
    head.ownerId !== scope.ownerId ||
    head.runId !== runId ||
    head.projectId !== scope.projectId ||
    head.sessionId !== scope.sessionId ||
    head.goalId !== scope.goalId ||
    head.sequence < 1 ||
    head.sequence > 10000
  )
    return fail('缺少当前主运行的完整宿主轨迹，先读取真实变更正文。');
  const events = (
    store.db
      .prepare(
        "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? ORDER BY json_extract(data,'$.sequence') LIMIT 10001",
      )
      .all(scope.ownerId, runId) as { data: string }[]
  ).map((row) => JSON.parse(row.data) as TraceEvent);
  let previous = '',
    bytes = 0;
  if (events.length !== head.sequence) fail('主运行轨迹不完整。');
  for (const [index, event] of events.entries()) {
    const { hash: expected, ...body } = event;
    if (
      event.traceId !== runId ||
      event.sequence !== index + 1 ||
      event.previousHash !== previous ||
      subagentDigest(body) !== expected
    )
      fail('主运行轨迹链不符。');
    previous = event.hash;
  }
  if (previous !== head.lastHash) fail('主运行轨迹链头不符。');
  const payload = (event: TraceEvent) => {
    const stored =
      event.payloadRef &&
      store.get<{ text: string; sha256: string }>('trace-payload', event.payloadRef, scope.ownerId);
    if (
      !stored ||
      (bytes += Buffer.byteLength(stored.text)) > 64 * 1024 * 1024 ||
      hash(stored.text) !== stored.sha256 ||
      stored.sha256 !== event.payloadSha256
    )
      return fail('主运行证据载荷缺失、超出扫描范围或哈希不符。');
    return JSON.parse(stored.text);
  };
  return { events, payload };
}

/** Build a fresh source-only witness from text actually delivered to the current
 * Main model. This does not accept artwork, runtime behavior or cloud jobs. */
export async function buildSubagentDispositionWitness(o: {
  store: Store;
  changes: Pick<SubagentChangesService, 'review'>;
  scope: SubagentDispositionScope;
  task: SubAgentTask;
  mainRunId: string;
  currentReview?: SubagentSourceReview;
  signal?: AbortSignal;
}): Promise<HostDispositionWitness> {
  const { store, scope, task, mainRunId, signal } = o;
  signal?.throwIfAborted();
  const taskHash = subagentDigest(task);
  const requestScope = {
    ownerId: scope.ownerId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    taskId: task.id,
  };
  const manifest = await o.changes.review(
    { ...requestScope, view: 'manifest', limit: 4000 },
    signal,
  );
  if (
    manifest.status !== 'sealed' ||
    (!['reported', 'verified'].includes(task.status) && !hasStoppedSubagentSource(store, scope.ownerId, task)) ||
    manifest.taskId !== task.id ||
    manifest.projectId !== scope.projectId ||
    manifest.sessionId !== scope.sessionId ||
    manifest.taskStatus !== task.status ||
    manifest.privateSourceSha256 !== task.branchSha256 ||
    manifest.baseSourceSha256 !== task.baseSha256 ||
    !task.changes.length ||
    task.changes.length > 128 ||
    manifest.totalFiles !== task.changes.length
  )
    fail('只有封存且包含真实源码变化的实施交付可记录本项处置。');
  const files = task.changes
    .map((file) => ({
      path: file.path,
      kind:
        file.after === null
          ? ('deleted' as const)
          : file.before === null
            ? ('added' as const)
            : ('modified' as const),
      beforeSha256: file.before,
      afterSha256: file.after,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const proof = trace(store, scope, mainRunId);
  const requests = proof.events
    .filter((e) => e.kind === 'model.request')
    .map((event) => ({
      event,
      value: proof.payload(event) as {
        messages?: { role: string; content: unknown; tool_call_id?: string }[];
      },
    }));
  const pages: Page[] = [],
    evidence: Evidence[] = [];
  const addEvidence = (e: Evidence) => {
    if (!evidence.some((old) => old.kind === e.kind && old.ref === e.ref)) evidence.push(e);
  };
  const requestContains = (
    sequence: number,
    text: string,
    toolCallId?: string,
    identities: string[] = [],
  ) =>
    requests.find(
      (r) =>
        r.event.sequence > sequence &&
        r.value.messages?.some((m) => {
          if (
            toolCallId
              ? m.role !== 'tool' || m.tool_call_id !== toolCallId
              : !['system', 'developer'].includes(m.role)
          )
            return false;
          const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
          return (
            typeof content === 'string' &&
            identities.every((id) => content.includes(id)) &&
            (content.includes(text) || (!toolCallId && content.includes(JSON.stringify(text))))
          );
        }),
    );
  // Automatic intake is valid only when the sealed page was also present in an
  // actual subsequent model request; generating an archive alone is insufficient.
  for (const event of proof.events.filter((e) => e.kind === 'goal.subagent_intake.observed')) {
    const intake = proof.payload(event) as SubagentIntakeResult;
    if (typeof intake.text !== 'string' || !intake.text || !intake.proof) continue;
    const { sha256, ...body } = intake.proof;
    if (
      subagentDigest(body) !== sha256 ||
      body.ownerId !== scope.ownerId ||
      body.projectId !== scope.projectId ||
      body.sessionId !== scope.sessionId ||
      body.runId !== mainRunId ||
      body.goalId !== scope.goalId
    )
      fail('自动交付参考的宿主绑定不符。');
    // Earlier genuine intake in this same Main remains historical evidence.
    // Only the current complete constraint/source version can support a decision.
    if (body.contractHash !== (o.currentReview?.currentGoalHash ?? scope.contractHash)) continue;
    const received = requestContains(event.sequence, intake.text);
    if (!received) continue;
    const receipt = body.receipts.find(
      (r) =>
        r.taskId === task.id && r.taskSha256 === taskHash && r.privateSha256 === task.branchSha256 &&
        r.currentMainSha256 === manifest.mainSourceSha256 && r.manifestRef === manifest.ref &&
        r.manifestSha256 === manifest.sha256,
    );
    if (!receipt) continue;
    const { sha256: receiptSha, ...receiptBody } = receipt;
    if (subagentDigest(receiptBody) !== receiptSha) fail('自动交付参考封印不符。');
    const projection = JSON.parse(intake.text).tasks?.find(
      (t: { taskId: string }) => t.taskId === task.id,
    );
    for (const page of receipt.pages) {
      const text = projection?.page?.ref === page.ref ? projection.page.text : undefined;
      if (
        page.contentStatus !== 'text' ||
        !text ||
        hash(text) !== page.textSha256 ||
        text.length !== page.end - page.offset
      )
        continue;
      pages.push({
        ref: page.ref,
        sha256: page.sha256,
        path: page.path,
        view: page.view,
        offset: page.offset,
        end: page.end,
        totalChars: page.totalChars,
        contentStatus: 'text',
        text,
      });
    }
    if (pages.length) {
      addEvidence({ kind: 'trace-payload', ref: event.payloadRef!, sha256: event.payloadSha256! });
      addEvidence({
        kind: 'trace-payload',
        ref: received.event.payloadRef!,
        sha256: received.event.payloadSha256!,
      });
      break;
    }
  }
  if (!pages.length) {
    const details = (
      store.db
        .prepare(
          "SELECT data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.runId')=? AND json_extract(data,'$.name')='read_subagent_changes' ORDER BY rowid DESC LIMIT 128",
        )
        .all(scope.ownerId, mainRunId) as { data: string }[]
    ).map((row) => JSON.parse(row.data) as ToolDetail);
    for (const detail of details) {
      if (
        detail.projectId !== scope.projectId ||
        detail.sessionId !== scope.sessionId ||
        detail.state !== 'completed' ||
        detail.isError ||
        !detail.exactPage
      )
        continue;
      const stored = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId);
      if (!stored || hash(stored.text) !== detail.sha256) fail('私有交付工具原文缺失或哈希不符。');
      const raw = JSON.parse(stored!.text);
      const text = raw.result?.content
        ?.filter((c: { type: string }) => c.type === 'text')
        .map((c: { text: string }) => c.text)
        .join('\n');
      if (typeof text !== 'string' || raw.isError) continue;
      const bound = privateChangePageBinding(
        JSON.parse(text),
        raw.arguments,
        raw.result?.details?.inspection,
        scope,
      );
      if (
        !bound ||
        bound.page.taskId !== task.id ||
        bound.page.privateSourceSha256 !== task.branchSha256 ||
        !['diff', 'after'].includes(bound.page.view) ||
        !bound.page.text
      )
        continue;
      const finished = proof.events.find(
        (event) =>
          event.kind === 'tool.finished' &&
          event.toolDetailRef === detail.id &&
          event.status === 'completed',
      );
      if (!finished) continue;
      const received = requestContains(finished.sequence, bound.page.text, detail.toolCallId, [
        bound.page.ref,
        task.id,
        bound.page.privateSourceSha256,
      ]);
      if (!received) continue;
      pages.push({
        ref: bound.page.ref,
        sha256: bound.page.sha256,
        path: bound.page.file.path,
        view: bound.page.view as 'diff' | 'after',
        offset: bound.inspection.offset,
        end: bound.inspection.end,
        totalChars: bound.inspection.totalChars,
        contentStatus: 'text',
        text: bound.page.text,
      });
      addEvidence({ kind: 'tool-payload', ref: detail.id, sha256: detail.sha256 });
      addEvidence({
        kind: 'trace-payload',
        ref: received.event.payloadRef!,
        sha256: received.event.payloadSha256!,
      });
      break;
    }
  }
  if (!pages.length)
    fail(
      '尚未证明主模型读过该交付的真实diff/after正文；先read_subagent_changes读取相关文件，再作处置。',
    );
  for (const page of pages) {
    const fresh = await o.changes.review(
      {
        ...requestScope,
        path: page.path,
        view: page.view,
        offset: page.offset,
        limit: page.end - page.offset,
        ref: page.ref,
      },
      signal,
    );
    if (
      fresh.privateSourceSha256 !== task.branchSha256 ||
      fresh.mainSourceSha256 !== manifest.mainSourceSha256 ||
      fresh.sha256 !== page.sha256 ||
      fresh.text !== page.text ||
      fresh.totalChars !== page.totalChars ||
      fresh.status !== 'sealed' ||
      fresh.contentStatus !== 'text'
    )
      fail('交付正文或当前Main在处置读取期间变化，请回读后再决定。');
  }
  const finalManifest = await o.changes.review(
    { ...requestScope, view: 'manifest', limit: 4000, ref: manifest.ref },
    signal,
  );
  if (
    finalManifest.sha256 !== manifest.sha256 ||
    finalManifest.mainSourceSha256 !== manifest.mainSourceSha256
  )
    fail('交付清单在处置读取期间变化。');
  const execution = readSubagentExecutionScope(store, scope.ownerId, task, signal);
  // Declining a source attempt is not a no-delivery certificate. In particular,
  // never manufacture requiredDeliverables from capabilities or certify that
  // reports/tests were delivered. Keep the frozen role and source binding;
  // only an explicitly source-scoped, fully observed tool grant can be declined
  // here. The caller separately reconciles effects before closing the attempt.
  const sourceOnly = hasObservedSourceImplementationScope(task, execution?.tools);
  addEvidence({ kind: 'subagent-changes', ref: manifest.ref, sha256: manifest.sha256 });
  return {
    version: 1,
    origin: 'host',
    taskId: task.id,
    taskSha256: taskHash,
    privateSourceSha256: manifest.privateSourceSha256,
    taskStatus: task.status as 'reported' | 'verified' | 'interrupted',
    roleId: task.role.id,
    roleHash: subagentDigest(task.role),
    roleKind: 'implementer',
    currentMainRunId: mainRunId,
    currentMainSourceSha256: manifest.mainSourceSha256,
    ...(o.currentReview ? { currentReview: o.currentReview } : {}),
    manifest: { ref: manifest.ref, sha256: manifest.sha256, totalFiles: files.length, files },
    textPages: pages.map(({ text: _, ...page }) => page),
    evidenceRefs: evidence,
    settlementEligible: sourceOnly,
    coverage: 'source-delivery-decision-only',
    cloudArtifacts: 'not-assessed',
    runtimeAcceptance: 'not-assessed',
    grantsAcceptance: false,
    grantsPermissions: false,
  };
}
