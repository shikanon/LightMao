import { randomUUID } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import { memoryContentSha } from './memory-evidence.ts';
import { learnFromMemoryHistory, type HistoryCoverage } from './memory-history-learning.ts';
import { ProjectMemoryFiles } from './project-memory-files.ts';
import { reviewedDreamModel } from './dream-evidence.ts';
import type { DreamComplete } from './project-dream-candidates.ts';

import type { Account } from './personal/account.ts';
import { projectCompletions, type Completion } from './dream-completions.ts';
import { learnPersonalDream, personalDreamInputs } from './personal/dream.ts';

import {
  read,
  atomic,
  kind,
  hour,
  personalScope,
  idleBudget,
  accountDreamLimit,
  chargeDreamRequest,
  type Budget,
} from './dream-budget.ts';
export {
  idleBudget,
  personalDreamBudget,
  personalDreamEnabled,
  nextIdleProject,
} from './dream-budget.ts';
const consumed = 'dream-consumed-v2';
const deferred = 'dream-deferred-v1';
function revision(store: Store, owner: string, r: Completion) {
  if (!r.session) return r.stamp;
  return (
    store.db
      .prepare(
        "SELECT json_extract(data,'$.updatedAt') stamp FROM records WHERE owner=? AND kind='session' AND id=?",
      )
      .get(owner, r.session)?.stamp ?? r.stamp
  );
}

function due(b: Budget, now: number) {
  return (
    b.dailyRuns > 0 &&
    (b.day !== new Date(now).toISOString().slice(0, 10) || b.runs < b.dailyRuns) &&
    now >= (b.nextAt ?? 0) &&
    (!b.lease || now - (b.lastAt ?? 0) > 15 * 60_000) &&
    now - Math.max(b.lastAt ?? 0, b.lastScan ?? 0) >= 15 * 60_000
  );
}

export function dueDreamScopes(a: Account) {
  const now = Date.now();
  const allowance = accountDreamLimit(a);
  const room = (b: Budget) => allowance.limit - allowance.calls >= (b.reviewNotes ? 6 : 3);
  const settings = a.store.list<Budget>(kind, a.owner);
  // Existing opt-ins get the slower cadence. Don't turn old sessions into
  // new work when a desktop is upgraded or restored.
  for (const b of settings)
    if (b.dailyRuns && b.intervalHours === undefined)
      idleBudget(a.store, a.owner, b.projectId, undefined, b.reviewNotes, 24);
  const projects = settings
    .filter((b) => !!b.intervalHours && room(b) && due(b, now))
    .sort((x, y) => (x.nextAt ?? 0) - (y.nextAt ?? 0))
    .map((b) => b.projectId);
  const personal = read(a.store, a.key, personalScope);
  return { personal: room(personal) && due(personal, now), projects };
}
function key(scope: string, id: string) {
  return memoryContentSha(JSON.stringify([scope, id]));
}
function claim(store: Store, owner: string, project: string, account?: Account, payer?: Account) {
  const initial = read(store, owner, project);
  const now = Date.now();
  if (!due(initial, now)) return;
  // Discover outside the write transaction. Settings and completion receipts
  // are checked again atomically before taking the lease.
  const since = initial.intervalHours ? (initial.since ?? 0) : 0;
  const inputs: Completion[] = account
    ? personalDreamInputs(account)
    : projectCompletions(store, owner, project, since);
  const eligible = inputs
    .filter((r) => Date.parse(r.stamp) >= since && Date.parse(r.stamp) <= now - 120_000)
    .sort((a, b) => Date.parse(a.stamp) - Date.parse(b.stamp) || a.id.localeCompare(b.id));
  return atomic(store, () => {
    const b = read(store, owner, project);
    if (!due(b, now) || b.since !== initial.since || b.intervalHours !== initial.intervalHours)
      return;
    if (payer) {
      const limit = accountDreamLimit(payer);
      if (limit.limit - limit.calls < (b.reviewNotes ? 6 : 3)) return;
    }
    const pending: Completion[] = [];
    const seen = store.db.prepare('SELECT 1 FROM records WHERE kind=? AND owner=? AND id=?');
    for (const r of eligible) {
      const id = key(b.id, r.id);
      if (seen.get(consumed, owner, id)) continue;
      const held = store.get<{ stamp: string }>(deferred, id, owner);
      if (held && held.stamp === revision(store, owner, r)) continue;
      pending.push(r);
      if (pending.length === 8) break;
    }
    const legacy = b.intervalHours === undefined;
    const history = pending.length > 0;
    // A legacy explicit opt-in to note repair can scan already reviewed material.
    const notes = !!b.reviewNotes && (!legacy || !history || b.lastKind !== 'notes');
    if ((legacy && eligible.length < 2) || (!history && !(legacy && notes && eligible.length))) {
      const recent = inputs.some(
        (r) => Date.parse(r.stamp) > now - 120_000 && Date.parse(r.stamp) <= now,
      );
      if (!recent)
        store.put(kind, owner, {
          ...b,
          lastScan: now,
          nextAt: now + (b.intervalHours || 24) * hour,
        });
      return;
    }
    const lease = randomUUID();
    store.put(kind, owner, {
      ...b,
      lease,
      lastKind: account ? 'personal' : notes && legacy ? 'notes' : 'history',
      lastAt: now,
      nextAt: legacy ? undefined : now + b.intervalHours! * hour,
      runs: b.runs + 1,
      lastResult: 'running',
      lastFindings: undefined,
      lastRejected: undefined,
    });
    const stamps = new Map(pending.map((r) => [r.id, revision(store, owner, r)]));
    return { lease, day: b.day, history, notes, previous: b, pending, legacy, stamps };
  });
}

type Authorize = () => Promise<void>;
type Model = () => Promise<DreamComplete>;
export async function idlePersonalDream(
  a: Account,
  idle: () => boolean,
  authorize: Authorize,
  model: Model,
  signal?: AbortSignal,
) {
  return idleDream(a.store, a.key, personalScope, '', idle, authorize, model, signal, a);
}

export async function idleDream(
  store: Store,
  owner: string,
  project: string,
  root: string,
  idle: () => boolean,
  authorize: Authorize,
  model: Model,
  signal?: AbortSignal,
  account?: Account,
  payer: Account | undefined = account,
) {
  if (!idle() || signal?.aborted) return;
  const job = claim(store, owner, project, account, payer);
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
    let calls = 0;
    const checked = reviewedDreamModel(async (input) => {
      await active();
      if (++calls > (job.notes && !job.legacy ? 6 : 3)) throw Error('超过复盘调用预算');
      if (
        !update((b) => {
          if (payer) chargeDreamRequest(payer);
          b.calls++;
          b.unknown++;
        })
      )
        throw Error('空闲复盘已中止');
      const reply = await complete(
        signal
          ? { ...input, signal: input.signal ? AbortSignal.any([signal, input.signal]) : signal }
          : input,
      );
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
    let findings = 0,
      rejected = 0;
    let skipHistory = false;
    let coverage: Partial<HistoryCoverage> & { ids: string[] } = { ids: [] };
    if (account) {
      const result = await learnPersonalDream(
        account,
        job.pending.map((r) => r.id),
        checked,
        active,
      );
      findings = result.findings;
      rejected = result.rejected;
      coverage = { ids: result.covered ?? job.pending.map((r) => r.id) };
    } else {
      const files = new ProjectMemoryFiles(store, root);
      if (job.notes) {
        const result = await files.generateDreamCandidates(owner, project, checked, {
          limit: 1,
          signal,
          beforePublish: active,
        });
        await active();
        // An invalid edit of one old note is not a failure of the independent
        // task review. Transport errors and the legacy notes-only job retry.
        if (result.errors.length || (result.invalid && (job.legacy || !job.history)))
          throw Error('旧笔记复核未完成');
        rejected += result.invalid;
        if (result.examined) {
          findings = result.candidates;
          rejected += result.rejected ?? 0;
          skipHistory = job.legacy;
        } else if (!job.history) {
          update((b) => {
            Object.assign(b, job.previous, {
              lastScan: Date.now(),
              lastResult: job.previous.lastResult,
            });
            delete b.lease;
          });
          return;
        } else
          update((b) => {
            b.lastKind = 'history';
          });
      }
      if (!skipHistory) {
        const notes = await files.list(owner, project, '', 0, 40, 'effective');
        const result = await learnFromMemoryHistory(store, owner, project, root, 16, {
          complete: checked,
          notes,
          beforePublish: active,
          completions: job.pending,
          onCoverage: (value) => {
            coverage = value;
          },
        });
        await active();
        const local = await learnFromMemoryHistory(
          store,
          owner,
          project,
          root,
          16,
          undefined,
          active,
        );
        findings += result.findings + local.findings;
        rejected += result.rejected ?? 0;
      }
    }
    await active();
    update((b) => {
      b.lastResult = 'ok';
      b.lastFindings = findings;
      b.lastRejected = rejected;
      if (!skipHistory) {
        // A batch can contain multiple turns from one chat. Its cache hit
        // covers only the completion IDs whose original evidence was sent.
        const { ids, ...receipt } = coverage;
        for (const r of job.pending) {
          const id = key(b.id, r.id);
          if (job.stamps.get(r.id) !== revision(store, owner, r)) continue;
          if (!ids.includes(r.id)) {
            // A redacted or missing source must not monopolize the first
            // eight slots forever. Revisit if its source session changes.
            store.put(deferred, owner, { id, scope: b.id, stamp: job.stamps.get(r.id) });
            continue;
          }
          store.remove(deferred, id, owner);
          store.put(consumed, owner, { id, scope: b.id, ...receipt });
        }
      }
      delete b.lease;
    });
    return { findings, rejected };
  } catch (error) {
    update((b) => {
      b.lastResult = 'failed';
      delete b.lease;
    });
    throw error;
  }
}
