import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import {
  applyRetention,
  getRetentionConfig,
  listGcReports,
  normalizeRetentionConfig,
  planRetention,
  putRetentionConfig,
  runRetentionSweep,
  sweepArchivedSessions,
  SYSTEM_OWNER,
} from '../apps/agent/archive-retention.ts';

const NOW = Date.parse('2026-12-15T00:00:00.000Z');
const DAY = 86_400_000;
const OWNER = 'owner-gc';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-gc-'));
  const store = new Store(join(dir, 'local.sqlite'));
  return {
    dir, store,
    async close() {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function iso(daysAgo: number): string {
  return new Date(NOW - daysAgo * DAY).toISOString();
}

function seedPayload(
  store: Store,
  id: string,
  daysAgo: number,
  opts: { session?: string; project?: string; owner?: string } = {},
) {
  const owner = opts.owner ?? OWNER;
  const at = iso(daysAgo);
  store.put('tool-detail', owner, {
    id, ownerId: owner, projectId: opts.project ?? 'p1', sessionId: opts.session ?? 's1',
    runId: 'r1', toolCallId: 'tc-' + id, name: 'read_tool_result', argsSummary: '', summary: '',
    isError: false, state: 'completed', originalChars: 10, retainedChars: 10, payloadChars: 10,
    sha256: 'h', at, version: 1,
  });
  store.put('tool-payload', owner, { id, text: 'x'.repeat(100) + id });
}

function seedSession(
  store: Store,
  id: string,
  daysAgo: number,
  opts: { status?: string; pinned?: boolean; activeRunId?: string | null } = {},
) {
  store.put('session', OWNER, {
    id, title: id, status: opts.status ?? 'completed', pinned: opts.pinned ?? false,
    activeRunId: opts.activeRunId ?? null, createdAt: iso(daysAgo), updatedAt: iso(daysAgo),
  });
}

test('config normalization clamps values and defaults to disabled', () => {
  const cfg = normalizeRetentionConfig(OWNER, {
    enabled: true, payloadDays: 0, sessionDays: 99999, minAgeDays: -5, batchLimit: 10 ** 9,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.payloadDays, 1);
  assert.equal(cfg.sessionDays, 3650);
  assert.equal(cfg.minAgeDays, 0);
  assert.equal(cfg.batchLimit, 20_000);
  assert.equal(normalizeRetentionConfig(OWNER).enabled, false);
});

test('preview is read-only and protects recent payloads', async () => {
  const f = await fixture();
  try {
    seedPayload(f.store, 'old-1', 200);
    seedPayload(f.store, 'old-2', 150);
    seedPayload(f.store, 'new-1', 3);
    const cfg = normalizeRetentionConfig(OWNER, { enabled: true, payloadDays: 120, minAgeDays: 14 });
    const plan = planRetention(f.store.db, OWNER, cfg, NOW);
    assert.equal(plan.payload.candidates, 2);
    assert.ok(plan.payload.bytes > 0);
    // Nothing was deleted by planning.
    assert.equal(f.store.get('tool-payload', 'old-1', OWNER) !== undefined, true);
    assert.equal(f.store.list('tool-payload', OWNER).length, 3);
  } finally {
    await f.close();
  }
});

test('apply deletes only expired payloads and writes a report', async () => {
  const f = await fixture();
  try {
    seedPayload(f.store, 'old-1', 200);
    seedPayload(f.store, 'new-1', 3);
    // Memory records must never be touched.
    f.store.put('memory', OWNER, { id: 'mem-1', content: 'important' });
    const cfg = normalizeRetentionConfig(OWNER, { enabled: true, payloadDays: 120, minAgeDays: 14 });
    const report = applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
    assert.equal(report.deletedPayloads, 1);
    assert.equal(report.remainingPayloadCandidates, 0);
    assert.equal(f.store.get('tool-payload', 'old-1', OWNER), undefined);
    // The metadata detail survives standalone payload GC (audit/summary trail).
    assert.ok(f.store.get('tool-detail', 'old-1', OWNER));
    assert.ok(f.store.get('tool-payload', 'new-1', OWNER));
    assert.ok(f.store.get('memory', 'mem-1', OWNER));
    const reports = listGcReports(f.store.db, OWNER);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].deletedPayloads, 1);
  } finally {
    await f.close();
  }
});

test('standalone payload GC protects pinned/running/active sessions even when sessions are not purged', async () => {
  const f = await fixture();
  try {
    // Old orphan archive: its session record no longer exists -> eligible.
    seedPayload(f.store, 'orphan', 400, { session: 'gone' });
    // Old archives that belong to protected sessions must survive payload GC.
    seedSession(f.store, 'old-pinned', 400, { pinned: true });
    seedPayload(f.store, 'p-pinned', 400, { session: 'old-pinned' });
    seedSession(f.store, 'old-running', 400, { status: 'running' });
    seedPayload(f.store, 'p-running', 400, { session: 'old-running' });
    seedSession(f.store, 'old-active', 400, { status: 'idle', activeRunId: 'run-active' });
    seedPayload(f.store, 'p-active', 400, { session: 'old-active' });

    const cfg = normalizeRetentionConfig(OWNER, {
      payloadDays: 120, minAgeDays: 14, purgeSessions: false,
    });
    const plan = planRetention(f.store.db, OWNER, cfg, NOW);
    assert.equal(plan.payload.candidates, 1);

    const report = applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
    assert.equal(report.deletedPayloads, 1);
    assert.equal(f.store.get('tool-payload', 'orphan', OWNER), undefined);
    assert.ok(f.store.get('tool-payload', 'p-pinned', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-running', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-active', OWNER));
  } finally {
    await f.close();
  }
});

test('session purge cascades archives but keeps pinned/active/recent sessions', async () => {
  const f = await fixture();
  try {
    seedSession(f.store, 'old-done', 400);
    seedPayload(f.store, 'p-old', 400, { session: 'old-done' });
    seedSession(f.store, 'old-pinned', 400, { pinned: true });
    seedPayload(f.store, 'p-pinned', 400, { session: 'old-pinned' });
    seedSession(f.store, 'old-running', 400, { status: 'running', activeRunId: 'run-x' });
    seedPayload(f.store, 'p-running', 400, { session: 'old-running' });
    seedSession(f.store, 'old-with-fresh-archive', 400);
    seedPayload(f.store, 'p-fresh', 2, { session: 'old-with-fresh-archive' });
    seedSession(f.store, 'new-done', 10);
    seedPayload(f.store, 'p-new', 10, { session: 'new-done' });

    const cfg = normalizeRetentionConfig(OWNER, {
      enabled: true, payloadDays: 120, sessionDays: 365, minAgeDays: 14, purgeSessions: true,
    });
    const plan = planRetention(f.store.db, OWNER, cfg, NOW);
    assert.equal(plan.sessions.candidates, 1); // only old-done
    assert.ok(plan.sessions.toolPayloads >= 1);

    const report = applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
    assert.equal(report.deletedSessions, 1);
    assert.equal(f.store.get('session', 'old-done', OWNER), undefined);
    assert.equal(f.store.get('tool-payload', 'p-old', OWNER), undefined);
    assert.ok(f.store.get('tool-detail', 'p-old', OWNER) === undefined);
    assert.ok(f.store.get('session', 'old-pinned', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-pinned', OWNER));
    assert.ok(f.store.get('session', 'old-running', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-running', OWNER));
    assert.ok(f.store.get('session', 'old-with-fresh-archive', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-fresh', OWNER));
    assert.ok(f.store.get('session', 'new-done', OWNER));
    assert.ok(f.store.get('tool-payload', 'p-new', OWNER));
  } finally {
    await f.close();
  }
});

test('purgeSessions=false leaves sessions even when old', async () => {
  const f = await fixture();
  try {
    seedSession(f.store, 'old-done', 400);
    seedPayload(f.store, 'p-old', 400, { session: 'old-done' });
    const cfg = normalizeRetentionConfig(OWNER, {
      enabled: true, payloadDays: 120, sessionDays: 365, purgeSessions: false,
    });
    applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
    assert.ok(f.store.get('session', 'old-done', OWNER));
    // Payload is still reclaimed by payload retention.
    assert.equal(f.store.get('tool-payload', 'p-old', OWNER), undefined);
  } finally {
    await f.close();
  }
});

test('a pinned or active fork protects only its inherited tool runs until released', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cfg = normalizeRetentionConfig(OWNER, { payloadDays: 120, sessionDays: 365, purgeSessions: true });
  const branch = (id: string, pinned: boolean, status: string, projectId = 'p1', owner = OWNER) => {
    f.store.put('session', owner, {
      id, projectId, parentId: 'parent', forkRunId: 'shared', status, pinned,
      messages: [{ id: 'a', role: 'assistant', runId: 'shared' }], updatedAt: iso(10),
    });
  };
  f.store.put('session', OWNER, {
    id: 'parent', projectId: 'p1', status: 'completed', updatedAt: iso(400),
    messages: [{ id: 'a', role: 'assistant', runId: 'shared' }, { id: 'b', role: 'assistant', runId: 'later' }],
  });
  for (const id of ['shared', 'later']) {
    seedPayload(f.store, id, 400, { session: 'parent' });
    const detail = f.store.get<{id: string}>('tool-detail', id, OWNER)!;
    f.store.put('tool-detail', OWNER, { ...detail, runId: id });
  }
  branch('fork', true, 'idle');
  const plan = planRetention(f.store.db, OWNER, cfg, NOW);
  assert.equal(plan.payload.candidates, 1);
  assert.equal(plan.sessions.candidates, 0);
  const result = applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
  assert.equal(result.deletedPayloads, 1);
  assert.equal(result.remainingPayloadCandidates, 0);
  assert.ok(f.store.get('tool-payload', 'shared', OWNER));
  assert.ok(f.store.get('tool-detail', 'shared', OWNER));
  assert.ok(f.store.get('session', 'parent', OWNER));
  assert.equal(f.store.get('tool-payload', 'later', OWNER), undefined);
  branch('fork', false, 'running');
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).payload.candidates, 0);
  branch('fork', false, 'idle');
  branch('foreign', true, 'idle', 'p1', 'another-owner');
  branch('other-project', true, 'idle', 'p2');
  const released = planRetention(f.store.db, OWNER, cfg, NOW);
  assert.equal(released.payload.candidates, 1);
  assert.equal(released.sessions.candidates, 1);
  const cleanup = applyRetention(f.store.db, OWNER, cfg, { nowMs: NOW });
  assert.equal(cleanup.deletedPayloads, 1);
  assert.equal(f.store.get('tool-payload', 'shared', OWNER), undefined);
  assert.equal(f.store.get('session', 'parent', OWNER), undefined);
});

test('a nested protected fork keeps the original run through a whole-session sweep', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cfg = normalizeRetentionConfig(OWNER, { payloadDays: 900, sessionDays: 365, purgeSessions: true });
  // The inherited run set also includes interrupted user turns without replies.
  const messages = [{ id: 'request', role: 'user', runId: 'r1' }, { id: 'answer', role: 'assistant', runId: 'r2' }];
  for (const [id, parentId] of [['root', undefined], ['middle', 'root'], ['tip', 'middle']] as const) {
    f.store.put('session', OWNER, { id, parentId, projectId: 'p1', messages, status: 'idle',
      pinned: id === 'tip', updatedAt: iso(500), forkRunId: parentId && 'r2' });
  }
  seedPayload(f.store, 'inherited', 500, {session: 'root'});
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).sessions.candidates, 0);
  assert.equal(applyRetention(f.store.db, OWNER, cfg, {nowMs: NOW}).deletedSessions, 0);
  assert.ok(f.store.get('tool-payload', 'inherited', OWNER));
});

test('an approved note and an immutable citation alone never override configured retention', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cfg = normalizeRetentionConfig(OWNER, {enabled: true, payloadDays: 120, sessionDays: 365, purgeSessions: true});
  seedSession(f.store, 'ordinary', 500);
  seedPayload(f.store, 'evidence', 500, {session: 'ordinary'});
  const source = {kind: 'tool', ref: 'evidence', sessionId: 'ordinary'};
  f.store.put('project-memory-file-v2', OWNER, {id: 'note', projectId: 'p1', status: 'approved', source});
  f.store.put('conversation-citation-node', OWNER, {id: 'leaf', node: {kind: 'leaf', source: {sessionId: 'ordinary'}}});
  putRetentionConfig(f.store.db, cfg);
  const {reports: [report]} = runRetentionSweep(f.store.db, {nowMs: NOW});
  assert.equal(report.deletedPayloads, 1);
  assert.equal(report.deletedSessions, 1);
  assert.ok(f.store.get('project-memory-file-v2', 'note', OWNER));
  assert.ok(f.store.get('conversation-citation-node', 'leaf', OWNER));
});

test('a protected text-only fork keeps each ancestor required for prefix verification, then releases them', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cfg = normalizeRetentionConfig(OWNER, {sessionDays: 365, purgeSessions: true});
  const first = {id: 'answer-a', role: 'assistant', runId: 'a', text: 'original answer'};
  const second = {id: 'answer-b', role: 'assistant', runId: 'b', text: 'second answer'};
  const common = {projectId: 'p1', status: 'idle', updatedAt: iso(500)};
  f.store.put('session', OWNER, {...common, id: 'root', messages: [first]});
  f.store.put('session', OWNER, {...common, id: 'middle', parentId: 'root',
    forkPoint: first.id, forkRunId: first.runId, messages: [first, second]});
  const tip = {...common, id: 'tip', parentId: 'middle',
    forkPoint: second.id, forkRunId: second.runId, messages: [first, second]};
  f.store.put('session', OWNER, {...tip, pinned: true});
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).sessions.candidates, 0);
  assert.equal(applyRetention(f.store.db, OWNER, cfg, {nowMs: NOW}).deletedSessions, 0);
  assert.ok(f.store.get('session', 'root', OWNER));
  f.store.put('session', OWNER, {...tip, pinned: false});
  assert.equal(applyRetention(f.store.db, OWNER, cfg, {nowMs: NOW}).deletedSessions, 3);
});

test('fork traversal terminates on a cycle and cannot cross a foreign owner or project', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cfg = normalizeRetentionConfig(OWNER, {sessionDays: 365, purgeSessions: true});
  const link = (id: string, parentId: string, pinned = false, projectId = 'p1', owner = OWNER) => {
    f.store.put('session', owner, {id, parentId, projectId, status: 'idle', updatedAt: iso(500),
      pinned, forkPoint: 'a', forkRunId: 'r1', messages: [{id: 'a', role: 'assistant', runId: 'r1'}]});
  };
  link('cycle', 'cycle-tip');
  link('cycle-tip', 'cycle', true);
  for (const barrier of ['owner', 'project']) {
    link('tip-' + barrier, 'foreign-' + barrier, true);
    link('foreign-' + barrier, 'unrelated-' + barrier, false,
      barrier === 'project' ? 'p2' : 'p1', barrier === 'owner' ? 'other' : OWNER);
    link('unrelated-' + barrier, 'missing');
  }
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).sessions.candidates, 3);
  assert.equal(applyRetention(f.store.db, OWNER, cfg, {nowMs: NOW}).deletedSessions, 3);
  assert.ok(f.store.get('session', 'cycle', OWNER));
  assert.ok(f.store.get('session', 'foreign-owner', 'other'));
  for (const barrier of ['owner', 'project'])
    assert.equal(f.store.get('session', 'unrelated-' + barrier, OWNER), undefined);
});

test('automatic sweep is gated by enabled and throttled for 6h', async () => {
  const f = await fixture();
  try {
    seedPayload(f.store, 'old-1', 200);
    putRetentionConfig(f.store.db, normalizeRetentionConfig(OWNER, { enabled: true, payloadDays: 120 }));
    // A disabled owner must not be swept.
    putRetentionConfig(f.store.db, normalizeRetentionConfig('owner-off', { enabled: false }));

    const first = runRetentionSweep(f.store.db, { nowMs: NOW });
    assert.equal(first.ran, true);
    assert.equal(first.reports.length, 1);
    assert.equal(first.reports[0].owner, OWNER);
    assert.equal(f.store.get('tool-payload', 'old-1', OWNER), undefined);

    // Within the throttle window: skip.
    const second = runRetentionSweep(f.store.db, { nowMs: NOW + 3_600_000 });
    assert.equal(second.ran, false);

    // After 6h it runs again (nothing eligible).
    const third = runRetentionSweep(f.store.db, { nowMs: NOW + 6 * 3_600_000 + 1 });
    assert.equal(third.ran, true);
    assert.equal(third.reports.length, 1);
  } finally {
    await f.close();
  }
});

test('sweep state lives under the system owner and config round-trips', async () => {
  const f = await fixture();
  try {
    const cfg = putRetentionConfig(f.store.db, normalizeRetentionConfig(OWNER, { enabled: true }));
    assert.equal(getRetentionConfig(f.store.db, OWNER).enabled, true);
    assert.equal(cfg.owner, OWNER);
    // System state key does not collide with an owner config.
    assert.ok(SYSTEM_OWNER);
  } finally {
    await f.close();
  }
});


test('explicit archives expire at 24h independently of the opt-in history sweep and unrelated records', async t => {
  const { store, close } = await fixture();
  t.after(close);
  assert.equal(getRetentionConfig(store.db, OWNER).archivedSessionHours, 24);
  store.put('session', OWNER, { id: 'expired', archivedAt: iso(1), updatedAt: iso(0) });
  store.put('session', OWNER, { id: 'fresh', archivedAt: iso(0), updatedAt: iso(400) });
  seedSession(store, 'active', 500);
  seedPayload(store, 'mine', 1, { session: 'expired' });
  seedPayload(store, 'foreign', 1, { session: 'expired', owner: 'other' });
  seedPayload(store, 'unrelated', 400, { session: 'active' });
  store.put('memory-note', OWNER, { id: 'keep', sessionId: 'expired' });
  assert.deepEqual(sweepArchivedSessions(store.db, NOW - 1), []);
  assert.equal(runRetentionSweep(store.db, { nowMs: NOW }).reports.length, 0);
  const [report] = sweepArchivedSessions(store.db, NOW);
  assert.equal(report.mode, 'archived');
  assert.equal(report.deletedSessions, 1);
  assert.equal(report.deletedToolDetails, 1);
  assert.equal(report.deletedSessionPayloads, 1);
  assert(!store.get('session', 'expired', OWNER));
  assert(!store.get('tool-detail', 'mine', OWNER));
  assert(!store.get('tool-payload', 'mine', OWNER));
  assert(store.get('tool-payload', 'foreign', 'other'));
  assert(store.get('memory-note', 'keep', OWNER));
  assert(store.get('session', 'fresh', OWNER));
  assert(store.get('session', 'active', OWNER));
  assert(store.get('tool-payload', 'unrelated', OWNER));
  assert.deepEqual(sweepArchivedSessions(store.db, NOW), []);
  assert.deepEqual(listGcReports(store.db, OWNER), [report]);
});

test('archive expiry protects live references, pinned chats, ambiguous timestamps and restored sessions', async t => {
  const { store, close } = await fixture();
  t.after(close);
  for (const [id, data] of Object.entries({
    parent: {}, pinned: { pinned: true }, running: { status: 'running' },
    active: { activeRunId: 'run' }, queued: { status: 'queued' }, linked: {},
    goal: {}, board: {}, malformed: { archivedAt: '0000invalid' }, restored: { archivedAt: undefined },
  })) store.put('session', OWNER, { id, archivedAt: iso(2), ...data });
  store.put('session', OWNER, { id: 'child', parentId: 'parent' });
  store.put('board-lane', OWNER, { id: 'lane', sessionId: 'board' });
  store.put('agent-goal', OWNER, { id: 'job', sessionId: 'goal', status: 'active' });
  store.put('run', OWNER, { id: 'run', sessionId: 'linked', status: 'running' });
  assert.deepEqual(sweepArchivedSessions(store.db, NOW), []);
  store.remove('board-lane', 'lane', OWNER);
  store.remove('session', 'child', OWNER);
  store.put('agent-goal', OWNER, { id: 'job', sessionId: 'goal', status: 'completed' });
  store.put('run', OWNER, { id: 'run', sessionId: 'linked', status: 'completed' });
  const [report] = sweepArchivedSessions(store.db, NOW);
  assert.equal(report.deletedSessions, 4);
  for (const id of ['parent', 'linked', 'goal', 'board']) assert(!store.get('session', id, OWNER));
});

test('expiry respects account-specific durations, disabling, batch limits and transactional rollback', async t => {
  const { store, close } = await fixture();
  t.after(close);
  putRetentionConfig(store.db, normalizeRetentionConfig('off', { archivedSessionHours: 0 }));
  putRetentionConfig(store.db, normalizeRetentionConfig(OWNER, { archivedSessionHours: 48, batchLimit: 1 }));
  store.put('session', 'off', { id: 'off', archivedAt: iso(300) });
  for (const id of ['a','b']) store.put('session', OWNER, { id, archivedAt: iso(2) });
  seedPayload(store, 'payload', 2, { session: 'a' });
  assert.deepEqual(sweepArchivedSessions(store.db, NOW - 1), []);
  store.db.exec("CREATE TRIGGER reject_expiry BEFORE DELETE ON records WHEN OLD.kind='session' BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
  assert.throws(() => sweepArchivedSessions(store.db, NOW), /blocked/);
  assert(store.get('tool-payload', 'payload', OWNER));
  assert(store.get('tool-detail', 'payload', OWNER));
  assert.deepEqual(listGcReports(store.db, OWNER), []);
  store.db.exec('DROP TRIGGER reject_expiry');
  assert.equal(sweepArchivedSessions(store.db, NOW)[0].deletedSessions, 1);
  assert.equal(sweepArchivedSessions(store.db, NOW)[0].deletedSessions, 1);
  assert.deepEqual(sweepArchivedSessions(store.db, NOW), []);
  assert(store.get('session', 'off', 'off'));
});
