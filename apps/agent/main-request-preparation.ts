import { goalDigest } from './long-horizon.ts';

export type MainPreparationStage = 'context' | 'playtest-observation' | 'source-deliveries' | 'source-external' |
  'intake' | 'disposition' | 'integration' | 'asset' | 'execution';
export interface MainPreparationRecord {
  stage: MainPreparationStage;
  family?: 'integration' | 'asset' | 'execution' | 'disposition';
  status: 'ready' | 'reused' | 'absent' | 'blocked' | 'unavailable';
  reasons: string[];
  /** Host identifiers, hashes and counts only; never source, credentials or model prose. */
  facts: Record<string, string | number | boolean | undefined>;
}
export interface MainPreparationSnapshot {
  protocol: 'lightmao-main-preparation-v1';
  runId: string;
  records: MainPreparationRecord[];
  executesTool: false;
  grantsAcceptance: false;
  progressGranted: false;
  sha256: string;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}
export function preparationRecord(stage: MainPreparationStage, status: MainPreparationRecord['status'],
  reasons: string[] = [], facts: MainPreparationRecord['facts'] = {},
  family?: MainPreparationRecord['family']): MainPreparationRecord {
  return { stage, family, status, reasons: [...new Set(reasons)], facts: { ...facts } };
}
/** Diagnostic snapshot only. Current authority is always checked separately. */
export function mainPreparationSnapshot(runId: string, records: readonly MainPreparationRecord[]): MainPreparationSnapshot {
  const body = JSON.parse(JSON.stringify({ protocol: 'lightmao-main-preparation-v1' as const, runId, records: [...records],
    executesTool: false as const, grantsAcceptance: false as const, progressGranted: false as const }));
  return freeze({ ...body, sha256: goalDigest(body) });
}
export function verifyMainPreparation(snapshot: MainPreparationSnapshot, runId: string) {
  const { sha256, ...body } = snapshot;
  if (snapshot.runId !== runId || goalDigest(body) !== sha256)
    throw Error('请求准备快照身份或哈希不匹配');
}
export function absentPreparationReasons(snapshot: MainPreparationSnapshot | undefined,
  family: NonNullable<MainPreparationRecord['family']>) {
  const relevant = snapshot?.records.filter(r => r.family === family &&
    !['ready', 'reused'].includes(r.status));
  return relevant?.flatMap(r => r.reasons.map(reason => `${r.stage}:${reason}`)) ?? [];
}
