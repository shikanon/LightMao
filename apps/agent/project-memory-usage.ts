import { memoryContentSha } from './memory-evidence.ts';
import { RECORD_CONTEXT_JSON, type Store } from '../../packages/shared/store.ts';

export const NOTE_USAGE_KIND = 'project-memory-note-usage';
export type MemoryAccess = 'search' | 'read' | 'shown';
export type MemoryUsage = {
  id: string;
  projectId: string;
  recallCount: number;
  deliveryCount?: number;
  readCount: number;
  citationCount?: number;
  citationDays?: Record<string, number>;
  lastRecalledAt?: number;
  lastReadAt?: number;
  readDays?: Record<string, number>;
};

export function noteUsage(store: Store, owner: string, projectId: string, id: string): MemoryUsage {
  const found = store.get<MemoryUsage>(NOTE_USAGE_KIND, id, owner);
  return found?.projectId === projectId ? found : { id, projectId, recallCount: 0, readCount: 0 };
}

export function recordNoteRead(usage: MemoryUsage, now: number) {
  const day = Math.floor(now / 86_400_000);
  usage.readDays = Object.fromEntries(Object.entries(usage.readDays ?? {})
    .filter(([date]) => Number(date) > day - 30));
  usage.readDays[day] = (usage.readDays[day] ?? 0) + 1;
  usage.readCount++;
  usage.lastReadAt = now;
}

export function adjustNoteCitations(usage: MemoryUsage, day: number, change: number, now: number) {
  const cutoff = Math.floor(now / 86_400_000) - 30;
  usage.citationCount = Math.max(0, (usage.citationCount ?? 0) + change);
  const days = Object.fromEntries(Object.entries(usage.citationDays ?? {})
    .filter(([date]) => Number(date) > cutoff));
  if (day > cutoff) days[day] = Math.max(0, (days[day] ?? 0) + change);
  usage.citationDays = days;
}

export function reviewPriority(usage: MemoryUsage, drift: boolean, correction: boolean, pinned: boolean, now: number, negativeImpact = false) {
  const cutoff = Math.floor(now / 86_400_000) - 30;
  const count = [...Object.entries(usage.readDays ?? {}), ...Object.entries(usage.citationDays ?? {})]
    .reduce((sum, [day, value]) => sum + (Number(day) > cutoff ? value : 0), 0);
  const recentReads = Math.min(4, count);
  return (negativeImpact ? 12 : 0) + (correction ? 16 : 0) + (pinned ? 5 : 0) + (drift ? 2 + 2 * recentReads : recentReads);
}


// One query for the entire offline review, never on startup or normal recall.
// Negative outcomes tell Dream where to investigate, not which edit is valid.
export function reviewImpact(store: Store, owner: string, projectId: string) {
  const rows = store.db.prepare(`
    SELECT json_extract(i.value,'$.version') AS version,
      sum(coalesce(json_extract(i.value,'$.contradicted'),0)=1) AS contradicted,
      sum(coalesce(json_extract(i.value,'$.corrected'),0)=1) AS corrected,
      sum(coalesce(json_extract(i.value,'$.repeated'),0)=1) AS repeated,
      sum(EXISTS(SELECT 1 FROM json_each(i.value,'$.feedback') WHERE value='wrong')) AS wrong,
      sum(EXISTS(SELECT 1 FROM json_each(i.value,'$.feedback') WHERE value='rework')) AS rework,
      sum(coalesce(json_extract(i.value,'$.feedbackRevision'),0)) AS feedbackRevision
    FROM records JOIN json_each(records.data,'$.items') i
    WHERE records.kind='memory-impact-run-v1' AND records.owner=? AND ${RECORD_CONTEXT_JSON.projectId}=?
      AND json_extract(i.value,'$.kind')='note'
      AND (json_extract(i.value,'$.contradicted') OR json_extract(i.value,'$.corrected')
        OR json_extract(i.value,'$.repeated') OR EXISTS (
          SELECT 1 FROM json_each(i.value,'$.feedback') WHERE value IN ('wrong','rework')))
    GROUP BY json_extract(i.value,'$.version')
  `).all(owner, projectId);
  const byVersion = new Map(rows.map(({version, ...signals}) => [version, signals as Record<string, number>]));
  return (note: { id: string; liveSha: string; revision: number }) =>
    byVersion.get(memoryContentSha(JSON.stringify(['note', note.id, note.liveSha, note.revision])));
}
