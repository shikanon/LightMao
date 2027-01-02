import { localDirective, readMemoryDirective } from './memory-directive.ts';
import { relative, resolve, sep } from 'node:path';
import { lessonObservation, memoryToolReceipt } from './project-memory-receipts.ts';
import { memoryCodePaths, type CodeVersion } from './project-memory-review.ts';
import { failureReceiptId } from './memory-failure-hints.ts';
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
  expiresAt?: string;
  scopedFailure?: boolean;
  withdrawn?: true;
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
  expiresAt?: string,
) {
  const id = idFor(owner, project, file);
  const toolDigests = Object.fromEntries(sources.filter(s => s.kind === 'tool').map(s =>
    [s.ref, store.get<{sha256:string}>('tool-detail', s.ref, owner)?.sha256]));
  // A target-specific live hint closes on recovery. A separately generated
  // warning must not bypass that decision or repeat it for unrelated targets.
  const scopedFailure = expiresAt && sources.some(s => {
    if (s.kind !== 'tool') return false;
    const detail = store.get<{runId:string}>('tool-detail', s.ref, owner);
    if (!detail?.runId) return false;
    const receipt = memoryToolReceipt(store, owner, project, s.sessionId, new Set([detail.runId]), s.ref);
    return !!receipt && !!failureReceiptId(owner, project, receipt);
  });
  const initial: HistoryBinding = { id, projectId: project, sources, batches: [batchId], expiresAt, toolDigests,
    ...(expiresAt && {scopedFailure: !!scopedFailure}) };
  store.db.prepare(`INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=json_insert(records.data,'$.batches[#]',?)
    WHERE records.owner=excluded.owner AND NOT EXISTS (
      SELECT 1 FROM json_each(records.data,'$.batches') WHERE value=?
    )`).run(kind, id, owner, JSON.stringify(initial), batchId, batchId);
}

// The binding is per lesson, independent of the model and the set of
// neighbouring findings. Keep withdrawals even for a not-yet-published draft.
export function withdrawHistoryLesson(store: Store, owner: string, project: string, file: string, onlyExisting = false) {
  const id = idFor(owner, project, file);
  if (onlyExisting && !binding(store, owner, project, file)) return;
  store.db.prepare(`INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
    ON CONFLICT(kind,id) DO UPDATE SET data=json_set(records.data,'$.withdrawn',json('true'))
    WHERE records.owner=excluded.owner`).run(kind, id, owner, JSON.stringify({
      id, projectId: project, withdrawn: true, batches: [], sources: [],
    }));
}

export function historyLessonWithdrawn(store: Store, owner: string, project: string, file: string) {
  return !!binding(store, owner, project, file)?.withdrawn;
}

export function historyWarningExpiry(store: Store, owner: string, project: string, file?: string) {
  if (!file?.startsWith('history-')) return;
  return binding(store, owner, project, file)?.expiresAt;
}

// Scoped signals are already delivered by modelFailureHints. Older bindings
// have no scope metadata, so expose them only via an intentional id lookup.
export function historyWarningRelevant(store: Store, owner: string, project: string, file: string, startupIntent?: string) {
  const record = binding(store, owner, project, file);
  if (!record?.expiresAt) return true;
  return record.scopedFailure === false && (!startupIntent || record.sources.some(s =>
    s.kind === 'tool' && !!s.quote.trim() && startupIntent.includes(s.quote.trim())));
}

// Only used after verifiedReviewBasis has revalidated the full set.
export function historyReviewSources(store: Store, owner: string, project: string, file?: string) {
  if (!file?.startsWith('history-')) return [];
  return binding(store, owner, project, file)?.sources ?? [];
}

// Only an authenticated host file-page receipt can supply a baseline.
// A path in a user prompt or a model-written lesson does not prove what was
// read. Preserve the digest at read time, not today's contents at Dream time.
export function historyFileVersions(store: Store, owner: string, project: string, root: string, file: string) {
  const hashes = new Map<string, string>();
  let ambiguous = false;
  for (const source of historyReviewSources(store, owner, project, file)) {
    if (source.kind !== 'tool') continue;
    const detail = store.get<{ runId:string;name:string }>('tool-detail', source.ref, owner);
    if (!detail?.runId || detail.name !== 'read_file') continue;
    const receipt = memoryToolReceipt(store, owner, project, source.sessionId, new Set([detail.runId]), source.ref);
    if (!receipt || typeof receipt.args.path !== 'string' || receipt.resultDetails?.externalFile ||
        receipt.resultDetails?.projectContextFile) continue;
    // With full-disk tools the original argument may be absolute. The worker
    // records its actual project-relative route alongside the inspection.
    const route = receipt.resultDetails?.resolvedProjectPath ?? receipt.args.path;
    if (typeof route !== 'string') continue;
    const path = relative(root, resolve(root, route)).split(sep).join('/');
    if (!memoryCodePaths([path]).length ||
        !lessonObservation({...receipt, args:{...receipt.args, path}})) continue;
    const inspection = receipt.resultDetails?.inspection as {fileSha256:string};
    if (hashes.has(path) && hashes.get(path) !== inspection.fileSha256) ambiguous = true;
    hashes.set(path, inspection.fileSha256);
  }
  const versions: CodeVersion[] = memoryCodePaths([...hashes.keys()]).map(path =>
    ({ path, state:'read', sha256:hashes.get(path)! }));
  return {versions, ambiguous};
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
    WHERE b.kind=? AND b.id=? AND b.owner=? AND json_extract(s.data,'$.status')='accepted'
      AND coalesce(json_extract(b.data,'$.withdrawn'),0)=0
      AND coalesce(json_extract(b.data,'$.expiresAt'),'9999')>? LIMIT 1`)
    .get(kind, idFor(owner, project, file), owner, new Date(Date.now()).toISOString());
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
