import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { randomUUID } from 'node:crypto';
import { SessionWorkspace, initWorkspace } from '../apps/agent/session-workspace.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import type { Session } from '../packages/shared/types.ts';
import { LocalAttachments } from '../apps/agent/local-attachments.ts';
import { archiveRuntimeSession } from '../packages/shared/session-runtime-archive.ts';
import {
  applyRetention,
  deleteArchivedSession,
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

test('even an idle fork protects inherited tool runs until deleted', async t => {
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
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).payload.candidates, 0);
  assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).sessions.candidates, 0);
  f.store.remove('session', 'fork', OWNER);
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
  // Each sweep may only remove the leaf included in that preview.
  for (const id of ['tip', 'middle', 'root']) {
    assert.equal(planRetention(f.store.db, OWNER, cfg, NOW).sessions.candidates, 1);
    assert.equal(applyRetention(f.store.db, OWNER, cfg, {nowMs: NOW}).deletedSessions, 1);
    assert(!f.store.get('session', id, OWNER));
  }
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


test('archives survive by default and expire only under an explicit policy', async t => {
  const { store, close } = await fixture();
  t.after(close);
  assert.equal(getRetentionConfig(store.db, OWNER).archivedSessionHours, 0);
  store.put('session', OWNER, { id: 'expired', archivedAt: iso(1), updatedAt: iso(0) });
  store.put('session', OWNER, { id: 'fresh', archivedAt: iso(0), updatedAt: iso(400) });
  seedSession(store, 'active', 500);
  seedPayload(store, 'mine', 1, { session: 'expired' });
  seedPayload(store, 'foreign', 1, { session: 'expired', owner: 'other' });
  seedPayload(store, 'unrelated', 400, { session: 'active' });
  store.put('memory-note', OWNER, { id: 'keep', sessionId: 'expired' });
  assert.deepEqual(sweepArchivedSessions(store.db, NOW - 1), []);
  assert.equal(runRetentionSweep(store.db, { nowMs: NOW }).reports.length, 0);
  assert.deepEqual(sweepArchivedSessions(store.db, NOW + DAY * 1000), []);
  putRetentionConfig(store.db, normalizeRetentionConfig(OWNER, { archivedSessionHours: 24 }));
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
  putRetentionConfig(store.db, normalizeRetentionConfig(OWNER, { archivedSessionHours: 24 }));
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

test('workspace evidence pins only its source receipt across preview, expiry and delete', async t => {
  const { dir, store, close } = await fixture();
  t.after(close);
  const { db } = store;
  initWorkspace(db, dir);
  const cfg = normalizeRetentionConfig(OWNER, { purgeSessions: true, archivedSessionHours: 24 });
  putRetentionConfig(db, cfg);
  seedSession(store, 'source', 500);
  for (const id of ['used', 'unused']) seedPayload(store, id, 500, { session: 'source' });
  db.prepare('INSERT INTO workspace_evidence VALUES(?,?,?,?)').run(OWNER, 'consumer', 'r1', 'used');
  db.prepare('INSERT INTO workspace_evidence VALUES(?,?,?,?)').run('foreign', 'consumer', 'r1', 'unused');
  const preview = planRetention(db, OWNER, cfg, NOW);
  assert.equal(preview.sessions.candidates, 0);
  assert.equal(preview.payload.candidates, 1);
  assert.equal(applyRetention(db, OWNER, cfg, { nowMs: NOW }).deletedPayloads, 1);
  assert(store.get('tool-payload', 'used', OWNER));
  const confirmation = { archivedAt: iso(10), revision: 1 };
  store.put('session', OWNER, { id: 'source', ...confirmation });
  assert.deepEqual(sweepArchivedSessions(db, NOW), []);
  assert.throws(() => deleteArchivedSession(db, OWNER, 'source', confirmation), { code: 'SESSION_IN_USE' });
  db.prepare('DELETE FROM workspace_evidence WHERE owner=?').run(OWNER);
  db.prepare('INSERT INTO workspace_evidence VALUES(?,?,?,?)').run(OWNER, 'source', 'r1', 'used');
  assert.equal(applyRetention(db, OWNER, cfg, { nowMs: NOW }).deletedPayloads, 0);
  assert.equal(sweepArchivedSessions(db, NOW)[0].deletedSessionPayloads, 1);
  assert(!store.get('session', 'source', OWNER));
  assert(!db.prepare('SELECT 1 FROM workspace_evidence WHERE owner=?').get(OWNER));
});

test('explicit deletion checks archived revision, ownership and dependencies before retiring state', async t => {
  const { store, close } = await fixture();
  t.after(close);
  const { db } = store;
  const expected = { archivedAt: iso(3), revision: 1 };
  const sid = 'session-A';
  const erase = () => deleteArchivedSession(db, OWNER, sid, expected);
  store.put('session', OWNER, { id: sid, projectId: 'p1', revision: 1 });
  assert.throws(erase, { code: 'SESSION_CHANGED' });
  store.put('session', OWNER, { id: sid, projectId: 'p1', ...expected });
  assert.throws(() => deleteArchivedSession(db, 'other', sid, expected), { code: 'SESSION_NOT_FOUND' });
  assert.throws(() => deleteArchivedSession(db, OWNER, sid, { ...expected, revision: 0 }), { code: 'SESSION_CHANGED' });
  assert.throws(() => deleteArchivedSession(db, OWNER, sid, { ...expected, archivedAt: iso(4) }), { code: 'SESSION_CHANGED' });
  for (const [kind, data] of [
    ['session', { parentId: sid, projectId: 'p1' }],
    ['board-lane', { sessionId: sid }],
    ['run', { sessionId: sid, status: 'running' }],
    ['agent-goal', { sessionId: sid, status: 'waiting_permission' }],
    ['subagent-task', { sessionId: sid, status: 'queued' }],
    ['task-occurrence', { sessionId: sid, status: 'running' }],
    ['playtest', { sessionId: sid, status: 'running' }],
  ] as const) {
    store.put(kind, OWNER, { id: 'lock', ...data });
    assert.throws(erase, { code: 'SESSION_IN_USE' });
    store.remove(kind, 'lock', OWNER);
  }
  for (const id of ['one', 'shared']) store.put('session-context', OWNER, { id, projectId: 'p1' });
  store.put('session-checkpoint', OWNER, { id: 'c1', sessionId: sid, refs: ['one', 'shared'] });
  store.put('session-checkpoint', OWNER, { id: 'c2', sessionId: 'session-B', refs: ['shared'] });
  for (const kind of ['agent-goal', 'session-fork-operation', 'agent-plan', 'run', 'operation-failure-v1'])
    store.put(kind, OWNER, { id: 'discard', sessionId: sid, status: 'completed' });
  store.put('event', OWNER, { id: 'evt', runId: 'discard' });
  store.put('sequence', OWNER, { id: 'discard' });
  store.put('act-continuation-v1', OWNER, { id: sid });
  store.put('memory-note', OWNER, { id: 'kept', sessionId: sid });
  assert.deepEqual(erase(), { deleted: true });
  for (const [kind,id] of [
    ['agent-goal','discard'],['agent-plan','discard'],['session-fork-operation','discard'],
    ['run','discard'],['event','evt'],['sequence','discard'],['session','session-A'],
    ['operation-failure-v1','discard'],['session-checkpoint','c1'],['session-context','one'],
    ['act-continuation-v1',sid],
  ]) assert(!store.get(kind,id,OWNER), kind);
  assert(store.get('session-context','shared',OWNER));
  assert(store.get('session-checkpoint','c2',OWNER));
  assert(store.get('memory-note','kept',OWNER));
  assert.throws(erase, { code: 'SESSION_NOT_FOUND' });
});

test('private versions and packed transcript survive rollback, purge atomically and reject late saves', async t => {
  const { store, dir, close } = await fixture();
  t.after(close);
  const { db } = store;
  const id = 'archived';
  const session = { id, projectId: 'p1', messages: [], transcript: ['x'.repeat(64000)], revision: 1 };
  store.put('session', OWNER, session);
  const ws = new SessionWorkspace(store, dir, { ownerId: OWNER, projectId: 'p1', sessionId: id });
  const ref = ws.capture('file', 'work.md', '内容');
  const { blob } = db.prepare('SELECT blob FROM workspace_versions').get()!;
  const path = join(dir, 'workspaces', String(blob) + '.md');
  const exported = join(dir, 'project-copy.md');
  await writeFile(exported, '另存');
  archiveRuntimeSession(db, OWNER, { id: 'old', projectId: 'p1', sessionId: id, sourceRevision: 1 });
  assert.throws(() => store.remove('session-runtime-history', 'old', OWNER), /immutable/);
  store.put('session', OWNER, { ...session, archivedAt: iso(2) });
  const erase = () => deleteArchivedSession(db, OWNER, id, { archivedAt: iso(2), revision: 1 });
  db.exec("CREATE TRIGGER fail_delete AFTER DELETE ON records WHEN OLD.kind='session' BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
  assert.throws(erase, /blocked/);
  assert(store.get('session-runtime-history', 'old', OWNER));
  assert.equal(ws.text(ref), '内容');
  assert(!db.prepare('SELECT 1 FROM workspace_deleted').get());
  assert(!db.prepare('SELECT 1 FROM workspace_trash').get());
  db.exec('DROP TRIGGER fail_delete');
  await access(path);
  erase();
  assert(!store.get('session-runtime-history', 'old', OWNER));
  assert(!db.prepare('SELECT 1 FROM session_runtime_archive_chunks').get());
  assert(!db.prepare('SELECT 1 FROM workspace_versions').get());
  await assert.rejects(access(path), { code: 'ENOENT' });
  assert.equal(await readFile(exported, 'utf8'), '另存');
  assert.throws(() => ws.capture('file', 'late.md', 'expired'), /删除/);
});

test('last-reference attachment collection is isolated, transactional and retried after restart', async t => {
  const { store, dir, close } = await fixture();
  t.after(close);
  const { db } = store;
  const local = new LocalAttachments({ store, dataDir: dir, apiUrl: 'http://localhost' });
  const scope = { ownerId: OWNER, projectId: 'p1' };
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (const id of ids) await local.stage(scope, id, 'source.txt', 'text/plain', Buffer.from('内容'));
  local.retain(scope, ids);
  const [shared, exclusive, board, transferred] = ids;
  const root = (id: string) => join(dir, 'conversation-files', id);
  const extra = join(root(exclusive), 'extra');
  await writeFile(extra, 'unmanaged');
  const copy = store.get<{ id: string }>('conversation-local-attachment', transferred, OWNER)!;
  store.put('conversation-local-attachment', OWNER, { ...copy, transfer: 'pending' });
  const confirmation = { archivedAt: iso(1), revision: 2 };
  const erase = (id: string) => deleteArchivedSession(db, OWNER, id, confirmation);
  for (const id of ['a','b']) store.put('session', OWNER, {
    id, ...confirmation, projectId: scope.projectId, messages: [{ assetIds: id === 'a' ? ids : [shared] }],
  });
  store.put('board-lane', OWNER, { id: 'other-lane', tasks: [{ assetIds: [board] }] });
  db.exec("CREATE TRIGGER fail_archive BEFORE DELETE ON records WHEN OLD.kind='session' BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
  assert.throws(() => erase('a'), /blocked/);
  assert(local.asset(scope, exclusive));
  db.exec('DROP TRIGGER fail_archive');
  erase('a');
  assert(!local.asset(scope, exclusive));
  for (const id of [shared, board, transferred]) assert(local.asset(scope, id));
  assert.equal(await readFile(extra, 'utf8'), 'unmanaged');
  erase('b');
  await assert.rejects(access(root(shared)), { code: 'ENOENT' });
  await unlink(extra);
  const reopened = new Store(join(dir, 'local.sqlite'));
  try {
    assert.deepEqual(sweepArchivedSessions(reopened.db), []);
    await assert.rejects(access(root(exclusive)), { code: 'ENOENT' });
    for (const id of [board, transferred]) await access(join(root(id),'snapshot'));
  } finally { reopened.close(); }
});

test('nested historical forks preserve the original cutoff even after unscoped manual edits', async t => {
  const { store, dir, close } = await fixture();
  t.after(close);
  const service = new SessionService({ store, key: Buffer.alloc(32), normalize: m => m, checkRef() {} });
  const session: Session = {
    id: 'original', projectId: 'p1', messages: [], transcript: [], title: 'Parent',
    status: 'completed', createdAt: iso(2), updatedAt: iso(1),
  };
  store.put('session', OWNER, session);
  const workspace = (sessionId: string) => new SessionWorkspace(store, dir, {
    ownerId: OWNER, projectId: 'p1', sessionId,
  });
  const parent = workspace(session.id);
  function finish(id: string) {
    session.messages.push({ id, mode: 'demo', role: 'assistant', runId: id, text: id, at: iso(1) });
    service.finish(OWNER, session, {
      id, mode: 'demo', status: 'completed', startedAt: iso(2), endedAt: iso(1),
      sessionId: session.id, projectId: 'p1', text: id, prompt: id,
    });
  }
  finish('empty');
  const v1 = parent.capture('file', 'guide.md', 'first');
  parent.execute({ action: 'pin', id: v1.id, version: v1.version, value: true });
  finish('turn-1');
  parent.execute({ action: 'pin', id: v1.id, version: v1.version, value: false });
  const v2 = parent.capture('file', 'guide.md', 'second', v1);
  finish('turn-2');
  const v3 = parent.capture('file', 'guide.md', 'manual', v2);
  parent.execute({ action: 'archive', id: v3.id, version: v3.version, value: true });
  const branch = service.fork(OWNER, session.id, {});
  assert.equal(workspace(branch.id).text(v3), 'manual');
  assert.equal(workspace(branch.id).get(v3).archived, true);
  const snapshot = service.fork(OWNER, branch.id, { messageId: 'turn-2' });
  assert.equal(workspace(snapshot.id).text(v2), 'second');
  assert.equal(workspace(snapshot.id).get(v2).archived, false);
  assert.throws(() => workspace(snapshot.id).text(v3));
  const earlier = service.fork(OWNER, snapshot.id, { messageId: 'turn-1' });
  assert.equal(workspace(earlier.id).text(v1), 'first');
  assert.equal(workspace(earlier.id).get(v1).pinned, true);
  assert.throws(() => workspace(earlier.id).text(v2));
  const childEdit = workspace(earlier.id).capture('file', 'guide.md', 'child', v1);
  assert.equal(workspace(earlier.id).text(childEdit), 'child');
  assert.equal(parent.text(v2), 'second');
  const empty = service.fork(OWNER, earlier.id, { messageId: 'empty' });
  assert.throws(() => workspace(empty.id).text(v1));
  for (const id of [empty.id, earlier.id, snapshot.id, branch.id, session.id]) {
    const archived = service.patch(OWNER, id, { archived: true });
    deleteArchivedSession(store.db, OWNER, id, { archivedAt: archived.archivedAt!, revision: archived.revision! });
    if (id !== session.id) assert.equal(parent.text(v1), 'first');
  }
  assert.throws(() => service.persist(OWNER, session), { code: 'SESSION_CHANGED' });
  assert(!store.get('session', session.id, OWNER));
  assert(!store.db.prepare('SELECT 1 FROM workspace_blobs').get());
});

test('purge releases private trace bodies and shared media only after the last session, preserving audit events', async t => {
  const { store, close } = await fixture();
  t.after(close);
  const confirmation = { revision: 1, archivedAt: iso(10) };
  for (const id of ['left','right']) {
    store.put('session', OWNER, { id, projectId: 'p1', ...confirmation });
    store.put('trace-head', OWNER, { id, sessionId: id });
    store.put('trace-payload', OWNER, { id, text: JSON.stringify({ images: [{ $media: 'shared' }, { $media: id }] }) });
    store.put('trace-event', OWNER, { id, traceId: id, payloadRef: id });
    store.put('trace-blob', OWNER, { id, data: id });
  }
  store.put('trace-blob', OWNER, { id: 'shared', data: 'shared' });
  for (const id of ['left','right']) {
    deleteArchivedSession(store.db, OWNER, id, confirmation);
    assert(!store.get('trace-head', id, OWNER));
    assert(!store.get('trace-payload', id, OWNER));
    assert(!store.get('trace-blob', id, OWNER));
    assert(store.get('trace-event', id, OWNER));
    assert.equal(!!store.get('trace-blob','shared',OWNER), id === 'left');
  }
});
