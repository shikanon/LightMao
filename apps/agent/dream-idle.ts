import { randomUUID } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { learnFromMemoryHistory } from './memory-history-learning.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { reviewedDreamModel } from './dream-evidence.ts';
import type { DreamComplete } from './project-dream-candidates.ts';

const kind = 'memory-idle-dream';
type Budget = {
  id: string;
  projectId: string;
  dailyRuns: number;
  reviewNotes?: boolean;
  lastKind?: 'history' | 'notes';
  lastVisit?: number;
  lastScan?: number;
  day: string;
  runs: number;
  calls: number;
  tokens: number;
  unknown: number;
  lastInput?: string;
  lastAt?: number;
  lastResult?: 'ok' | 'failed' | 'running';
  lastFindings?: number;
  lastRejected?: number;
  lease?: string;
};
function read(store: Store, owner: string, projectId: string): Budget {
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
function atomic<T>(store: Store, operation: () => T): T {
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
export function idleBudget(store: Store, owner: string, project: string, dailyRuns?: number, reviewNotes?: boolean) {
  const current =
    dailyRuns === undefined
      ? read(store, owner, project)
      : atomic(store, () => {
          const current = read(store, owner, project);
          if (!Number.isInteger(dailyRuns) || dailyRuns < 0 || dailyRuns > 3)
            throw Error('无效的复盘预算');
          const notes = dailyRuns > 0 && (reviewNotes ?? current.reviewNotes ?? false);
          const revoke = !!current.reviewNotes && !notes;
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
    dailyRuns: current.dailyRuns,
    reviewNotes: !!current.reviewNotes,
    lastKind: current.lastKind,
    lastAt,
    lastResult,
    lastFindings,
    lastRejected,
  };
}

// A global chat has no project of its own. Reserve one visit across desktop
// windows, advancing even when the chosen project is stale or inaccessible.
export function nextIdleProject(store: Store, owner: string) {
  return atomic(store, () => {
    const now = Date.now();
    const all = store.list<Budget>(kind, owner).filter(b => b.dailyRuns > 0);
    if (all.some(b => now - (b.lastVisit ?? 0) < 180_000)) return;
    const [next] = all
      .filter(b => now - Math.max(b.lastAt ?? 0, b.lastScan ?? 0) >= 15 * 60_000 &&
        (b.day !== new Date(now).toISOString().slice(0, 10) || b.runs < b.dailyRuns))
      .sort((a, b) => (a.lastVisit ?? 0) - (b.lastVisit ?? 0) || a.id.localeCompare(b.id));
    if (!next) return;
    store.put(kind, owner, { ...next, lastVisit: now });
    return next.projectId;
  });
}

function claim(store: Store, owner: string, project: string) {
  return atomic(store, () => {
    const b = read(store, owner, project);
    if (b.dailyRuns <= b.runs || Date.now() - Math.max(b.lastAt ?? 0, b.lastScan ?? 0) < 15 * 60_000) return;
    const rows = store.db
      .prepare(
        "SELECT id,json_extract(data,'$.updatedAt') AS stamp FROM records WHERE kind='session' AND owner=? " +
          "AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.parentId') IS NULL " +
          "AND json_extract(data,'$.activeRunId') IS NULL AND json_extract(data,'$.status') IN ('completed','failed','interrupted') " +
          'ORDER BY stamp DESC,id LIMIT 16',
      )
      .all(owner, project) as { id: string; stamp: string }[];
    if (rows.length < 2 || !(Date.parse(rows[0].stamp) <= Date.now() - 120_000)) return;
    const input = memoryContentSha(JSON.stringify(rows));
    const history = input !== b.lastInput;
    // Alternate when both sources keep changing. A note scan can fall back
    // to history only if it made no model requests.
    const notes = !!b.reviewNotes && (!history || b.lastKind !== 'notes');
    if (!history && !notes) return;
    const lease = randomUUID();
    store.put(kind, owner, {
      ...b,
      lastKind: notes ? 'notes' : 'history',
      lastAt: Date.now(),
      runs: b.runs + 1,
      lastResult: 'running',
      lastFindings: undefined,
      lastRejected: undefined,
      lease,
    });
    return { lease, input, day: b.day, history, notes, previous: b };
  });
}

// No credentials at rest. One authenticated client pulse can reserve at most
// one batch and two provider calls, including the independent review.
export async function idleDream(
  store: Store,
  owner: string,
  project: string,
  root: string,
  idle: () => boolean,
  authorize: () => Promise<void>,
  model: () => Promise<DreamComplete>,
  signal?: AbortSignal,
) {
  if (!idle() || signal?.aborted) return;
  const job = claim(store, owner, project);
  if (!job) return;
  const active = async () => {
    signal?.throwIfAborted();
    await authorize();
    signal?.throwIfAborted();
    const state = read(store, owner, project);
    if (!idle() || state.lease !== job.lease || !state.dailyRuns || state.day !== job.day)
      throw Error('空闲复盘已中止');
  };
  const update = (fn: (b: Budget) => void) =>
    atomic(store, () => {
      const b = read(store, owner, project);
      if (b.lease !== job.lease || b.day !== job.day) return;
      fn(b);
      store.put(kind, owner, b);
      return true;
    });
  try {
    await active();
    const complete = await model();
    if (!complete.cacheKey) throw Error('复盘模型身份不可用');
    const files = new ProjectMemoryFiles(store, root);
    let calls = 0;
    const checked = reviewedDreamModel(async (input) => {
      await active();
      if (++calls > 2) throw Error('超过复盘调用预算');
      if (
        !update((b) => {
          b.calls++;
          b.unknown++;
        })
      )
        throw Error('空闲复盘已中止');
      const reply = await complete(signal ? {
        ...input, signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal,
      } : input);
      const tokens = reply.tokens;
      if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0)
        update((b) => {
          b.tokens += tokens;
          b.unknown--;
        });
      await active();
      return reply;
    }, complete.cacheKey);
    await active();
    if (job.notes) {
      const result = await files.generateDreamCandidates(owner, project, checked, {
        limit: 1, signal, beforePublish: active,
      });
      await active();
      if (result.errors.length || result.invalid) throw Error('旧笔记复核未完成');
      if (result.examined) {
        update(b => {
          b.lastResult = 'ok';
          b.lastFindings = result.candidates;
          b.lastRejected = result.rejected;
          delete b.lease;
        });
        return result;
      }
      if (!job.history) {
        // Fingerprints (including evidence, source drift and model identity)
        // already checked. A local scan consumes no batch or provider budget.
        update(b => {
          const previous = job.previous;
          b.runs--;
          b.lastAt = previous.lastAt;
          b.lastKind = previous.lastKind;
          b.lastFindings = previous.lastFindings;
          b.lastRejected = previous.lastRejected;
          b.lastResult = previous.lastResult;
          b.lastScan = Date.now();
          delete b.lease;
        });
        return;
      }
      update(b => { b.lastKind = 'history'; });
    }
    const notes = await files.list(owner, project, '', 0, 40, 'effective');
    const result = await learnFromMemoryHistory(store, owner, project, root, 16, {
      complete: checked,
      notes,
      beforePublish: active,
    });
    update((b) => {
      b.lastResult = 'ok';
      b.lastInput = job.input;
      b.lastFindings = result.findings;
      b.lastRejected = result.rejected;
      delete b.lease;
    });
    return result;
  } catch (error) {
    update((b) => {
      b.lastResult = 'failed';
      delete b.lease;
    });
    throw error;
  }
}
