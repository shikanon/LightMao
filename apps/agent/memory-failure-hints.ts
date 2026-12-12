import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha, type MemoryEvidenceSource } from './memory-evidence.ts';
import { memoryToolReceipt, type MemoryToolReceipt } from './project-memory-receipts.ts';

export type FailureHint = {
  id: string;
  title: string;
  text: string;
  signal: string;
  tool: string;
  expiresAt: string;
  status: 'hint';
  priority: 'check-only';
  dataOnly: true;
  grantsPermissions: false;
};

const dismissed = 'memory-failure-hint-discard';
const hintLifetime = 7 * 24 * 60 * 60 * 1000;
const fileTools = new Set([
  'read_file',
  'list_files',
  'write_file',
  'edit_file',
  'inspect_module_links',
  'read_document',
  'write_document',
  'convert_document',
]);
const commands = new Set([
  'run_command',
  'run_shell',
  'execute_command',
  'compile',
  'build',
  'test',
]);
const tools = [...fileTools, ...commands];

/** Only fixed names / numeric compiler codes, never arbitrary text following the code. */
export function failureCode(text: string) {
  return /\b(?:TS\d{3,6}|ERR_(?:MODULE_NOT_FOUND|PACKAGE_PATH_NOT_EXPORTED|REQUIRE_ESM|UNKNOWN_FILE_EXTENSION)|ENOENT|ENOTDIR|EISDIR|EACCES|EPERM|EADDRINUSE|ECONNREFUSED|ENOSPC|EEXIST|MODULE_NOT_FOUND|PROJECT_DIRECTORY_MISSING|TypeError|SyntaxError|ReferenceError|FileNotFoundError|ModuleNotFoundError|PermissionError|UnicodeDecodeError)\b/u.exec(
    text,
  );
}

function candidateTarget(tool: string, args: Record<string, unknown>) {
  if (fileTools.has(tool) && typeof args.path === 'string') {
    const path = args.path.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (
      !path ||
      path.length > 320 ||
      /^(?:\/|\w:|~)|[\r\n\0]/u.test(path) ||
      path.split('/').some((p) => /^\.|^memory$|^MEMORY\.md$/iu.test(p))
    )
      return;
    return { target: path, context: '' };
  }
  if (!commands.has(tool)) return;
  const command = args.command ?? args.cmd;
  if (
    typeof command !== 'string' ||
    !command.trim() ||
    command.length > 320 ||
    /[\r\n\0]/u.test(command)
  )
    return;
  const cwd = args.cwd ?? args.workdir ?? '.';
  if (typeof cwd !== 'string') return;
  return { target: command.trim(), context: cwd };
}

function hintText(code: string) {
  if (/^(?:ENOENT|ENOTDIR|EISDIR|FileNotFoundError|PROJECT_DIRECTORY_MISSING)$/u.test(code))
    return '先核对当前目录、目标路径及文件是否存在。';
  if (/^(?:EACCES|EPERM|PermissionError)$/u.test(code)) return '先核对当前授权和目标的读写范围。';
  if (/^(?:TS2307|TS7016|ERR_|MODULE_NOT_FOUND|ModuleNotFoundError)/u.test(code))
    return '先核对当前依赖、导入路径和类型声明。';
  if (/^(?:EADDRINUSE|ECONNREFUSED)$/u.test(code)) return '先核对当前服务状态和端口。';
  if (code === 'UnicodeDecodeError') return '先核对当前文档的编码。';
  return '先核对当前输入、版本及报错位置。';
}

function targetMatch(query: string, target: string) {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?:^|[^a-zA-Z0-9_./-])(?:\\./)?' + escaped + '(?![a-zA-Z0-9_./-])', 'u').test(
    query,
  );
}

/** A hint is a disposable query view. No raw error, command or path is copied
 * to the model or written back as a project rule. */
export function searchFailureHints(
  store: Store,
  owner: string,
  projectId: string,
  query: string,
  id?: string,
  limit = 1,
): FailureHint[] {
  if (limit <= 0 || (!id && !query.trim())) return [];
  return currentHints(store, owner, projectId, query.trim(), id, limit);
}

export function listFailureHints(store: Store, owner: string, projectId: string) {
  return { items: currentHints(store, owner, projectId, '', undefined, 25) };
}

export function discardFailureHint(store: Store, owner: string, projectId: string, id: string) {
  if (store.get<{ projectId: string }>(dismissed, id, owner)?.projectId === projectId)
    return { id, status: 'discarded' };
  if (!searchFailureHints(store, owner, projectId, '', id).length)
    throw Object.assign(new Error('提示已失效或不存在'), { statusCode: 404 });
  return store.put(dismissed, owner, { id, status: 'discarded', projectId });
}

type Observation = {
  id: string;
  target: string;
  tool: string;
  signal: string;
  expiresAt: number;
  root: string;
  sources: MemoryEvidenceSource[];
};

function observation(
  owner: string,
  projectId: string,
  receipt: MemoryToolReceipt,
): Observation | undefined {
  const { detail, args, failed, text } = receipt;
  const code = failed && failureCode(text);
  if (!code) return;
  const choice = candidateTarget(detail.name, args);
  if (!choice) return;
  const root = memoryContentSha(JSON.stringify([owner, projectId, detail.name, choice]));
  const signal = code[0];
  return {
    id: memoryContentSha(JSON.stringify(['failure-check', root, signal])),
    root,
    signal,
    target: choice.target,
    tool: detail.name,
    expiresAt: Date.parse(detail.at) + hintLifetime,
    sources: [
      {
        kind: 'tool',
        sessionId: detail.sessionId,
        ref: detail.id,
        quote: signal,
        sha256: memoryContentSha(text),
        range: { start: code.index, end: code.index + signal.length },
      },
    ],
  };
}

type Recent = {
  id: string;
  sessionId: string;
  runId: string;
  tool: string;
  args: string;
  at: string;
  failed: number;
  bytes: number;
  sealed: number;
};

function observations(store: Store, owner: string, projectId: string, query = '', id?: string) {
  const now = Date.now();
  // A code by itself is searchable. An explicitly named file/command must
  // match the target, even when other targets failed with the same code.
  const codeOnly =
    failureCode(query) &&
    !/(?:[\w-]+\.[a-zA-Z][a-zA-Z0-9]{0,11}\b|[\w-]+\/|\b(?:pnpm|npm|yarn|python|node|cargo|git|pip)\s)/u.test(
      query,
    );
  // A bounded read of metadata sees a later success even before the next idle
  // review. Do not scan transcripts, rehydrate every result or learn from forks.
  const recent = store.db
    .prepare(
      `
    SELECT d.id, json_extract(d.data,'$.sessionId') sessionId, json_extract(d.data,'$.runId') runId,
           json_extract(d.data,'$.name') tool, json_extract(d.data,'$.argsSummary') args,
           json_extract(d.data,'$.at') at, json_extract(d.data,'$.payloadChars') bytes,
           (json_extract(d.data,'$.state')='failed' OR json_extract(d.data,'$.isError')=1) failed,
           (json_extract(s.data,'$.status') IN ('completed','failed','interrupted')
             AND json_extract(s.data,'$.activeRunId') IS NULL) sealed
    FROM records d CROSS JOIN records s
    WHERE d.kind='tool-detail' AND d.owner=? AND json_extract(d.data,'$.projectId')=?
      AND json_extract(d.data,'$.name') IN (SELECT value FROM json_each(?))
      AND json_extract(d.data,'$.state') IN ('failed','completed')
      AND s.kind='session' AND s.owner=d.owner AND s.id=json_extract(d.data,'$.sessionId')
      AND json_extract(s.data,'$.projectId')=? AND json_extract(s.data,'$.parentId') IS NULL
    ORDER BY d.rowid DESC LIMIT 64`,
    )
    .all(owner, projectId, JSON.stringify(tools), projectId) as Recent[];
  if (!recent.some((row) => row.failed && row.sealed)) return [];
  const closed = new Set<string>();
  const active = new Map<string, Observation>();
  const runs = new Map<string, Set<string>>();
  // At is the completion time. Earlier tool starts can finish after later starts.
  recent.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  for (const row of recent) {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || at > now || at + hintLifetime <= now) continue;
    // The summary can narrow retrieval or stop a hint. A positive observation
    // always requires the verified original receipt and exact tool arguments.
    let described;
    try {
      described = candidateTarget(row.tool, JSON.parse(row.args));
    } catch {
      /* Old and truncated summaries cannot establish a target. */
    }
    const root =
      described && memoryContentSha(JSON.stringify([owner, projectId, row.tool, described]));
    if (root && closed.has(root)) continue;
    if (query && !id && described && !targetMatch(query, described.target) && !codeOnly) continue;
    let hit: Observation | undefined;
    if (row.failed && row.sealed && row.bytes > 0 && row.bytes <= 128_000) {
      try {
        const receipt = memoryToolReceipt(
          store,
          owner,
          projectId,
          row.sessionId,
          new Set([row.runId]),
          row.id,
        );
        if (receipt) hit = observation(owner, projectId, receipt);
      } catch {
        /* Never trust a missing or malformed receipt. */
      }
    }
    // A later success or change of failure ends the earlier episode. A new
    // failure after recovery must earn its own independent reproduction.
    if (!hit || (root && root !== hit.root)) {
      if (root) closed.add(root);
      continue;
    }
    if (closed.has(hit.root)) continue;
    const current = active.get(hit.root);
    if (current && current.signal !== hit.signal) {
      closed.add(hit.root);
      continue;
    }
    if (
      (id && id !== hit.id) ||
      (!id &&
        query &&
        !targetMatch(query, hit.target) &&
        !(codeOnly && targetMatch(query, hit.signal)))
    ) {
      closed.add(hit.root);
      continue;
    }
    if (current) {
      if (
        !runs.get(hit.root)?.has(row.runId) &&
        !current.sources.some((s) => s.sessionId === row.sessionId)
      ) {
        current.sources.push(hit.sources[0]);
        runs.get(hit.root)?.add(row.runId);
      }
    } else if (!store.get(dismissed, hit.id, owner)) {
      active.set(hit.root, hit);
      runs.set(hit.root, new Set([row.runId]));
    }
  }
  return [...active.values()];
}

// Match the retained source set, not just a repeated keyword in a note or
// assistant message. A reviewed single hint still never creates a rule.
function reviewed(store: Store, owner: string, projectId: string, hit: Observation) {
  const rows = store.db
    .prepare(
      `
    SELECT json_extract(r.data,'$.status') status, json_extract(f.value,'$.sources') sources
    FROM records r, json_each(r.data,'$.findings') f WHERE r.kind='memory-history-snapshot'
      AND r.owner=? AND json_extract(r.data,'$.projectId')=? AND json_extract(r.data,'$.origin')='local'
      AND json_extract(f.value,'$.hintId')=? ORDER BY r.rowid DESC LIMIT 1`,
    )
    .get(owner, projectId, hit.id) as { status: string; sources: string } | undefined;
  if (!rows || rows.status === 'discarded') return rows?.status;
  const prior = JSON.parse(rows.sources) as MemoryEvidenceSource[];
  const matched = hit.sources.filter((s) =>
    prior.some((p) => p.sessionId === s.sessionId && p.ref === s.ref && p.sha256 === s.sha256),
  );
  return matched.length >= 2 ? rows.status : undefined;
}

export function unreviewedFailures(
  store: Store,
  owner: string,
  projectId: string,
  sessions: ReadonlySet<string>,
) {
  return observations(store, owner, projectId).flatMap((hit) => {
    const sources = hit.sources.filter((s) => sessions.has(s.sessionId));
    if (sources.length < 2 || reviewed(store, owner, projectId, hit)) return [];
    return [{ hintId: hit.id, signal: hit.signal, sources: sources.slice(0, 4) }];
  });
}

function currentHints(
  store: Store,
  owner: string,
  projectId: string,
  query: string,
  id: string | undefined,
  limit: number,
) {
  const items: FailureHint[] = [];
  for (const hit of observations(store, owner, projectId, query, id)) {
    const review = reviewed(store, owner, projectId, hit);
    if (review === 'discarded') continue;
    const detail = review === 'accepted' ? '不同会话的工具结果均出现 ' : '曾出现 ';
    items.push({
      id: hit.id,
      tool: hit.tool,
      signal: hit.signal,
      title: '近期失败 · ' + hit.signal,
      text:
        hit.tool +
        ' ' +
        detail +
        hit.signal +
        '。' +
        hintText(hit.signal) +
        '仅作排查线索，不排除原方案。',
      expiresAt: new Date(hit.expiresAt).toISOString(),
      status: 'hint',
      priority: 'check-only',
      dataOnly: true,
      grantsPermissions: false,
    });
    if (items.length >= limit) break;
  }
  return items;
}
