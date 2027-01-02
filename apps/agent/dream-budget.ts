import type { Store } from '../../packages/shared/store.ts';
import type { Account } from './personal/account.ts';
import { memoryContentSha } from './memory-evidence.ts';

export type DreamInterval = 0 | 3 | 24;
export const hour = 3_600_000;
export const personalScope = 'personal';

export const kind = 'memory-idle-dream';
export type Budget = {
  id: string;
  projectId: string;
  dailyRuns: number;
  intervalHours?: DreamInterval;
  since?: number;
  nextAt?: number;
  reviewNotes?: boolean;
  lastKind?: 'history' | 'notes' | 'personal';
  lastVisit?: number;
  lastScan?: number;
  day: string;
  runs: number;
  calls: number;
  tokens: number;
  unknown: number;
  lastAt?: number;
  lastResult?: 'ok' | 'failed' | 'running';
  lastFindings?: number;
  lastRejected?: number;
  lease?: string;
};
export function read(store: Store, owner: string, projectId: string): Budget {
  const id = memoryContentSha(JSON.stringify([kind, owner, projectId]));
  const saved = store.get<Budget>(kind, id, owner);
  const day = new Date().toISOString().slice(0, 10);
  if (saved?.day === day) return saved;
  return {
    ...saved,
    id,
    projectId,
    day,
    lease: undefined,
    lastResult: saved?.lease ? 'failed' : saved?.lastResult,
    dailyRuns: saved?.dailyRuns ?? 0,
    runs: 0,
    calls: 0,
    tokens: 0,
    unknown: 0,
  };
}
// Serialize the short read-modify-write sections across desktop processes.
// Never hold a transaction while a provider or filesystem request is pending.
export function atomic<T>(store: Store, operation: () => T): T {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    store.db.exec('COMMIT');
    return result;
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
}
export function idleBudget(
  store: Store,
  owner: string,
  project: string,
  dailyRuns?: number,
  reviewNotes?: boolean,
  intervalHours?: DreamInterval,
) {
  if (intervalHours !== undefined) {
    if (![0, 3, 24].includes(intervalHours)) throw Error('无效的复盘周期');
    dailyRuns = intervalHours ? 24 / intervalHours : 0;
  }
  const current =
    dailyRuns === undefined
      ? read(store, owner, project)
      : atomic(store, () => {
          const current = read(store, owner, project);
          if (
            !Number.isInteger(dailyRuns) ||
            dailyRuns < 0 ||
            dailyRuns > (intervalHours === 3 ? 8 : 3)
          )
            throw Error('无效的复盘预算');
          const notes = dailyRuns > 0 && (reviewNotes ?? current.reviewNotes ?? false);
          const changed = current.intervalHours !== intervalHours;
          const revoke = (!!current.reviewNotes && !notes) || changed;
          if (changed || !current.dailyRuns) {
            current.intervalHours = intervalHours;
            current.nextAt = intervalHours ? Date.now() + intervalHours * hour : undefined;
            if (!current.dailyRuns || current.since === undefined) current.since = Date.now();
          }
          current.dailyRuns = dailyRuns;
          current.reviewNotes = notes;
          if ((!dailyRuns || revoke) && current.lease) {
            delete current.lease;
            current.lastResult = 'failed';
          }
          store.put(kind, owner, current);
          return current;
        });
  const { day, runs, calls, tokens, unknown, lastAt, lastResult, lastFindings, lastRejected } =
    current;
  return {
    day,
    runs,
    calls,
    tokens,
    unknown,
    intervalHours: current.intervalHours ?? (current.dailyRuns ? 24 : 0),
    nextAt: current.nextAt,
    since: current.since,
    dailyRuns: current.dailyRuns,
    reviewNotes: !!current.reviewNotes,
    lastKind: current.lastKind,
    lastAt,
    lastResult,
    lastFindings,
    lastRejected,
  };
}

// Compatibility for pre-interval clients only. Never touches an interval schedule.
export function nextIdleProject(store: Store, owner: string) {
  return atomic(store, () => {
    const now = Date.now();
    const all = store
      .list<Budget>(kind, owner)
      .filter((b) => b.dailyRuns > 0 && b.intervalHours === undefined);
    if (all.some((b) => now - (b.lastVisit ?? 0) < 180_000)) return;
    const [next] = all
      .filter(
        (b) =>
          now - Math.max(b.lastAt ?? 0, b.lastScan ?? 0) >= 15 * 60_000 &&
          (b.day !== new Date(now).toISOString().slice(0, 10) || b.runs < b.dailyRuns),
      )
      .sort((a, b) => (a.lastVisit ?? 0) - (b.lastVisit ?? 0) || a.id.localeCompare(b.id));
    if (!next) return;
    store.put(kind, owner, { ...next, lastVisit: now });
    return next.projectId;
  });
}

export function personalDreamBudget(a: Account, intervalHours?: DreamInterval) {
  return idleBudget(a.store, a.key, personalScope, undefined, false, intervalHours);
}
export function personalDreamEnabled(a: Account) {
  return personalDreamBudget(a).dailyRuns > 0;
}

type Limit = { id: string; day: string; limit: number; calls: number };
const usageKind = 'dream-request-limit';
export function accountDreamLimit(a: Account, limit?: number): Limit {
  const load = () => {
    const value = a.store.get<Limit>(usageKind, a.key, a.key);
    const day = new Date().toISOString().slice(0, 10);
    return {
      id: a.key,
      day,
      limit: value?.limit ?? 24,
      calls: value?.day === day ? value.calls : 0,
    };
  };
  if (limit === undefined) return load();
  if (!Number.isSafeInteger(limit) || limit < 6 || limit > 192)
    throw Error('无效的每日复盘请求上限');
  return atomic(a.store, () => a.store.put(usageKind, a.key, { ...load(), limit }));
}
// Called inside the same SQLite transaction as the per-scope debit.
export function chargeDreamRequest(a: Account) {
  const current = accountDreamLimit(a);
  if (current.calls >= current.limit) throw Error('今日复盘请求已达上限');
  a.store.put(usageKind, a.key, { ...current, calls: current.calls + 1 });
}
