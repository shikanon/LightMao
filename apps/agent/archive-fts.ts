import type { DatabaseSync } from 'node:sqlite';

/**
 * SQLite FTS5 index over immutable archived tool originals (`tool-payload`).
 *
 * The previous retrieval path compiled a bounded regex over one already-known
 * ref (`search_tool_result`). This module adds a cross-archive trigram FTS5
 * index: trigram tokenisation gives literal substring
 * semantics for both English and CJK once the query is >= 3 characters, while
 * short queries and user regexes keep using the bounded scan fallback.
 *
 * The index is a derived projection: it is rebuilt from `records` and kept in
 * sync by triggers. Dropping it never destroys source data.
 */

export const ARCHIVE_FTS_TABLE = 'archive_fts_v1';
const TRIGGER_AI = 'archive_fts_ai_v1';
const TRIGGER_AD = 'archive_fts_ad_v1';
const TRIGGER_AU = 'archive_fts_au_v1';

export type ArchiveFtsDb = DatabaseSync;

const supportCache = new WeakMap<ArchiveFtsDb, boolean>();

export const ARCHIVE_FTS_LIMITS = {
  minQueryChars: 3,
  defaultLimit: 10,
  maxLimit: 50,
  maxOffset: 5000,
  rebuildBatch: 200,
  rebuildBatchBytes: 8 * 1024 * 1024,
  fallbackBytes: 64 * 1024 * 1024,
  fallbackRows: 400,
} as const;

/** FTS5 availability depends on the SQLite build shipped with the runtime. */
export function archiveFtsSupported(db: ArchiveFtsDb): boolean {
  const cached = supportCache.get(db);
  if (cached !== undefined) return cached;
  let supported = true;
  try {
    db.exec("CREATE VIRTUAL TABLE temp.__lm_fts_probe USING fts5(body, tokenize='trigram')");
    db.exec('DROP TABLE temp.__lm_fts_probe');
  } catch {
    supported = false;
  }
  supportCache.set(db, supported);
  return supported;
}

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS ${ARCHIVE_FTS_TABLE} USING fts5(
  body,
  kind UNINDEXED,
  ref UNINDEXED,
  owner UNINDEXED,
  tokenize='trigram'
);`;

const RESET_DDL = `
DROP TRIGGER IF EXISTS ${TRIGGER_AI};
DROP TRIGGER IF EXISTS ${TRIGGER_AD};
DROP TRIGGER IF EXISTS ${TRIGGER_AU};
DROP TABLE IF EXISTS ${ARCHIVE_FTS_TABLE};`;

const TRIGGER_DDL = `
CREATE TRIGGER IF NOT EXISTS ${TRIGGER_AI} AFTER INSERT ON records
WHEN new.kind='tool-payload'
BEGIN
  INSERT INTO ${ARCHIVE_FTS_TABLE}(rowid, body, kind, ref, owner)
  VALUES (new.rowid, COALESCE(json_extract(new.data,'$.text'),''), 'tool-payload', new.id, new.owner);
END;
CREATE TRIGGER IF NOT EXISTS ${TRIGGER_AD} AFTER DELETE ON records
WHEN old.kind='tool-payload'
BEGIN
  DELETE FROM ${ARCHIVE_FTS_TABLE} WHERE rowid=old.rowid;
END;
CREATE TRIGGER IF NOT EXISTS ${TRIGGER_AU} AFTER UPDATE OF data ON records
WHEN new.kind='tool-payload'
BEGIN
  DELETE FROM ${ARCHIVE_FTS_TABLE} WHERE rowid=new.rowid;
  INSERT INTO ${ARCHIVE_FTS_TABLE}(rowid, body, kind, ref, owner)
  VALUES (new.rowid, COALESCE(json_extract(new.data,'$.text'),''), 'tool-payload', new.id, new.owner);
END;`;

/** Create the FTS table and incremental triggers. Cheap on an empty index. */
export function ensureArchiveFts(db: ArchiveFtsDb): { supported: boolean } {
  if (!archiveFtsSupported(db)) return { supported: false };
  db.exec(FTS_DDL);
  db.exec(TRIGGER_DDL);
  return { supported: true };
}

export type ArchiveFtsStatus = {
  supported: boolean;
  indexed: number;
  payloads: number;
  missing: number;
  payloadBytes: number;
};

function archiveFtsCounts(db: ArchiveFtsDb) {
  // Count entries in the small FTS5 document size table and the covering
  // records index. Neither query opens the archived text.
  const indexed = Number(db.prepare(`SELECT count(*) AS n FROM ${ARCHIVE_FTS_TABLE}_docsize`).get()?.n ?? 0);
  const payloads = Number(db.prepare(`SELECT count(*) AS n FROM records WHERE kind='tool-payload'`).get()?.n ?? 0);
  return { indexed, payloads, missing: Math.max(0, payloads - indexed) };
}

/** Cheap idle check. Payload bodies are only opened by an actual backfill. */
export function archiveFtsHasGaps(db: ArchiveFtsDb): boolean {
  return ensureArchiveFts(db).supported && archiveFtsCounts(db).missing > 0;
}

export function archiveFtsStatus(db: ArchiveFtsDb): ArchiveFtsStatus {
  if (!archiveFtsSupported(db))
    return { supported: false, indexed: 0, payloads: 0, missing: 0, payloadBytes: 0 };
  ensureArchiveFts(db);
  const row = db.prepare(
    `SELECT COALESCE(sum(octet_length(data)),0) AS bytes FROM records WHERE kind='tool-payload'`,
  ).get();
  return {
    supported: true,
    ...archiveFtsCounts(db),
    payloadBytes: Number(row?.bytes ?? 0),
  };
}

export type RebuildProgress = { indexed: number; total: number };

/**
 * Backfill gaps in committed keyset batches. The docsize table is the durable
 * progress record, so interruption or reopening does not discard finished work.
 * Reset only for explicit index repair. Source records are never modified.
 */
export async function rebuildArchiveFts(
  db: ArchiveFtsDb,
  opts: {
    batchSize?: number;
    reset?: boolean;
    signal?: AbortSignal;
    onProgress?: (p: RebuildProgress) => void;
  } = {},
): Promise<RebuildProgress> {
  opts.signal?.throwIfAborted();
  if (!ensureArchiveFts(db).supported)
    throw Object.assign(new Error('当前运行时不支持 SQLite FTS5'), { code: 'ARCHIVE_FTS_UNSUPPORTED' });
  const batchSize = Math.max(1, opts.batchSize ?? ARCHIVE_FTS_LIMITS.rebuildBatch);
  if (opts.reset) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(RESET_DDL);
      db.exec(FTS_DDL);
      db.exec(TRIGGER_DDL);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const before = archiveFtsCounts(db);
  let indexed = before.indexed;
  let lastRowid = 0;
  const select = db.prepare(
    `SELECT rowid AS rid, id, owner, octet_length(data) AS bytes
     FROM records WHERE kind='tool-payload' AND rowid > ?
       AND rowid NOT IN (SELECT id FROM ${ARCHIVE_FTS_TABLE}_docsize)
     ORDER BY rowid LIMIT ?`,
  );
  const readBody = db.prepare("SELECT COALESCE(json_extract(data,'$.text'),'') AS body FROM records WHERE rowid=?");
  const insert = db.prepare(
    `INSERT INTO ${ARCHIVE_FTS_TABLE}(rowid, body, kind, ref, owner) VALUES (?,?,'tool-payload',?,?)`,
  );
  while (true) {
    opts.signal?.throwIfAborted();
    db.exec('BEGIN IMMEDIATE');
    let count = 0;
    let bytes = 0;
    let exhausted = true;
    try {
      const rows = select.all(lastRowid, batchSize) as {
        rid: number; id: string; owner: string; bytes: number;
      }[];
      for (const r of rows) {
        // An individual large original still gets indexed on its own.
        if (count > 0 && bytes + r.bytes > ARCHIVE_FTS_LIMITS.rebuildBatchBytes) {
          exhausted = false;
          break;
        }
        insert.run(r.rid, String(readBody.get(r.rid)?.body ?? ''), r.id, r.owner);
        count++;
        bytes += r.bytes;
        lastRowid = r.rid;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (!count) break;
    indexed += count;
    opts.onProgress?.({ indexed, total: before.payloads });
    // Yield to the event loop so a long backfill does not block the host.
    await new Promise((resolve) => setImmediate(resolve));
    opts.signal?.throwIfAborted();
    if (exhausted && count < batchSize) break;
  }
  const final = archiveFtsCounts(db);
  return { indexed: final.indexed, total: final.payloads };
}

/**
 * Build a safe FTS5 literal phrase for a substring query. The trigram tokenizer
 * needs >= 3 characters; callers must branch to the bounded fallback below for
 * shorter queries. User input is treated as data, never FTS syntax.
 */
export function archiveFtsPhrase(query: string): string {
  const clean = query.replace(/\0/g, '');
  return '"' + clean.replace(/"/g, '""') + '"';
}

export type ArchiveFtsMatch = {
  ref: string;
  owner: string;
  name: string;
  at: string;
  runId: string;
  sessionId: string;
  projectId: string;
  snippet: string;
};

export type ArchiveFtsQuery = {
  owner: string;
  projectId?: string;
  sessionId?: string;
  /** When provided, restrict to these visible runs. Empty set => no hits. */
  runIds?: ReadonlySet<string>;
  /** An active search must not return its own pending or earlier searches. */
  excludeSearchRunId?: string;
  query: string;
  limit?: number;
  offset?: number;
  cursor?: number;
};

export type ArchiveFtsResult = {
  engine: 'fts5-trigram' | 'hybrid' | 'short-scan' | 'scan-unbuilt' | 'unavailable';
  matches: ArchiveFtsMatch[];
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor?: number;
  /** Visible payloads missing from the index in the requested range. */
  indexLag?: number;
  coverage: {
    complete: boolean;
    scannedPayloads: number;
    scannedBytes: number;
    stopReason?: 'row-limit' | 'byte-limit';
    skippedOversizedPayloads?: number;
  };
};

type DetailRow = { data: string };
type Found = { rowid: number; match: ArchiveFtsMatch };
type ScanResult = {
  found: Found[];
  coverage: ArchiveFtsResult['coverage'];
  /** Last visited payload when the scan budget stopped before the next row. */
  after?: number;
};

const noScan = (): ScanResult => ({
  found: [],
  coverage: { complete: true, scannedPayloads: 0, scannedBytes: 0 },
});

function scopeFilters(q: ArchiveFtsQuery, payloadAlias: 'p' | 'f') {
  const where: string[] = [`${payloadAlias}.owner=?`];
  const params: Array<string | number> = [q.owner];
  if (q.projectId) {
    where.push("json_extract(d.data,'$.projectId')=?");
    params.push(q.projectId);
  }
  if (q.sessionId) {
    where.push("json_extract(d.data,'$.sessionId')=?");
    params.push(q.sessionId);
  }
  if (q.runIds) {
    where.push("json_extract(d.data,'$.runId') IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify([...q.runIds]));
  }
  if (q.excludeSearchRunId) {
    where.push("NOT (json_extract(d.data,'$.runId') IS ? AND json_extract(d.data,'$.name') IS 'search_archive')");
    params.push(q.excludeSearchRunId);
  }
  if (q.cursor !== undefined) {
    where.push(`${payloadAlias}.rowid < ?`);
    params.push(q.cursor);
  }
  return { where, params };
}

function toMatch(owner: string, ref: string, snippet: string, detail: string): ArchiveFtsMatch {
  const d = JSON.parse(detail) as Partial<ArchiveFtsMatch>;
  return {
    ref,
    owner,
    name: d.name ?? '',
    at: d.at ?? '',
    runId: d.runId ?? '',
    sessionId: d.sessionId ?? '',
    projectId: d.projectId ?? '',
    snippet,
  };
}

const missingFromIndex = `NOT EXISTS (SELECT 1 FROM ${ARCHIVE_FTS_TABLE}_docsize i WHERE i.id=p.rowid)`;
const scopedPayloads = `FROM records p
  JOIN records d ON d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
  WHERE p.kind='tool-payload'`;

/**
 * Both paths authenticate against the tool-detail scope. A strict rowid order
 * keeps a result in place when backfill moves it from the scan to FTS. A cursor
 * also stays usable as new payloads arrive or old ones expire.
 */
export function searchArchiveFts(db: ArchiveFtsDb, q: ArchiveFtsQuery): ArchiveFtsResult {
  const query = q.query.trim();
  const limit = Math.max(1, Math.min(q.limit ?? ARCHIVE_FTS_LIMITS.defaultLimit, ARCHIVE_FTS_LIMITS.maxLimit));
  const offset = q.cursor === undefined ? Math.max(0, Math.min(q.offset ?? 0, ARCHIVE_FTS_LIMITS.maxOffset)) : 0;
  const empty = { coverage: noScan().coverage, limit, offset, hasMore: false, matches: [] };
  if (!query) return { ...empty, engine: 'short-scan' };
  if (q.runIds?.size === 0) return { ...empty, engine: 'fts5-trigram' };

  const page = (engine: ArchiveFtsResult['engine'], scanned: ScanResult, indexed: Found[] = [], indexLag = 0): ArchiveFtsResult => {
    const distinct = new Map([...scanned.found, ...indexed].map((row) => [row.rowid, row]));
    const found = [...distinct.values()].sort((a, b) => b.rowid - a.rowid);
    const slice = found.slice(offset, offset + limit);
    const overflow = found.length > offset + limit;
    const nextCursor = overflow ? slice[slice.length - 1]?.rowid : scanned.after;
    return {
      engine,
      coverage: scanned.coverage,
      limit,
      offset,
      hasMore: nextCursor !== undefined,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(indexLag > 0 ? { indexLag } : {}),
      matches: slice.map((row) => row.match),
    };
  };

  if (Array.from(query).length < ARCHIVE_FTS_LIMITS.minQueryChars)
    return page('short-scan', boundedScan(db, q, query));
  if (!ensureArchiveFts(db).supported)
    return page('unavailable', boundedScan(db, q, query));

  // Keep the coverage check, scan and FTS queries in one read snapshot
  // even when the maintenance CLI is backfilling through another connection.
  db.exec('SAVEPOINT archive_search');
  try {
    const status = archiveFtsCounts(db);
    let indexLag = 0;
    if (status.missing > 0) {
      const scope = scopeFilters(q, 'p');
      indexLag = Number(db.prepare(
        `SELECT count(*) AS n ${scopedPayloads} AND ${scope.where.join(' AND ')} AND ${missingFromIndex}`,
      ).get(...scope.params)?.n ?? 0);
    }
    const scanned = indexLag ? boundedScan(db, q, query, true) : noScan();
    if (status.indexed === 0 && indexLag) return page('scan-unbuilt', scanned, [], indexLag);

    const scope = scopeFilters(q, 'f');
    if (scanned.after !== undefined) {
      // Older indexed hits may interleave with missing originals we had no
      // budget to search yet. Leave the entire older range to the next cursor.
      scope.where.push('f.rowid >= ?');
      scope.params.push(scanned.after);
    }
    try {
      const rows = db.prepare(
        `SELECT f.rowid AS rid, f.ref AS ref, f.owner AS owner,
          snippet(${ARCHIVE_FTS_TABLE}, 0, '〔', '〕', '…', 14) AS snippet,
          d.data AS detail
        FROM ${ARCHIVE_FTS_TABLE} f
        JOIN records d ON d.kind='tool-detail' AND d.id=f.ref AND d.owner=f.owner
        WHERE ${ARCHIVE_FTS_TABLE} MATCH ? AND ${scope.where.join(' AND ')}
        ORDER BY f.rowid DESC LIMIT ?`,
      ).all(archiveFtsPhrase(query), ...scope.params, offset + limit + 1) as {
        rid: number; ref: string; owner: string; snippet: string; detail: string;
      }[];
      const indexed = rows.map((r) => ({
        rowid: r.rid,
        match: toMatch(r.owner, r.ref, r.snippet, r.detail),
      }));
      return page(indexLag ? 'hybrid' : 'fts5-trigram', scanned, indexed, indexLag);
    } catch {
      // A MATCH edge case must not prevent a literal search of visible originals.
      return page('short-scan', boundedScan(db, q, query), [], indexLag);
    }
  } finally {
    db.exec('RELEASE archive_search');
  }
}

function boundedScan(db: ArchiveFtsDb, q: ArchiveFtsQuery, query: string, onlyMissing = false): ScanResult {
  const scope = scopeFilters(q, 'p');
  if (onlyMissing) scope.where.push(missingFromIndex);
  // Fetch sizes first, so an oversized payload never enters JS or consumes
  // the entire scan budget ahead of eligible smaller originals.
  const rows = db.prepare(
    `SELECT p.rowid AS rid, p.id AS ref, octet_length(p.data) AS bytes, d.data AS detail
     ${scopedPayloads} AND ${scope.where.join(' AND ')}
     ORDER BY p.rowid DESC LIMIT ?`,
  ).iterate(...scope.params, ARCHIVE_FTS_LIMITS.fallbackRows + 1);
  const readText = db.prepare("SELECT CASE WHEN json_valid(data) THEN json_extract(data,'$.text') END AS text FROM records WHERE rowid=?");
  const needle = query.toLowerCase();
  const result = noScan();
  const coverage = result.coverage;
  let visited = 0;
  let lastVisited: number | undefined;
  for (const row of rows) {
    const { rid, ref, bytes, detail } = row as { rid: number; ref: string; bytes: number; detail: string };
    if (visited === ARCHIVE_FTS_LIMITS.fallbackRows) {
      coverage.stopReason = 'row-limit';
      break;
    }
    if (bytes > ARCHIVE_FTS_LIMITS.fallbackBytes) {
      coverage.skippedOversizedPayloads = (coverage.skippedOversizedPayloads ?? 0) + 1;
    } else {
      if (coverage.scannedBytes + bytes > ARCHIVE_FTS_LIMITS.fallbackBytes) {
        coverage.stopReason = 'byte-limit';
        break;
      }
      coverage.scannedPayloads++;
      coverage.scannedBytes += bytes;
      const text = String(readText.get(rid)?.text ?? '');
      const idx = text.toLowerCase().indexOf(needle);
      if (idx >= 0) {
        const snippet = text.slice(Math.max(0, idx - 32), idx + needle.length + 48);
        result.found.push({ rowid: rid, match: toMatch(q.owner, ref, snippet, detail) });
      }
    }
    visited++;
    lastVisited = rid;
  }
  if (coverage.stopReason) result.after = lastVisited;
  coverage.complete = !coverage.stopReason && !coverage.skippedOversizedPayloads;
  return result;
}

/** Count tool-payload rows visible to a scope, used by maintenance UIs. */
export function countArchivePayloads(db: ArchiveFtsDb, owner: string): number {
  return Number(
    db
      .prepare(`SELECT count(*) AS n FROM records WHERE kind='tool-payload' AND owner=?`)
      .get(owner)?.n ?? 0,
  );
}

// Re-exported for callers that only need the row type.
export type { DetailRow };
