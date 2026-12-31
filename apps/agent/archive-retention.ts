import { randomUUID } from 'node:crypto';
import { collectWorkspaceGarbage, purgeWorkspace } from './workspace-storage.ts';
import { collectSessionAttachments, purgeSessionState } from './session-lifecycle.ts';
import type { DatabaseSync } from 'node:sqlite';
import { RECORD_CONTEXT_JSON } from '../../packages/shared/store.ts';

/**
 * Retention / garbage collection for the local archive.
 *
 * The 8.9GB-scale local database is dominated by immutable `tool-payload`
 * blobs (full tool outputs). Maintenance previously only offered manual
 * stats/compact/pack with no deletion. This module adds a safety-first
 * retention planner + executor:
 *
 *   - a hard minimum-age protection window so freshly created archives are
 *     never swept (the failure mode that deleted brand-new knowledge in an
 *     earlier auto-cleanup design);
 *   - preview (dry run) before any destructive operation;
 *   - bounded batches and a persisted report for every apply;
 *   - separate opt-in sweeps for general history and explicitly archived chats;
 *   - FTS index rows are removed by the records DELETE triggers.
 *
 * Project memory and independent audit records are not session-owned.
 */

export const RETENTION_CONFIG_KIND = 'archive-retention-config-v1';
export const GC_REPORT_KIND = 'archive-gc-report-v1';
const GC_STATE_KIND = 'archive-gc-state-v1';
export const SYSTEM_OWNER = '__system__';

export type RetentionConfig = {
  id: string;
  owner: string;
  /** Recovery period after explicit archive. Zero disables archive expiry. */
  archivedSessionHours: number;
  /** Opt-in idle sweep of general history, independent of explicit archives. */
  enabled: boolean;
  /** Delete tool-payload blobs whose tool-detail is older than this many days. */
  payloadDays: number;
  /** Delete whole old session records (and their tool archives) after this many days. */
  sessionDays: number;
  /** Minimum age for the general history and payload sweep. */
  minAgeDays: number;
  /** Whether old sessions themselves are removed (payload GC runs independently). */
  purgeSessions: boolean;
  /** Max rows deleted per apply call / idle tick. */
  batchLimit: number;
  updatedAt: string;
};

export const DEFAULT_RETENTION = Object.freeze({
  enabled: false,
  archivedSessionHours: 0,
  payloadDays: 120,
  sessionDays: 365,
  minAgeDays: 14,
  purgeSessions: false,
  batchLimit: 2000,
});

export const RETENTION_LIMITS = {
  minDays: 1,
  maxDays: 3650,
  minMinAgeDays: 0,
  maxBatch: 20000,
  /** Automatic idle sweep cadence. */
  autoIntervalMs: 6 * 60 * 60 * 1000,
} as const;

export function configIdForOwner(owner: string): string {
  return 'default:' + owner;
}

export function normalizeRetentionConfig(
  owner: string,
  input?: Partial<RetentionConfig>,
  now: Date = new Date(),
): RetentionConfig {
  const num = (v: unknown, fallback: number, min: number, max: number) => {
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    id: configIdForOwner(owner),
    owner,
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : DEFAULT_RETENTION.enabled,
    archivedSessionHours: num(input?.archivedSessionHours, DEFAULT_RETENTION.archivedSessionHours, 0, 87600),
    payloadDays: num(input?.payloadDays, DEFAULT_RETENTION.payloadDays, RETENTION_LIMITS.minDays, RETENTION_LIMITS.maxDays),
    sessionDays: num(input?.sessionDays, DEFAULT_RETENTION.sessionDays, RETENTION_LIMITS.minDays, RETENTION_LIMITS.maxDays),
    minAgeDays: num(input?.minAgeDays, DEFAULT_RETENTION.minAgeDays, RETENTION_LIMITS.minMinAgeDays, RETENTION_LIMITS.maxDays),
    purgeSessions:
      typeof input?.purgeSessions === 'boolean' ? input.purgeSessions : DEFAULT_RETENTION.purgeSessions,
    batchLimit: num(input?.batchLimit, DEFAULT_RETENTION.batchLimit, 1, RETENTION_LIMITS.maxBatch),
    updatedAt: now.toISOString(),
  };
}

export function getRetentionConfig(db: DatabaseSync, owner: string): RetentionConfig {
  const row = db
    .prepare(`SELECT data FROM records WHERE kind=? AND id=? AND owner=?`)
    .get(RETENTION_CONFIG_KIND, configIdForOwner(owner), owner) as { data: string } | undefined;
  if (!row) return normalizeRetentionConfig(owner);
  try {
    const raw = JSON.parse(row.data);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        ('archivedSessionHours' in raw && !Number.isSafeInteger(raw.archivedSessionHours)))
      return normalizeRetentionConfig(owner, { archivedSessionHours: 0 });
    return normalizeRetentionConfig(owner, raw);
  } catch {
    return normalizeRetentionConfig(owner, { archivedSessionHours: 0 });
  }
}

export function putRetentionConfig(db: DatabaseSync, cfg: RetentionConfig): RetentionConfig {
  db.prepare(
    `INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
     ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE records.owner=excluded.owner`,
  ).run(RETENTION_CONFIG_KIND, cfg.id, cfg.owner, JSON.stringify(cfg));
  return cfg;
}

export function listRetentionConfigs(db: DatabaseSync): RetentionConfig[] {
  const rows = db.prepare(`SELECT owner,data FROM records WHERE kind=?`).all(RETENTION_CONFIG_KIND) as {
    owner: string; data: string;
  }[];
  return rows
    .map((r) => {
      try {
        return normalizeRetentionConfig(r.owner, JSON.parse(r.data));
      } catch {
        return undefined;
      }
    })
    .filter((c): c is RetentionConfig => !!c);
}

function isoCutoff(days: number, minAgeDays: number, nowMs: number): string {
  const effectiveDays = Math.max(days, minAgeDays);
  return new Date(nowMs - effectiveDays * 86_400_000).toISOString();
}

// A standalone payload can expire only if neither a live consumer nor a
// retained workspace version needs it. All three session-deletion paths
// share the stronger checks below, including idle or archived children.
const LIVE_LINK = `EXISTS (
  SELECT 1 FROM records link INDEXED BY records_session_links_v1 WHERE link.owner=s.owner
    AND link.kind IN ('board-lane','run','agent-goal')
    AND ${RECORD_CONTEXT_JSON.sessionId}=s.id
    AND (link.kind='board-lane' OR json_extract(link.data,'$.status')
         IN ('running','queued','active','reviewing','waiting_permission'))
)`;
const PROTECTED_SESSION = `(
  COALESCE(json_extract(s.data,'$.pinned'),0)=1
  OR COALESCE(json_extract(s.data,'$.status'),'idle') IN ('running','queued')
  OR json_extract(s.data,'$.activeRunId') IS NOT NULL
  OR ${LIVE_LINK}
  OR (s.owner,s.id) IN (
    SELECT owner, ${RECORD_CONTEXT_JSON.sessionId} FROM records
    WHERE kind IN ('subagent-task','task-occurrence','playtest') AND ${RECORD_CONTEXT_JSON.sessionId} IS NOT NULL
      AND json_extract(data,'$.status') IN ('queued','running','preparing')
  )
)`;
const HAS_CHILD = `EXISTS (
  SELECT 1 FROM records child INDEXED BY records_session_parent_v1
  WHERE child.kind='session' AND child.owner=s.owner
    AND ${RECORD_CONTEXT_JSON.parentId} IS NOT NULL AND ${RECORD_CONTEXT_JSON.parentId}=s.id
    AND json_extract(child.data,'$.projectId') IS json_extract(s.data,'$.projectId')
)`;

// The CLI can also preview an untouched database in read-only mode. Do not
// install a schema from a preview or silently ignore a broken evidence table.
function evidenceView(db: DatabaseSync) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_evidence'").get();
  return `WITH evidence(owner,session_id,run_id,ref) AS (
    ${table ? 'SELECT owner,session_id,run_id,ref FROM workspace_evidence' : 'SELECT NULL,NULL,NULL,NULL WHERE 0'}
  )`;
}

const FORK_RUNS = `, protected_fork_runs AS MATERIALIZED (
  SELECT DISTINCT s.id AS childId, json_extract(s.data,'$.projectId') AS projectId,
         json_extract(m.value,'$.runId') AS runId
  FROM records s CROSS JOIN json_each(s.data,'$.messages') m
  WHERE s.kind='session' AND s.owner=? AND json_extract(s.data,'$.parentId') IS NOT NULL
    AND json_extract(s.data,'$.forkRunId') IS NOT NULL AND json_extract(m.value,'$.runId') IS NOT NULL
)`;
const EVIDENCE_MATCH = `e.owner=d.owner AND e.ref=d.id AND e.run_id=json_extract(d.data,'$.runId')`;
const EXTERNAL_REFERENCE = `EXISTS (
  SELECT 1 FROM records d JOIN evidence e ON ${EVIDENCE_MATCH}
  WHERE d.kind='tool-detail' AND d.owner=s.owner AND json_extract(d.data,'$.sessionId')=s.id
    AND e.session_id<>s.id
)`;
const CAN_PURGE = `NOT ${PROTECTED_SESSION} AND NOT ${HAS_CHILD} AND NOT ${EXTERNAL_REFERENCE}`;
const PROTECTED_SESSION_NOT_EXISTS = `
  AND NOT EXISTS (
    SELECT 1 FROM records s
    WHERE s.kind='session' AND s.owner=p.owner
      AND s.id = json_extract(d.data,'$.sessionId')
      AND ${PROTECTED_SESSION}
  )
  AND NOT EXISTS (SELECT 1 FROM evidence e WHERE ${EVIDENCE_MATCH})
  AND NOT EXISTS (
    SELECT 1 FROM protected_fork_runs f
    WHERE f.projectId=json_extract(d.data,'$.projectId') AND f.runId=json_extract(d.data,'$.runId')
      AND f.childId<>json_extract(d.data,'$.sessionId')
  )`;

const OLD_SESSION = `
  COALESCE(json_extract(s.data,'$.updatedAt'), json_extract(s.data,'$.createdAt')) < ?
  AND json_extract(s.data,'$.archivedAt') IS NULL
  AND ${CAN_PURGE}
  AND NOT EXISTS (
    SELECT 1 FROM records d
    WHERE d.kind='tool-detail' AND d.owner=s.owner AND json_extract(d.data,'$.sessionId')=s.id
      AND (json_extract(d.data,'$.at') IS NULL OR json_extract(d.data,'$.at') >= ?)
  )`;

export type RetentionPlan = {
  at: string;
  owner: string;
  config: RetentionConfig;
  cutoff: { payload: string; session: string };
  payload: { candidates: number; bytes: number };
  sessions: {
    candidates: number;
    bytes: number;
    toolDetails: number;
    toolPayloads: number;
    payloadBytes: number;
  };
  totals: { candidates: number; bytes: number };
};

/** Read-only dry run. Nothing is deleted. */
export function planRetention(
  db: DatabaseSync,
  owner: string,
  cfg: RetentionConfig = getRetentionConfig(db, owner),
  nowMs: number = Date.now(),
): RetentionPlan {
  const payloadCutoff = isoCutoff(cfg.payloadDays, cfg.minAgeDays, nowMs);
  const sessionCutoff = isoCutoff(cfg.sessionDays, cfg.minAgeDays, nowMs);
  const archiveProtectionCutoff = isoCutoff(0, cfg.minAgeDays, nowMs);

  const payloadRow = db
    .prepare(
      `${evidenceView(db)}${FORK_RUNS}
       SELECT count(*) AS n, COALESCE(sum(octet_length(p.data)),0) AS bytes
       FROM records p JOIN records d ON d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
       WHERE p.kind='tool-payload' AND p.owner=?
         AND json_extract(d.data,'$.at') IS NOT NULL
         AND json_extract(d.data,'$.at') < ?
         ${PROTECTED_SESSION_NOT_EXISTS}`,
    )
    .get(owner, owner, payloadCutoff) as { n: number; bytes: number };

  const sessionAgg = cfg.purgeSessions ? db
    .prepare(
      `${evidenceView(db)}
       SELECT count(*) AS n, COALESCE(sum(octet_length(s.data)),0) AS bytes
       FROM records s
       WHERE s.kind='session' AND s.owner=?
         AND ${OLD_SESSION}`,
    )
    .get(owner, sessionCutoff, archiveProtectionCutoff) as { n: number; bytes: number } : undefined;

  // Tool archives belonging to those sessions (for accurate space preview).
  const sessionArchive = cfg.purgeSessions ? db
    .prepare(
      `${evidenceView(db)}, old_sessions AS (
         SELECT id FROM records s
         WHERE s.kind='session' AND s.owner=?
           AND ${OLD_SESSION}
       )
       SELECT count(DISTINCT d.id) AS details,
              count(DISTINCT p.id) AS payloads,
              COALESCE(sum(octet_length(p.data)),0) AS payloadBytes,
              COALESCE(sum(CASE WHEN json_extract(d.data,'$.at') >= ? OR EXISTS (SELECT 1 FROM evidence e WHERE ${EVIDENCE_MATCH}) THEN octet_length(p.data) END),0) AS additionalPayloadBytes
       FROM old_sessions os
       LEFT JOIN records d ON d.kind='tool-detail' AND d.owner=? AND json_extract(d.data,'$.sessionId')=os.id
       LEFT JOIN records p ON p.kind='tool-payload' AND p.owner=d.owner AND p.id=d.id`,
    )
    .get(owner, sessionCutoff, archiveProtectionCutoff, payloadCutoff, owner) as
      { details: number; payloads: number; payloadBytes: number; additionalPayloadBytes: number } : undefined;

  const payloadCandidates = Number(payloadRow.n ?? 0);
  const sessionCandidates = sessionAgg?.n ?? 0;
  const payloadBytes = Number(payloadRow.bytes ?? 0);
  const sessionBytes = sessionAgg?.bytes ?? 0;
  const archiveBytes = sessionArchive?.payloadBytes ?? 0;

  return {
    at: new Date(nowMs).toISOString(),
    owner,
    config: cfg,
    cutoff: { payload: payloadCutoff, session: sessionCutoff },
    payload: { candidates: payloadCandidates, bytes: payloadBytes },
    sessions: {
      candidates: sessionCandidates,
      bytes: sessionBytes,
      toolDetails: sessionArchive?.details ?? 0,
      toolPayloads: sessionArchive?.payloads ?? 0,
      payloadBytes: archiveBytes,
    },
    totals: {
      candidates: payloadCandidates + sessionCandidates,
      bytes: payloadBytes + sessionBytes + (sessionArchive?.additionalPayloadBytes ?? 0),
    },
  };
}

export type GcReport = {
  id: string;
  owner: string;
  at: string;
  mode: 'apply' | 'archived' | 'delete';
  cutoff: { payload: string; session: string };
  deletedPayloads: number;
  freedPayloadBytes: number;
  deletedSessions: number;
  deletedSessionBytes: number;
  deletedToolDetails: number;
  deletedSessionPayloads: number;
  freedSessionPayloadBytes: number;
  remainingPayloadCandidates: number;
  batches: number;
};

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function newReport(
  owner: string, nowMs: number, mode: GcReport['mode'], cutoff: GcReport['cutoff'],
): GcReport {
  return {
    id: randomUUID(),
    owner,
    at: new Date(nowMs).toISOString(),
    mode,
    cutoff,
    deletedPayloads: 0,
    freedPayloadBytes: 0,
    deletedSessions: 0,
    deletedSessionBytes: 0,
    deletedToolDetails: 0,
    deletedSessionPayloads: 0,
    freedSessionPayloadBytes: 0,
    remainingPayloadCandidates: 0,
    batches: 0,
  };
}

function saveReport(db: DatabaseSync, report: GcReport) {
  db.prepare(
    `INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
     ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE records.owner=excluded.owner`,
  ).run(GC_REPORT_KIND, report.id, report.owner, JSON.stringify(report));
}

type SessionRow = { id: string; bytes: number };

// Files are reclaimed only after the transaction commits. Retry queued
// deletions on subsequent idle ticks, even when no expiry policy is enabled.
function collectGarbage(db: DatabaseSync) {
  collectWorkspaceGarbage(db);
  collectSessionAttachments(db);
}

function sessionCleanup(db: DatabaseSync, report: GcReport) {
  const { owner } = report;
  const details = db.prepare(
    `SELECT id FROM records WHERE kind='tool-detail' AND owner=? AND ${RECORD_CONTEXT_JSON.sessionId}=?`,
  );
  const payload = db.prepare(
    "DELETE FROM records WHERE kind='tool-payload' AND owner=? AND id=? RETURNING octet_length(data) AS bytes",
  );
  const remove = db.prepare('DELETE FROM records WHERE kind=? AND owner=? AND id=?');
  return (session: SessionRow) => {
    purgeWorkspace(db, owner, session.id);
    for (const detail of details.all(owner, session.id)) {
      const deleted = payload.get(owner, detail.id);
      if (deleted) {
        report.deletedSessionPayloads++;
        report.freedSessionPayloadBytes += Number(deleted.bytes);
      }
      remove.run('tool-detail', owner, detail.id);
      report.deletedToolDetails++;
    }
    purgeSessionState(db, owner, session.id);
    report.deletedSessions++;
    report.deletedSessionBytes += session.bytes;
  };
}

const archivedAt = RECORD_CONTEXT_JSON.archivedAt;
const HOUR = 3_600_000;

/** Explicit user deletion requires the exact archived revision the user saw.
 * A concurrent restore, re-archive, or new dependency wins over a stale dialog. */
export function deleteArchivedSession(
  db: DatabaseSync, owner: string, id: string, input: { archivedAt: string; revision: number },
) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`${evidenceView(db)}
      SELECT s.id, octet_length(s.data) AS bytes, ${archivedAt} AS archivedAt,
             COALESCE(json_extract(s.data,'$.revision'),0) AS revision,
             ${CAN_PURGE} AS allowed,
             json_extract(s.data,'$.pinned') AS pinned, ${HAS_CHILD} AS hasChild
      FROM records s WHERE s.kind='session' AND s.owner=? AND s.id=?`).get(owner, id);
    if (!row) throw Object.assign(Error('会话不存在。'), { statusCode: 404, code: 'SESSION_NOT_FOUND' });
    if (!row.archivedAt || row.archivedAt !== input.archivedAt || row.revision !== input.revision)
      throw Object.assign(Error('会话已变化或已恢复，请刷新后再确认删除。'), { statusCode: 409, code: 'SESSION_CHANGED' });
    if (!row.allowed)
      throw Object.assign(Error(row.pinned ? '请先取消置顶再删除。'
        : row.hasChild ? '仍有会话分支依赖此会话，请先处理分支。'
        : '仍有任务、看板或其他会话引用此会话，请先解除关联。'),
        { statusCode: 409, code: 'SESSION_IN_USE' });
    const report = newReport(owner, Date.now(), 'delete', { payload: '', session: input.archivedAt });
    sessionCleanup(db, report)(row as SessionRow);
    report.batches = 1;
    saveReport(db, report);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  collectGarbage(db);
  return { deleted: true };
}

/** Archive expiry is opt-in, independent of the general maintenance policy. */
export function sweepArchivedSessions(db: DatabaseSync, nowMs = Date.now()): GcReport[] {
  const owners = db.prepare(
    `SELECT owner FROM records WHERE kind=? AND
       CASE WHEN json_valid(data) THEN json_extract(data,'$.archivedSessionHours') > 0 END`,
  ).all(RETENTION_CONFIG_KIND);
  if (!owners.length) {
    collectGarbage(db);
    return [];
  }
  const reports: GcReport[] = [];
  // A surviving child needs the original session to validate its inherited
  // history. Removing leaves first also handles a whole archived fork tree.
  const candidates = db.prepare(`${evidenceView(db)}
    SELECT s.id, octet_length(s.data) AS bytes FROM records s INDEXED BY records_archived_sessions_v1
    WHERE s.kind='session' AND s.owner=? AND ${archivedAt} IS NOT NULL AND ${archivedAt} <= ?
      AND strftime('%Y-%m-%dT%H:%M:%fZ',${archivedAt}) = ${archivedAt}
      AND ${CAN_PURGE}
    ORDER BY ${archivedAt}, s.id LIMIT ?`);
  for (const row of owners) {
    const owner = String(row.owner);
    db.exec('BEGIN IMMEDIATE');
    try {
      const { archivedSessionHours, batchLimit } = getRetentionConfig(db, owner);
      if (archivedSessionHours) {
        const cutoff = new Date(nowMs - archivedSessionHours * HOUR).toISOString();
        const rows = candidates.all(owner, cutoff, Math.min(batchLimit, 50)) as SessionRow[];
        if (rows.length) {
          const report = newReport(owner, nowMs, 'archived', { payload: cutoff, session: cutoff });
          rows.forEach(sessionCleanup(db, report));
          report.batches = 1;
          saveReport(db, report);
          reports.push(report);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  collectGarbage(db);
  return reports;
}

/**
 * Delete expired archives in bounded batches. Re-checks the age predicate at
 * delete time so a record created after the plan can never be removed.
 */
export function applyRetention(
  db: DatabaseSync,
  owner: string,
  cfg: RetentionConfig = getRetentionConfig(db, owner),
  opts: { nowMs?: number; signal?: AbortSignal; maxRows?: number } = {},
): GcReport {
  const nowMs = opts.nowMs ?? Date.now();
  const payloadCutoff = isoCutoff(cfg.payloadDays, cfg.minAgeDays, nowMs);
  const sessionCutoff = isoCutoff(cfg.sessionDays, cfg.minAgeDays, nowMs);
  const archiveProtectionCutoff = isoCutoff(0, cfg.minAgeDays, nowMs);
  const maxRows = Math.min(opts.maxRows ?? cfg.batchLimit, RETENTION_LIMITS.maxBatch);

  const report = newReport(owner, nowMs, 'apply', { payload: payloadCutoff, session: sessionCutoff });

  // ---- 1) Expired standalone tool-payload blobs -------------------------
  const selectPayloadIds = db.prepare(
    `${evidenceView(db)}${FORK_RUNS}
     SELECT p.rowid AS rid, octet_length(p.data) AS bytes
     FROM records p JOIN records d ON d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
     WHERE p.kind='tool-payload' AND p.owner=?
       AND json_extract(d.data,'$.at') IS NOT NULL
       AND json_extract(d.data,'$.at') < ?
       ${PROTECTED_SESSION_NOT_EXISTS}
     ORDER BY p.rowid LIMIT ?`,
  );
  const deletePayload = db.prepare(`DELETE FROM records WHERE kind='tool-payload' AND rowid=? AND owner=?`);
  let guard = 0;
  while (report.deletedPayloads < maxRows && guard++ < 1000) {
    opts.signal?.throwIfAborted();
    let rows: { rid: number; bytes: number }[];
    db.exec('BEGIN IMMEDIATE');
    try {
      rows = selectPayloadIds.all(owner, owner, payloadCutoff, Math.min(500, maxRows - report.deletedPayloads)) as typeof rows;
      for (const r of rows) {
        deletePayload.run(r.rid, owner);
        report.deletedPayloads++;
        report.freedPayloadBytes += r.bytes;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (!rows.length) break;
    report.batches++;
    if (rows.length < 500) break;
  }

  // ---- 2) Optional whole old-session cascade ----------------------------
  if (cfg.purgeSessions) {
    const selection = `${evidenceView(db)}
       SELECT id, octet_length(data) AS bytes FROM records s
       WHERE s.kind='session' AND s.owner=?
         AND ${OLD_SESSION}`;
    // A newly unblocked parent wasn't in the preview. Defer it until
    // the next sweep and recheck every queued candidate inside its batch.
    const candidates = db.prepare(selection + ' ORDER BY rowid LIMIT ?')
      .all(owner, sessionCutoff, archiveProtectionCutoff, maxRows).map(row => row.id);
    const selectSessions = db.prepare(selection + ' AND s.id IN (SELECT value FROM json_each(?))');
    const removeSession = sessionCleanup(db, report);
    for (const ids of chunk(candidates, 200)) {
      opts.signal?.throwIfAborted();
      let sessions: SessionRow[];
      db.exec('BEGIN IMMEDIATE');
      try {
        sessions = selectSessions.all(
          owner, sessionCutoff, archiveProtectionCutoff, JSON.stringify(ids),
        ) as typeof sessions;
        for (const session of sessions) removeSession(session);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      if (sessions.length) report.batches++;
    }
  }

  report.remainingPayloadCandidates = Number(
    db
      .prepare(
        `${evidenceView(db)}${FORK_RUNS}
         SELECT count(*) AS n FROM records p JOIN records d ON d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
         WHERE p.kind='tool-payload' AND p.owner=? AND json_extract(d.data,'$.at') < ?
         ${PROTECTED_SESSION_NOT_EXISTS}`,
      )
      .get(owner, owner, payloadCutoff)?.n ?? 0,
  );

  saveReport(db, report);
  if (cfg.purgeSessions) collectGarbage(db);
  return report;
}

export function listGcReports(db: DatabaseSync, owner: string, limit = 20): GcReport[] {
  const rows = db
    .prepare(`SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid DESC LIMIT ?`)
    .all(GC_REPORT_KIND, owner, limit) as { data: string }[];
  return rows.map((r) => JSON.parse(r.data) as GcReport);
}

/** Idle-throttled automatic sweep across owners that opted in. */
export function runRetentionSweep(
  db: DatabaseSync,
  opts: { nowMs?: number; force?: boolean; signal?: AbortSignal } = {},
): { ran: boolean; reports: GcReport[]; skipped: number } {
  const nowMs = opts.nowMs ?? Date.now();
  const stateRow = db
    .prepare(`SELECT data FROM records WHERE kind=? AND id='sweep'`)
    .get(GC_STATE_KIND) as { data: string } | undefined;
  let lastAt = 0;
  try {
    lastAt = stateRow ? Number(JSON.parse(stateRow.data).lastAt) || 0 : 0;
  } catch {
    lastAt = 0;
  }
  if (!opts.force && nowMs - lastAt < RETENTION_LIMITS.autoIntervalMs)
    return { ran: false, reports: [], skipped: 0 };

  const configs = listRetentionConfigs(db).filter((c) => c.enabled);
  const reports: GcReport[] = [];
  let skipped = 0;
  for (const cfg of configs) {
    opts.signal?.throwIfAborted();
    try {
      reports.push(applyRetention(db, cfg.owner, cfg, { nowMs }));
    } catch {
      skipped++;
    }
  }
  db.prepare(
    `INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)
     ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data`,
  ).run(GC_STATE_KIND, 'sweep', SYSTEM_OWNER, JSON.stringify({ lastAt: nowMs, reports: reports.length }));
  return { ran: true, reports, skipped };
}

/** Keep chunk referenced for future batched statement helpers. */
export const retentionChunks = chunk;
