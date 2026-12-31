import type {
  PersonalSidebarActivity,
  PersonalSidebarFile,
  PersonalSidebarPage,
} from '../../../packages/shared/personal-agent.ts';
import { validProjectPath } from '../../../packages/shared/media-canvas-state.ts';
import type { Account, RecordMessage } from './account.ts';
import { personalDisplayText } from './display.ts';
import { fileOrigin, personalProject } from './reports.ts';

function page<T>(entries: Iterable<T>, offset: number, limit: number): PersonalSidebarPage<T> {
  const items: T[] = [];
  let index = 0;
  for (const entry of entries) {
    if (index++ < offset) continue;
    if (items.length === limit) return { items, nextOffset: offset + items.length };
    items.push(entry);
  }
  return { items };
}

const visible = `m.kind='personal-message' AND m.owner=?
  AND json_extract(m.data,'$.hidden') IS NOT 1
  AND json_extract(m.data,'$.dismissed') IS NOT 1
  AND json_extract(m.data,'$.localOnly') IS NOT 1
  AND json_extract(m.data,'$.sourceVersion') IS NULL
  AND json_extract(m.data,'$.provider') IS NULL`;

// One row per delegated session. Keep plans waiting for a session separate.
// The highest message sequence is unique within an account, so SQLite's max()
// selects exactly the notice the chat would attach the current controls to.
function* activities(a: Account): Generator<PersonalSidebarActivity> {
  const rows = a.store.db
    .prepare(
      `WITH latest AS (
         SELECT link.value workId, m.id messageId, max(json_extract(m.data,'$.seq')) seq
         FROM records m, json_each(m.data,'$.workIds') link
         WHERE ${visible} GROUP BY link.value
       ), ranked AS (
         SELECT w.id, messageId, json_extract(w.data,'$.title') title,
           json_extract(w.data,'$.projectId') projectId, json_extract(w.data,'$.projectName') projectName,
           json_extract(w.data,'$.sessionId') sessionId, json_extract(w.data,'$.updatedAt') at,
           json_extract(w.data,'$.state') state, json_extract(w.data,'$.detail') detail,
           row_number() OVER (PARTITION BY coalesce(json_extract(w.data,'$.sessionId'),w.id)
             ORDER BY json_extract(w.data,'$.updatedAt') DESC, seq DESC, w.rowid DESC) AS position
         FROM records w JOIN latest ON latest.workId=w.id
         WHERE w.kind='personal-work' AND w.owner=?
       )
       SELECT * FROM ranked WHERE position=1
       ORDER BY CASE WHEN state IN ('planned','confirm','decision','blocked','review') THEN 0
         WHEN state IN ('preparing','queued','running','stopping') THEN 1 ELSE 2 END, at DESC, id`,
    )
    .iterate(a.key, a.key);
  const available = a.store.db.prepare(
    `SELECT 1 FROM records WHERE kind='session' AND owner=? AND id=?
      AND json_extract(data,'$.id')=id AND json_extract(data,'$.projectId')=?
      AND json_extract(data,'$.archivedAt') IS NULL`,
  );
  for (const row of rows) {
    const { id, messageId, projectId, sessionId, title, projectName, state, detail, at } =
      row as unknown as PersonalSidebarActivity;
    const project = projectId ? personalProject(a, projectId) : undefined;
    if (projectId && !project) continue;
    if (sessionId && (!project || !available.get(a.owner, sessionId, project.id))) continue;
    yield {
      id,
      messageId,
      projectId: projectId ?? undefined,
      sessionId: sessionId ?? undefined,
      title: personalDisplayText(title),
      projectName: personalDisplayText(project?.name ?? projectName),
      state,
      detail: detail ? personalDisplayText(detail) : undefined,
      at,
    };
  }
}

// A chat reply is automatically saved as a workspace document. Don't list
// these internal copies as additional deliverables alongside the real files.
const automaticReply = /^(?:回答|报告)\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.md$/i;

function* files(a: Account): Generator<PersonalSidebarFile> {
  const receipts = a.store.db
    .prepare(
      `SELECT m.data FROM records m WHERE ${visible} AND json_extract(m.data,'$.kind')='result'
       AND json_extract(m.data,'$.delivery') IS NOT NULL
       ORDER BY json_extract(m.data,'$.seq') DESC`,
    )
    .iterate(a.key);
  const documents = a.store.db.prepare(
    `SELECT v.id, v.path, v.version FROM workspace_delivery d
     JOIN workspace_versions v USING(owner,session_id,id,version)
     JOIN workspace_heads h USING(owner,session_id,id)
     WHERE d.owner=? AND d.session_id=? AND v.project=? AND d.run_id=?
       AND d.at IS NOT NULL AND h.archived=0 ORDER BY v.seq DESC`,
  );
  const seen = new Set<string>();
  for (const row of receipts) {
    const m = JSON.parse(String(row.data)) as RecordMessage;
    const source = fileOrigin(a, m);
    if (!source || !m.delivery) continue;
    const { projectId, sessionId, title } = m.delivery;
    const { projectName, worktree, runId } = source;
    const common = {
      messageId: m.id,
      projectId,
      sessionId,
      projectName,
      runId,
      worktree,
      title: personalDisplayText(title),
      at: m.at,
    };
    // Receipts refer to live project paths. Keep their newest mention, but
    // never coalesce files across sessions or immutable workspace versions.
    for (const path of m.files ?? []) {
      if (!validProjectPath(path) || /[:?#]/.test(path)) continue;
      const key = JSON.stringify([sessionId, path]);
      if (seen.has(key)) continue;
      seen.add(key);
      yield { ...common, path };
    }
    for (const { id, path, version } of documents.iterate(a.owner, sessionId, projectId, runId)) {
      if (
        typeof id !== 'string' ||
        typeof path !== 'string' ||
        typeof version !== 'number' ||
        automaticReply.test(path)
      )
        continue;
      const key = JSON.stringify([sessionId, id, version]);
      if (seen.has(key)) continue;
      seen.add(key);
      yield { ...common, path, sessionVersion: version, workspace: { id, version } };
    }
  }
}

export const personalActivities = (a: Account, offset: number, limit: number) =>
  page(activities(a), offset, limit);
export const personalFiles = (a: Account, offset: number, limit: number) =>
  page(files(a), offset, limit);
