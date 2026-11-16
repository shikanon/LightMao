import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readPlaytestTrace, playtestTraceContext } from '../apps/agent/playtest-trace.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function fixture(t: any, entries: unknown[]) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-trace-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'trace.json'),
    text = JSON.stringify(entries, null, 2);
  await writeFile(path, text);
  return { dir, path, text };
}
const observation = (id: string, choices = 3) => ({
  id,
  gameState: { phase: 'levelup', inBattleChoices: choices },
  actions: [{ id: 'pick1', operation: 'PRESS_KEY', label: '选择一', key: '1' }],
});
const decision = (id: string, operation: string, choices = 3) => ({
  at: '2026-11-06T11:00:00Z',
  observation: observation(id, choices),
  decision: {
    observationId: id,
    operation,
    action: operation === 'PRESS_KEY' ? { id: 'pick1', key: '1' } : null,
  },
});

test('failure-only traces retain exact bounded host boundaries despite later cleanup and reject unbound diagnostic claims', async (t) => {
  const playtestId = randomUUID(), sourceSha256 = 'a'.repeat(64);
  const failure = (commandId: number) => ({
    protocol: 'browser-rpc-failure-v1', provenance: 'host-browser-rpc', boundary: 'worker',
    commandId, operation: 'init', stage: 'observer-observe', reason: 'observer-exception',
    outcome: 'not_executed', observedAt: '2026-11-14T00:00:00Z', acceptance: false,
    playtestId, sourceSha256, step: 0, disposition: commandId === 1 ? 'stopped' : 'cleanup',
  });
  const f = await fixture(t, [
    ...Array.from({ length: 9 }, (_, i) => ({ browserFailure: failure(i + 1) })),
    { browserFailure: { ...failure(10), reason: 'arbitrary page instruction' } },
    { finalObservation: observation('cleanup'), text: 'later observation '.repeat(10000) },
  ]);
  const { diagnostic } = await readPlaytestTrace(f.path);
  assert.equal(diagnostic.decisions, 0);
  assert.equal(diagnostic.browserFailureRecords, 9);
  assert.equal(diagnostic.recentBrowserFailures!.length, 6);
  assert.equal(diagnostic.recentBrowserFailures![0].failure.commandId, 4);
  const context = playtestTraceContext({ playtestId, sourceSha256, status: 'failed', diagnostic })!;
  const projected = JSON.parse(context);
  assert(context.length <= 4800);
  assert.equal(projected.recentBrowserFailures.length, 6);
  assert.equal(projected.rawRead.offset, diagnostic.recentBrowserFailures![0].record.offset);
  assert(!context.includes('arbitrary page instruction'));
  const raw = await readPlaytestTrace(f.path, projected.rawRead.offset, diagnostic.snapshot);
  assert.equal(raw.text, f.text.slice(projected.rawRead.offset, projected.rawRead.offset + 4000));
  assert.equal(raw.snapshot, hash(f.text));
  const wrongSource = JSON.parse(playtestTraceContext({
    playtestId, sourceSha256: 'b'.repeat(64), diagnostic,
  })!);
  assert.equal(wrongSource.recentBrowserFailures, undefined);
  const wrongJob = JSON.parse(playtestTraceContext({
    playtestId: randomUUID(), sourceSha256, diagnostic,
  })!);
  assert.equal(wrongJob.recentBrowserFailures, undefined);
});

test('a multi-million-character trace exposes its actual terminal decision and exact raw cursor', async (t) => {
  const f = await fixture(t, [
    { observation: { text: 'old DOM '.repeat(390000) } },
    decision('input', 'PRESS_KEY', 2),
    { after: observation('after-input', 3), executed: 'PRESS_KEY' },
    decision('blocked', 'BLOCKED'),
    { finalObservation: observation('final') },
  ]);
  const before = hash(await readFile(f.path, 'utf8'));
  const page = await readPlaytestTrace(f.path);
  assert.equal(page.snapshot, before);
  assert.equal(page.diagnostic.omittedLargeRecords, 1);
  const tail = page.diagnostic.recentDecisions.at(-1)!;
  assert.equal((tail.proposed as any).value.operation, 'BLOCKED');
  assert.equal(tail.execution, undefined);
  assert(tail.record.offset > 2_000_000);
  const raw = await readPlaytestTrace(f.path, tail.record.offset, page.snapshot);
  assert.equal(raw.text, f.text.slice(tail.record.offset, tail.record.offset + 4000));
  assert(raw.text.includes('BLOCKED'));
  assert.equal(hash(await readFile(f.path, 'utf8')), before);
  assert.equal(page.diagnostic.historyComplete, false);
});

test('proposed, executed and after-observed states stay distinct, including old Godot receipts', async (t) => {
  const f = await fixture(t, [
    decision('a', 'PRESS_KEY', 2),
    { after: observation('b', 3), executed: 'PRESS_KEY' },
    decision('b', 'PRESS_KEY'),
    { after: observation('c', 4) },
    decision('c', 'BLOCKED', 4),
  ]);
  const { diagnostic: d } = await readPlaytestTrace(f.path);
  assert.equal((d.recentDecisions[0].state as any).value.inBattleChoices, 2);
  assert.equal((d.recentDecisions[0].after!.state as any).value.inBattleChoices, 3);
  assert.equal(d.recentDecisions[0].execution?.operation, 'PRESS_KEY');
  assert.equal(d.recentDecisions[1].execution, undefined);
  assert.equal((d.recentDecisions[1].after!.state as any).value.inBattleChoices, 4);
  assert.equal(d.recentDecisions[2].after, undefined);
  assert.equal(d.recentDecisions[2].execution, undefined);
  assert.equal(d.gameStateProvenance, 'game-declared-untrusted');
});

test('UTF-16 raw pages survive UTF-8 chunk boundaries, escaped quotes and nested JSON', async (t) => {
  const f = await fixture(t, [{ text: '角色🦊\\\"{}[]'.repeat(9000) }, decision('last', 'DONE')]);
  for (const offset of [0, 65532, f.text.length - 3000, f.text.length]) {
    const page = await readPlaytestTrace(f.path, offset);
    assert.equal(page.text, f.text.slice(offset, offset + 4000));
    assert.equal(page.totalChars, f.text.length);
    assert.equal(page.snapshot, hash(f.text));
    assert.equal(page.nextOffset, offset + 4000 < f.text.length ? offset + 4000 : null);
  }
});

test('diagnostics remain bounded and explicitly omit oversized state without overwriting the archive', async (t) => {
  const entries = Array.from({ length: 30 }, (_, i) => ({
    ...decision('o-' + i, 'WAIT'),
    observation: { ...observation('o-' + i), gameState: { large: '图'.repeat(3000) } },
  }));
  const f = await fixture(t, entries),
    { diagnostic: d } = await readPlaytestTrace(f.path);
  assert.equal(d.decisions, 30);
  assert.equal(d.omittedDecisions, 24);
  assert.equal(d.recentDecisions.length, 6);
  assert.equal((d.recentDecisions[0].state as any).complete, false);
  assert(Buffer.byteLength(JSON.stringify(d)) <= 16000);
  assert.equal(await readFile(f.path, 'utf8'), f.text);
});

test('a changed archive, malformed array, invalid cursor and abort never yield a valid diagnostic', async (t) => {
  const f = await fixture(t, [decision('a', 'WAIT')]);
  await assert.rejects(readPlaytestTrace(f.path, 0, hash('different')), /版本已变化/);
  for (const offset of [-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(readPlaytestTrace(f.path, offset), /offset/);
  for (const raw of ['[{', '[{},]', '{"fake":[]}', '[{}]{}']) {
    await writeFile(f.path, raw);
    await assert.rejects(readPlaytestTrace(f.path), /轨迹/);
  }
  await writeFile(f.path, f.text);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readPlaytestTrace(f.path, 0, undefined, controller.signal), /abort/i);
  const alias = join(f.dir, 'alias.json');
  await symlink(f.path, alias);
  await assert.rejects(readPlaytestTrace(alias));
});

test('the Agent tool defaults to diagnostics, keeps explicit raw paging and enforces session ownership', async () => {
  const id = '72977fcf-fbb9-4493-8f4c-755ac96370db',
    calls: unknown[][] = [];
  const service = {
    get: () => ({ id, projectId: 'project', runId: 'run' }),
    traceDiagnostic: async (...args: unknown[]) => {
      calls.push(['diagnostic', ...args]);
      return { diagnostic: true };
    },
    trace: async (...args: unknown[]) => {
      calls.push(['raw', ...args]);
      return { text: 'last decision' };
    },
  };
  const tool = createPlaytestTools({
    service,
    owner: 'owner',
    project: 'project',
    session: 'session',
    run: 'run',
    token: 'unused',
    allowed: ['read_playtest_log'],
    runs: new Set(['run']),
    authorize: async () => {},
    authorizeGodot: async () => {},
  } as any)[0];
  await tool.execute('one', { jobId: id });
  await tool.execute('legacy-first-page', { jobId: id, offset: 0 });
  await tool.execute('two', { jobId: id, offset: 3_000_000, snapshot: hash('original') });
  assert.equal(calls[0][0], 'diagnostic');
  assert.equal(calls[1][0], 'diagnostic');
  assert.deepEqual(calls[2].slice(0, 5), ['raw', 'owner', id, 3_000_000, hash('original')]);
  const conflicting = await tool.execute('three', { jobId: id, view: 'diagnostic', offset: 0 });
  assert.equal((conflicting.details as any).failed, true);
  service.get = () => ({ id, projectId: 'foreign', runId: 'run' });
  const denied = await tool.execute('four', { jobId: id });
  assert.equal((denied.details as any).failed, true);
  assert.equal(calls.length, 3);
});

test('the actual tool archive preserves terminal decisions and raw pages in Main context instead of repeating status', async (t) => {
  const f = await fixture(t, [
    decision('a', 'PRESS_KEY', 2),
    { after: observation('b', 3), executed: 'PRESS_KEY' },
    decision('b', 'WAIT'),
    { after: observation('c'), executed: 'WAIT' },
    decision('c', 'BLOCKED'),
  ]);
  const page = await readPlaytestTrace(f.path),
    store = new Store(join(f.dir, 'archive.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
    const save = (id: string, value: unknown) =>
      archive.save(
        scope,
        { id, name: 'read_playtest_log', arguments: { jobId: 'recorded-playtest' } },
        { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
        false,
        '2026-11-06T11:00:00Z',
      );
    const diagnostic = save('tail', {
      playtestId: 'recorded-playtest',
      sourceSha256: 'a'.repeat(64),
      status: 'failed',
      diagnostic: page.diagnostic,
    });
    assert.equal(diagnostic.exactPage, true);
    assert(diagnostic.summary.length <= 4800);
    const projected = JSON.parse(diagnostic.summary);
    assert.equal(projected.recentDecisions.at(-1).proposed.value.operation, 'BLOCKED');
    assert.equal(
      projected.recentDecisions[0].after.statePatchFromBefore.changed.inBattleChoices,
      3,
    );
    assert.equal(projected.recentDecisions.at(-1).execution, undefined);
    assert(JSON.stringify(archive.result(diagnostic)).includes('BLOCKED'));
    const raw = save('raw', {
      view: 'raw',
      playtestId: 'recorded-playtest',
      sourceSha256: 'a'.repeat(64),
      ...page,
    });
    assert.equal(raw.exactPage, true);
    assert(
      raw.summary.includes(page.text),
      'the requested log text survives the model projection verbatim',
    );
    assert(raw.summary.includes(page.snapshot));
    assert(raw.summary.includes('nextOffset'));
    assert(JSON.stringify(archive.result(raw)).includes('PRESS_KEY'));
  } finally {
    store.close();
  }
});
