import { localDirective, readMemoryDirective } from './memory-directive.ts';
import type { Store } from '../../packages/shared/store.ts';
import {
  memoryContentSha,
  memoryQuoteMatches,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';

const kind = 'memory-history-draft-sources';
const idFor = (owner: string, project: string, file: string) =>
  memoryContentSha(JSON.stringify([owner, project, file]));

// A local user choice must not become a project lesson via a later quote or
// the assistant's reply in that turn. Check this again for cached scans.
export function readHistoryEvidence(
  store: Store,
  owner: string,
  project: string,
  source: MemoryEvidenceSource,
) {
  if (source.kind !== 'message') return readMemoryEvidence(store, owner, project, source);
  const row = store.db.prepare(`
    SELECT json_extract(m.value,'$.text') AS text, json_extract(m.value,'$.role') AS role,
      json_extract(m.value,'$.memoryDirective') AS directive,
      CASE WHEN json_extract(m.value,'$.role')='assistant' THEN (
        SELECT json_object('text',json_extract(u.value,'$.text'),'id',json_extract(u.value,'$.id'),'directive',json_extract(u.value,'$.memoryDirective')) FROM json_each(s.data,'$.messages') u
        WHERE u.key<m.key AND json_extract(u.value,'$.role')='user'
        ORDER BY u.key DESC LIMIT 1
      ) END AS prompt
    FROM records s, json_each(s.data,'$.messages') m
    WHERE s.kind='session' AND s.owner=? AND s.id=? AND json_extract(s.data,'$.projectId')=?
      AND json_extract(m.value,'$.id')=? AND json_extract(m.value,'$.role') IN ('user','assistant')
      AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0
  `).get(owner, source.sessionId, project, source.ref) as { text?: string; prompt?: string; role?: string; directive?:string } | undefined;
  if (source.role && source.role !== row?.role) return;
  if (typeof row?.text !== 'string' || localDirective(readMemoryDirective(row.text,row.directive,source.ref))) return;
  if(row.prompt) {
    const prior=JSON.parse(row.prompt);
    if(typeof prior.text==='string' && localDirective(readMemoryDirective(prior.text,prior.directive,prior.id))) return;
  }
  return row.text;
}

export function historySourceMatches(
  store: Store,
  owner: string,
  project: string,
  source: MemoryEvidenceSource,
) {
  try {
    const raw = readHistoryEvidence(store, owner, project, source);
    return (
      raw !== undefined &&
      memoryContentSha(raw) === source.sha256 &&
      memoryQuoteMatches(raw, source)
    );
  } catch {
    return false;
  }
}

type HistoryBinding = {
  id: string;
  projectId: string;
  sources: MemoryEvidenceSource[];
  batches: string[];
  toolDigests?: Record<string, string | undefined>;
};

function binding(store: Store, owner: string, project: string, file: string) {
  return store.get<HistoryBinding>(kind, idFor(owner, project, file), owner);
}

export function bindHistorySources(
  store: Store,
  owner: string,
  project: string,
  file: string,
  sources: MemoryEvidenceSource[],
  batchId: string,
) {
  const id = idFor(owner, project, file);
  const toolDigests = Object.fromEntries(sources.filter(s => s.kind === 'tool').map(s =>
    [s.ref, store.get<{sha256:string}>('tool-detail', s.ref, owner)?.sha256]));
  const initial: HistoryBinding = { id, projectId: project, sources, batches: [batchId], toolDigests };
  store.db.prepare(`INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=json_insert(records.data,'$.batches[#]',?)
    WHERE records.owner=excluded.owner AND NOT EXISTS (
      SELECT 1 FROM json_each(records.data,'$.batches') WHERE value=?
    )`).run(kind, id, owner, JSON.stringify(initial), batchId, batchId);
}

// Check the *whole* supporting set at recall, even if the first source still exists.
// Tool archives are verified in full at publication and review, never deserialized here.
export function historyEvidencePresent(store: Store, owner: string, project: string, file?: string) {
  if (!file?.startsWith('history-')) return true;
  const record = binding(store, owner, project, file);
  if (record?.projectId !== project || !record.sources.length) return false;
  return record.sources.every(source => {
    if (source.kind === 'message') return historySourceMatches(store, owner, project, source);
    if (source.kind === 'child') return !!store.db.prepare(`
      SELECT 1 FROM records t JOIN records c ON c.owner=t.owner AND c.kind='subagent-memory-checkpoint' AND c.id=?
      WHERE t.kind='subagent-task' AND t.owner=? AND t.id=? AND json_extract(t.data,'$.projectId')=?
      AND json_extract(t.data,'$.sessionId')=?`).get(source.ref, owner, source.taskId ?? '', project, source.sessionId);
    const detail = store.get<{projectId:string;sessionId:string;sha256:string}>('tool-detail', source.ref, owner);
    const digest = record.toolDigests?.[source.ref];
    return detail?.projectId === project && detail.sessionId === source.sessionId &&
      (!digest || digest === detail.sha256) &&
      !!store.db.prepare("SELECT 1 FROM records WHERE kind='tool-payload' AND owner=? AND id=?").get(owner, source.ref);
  });
}

export function historyDraftVisible(store: Store, owner: string, project: string, file?: string) {
  if (!file?.startsWith('history-')) return true;
  // Hot recall checks the publication bit without loading the batch's source texts.
  return !!store.db.prepare(`SELECT 1 FROM records b, json_each(b.data,'$.batches') ids
    JOIN records s ON s.kind='memory-history-snapshot' AND s.owner=b.owner AND s.id=ids.value
    WHERE b.kind=? AND b.id=? AND b.owner=? AND json_extract(s.data,'$.status')='accepted' LIMIT 1`)
    .get(kind, idFor(owner, project, file), owner);
}

export function requireHistorySources(store: Store, owner: string, project: string, file?: string, requirePublication = true) {
  if (!file?.startsWith('history-')) return;
  const record = binding(store, owner, project, file);
  if (
    (requirePublication && !historyDraftVisible(store, owner, project, file)) ||
    !record?.sources.every((source) => historySourceMatches(store, owner, project, source))
  )
    throw Object.assign(new Error('历史复盘批次未发布，或引用的来源已发生变化或不可读'), {
      statusCode: 409,
      code: 'DREAM_SOURCE_DRIFT',
    });
}
