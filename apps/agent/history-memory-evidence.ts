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

export function historySourceMatches(
  store: Store,
  owner: string,
  project: string,
  source: MemoryEvidenceSource,
) {
  try {
    const raw = readMemoryEvidence(store, owner, project, source);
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
  const initial: HistoryBinding = { id, projectId: project, sources, batches: [batchId] };
  store.db.prepare(`INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=json_insert(records.data,'$.batches[#]',?)
    WHERE records.owner=excluded.owner AND NOT EXISTS (
      SELECT 1 FROM json_each(records.data,'$.batches') WHERE value=?
    )`).run(kind, id, owner, JSON.stringify(initial), batchId, batchId);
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
