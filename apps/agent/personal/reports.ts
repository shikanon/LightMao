import { isProjectAvailable } from '../../../packages/shared/project-state.ts';
import type { Project } from '../../../packages/shared/types.ts';
import { hash, type Account, type RecordMessage } from './account.ts';
import { personalDisplayText } from './display.ts';

const receiptLimit = 1000;
const inlineLimit = 16000;
const pageLimit = 96000;
const legacyGap = '\n\n…（详见项目会话）…\n\n';
const legacyCode = '（完整代码见项目会话）';

// Keep the history, search and model context bounded. The session owns the
// original; only a display copy may be expanded. Mask before cutting the text.
function excerpt(text: string) {
  if (text.length <= receiptLimit) return text;
  const head = text.slice(0, receiptLimit);
  const paragraph = head.lastIndexOf('\n\n');
  const end = paragraph >= 400 ? paragraph : receiptLimit;
  return (
    head
      .slice(0, end)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd() + '…'
  );
}

export function reportReceipt(full: string): Pick<RecordMessage, 'text' | 'reportHash' | 'report'> {
  const body = full.trim();
  const text = personalDisplayText(body);
  return text.length <= receiptLimit
    ? { text }
    : { text: excerpt(text), reportHash: hash(body), report: { more: true, length: text.length } };
}

// Match exactly the previous writer's representation. This lets us keep the
// actual title and status prefix without guessing its wording or line count.
function legacyExcerpt(body: string) {
  const condensed = body.replace(/^([\x60]{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, (block) =>
    block.length > 360 ? legacyCode : block,
  );
  return condensed.length > receiptLimit
    ? condensed.slice(0, 690).trimEnd() + legacyGap + condensed.slice(-260).trimStart()
    : condensed;
}

export function personalProject(a: Account, id: string) {
  const project = a.store.get<Project>('project', id, a.owner);
  if (
    project?.id === id &&
    isProjectAvailable(project) &&
    !project.workspaceArchived &&
    !a
      .get<{ value: { excludedProjects?: string[] } }>('settings')
      ?.value.excludedProjects?.includes(id)
  )
    return project;
}

function reportSource(a: Account, m: RecordMessage, withText: boolean) {
  if (
    m.role !== 'assistant' ||
    m.kind !== 'result' ||
    !m.delivery ||
    !m.source ||
    m.hidden ||
    m.dismissed ||
    m.localOnly ||
    m.provider ||
    m.sourceVersion !== undefined
  )
    return;
  const { projectId, sessionId } = m.delivery;
  const project = personalProject(a, projectId);
  if (!project) return;
  // Read only the exact assistant message. A lane may have been released, or
  // this chat reused, so neither current work state nor the last reply is a source.
  const source = a.store.db
    .prepare(
      `SELECT CASE WHEN ? THEN json_extract(msg.value, '$.text') END AS body,
            json_extract(msg.value, '$.runId') AS run,
            json_extract(msg.value, '$.role') AS role,
            json_extract(s.data, '$.worktree.path') IS NOT NULL AS worktree
     FROM records s, json_each(s.data, '$.messages') msg
     WHERE s.kind='session' AND s.owner=? AND s.id=? AND json_extract(s.data,'$.id')=s.id
       AND json_extract(s.data,'$.projectId')=? AND json_extract(s.data,'$.archivedAt') IS NULL
       AND json_extract(msg.value,'$.id')=?
     LIMIT 2`,
    )
    .all(Number(withText), a.owner, sessionId, projectId, m.source);
  if (
    source.length !== 1 ||
    source[0].role !== 'assistant' ||
    typeof source[0].run !== 'string' ||
    (m.delivery.runId !== undefined && m.delivery.runId !== source[0].run)
  )
    return;
  // The file list and expanded reports do not need the run's event stream.
  const run = a.store.db
    .prepare(
      `SELECT CASE WHEN ? THEN json_extract(data,'$.text') END AS text
       FROM records WHERE kind='run' AND owner=? AND id=? AND json_extract(data,'$.id')=id
         AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.sessionId')=?
         AND json_extract(data,'$.projectId')=?`,
    )
    .get(Number(withText && !m.reportHash), a.owner, source[0].run, sessionId, projectId);
  if (!run) return;
  return {
    body: source[0].body,
    runText: run.text,
    runId: source[0].run,
    worktree: !!source[0].worktree,
    projectName: personalDisplayText(project.name ?? ''),
  };
}

function sourceReport(a: Account, m: RecordMessage) {
  const source = reportSource(a, m, true);
  if (typeof source?.body !== 'string') return;
  const body = source.body.trim();
  if (!body || (m.reportHash && hash(body) !== m.reportHash)) return;
  // The original completed run can also detect edits to the omitted middle
  // of old receipts, which predate report hashes.
  if (source.runText && String(source.runText).trim() !== body) return;
  const redacted = personalDisplayText(body);
  const stored = m.reportHash
    ? excerpt(redacted)
    : m.text.endsWith(redacted)
      ? redacted
      : legacyExcerpt(body);
  if (!m.text.endsWith(stored)) return;
  const header = m.text.slice(0, -stored.length);
  return {
    header: personalDisplayText(header),
    body: redacted,
    runId: source.runId,
    worktree: source.worktree,
    projectName: source.projectName,
  };
}

// New receipts carry the exact run identity, so a sidebar request can skip
// the report body. For older receipts verify the text before inferring the run.
export function fileOrigin(a: Account, m: RecordMessage) {
  return m.delivery?.runId ? reportSource(a, m, false) : sourceReport(a, m);
}

export function personalReport(a: Account, m: RecordMessage) {
  const report = sourceReport(a, m);
  if (report) return report.header + report.body;
}

// A named document need not have the generated UUID or a “会话文件” prefix.
// Only expose names already present in the display text, never another chat's
// directory. The preview still resolves the exact version on the user's click.
export function reportPaths(a: Account, m: RecordMessage, text: string) {
  if (!m.delivery || m.kind !== 'result' || m.localOnly || m.dismissed || !text.includes('.'))
    return;
  const { sessionId, projectId } = m.delivery;
  if (!personalProject(a, projectId)) return;
  const rows = a.store.db
    .prepare(
      `SELECT DISTINCT path FROM workspace_versions
     WHERE owner=? AND session_id=? AND project=? AND instr(?, path)>0
       AND EXISTS (SELECT 1 FROM records WHERE owner=? AND kind='session' AND id=?
         AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.archivedAt') IS NULL)
     LIMIT 100`,
    )
    .all(a.owner, sessionId, projectId, text.normalize('NFC'), a.owner, sessionId, projectId);
  if (rows.length) return rows.map((row) => String(row.path));
}

export function reportPresenter(a: Account) {
  let remaining = pageLimit;
  return (m: RecordMessage): RecordMessage => {
    if (
      m.kind !== 'result' ||
      (!m.reportHash && !m.text.includes(legacyGap) && !m.text.includes(legacyCode))
    )
      return m;
    // New receipts include their size, so polling does not load huge reports.
    // The explicit read still checks the live permissions and message digest.
    const limit = Math.min(remaining, inlineLimit);
    if (m.reportHash && m.report?.more && m.report.length > limit) return m;
    const result = sourceReport(a, m);
    if (!result) return m.report ? { ...m, report: undefined } : m;
    const { header, body } = result;
    const more = body.length > limit;
    const text = header + (more ? excerpt(body) : body);
    remaining -= text.length - m.text.length;
    return {
      ...m,
      delivery: { ...m.delivery!, runId: result.runId },
      text,
      report: { more, length: body.length },
    };
  };
}
