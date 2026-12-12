import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectExperience } from '../apps/agent/project-experience.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { archiveMatches } from '../apps/agent/search-archive.ts';
import { semanticCapacity } from '../apps/agent/subagent-memory.ts';
import { execFileSync } from 'node:child_process';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-project-experience-')),
    path = join(dir, 'local.sqlite'),
    db = new Store(path);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, path, db, mem: new ProjectExperience(db) };
}
const scope = { ownerId: 'a', projectId: 'p', sessionId: 's', runId: 'r' };
test('fresh session gets only reviewed index; a sourced counterexample removes it without mutating the source', async (t) => {
  const { db, mem } = await fixture(t);
  const message = { id: 'm', text: 'old engine: 441; new engine: 472' };
  db.put('session', 'a', { id: 's', projectId: 'p', messages: [message] });
  const draft = {
    topic: 'Engine',
    text: 'Use 441',
    kind: 'message',
    ref: 'm',
    quote: 'old engine: 441',
  };
  const create = (a: unknown) => mem.note('a', 'p', 's', a, new Set());
  assert.throws(() => create({ ...draft, quote: 'missing' }));
  assert.throws(() => mem.note('a', 'other', 's', draft, new Set()));
  const n = create(draft);
  assert.equal(mem.index('a', 'p'), '');
  mem.review('a', 'p', n.id, 1, 'approved', 'read the original');
  assert.throws(() => mem.review('a', 'p', n.id, 1, 'retired', 'stale'));
  assert.equal(mem.index('b', 'p'), '');
  assert.equal(mem.index('a', 'other'), '');
  assert.ok(mem.index('a', 'p').includes('Engine'));
  assert.ok(!mem.index('a', 'p').includes('Use 441'));
  const reader = mem.tools('a', 'p', 'fresh-session', new Set(), true)[0];
  const r = await reader.execute('call', { id: n.id });
  assert.match(JSON.stringify(r.content), /old engine: 441/);
  const fix = create({ ...draft, text: 'Use 472', quote: 'new engine: 472', counterTo: n.id });
  assert.equal(mem.entry('a', 'p', n.id).backlinks[0].id, fix.id);
  assert.equal(mem.dream('a', 'p').disputed, 1);
  assert.equal(mem.index('a', 'p'), '');
  assert.equal(mem.dream('a', 'p').disputed, 0);
  assert.deepEqual(db.get<{ messages: unknown[] }>('session', 's', 'a')!.messages, [message]);
  mem.review('a', 'p', fix.id, 1, 'approved', 'migration confirmed');
  assert.ok(mem.index('a', 'p').includes(fix.id));
});
test('offline review checks a later user correction against the source even with intact original hashes', async (t) => {
  const { db, mem } = await fixture(t);
  const messages = [{ id: 'm', role: 'assistant', text: 'Engine requires 441' }];
  db.put('session', 'a', { id: 's', projectId: 'p', messages });
  const n = mem.note(
    'a',
    'p',
    's',
    { topic: 'Engine', text: 'Requires 441', kind: 'message', ref: 'm', quote: 'requires 441' },
    new Set(),
  );
  const fresh = mem.tools('a', 'p', 'other-session', new Set(), true)[0];
  await assert.rejects(fresh.execute('read', { id: n.id }));
  mem.review('a', 'p', n.id, 1, 'approved', 'matching receipt');
  messages.push({ id: 'm2', role: 'user', text: '更正：Engine 已经换到了 472。' });
  db.put('session', 'a', { id: 's', projectId: 'p', messages });
  mem.onSessionFinished('a', 'p', 's');
  await mem.runIdle(async () => {});
  const view = mem.entry('a', 'p', n.id);
  assert.equal(view.status, 'disputed');
  assert.match(view.reason, /472/);
  assert.ok(mem.inspect('a', 'p', n.id).originalStillMatches);
  assert.equal(mem.inspect('a', 'p', n.id).subsequent[0].id, 'm2');
  mem.review('a', 'p', n.id, view.revision, 'approved', 'corrected', 'Requires 472');
  assert.equal(mem.dream('a', 'p').disputed, 0);
});

test('search exact result offsets round-trip, continue at the fifth match, and reject hidden run refs', async (t) => {
  const { db, mem } = await fixture(t),
    archive = new ToolContextArchive(db);
  const text = 'İ☀😀\n'.repeat(1400) + 'ERROR_98 😀\n'.repeat(5);
  const d = archive.save(
    scope,
    { id: 'tool1', name: 'dump', arguments: {} },
    { content: [{ type: 'text', text }], details: {} },
    false,
    new Date().toISOString(),
  );
  const tool = archive.searcher(scope, new Set(['r']));
  const read = async (offset: number) =>
    JSON.parse(
      (
        await tool.execute('find', { ref: d.id, query: 'ERROR_\\d+', isRegex: true, offset })
      ).content
        .map((x) => (x.type === 'text' ? x.text : ''))
        .join(''),
    );
  const first = await read(0);
  assert.equal(first.matches.length, 4);
  const last = await read(first.nextOffset);
  assert.equal(last.matches.length, 1);
  assert.equal(last.nextOffset, null);
  for (const m of [...first.matches, ...last.matches])
    assert.equal(
      archive.read('a', 'p', d.id, { offset: m.offset, limit: m.end - m.offset, view: 'result' })
        .text,
      'ERROR_98',
    );
  await assert.rejects(
    archive.searcher(scope, new Set(['other'])).execute('bad', { ref: d.id, query: 'ERROR' }),
  );
  const args = { kind: 'tool', topic: 'error', text: 'inspect', quote: 'ERROR_98', ref: d.id };
  assert.throws(() => mem.note('a', 'p', 's', args, new Set(['other'])));
  assert.ok(mem.note('a', 'p', 's', args, new Set(['r'])).id);
  assert.throws(() => archiveMatches('a'.repeat(2000) + '!', '(a+)+$', true, 0), /超时/);
  assert.equal(archiveMatches('😀', '(?=.)', true, 0).matches.length, 1);
});
test('visible window is advisory and hard storage is measured in UTF-8 bytes, not host progress', () => {
  const v = semanticCapacity({
    facts: [],
    unknowns: [],
    attempts: [],
    next: [],
    externalTasks: [],
    assetHandoffs: [],
    notes: '经'.repeat(10000),
    hostProgress: { large: 'X'.repeat(200000) },
  });
  assert.ok(v.advisory);
  assert.ok(v.chars < 12000 && v.bytes > 30000 && v.bytes < v.maxBytes);
});
test('offline archive includes committed WAL records, restores immutable triggers, never overwrites outputs', async (t) => {
  const { db, path, dir } = await fixture(t);
  db.put('test', 'a', { id: 'seed', text: 'evidence '.repeat(8000) });
  db.db.exec(
    "CREATE TRIGGER guard BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT,'protected'); END;",
  );
  const cold = join(dir, 'cold.gz'),
    restore = join(dir, 'restored.db');
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, ['scripts/memory-storage.mjs', ...args], {
      stdio: 'pipe',
    }).toString();
  assert.ok(JSON.parse(cli('pack', path, cold)).bytes < 60000);
  cli('restore', cold, restore);
  assert.throws(() => cli('restore', cold, restore));
  const copy = new Store(restore);
  try {
    assert.deepEqual(copy.get('test', 'seed', 'a'), db.get('test', 'seed', 'a'));
    assert.throws(() => copy.remove('test', 'seed', 'a'), /protected/);
  } finally {
    copy.close();
  }
});

test('agent correction of a live note is immediate, auditable, confirmable and rollback-able', async (t) => {
  const { db, mem } = await fixture(t);
  db.put('session', 'a', {
    id: 's',
    projectId: 'p',
    messages: [
      { id: 'm1', role: 'assistant', text: 'Engine requires 441' },
      { id: 'm2', role: 'user', text: 'Migration done: Engine requires 472 now.' },
    ],
  });
  const n = mem.note(
    'a',
    'p',
    's',
    { topic: 'Engine', text: 'Use 441', kind: 'message', ref: 'm1', quote: 'requires 441' },
    new Set(),
  );
  mem.review('a', 'p', n.id, 1, 'approved', 'ok');
  assert.equal(mem.entry('a', 'p', n.id).revision, 2);

  // The correction must cite a real quote and the current revision.
  assert.throws(
    () =>
      mem.correct(
        'a',
        'p',
        's',
        {
          id: n.id,
          revision: 2,
          text: 'Use 472',
          kind: 'message',
          ref: 'm2',
          quote: 'not present',
          reason: 'wrong',
        },
        new Set(),
      ),
    /未包含该引文/,
  );
  assert.throws(
    () =>
      mem.correct(
        'a',
        'p',
        's',
        {
          id: n.id,
          revision: 1,
          text: 'Use 472',
          kind: 'message',
          ref: 'm2',
          quote: 'requires 472',
          reason: 'stale',
        },
        new Set(),
      ),
    /刷新/,
  );

  const out = mem.correct(
    'a',
    'p',
    's',
    {
      id: n.id,
      revision: 2,
      text: 'Use 472',
      kind: 'message',
      ref: 'm2',
      quote: 'requires 472',
      reason: 'user migration message proves 472',
    },
    new Set(),
  );
  assert.equal(out.note.revision, 3);
  assert.equal(out.note.status, 'approved');
  assert.equal(out.note.auditStatus, 'pending');
  assert.equal(out.note.source.ref, 'm2');
  // Live immediately: the corrected text is what reads and the title stays indexed.
  assert.equal(mem.entry('a', 'p', n.id).text, 'Use 472');
  assert.ok(mem.index('a', 'p').includes('Engine'));
  const queue = mem.queue('a', 'p');
  assert.equal(queue.corrections.length, 1);
  assert.equal(queue.corrections[0].noteRevision, 3);
  assert.equal(queue.corrections[0].topic, 'Engine');

  // Human rollback restores the exact pre-correction revision content/source.
  const back = mem.revertCorrection('a', 'p', n.id, 3, 'needs more evidence');
  assert.equal(back.revision, 4);
  assert.equal(back.text, 'Use 441');
  assert.equal(back.source.ref, 'm1');
  assert.equal(back.auditStatus, undefined);
  assert.equal(mem.entry('a', 'p', n.id).text, 'Use 441');
  assert.equal(mem.queue('a', 'p').corrections.length, 0);
  assert.equal(
    db.get<{ status: string }>('project-memory-correction-audit', out.auditId, 'a')?.status,
    'reverted',
  );
  const history = mem.history('a', 'p', n.id);
  assert.ok(history.some((h) => h.revision === 2 && h.text === 'Use 441'));
});

test('human confirm closes the correction audit', async (t) => {
  const { db, mem } = await fixture(t);
  db.put('session', 'a', {
    id: 's',
    projectId: 'p',
    messages: [
      { id: 'm1', role: 'assistant', text: 'Engine requires 441' },
      { id: 'm2', role: 'user', text: 'Engine requires 472 after upgrade.' },
    ],
  });
  const n = mem.note(
    'a',
    'p',
    's',
    { topic: 'Engine', text: 'Use 441', kind: 'message', ref: 'm1', quote: 'requires 441' },
    new Set(),
  );
  mem.review('a', 'p', n.id, 1, 'approved', 'ok');
  const out = mem.correct(
    'a',
    'p',
    's',
    {
      id: n.id,
      revision: 2,
      text: 'Use 472',
      kind: 'message',
      ref: 'm2',
      quote: 'requires 472',
      reason: 'upgrade note',
    },
    new Set(),
  );
  const confirmed = mem.confirmCorrection('a', 'p', n.id, 3);
  assert.equal(confirmed.auditStatus, 'confirmed');
  assert.equal(mem.queue('a', 'p').corrections.length, 0);
  assert.equal(
    db.get<{ status: string }>('project-memory-correction-audit', out.auditId, 'a')?.status,
    'confirmed',
  );
  // A stale audit revision is rejected; confirming twice is a no-op error.
  assert.throws(() => mem.confirmCorrection('a', 'p', n.id, 2), /刷新/);
  assert.throws(() => mem.confirmCorrection('a', 'p', n.id, 3), /没有待确认/);
});

test('locked notes reject model mutation but keep the counterexample objection channel', async (t) => {
  const { db, mem } = await fixture(t);
  db.put('session', 'a', {
    id: 's',
    projectId: 'p',
    messages: [
      { id: 'm1', role: 'assistant', text: 'Engine requires 441' },
      { id: 'm2', role: 'user', text: '更正：Engine requires 472 now.' },
    ],
  });
  const n = mem.note(
    'a',
    'p',
    's',
    { topic: 'Engine', text: 'Use 441', kind: 'message', ref: 'm1', quote: 'requires 441' },
    new Set(),
  );
  mem.review('a', 'p', n.id, 1, 'approved', 'ok');
  const locked = mem.setLocked('a', 'p', n.id, 2, true, 'curated');
  assert.equal(locked.locked, true);
  assert.equal(locked.revision, 3);

  assert.throws(
    () =>
      mem.correct(
        'a',
        'p',
        's',
        {
          id: n.id,
          revision: 3,
          text: 'Use 472',
          kind: 'message',
          ref: 'm2',
          quote: 'requires 472',
          reason: 'new evidence',
        },
        new Set(),
      ),
    /人工锁定/,
  );

  const writeTools = mem.tools('a', 'p', 's', new Set(), false);
  assert.ok(writeTools.some((x) => x.name === 'correct_project_memory'));
  const dispute = writeTools.find((x) => x.name === 'dispute_project_memory')!;
  await assert.rejects(
    dispute.execute('call', { id: n.id, revision: 3, reason: 'changed' }),
    /人工锁定/,
  );
  // Read-only sessions never receive write tools.
  assert.deepEqual(
    mem.tools('a', 'p', 's', new Set(), true).map((x) => x.name),
    ['project_memory'],
  );

  // The model can still file an evidence-backed counterexample candidate.
  const fix = mem.note(
    'a',
    'p',
    's',
    {
      topic: 'Engine',
      text: 'Use 472',
      kind: 'message',
      ref: 'm2',
      quote: 'requires 472',
      counterTo: n.id,
    },
    new Set(),
  );
  assert.ok(fix.id);

  // Offline review must not mutate a locked note; it queues human attention.
  const pass = mem.dream('a', 'p');
  assert.equal(pass.disputed, 0);
  assert.ok(pass.attention >= 1);
  const view = mem.entry('a', 'p', n.id);
  assert.equal(view.status, 'approved');
  assert.equal(view.locked, true);
  assert.ok(mem.queue('a', 'p').attention.length >= 1);

  // Unlocking restores the model correction path.
  mem.setLocked('a', 'p', n.id, view.revision, false);
  const rev = mem.entry('a', 'p', n.id).revision;
  const out = mem.correct(
    'a',
    'p',
    's',
    {
      id: n.id,
      revision: rev,
      text: 'Use 472',
      kind: 'message',
      ref: 'm2',
      quote: 'requires 472',
      reason: 'unlocked and re-evidenced',
    },
    new Set(),
  );
  assert.equal(out.note.auditStatus, 'pending');
});
