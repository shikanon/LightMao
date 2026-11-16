import { z } from 'zod';
import { readPlaytestTrace, type ActionTraceDecision } from './playtest-trace.ts';

export const ACTION_PAGE_BYTES = 4000;
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const integer = z.number().int().nonnegative().safe();
const record = z.object({ index: integer, offset: integer, end: integer }).strict();
const boundedValue = z.union([
  z.object({ present: z.literal(false) }).strict(),
  z.object({ present: z.literal(true), complete: z.literal(false), originalBytes: integer }).strict(),
  z.object({ present: z.literal(true), complete: z.literal(true), value: z.unknown() }).strict(),
]);
const capture = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('available'), id: z.string().regex(/^capture-\d+$/u),
    sha256: sha, bytes: integer, observedAt: z.iso.datetime().optional(),
    capturedAt: z.iso.datetime().optional(),
    seconds: z.number().finite().nonnegative(),
  }).strict(),
  z.object({
    status: z.literal('unknown'),
    reason: z.enum(['observation-id-unavailable', 'no-same-source-capture', 'ambiguous-captures']),
  }).strict(),
]);
export type ActionCaptureLink = z.infer<typeof capture>;
const state = z.object({
  observationId: boundedValue,
  state: boundedValue,
  capture,
}).strict();
const row = z.object({
  index: integer, record,
  decisionRecordedAt: boundedValue,
  before: state.extend({ availableActions: boundedValue }).strict(),
  proposed: boundedValue,
  execution: z.object({ operation: z.string().max(80), recordIndex: integer }).strict().optional(),
  after: state.extend({ record }).strict().optional(),
}).strict();
const pageSchema = z.object({
  protocol: z.literal('playtest-action-page-v1'),
  view: z.literal('actions'),
  playtestId: z.uuid(), projectId: z.uuid(), sessionId: z.uuid().nullable(),
  sourceSha256: sha, snapshot: sha,
  offset: integer, limit: z.number().int().min(1).max(8),
  returned: integer, total: integer, totalChars: integer, omittedLargeRecords: integer,
  nextCursor: z.object({ offset: integer, snapshot: sha }).strict().nullable(),
  rows: z.array(row).max(8),
  coverage: z.literal('parseable-decision-records-in-log-order'),
  gameStateProvenance: z.literal('game-declared-untrusted'),
  captureTiming: z.literal('collected-after-observation; not-atomic-with-input'),
  acceptance: z.literal(false),
}).strict();
export type PlaytestActionPage = z.infer<typeof pageSchema>;
export const actionPageOptions = z.object({
  offset: integer.default(0), limit: z.number().int().min(1).max(8).default(4),
  snapshot: sha.optional(),
}).strict().refine((a) => a.offset === 0 || !!a.snapshot, '动作续页需要上一页snapshot');

function bounded(value: unknown, bytes: number): z.infer<typeof boundedValue> {
  if (value === undefined) return { present: false };
  const size = Buffer.byteLength(JSON.stringify(value));
  return size <= bytes ? { present: true, complete: true, value }
    : { present: true, complete: false, originalBytes: size };
}
const exact = (value: any): unknown => value?.present === true && value.complete === true
  ? value.value : undefined;
function narrow(value: any, bytes: number) {
  return value?.complete === true ? bounded(value.value, bytes) : value;
}
const unknownId: ActionCaptureLink = { status: 'unknown', reason: 'observation-id-unavailable' };

/** A second cursor over parseable decision records, not UTF-16 raw offsets.
 * The existing reader still streams the original archive and keeps its bounds. */
export async function readPlaytestActionPage(
  path: string,
  scope: Pick<PlaytestActionPage, 'playtestId' | 'projectId' | 'sessionId' | 'sourceSha256'>,
  options: z.input<typeof actionPageOptions>,
  captureForObservation: (id: string) => Promise<ActionCaptureLink>,
  signal?: AbortSignal,
): Promise<PlaytestActionPage> {
  const selection = actionPageOptions.parse(options);
  const trace = await readPlaytestTrace(path, 0, selection.snapshot, signal, selection);
  const selected = trace.actionRecords || [];
  const captures = new Map<string, ActionCaptureLink>();
  for (const item of selected) {
    for (const value of [item.observationId, item.after?.observationId]) {
      const id = exact(value);
      if (typeof id !== 'string' || !id || id.length > 200 || captures.has(id)) continue;
      signal?.throwIfAborted();
      captures.set(id, capture.parse(await captureForObservation(id)));
    }
  }
  const link = (id: unknown) => {
    const value = exact(id);
    return typeof value === 'string' ? captures.get(value) || unknownId : unknownId;
  };
  const project = (item: ActionTraceDecision, budget: number) => ({
    index: item.index, record: item.record,
    decisionRecordedAt: narrow(item.at, 100),
    before: {
      observationId: narrow(item.observationId, 200), state: narrow(item.state, budget),
      availableActions: narrow(item.availableActions, budget), capture: link(item.observationId),
    },
    proposed: narrow(item.proposed, budget),
    ...(item.execution ? { execution: item.execution } : {}),
    ...(item.after && item.afterRecord ? { after: {
      record: item.afterRecord,
      observationId: narrow(item.after.observationId, 200),
      state: narrow(item.after.state, budget), capture: link(item.after.observationId),
    } } : {}),
  });
  let count = selected.length, budget = 700;
  const format = () => ({
    protocol: 'playtest-action-page-v1' as const, view: 'actions' as const, ...scope,
    snapshot: trace.snapshot, offset: selection.offset, limit: selection.limit, returned: count,
    total: trace.diagnostic.decisions, totalChars: trace.totalChars,
    omittedLargeRecords: trace.diagnostic.omittedLargeRecords,
    nextCursor: selection.offset + count < trace.diagnostic.decisions
      ? { offset: selection.offset + count, snapshot: trace.snapshot } : null,
    rows: selected.slice(0, count).map((item) => project(item, budget)),
    coverage: 'parseable-decision-records-in-log-order' as const,
    gameStateProvenance: 'game-declared-untrusted' as const,
    captureTiming: 'collected-after-observation; not-atomic-with-input' as const,
    acceptance: false as const,
  });
  while (Buffer.byteLength(JSON.stringify(format())) > ACTION_PAGE_BYTES) {
    if (count > 1) count--;
    else if (budget > 160) budget = budget === 700 ? 400 : 160;
    else throw Error('动作页超出字节范围');
  }
  return pageSchema.parse(format());
}

/** Preserve the exact page, including its cursor and omissions, in Main. */
export function playtestActionPageContext(value: unknown) {
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success) return;
  const page = parsed.data;
  if (page.returned !== page.rows.length || page.offset + page.returned > page.total ||
    page.nextCursor?.offset !== (page.offset + page.returned < page.total
      ? page.offset + page.returned : undefined) ||
    page.nextCursor && (page.nextCursor.snapshot !== page.snapshot || page.returned === 0) ||
    page.rows.some((item, i) => item.index !== page.offset + i ||
      item.record.offset > item.record.end || item.record.end > page.totalChars ||
      item.execution && (!item.after || item.execution.recordIndex !== item.after.record.index) ||
      item.after && (item.after.record.index !== item.record.index + 1 ||
        item.after.record.offset < item.record.end || item.after.record.end > page.totalChars ||
        item.execution && item.execution.recordIndex !== item.after.record.index))
  ) return;
  const text = JSON.stringify(page);
  return Buffer.byteLength(text) <= ACTION_PAGE_BYTES ? text : undefined;
}
