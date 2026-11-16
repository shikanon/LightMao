import { getCurrentSystemMessage, getCurrentTools } from '@earendil-works/pi-ai';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Store } from '../../packages/shared/store.ts';
import type { Session } from '../../packages/shared/types.ts';
import { archiveRuntimeSession } from '../../packages/shared/session-runtime-archive.ts';

export const RUNTIME_SESSION_METADATA_SQL =
  "SELECT json_remove(data,'$.transcript') AS metadata,json_type(data,'$.transcript') AS transcriptType,json_array_length(data,'$.transcript') AS transcriptCount FROM records WHERE kind='session' AND owner=? AND id=?";
export const RUNTIME_SESSION_MESSAGES_SQL =
  "SELECT m.value AS message FROM records r,json_each(r.data,'$.transcript') m WHERE r.kind='session' AND r.owner=? AND r.id=? ORDER BY CAST(m.key AS INTEGER)";

interface RuntimeSource {
  owner: string;
  id: string;
  projectId: string;
  storedRevision: number;
  storedCount: number;
  hashes: string[];
}
const runtimeSources = new WeakMap<Session, RuntimeSource>();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Preserve the SDK's effective system policy/tools, conversation entries,
 * tool pairs and reasoning. Historical system deltas are
 * folded while streaming out of SQLite instead of decoding all old policies.
 * This is a runtime projection; the reader never writes the record. */
export function runtimeSession(
  store: Pick<Store, 'db'>,
  owner: string,
  id: string,
): Session | undefined {
  const row = store.db.prepare(RUNTIME_SESSION_METADATA_SQL).get(owner, id);
  if (!row) return undefined;
  if (row.transcriptType !== 'array' || typeof row.metadata !== 'string')
    throw Object.assign(Error('会话运行上下文格式无效，原始记录已保留'), { statusCode: 409 });
  const metadata = JSON.parse(row.metadata) as Omit<Session, 'transcript'>;
  if (metadata.id !== id || typeof metadata.projectId !== 'string')
    throw Object.assign(Error('会话运行身份不一致，原始记录已保留'), { statusCode: 409 });
  let system: ReturnType<typeof getCurrentSystemMessage>;
  const transcript: AgentMessage[] = [];
  for (const entry of store.db.prepare(RUNTIME_SESSION_MESSAGES_SQL).iterate(owner, id)) {
    if (typeof entry.message !== 'string')
      throw Object.assign(Error('会话运行消息无法读取，原始记录已保留'), { statusCode: 409 });
    const message = JSON.parse(entry.message) as AgentMessage;
    if (message?.role !== 'system') {
      transcript.push(message);
      continue;
    }
    const pair: AgentMessage[] = system ? [system, message] : [message];
    const head = getCurrentSystemMessage(pair)!;
    system = { ...head, toolsAdded: getCurrentTools(pair), toolsRemoved: undefined };
  }
  const result = {
    ...metadata,
    transcript: system ? [system, ...transcript] : transcript,
  } as Session;
  runtimeSources.set(result, {
    owner,
    id: result.id,
    projectId: result.projectId,
    storedRevision: result.revision || 0,
    storedCount: Number(row.transcriptCount),
    hashes: result.transcript.map(digest),
  });
  return result;
}

/** Append normal turns to the untouched original transcript in SQLite, without
 * bringing its historical system payloads back into JS. Intentional context
 * replacement first archives the exact prior record in the same transaction. */
export function persistRuntimeSession(store: Store, owner: string, session: Session): Session {
  const source = runtimeSources.get(session);
  if (!source) return store.put('session', owner, session);
  if (source.owner !== owner || source.id !== session.id || source.projectId !== session.projectId)
    throw Object.assign(Error('会话运行身份不一致'), { statusCode: 409 });
  const hashes = session.transcript.map(digest);
  const appendOnly =
    hashes.length >= source.hashes.length && source.hashes.every((hash, i) => hashes[i] === hash);
  const savepoint = 'runtime_session_' + randomUUID().replaceAll('-', '');
  store.db.exec('SAVEPOINT ' + savepoint);
  let storedCount = source.storedCount;
  try {
    const current = store.db
      .prepare(
        "SELECT coalesce(json_extract(data,'$.revision'),0) AS revision,json_array_length(data,'$.transcript') AS count FROM records WHERE kind='session' AND owner=? AND id=?",
      )
      .get(owner, session.id);
    if (
      !current ||
      current.revision !== source.storedRevision ||
      current.count !== source.storedCount
    )
      throw Object.assign(Error('会话已变化，未覆盖原始上下文，请重新读取'), { statusCode: 409 });
    if (appendOnly) {
      const { transcript: _transcript, ...metadata } = session;
      const added = session.transcript.slice(source.hashes.length);
      // json_insert with thousands of bound arguments is unnecessary here: join
      // the two complete arrays inside SQLite, then validate the result as JSON.
      const result = store.db
        .prepare(
          "UPDATE records SET data=json_set(json(?),'$.transcript',json(substr(json_extract(data,'$.transcript'),1,length(json_extract(data,'$.transcript'))-1)||?||substr(?,2))) WHERE kind='session' AND owner=? AND id=?",
        )
        .run(
          JSON.stringify(metadata),
          storedCount && added.length ? ',' : '',
          JSON.stringify(added),
          owner,
          session.id,
        );
      if (result.changes !== 1) throw Error('会话追加保存失败');
      storedCount += added.length;
    } else {
      archiveRuntimeSession(store.db, owner, {
        id: randomUUID(),
        projectId: session.projectId,
        sessionId: session.id,
        sourceRevision: source.storedRevision,
      });
      store.put('session', owner, session);
      storedCount = session.transcript.length;
    }
    store.db.exec('RELEASE ' + savepoint);
  } catch (error) {
    store.db.exec('ROLLBACK TO ' + savepoint);
    store.db.exec('RELEASE ' + savepoint);
    throw error;
  }
  runtimeSources.set(session, {
    owner,
    id: session.id,
    projectId: session.projectId,
    storedRevision: session.revision || 0,
    storedCount,
    hashes,
  });
  return session;
}
