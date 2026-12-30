import { readMemoryDirective } from './memory-directive.ts';
import type { Store } from '../../packages/shared/store.ts';
import {
  memoryContentSha,
  memoryQuoteMatches,
  readMemoryEvidence,
  type MemoryEvidenceSource,
} from './memory-evidence.ts';
import {
  projectCorrection,
  type ProjectMemoryCorrection,
} from './project-memory-correction.ts';
import { fileDigest } from './engine-files.ts';
import { projectPath } from './sandbox.ts';

const REVIEW_KIND = 'project-memory-review-v1';
const MAX_CODE_PATHS = 8;
const MAX_FINGERPRINT_BYTES = 4 * 1024 * 1024;
const CODE_EXCERPT_CHARS = 4001;
const CHECK_LEASE_MS = 120_000;

export type CodeVersion =
  | { path: string; state: 'read'; sha256: string }
  | { path: string; state: 'missing' | 'unavailable' };

export type MemoryReviewObservation =
  | {
      kind: 'user-correction';
      source: MemoryEvidenceSource;
      subject: string;
      previous: string;
      current: string;
      at?: string;
    }
  | { kind: 'code-drift'; approved: CodeVersion; current: CodeVersion };

export interface ReviewNote {
  id: string;
  owner: string;
  projectId: string;
  title: string;
  body: string;
  tags: string[];
  liveSha: string;
  source?: MemoryEvidenceSource;
}

type ReviewRecord = {
  id: string;
  noteId: string;
  projectId: string;
  observedVersion?: string;
  observations?: MemoryReviewObservation[];
  codeBaseline?: { noteSha256: string; files: CodeVersion[] };
  attempt?: { fingerprint: string; at: number; leaseUntil: number; failed?: boolean };
  progress?: { fingerprint: string; next: number; proposals: number };
  checked?: { fingerprint: string; proposals: number };
};

export const memoryReviewVersion = (note: ReviewNote) =>
  memoryContentSha(JSON.stringify([note.liveSha, note.source ?? null]));

const reviewRecordId = (note: ReviewNote) =>
  memoryContentSha(JSON.stringify([REVIEW_KIND, note.owner, note.projectId, note.id]));

function records(store: Store, note: ReviewNote) {
  const id = reviewRecordId(note);
  const found = store.get<ReviewRecord>(REVIEW_KIND, id, note.owner);
  return found ?? { id, noteId: note.id, projectId: note.projectId };
}

export function reviewObservations(store: Store, note: ReviewNote): MemoryReviewObservation[] {
  const rec = records(store, note);
  return rec.observedVersion === memoryReviewVersion(note) ? (rec.observations ?? []) : [];
}

export function storeReviewObservations(
  store: Store,
  note: ReviewNote,
  observations: MemoryReviewObservation[],
) {
  const rec = records(store, note);
  const observedVersion = memoryReviewVersion(note);
  if (
    rec.observedVersion === observedVersion &&
    JSON.stringify(rec.observations ?? []) === JSON.stringify(observations)
  )
    return false;
  if (!observations.length && !rec.observations?.length) return false;
  store.put(REVIEW_KIND, note.owner, { ...rec, observedVersion, observations });
  return true;
}

export function reviewStatus(store: Store, note: ReviewNote, fingerprint: string, now: number) {
  const rec = records(store, note);
  return {
    checked: rec.checked?.fingerprint === fingerprint ? rec.checked : undefined,
    windowStart: rec.progress?.fingerprint === fingerprint ? rec.progress.next : 0,
    retry: rec.attempt?.fingerprint === fingerprint && !!rec.attempt.failed,
    busy: (rec.attempt?.leaseUntil ?? 0) > now,
    lastAttemptAt: rec.attempt?.at ?? 0,
  };
}

/** The scheduler needs only cached observations and incomplete windows.
 * No file reads, checkpoint decoding or conversation scans happen here. */
export function pendingReviewHints(store: Store, owner: string, projectId: string) {
  const rows = store.db.prepare(
    `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.projectId')=?
       AND (json_array_length(data,'$.observations')>0 OR json_extract(data,'$.progress.next')>0)`,
  ).all(REVIEW_KIND, owner, projectId);
  return new Map(rows.map(row => {
    const hint: ReviewRecord = JSON.parse(String(row.data));
    return [hint.noteId, hint];
  }));
}

export function claimMemoryReview(store: Store, note: ReviewNote, fingerprint: string, windowStart = 0) {
  // This check and put are synchronous in a single transaction. A concurrent
  // UI request, idle review, or second service must not submit the same work.
  const now = Date.now();
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const status = reviewStatus(store, note, fingerprint, now);
    if (status.checked || status.busy || status.windowStart !== windowStart) {
      store.db.exec('COMMIT');
      return undefined;
    }
    const attempt = { fingerprint, at: now, leaseUntil: now + CHECK_LEASE_MS };
    store.put(REVIEW_KIND, note.owner, { ...records(store, note), attempt });
    store.db.exec('COMMIT');
    return attempt;
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}

export function finishMemoryReview(
  store: Store,
  note: ReviewNote,
  attempt: NonNullable<ReviewRecord['attempt']>,
  proposals?: number,
  next?: number,
) {
  const rec = records(store, note);
  if (rec.attempt?.at !== attempt.at || rec.attempt.fingerprint !== attempt.fingerprint) return;
  // A failed page remains retryable. Only the final successful window marks
  // this version checked. Other revisions or new observations start at zero.
  if (proposals !== undefined) {
    const { fingerprint } = attempt;
    const total = proposals + (rec.progress?.fingerprint === fingerprint ? rec.progress.proposals : 0);
    rec.progress = next === undefined ? undefined : { fingerprint, next, proposals: total };
    rec.checked = next === undefined ? { fingerprint, proposals: total } : undefined;
  }
  store.put(REVIEW_KIND, note.owner, {
    ...rec,
    attempt: { ...attempt, leaseUntil: 0, failed: proposals === undefined },
  });
}

type LaterMessage = {
  directive?: string;
  id: string;
  role: string;
  text: string;
  at?: string;
  origin?: string | null;
  sample?: boolean | null;
};

export function readLaterMemoryMessages(
  store: Store,
  owner: string,
  projectId: string,
  source: MemoryEvidenceSource,
  limit: number,
  userOnly = false,
): LaterMessage[] {
  if (source.kind !== 'message') return [];
  return store.db
    .prepare(
      `SELECT json_extract(m.value,'$.id') AS id, json_extract(m.value,'$.role') AS role,
        substr(json_extract(m.value,'$.text'),1,16001) AS text,
        json_extract(m.value,'$.memoryDirective') AS directive,
        json_extract(m.value,'$.at') AS at,
        json_extract(m.value,'$.origin') AS origin, json_extract(m.value,'$.sample') AS sample
      FROM records r, json_each(r.data,'$.messages') m
      WHERE r.kind='session' AND r.owner=? AND r.id=? AND json_extract(r.data,'$.projectId')=?
        AND cast(m.key AS integer) > (
          SELECT cast(o.key AS integer) FROM json_each(r.data,'$.messages') o
          WHERE json_extract(o.value,'$.id')=? LIMIT 1
        )
        ${userOnly ? `AND json_extract(m.value,'$.role')='user' AND json_extract(m.value,'$.origin') IS NULL AND coalesce(json_extract(m.value,'$.sample'),0)=0` : ''}
      ORDER BY cast(m.key AS integer) ${userOnly ? 'DESC' : 'ASC'} LIMIT ?`,
    )
    .all(owner, source.sessionId, projectId, source.ref, limit) as LaterMessage[];
}

type LocatedMessage = LaterMessage & { position: number };
type UserCorrectionEvent = {
  sessionId: string;
  message: LocatedMessage;
  correction: ProjectMemoryCorrection;
};

function memoryMessageAt(
  store: Store,
  owner: string,
  projectId: string,
  sessionId: string,
  messageId: string,
) {
  const rows = store.db
    .prepare(
      `SELECT json_extract(m.value,'$.id') AS id, json_extract(m.value,'$.role') AS role,
       substr(json_extract(m.value,'$.text'),1,16001) AS text,
        json_extract(m.value,'$.memoryDirective') AS directive,
       json_extract(m.value,'$.at') AS at, json_extract(m.value,'$.origin') AS origin,
       json_extract(m.value,'$.sample') AS sample, cast(m.key AS integer) AS position
     FROM records r,json_each(r.data,'$.messages') m
     WHERE r.kind='session' AND r.owner=? AND r.id=? AND json_extract(r.data,'$.projectId')=?
       AND json_extract(m.value,'$.id')=? LIMIT 2`,
    )
    .all(owner, sessionId, projectId, messageId) as LocatedMessage[];
  if (rows.length === 1) return rows[0];
}

export function readUserCorrectionEvent(
  store: Store,
  owner: string,
  projectId: string,
  sessionId: string,
  messageId: string,
): UserCorrectionEvent | undefined {
  const message = memoryMessageAt(store, owner, projectId, sessionId, messageId);
  if (
    !message ||
    message.role !== 'user' ||
    message.origin ||
    message.sample ||
    typeof message.text !== 'string' ||
    message.text.length > 16_000
  )
    return;
  const correction = projectCorrection(message.text, readMemoryDirective(message.text,message.directive,message.id,sessionId));
  if (correction) return { sessionId, message, correction };
}

const normalized = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();

function includesValue(full: string, value: string) {
  const source = normalized(full);
  const expected = normalized(value);
  let from = 0;
  while (expected && from <= source.length) {
    const index = source.indexOf(expected, from);
    if (index < 0) break;
    if (
      (!/^[\p{ASCII}\p{Number}]/u.test(expected) ||
        !/[A-Za-z0-9_.]/.test(source[index - 1] ?? '')) &&
      (!/[\p{ASCII}\p{Number}]$/u.test(expected) ||
        !/[A-Za-z0-9_.]/.test(source[index + expected.length] ?? ''))
    )
      return true;
    from = index + expected.length;
  }
  return false;
}

function findMemoryCorrection(
  store: Store,
  note: ReviewNote,
  sessionId: string,
  message: LaterMessage,
  correction = projectCorrection(message.text, readMemoryDirective(message.text,message.directive,message.id,sessionId)),
): Extract<MemoryReviewObservation, { kind: 'user-correction' }> | undefined {
  if (!correction || correction.temporary) return;
  const full = message.text;
  // Require a named overlap plus an exact old value; a bare change of another
  // component to the same version is insufficient.
  const subject = normalized(correction.subject);
  const title = normalized(note.title);
  const body = normalized(note.body);
  const original = normalized(note.source?.quote ?? '');
  let previous = correction.previous;
  // An explicit assignment can supersede an unambiguous version even without
  // spelling out the old value. Require the exact note subject, a single old
  // version in its approved evidence, and a standalone version to replace it.
  if (
    !previous &&
    subject === title &&
    !correction.declaration &&
    /^v?\d+(?:\.\d+)+$/iu.test(correction.current)
  ) {
    const versions = [...new Set(original.match(/\bv?\d+(?:\.\d+)+\b/giu) ?? [])];
    if (versions.length === 1) previous = versions[0];
  }
  if (
    !previous ||
    normalized(previous) === normalized(correction.current) ||
    !subject ||
    !(
      includesValue(title, subject) ||
      note.tags.some((tag) => normalized(tag) === subject) ||
      (includesValue(original, subject) && includesValue(body, subject))
    ) ||
    !includesValue(body, previous) ||
    includesValue(body, correction.current)
  )
    return;
  const source: MemoryEvidenceSource = {
    kind: 'message',
    sessionId,
    ref: message.id,
    quote: full.slice(correction.start, correction.end),
    sha256: memoryContentSha(full),
  };
  // Persist only a host-scoped, fully recovered message, never a query excerpt.
  if (!source.quote || readMemoryEvidence(store, note.owner, note.projectId, source) !== full)
    return;
  source.range = { start: correction.start, end: correction.end };
  return {
    kind: 'user-correction',
    source,
    subject: correction.subject,
    previous,
    current: correction.current,
    at: message.at || undefined,
  };
}

export function findSubsequentMemoryCorrection(store: Store, note: ReviewNote) {
  if (!note.source || note.source.kind !== 'message') return;
  for (const message of readLaterMemoryMessages(
    store,
    note.owner,
    note.projectId,
    note.source,
    64,
    true,
  )) {
    if (typeof message.id !== 'string' || typeof message.text !== 'string') continue;
    const correction = findMemoryCorrection(store, note, note.source.sessionId, message);
    if (correction) return correction;
  }
}

export function matchUserCorrectionEvent(
  store: Store,
  note: ReviewNote,
  event: UserCorrectionEvent,
) {
  const source = note.source;
  if (!source || source.kind !== 'message') return;
  const original = memoryMessageAt(store, note.owner, note.projectId, source.sessionId, source.ref);
  if (!original || typeof original.text !== 'string') return;
  const { sessionId, correction, message } = event;
  if (sessionId === source.sessionId) {
    if (message.position <= original.position) return;
  } else {
    // Cross-session chronology requires original, hash-matched evidence and
    // a uniquely named subject with an explicit old value.
    const subject = normalized(correction.subject);
    const before = Date.parse(original.at ?? '');
    const after = Date.parse(message.at ?? '');
    if (
      !Number.isFinite(before) ||
      !Number.isFinite(after) ||
      after <= before ||
      (normalized(note.title) !== subject &&
        !note.tags.some((tag) => normalized(tag) === subject)) ||
      !correction.previous ||
      !includesValue(source.quote, correction.previous) ||
      !memoryQuoteMatches(original.text, source) ||
      memoryContentSha(original.text) !== source.sha256
    )
      return;
  }
  return findMemoryCorrection(store, note, sessionId, message, correction);
}

export function memoryCodePaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (path): path is string =>
          typeof path === 'string' &&
          path.length <= 240 &&
          !/[\\\u0000-\u001f\u007f]/u.test(path) &&
          path.split('/').every((part) => part && !part.startsWith('.')) &&
          !path.startsWith('memory/'),
      ),
    ),
  ]
    .slice(0, MAX_CODE_PATHS)
    .sort();
}

async function currentCodeVersion(root: string, path: string): Promise<CodeVersion> {
  try {
    const current = await fileDigest(await projectPath(root, path), MAX_FINGERPRINT_BYTES);
    return { path, state: 'read', sha256: current.sha256 };
  } catch (error) {
    return {
      path,
      state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable',
    };
  }
}

export type CodeFingerprintCache = Map<string, Promise<CodeVersion>>;

export async function captureMemoryCodeBaseline(root: string, paths: string[], cache?: CodeFingerprintCache) {
  return Promise.all(paths.map(path => {
    const current = cache?.get(path) ?? currentCodeVersion(root, path);
    cache?.set(path, current);
    return current;
  }));
}

export function storeMemoryCodeBaseline(store: Store, note: ReviewNote, files: CodeVersion[]) {
  const rec = records(store, note);
  if (!files.length && !rec.codeBaseline) return;
  store.put(REVIEW_KIND, note.owner, {
    ...rec,
    codeBaseline: files.length ? { noteSha256: note.liveSha, files } : undefined,
  });
}

export function memoryCodeBaseline(store: Store, note: ReviewNote) {
  return records(store, note).codeBaseline?.files ?? [];
}

export function hasMemoryCodeBaseline(store: Store, note: ReviewNote) {
  return !!records(store, note).codeBaseline?.files.length;
}

export async function observeMemoryCodeDrift(store: Store, root: string, note: ReviewNote, cache?: CodeFingerprintCache) {
  const baseline = records(store, note).codeBaseline;
  if (!baseline?.files.length) return [];
  const versions = await captureMemoryCodeBaseline(root, baseline.files.map(file => file.path), cache);
  const files = [...baseline.files];
  const changed: Extract<MemoryReviewObservation, { kind: 'code-drift' }>[] = [];
  for (const [index, approved] of baseline.files.entries()) {
    const current = versions[index];
    if (approved.state === 'unavailable' && current.state === 'read') {
      // A first successful fingerprint establishes comparison data. No known old bytes changed.
      files[index] = current;
    } else if (JSON.stringify(approved) !== JSON.stringify(current)) {
      changed.push({ kind: 'code-drift', approved, current });
    }
  }
  if (files.some((file, i) => file !== baseline.files[i])) {
    const existing = records(store, note);
    if (baseline.noteSha256 === note.liveSha &&
        JSON.stringify(existing.codeBaseline) === JSON.stringify(baseline))
      store.put(REVIEW_KIND, note.owner, { ...existing, codeBaseline: { ...baseline, files } });
  }
  return changed;
}

export async function readObservedMemoryCode(root: string, version: CodeVersion, offset = 0) {
  if (version.state !== 'read') return;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let seen = 0;
    let excerpt = '';
    function collect(text: string) {
      const start = Math.max(0, offset - seen);
      const end = Math.min(text.length, offset + CODE_EXCERPT_CHARS - seen);
      if (start < end) excerpt += text.slice(start, end);
      seen += text.length;
    }
    // Validate the whole version while retaining just the requested text page.
    const digest = await fileDigest(await projectPath(root, version.path), MAX_FINGERPRINT_BYTES, chunk => {
      if (chunk.includes(0)) throw new Error('binary memory dependency');
      collect(decoder.decode(chunk, { stream: true }));
    });
    collect(decoder.decode());
    if (digest.sha256 === version.sha256) return excerpt;
  } catch {
    return;
  }
}
