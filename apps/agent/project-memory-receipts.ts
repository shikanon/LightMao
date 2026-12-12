import type { Store } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubagentMemoryData } from '../../packages/shared/subagent-memory.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';

type JsonMap = Record<string, unknown>;
const object = (value: unknown): JsonMap | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonMap)
    : undefined;

export function memoryToolReceipt(
  store: Store,
  owner: string,
  projectId: string,
  sessionId: string,
  runIds: ReadonlySet<string>,
  id: string,
) {
  const detail = store.get<ToolDetail>('tool-detail', id, owner);
  if (
    !detail ||
    detail.ownerId !== owner ||
    detail.projectId !== projectId ||
    detail.sessionId !== sessionId ||
    !runIds.has(detail.runId) ||
    id !== memoryContentSha([projectId, detail.runId, detail.toolCallId].join('\0')) ||
    !['failed', 'completed'].includes(detail.state)
  )
    return;
  const raw = store.get<{ text: string }>('tool-payload', id, owner);
  if (!raw || memoryContentSha(raw.text) !== detail.sha256) return;
  let payload;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    return;
  }
  if (!object(payload?.arguments) || !Array.isArray(payload.result?.content)) return;
  const text = payload.result.content
    .filter(
      (p: { type?: string; text?: string }) => p?.type === 'text' && typeof p.text === 'string',
    )
    .map((p: { text: string }) => p.text)
    .join('\n');
  let value: JsonMap | undefined;
  try {
    value = object(JSON.parse(text));
  } catch {
    /* A tool can return plain text. */
  }
  return {
    detail,
    args: payload.arguments as JsonMap,
    text,
    value,
    resultDetails: object(payload.result.details),
    failed:
      detail.isError ||
      detail.state === 'failed' ||
      payload.isError === true ||
      payload.result.details?.failed === true ||
      payload.result.details?.outcome === 'failed',
  };
}
export type MemoryToolReceipt = NonNullable<ReturnType<typeof memoryToolReceipt>>;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const record = object(value);
  return record
    ? Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, canonical(record[key])]),
      )
    : value;
}

/** Only exact, repeatable inspections can substantiate a worker's trial. A read of
 * generated memory, a search query echoed back, or a model report is not a check. */
export function lessonObservation(receipt: MemoryToolReceipt) {
  const { detail, args, value } = receipt;
  if (
    !receipt.failed &&
    detail.name === 'read_file' &&
    typeof args.path === 'string' &&
    !args.path
      .replaceAll('\\', '/')
      .split('/')
      .some((part) => ['memory', '.', '..'].includes(part)) &&
    receipt.resultDetails?.filePage === true
  ) {
    const marker = '\n<file_contents untrusted="true">\n',
      trailer = '\n</file_contents>';
    const at = receipt.text.indexOf(marker),
      inspection = object(receipt.resultDetails.inspection);
    if (at < 0 || !receipt.text.endsWith(trailer) || inspection?.path !== args.path) return;
    const text = receipt.text.slice(at + marker.length, -trailer.length);
    if (
      typeof inspection.fileSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(inspection.fileSha256) ||
      typeof inspection.offset !== 'number' ||
      inspection.end !== inspection.offset + text.length
    )
      return;
    return {
      target: JSON.stringify([detail.name, inspection.path]),
      text,
      passed: true,
      complete: inspection.offset === 0 && inspection.end === inspection.totalChars,
    };
  }
  const check = playtestAssertions(receipt);
  if (!check || !value || !['passed', 'failed'].includes(String(value.status))) return;
  const passed =
    !receipt.failed &&
    value.status === 'passed' &&
    check.assertions.every((a) => a.passed === true);
  if (!passed && (value.status !== 'failed' || !check.assertions.some((a) => a.passed === false)))
    return;
  return {
    target: check.target,
    complete: true,
    passed,
    text: JSON.stringify(
      check.assertions.map((a) => ({
        field: a.field,
        op: a.op,
        value: a.value,
        passed: a.passed,
      })),
    ),
  };
}

function playtestAssertions(receipt: MemoryToolReceipt) {
  const { detail, args, value } = receipt;
  if (
    !['run_browser_playtest', 'run_godot_playtest'].includes(detail.name) ||
    !value ||
    !Array.isArray(value.assertions) ||
    !value.assertions.length ||
    !Array.isArray(args.assertions) ||
    !args.assertions.length
  )
    return;
  const assertions = value.assertions.map(object).filter((v): v is JsonMap => !!v);
  if (assertions.length !== value.assertions.length) return;
  const definition = (a: JsonMap) => [a.field, a.op, a.value, a.timing ?? 'final'];
  if (
    assertions.some((a) => typeof a.field !== 'string' || typeof a.op !== 'string') ||
    JSON.stringify(canonical(assertions.map(definition))) !==
      JSON.stringify(canonical(args.assertions.map((v) => definition(object(v) ?? {}))))
  )
    return;
  return {
    target: JSON.stringify([
      detail.name,
      args.entry ?? '',
      args.goal ?? '',
      canonical(assertions.map(definition)),
      canonical([
        args.actionRules,
        args.stopWhen,
        args.viewport,
        args.visible,
        args.maxSteps,
        args.maxDurationSeconds,
        args.waitForInitialRule,
        args.waitForStageRule,
      ]),
    ]),
    assertions,
  };
}

function traceSequence(
  store: Store,
  owner: string,
  taskId: string,
  kind: string,
  receipt: ToolDetail,
) {
  const rows = store.db
    .prepare(
      `SELECT json_extract(data,'$.sequence') AS seq FROM records WHERE kind='trace-event' AND owner=?
       AND json_extract(data,'$.traceId')=? AND json_extract(data,'$.kind')=?
       AND json_extract(data,'$.toolDetailRef')=? AND json_extract(data,'$.name')=? LIMIT 2`,
    )
    .all(owner, taskId, kind, receipt.id, receipt.name) as { seq: number }[];
  return rows.length === 1 ? rows[0].seq : undefined;
}

/** Both raw assertions must describe the same check in the same execution attempt.
 * The failed call must have ended before the passing check started. */
export function orderedChildRepair(
  store: Store,
  owner: string,
  task: SubAgentTask,
  state: SubagentMemoryData,
) {
  const attempts = state.attempts.filter(
    (a) => a.outcome === 'reported_failure' && a.refs?.some((r) => r.kind === 'tool'),
  );
  if (!attempts.length) return;
  const runs = subagentExecutionRuns(store, owner, task);
  const collect = (
    items: Array<{ id: string; refs?: SubagentMemoryData['facts'][number]['refs'] }>,
  ) =>
    items.flatMap((item) =>
      (item.refs ?? []).flatMap((ref) => {
        if (ref.kind !== 'tool') return [];
        const receipt = memoryToolReceipt(store, owner, task.id, task.id, runs, ref.id);
        if (!receipt || (ref.sha256 && receipt.detail.sha256 !== ref.sha256)) return [];
        const check = playtestAssertions(receipt);
        return check ? [{ item, receipt, check }] : [];
      }),
    );
  const failures = collect(attempts).filter(
    ({ receipt, check }) =>
      receipt.value?.status === 'failed' && check.assertions.some((a) => a.passed === false),
  );
  if (!failures.length) return;
  const checks = collect([
    ...state.facts,
    ...state.attempts.filter((a) => a.outcome === 'reported_success'),
  ]).filter(
    ({ receipt, check }) =>
      !receipt.failed &&
      receipt.value?.status === 'passed' &&
      check.assertions.every((a) => a.passed === true),
  );
  for (const failed of failures) {
    const ended = traceSequence(store, owner, task.id, 'tool.finished', failed.receipt.detail);
    if (ended === undefined) continue;
    for (const pass of checks) {
      if (
        pass.receipt.detail.runId !== failed.receipt.detail.runId ||
        pass.check.target !== failed.check.target
      )
        continue;
      const started = traceSequence(store, owner, task.id, 'tool.started', pass.receipt.detail);
      if (started !== undefined && started > ended)
        return {
          attemptId: failed.item.id,
          failedRef: failed.receipt.detail.id,
          checkedRef: pass.receipt.detail.id,
        };
    }
  }
}
