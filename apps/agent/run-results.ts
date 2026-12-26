import {
  TOOL_CONTEXT_INDEX,
  TOOL_CONTEXT_JSON as field,
  type Store,
} from '../../packages/shared/store.ts';
import type { Run, ToolDetail } from '../../packages/shared/types.ts';
import { summarizeResults } from '../../packages/shared/run-results.ts';
import type { FileChangeJournal } from './file-change-journal.ts';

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
  const query = store.db.prepare(`
    SELECT data FROM records INDEXED BY ${TOOL_CONTEXT_INDEX}
    WHERE kind='tool-detail' AND owner=? AND json_valid(data)=1
      AND ${field.projectId}=? AND ${field.runId}=? AND ${field.sessionId}=?
      AND (${field.isError}=1 OR ${field.state} IN ('unknown','failed')
        OR ${field.name} IN ('write_file','edit_file','apply_patch','delete_file','capture_visual_output'))
    ORDER BY ${field.at}, rowid`);
  const status = store.db.prepare(`SELECT json_extract(data,'$.status') AS state FROM records
    WHERE kind='text-change-journal' AND owner=? AND id=?`);
  return (owner: string, run: Pick<Run, 'id' | 'projectId' | 'sessionId'>) => {
    const rows = query.all(owner, run.projectId, run.id, run.sessionId);
    return summarizeResults(
      rows.flatMap(({ data }) => {
        const detail: ToolDetail = JSON.parse(String(data));
        if (detail.state !== 'completed' || detail.name === 'capture_visual_output')
          return [detail];
        if (detail.ownerId !== owner) return [];
        if (detail.name === 'apply_patch')
          return [{ ...detail, changes: patchOutputs(journal, detail) }];
        const state = status.get(owner, detail.id)?.state;
        return state && state !== 'applied' ? [] : [detail];
      }),
    );
  };
}
