import type { Store } from '../../packages/shared/store.ts';
import { matchesHistoryScope } from './dream-evidence.ts';
import type { HistorySample } from './dream-sampling.ts';
import {
  memoryContentSha,
  memoryQuoteMatches,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import { historyReviewSources, readHistoryEvidence } from './history-memory-evidence.ts';
import { matchesMemoryScenario } from './project-memory-search.ts';
import type { ReviewNote } from './project-memory-review.ts';

type Trial = ReviewNote & { intakeFilename?: string; revision: number };
type Position = { sessionId: string; sequence: number; time: number };
type Source = MemoryEvidenceSource;
export type HistoryCounterexample = { id: string; revision: number; source: Source };

// A model's claim that something changed is never the source. Require a
// subsequent first-party project message, not a quote from a branch, project
// preference, a counterfactual or a turn-local exception. These guards only
// narrow the set offered to the two independent readers.
function position(
  store: Store,
  owner: string,
  projectId: string,
  source: Source,
): Position | undefined {
  if (source.kind !== 'message' || source.role !== 'user') return;
  const rows = store.db
    .prepare(
      `
    SELECT CAST(m.key AS INTEGER) AS seq, coalesce(json_extract(m.value,'$.at'),(
      SELECT coalesce(json_extract(r.data,'$.startedAt'),json_extract(r.data,'$.endedAt'))
      FROM records r WHERE r.owner=s.owner AND r.kind='run' AND r.id=json_extract(m.value,'$.runId')
        AND json_extract(r.data,'$.projectId')=json_extract(s.data,'$.projectId')
        AND json_extract(r.data,'$.sessionId')=s.id
    )) AS stamp
    FROM records s, json_each(s.data,'$.messages') m
    WHERE s.kind='session' AND s.owner=? AND s.id=? AND json_extract(s.data,'$.projectId')=?
      AND json_extract(s.data,'$.status')='completed' AND json_extract(s.data,'$.activeRunId') IS NULL
      AND json_extract(s.data,'$.parentId') IS NULL AND json_extract(s.data,'$.archivedAt') IS NULL
      AND json_extract(s.data,'$.forkPoint') IS NULL AND json_extract(m.value,'$.id')=?
      AND json_extract(m.value,'$.role')='user' AND json_extract(m.value,'$.origin') IS NULL
      AND coalesce(json_extract(m.value,'$.sample'),0)=0
      AND coalesce(json_extract(m.value,'$.memoryDirective.temporary'),0)=0 LIMIT 2`,
    )
    .all(owner, source.sessionId, projectId, source.ref) as { seq: number; stamp?: string }[];
  if (rows.length !== 1) return;
  return {
    sessionId: source.sessionId,
    sequence: rows[0].seq,
    time: Date.parse(rows[0].stamp ?? ''),
  };
}

const correction =
  /撤销|撤回|废止|作废|废弃|停用|更正|纠正|不再|改为|改用|取代|替代|变更|\b(?:retract|withdraw|revoke|replace|supersede|correction|instead|no longer|stop using|revert|discontinue)\b/iu;
const ambiguous =
  /[?？]|临时|仅本次|暂时|这一次|只限本|仅限此|假设|假如|如果|示例|引用|不要撤销|未撤销|\b(?:if|suppose|temporary|temporarily|example|only this|this time only|do not revoke)\b/iu;

function overlap(note: Trial, text: string) {
  if (!matchesHistoryScope(note.body, text)) return false;
  // Require a substantive subject overlap before asking the reviewer about
  // replacement. Neither a common date nor a generic "new rule" suffices.
  return (
    matchesMemoryScenario(note.title, text) ||
    note.tags.some(
      (tag) =>
        tag.trim().length >= 3 &&
        text.includes(tag) &&
        (note.title.includes(tag) || note.source?.quote.includes(tag)),
    ) ||
    !!note.source?.quote
      .split(/[。；;\n]/u)
      .some((part) => part.trim().length >= 6 && text.includes(part.trim()))
  );
}

function priorPositions(store: Store, note: Trial) {
  const sources = historyReviewSources(store, note.owner, note.projectId, note.intakeFilename);
  const originals = sources.length ? sources : note.source ? [note.source] : [];
  const positions: Position[] = [];
  for (const source of originals) {
    if (source.kind === 'tool') {
      const detail = store.get<{ at: string; projectId: string; sessionId: string }>(
        'tool-detail',
        source.ref,
        note.owner,
      );
      if (!detail || detail.projectId !== note.projectId || detail.sessionId !== source.sessionId)
        return [];
      positions.push({ sessionId: source.sessionId, sequence: NaN, time: Date.parse(detail.at) });
    } else {
      const p = position(store, note.owner, note.projectId, source);
      if (!p) return [];
      positions.push(p);
    }
  }
  return positions;
}

function subsequent(at: Position, prior: Position[]) {
  return (
    prior.length &&
    prior.every((p) =>
      p.sessionId === at.sessionId && Number.isFinite(p.sequence)
        ? at.sequence > p.sequence
        : at.time > p.time,
    )
  );
}

export function isHistoryCorrection(source: Source) {
  return source.kind === 'message' && source.role === 'user' && correction.test(source.quote);
}

function laterChanges(store: Store, note: Trial, sources: Source[]) {
  const related = sources.filter(
    (source) => isHistoryCorrection(source) && overlap(note, source.quote),
  );
  if (!related.length) return [];
  const prior = priorPositions(store, note);
  if (!prior.length) return [];
  return related
    .flatMap((source) => {
      const at = position(store, note.owner, note.projectId, source);
      if (!at || !subsequent(at, prior)) return [];
      const full = readHistoryEvidence(store, note.owner, note.projectId, source);
      return full &&
        !ambiguous.test(full) &&
        memoryContentSha(full) === source.sha256 &&
        memoryQuoteMatches(full, source)
        ? [{ source, at }]
        : [];
    })
    .sort((a, b) =>
      a.at.sessionId === b.at.sessionId ? b.at.sequence - a.at.sequence : b.at.time - a.at.time,
    );
}

export function laterCounterexample(store: Store, note: Trial, sources: Source[]) {
  return laterChanges(store, note, sources)[0]?.source;
}

export function priorHistoryTrials(store: Store, notes: Trial[], sources: Source[]) {
  const selected = [];
  const changes = sources.filter(isHistoryCorrection);
  if (!changes.length) return [];
  for (const note of notes) {
    const matching = laterChanges(store, note, changes);
    if (!matching.length) continue;
    selected.push({
      id: note.id,
      revision: note.revision,
      title: note.title,
      changes: matching,
      text: note.body.split(/\n验证方法[：:]/u)[0].slice(0, 640),
    });
    if (selected.length >= 6) break;
  }
  return selected;
}

// A revoked rule is counterevidence, not a second vote for its replacement.
// A single correction may pause that rule. A new lesson still needs two
// independently attributable sessions under the revised conditions.
export function supportedAfterRevision(
  item: { type?: string; supersedes?: number[]; evidence: { sample: number }[] },
  selected: HistorySample[],
  trials: ReturnType<typeof priorHistoryTrials>,
) {
  if (item.type === 'warning') return !item.supersedes?.length;
  if (item.supersedes?.some((index) => !trials[index])) return false;
  const cited = item.evidence.map((e) => selected[e.sample]);
  return trials.every((trial, index) => {
    if (
      !item.supersedes?.includes(index) &&
      !trial.changes.some(({ source }) => cited.some((c) => c.source === source))
    )
      return true;
    const start = trial.changes.at(-1)!.at;
    const current = cited.filter(
      (c) =>
        trial.changes.some(({ source }) => c.source === source) ||
        subsequent(
          {
            sessionId: c.source.sessionId,
            sequence: c.sequence ?? NaN,
            time: Date.parse(c.at ?? ''),
          },
          [start],
        ),
    );
    return new Set(current.map((c) => c.source.sessionId)).size >= 2;
  });
}

// Suspended trials leave the startup index but their old evidence can still
// occur in later replay windows. A retitled proposal using those same references
// cannot vote them back in. Keep independent topics in the same messages usable.
export function withdrawnEvidenceFilter(store: Store, notes: Trial[]) {
  const revoked = notes.map((note) => ({
    note,
    sources: historyReviewSources(store, note.owner, note.projectId, note.intakeFilename),
  }));
  return (
    item: {
      type?: string;
      title: string;
      claim: string;
      appliesWhen?: string;
      evidence: { sample: number }[];
    },
    selected: HistorySample[],
  ) => {
    if (item.type === 'warning' || !revoked.length) return true;
    const topic = [item.title, item.claim, item.appliesWhen].join(' ');
    const current = item.evidence
      .map((e) => selected[e.sample].source)
      .filter(
        (source) =>
          !revoked.some(
            ({ note, sources }) =>
              sources.some(
                (old) =>
                  old.sessionId === source.sessionId &&
                  old.ref === source.ref &&
                  old.sha256 === source.sha256,
              ) && overlap(note, topic),
          ),
      );
    return new Set(current.map((c) => c.sessionId)).size >= 2;
  };
}

// Materialize the tail once per project review, independently of the original
// evidence window. It is only a possible counterexample, never proof of an edit.
export function recentHistoryChanges(store: Store, owner: string, projectId: string) {
  const rows = store.db
    .prepare(
      `
    WITH recent AS MATERIALIZED (
      SELECT id, data FROM records WHERE kind='session' AND owner=? AND json_extract(data,'$.projectId')=?
        AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.activeRunId') IS NULL
        AND json_extract(data,'$.parentId') IS NULL AND json_extract(data,'$.forkPoint') IS NULL
        AND json_extract(data,'$.archivedAt') IS NULL
      ORDER BY json_extract(data,'$.updatedAt') DESC LIMIT 32
    )
    SELECT s.id AS sessionId, json_extract(m.value,'$.id') AS ref,
      substr(json_extract(m.value,'$.text'),1,16000) AS preview
    FROM recent s,json_each(s.data,'$.messages') m
    WHERE json_extract(m.value,'$.role')='user' AND json_extract(m.value,'$.origin') IS NULL
      AND coalesce(json_extract(m.value,'$.sample'),0)=0
    ORDER BY json_extract(m.value,'$.at') DESC, CAST(m.key AS INTEGER) DESC LIMIT 64`,
    )
    .all(owner, projectId) as { sessionId: string; ref: string; preview?: string }[];
  const changes: Source[] = [];
  for (const { preview, ...row } of rows) {
    if (typeof preview !== 'string' || !correction.test(preview)) continue;
    const source: Source = { ...row, kind: 'message', role: 'user', quote: '', sha256: '' };
    const raw = readHistoryEvidence(store, owner, projectId, source);
    const match = raw && correction.exec(raw);
    if (!raw || !match || ambiguous.test(raw)) continue;
    const start = Math.max(0, match.index - 160);
    const quote = raw.slice(start, start + 600);
    changes.push({
      ...source,
      quote,
      sha256: memoryContentSha(raw),
      range: { start, end: start + quote.length },
    });
  }
  return changes;
}
