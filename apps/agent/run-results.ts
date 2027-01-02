import {
  TOOL_CONTEXT_INDEX,
  TOOL_CONTEXT_JSON as field,
  type Store,
} from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import { validDeliveryPath, outputKind, resultFileTools, summarizeResults, type RunResults } from '../../packages/shared/run-results.ts';
import { lstat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { FileChangeJournal } from './file-change-journal.ts';

export type ResultRun = Pick<Run, 'id' | 'projectId' | 'sessionId' | 'outputPaths' | 'deliveryRoot' | 'externalDeliveries'>;

// Preview only. A named file in a draft is never a verification receipt.
// Check only referenced paths, without scanning the project or following links.
export async function draftResultFiles(
  root: string,
  run: Pick<Run, 'startedAt' | 'endedAt'>,
  known: RunResults | undefined,
  report: string,
): Promise<RunResults | undefined> {
  const base = await realpath(root).catch(() => undefined);
  if (!base || !run.endedAt) return;
  const start = Date.parse(run.startedAt), end = Date.parse(run.endedAt);
  const candidates = new Map(known?.files.map(file => [file.path, file.captured]));
  for (const match of report.matchAll(/\x60([^\x60\r\n]{1,1024})\x60|\]\(([^()\r\n]{1,1024})\)/gu)) {
    const path = (match[1] ?? match[2]).replace(/^\.\//, '');
    if (!candidates.has(path) && outputKind(path)) candidates.set(path, false);
  }
  const files: RunResults['files'] = [];
  for (const [path, captured] of candidates) {
    if (!validDeliveryPath(path) || path.split(/[\\/]/).some(part => part.startsWith('.'))) continue;
    const filename = resolve(base, path);
    if (!filename.startsWith(base.endsWith(sep) ? base : base + sep)) continue;
    try {
      if (await realpath(filename) !== filename) continue;
      const stat = await lstat(filename);
      if (stat.isFile() && stat.size && stat.nlink === 1 &&
          start <= Math.floor(stat.ctimeMs) && Math.floor(stat.ctimeMs) <= end)
        files.push({ path: filename, captured });
    } catch { /* Deleted or no longer readable. */ }
  }
  return files.length ? { files, issues: known?.issues ?? [] } : undefined;
}

// Store.put updates the original row in place. Bound both ends by insertion order
// so an older attempt or a later continuation cannot change a finished card.
export function boardResultRuns(store: Pick<Store, 'db'>, owner: string, firstId: string, last: Run): ResultRun[] {
  if (!last.goalId || firstId === last.id) return [last];
  const rows = store.db.prepare(`
    SELECT id, json_extract(data,'$.deliveryRoot') AS root,
      CASE WHEN json_type(data,'$.externalDeliveries')='object' THEN json_extract(data,'$.externalDeliveries') END AS external,
      CASE WHEN json_type(data,'$.outputPaths')='array'
      THEN json_extract(data,'$.outputPaths') END AS paths
    FROM records WHERE kind='run' AND owner=? AND json_valid(data)=1
      AND rowid BETWEEN (SELECT rowid FROM records WHERE kind='run' AND owner=? AND id=?)
                    AND (SELECT rowid FROM records WHERE kind='run' AND owner=? AND id=?)
      AND json_extract(data,'$.id')=id AND json_extract(data,'$.goalId')=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
    ORDER BY rowid`).all(owner, owner, firstId, owner, last.id, last.goalId, last.projectId, last.sessionId);
  if (rows[0]?.id !== firstId || rows.at(-1)?.id !== last.id) return [last];
  return rows.map(({ id, paths, root, external }) => ({
    ...(external && { externalDeliveries: JSON.parse(String(external)) }),
    ...(typeof root === 'string' && { deliveryRoot: root }),
    id: String(id),
    projectId: last.projectId,
    sessionId: last.sessionId,
    outputPaths: paths ? JSON.parse(String(paths)) : undefined,
  }));
}

// Find recent writes, even after a follow-up turn with no files. The tool
// index keeps this off the full transcripts and ignores sidebar pin order.
export function recentFileRuns(store: Pick<Store, 'db'>, owner: string, projectId: string) {
  return store.db.prepare(`
    SELECT ${field.runId} AS runId, ${field.sessionId} AS sessionId
    FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1 AND ${field.projectId}=?
      AND ${field.state}='completed' AND ${field.name} IN ('write_file','edit_file','apply_patch')
    GROUP BY ${field.runId}, ${field.sessionId}
    ORDER BY MAX(${field.at}) DESC LIMIT 12`)
    .all(owner, projectId)
    .flatMap(({ runId, sessionId }) =>
      typeof runId === 'string' && typeof sessionId === 'string' ? [{ runId, sessionId }] : []);
}

export function patchOutputs(journal: FileChangeJournal, detail: ToolDetail) {
  if (detail.name !== 'apply_patch' || detail.state !== 'completed') return;
  const change = journal.find(detail.ownerId, detail.runId, detail.toolCallId, detail.id);
  if (change?.status === 'applied')
    return change.files.map(({ path, after }) => ({ path, deleted: after === null }));
}

// Project old and new conversations from the same indexed receipts. Avoid
// fetching every run's event stream or decoding archived arguments/file bodies.
export function runResultReader(store: Pick<Store, 'db'>, journal: FileChangeJournal) {
  const tools = [...resultFileTools, 'capture_visual_output'];
  const query = store.db.prepare(`
    SELECT data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1
      AND ${field.projectId}=? AND ${field.runId}=? AND ${field.sessionId}=?
      AND (${field.isError}=1 OR ${field.state} IN ('unknown','failed')
        OR ${field.name} IN (${tools.map(() => '?').join(',')}))
    ORDER BY ${field.at}, rowid`);
  const status = store.db.prepare(`SELECT json_extract(data,'$.status') AS state FROM records
    WHERE kind='text-change-journal' AND owner=? AND id=?`);
  return (owner: string, scope: ResultRun | ResultRun[], verified: string[] = []) => {
    const board = Array.isArray(scope);
    function* receipts() {
      for (const run of board ? scope : [scope]) {
        if (Array.isArray(run.outputPaths))
          for (const path of run.outputPaths) if (typeof path === 'string') yield path;
        for (const [path, receipt] of Object.entries(run.externalDeliveries ?? {}))
          if (receipt.edited) yield { delivery: path, deleted: !receipt.version };
        const rows = query.all(owner, run.projectId, run.id, run.sessionId, ...tools);
        for (const { data } of rows) {
          const detail = { ...JSON.parse(String(data)) as ToolDetail, deliveryRoot: run.deliveryRoot };
          if (detail.ownerId !== owner) continue;
          if (detail.state !== 'completed' || detail.name === 'capture_visual_output') yield detail;
          else if (detail.name === 'apply_patch')
            yield { ...detail, changes: patchOutputs(journal, detail) };
          else {
            const state = status.get(owner, detail.id)?.state;
            if (!state || state === 'applied') yield detail;
          }
        }
      }
      yield* verified;
    }
    return summarizeResults(receipts(), board);
  };
}
