import { createHash, randomUUID } from 'node:crypto';
import {
  readSync,
  readdirSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { archiveFtsSupported } from './archive-fts.ts';

export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const roots = new WeakMap<DatabaseSync, string>();
const initialized = new WeakSet<DatabaseSync>();
export function atomic<T>(db: DatabaseSync, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function initWorkspace(db: DatabaseSync, dataDir?: string) {
  if (dataDir) roots.set(db, join(dataDir, 'workspaces'));
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_versions(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL,project TEXT NOT NULL,session_id TEXT NOT NULL,
      id TEXT NOT NULL,version INTEGER NOT NULL,path TEXT NOT NULL,kind TEXT NOT NULL,
      run_id TEXT NOT NULL,at TEXT NOT NULL,blob TEXT NOT NULL,meta TEXT NOT NULL,
      UNIQUE(owner,session_id,id,version));
    CREATE INDEX IF NOT EXISTS workspace_by_content ON workspace_versions(blob);
    CREATE INDEX IF NOT EXISTS workspace_by_run ON workspace_versions(owner,session_id,run_id);
    CREATE TABLE IF NOT EXISTS workspace_blobs(
      blob TEXT PRIMARY KEY, sha TEXT NOT NULL, bytes INTEGER NOT NULL, stored INTEGER NOT NULL,
      compressed INTEGER NOT NULL DEFAULT 0, changed INTEGER NOT NULL, indexed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS workspace_chunks(
      blob TEXT, start INTEGER, end INTEGER, position INTEGER, length INTEGER, sha TEXT, PRIMARY KEY(blob,start));
    CREATE TABLE IF NOT EXISTS workspace_heads(owner TEXT,session_id TEXT,id TEXT,version INTEGER,
      path TEXT,pinned INTEGER DEFAULT 0,archived INTEGER DEFAULT 0, PRIMARY KEY(owner,session_id,id),
      UNIQUE(owner,session_id,path));
    CREATE TABLE IF NOT EXISTS workspace_runs(owner TEXT,session_id TEXT,run_id TEXT,id TEXT,version INTEGER,members TEXT NOT NULL,
      PRIMARY KEY(owner,session_id,run_id));
    CREATE TABLE IF NOT EXISTS workspace_reviews(seq INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT,session_id TEXT,
      id TEXT,version INTEGER,run_id TEXT,data TEXT);
    CREATE INDEX IF NOT EXISTS workspace_reviews_file ON workspace_reviews(owner,session_id,id,version);
    CREATE TABLE IF NOT EXISTS workspace_evidence(owner TEXT,session_id TEXT,run_id TEXT,ref TEXT,PRIMARY KEY(owner,session_id,run_id,ref));
    CREATE INDEX IF NOT EXISTS workspace_evidence_source ON workspace_evidence(owner,run_id,ref);
    CREATE TABLE IF NOT EXISTS workspace_operations(owner TEXT,session_id TEXT,op TEXT, fingerprint TEXT,id TEXT,version INTEGER,
      PRIMARY KEY(owner,session_id,op));
    CREATE TABLE IF NOT EXISTS workspace_deleted(owner TEXT,session_id TEXT, PRIMARY KEY(owner,session_id));
    CREATE TABLE IF NOT EXISTS workspace_trash(blob TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS workspace_preferences(owner TEXT,session_id TEXT,auto_save INTEGER NOT NULL,
      PRIMARY KEY(owner,session_id));
    CREATE TABLE IF NOT EXISTS workspace_streams(owner TEXT,project TEXT,session_id TEXT,run_id TEXT,part TEXT,body TEXT);
    CREATE INDEX IF NOT EXISTS workspace_stream_parts ON workspace_streams(owner,session_id,run_id,part);
    CREATE TABLE IF NOT EXISTS workspace_checkpoints(owner TEXT,session_id TEXT,run_id TEXT,seq INTEGER,flags TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(owner,session_id,run_id));
    CREATE TABLE IF NOT EXISTS workspace_delivery(owner TEXT,session_id TEXT,id TEXT,version INTEGER,run_id TEXT,
      at TEXT,exported TEXT,rendered TEXT, PRIMARY KEY(owner,session_id,id,version));
  `);
  if (archiveFtsSupported(db)) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workspace_index'").get()) {
      db.exec(
        "CREATE VIRTUAL TABLE workspace_index USING fts5(body, tokenize='trigram', content='',contentless_delete=1, detail=full)",
      );
      db.exec('UPDATE workspace_blobs SET indexed=0');
    }
  }
  if (!db.isTransaction) initialized.add(db);
}

function location(db: DatabaseSync, blob: string, create = false) {
  const root = roots.get(db);
  if (!root || !/^([a-f0-9]{64}\/){3}[a-f0-9]{64}$/.test(blob)) throw Error('会话文件位置无效。');
  let dir = root;
  for (const part of ['', ...blob.split('/').slice(0, 3)]) {
    if (part) dir = join(dir, part);
    if (create && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error('会话文件目录已被替换。');
  }
  return join(root, blob);
}

function write(path: string, bytes: Buffer) {
  const temp = join(dirname(path), '.tmp-' + randomUUID());
  try {
    writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, path);
    if (process.platform !== 'win32') {
      const dir = openSync(dirname(path), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function checkedRead<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'WORKSPACE_DAMAGED' || code === 'WORKSPACE_OFFSET') throw error;
    const reason =
      code === 'ENOENT'
        ? '找不到保存的原件。'
        : code?.startsWith('Z_')
          ? '历史文件无法解压。'
          : error instanceof Error
            ? error.message
            : '无法读取原件。';
    throw Object.assign(new Error(reason, { cause: error }), {
      code: 'WORKSPACE_DAMAGED',
      statusCode: 409,
    });
  }
}
export function readBlob(db: DatabaseSync, blob: string, compressed: boolean) {
  return checkedRead(() => decodeBlob(db, blob, compressed));
}
function decodeBlob(db: DatabaseSync, blob: string, compressed: boolean) {
  const path = location(db, blob) + (compressed ? '.gz' : '.md');
  if (!lstatSync(path).isFile()) throw Error('会话文件已被替换。');
  const raw = readFileSync(path);
  const buffer = compressed ? gunzipSync(raw) : raw;
  if (hash(buffer) !== blob.slice(-64)) throw Error('会话文件内容已变化或损坏，无法核验。');
  return buffer.toString('utf8');
}

export function saveBlob(
  db: DatabaseSync,
  owner: string,
  project: string,
  session: string,
  text: string,
) {
  if (Buffer.from(text).toString('utf8') !== text) throw Error('文件包含不完整字符。');
  const sha = hash(text),
    blob = [owner, project, session].map(hash).concat(sha).join('/');
  const existing = db.prepare('SELECT compressed FROM workspace_blobs WHERE blob=?').get(blob);
  if (existing) {
    readBlob(db, blob, !!existing.compressed);
    return blob;
  }
  const bytes = Buffer.from(text);
  write(location(db, blob, true) + '.md', bytes);
  const result = db
    .prepare('INSERT INTO workspace_blobs(blob,sha,bytes,stored,changed) VALUES (?,?,?,?,?)')
    .run(blob, sha, bytes.length, bytes.length, Date.now());
  if (archiveFtsSupported(db)) {
    db.prepare('INSERT INTO workspace_index(rowid,body) VALUES(?,?)').run(
      result.lastInsertRowid,
      text,
    );
    db.prepare('UPDATE workspace_blobs SET indexed=1 WHERE blob=?').run(blob);
  }
  return blob;
}

// Only explicitly registered objects are unlinked. A shared fork can keep
// a blob alive even after the parent has been removed.
export function purgeWorkspace(db: DatabaseSync, owner: string, session: string) {
  initWorkspace(db);
  atomic(db, () => {
    db.prepare('INSERT OR IGNORE INTO workspace_deleted VALUES(?,?)').run(owner, session);
    db.prepare(
      'INSERT OR IGNORE INTO workspace_trash SELECT blob FROM workspace_versions WHERE owner=? AND session_id=?',
    ).run(owner, session);
    for (const t of [
      'versions',
      'runs',
      'heads',
      'reviews',
      'evidence',
      'operations',
      'streams',
      'preferences',
      'checkpoints',
      'delivery',
    ])
      db.prepare('DELETE FROM workspace_' + t + ' WHERE owner=? AND session_id=?').run(
        owner,
        session,
      );
  });
}

export function collectWorkspaceGarbage(db: DatabaseSync) {
  if (!roots.has(db) || db.isTransaction) return;
  for (const { blob } of db
    .prepare('SELECT blob FROM workspace_trash ORDER BY rowid LIMIT 250')
    .all()) {
    try {
      atomic(db, () => {
        if (!db.prepare('SELECT 1 FROM workspace_versions WHERE blob=? LIMIT 1').get(blob)) {
          let file: string | undefined;
          try {
            file = location(db, String(blob));
            for (const suffix of ['.md', '.gz']) {
              const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
              if (stat && !stat.isFile()) throw Error('回收对象已变化。');
              if (stat) unlinkSync(file + suffix);
            }
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
          }
          if (file) {
            let dir = dirname(file);
            for (let i = 0; i < 3; i++) {
              try {
                rmdirSync(dir);
              } catch {
                break;
              }
              dir = dirname(dir);
            }
          }
          if (archiveFtsSupported(db))
            db.prepare(
              'DELETE FROM workspace_index WHERE rowid=(SELECT rowid FROM workspace_blobs WHERE blob=?)',
            ).run(blob);
          db.prepare('DELETE FROM workspace_chunks WHERE blob=?').run(blob);
          db.prepare('DELETE FROM workspace_blobs WHERE blob=?').run(blob);
        }
        db.prepare('DELETE FROM workspace_trash WHERE blob=?').run(blob);
      });
    } catch {
      // A damaged or locked entry must not starve other sessions.
      db.prepare('INSERT OR REPLACE INTO workspace_trash(blob) VALUES(?)').run(blob);
    }
  }
}

export function checkpointWorkspace(db: DatabaseSync, owner: string, session: string, run: string) {
  initWorkspace(db);
  // Pin/archive are metadata-only edits. Record only exceptions to each
  // immutable version's initial flags, including explicitly unarchived drafts.
  db.prepare(
    `INSERT OR IGNORE INTO workspace_checkpoints(owner,session_id,run_id,seq,flags)
    SELECT ?,?,?,coalesce((SELECT max(seq) FROM workspace_versions WHERE owner=? AND session_id=?),0),
      json_group_array(json_array(h.id,h.version,h.pinned,h.archived))
    FROM workspace_heads h JOIN workspace_versions v USING(owner,session_id,id,version)
    WHERE h.owner=? AND h.session_id=? AND (
      h.pinned<>coalesce(json_extract(v.meta,'$.pinned'),0) OR
      h.archived<>coalesce(json_extract(v.meta,'$.archived'),0))`,
  ).run(owner, session, run, owner, session, owner, session);
}
export function forkWorkspace(
  db: DatabaseSync,
  owner: string,
  project: string,
  parent: string,
  child: string,
  runIds: Set<string>,
  current = false,
) {
  initWorkspace(db);
  atomic(db, () => {
    const runs = JSON.stringify([...runIds]);
    const last = [...runIds].at(-1) ?? '';
    const checkpoint = current
      ? undefined
      : db
          .prepare(
            'SELECT seq,flags FROM workspace_checkpoints WHERE owner=? AND session_id=? AND run_id=?',
          )
          .get(owner, parent, last);
    const cutoff = current ? Number.MAX_SAFE_INTEGER : checkpoint?.seq;
    // A missing checkpoint cannot establish which edits made outside a run
    // were already visible. Only copy versions with an explicit visible run.
    db.prepare(
      `INSERT INTO workspace_versions(owner,project,session_id,id,version,path,kind,run_id,at,blob,meta)
      SELECT owner,project,?,id,version,path,kind,run_id,at,blob,meta FROM workspace_versions
      WHERE owner=? AND project=? AND session_id=? AND seq<=?
        AND ((run_id='' AND ?=1) OR run_id IN (SELECT value FROM json_each(?))) ORDER BY seq`,
    ).run(
      child,
      owner,
      project,
      parent,
      cutoff ?? Number.MAX_SAFE_INTEGER,
      Number(cutoff != null),
      runs,
    );
    db.prepare(
      `INSERT INTO workspace_heads(owner,session_id,id,version,path,pinned,archived)
      SELECT owner,session_id,id,version,path,coalesce(json_extract(meta,'$.pinned'),0),coalesce(json_extract(meta,'$.archived'),0)
      FROM workspace_versions v WHERE owner=? AND session_id=? AND version=(
        SELECT max(version) FROM workspace_versions w WHERE w.owner=v.owner AND w.session_id=v.session_id AND w.id=v.id)`,
    ).run(owner, child);
    if (current) {
      db.prepare(
        `UPDATE workspace_heads AS h SET pinned=p.pinned,archived=p.archived
        FROM workspace_heads p WHERE h.owner=? AND h.session_id=? AND p.owner=h.owner
          AND p.session_id=? AND p.id=h.id AND p.version=h.version`,
      ).run(owner, child, parent);
    } else if (checkpoint) {
      db.prepare(
        `UPDATE workspace_heads AS h SET pinned=json_extract(f.value,'$[2]'),archived=json_extract(f.value,'$[3]')
        FROM json_each(?) f WHERE h.owner=? AND h.session_id=?
          AND h.id=json_extract(f.value,'$[0]') AND h.version=json_extract(f.value,'$[1]')`,
      ).run(checkpoint.flags, owner, child);
    }
    db.prepare(
      `INSERT INTO workspace_reviews(owner,session_id,id,version,run_id,data)
      SELECT owner,?,id,version,run_id,data FROM workspace_reviews r WHERE owner=? AND session_id=?
      AND run_id IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM workspace_versions v WHERE v.owner=r.owner AND v.session_id=? AND v.id=r.id AND v.version=r.version) ORDER BY seq`,
    ).run(child, owner, parent, runs, child);
    db.prepare(
      'INSERT INTO workspace_evidence SELECT owner,?,run_id,ref FROM workspace_evidence WHERE owner=? AND session_id=? AND run_id IN (SELECT value FROM json_each(?))',
    ).run(child, owner, parent, runs);
    db.prepare(
      `INSERT INTO workspace_delivery SELECT owner,?,id,version,run_id,at,NULL,NULL FROM workspace_delivery d
        WHERE owner=? AND session_id=? AND run_id IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM workspace_versions v WHERE v.owner=d.owner AND v.session_id=? AND v.id=d.id AND v.version=d.version)`,
    ).run(child, owner, parent, runs, child);
    // seq is local to each inserted version. Translate every historical
    // checkpoint through its last inherited version, including empty turns.
    // An unqualified fork includes current edits but must not backdate them.
    db.prepare(
      `INSERT INTO workspace_checkpoints(owner,session_id,run_id,seq,flags)
      SELECT cp.owner,?,cp.run_id,coalesce((
        SELECT max(v.seq) FROM workspace_versions v JOIN workspace_versions old
          ON old.owner=v.owner AND old.session_id=cp.session_id AND old.id=v.id AND old.version=v.version
        WHERE v.owner=cp.owner AND v.session_id=? AND old.seq<=cp.seq
      ),0),cp.flags
      FROM workspace_checkpoints cp
      WHERE cp.owner=? AND cp.session_id=? AND cp.run_id IN (SELECT value FROM json_each(?))`,
    ).run(child, child, owner, parent, runs);
  });
}

export function blobPath(db: DatabaseSync, blob: string) {
  return location(db, blob) + '.md';
}

// Independent gzip members permit bounded reads in old reports. Offsets match
// the UTF-16 cursor exposed by file tools. Never split a surrogate pair.
function pack(raw: string) {
  const index: { start: number; end: number; position: number; length: number; sha: string }[] = [];
  const buffers: Buffer[] = [];
  let position = 0;
  for (let start = 0; start < raw.length;) {
    let end = Math.min(raw.length, start + 32768);
    if (/[\ud800-\udbff]/.test(raw.charAt(end - 1))) end--;
    const part = raw.slice(start, end);
    const buffer = gzipSync(part, { level: 4 });
    buffers.push(buffer);
    index.push({ start, end, position, length: buffer.length, sha: hash(part) });
    position += buffer.length;
    start = end;
  }
  return { index, compressed: Buffer.concat(buffers) };
}
export function readPage(
  db: DatabaseSync,
  blob: string,
  cold: boolean,
  offset: number,
  limit: number,
) {
  return checkedRead(() => decodePage(db, blob, cold, offset, limit));
}
function decodePage(db: DatabaseSync, blob: string, cold: boolean, offset: number, limit: number) {
  let total: number, part: string;
  if (!cold) {
    const raw = readBlob(db, blob, false);
    total = raw.length;
    part = raw.slice(offset, offset + limit);
  } else {
    total = Number(db.prepare('SELECT max(end) n FROM workspace_chunks WHERE blob=?').get(blob)?.n);
    if (!total) throw Error('历史分块清单缺失。');
    const blocks = db
      .prepare('SELECT * FROM workspace_chunks WHERE blob=? AND start<? AND end>? ORDER BY start')
      .all(blob, offset + limit, offset);
    const path = location(db, blob) + '.gz';
    if (!lstatSync(path).isFile()) throw Error('历史文件无效。');
    const fd = openSync(path, 'r');
    part = '';
    try {
      for (const row of blocks) {
        const bytes = Buffer.alloc(Number(row.length));
        const n = readSync(fd, bytes, 0, bytes.length, Number(row.position));
        if (n !== bytes.length) throw Error('历史分块不完整。');
        const chunk = gunzipSync(bytes).toString('utf8');
        if (hash(chunk) !== row.sha) throw Error('历史分块校验失败。');
        part += chunk.slice(
          Math.max(0, offset - Number(row.start)),
          offset + limit - Number(row.start),
        );
      }
    } finally {
      closeSync(fd);
    }
    if (offset <= total && part.length !== Math.min(limit, total - offset))
      throw Error('历史分块缺失。');
  }
  if (offset > total || /[\udc00-\udfff]/.test(part.charAt(0)))
    throw Object.assign(Error('请从 0 或返回的 nextOffset 读取。'), {
      code: 'WORKSPACE_OFFSET',
      statusCode: 400,
    });
  if (/[\ud800-\udbff]/.test(part.at(-1) ?? '')) part = part.slice(0, -1);
  return {
    text: part,
    offset,
    totalChars: total,
    nextOffset: offset + part.length < total ? offset + part.length : null,
  };
}

// Sweep only the managed content-addressed tree. The daemon also uses the
// parent directory for ordinary projects, which must never be traversed here.
const lastSweep = new WeakMap<DatabaseSync, number>();
export function reconcileWorkspaceStorage(db: DatabaseSync, clock = Date.now()) {
  const root = roots.get(db);
  if (!root || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || db.isTransaction)
    return;
  const find = db.prepare('SELECT compressed FROM workspace_blobs WHERE blob=?');
  function scan(directory: string, parts: string[]) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (parts.length < 3) {
        if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
          scan(path, [...parts, entry.name]);
        continue;
      }
      if (!entry.isFile()) continue;
      const match = /^([a-f0-9]{64})\.(md|gz)$/.exec(entry.name);
      if (!match && !/^\.tmp-[a-f0-9-]{36}$/.test(entry.name)) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile() || clock - stat.mtimeMs < 3600_000) continue;
      const key = match && [...parts, match[1]].join('/');
      const record = key && find.get(key);
      if (!record) {
        if (
          match &&
          hash(match[2] === 'gz' ? gunzipSync(readFileSync(path)) : readFileSync(path)) !== match[1]
        )
          continue;
        unlinkSync(path);
      } else if (!!record.compressed !== (match![2] === 'gz')) {
        readBlob(db, key!, !!record.compressed);
        unlinkSync(path);
      }
    }
  }
  scan(root, []);
  lastSweep.set(db, clock);
}

export function maintainWorkspaces(
  db: DatabaseSync,
  scope?: { ownerId: string; sessionId: string },
) {
  initWorkspace(db);
  collectWorkspaceGarbage(db);
  if (!scope && Date.now() - (lastSweep.get(db) ?? 0) > 86400_000) reconcileWorkspaceStorage(db);
  if (archiveFtsSupported(db)) {
    const missing = db
      .prepare('SELECT rowid,blob,compressed FROM workspace_blobs WHERE indexed=0 LIMIT 10')
      .all();
    for (const r of missing) {
      const body = readBlob(db, String(r.blob), !!r.compressed);
      atomic(db, () => {
        db.prepare('INSERT INTO workspace_index(rowid,body) VALUES(?,?)').run(r.rowid, body);
        db.prepare('UPDATE workspace_blobs SET indexed=1 WHERE blob=?').run(r.blob);
      });
    }
  }
  const params = scope ? [scope.ownerId, scope.sessionId] : [];
  const rows = db
    .prepare(
      `SELECT b.blob FROM workspace_blobs b WHERE b.compressed=0 AND b.bytes>1024 AND b.changed<=?
      ${scope ? 'AND EXISTS(SELECT 1 FROM workspace_versions WHERE blob=b.blob AND owner=? AND session_id=?)' : ''}
      AND NOT EXISTS(SELECT 1 FROM workspace_versions v JOIN workspace_heads h USING(owner,session_id,id,version)
        WHERE v.blob=b.blob AND (h.pinned=1 OR h.archived=0 AND v.kind NOT IN ('answer','note','partial')
        AND NOT EXISTS(SELECT 1 FROM records r WHERE r.owner=v.owner AND r.kind='session' AND r.id=v.session_id AND json_extract(r.data,'$.archivedAt') IS NOT NULL)))
      ORDER BY b.changed LIMIT 12`,
    )
    .all(Date.now() - (scope ? 0 : 900000), ...params);
  let count = 0;
  for (const { blob } of rows) {
    try {
      const raw = readBlob(db, String(blob), false);
      const { index, compressed } = pack(raw);
      if (compressed.length >= Buffer.byteLength(raw)) {
        db.prepare('UPDATE workspace_blobs SET changed=? WHERE blob=?').run(
          Date.now() + 86_400_000,
          blob,
        );
        continue;
      }
      const path = location(db, String(blob));
      write(path + '.gz', compressed);
      if (readBlob(db, String(blob), true) !== raw) throw Error('历史版本压缩校验失败。');
      const changed = atomic(db, () => {
        if (
          !db
            .prepare(
              'UPDATE workspace_blobs SET stored=?,compressed=1 WHERE blob=? AND compressed=0',
            )
            .run(compressed.length, blob).changes
        )
          return false;
        const add = db.prepare('INSERT INTO workspace_chunks VALUES(?,?,?,?,?,?)');
        for (const c of index) add.run(blob, c.start, c.end, c.position, c.length, c.sha);
        return true;
      });
      if (changed) {
        unlinkSync(path + '.md');
        count++;
      }
    } catch (e) {
      db.prepare('UPDATE workspace_blobs SET changed=? WHERE blob=?').run(
        Date.now() + 3600_000,
        blob,
      );
      if (scope) throw e;
    }
  }
  return count;
}
