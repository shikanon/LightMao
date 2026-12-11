import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import {
  archiveFtsStatus,
  ensureArchiveFts,
  rebuildArchiveFts,
  searchArchiveFts,
} from '../apps/agent/archive-fts.ts';

const OWNER = 'owner-1';
const PROJECT = 'proj-1';
const SESSION = 'sess-1';
const RUN = 'run-1';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-fts-'));
  const store = new Store(join(dir, 'local.sqlite'));
  return {
    dir,
    store,
    async close() {
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function seedArchive(
  store: Store,
  id: string,
  text: string,
  extra: { owner?: string; project?: string; session?: string; run?: string; at?: string } = {},
) {
  const owner = extra.owner ?? OWNER;
  store.put('tool-detail', owner, {
    id,
    ownerId: owner,
    projectId: extra.project ?? PROJECT,
    sessionId: extra.session ?? SESSION,
    runId: extra.run ?? RUN,
    toolCallId: 'tc-' + id,
    name: 'read_file',
    argsSummary: '',
    summary: '',
    isError: false,
    state: 'completed',
    originalChars: text.length,
    retainedChars: text.length,
    payloadChars: text.length,
    sha256: 'x',
    at: extra.at ?? '2026-12-01T00:00:00.000Z',
    version: 1,
  });
  store.put('tool-payload', owner, { id, text });
}

test('FTS5 indexes archived originals and finds English + CJK substrings', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'ref-a', 'The renderer decision uses a trusted shadow map pipeline.');
    seedArchive(f.store, 'ref-b', '我们需要实现离线纠错整合与人工确认流程');
    const status = await rebuildArchiveFts(f.store.db);
    assert.equal(status.indexed, 2);
    assert.equal(status.total, 2);

    const en = searchArchiveFts(f.store.db, { owner: OWNER, query: 'shadow map' });
    assert.equal(en.engine, 'fts5-trigram');
    assert.deepEqual(en.matches.map((m) => m.ref), ['ref-a']);
    assert.match(en.matches[0].snippet, /shadow map/);

    const cjk = searchArchiveFts(f.store.db, { owner: OWNER, query: '离线纠错整合' });
    assert.deepEqual(cjk.matches.map((m) => m.ref), ['ref-b']);

    // A >=3 char literal that does not exist returns nothing.
    const none = searchArchiveFts(f.store.db, { owner: OWNER, query: 'zzzzz' });
    assert.equal(none.matches.length, 0);
  } finally {
    await f.close();
  }
});

test('triggers keep the index fresh for insert/update/delete without rebuild', async () => {
  const f = await fixture();
  try {
    ensureArchiveFts(f.store.db);
    seedArchive(f.store, 'ref-live', 'initial unique phrase alpha');
    let r = searchArchiveFts(f.store.db, { owner: OWNER, query: 'unique phrase' });
    assert.deepEqual(r.matches.map((m) => m.ref), ['ref-live']);

    // Update payload text via Store upsert.
    f.store.put('tool-payload', OWNER, { id: 'ref-live', text: 'completely different beta content' });
    assert.equal(searchArchiveFts(f.store.db, { owner: OWNER, query: 'unique phrase' }).matches.length, 0);
    assert.deepEqual(
      searchArchiveFts(f.store.db, { owner: OWNER, query: 'different beta' }).matches.map((m) => m.ref),
      ['ref-live'],
    );

    // Delete removes the FTS row.
    f.store.remove('tool-payload', 'ref-live', OWNER);
    assert.equal(searchArchiveFts(f.store.db, { owner: OWNER, query: 'different beta' }).matches.length, 0);
    assert.equal(archiveFtsStatus(f.store.db).indexed, 0);
  } finally {
    await f.close();
  }
});

test('search is scoped by owner/project/session and visible runs', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'ref-1', 'shared keyword quantum', { owner: OWNER, project: PROJECT, run: 'run-1' });
    seedArchive(f.store, 'ref-2', 'shared keyword quantum', { owner: OWNER, project: 'other-project', run: 'run-2' });
    seedArchive(f.store, 'ref-3', 'shared keyword quantum', { owner: 'other-owner', project: PROJECT, run: 'run-3' });
    await rebuildArchiveFts(f.store.db);

    const byProject = searchArchiveFts(f.store.db, { owner: OWNER, projectId: PROJECT, query: 'quantum' });
    assert.deepEqual(byProject.matches.map((m) => m.ref).sort(), ['ref-1']);

    const byRuns = searchArchiveFts(f.store.db, {
      owner: OWNER, projectId: PROJECT, query: 'quantum', runIds: new Set(['run-1']),
    });
    assert.deepEqual(byRuns.matches.map((m) => m.ref), ['ref-1']);

    const noRuns = searchArchiveFts(f.store.db, {
      owner: OWNER, query: 'quantum', runIds: new Set(),
    });
    assert.equal(noRuns.matches.length, 0);

    const ownerOnly = searchArchiveFts(f.store.db, { owner: OWNER, query: 'quantum' });
    assert.deepEqual(ownerOnly.matches.map((m) => m.ref).sort(), ['ref-1', 'ref-2']);
  } finally {
    await f.close();
  }
});

test('short queries use a bounded scan and still respect scope', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'ref-s', 'abcdefghij content');
    await rebuildArchiveFts(f.store.db);
    const r = searchArchiveFts(f.store.db, { owner: OWNER, query: 'ab' });
    assert.equal(r.engine, 'short-scan');
    assert.deepEqual(r.matches.map((m) => m.ref), ['ref-s']);
  } finally {
    await f.close();
  }
});

test('a corpus that has never been rebuilt falls back to the bounded scan with lag', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'ref-unbuilt', 'unbuilt distinctive keyword zephyr');
    // Intentionally do NOT ensure/rebuild: simulate an upgraded DB.
    const r = searchArchiveFts(f.store.db, { owner: OWNER, query: 'zephyr' });
    assert.equal(r.engine, 'scan-unbuilt');
    assert.deepEqual(r.matches.map((m) => m.ref), ['ref-unbuilt']);
    assert.ok((r.indexLag ?? 0) >= 1);
  } finally {
    await f.close();
  }
});

test('rebuild is idempotent and reports lag before rebuild', async () => {
  const f = await fixture();
  try {
    // Before the index exists, status reports every payload as missing.
    seedArchive(f.store, 'ref-a', 'rebuild marker one');
    assert.equal(archiveFtsStatus(f.store.db).missing, 1);
    await rebuildArchiveFts(f.store.db);
    await rebuildArchiveFts(f.store.db);
    const status = archiveFtsStatus(f.store.db);
    assert.equal(status.indexed, 1);
    assert.equal(status.payloads, 1);
    assert.equal(status.missing, 0);

    // A payload inserted before ensure but with the table present is indexed by trigger.
    ensureArchiveFts(f.store.db);
    seedArchive(f.store, 'ref-b', 'rebuild marker two');
    assert.equal(archiveFtsStatus(f.store.db).missing, 0);
  } finally {
    await f.close();
  }
});

test('a rebuild keeps the index synchronized with writes and searches between batches', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'ref-first', 'first branch marker');
    seedArchive(f.store, 'ref-second', 'obsolete branch marker');
    seedArchive(f.store, 'ref-third', 'third branch marker');
    const progress = await rebuildArchiveFts(f.store.db, {
      batchSize: 1,
      onProgress: ({ indexed }) => {
        if (indexed !== 1) return;
        f.store.remove('tool-payload', 'ref-first', OWNER);
        f.store.put('tool-payload', OWNER, { id: 'ref-second', text: 'updated branch marker' });
        seedArchive(f.store, 'ref-arrival', 'new branch marker');
        assert.equal(searchArchiveFts(f.store.db, { owner: OWNER, query: 'updated branch' }).matches.length, 1);
      },
    });
    assert.deepEqual(progress, { indexed: 3, total: 3 });
    const result = searchArchiveFts(f.store.db, { owner: OWNER, query: 'branch marker' });
    assert.deepEqual(result.matches.map((m) => m.ref).sort(), ['ref-arrival', 'ref-second', 'ref-third']);
    assert.equal(archiveFtsStatus(f.store.db).missing, 0);
  } finally {
    await f.close();
  }
});

test('partial index merges old and new hits within scope and paginates across backfill', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'old-visible', 'original zeta report');
    seedArchive(f.store, 'old-other-run', 'original zeta report', { run: 'run-2' });
    seedArchive(f.store, 'old-other-session', 'original zeta report', { session: 'sess-2' });
    seedArchive(f.store, 'old-other-project', 'original zeta report', { project: 'proj-2' });
    seedArchive(f.store, 'old-other-owner', 'original zeta report', { owner: 'owner-2' });
    const scope = { owner: OWNER, projectId: PROJECT, sessionId: SESSION, runIds: new Set([RUN]), query: 'zeta' };
    const refs = (opts = {}) => searchArchiveFts(f.store.db, { ...scope, ...opts }).matches.map((m) => m.ref);
    assert.deepEqual(refs(), ['old-visible']);

    seedArchive(f.store, 'new-unrelated', 'different record');
    assert.deepEqual(refs(), ['old-visible']);
    assert.equal(searchArchiveFts(f.store.db, scope).indexLag, 1);
    seedArchive(f.store, 'new-visible', 'latest zeta result');
    const first = searchArchiveFts(f.store.db, { ...scope, limit: 1 });
    assert.equal(first.engine, 'hybrid');
    assert.deepEqual(first.matches.map((m) => m.ref), ['new-visible']);
    assert.ok(first.nextCursor);
    assert.deepEqual(refs({ limit: 1, offset: 1 }), ['old-visible']);

    await rebuildArchiveFts(f.store.db, {
      batchSize: 1,
      onProgress: () => assert.deepEqual(refs({ limit: 1, cursor: first.nextCursor }), ['old-visible']),
    });
    assert.deepEqual(refs({ limit: 1, cursor: first.nextCursor }), ['old-visible']);
    assert.deepEqual(refs(), ['new-visible', 'old-visible']);
    assert.equal(searchArchiveFts(f.store.db, scope).coverage.complete, true);
  } finally {
    await f.close();
  }
});

test('a bounded fallback describes incomplete coverage and continues even with no hits in the first window', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'old-visible', 'known zephyr report');
    for (let i = 0; i < 400; i++) seedArchive(f.store, 'filler-' + i, 'no match here');
    ensureArchiveFts(f.store.db);
    seedArchive(f.store, 'new-unrelated', 'still no match');
    const query = { owner: OWNER, projectId: PROJECT, runIds: new Set([RUN]), query: 'zephyr' };
    const first = searchArchiveFts(f.store.db, query);
    assert.deepEqual(first.matches, []);
    assert.equal(first.coverage.complete, false);
    assert.equal(first.coverage.stopReason, 'row-limit');
    assert.equal(first.coverage.scannedPayloads, 400);
    assert.equal(first.hasMore, true);
    assert.ok(first.nextCursor);
    const older = searchArchiveFts(f.store.db, { ...query, cursor: first.nextCursor });
    assert.deepEqual(older.matches.map((m) => m.ref), ['old-visible']);
    assert.equal(older.coverage.complete, true);
    assert.equal(older.hasMore, false);
  } finally {
    await f.close();
  }
});

test('interrupted backfill resumes committed batches after the database reopens', async () => {
  const f = await fixture();
  try {
    seedArchive(f.store, 'one', 'old keyword one');
    seedArchive(f.store, 'two', 'old keyword two');
    seedArchive(f.store, 'three', 'old keyword three');
    const controller = new AbortController();
    await assert.rejects(rebuildArchiveFts(f.store.db, {
      batchSize: 1,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }), { name: 'AbortError' });
    assert.equal(archiveFtsStatus(f.store.db).indexed, 1);

    const reopened = new Store(join(f.dir, 'local.sqlite'));
    try {
      const batches: number[] = [];
      assert.deepEqual(await rebuildArchiveFts(reopened.db, {
        batchSize: 1, onProgress: (p) => batches.push(p.indexed),
      }), { indexed: 3, total: 3 });
      assert.deepEqual(batches, [2, 3]);
      assert.deepEqual(searchArchiveFts(reopened.db, { owner: OWNER, query: 'old keyword' }).matches.map((m) => m.ref),
        ['three', 'two', 'one']);
    } finally {
      reopened.close();
    }
  } finally {
    await f.close();
  }
});
