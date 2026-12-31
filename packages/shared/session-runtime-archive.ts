import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import { z } from 'zod';

export const SESSION_RUNTIME_HISTORY_KIND = 'session-runtime-history';
const format = 'chunked-gzip-v1';
const minArchiveBytes = 32 * 1024;
const maxArchiveBytes = 16 * 1024 * 1024;
const minChunkBytes = 8 * 1024;
const maxChunkBytes = 64 * 1024;
const boundaryMask = (1 << 14) - 1;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const keySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  sourceRevision: z.number().int().nonnegative(),
});
const packedSchema = keySchema.extend({
  sourceFormat: z.literal(format),
  sourceSha256: hex,
  sourceBytes: z.number().int().min(minArchiveBytes).max(maxArchiveBytes),
  sourceChunks: z
    .array(hex)
    .min(1)
    .max(Math.ceil(maxArchiveBytes / minChunkBytes) + 1),
});
type ArchiveKey = z.infer<typeof keySchema>;

const historyLocks = `
  CREATE TRIGGER IF NOT EXISTS immutable_session_runtime_history_update
    BEFORE UPDATE ON records WHEN OLD.kind='session-runtime-history'
    BEGIN SELECT RAISE(ABORT,'immutable session runtime history'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_session_runtime_history_delete
    BEFORE DELETE ON records WHEN OLD.kind='session-runtime-history'
      AND EXISTS (SELECT 1 FROM records WHERE kind='session' AND owner=OLD.owner
                  AND id=json_extract(OLD.data,'$.sessionId'))
    BEGIN SELECT RAISE(ABORT,'immutable session runtime history'); END;`;
const chunkSchema = `
  CREATE TABLE IF NOT EXISTS session_runtime_archive_chunks (
    owner TEXT NOT NULL, session_id TEXT NOT NULL, sha256 TEXT NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(owner,session_id,sha256)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS immutable_session_runtime_chunk_update
    BEFORE UPDATE ON session_runtime_archive_chunks
    BEGIN SELECT RAISE(ABORT,'immutable session runtime chunk'); END;
  CREATE TRIGGER IF NOT EXISTS immutable_session_runtime_chunk_delete
    BEFORE DELETE ON session_runtime_archive_chunks
    WHEN EXISTS (SELECT 1 FROM records WHERE kind='session' AND owner=OLD.owner AND id=OLD.session_id)
    BEGIN SELECT RAISE(ABORT,'immutable session runtime chunk'); END;`;

/** The archive remains immutable while its owning session exists. Its
 * chunks are scoped to this exact session, never shared between forks. */
export function purgeRuntimeSessionArchive(db: DatabaseSync, owner: string, sessionId: string) {
  if (!db.isTransaction || db.prepare("SELECT 1 FROM records WHERE kind='session' AND owner=? AND id=?").get(owner, sessionId))
    throw Error('需要在会话删除事务中释放上下文。');
  db.prepare(`DELETE FROM records WHERE kind='session-runtime-history'
              AND owner=? AND json_extract(data,'$.sessionId')=?`).run(owner, sessionId);
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_runtime_archive_chunks'").get())
    db.prepare('DELETE FROM session_runtime_archive_chunks WHERE owner=? AND session_id=?').run(owner, sessionId);
}

// A fixed gear hash lets repeated regions reuse chunks even when a message is
// inserted earlier in the JSON. Chunk hashes and the full source hash are SHA-256.
const gear = (() => {
  let seed = 0x12345678;
  return Uint32Array.from({ length: 256 }, () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  });
})();
function* chunks(bytes: Buffer) {
  let start = 0,
    rolling = 0;
  for (let i = 0; i < bytes.length; i++) {
    rolling = ((rolling << 1) + gear[bytes[i]]) | 0;
    const length = i + 1 - start;
    if (length >= minChunkBytes && ((rolling & boundaryMask) === 0 || length === maxChunkBytes)) {
      yield bytes.subarray(start, i + 1);
      start = i + 1;
      rolling = 0;
    }
  }
  if (start < bytes.length) yield bytes.subarray(start);
}

/** Called inside the same savepoint as the replacement of the live session. */
export function archiveRuntimeSession(db: DatabaseSync, owner: string, key: ArchiveKey) {
  db.exec(historyLocks);
  const row = db
    .prepare(
      `SELECT CASE WHEN length(CAST(data AS BLOB)) BETWEEN ? AND ? THEN data END AS packable
     FROM records WHERE kind='session' AND owner=? AND id=?`,
    )
    .get(minArchiveBytes, maxArchiveBytes, owner, key.sessionId);
  if (!row) throw Error('会话历史来源缺失');
  if (row.packable === null) {
    // Retain support for very small or very large snapshots without forcing
    // compression or copying an oversized JSON value into the JS heap.
    const saved = db
      .prepare(
        `INSERT INTO records(kind,id,owner,data)
       SELECT 'session-runtime-history',?,?,json_object('id',?,'projectId',?,'sessionId',?,'sourceRevision',?,'source',json(data))
       FROM records WHERE kind='session' AND owner=? AND id=?`,
      )
      .run(
        key.id,
        owner,
        key.id,
        key.projectId,
        key.sessionId,
        key.sourceRevision,
        owner,
        key.sessionId,
      );
    if (saved.changes !== 1) throw Error('会话历史保存失败');
    return;
  }

  if (typeof row.packable !== 'string') throw Error('会话历史来源无效');
  const source = Buffer.from(row.packable, 'utf8');
  db.exec(chunkSchema);
  const exists = db.prepare(
    'SELECT 1 FROM session_runtime_archive_chunks WHERE owner=? AND session_id=? AND sha256=?',
  );
  const insert = db.prepare(
    'INSERT INTO session_runtime_archive_chunks(owner,session_id,sha256,data) VALUES(?,?,?,?)',
  );
  const sourceChunks: string[] = [];
  for (const part of chunks(source)) {
    const sha = sha256(part);
    if (!exists.get(owner, key.sessionId, sha))
      insert.run(owner, key.sessionId, sha, gzipSync(part, { level: 1 }));
    sourceChunks.push(sha);
  }
  const value = {
    ...key,
    sourceFormat: format,
    sourceSha256: sha256(source),
    sourceBytes: source.length,
    sourceChunks,
  };
  db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)').run(
    SESSION_RUNTIME_HISTORY_KIND,
    key.id,
    owner,
    JSON.stringify(value),
  );
}

/** Preserve the original Store read shape for both archival layouts. */
export function readRuntimeSessionArchive(
  db: DatabaseSync,
  owner: string,
  id: string,
  value: unknown,
) {
  if (!value || typeof value !== 'object' || !('sourceFormat' in value)) return value;
  try {
    const {
      sourceChunks,
      sourceBytes,
      sourceSha256,
      sourceFormat: _,
      ...key
    } = packedSchema.parse(value);
    if (key.id !== id) throw Error();
    const select = db.prepare(
      'SELECT data FROM session_runtime_archive_chunks WHERE owner=? AND session_id=? AND sha256=?',
    );
    const bytes = Buffer.allocUnsafe(sourceBytes);
    let offset = 0;
    for (const sha of sourceChunks) {
      const packed = select.get(owner, key.sessionId, sha)?.data;
      if (!(packed instanceof Uint8Array) || offset >= bytes.length) throw Error();
      const part = gunzipSync(packed, {
        maxOutputLength: Math.min(maxChunkBytes, bytes.length - offset),
      });
      if (!part.length || sha256(part) !== sha) throw Error();
      offset += part.copy(bytes, offset);
    }
    if (offset !== bytes.length || sha256(bytes) !== sourceSha256) throw Error();
    const source = JSON.parse(bytes.toString('utf8'));
    if (
      source.id !== key.sessionId ||
      source.projectId !== key.projectId ||
      (source.revision ?? 0) !== key.sourceRevision
    )
      throw Error();
    return { ...key, source };
  } catch {
    throw Object.assign(Error('会话历史内容无法核验，原始记录已保留'), { statusCode: 409 });
  }
}
