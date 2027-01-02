import { z } from 'zod';
import {
  TRACE_RECOVERY_INDEX,
  TRACE_RECOVERY_JSON,
  type Store,
} from '../../packages/shared/store.ts';
import type { TraceHead, TraceEvent } from '../../packages/shared/trace.ts';
import { shellCommandNames } from '../../packages/shared/shell-tools.ts';
import { verifiedTraceEvents } from './trace.ts';
import type { HistorySample } from './dream-sampling.ts';
import { failureCode } from './memory-failure-hints.ts';
import { memoryContentSha, type MemoryEvidenceSource } from './memory-evidence.ts';
import { memoryToolReceipt } from './project-memory-receipts.ts';
import {
  extractJsonPayload,
  type DreamComplete,
  type DreamCompleteInput,
  type DreamCompleteResult,
} from './project-dream-candidates.ts';

type Target = {
  projectId: string;
  sessionId: string;
  runId?: string;
  source?: Pick<MemoryEvidenceSource, 'kind' | 'ref'>;
};
const request = z
  .object({
    traceRequest: z
      .object({
        target: z.number().int().min(0).max(47),
        reason: z.enum(['conditions', 'evidence', 'counterexample']),
        focus: z.enum(['failure', 'verification', 'outcome']),
      })
      .strict(),
  })
  .strict();

const operations = new Set([
  'read_file',
  'edit_file',
  'write_file',
  'list_files',
  'read_document',
  'write_document',
  'test',
  'build',
  'compile',
  ...shellCommandNames,
]);
const allowedEvents = new Set([
  'tool.finished',
  'goal.acceptance',
  'goal.review',
  'memory.exploration',
  'context.guard',
  'run.finished',
]);
const terminal = new Set(['failed', 'completed', 'interrupted', 'cancelled', 'stopped']);
function describe(store: Store, owner: string, head: TraceHead, e: TraceEvent) {
  const event = {
    sequence: e.sequence,
    kind: e.kind,
    status:
      e.status &&
      (terminal.has(e.status) ||
        ['verified', 'blocked', 'accepted', 'candidate', 'rejected', 'observed'].includes(e.status))
        ? e.status
        : 'unknown',
  };
  if (e.kind === 'memory.exploration' && e.payloadRef) {
    const payload = store.get<{ text: string; sha256: string }>(
      'trace-payload',
      e.payloadRef,
      owner,
    );
    if (
      !payload ||
      payload.text.length > 8192 ||
      payload.sha256 !== e.payloadSha256 ||
      memoryContentSha(payload.text) !== payload.sha256
    )
      return event;
    const v = JSON.parse(payload.text);
    if (
      v.runId === head.runId &&
      v.checkRef === e.toolDetailRef &&
      ['project', 'personal'].includes(v.scope) &&
      ['method-repeat', 'reported'].includes(v.signal)
    )
      return { ...event, scope: v.scope, signal: v.signal };
  }
  if (e.kind !== 'tool.finished' || !e.toolDetailRef) return event;
  // Validate small receipts, never load arbitrary payloads, tool arguments,
  // diagnostics, model messages, or browser contents into the model context.
  const row = store.db
    .prepare(
      "SELECT length(CAST(data AS BLOB)) AS size FROM records WHERE kind='tool-payload' AND owner=? AND id=?",
    )
    .get(owner, e.toolDetailRef) as { size: number } | undefined;
  if (!row || row.size > 160_000) return event;
  const r = memoryToolReceipt(
    store,
    owner,
    head.projectId,
    head.sessionId,
    new Set([head.runId]),
    e.toolDetailRef,
  );
  if (!r || r.detail.name !== e.name) return event;
  const tool = operations.has(e.name) ? e.name : 'other';
  const target = r.args.path ?? r.args.command ?? r.args.cmd;
  return {
    ...event,
    tool,
    code: r.failed ? failureCode(r.text)?.[0] : undefined,
    target:
      typeof target === 'string'
        ? memoryContentSha(JSON.stringify([target, r.args.cwd, r.args.workdir])).slice(0, 16)
        : undefined,
    check: memoryContentSha(JSON.stringify([e.name, r.args])).slice(0, 16),
    result: r.failed
      ? 'failed'
      : shellCommandNames.includes(tool) && r.resultDetails?.status !== 'exited'
        ? 'unknown'
        : 'tool_completed',
    receipt: r.detail.id.slice(0, 16),
  };
}

function supplement(store: Store, owner: string, t: Target, focus: string) {
  const session = store.db
    .prepare(
      "SELECT 1 FROM records WHERE kind='session' AND owner=? AND id=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.activeRunId') IS NULL AND json_extract(data,'$.archivedAt') IS NULL",
    )
    .get(owner, t.sessionId, t.projectId);
  if (!session) return;
  // Resolve only after the model asks. The same session can contain many
  // independent tasks. Never substitute the newest run for the cited one.
  let runId = t.runId;
  if (t.source?.kind === 'message') {
    const message = store.db
      .prepare(
        `SELECT json_extract(m.value,'$.runId') run FROM records s,
      json_each(s.data,'$.messages') m WHERE s.kind='session' AND s.owner=? AND s.id=?
      AND json_extract(m.value,'$.id')=? LIMIT 1`,
      )
      .get(owner, t.sessionId, t.source.ref);
    if (!message) return;
    if (typeof message.run === 'string') runId = message.run;
  } else if (t.source?.kind === 'tool') {
    const detail = store.get<{ sessionId: string; projectId: string; runId: string }>(
      'tool-detail',
      t.source.ref,
      owner,
    );
    if (!detail || detail.sessionId !== t.sessionId || detail.projectId !== t.projectId) return;
    runId = detail.runId;
  } else if (t.source) return;
  const rows = store.db
    .prepare(
      `SELECT data FROM records WHERE kind='trace-head' AND owner=?
    AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
    AND (? IS NULL OR id=?) AND json_extract(data,'$.status')!='running'
    ORDER BY json_extract(data,'$.updatedAt') DESC,id LIMIT 3`,
    )
    .all(owner, t.projectId, t.sessionId, runId ?? null, runId ?? null) as { data: string }[];
  if (!runId && rows.length !== 1) return;
  for (const row of rows) {
    const h: TraceHead = JSON.parse(row.data);
    if (
      h.ownerId !== owner ||
      h.sessionId !== t.sessionId ||
      h.projectId !== t.projectId ||
      h.runId !== h.id ||
      (runId && runId !== h.id) ||
      !terminal.has(h.status) ||
      h.sequence > 4096 ||
      h.sequence < 2
    )
      continue;
    const size = store.db
      .prepare(
        `SELECT sum(length(CAST(data AS BLOB))) AS bytes FROM records INDEXED BY ${TRACE_RECOVERY_INDEX}
      WHERE kind='trace-event' AND owner=? AND ${TRACE_RECOVERY_JSON.traceId}=?`,
      )
      .get(owner, h.id) as { bytes: number };
    if (size.bytes > 4 * 1024 * 1024) continue;
    const { events } = verifiedTraceEvents(store, owner, h);
    const relevant = events.filter((e) => allowedEvents.has(e.kind));
    const index = relevant.findLastIndex((e) =>
      focus === 'failure'
        ? e.kind !== 'run.finished' &&
          (e.status === 'failed' ||
            e.status === 'blocked' ||
            e.status === 'rejected' ||
            e.kind === 'memory.exploration')
        : focus === 'verification'
          ? e.kind.startsWith('goal.') ||
            (e.kind === 'tool.finished' &&
              ['test', 'build', 'compile', ...shellCommandNames].includes(e.name))
          : e.kind === 'run.finished',
    );
    if (index < 0) continue;
    // A contiguous window around final acceptance may contain nothing but
    // intervening reads. Keep the check on both sides of a repair, plus the
    // final independent verdict. Verify arguments on a bounded set only.
    const result = new Map<number, ReturnType<typeof describe>>();
    const describeAt = (i: number) => {
      if (!result.has(i)) result.set(i, describe(store, owner, h, relevant[i]));
      return result.get(i)!;
    };
    const chosen = new Set<number>([index]);
    const take = (i: number) => {
      if (i >= 0 && i < relevant.length && chosen.size < 8) chosen.add(i);
    };
    const acceptance = relevant.findLastIndex((e) => e.kind.startsWith('goal.'));
    take(acceptance);
    if (acceptance !== -1) take(relevant.findLastIndex((e) => e.kind === 'run.finished'));
    const failed = relevant.findLastIndex(
      (e) => e.kind === 'tool.finished' && e.status === 'failed',
    );
    if (failed !== -1) {
      take(failed);
      const prior = describeAt(failed);
      if ('check' in prior) {
        let seen = 0;
        for (let i = relevant.length - 1; i > failed && seen < 12; i--) {
          const e = relevant[i];
          if (e.kind !== 'tool.finished' || e.name !== relevant[failed].name) continue;
          seen++;
          const step = describeAt(i);
          if ('check' in step && step.check === prior.check) {
            take(i);
            take(i - 1);
            break;
          }
        }
      }
      take(failed + 1);
    }
    const start = Math.max(0, Math.min(index - 3, relevant.length - 8));
    for (let i = start; i < start + 8; i++) take(i);
    return {
      integrity: 'verified',
      outcome: h.status,
      anchor: relevant[index].sequence,
      events: [...chosen].sort((a, b) => a - b).map(describeAt),
    };
  }
}

// Only use a projection, never the raw trace or arguments. A gap on one
// run cannot select a different session's acceptance as supporting evidence.
export function selectiveDreamTrace(
  store: Store,
  owner: string,
  projectId: string,
  samples: HistorySample[],
) {
  const checked = new Set<string>();
  const windows = [];
  for (const [sample, s] of samples.entries()) {
    if (!s.gap || !s.run || checked.has(s.run)) continue;
    if (checked.size >= 2) break;
    checked.add(s.run);
    try {
      const window = supplement(
        store,
        owner,
        { projectId, sessionId: s.source.sessionId, runId: s.run, source: s.source },
        'outcome',
      );
      if (window) {
        // If the first-pass receipt is already visible, reuse its index.
        // The trace contributes only independently observed status/order.
        const events = window.events.map((event) => {
          if (!('receipt' in event)) return event;
          const original = samples.findIndex(
            (item) =>
              item.source.kind === 'tool' &&
              item.run === s.run &&
              item.source.ref.startsWith(event.receipt),
          );
          return original < 0 ? event : { sample: original, result: event.result };
        });
        windows.push({ sample, gap: s.gap, outcome: window.outcome, events });
      }
    } catch {
      // A corrupt or deleted trace provides no evidence.
    }
  }
  return windows;
}

/** The model has no trace access. Only an exclusive, typed request
 * may select one of the caller's bound targets. No tools or recursive lookups. */
export async function completeWithDreamTrace(
  store: Store,
  owner: string,
  complete: DreamComplete,
  input: DreamCompleteInput,
  targets: Target[],
): Promise<{ reply: DreamCompleteResult; supplement?: unknown }> {
  input.signal?.throwIfAborted();
  if (!targets.length) return { reply: await complete(input) };
  const first = await complete({
    ...input,
    system:
      input.system +
      '\n默认直接按原格式总结。仅在重要结论缺证、适用条件不清或有反例时，可单独输出一次 {"traceRequest":{"target":0,"reason":"conditions","focus":"failure"}}。target 为材料中 traceTarget 或 traceTargets 的编号（0 至 ' +
      (Math.min(targets.length, 48) - 1) +
      '），reason 限 conditions/evidence/counterexample，focus 限 failure/verification/outcome。不得编造证据。',
  });
  input.signal?.throwIfAborted();
  let payload;
  try {
    payload = extractJsonPayload(first.text);
  } catch {
    return { reply: first };
  }
  const parsed = request.safeParse(payload);
  if (!parsed.success) return { reply: first };
  const q = parsed.data.traceRequest;
  if (!targets[q.target]) throw Error('补证目标不在本次材料中');
  let evidence;
  try {
    evidence = supplement(store, owner, targets[q.target], q.focus);
  } catch {
    // Incomplete, corrupt or missing records cannot provide evidence.
  }
  const traceSupplement = { ...q, ...(evidence ?? { integrity: 'unavailable' }) };
  let prompt: string;
  try {
    const original = JSON.parse(input.prompt);
    if (!original || typeof original !== 'object' || Array.isArray(original)) throw Error();
    prompt = JSON.stringify({ ...original, traceSupplement });
  } catch {
    prompt = input.prompt + '\ntraceSupplement=' + JSON.stringify(traceSupplement);
  }
  const reply = await complete({
    ...input,
    prompt,
    system:
      input.system +
      '\n已完成唯一一次轨迹补证。轨迹仅供核对、缩小范围或否决，不得替代原件。工具调用成功不代表任务成功，先后关系不能证明因果。缺失或冲突时放弃相应结论。仅按原格式返回最终结果，禁止再次请求补证。',
  });
  input.signal?.throwIfAborted();
  let repeated;
  try {
    repeated = extractJsonPayload(reply.text);
  } catch {
    /* caller validates final format */
  }
  if (request.safeParse(repeated).success) throw Error('复盘不允许重复补证');
  return { reply, supplement: traceSupplement };
}
