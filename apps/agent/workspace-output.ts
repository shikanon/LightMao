import { randomUUID } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import { SessionWorkspace } from './session-workspace.ts';
import { atomic, hash } from './workspace-storage.ts';

// Deltas are independent rows. Rewriting the entire response for each streamed
// token results in quadratic I/O for long reports. Never journal hidden reasoning.
export class WorkspaceOutput {
  private part = randomUUID();
  private pending = false;
  private enabled: boolean;
  constructor(private files: SessionWorkspace) {
    this.enabled = files.autoSave;
  }
  append(delta: string) {
    if (!this.enabled || !delta) return;
    const { ownerId, projectId, sessionId, runId } = this.files.scope;
    const saved = this.files.db
      .prepare(
        `INSERT INTO workspace_streams SELECT ?,?,?,?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM workspace_deleted WHERE owner=? AND session_id=?)`,
      )
      .run(ownerId, projectId, sessionId, runId!, this.part, delta, ownerId, sessionId);
    if (saved.changes) this.pending = true;
  }
  interrupt() {
    if (this.pending) this.end('');
  }
  end(partial?: string) {
    if (!this.enabled) return;
    const { ownerId, sessionId, runId } = this.files.scope;
    const keys = [ownerId, sessionId, runId!, this.part];
    atomic(this.files.db, () => {
      if (partial !== undefined) {
        const body =
          partial ||
          String(
            this.files.db
              .prepare(
                `SELECT group_concat(body,'' ORDER BY rowid) body
          FROM workspace_streams WHERE owner=? AND session_id=? AND run_id=? AND part=?`,
              )
              .get(...keys)?.body ?? '',
          );
        if (body.trim()) this.files.capture('partial', '未写完/' + this.part + '.md', body);
      }
      this.files.db
        .prepare(
          'DELETE FROM workspace_streams WHERE owner=? AND session_id=? AND run_id=? AND part=?',
        )
        .run(...keys);
    });
    this.pending = false;
    this.part = randomUUID();
  }
}
export function recoverOutputs(store: Store, dataDir: string) {
  const db = store.db;
  let pending = 0;
  for (const row of db
    .prepare(
      `SELECT owner,project,session_id,run_id,part,group_concat(body,'' ORDER BY rowid) body
    FROM workspace_streams GROUP BY owner,project,session_id,run_id,part`,
    )
    .all()) {
    const keys = [row.owner, row.session_id, row.run_id, row.part];
    try {
      atomic(db, () => {
        const session = db
          .prepare(
            `SELECT json_extract(data,'$.archivedAt') archived FROM records
          WHERE kind='session' AND owner=? AND id=? AND json_extract(data,'$.projectId')=?`,
          )
          .get(row.owner, row.session_id, row.project);
        if (session?.archived) {
          pending++;
          return;
        }
        if (row.body && session) {
          const files = new SessionWorkspace(store, dataDir, {
            ownerId: String(row.owner),
            projectId: String(row.project),
            sessionId: String(row.session_id),
            runId: String(row.run_id),
          });
          const complete =
            db.prepare(`SELECT 1 FROM workspace_versions v JOIN workspace_blobs b ON b.blob=v.blob
            WHERE v.owner=? AND v.session_id=? AND v.run_id=? AND b.sha=? LIMIT 1`);
          if (!complete.get(row.owner, row.session_id, row.run_id, hash(String(row.body))))
            files.capture('partial', '未写完/' + String(row.part) + '.md', String(row.body));
        }
        db.prepare(
          'DELETE FROM workspace_streams WHERE owner=? AND session_id=? AND run_id=? AND part=?',
        ).run(...keys);
      });
    } catch {
      // Keep this stream for another recovery attempt without blocking startup.
      pending++;
    }
  }
  return pending;
}
