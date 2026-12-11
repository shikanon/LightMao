import type { DatabaseSync } from 'node:sqlite';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { bindSubagentMemory, SubagentMemoryService } from './subagent-memory.ts';

/** Only mutable, redundant transcript mirrors qualify. The stream, immutable
 * chunks, head, projections and every referenced ID remain unchanged. */
export function compactMemoryMirrors(db: DatabaseSync, apply = false) {
  const select = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?');
  const reader = {
    get<T>(kind: string, id: string, owner?: string): T | undefined {
      const data = select.get(kind, id, owner ?? '')?.data;
      return typeof data === 'string' ? JSON.parse(data) : undefined;
    },
  };
  const keys = db
    .prepare(
      `SELECT id,owner FROM records WHERE kind='subagent-transcript'
    AND length(CAST(data AS BLOB)) BETWEEN 32768 AND 67109888 AND json_type(data,'$.messages')='array'`,
    )
    .all();
  let eligible = 0,
    skipped = 0,
    logicalBytes = 0;
  for (const k of keys) {
    const owner = String(k.owner),
      id = String(k.id);
    if (apply) db.exec('BEGIN IMMEDIATE');
    try {
      const task = reader.get<SubAgentTask>('subagent-task', id, owner),
        original = select.get('subagent-transcript', id, owner)?.data;
      if (
        !task?.memory ||
        ['queued', 'running'].includes(task.status) ||
        typeof original !== 'string'
      ) {
        skipped++;
        continue;
      }
      const binding = bindSubagentMemory(owner, task, { actorId: task.agentId });
      const cp = SubagentMemoryService.authenticateCheckpoint(
        reader,
        binding,
        task.memory.checkpointId,
      );
      const raw = SubagentMemoryService.authenticateTranscript(reader, binding, cp);
      // Reconstruct and compare the exact Store.put representation. Extra
      // properties, a differing SDK transcript or any missing chunk veto GC.
      if (original !== JSON.stringify({ id, messages: JSON.parse(raw.toString('utf8')) })) {
        skipped++;
        continue;
      }
      const next = JSON.stringify({ id, format: 'checkpoint-array-v1', ref: cp.id });
      if (apply)
        db.prepare(
          "UPDATE records SET data=? WHERE kind='subagent-transcript' AND id=? AND owner=?",
        ).run(next, id, owner);
      eligible++;
      logicalBytes += Buffer.byteLength(original) - Buffer.byteLength(next);
    } catch (e) {
      if (apply) {
        db.exec('ROLLBACK');
        throw e;
      }
      skipped++;
    } finally {
      if (apply && db.isTransaction) db.exec('COMMIT');
    }
  }
  return { apply, eligible, skipped, logicalBytes };
}
