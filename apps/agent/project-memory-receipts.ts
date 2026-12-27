import type { Store } from '../../packages/shared/store.ts';
import type { ToolDetail } from '../../packages/shared/types.ts';
import type { SubagentMemoryData } from '../../packages/shared/subagent-memory.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';
import { sourceMutationDigest, sourceMutationReceipt } from './source-mutation.ts';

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
      .some((part) => ['memory', '.lightmao', '.', '..'].includes(part.toLowerCase())) &&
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
    (args.expectedSourceSha256 !== undefined && value.sourceSha256 !== args.expectedSourceSha256) ||
    (typeof args.goal === 'string' && typeof value.goal === 'string' && args.goal.trim() !== value.goal.trim()) ||
    (typeof args.entry === 'string' && typeof value.entry === 'string' && args.entry !== value.entry) ||
    JSON.stringify(canonical(assertions.map(definition))) !==
      JSON.stringify(canonical(args.assertions.map((v) => definition(object(v) ?? {}))))
  )
    return;
  // Preserve the original target encoding for existing recipes while binding
  // any additional playback conditions (e.g. probes or explicit replays).
  const { expectedSourceSha256: _version, assertions: _assertions, entry, goal, actionRules, stopWhen,
    viewport, visible, maxSteps, maxDurationSeconds, waitForInitialRule, waitForStageRule, ...extra } = args;
  return {
    target: JSON.stringify([
      detail.name,
      entry ?? value.entry ?? '',
      goal ?? value.goal ?? '',
      canonical(assertions.map(definition)),
      canonical([actionRules, stopWhen, viewport, visible, maxSteps, maxDurationSeconds, waitForInitialRule, waitForStageRule]),
      ...(Object.keys(extra).length ? [canonical(extra)] : []),
    ]),
    assertions,
  };
}

export const MAIN_REPAIR_KIND = 'project-memory-main-check';
export type RepairEvidence = {
  strength: 'diagnostic' | 'retested';
  causal: false;
  runId: string;
  failedRef: string;
  checkedRef: string;
  failedSha256: string;
  checkedSha256: string;
  fromSource?: string;
  toSource?: string;
  changes: { ref: string; sha256: string; path: string }[];
  failedChecks: number[];
  scope: { tool: string; entry?: string; goal?: string; conditionsSha256: string };
};

function tracedTools(store: Store, owner: string, trace: string, names: string[], start: number, end: number) {
  return store.db.prepare(
    `SELECT json_extract(data,'$.toolDetailRef') AS ref FROM records
       WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=?
       AND json_extract(data,'$.kind')='tool.finished'
       AND json_extract(data,'$.name') IN (SELECT value FROM json_each(?))
       AND json_extract(data,'$.sequence')>? AND json_extract(data,'$.sequence')<?
       ORDER BY json_extract(data,'$.sequence') DESC LIMIT 16`,
  ).all(owner, trace, JSON.stringify(names), start, end) as { ref: string }[];
}

export function changePath(receipt: MemoryToolReceipt) {
  const { detail, args, resultDetails } = receipt;
  const mutation = sourceMutationReceipt(detail.sourceMutation);
  if (receipt.failed || !mutation || !['write_file', 'edit_file'].includes(detail.name) ||
      JSON.stringify(mutation) !== JSON.stringify(resultDetails?.sourceMutation) ||
      mutation.toolCallId !== detail.toolCallId || mutation.toolName !== detail.name ||
      mutation.ownerId !== detail.ownerId || mutation.projectId !== detail.projectId ||
      mutation.sessionId !== detail.sessionId || mutation.runId !== detail.runId ||
      mutation.toolArgumentsSha256 !== sourceMutationDigest(args) ||
      typeof args.path !== 'string' || /(^|[\\/])memory([\\/]|$)/iu.test(args.path)) return;
  const path = args.path;
  if (mutation.effects.some(effect => effect.protocol === 'project-file-effects-v1' &&
      effect.outcome === 'completed' && effect.operation === detail.name && effect.paths.includes(path))) return path;
}

const sourceDigest = (value: unknown) =>
  typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined;

/** Match conventions on the recorded project-relative path only. A game
 * named "Playtest" or a runtime file called "contest.js" is ordinary code. */
function testSupportPath(path: string) {
  const parts = path.split(/[\\/]/u);
  const name = parts.pop()!;
  return parts.some(part => /^(?:tests?|specs?|fixtures?|mocks?|__(?:tests|mocks|fixtures|snapshots)__)$/iu.test(part)) ||
    /(?:^|[._-])(?:test|spec|mock|fixture)s?\.(?:[cm]?[jt]sx?|gd|cs|lua|py|json|tscn)$/iu.test(name) ||
    /^test_.+\.(?:gd|py)$/iu.test(name);
}

/** Record observations in execution order. A changed build and a committed
 * write between two checks are still insufficient to prove causality. */
function repairEvidence(
  store: Store, owner: string, trace: string,
  failure: MemoryToolReceipt, pass: MemoryToolReceipt,
): RepairEvidence | undefined {
  const a = lessonObservation(failure), b = lessonObservation(pass);
  const { runId, projectId, sessionId } = pass.detail;
  if (!a || a.passed || !b?.passed || a.target !== b.target || failure.detail.runId !== runId) return;
  // Require the same submitted assertions too, including any extra parameters
  // not represented by the normalized assertion result.
  if (JSON.stringify(canonical(failure.args.assertions)) !== JSON.stringify(canonical(pass.args.assertions))) return;
  const ended = traceSequence(store, owner, trace, 'tool.finished', failure.detail);
  const started = traceSequence(store, owner, trace, 'tool.started', pass.detail);
  if (ended === undefined || started === undefined || started <= ended) return;
  const changes: RepairEvidence['changes'] = [];
  for (const { ref } of tracedTools(store, owner, trace, ['write_file', 'edit_file'], ended, started)) {
    const receipt = memoryToolReceipt(store, owner, projectId, sessionId, new Set([runId]), ref);
    if (!receipt) continue;
    const path = changePath(receipt);
    const begin = traceSequence(store, owner, trace, 'tool.started', receipt.detail);
    const finish = traceSequence(store, owner, trace, 'tool.finished', receipt.detail);
    if (!path || begin === undefined || finish === undefined || begin <= ended || finish <= begin || finish >= started) continue;
    changes.push({ ref, path, sha256: receipt.detail.sha256 });
  }
  const fromSource = sourceDigest(failure.value?.sourceSha256);
  const toSource = sourceDigest(pass.value?.sourceSha256);
  const entry = pass.args.entry ?? pass.value?.entry;
  const goal = pass.args.goal ?? pass.value?.goal;
  const stable = [failure, pass].every(receipt => object(receipt.value?.executionBoundary)?.status !== 'unknown');
  const hasProjectChange = changes.some(change => !testSupportPath(change.path));
  const failedChecks = playtestAssertions(failure)!.assertions.flatMap((item, i) => item.passed === false ? [i] : []);
  return {
    strength: stable && hasProjectChange && fromSource && toSource && fromSource !== toSource ? 'retested' : 'diagnostic',
    causal: false, runId, failedRef: failure.detail.id, checkedRef: pass.detail.id,
    failedSha256: failure.detail.sha256, checkedSha256: pass.detail.sha256,
    fromSource, toSource, changes: changes.reverse(), failedChecks,
    scope: { tool: pass.detail.name, conditionsSha256: memoryContentSha(b.target),
      entry: typeof entry === 'string' ? entry.slice(0, 256) : undefined,
      goal: typeof goal === 'string' ? goal.slice(0, 300) : undefined },
  };
}

export function orderedMainRepair(
  store: Store, owner: string, projectId: string, sessionId: string, runId: string, checkedRef: string,
) {
  const runs = new Set([runId]);
  const pass = memoryToolReceipt(store, owner, projectId, sessionId, runs, checkedRef);
  if (!pass || !playtestAssertions(pass) || !lessonObservation(pass)?.passed) return;
  const started = traceSequence(store, owner, runId, 'tool.started', pass.detail);
  if (started === undefined) return;
  for (const { ref } of tracedTools(store, owner, runId, [pass.detail.name], 0, started)) {
    const prior = memoryToolReceipt(store, owner, projectId, sessionId, runs, ref);
    if (!prior) continue;
    const match = repairEvidence(store, owner, runId, prior, pass);
    if (match) return match;
  }
}

export function sameRepairEvidence(
  store: Store, owner: string, projectId: string, sessionId: string, trace: string, original: RepairEvidence,
) {
  const runs = new Set([original.runId]);
  const failure = memoryToolReceipt(store, owner, projectId, sessionId, runs, original.failedRef);
  const pass = memoryToolReceipt(store, owner, projectId, sessionId, runs, original.checkedRef);
  if (!failure || !pass) return false;
  const current = repairEvidence(store, owner, trace, failure, pass);
  return current?.strength === 'retested' && current.failedSha256 === original.failedSha256 &&
    current.checkedSha256 === original.checkedSha256 &&
    current.scope.conditionsSha256 === original.scope.conditionsSha256 &&
    JSON.stringify(current.changes) === JSON.stringify(original.changes);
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
  let diagnostic;
  for (const failed of failures) {
    for (const pass of checks) {
      if (
        pass.receipt.detail.runId !== failed.receipt.detail.runId ||
        pass.check.target !== failed.check.target
      )
        continue;
      const evidence = repairEvidence(store, owner, task.id, failed.receipt, pass.receipt);
      if (!evidence) continue;
      const result = { attemptId: failed.item.id, ...evidence };
      if (evidence.strength === 'retested') return result;
      diagnostic ??= result;
    }
  }
  return diagnostic;
}
