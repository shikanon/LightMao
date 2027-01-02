import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha } from './memory-evidence.ts';

export type Completion = {
  id: string;
  stamp: string;
  session?: string;
  // Session titles and later turns do not change this work item's identity.
  run?: string;
  goal?: string;
};

// One identity per delivered run, or per accepted Goal contract. Session
// titles, pinning, review rounds and file rescans cannot create a completion.
export function projectCompletions(
  store: Store,
  owner: string,
  project: string,
  since: number,
): Completion[] {
  const rows = store.db
    .prepare(
      `
    WITH sessions AS MATERIALIZED (
      SELECT id, json_extract(data,'$.updatedAt') stamp, json_extract(data,'$.workMode') mode, json_extract(data,'$.status') status
      FROM records WHERE owner=? AND kind='session' AND json_extract(data,'$.projectId')=?
        AND json_extract(data,'$.parentId') IS NULL AND json_extract(data,'$.archivedAt') IS NULL
        AND json_extract(data,'$.forkPoint') IS NULL AND json_extract(data,'$.activeRunId') IS NULL AND json_extract(data,'$.status') IN ('completed','failed','interrupted')
    ), runs AS MATERIALIZED (
      SELECT id,json_extract(data,'$.sessionId') session,json_extract(data,'$.endedAt') stamp,
        json_extract(data,'$.goalId') goal,json_extract(data,'$.status') status,
        json_extract(data,'$.delivery') delivery,json_extract(data,'$.stopReason') stop
      FROM records WHERE owner=? AND kind='run' AND json_extract(data,'$.projectId')=?
    ), goals AS MATERIALIZED (
      SELECT id,json_extract(data,'$.sessionId') session,
        coalesce(json_extract(data,'$.completion.at'),json_extract(data,'$.updatedAt')) stamp,
        json_extract(data,'$.completion.contractHash') acceptedContract,
        json_extract(data,'$.contractHash') contract,json_extract(data,'$.status') status
      FROM records WHERE owner=? AND kind='agent-goal' AND json_extract(data,'$.projectId')=?
    )
    SELECT 'run' type, r.id, r.session, r.stamp, NULL contract FROM runs r JOIN sessions s ON s.id=r.session
      WHERE r.status='completed' AND r.goal IS NULL AND r.delivery IS NULL AND r.stop IS NULL AND s.mode IS NOT 'goal'
    UNION ALL
    SELECT 'goal',g.id,g.session,g.stamp,g.contract FROM goals g JOIN sessions s ON s.id=g.session
      WHERE g.status='completed' AND (g.acceptedContract IS NULL OR g.acceptedContract=g.contract)
    UNION ALL
    SELECT 'session',s.id,s.id,s.stamp,NULL FROM sessions s WHERE ?=0 AND s.status='completed' AND s.mode IS NOT 'goal'
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.session=s.id)
      AND NOT EXISTS (SELECT 1 FROM goals g WHERE g.session=s.id)
  `,
    )
    .all(owner, project, owner, project, owner, project, since) as {
    type: string;
    id: string;
    session: string;
    stamp: string;
    contract?: string;
  }[];
  return rows
    .filter((r) => Date.parse(r.stamp) >= since)
    .map((r) => ({
      id: memoryContentSha(JSON.stringify([r.type, r.id, r.session, r.contract])),
      session: r.session,
      stamp: r.stamp,
      ...(r.type === 'run' && { run: r.id }),
      ...(r.type === 'goal' && { goal: r.id }),
    }));
}
