import {
  TOOL_CONTEXT_INDEX,
  TOOL_CONTEXT_JSON as field,
  type Store,
} from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import { resultFileTools, summarizeResults } from '../../packages/shared/run-results.ts';
import type { FileChangeJournal } from './file-change-journal.ts';

export type ResultRun = Pick<Run, 'id' | 'projectId' | 'sessionId' | 'outputPaths'>;

// Store.put updates the original row in place. Bound both ends by insertion order
// so an older attempt or a later continuation cannot change a finished card.
export function boardResultRuns(store: Pick<Store, 'db'>, owner: string, firstId: string, last: Run): ResultRun[] {
  if (!last.goalId || firstId === last.id) return [last];
  const rows = store.db.prepare(`
    SELECT id, CASE WHEN json_type(data,'$.outputPaths')='array'
      THEN json_extract(data,'$.outputPaths') END AS paths
    FROM records WHERE kind='run' AND owner=? AND json_valid(data)=1
      AND rowid BETWEEN (SELECT rowid FROM records WHERE kind='run' AND owner=? AND id=?)
                    AND (SELECT rowid FROM records WHERE kind='run' AND owner=? AND id=?)
      AND json_extract(data,'$.id')=id AND json_extract(data,'$.goalId')=?
      AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=?
    ORDER BY rowid`).all(owner, owner, firstId, owner, last.id, last.goalId, last.projectId, last.sessionId);
  if (rows[0]?.id !== firstId || rows.at(-1)?.id !== last.id) return [last];
  return rows.map(({ id, paths }) => ({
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
        const rows = query.all(owner, run.projectId, run.id, run.sessionId, ...tools);
        for (const { data } of rows) {
          const detail: ToolDetail = JSON.parse(String(data));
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
