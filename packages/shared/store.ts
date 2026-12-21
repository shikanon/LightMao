import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  readRuntimeSessionArchive,
  SESSION_RUNTIME_HISTORY_KIND,
} from './session-runtime-archive.ts';

const jsonField = (path: string) =>
  `CASE WHEN json_valid(data) THEN json_extract(data,'${path}') END`;
export const RECORD_CONTEXT_JSON = Object.freeze({
  id: jsonField('$.id'),
  projectId: jsonField('$.projectId'),
  sessionId: jsonField('$.sessionId'),
  sourceSha256: jsonField('$.sourceSha256'),
  activeRunId: jsonField('$.activeRunId'),
  archivedAt: jsonField('$.archivedAt'),
  parentId: jsonField('$.parentId'),
  revision: jsonField('$.revision'),
  messages: jsonField('$.messages'),
  modelKey: jsonField('$.modelKey'),
  modelRevision: jsonField('$.modelRevision'),
  mode: jsonField('$.mode'),
  sourceHead: jsonField('$.sourceIds[0]'),
  sourceCount: `CASE WHEN json_valid(data) THEN json_array_length(data,'$.sourceIds') END`,
});
export const SESSION_CONTEXT_INDEX = 'records_session_context_v1';
export const MEASUREMENT_CONTEXT_INDEX = 'records_measurement_context_v1';
export const MEMORY_CONTEXT_INDEX = 'records_memory_context_v1';
export const ATTEMPT_CONTEXT_INDEX = 'records_attempt_context_v1';
export const TOOL_CONTEXT_INDEX = 'records_tool_context_v1';
export const TRACE_RECOVERY_INDEX = 'records_trace_recovery_v1';
export const REFERENCE_FRAME_REFERENCE_ID = jsonField('$.manifest.referenceId');
export const GOAL_STRATEGY_REVIEW_INDEX = 'records_goal_strategy_review_v1';
export const GOAL_STRATEGY_CHECKPOINT_INDEX = 'records_goal_strategy_checkpoint_v1';
export const GOAL_STRATEGY_EXECUTION_INDEX = 'records_goal_strategy_execution_v1';
export const GOAL_STRATEGY_JSON = Object.freeze({
  goalId: jsonField('$.goalId'),
  sessionId: RECORD_CONTEXT_JSON.sessionId,
  projectId: RECORD_CONTEXT_JSON.projectId,
  applied: jsonField('$.applied'),
  outcome: jsonField('$.outcome'),
  reviewId: jsonField('$.input.strategyReviewId'),
  checkpointId: jsonField('$.runtime.strategyAttempt.checkpointId'),
  status: jsonField('$.runtime.strategyAttempt.status'),
});
export const GOAL_STRATEGY_EXECUTION_WHERE = `kind='goal-checkpoint' AND (${GOAL_STRATEGY_JSON.checkpointId}=id)=1 AND ${GOAL_STRATEGY_JSON.status} IN ('executed','progress')`;
export const TRACE_RECOVERY_JSON = Object.freeze({
  traceId: jsonField('$.traceId'),
  sequence: jsonField('$.sequence'),
});
export const TOOL_CONTEXT_JSON = Object.freeze({
  projectId: RECORD_CONTEXT_JSON.projectId,
  sessionId: RECORD_CONTEXT_JSON.sessionId,
  runId: jsonField('$.runId'),
  toolCallId: jsonField('$.toolCallId'),
  isError: jsonField('$.isError'),
  state: jsonField('$.state'),
  name: jsonField('$.name'),
  at: jsonField('$.at'),
  summary: jsonField('$.summary'),
});
/** SQLite maintains these projections in the same transaction as the original
 * JSON, including direct SQL, other connections and rollback. Invalid JSON has
 * null fields; receipt readers separately fail closed on its indexed validity. */
export const CONTEXT_READ_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS records_archived_sessions_v1 ON records(${RECORD_CONTEXT_JSON.archivedAt},owner) WHERE kind='session' AND ${RECORD_CONTEXT_JSON.archivedAt} IS NOT NULL;
  CREATE INDEX IF NOT EXISTS records_session_parent_v1 ON records(owner,${RECORD_CONTEXT_JSON.parentId}) WHERE kind='session' AND ${RECORD_CONTEXT_JSON.parentId} IS NOT NULL;
  CREATE INDEX IF NOT EXISTS records_session_links_v1 ON records(owner,${RECORD_CONTEXT_JSON.sessionId}) WHERE kind IN ('board-lane','run','agent-goal');
  CREATE INDEX IF NOT EXISTS records_memory_impact_v1 ON records(owner,${RECORD_CONTEXT_JSON.projectId},json_extract(data,'$.matchKey')) WHERE kind='memory-impact-run-v1';
  CREATE INDEX IF NOT EXISTS ${SESSION_CONTEXT_INDEX} ON records(owner,id,${RECORD_CONTEXT_JSON.id},${RECORD_CONTEXT_JSON.projectId},${RECORD_CONTEXT_JSON.activeRunId},${RECORD_CONTEXT_JSON.revision},${RECORD_CONTEXT_JSON.messages}) WHERE kind='session';
  CREATE INDEX IF NOT EXISTS ${MEASUREMENT_CONTEXT_INDEX} ON records(owner,json_valid(data),${RECORD_CONTEXT_JSON.projectId},${RECORD_CONTEXT_JSON.sessionId},${RECORD_CONTEXT_JSON.modelKey},${RECORD_CONTEXT_JSON.modelRevision}) WHERE kind='conversation-measurement-v3';
  CREATE INDEX IF NOT EXISTS ${MEMORY_CONTEXT_INDEX} ON records(owner,json_valid(data),${RECORD_CONTEXT_JSON.projectId},${RECORD_CONTEXT_JSON.mode},${RECORD_CONTEXT_JSON.sourceHead},${RECORD_CONTEXT_JSON.sourceCount} DESC) WHERE kind='conversation-memory';
  CREATE INDEX IF NOT EXISTS ${ATTEMPT_CONTEXT_INDEX} ON records(kind,owner,json_valid(data),${RECORD_CONTEXT_JSON.projectId},${RECORD_CONTEXT_JSON.sessionId}) WHERE kind IN ('conversation-attempt','conversation-recomposition-attempt');
  CREATE INDEX IF NOT EXISTS ${TOOL_CONTEXT_INDEX} ON records(owner,json_valid(data),${TOOL_CONTEXT_JSON.projectId},${TOOL_CONTEXT_JSON.runId},${TOOL_CONTEXT_JSON.sessionId},id,${TOOL_CONTEXT_JSON.toolCallId},${TOOL_CONTEXT_JSON.isError},${TOOL_CONTEXT_JSON.state},${TOOL_CONTEXT_JSON.name},${TOOL_CONTEXT_JSON.at},${TOOL_CONTEXT_JSON.summary}) WHERE kind='tool-detail';
  CREATE INDEX IF NOT EXISTS ${TRACE_RECOVERY_INDEX} ON records(owner,${TRACE_RECOVERY_JSON.traceId},${TRACE_RECOVERY_JSON.sequence}) WHERE kind='trace-event';
  CREATE INDEX IF NOT EXISTS ${GOAL_STRATEGY_REVIEW_INDEX} ON records(owner,${GOAL_STRATEGY_JSON.goalId},${GOAL_STRATEGY_JSON.applied},${GOAL_STRATEGY_JSON.outcome}) WHERE kind='goal-review-result';
  CREATE INDEX IF NOT EXISTS ${GOAL_STRATEGY_CHECKPOINT_INDEX} ON records(owner,${GOAL_STRATEGY_JSON.goalId},${GOAL_STRATEGY_JSON.sessionId},${GOAL_STRATEGY_JSON.projectId},${GOAL_STRATEGY_JSON.reviewId}) WHERE kind='goal-checkpoint';
  CREATE INDEX IF NOT EXISTS ${GOAL_STRATEGY_EXECUTION_INDEX} ON records(owner,${GOAL_STRATEGY_JSON.goalId},${GOAL_STRATEGY_JSON.sessionId},${GOAL_STRATEGY_JSON.projectId},${GOAL_STRATEGY_JSON.reviewId},(${GOAL_STRATEGY_JSON.checkpointId}=id),${GOAL_STRATEGY_JSON.status}) WHERE kind='goal-checkpoint';
  CREATE INDEX IF NOT EXISTS records_playtest_source_v1 ON records(owner,${RECORD_CONTEXT_JSON.projectId},${RECORD_CONTEXT_JSON.sessionId},${RECORD_CONTEXT_JSON.sourceSha256}) WHERE kind='playtest';
  CREATE INDEX IF NOT EXISTS records_reference_frame_scope_v1 ON records(owner,${RECORD_CONTEXT_JSON.projectId},${REFERENCE_FRAME_REFERENCE_ID}) WHERE kind='reference-derived-asset-grant';`;

/** A small owner-scoped repository. Cloud and local daemon use separate databases. */
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS records_owner ON records(kind,owner);`);
    this.db.exec(CONTEXT_READ_INDEX_SQL);
  }
  get<T>(kind: string, id: string, owner?: string): T | undefined {
    const row = (
      owner === undefined
        ? this.db.prepare('SELECT owner,data FROM records WHERE kind=? AND id=?').get(kind, id)
        : this.db
            .prepare('SELECT owner,data FROM records WHERE kind=? AND id=? AND owner=?')
            .get(kind, id, owner)
    ) as { owner: string; data: string } | undefined;
    return row ? this.decode(kind, id, row) : undefined;
  }
  list<T>(kind: string, owner?: string): T[] {
    const rows = (
      owner === undefined
        ? this.db.prepare('SELECT id,owner,data FROM records WHERE kind=? ORDER BY rowid').all(kind)
        : this.db
            .prepare('SELECT id,owner,data FROM records WHERE kind=? AND owner=? ORDER BY rowid')
            .all(kind, owner)
    ) as { id: string; owner: string; data: string }[];
    return rows.map((row) => this.decode(kind, row.id, row));
  }
  private decode<T>(kind: string, id: string, row: { owner: string; data: string }): T {
    const value = JSON.parse(row.data);
    return kind === SESSION_RUNTIME_HISTORY_KIND
      ? (readRuntimeSessionArchive(this.db, row.owner, id, value) as T)
      : value;
  }
  put<T extends { id: string }>(kind: string, owner: string, value: T): T {
    this.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE records.owner=excluded.owner',
      )
      .run(kind, value.id, owner, JSON.stringify(value));
    return value;
  }
  remove(kind: string, id: string, owner: string) {
    this.db.prepare('DELETE FROM records WHERE kind=? AND id=? AND owner=?').run(kind, id, owner);
  }
  close() {
    this.db.close();
  }
}
