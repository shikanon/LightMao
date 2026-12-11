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
  /** Bounded fallback scan for very short queries when FTS cannot tokenise. */
  fallbackBytes: 64 * 1024 * 1024,
  fallbackMatches: 20,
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
 * Rebuild the derived index in keyset batches. Source records are never modified.
 * Keep the triggers active between batches so writes during rebuild are indexed.
 */
export async function rebuildArchiveFts(
  db: ArchiveFtsDb,
  opts: {
    batchSize?: number;
    signal?: AbortSignal;
    onProgress?: (p: RebuildProgress) => void;
  } = {},
): Promise<RebuildProgress> {
  if (!archiveFtsSupported(db)) throw Object.assign(new Error('当前运行时不支持 SQLite FTS5'), { code: 'ARCHIVE_FTS_UNSUPPORTED' });
  const batchSize = Math.max(1, opts.batchSize ?? ARCHIVE_FTS_LIMITS.rebuildBatch);
  const total = Number(
    db.prepare(`SELECT count(*) AS n FROM records WHERE kind='tool-payload'`).get()?.n ?? 0,
  );
  opts.signal?.throwIfAborted();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`DROP TRIGGER IF EXISTS ${TRIGGER_AI};
      DROP TRIGGER IF EXISTS ${TRIGGER_AD};
      DROP TRIGGER IF EXISTS ${TRIGGER_AU};
      DROP TABLE IF EXISTS ${ARCHIVE_FTS_TABLE};`);
    db.exec(FTS_DDL);
    db.exec(TRIGGER_DDL);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  let indexed = 0;
  let lastRowid = 0;
  const select = db.prepare(
    `SELECT rowid AS rid, id, owner, COALESCE(json_extract(data,'$.text'),'') AS body
     FROM records WHERE kind='tool-payload' AND rowid > ?
       AND rowid NOT IN (SELECT id FROM ${ARCHIVE_FTS_TABLE}_docsize)
     ORDER BY rowid LIMIT ?`,
  );
  const insert = db.prepare(
    `INSERT INTO ${ARCHIVE_FTS_TABLE}(rowid, body, kind, ref, owner) VALUES (?,?,'tool-payload',?,?)`,
  );
  while (true) {
    opts.signal?.throwIfAborted();
    db.exec('BEGIN IMMEDIATE');
    let rows: { rid: number; id: string; owner: string; body: string }[];
    try {
      rows = select.all(lastRowid, batchSize) as typeof rows;
      for (const r of rows) insert.run(r.rid, r.body, r.id, r.owner);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (!rows.length) break;
    indexed += rows.length;
    lastRowid = rows[rows.length - 1].rid;
    opts.onProgress?.({ indexed, total });
    // Yield to the event loop so a long rebuild does not block the host.
    await new Promise((resolve) => setImmediate(resolve));
    if (rows.length < batchSize) break;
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
  query: string;
  limit?: number;
  offset?: number;
};

export type ArchiveFtsResult = {
  engine: 'fts5-trigram' | 'short-scan' | 'scan-unbuilt' | 'unavailable';
  matches: ArchiveFtsMatch[];
  limit: number;
  offset: number;
  hasMore: boolean;
  /** Present when the index is behind the source table and a rebuild is advised. */
  indexLag?: number;
};

type DetailRow = { data: string };

/**
 * Search archived originals scoped to an owner/project/session/visible runs.
 * Visibility is enforced by joining tool-detail (the same scope record the
 * per-ref reader authenticates) — FTS rows without a matching detail are never
 * returned.
 */
export function searchArchiveFts(db: ArchiveFtsDb, q: ArchiveFtsQuery): ArchiveFtsResult {
  const query = q.query.trim();
  const limit = Math.min(q.limit ?? ARCHIVE_FTS_LIMITS.defaultLimit, ARCHIVE_FTS_LIMITS.maxLimit);
  const offset = Math.min(q.offset ?? 0, ARCHIVE_FTS_LIMITS.maxOffset);
  const empty: ArchiveFtsResult = { engine: 'unavailable', matches: [], limit, offset, hasMore: false };
  if (!query) return { ...empty, engine: 'short-scan' };
  if (q.runIds && q.runIds.size === 0)
    return { engine: 'fts5-trigram', matches: [], limit, offset, hasMore: false };
  const chars = Array.from(query).length;
  if (chars < ARCHIVE_FTS_LIMITS.minQueryChars)
    return boundedShortScan(db, q, query, limit, offset, 'short-scan');
  if (!ensureArchiveFts(db).supported)
    return boundedShortScan(db, q, query, limit, offset, 'unavailable');
  const status = archiveFtsCounts(db);
  // Upgraded database whose historical corpus has not been rebuilt yet: the FTS
  // table is empty, so an FTS query would silently return nothing. Fall back to
  // the bounded recent scan and surface the lag so a rebuild is triggered.
  if (status.indexed === 0 && status.payloads > 0) {
    const scanned = boundedShortScan(db, q, query, limit, offset, 'scan-unbuilt');
    return { ...scanned, indexLag: status.payloads };
  }

  const where: string[] = [`${ARCHIVE_FTS_TABLE} MATCH ?`, 'f.owner=?'];
  const params: Array<string | number> = [archiveFtsPhrase(query), q.owner];
  if (q.projectId) {
    where.push(`json_extract(d.data,'$.projectId')=?`);
    params.push(q.projectId);
  }
  if (q.sessionId) {
    where.push(`json_extract(d.data,'$.sessionId')=?`);
    params.push(q.sessionId);
  }
  if (q.runIds) {
    const ids = [...q.runIds];
    where.push(`json_extract(d.data,'$.runId') IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  const sql = `
    SELECT f.ref AS ref, f.owner AS owner,
      snippet(${ARCHIVE_FTS_TABLE}, 0, '〔', '〕', '…', 14) AS snippet,
      d.data AS ddata
    FROM ${ARCHIVE_FTS_TABLE} f
    JOIN records d ON d.kind='tool-detail' AND d.id=f.ref AND d.owner=f.owner
    WHERE ${where.join(' AND ')}
    ORDER BY rank
    LIMIT ? OFFSET ?`;
  let rows: { ref: string; owner: string; snippet: string; ddata: string }[];
  try {
    rows = db.prepare(sql).all(...params, limit + 1, offset) as typeof rows;
  } catch {
    // A malformed MATCH (e.g. phrase edge cases) must not break retrieval.
    return boundedShortScan(db, q, query, limit, offset, 'short-scan');
  }
  const hasMore = rows.length > limit;
  rows = rows.slice(0, limit);
  const matches: ArchiveFtsMatch[] = rows.map((r) => {
    const d = JSON.parse(r.ddata) as Partial<{
      name: string; at: string; runId: string; sessionId: string; projectId: string;
    }>;
    return {
      ref: r.ref,
      owner: r.owner,
      name: d.name ?? '',
      at: d.at ?? '',
      runId: d.runId ?? '',
      sessionId: d.sessionId ?? '',
      projectId: d.projectId ?? '',
      snippet: r.snippet,
    };
  });
  return {
    engine: 'fts5-trigram',
    matches,
    limit,
    offset,
    hasMore,
    ...(status.missing > 0 ? { indexLag: status.missing } : {}),
  };
}

/**
 * Bounded fallback for 1-2 character queries (and runtimes without FTS5). It
 * scans only scoped, newest-first payloads up to a strict byte budget — never
 * the whole multi-GB library. Long queries should use the FTS path.
 */
function boundedShortScan(
  db: ArchiveFtsDb,
  q: ArchiveFtsQuery,
  query: string,
  limit: number,
  offset: number,
  engine: 'short-scan' | 'scan-unbuilt' | 'unavailable',
): ArchiveFtsResult {
  const where: string[] = ["p.kind='tool-payload'", 'p.owner=?'];
  const params: Array<string | number> = [q.owner];
  if (q.projectId) {
    where.push(`EXISTS (SELECT 1 FROM records d WHERE d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
      AND json_extract(d.data,'$.projectId')=?)`);
    params.push(q.projectId);
  }
  if (q.sessionId) {
    where.push(`EXISTS (SELECT 1 FROM records d WHERE d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
      AND json_extract(d.data,'$.sessionId')=?)`);
    params.push(q.sessionId);
  }
  if (q.runIds) {
    const ids = [...q.runIds];
    where.push(`EXISTS (SELECT 1 FROM records d WHERE d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
      AND json_extract(d.data,'$.runId') IN (${ids.map(() => '?').join(',')}))`);
    params.push(...ids);
  }
  const rows = db
    .prepare(
      `SELECT p.id AS ref, p.data AS pdata, d.data AS ddata
       FROM records p
       JOIN records d ON d.kind='tool-detail' AND d.id=p.id AND d.owner=p.owner
       WHERE ${where.join(' AND ')}
       ORDER BY p.rowid DESC LIMIT 400`,
    )
    .iterate(...params);
  const needle = query.toLowerCase();
  const matches: ArchiveFtsMatch[] = [];
  let scannedBytes = 0;
  for (const row of rows) {
    const r = row as { ref: string; pdata: string; ddata: string };
    scannedBytes += Buffer.byteLength(r.pdata);
    if (scannedBytes > ARCHIVE_FTS_LIMITS.fallbackBytes) break;
    let text = '';
    try {
      text = String(JSON.parse(r.pdata)?.text ?? '');
    } catch {
      continue;
    }
    const idx = text.toLowerCase().indexOf(needle);
    if (idx < 0) continue;
    const d = JSON.parse(r.ddata) as Partial<{
      name: string; at: string; runId: string; sessionId: string; projectId: string;
    }>;
    const start = Math.max(0, idx - 32);
    matches.push({
      ref: r.ref,
      owner: q.owner,
      name: d.name ?? '',
      at: d.at ?? '',
      runId: d.runId ?? '',
      sessionId: d.sessionId ?? '',
      projectId: d.projectId ?? '',
      snippet: text.slice(start, Math.min(text.length, idx + needle.length + 48)),
    });
    if (matches.length >= ARCHIVE_FTS_LIMITS.fallbackMatches) break;
  }
  const paged = matches.slice(offset, offset + limit);
  return {
    engine,
    matches: paged,
    limit,
    offset,
    hasMore: offset + limit < matches.length,
  };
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
