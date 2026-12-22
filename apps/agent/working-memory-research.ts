import { createHash } from 'node:crypto';
import { textPageMessageLimit } from './read-page-limit.ts';
import { subagentLogPageContext } from './subagent-log-context.ts';
import { subagentMemoryPageContext, subagentOwnMemoryPageContext } from './subagent-memory-page.ts';
import { subagentTaskContextPage } from './subagent-task-context-tools.ts';
import type { Observation, ObservationInput } from './working-memory-types.ts';

const readers = new Set([
  'consult_specialists',
  'get_subagent_result',
  'read_subagent_log',
  'read_subagent_memory',
  'read_subagent_task_context',
  'read_tool_result',
  'search_tool_result',
  'search_archive',
  'read_session_history',
  'project_memory',
]);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = (...fields: unknown[]) => digest(JSON.stringify(fields));
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const sameRef = (request: unknown, id: string) =>
  request === id || request === 'r_' + id.slice(0, 12);

// Tool inspection metadata describes native raw pages. Search previews and
// indexes have a different identity and never advance these character ranges.
function archivePage(
  { args, name }: ObservationInput,
  text: string,
  page: Record<string, unknown>,
): Observation | undefined {
  const { archiveRef: ref, path, fileSha256, offset, end, totalChars } = page;
  const view = args.view ?? 'result';
  if (
    page.origin !== 'tool-archive' ||
    !sha(ref) ||
    !sameRef(args.ref, ref) ||
    (view !== 'archive' && view !== 'result') ||
    path !== 'archive/' + ref + (view === 'result' ? '/result' : '') ||
    !sha(fileSha256) ||
    !count(offset) ||
    !count(end) ||
    !count(totalChars) ||
    offset >= end ||
    end > totalChars ||
    text.length > textPageMessageLimit ||
    (!args.query && offset !== (args.offset ?? 0))
  )
    return;
  const next = end === totalChars ? '无' : end;
  const prefix = `归档 ${ref}，原始状态：完成，范围 ${offset}–${end}/${totalChars}，下一页 ${next}，匹配 true\n`;
  const start = text.length - (end - offset);
  if (
    !text.startsWith(prefix) ||
    start <= prefix.length ||
    text[start - 1] !== '\n' ||
    (offset === 0 && end === totalChars && digest(text.slice(start)) !== fileSha256)
  )
    return;
  return {
    kind: 'archive',
    key: hash(name, ref, view),
    version: fileSha256,
    label: 'r_' + ref.slice(0, 12) + ' ' + view,
    range: [offset, end, totalChars],
  };
}

function historyPage({ args, name }: ObservationInput, text: string): Observation | undefined {
  const split = text.indexOf('\n');
  if (split < 0 || text.length > textPageMessageLimit) return;
  const header =
    /^历史原文，仅供核查；来源 .*；范围 (\d+)–(\d+)\/(\d+)，下一页 (\d+|无)，匹配 true，SHA-256 ([a-f0-9]{64})$/u.exec(
      text.slice(0, split),
    );
  if (!header) return;
  const [, start, stop, size, next, version] = header;
  const offset = Number(start),
    end = Number(stop),
    total = Number(size);
  const body = text.slice(split + 1);
  if (
    ![offset, end, total].every(count) ||
    offset >= end ||
    end > total ||
    (!args.query && offset !== (args.offset ?? 0)) ||
    body.length !== end - offset ||
    next !== (end === total ? '无' : stop) ||
    (offset === 0 && end === total && digest(body) !== version)
  )
    return;
  const { messageId, runId, summaryRef, item, beforeMessageId, query } = args;
  // A keyword against a single message selects a slice, whereas a keyword
  // against the index selects a different set of messages.
  return {
    kind: 'archive',
    label: messageId ? '历史消息' : runId ? '历史检查点' : summaryRef ? '摘要来源' : '历史索引',
    key: hash(
      name,
      messageId,
      runId,
      summaryRef,
      item,
      beforeMessageId,
      messageId || runId ? null : query,
    ),
    version,
    range: [offset, end, total],
    ...(!messageId && !runId && { maxAgeMs: 30_000 }),
  };
}

function privatePage(
  input: ObservationInput,
  text: string,
  page: Record<string, unknown>,
): Observation | undefined {
  const { args, name, result, scope } = input;
  if (!scope) return;
  // Use exactly the same receipt checks as the context projectors. Never
  // recommend replaying a live memory read that grants a write revision.
  const params = [args, text, result.details, false, textPageMessageLimit] as const;
  if (name === 'read_subagent_log') {
    if (!args.detailRef || !subagentLogPageContext(...params)) return;
  } else if (name === 'read_subagent_task_context') {
    if (!subagentTaskContextPage(...params, scope)) return;
  } else {
    const project = args.taskId ? subagentMemoryPageContext : subagentOwnMemoryPageContext;
    if (!args.checkpointId || !project(...params, scope)) return;
  }
  const { fileSha256, offset, end, totalChars } = page;
  if (!sha(fileSha256) || !count(offset) || !count(end) || !count(totalChars) || end <= offset)
    return;
  return {
    kind: 'research',
    label:
      name === 'read_subagent_memory'
        ? '只读快照'
        : name === 'read_subagent_log'
          ? '工具原文'
          : '任务资料',
    key: hash(name, page.path, page.taskId, page.packageRef, page.field, page.checkpointId),
    version: hash(fileSha256, page.updateRef),
    range: [offset, end, totalChars],
  };
}

function report(
  { args, name, scope }: ObservationInput,
  task: Record<string, unknown>,
): Observation | undefined {
  const { hostObservation, ...delivery } = task;
  const host = record(hostObservation),
    activity = record(host?.activity),
    settlement = record(host?.settlement);
  if (
    !scope ||
    typeof task.id !== 'string' ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(task.id) ||
    args.taskId !== task.id ||
    (args.waitSeconds ?? 0) !== 0 ||
    task.projectId !== scope.projectId ||
    task.sessionId !== scope.sessionId ||
    !Array.isArray(task.changes) ||
    task.handoff ||
    task.userStop ||
    !(task.status === 'merged' || (task.status === 'verified' && !task.changes.length)) ||
    host?.source !== 'local-collaboration-runtime' ||
    host.matchesCurrentGoal === false ||
    (task.goalBinding && host.matchesCurrentGoal !== true) ||
    activity?.workerAttached !== false ||
    activity.merging !== false ||
    activity.cancellationRequested !== false ||
    activity.deliveryStopped !== false ||
    settlement?.settled !== true ||
    settlement.noDelivery ||
    settlement.sourceDisposition
  )
    return;
  // observedAt changes on every call. A worker report is historical data;
  // even a settled result cannot authorize integration or acceptance.
  return {
    kind: 'research',
    label: '历史汇报 ' + task.id.slice(0, 8),
    key: hash(name, task.id),
    version: hash(delivery, host.currentGoalBinding),
    maxAgeMs: 60_000,
  };
}

/** Only called with the authorized original native result. No summaries,
 * queries, instructions, private file names or child claims leave this adapter. */
export function researchObservation(input: ObservationInput): Observation | undefined {
  const { name, args, result } = input;
  if (!readers.has(name) || result.content.length !== 1) return;
  const [{ type, text }] = result.content;
  const details = record(result.details);
  if (
    type !== 'text' ||
    !text ||
    details?.failed ||
    (details?.outcome !== undefined && details.outcome !== 'completed') ||
    details?.referenceOnly ||
    details?.private
  )
    return;
  if (name === 'read_session_history') return historyPage(input, text);
  const inspected = record(details?.inspection);
  if (name === 'read_tool_result' && args.ref)
    return inspected && archivePage(input, text, inspected);
  if (name.startsWith('read_subagent_')) return inspected && privatePage(input, text, inspected);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return;
  }
  if (name === 'read_tool_result') {
    if (
      !Array.isArray(body) ||
      !body.length ||
      !body.every((row) => sha(row?.ref) && (row.state === 'completed' || row.state === 'failed'))
    )
      return;
    return {
      kind: 'archive',
      label: '近期索引',
      key: hash(name, 'list', args.query),
      version: digest(text),
      maxAgeMs: 15_000,
    };
  }
  const page = record(body);
  if (!page) return;
  if (name === 'get_subagent_result') return report(input, page);
  if (name === 'consult_specialists') {
    // A paid one-shot report is a reference, never a repeatable read. Keep
    // partial or unknown dispatches out of reuse without initiating retries.
    const { roles, question, evidence } = args;
    if (
      !Array.isArray(roles) ||
      roles.length < 1 ||
      roles.length > 2 ||
      new Set(roles).size !== roles.length ||
      !roles.every((role) => ['planner', 'reviewer', 'investigator'].includes(role)) ||
      typeof question !== 'string' ||
      !question.trim() ||
      typeof evidence !== 'string' ||
      !evidence.trim() ||
      details?.untrusted !== true ||
      details.grantsAcceptance !== false ||
      page.untrusted !== true ||
      page.grantsAcceptance !== false ||
      !Array.isArray(page.reports) ||
      page.reports.length !== roles.length ||
      JSON.stringify(details.reports) !== JSON.stringify(page.reports) ||
      !page.reports.every(
        (item, i) =>
          item?.role === roles[i] &&
          item.status === 'reported' &&
          [item.finding, item.nextCheck, item.uncertainty].every(
            (line) => typeof line === 'string' && line.trim(),
          ),
      )
    )
      return;
    return {
      kind: 'research',
      label: '咨询报告',
      key: hash(name, roles, question, evidence),
      version: digest(text),
    };
  }
  if (name === 'project_memory') {
    if (
      details?.dataOnly !== true ||
      details.grantsPermissions !== false ||
      page.dataOnly !== true ||
      page.grantsPermissions !== false ||
      page.restart ||
      page.unchanged ||
      (args.offset ?? 0) !== (page.offset ?? 0) ||
      typeof page.version !== 'string' ||
      !/^[a-f0-9]{32}$/.test(page.version) ||
      (args.version !== undefined && args.version !== page.version)
    )
      return;
    return {
      kind: 'research',
      label: args.history ? '历史记忆' : args.id ? '单条记忆' : '记忆索引',
      key: hash(
        name,
        args.query,
        args.id,
        args.topic,
        !!args.directory,
        !!args.history,
        !!args.metadata,
        args.offset ?? 0,
      ),
      version: digest(text),
      maxAgeMs: 30_000,
    };
  }
  if (!Array.isArray(page.matches) || typeof args.query !== 'string' || !args.query) return;
  if (name === 'search_tool_result') {
    if (
      !sha(page.ref) ||
      !sameRef(args.ref, page.ref) ||
      !sha(page.textSha256) ||
      (page.view !== 'result' && page.view !== 'archive') ||
      page.view !== (args.view ?? 'result')
    )
      return;
    return {
      kind: 'archive',
      key: hash(name, page.ref, page.view, args.query, !!args.isRegex, args.offset ?? 0),
      version: page.textSha256,
      label: 'r_' + page.ref.slice(0, 12) + ' ' + page.view,
    };
  }
  if (
    name === 'search_archive' &&
    record(page.coverage)?.complete === true &&
    ['fts5-trigram', 'hybrid', 'short-scan', 'scan-unbuilt'].includes(String(page.engine)) &&
    page.matches.every((hit) => sha(hit?.ref))
  ) {
    return {
      kind: 'archive',
      label: page.hasMore ? '搜索片段可续查' : '搜索片段',
      key: hash(name, args.query.trim(), page.limit, page.offset, args.cursor),
      version: hash(page.matches, page.nextCursor),
      maxAgeMs: 15_000,
    };
  }
}
