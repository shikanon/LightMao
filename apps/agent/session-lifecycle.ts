import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { purgeRuntimeSessionArchive } from '../../packages/shared/session-runtime-archive.ts';

const attachmentTrash = 'session-attachment-trash-v1';
const attachmentCursor = new WeakMap<DatabaseSync, number>();

// Project attachments have their own identity. A copied message, board card,
// transferred snapshot or another consumer can outlive the original message.
// Retire only the managed snapshot, never a path from the user or a message.
function retireAttachments(db: DatabaseSync, owner: string, session: string) {
  // Most sessions have no attachments. Avoid scanning every other message
  // for retained references unless this session actually has a candidate.
  if (
    !db
      .prepare(
        `SELECT 1 FROM records s CROSS JOIN json_each(s.data,'$.messages') m
    WHERE s.kind='session' AND s.owner=? AND s.id=? AND json_array_length(m.value,'$.assetIds')>0 LIMIT 1`,
      )
      .get(owner, session)
  )
    return;
  db.prepare(
    `WITH candidates AS MATERIALIZED (
      SELECT DISTINCT a.value AS id, json_extract(s.data,'$.projectId') AS project
      FROM records s CROSS JOIN json_each(s.data,'$.messages') m
      CROSS JOIN json_each(m.value,'$.assetIds') a
      WHERE s.kind='session' AND s.owner=? AND s.id=?
    ), retained AS MATERIALIZED (
      SELECT a.value AS id
      FROM records s CROSS JOIN json_each(s.data,'$.messages') m
      CROSS JOIN json_each(m.value,'$.assetIds') a
      WHERE s.kind='session' AND s.owner=? AND s.id<>?
      UNION
      SELECT a.value FROM records b CROSS JOIN json_each(b.data,'$.tasks') t
        CROSS JOIN json_each(t.value,'$.assetIds') a WHERE b.kind='board-lane' AND b.owner=?
      UNION
      SELECT a.value FROM records r CROSS JOIN json_each(r.data,'$.assetIds') a
      WHERE r.kind IN ('run','agent-plan','schedule','subagent-task') AND r.owner=?
        AND json_extract(r.data,'$.sessionId') IS NOT ?
    )
    UPDATE records SET kind=?
    WHERE kind='conversation-local-attachment' AND owner=?
      AND id IN (SELECT id FROM candidates EXCEPT SELECT id FROM retained)
      AND id=json_extract(data,'$.asset.id') AND id=json_extract(data,'$.id')
      AND json_extract(data,'$.asset.projectId')=(SELECT project FROM candidates LIMIT 1)
      AND json_extract(data,'$.retained')=1 AND json_extract(data,'$.transfer') IS NULL`,
  ).run(owner, session, owner, session, owner, owner, session, attachmentTrash, owner);
}

// Session-context messages are deduplicated within each owner/project. Only
// reclaim entries reached by the deleted checkpoints and no surviving ones.
function retireCheckpoints(db: DatabaseSync, owner: string, session: string) {
  if (
    !db
      .prepare(
        `SELECT 1 FROM records WHERE kind='session-checkpoint' AND owner=?
    AND json_extract(data,'$.sessionId')=? AND json_array_length(data,'$.refs')>0 LIMIT 1`,
      )
      .get(owner, session)
  )
    return;
  db.prepare(
    `WITH obsolete AS MATERIALIZED (
      SELECT refs.value FROM records c CROSS JOIN json_each(c.data,'$.refs') refs
      WHERE c.kind='session-checkpoint' AND c.owner=? AND json_extract(c.data,'$.sessionId')=?
      EXCEPT
      SELECT refs.value FROM records c CROSS JOIN json_each(c.data,'$.refs') refs
      WHERE c.kind='session-checkpoint' AND c.owner=? AND json_extract(c.data,'$.sessionId') IS NOT ?
    )
    DELETE FROM records WHERE kind='session-context' AND owner=? AND id IN (SELECT value FROM obsolete)`,
  ).run(owner, session, owner, session, owner);
}

// Preserve the immutable trace audit chain, but release private request and
// response bodies. A trace payload gets a fresh ID for each appended event.
function retireTraces(db: DatabaseSync, owner: string, session: string) {
  if (
    !db
      .prepare(
        `SELECT 1 FROM records WHERE kind='trace-head' AND owner=?
    AND json_extract(data,'$.sessionId')=? LIMIT 1`,
      )
      .get(owner, session)
  )
    return;
  const rows = db
    .prepare(
      `DELETE FROM records WHERE kind='trace-payload' AND owner=? AND id IN (
      SELECT json_extract(e.data,'$.payloadRef') FROM records e JOIN records h
        ON h.kind='trace-head' AND h.owner=e.owner AND h.id=json_extract(e.data,'$.traceId')
      WHERE e.kind='trace-event' AND e.owner=? AND json_extract(h.data,'$.sessionId')=?
    ) RETURNING CASE WHEN instr(data,'$media')>0 THEN json_extract(data,'$.text') END AS body`,
    )
    .all(owner, owner, session);
  const media = new Set<string>();
  const refs = db.prepare("SELECT value FROM json_tree(?) WHERE key='$media' AND type='text'");
  for (const row of rows) {
    if (typeof row.body !== 'string') continue;
    for (const ref of refs.iterate(row.body)) media.add(String(ref.value));
  }
  if (media.size) {
    // Media can be shared across events and chats in the account.
    db.prepare(
      `DELETE FROM records WHERE kind='trace-blob' AND owner=? AND id IN (
        SELECT value FROM json_each(?) EXCEPT
        SELECT m.value FROM records p CROSS JOIN json_tree(json_extract(p.data,'$.text')) m
        WHERE p.kind='trace-payload' AND p.owner=? AND instr(p.data,'$media')>0 AND m.key='$media'
      )`,
    ).run(owner, JSON.stringify([...media]), owner);
  }
}

export function purgeSessionState(db: DatabaseSync, owner: string, session: string) {
  if (!db.isTransaction) throw Error('需要在会话删除事务中释放状态。');
  retireAttachments(db, owner, session);
  retireCheckpoints(db, owner, session);
  retireTraces(db, owner, session);
  db.prepare(
    `WITH runs AS MATERIALIZED (
      SELECT id FROM records WHERE kind='run' AND owner=? AND json_extract(data,'$.sessionId')=?
    ) DELETE FROM records WHERE owner=? AND (
      (kind='sequence' AND id IN (SELECT id FROM runs)) OR
      (kind IN ('event','plan-execution') AND json_extract(data,'$.runId') IN (SELECT id FROM runs))
    )`,
  ).run(owner, session, owner);
  // Whitelist session-owned state. Project memory, exported files, external
  // operations and independent immutable audit records are not owned here.
  db.prepare(
    `DELETE FROM records WHERE owner=? AND kind IN (
      'agent-plan','agent-goal','plan-execution','run','session-checkpoint','session-fork-operation',
      'conversation-attempt','conversation-recomposition-attempt','conversation-memory',
      'conversation-item-dispute','conversation-work','operation-lineage-v1','operation-failure-v1',
      'trace-head'
    ) AND json_extract(data,'$.sessionId')=?`,
  ).run(owner, session);
  db.prepare(
    `DELETE FROM records WHERE owner=? AND id=?
              AND kind IN ('act-continuation-v1','board-checkout')`,
  ).run(owner, session);
  const removed = db
    .prepare("DELETE FROM records WHERE kind='session' AND owner=? AND id=?")
    .run(owner, session);
  if (removed.changes !== 1) throw Error('会话未删除，保留相关工作记录。');
  purgeRuntimeSessionArchive(db, owner, session);
}

/** A transaction retires the attachment identity. The subsequent, repeatable
 * filesystem pass must only unlink a validated private snapshot. */
export function collectSessionAttachments(db: DatabaseSync) {
  const database = db.location();
  if (!database || db.isTransaction) return;
  const parent = join(dirname(database), 'conversation-files');
  // Corrupt or locked entries at the front must not starve later batches.
  const rows = db
    .prepare(
      `SELECT rowid AS cursor, id, owner, json_extract(data,'$.asset.size') AS bytes
    FROM records WHERE kind=? AND rowid>? ORDER BY rowid LIMIT 250`,
    )
    .all(attachmentTrash, attachmentCursor.get(db) ?? 0);
  attachmentCursor.set(db, rows.length === 250 ? Number(rows.at(-1)!.cursor) : 0);
  for (const row of rows) {
    if (typeof row.id !== 'string' || !z.uuid().safeParse(row.id).success) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      const entry = db
        .prepare(
          `SELECT 1 FROM records WHERE kind=? AND id=? AND owner=? AND NOT EXISTS (
        SELECT 1 FROM records WHERE kind='conversation-local-attachment' AND id=?
      )`,
        )
        .get(attachmentTrash, row.id, row.owner, row.id);
      if (!entry) {
        db.exec('ROLLBACK');
        continue;
      }
      const base = lstatSync(parent, { throwIfNoEntry: false });
      if (base && !base.isDirectory()) throw Error('附件根目录已变化。');
      const root = join(parent, row.id);
      const directory = lstatSync(root, { throwIfNoEntry: false });
      if (directory) {
        if (!directory.isDirectory()) throw Error('附件目录已变化。');
        const files = readdirSync(root);
        if (files.length) {
          if (files.length !== 1 || files[0] !== 'snapshot') throw Error('附件目录中有其他文件。');
          const path = join(root, 'snapshot');
          const file = lstatSync(path);
          if (!file.isFile() || file.size !== row.bytes) throw Error('附件快照已变化。');
          unlinkSync(path);
        }
        rmdirSync(root);
      }
      db.prepare('DELETE FROM records WHERE kind=? AND owner=? AND id=?').run(
        attachmentTrash,
        row.owner,
        row.id,
      );
      db.exec('COMMIT');
    } catch {
      if (db.isTransaction) db.exec('ROLLBACK');
      // Preserve the tombstone for a future retry, including after restart.
    }
  }
}
