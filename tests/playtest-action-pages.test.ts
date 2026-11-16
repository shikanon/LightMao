import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readPlaytestTrace } from '../apps/agent/playtest-trace.ts';
import {
  readPlaytestActionPage, playtestActionPageContext, ACTION_PAGE_BYTES,
} from '../apps/agent/playtest-action-pages.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const scope = () => ({
  playtestId: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(),
  sourceSha256: 'a'.repeat(64),
});
const noCapture = async () => ({ status: 'unknown' as const, reason: 'no-same-source-capture' as const });
async function fixture(t: any, records: unknown[]) {
  const root = await mkdtemp('/tmp/lm-action-page-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'trace.json'), text = JSON.stringify(records, null, 2);
  await writeFile(path, text);
  return { root, path, text };
}
const observation = (id: string, phase: string) => ({
  id, gameState: { phase, built: ['增益甲', '增益乙'], hp: 10 },
  actions: [{ id: 'start', operation: 'PRESS_KEY', key: 'SPACE' }],
});
const decision = (id: string, operation = 'WAIT') => ({
  at: '2026-11-15T00:00:00Z', observation: observation(id, 'draft'),
  decision: { observationId: id, operation, action: { id: 'start', key: 'SPACE' } },
});

test('chronological selection retains early executed inputs after more than six waits', async (t) => {
  const root = await mkdtemp('/tmp/lm-action-page-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const observation = (id: string, phase: string) => ({
    id, gameState: { phase }, actions: [{ id: 'start', operation: 'PRESS_KEY', key: 'SPACE' }],
  });
  const records: unknown[] = [{
    at: '2026-11-15T00:00:00Z', observation: observation('before', 'ready'),
    decision: { observationId: 'before', operation: 'PRESS_KEY',
      action: { id: 'start', operation: 'PRESS_KEY', key: 'SPACE' } },
  }, { after: observation('after', 'battle'), executed: 'PRESS_KEY' }];
  for (let i = 0; i < 10; i++) records.push({
    observation: observation('wait-' + i, 'battle'),
    decision: { observationId: 'wait-' + i, operation: 'WAIT' },
  });
  const path = join(root, 'trace.json');
  await writeFile(path, JSON.stringify(records, null, 2));
  const page = await readPlaytestTrace(path, 0, undefined, undefined, { offset: 0, limit: 2 });
  assert.equal(page.diagnostic.recentDecisions.length, 6);
  assert.equal(page.actionRecords?.length, 2, 'chronological action records are unavailable');
  assert.equal(page.actionRecords![0].execution!.operation, 'PRESS_KEY');
  assert.equal((page.actionRecords[0].after!.state as any).value.phase, 'battle');
});

test('all decisions page in order with distinct raw coordinates, captures and exact Main projection', async (t) => {
  const records = [decision('early', 'PRESS_KEY'),
    { after: observation('after-early', 'battle'), executed: 'PRESS_KEY' }];
  for (let i = 0; i < 200; i++) records.push(decision('wait-' + i));
  const f = await fixture(t, records), source = scope(), pages: any[] = [], items: any[] = [];
  let cursor: any = { offset: 0 };
  const link = async (id: string) => id === 'early' ? {
    status: 'available' as const, id: 'capture-0', sha256: 'b'.repeat(64), bytes: 100,
    observedAt: '2026-11-15T00:00:00Z', capturedAt: '2026-11-15T00:00:01Z', seconds: 1,
  } : noCapture();
  do {
    const page = await readPlaytestActionPage(f.path, source, { ...cursor, limit: 8 }, link);
    assert(Buffer.byteLength(JSON.stringify(page)) <= ACTION_PAGE_BYTES);
    assert.equal(page.snapshot, sha(f.text));
    assert.equal(playtestActionPageContext(page), JSON.stringify(page));
    pages.push(page); items.push(...page.rows); cursor = page.nextCursor;
  } while (cursor);
  assert.equal(items.length, 201);
  assert.deepEqual(items.map(row => row.index), Array.from({ length: 201 }, (_, i) => i));
  assert.equal(items[0].execution.operation, 'PRESS_KEY');
  assert.equal(items[0].before.capture.status, 'available');
  assert.equal(items[0].after.capture.status, 'unknown');
  assert.equal(items[0].after.state.value.phase, 'battle');
  assert.equal(items[1].execution, undefined);
  assert.deepEqual(items[0].before.state.value.built, ['增益甲', '增益乙']);
  for (const item of items) {
    const original = JSON.parse(f.text.slice(item.record.offset, item.record.end));
    assert.deepEqual(item.proposed.value, original.decision);
  }
  const store = new Store(join(f.root, 'archive.sqlite'));
  try {
    const archive = new ToolContextArchive(store);
    const detail = archive.save({ ownerId: randomUUID(), projectId: source.projectId,
      sessionId: source.sessionId, runId: randomUUID() }, {
      id: 'actions', name: 'read_playtest_log',
      arguments: { jobId: source.playtestId, view: 'actions' },
    }, { content: [{ type: 'text', text: JSON.stringify(pages[0]) }], details: {} },
    false, '2026-11-15T00:00:02Z');
    assert.equal(detail.exactPage, true);
    assert.equal(detail.summary, JSON.stringify(pages[0]));
  } finally { store.close(); }
  assert.equal(await readFile(f.path, 'utf8'), f.text);
});

test('large records, absent execution and incomplete states remain explicitly unknown', async (t) => {
  const f = await fixture(t, [
    { observation: { text: 'ignored🦊'.repeat(50000) }, decision: { operation: 'PRESS_KEY' } },
    decision('old-godot', 'PRESS_KEY'), { after: observation('old-after', 'battle') },
    { ...decision('huge-state'), observation: {
      ...observation('huge-state', 'battle'), gameState: { original: '状态'.repeat(3000) },
    } },
    decision('last', 'DONE'),
  ]);
  const page = await readPlaytestActionPage(f.path, scope(), { limit: 8 }, noCapture);
  assert.equal(page.total, 3);
  assert.equal(page.omittedLargeRecords, 1);
  assert.equal(page.rows[0].execution, undefined);
  assert.equal(page.rows[0].after!.record.index, 2);
  assert.equal((page.rows[1].before.state as any).complete, false);
  assert.equal(page.rows[2].after, undefined);
  assert.equal(page.acceptance, false);
  const record = page.rows[0].record;
  const raw = await readPlaytestTrace(f.path, record.offset, page.snapshot);
  assert.equal(raw.text, f.text.slice(record.offset, record.offset + 4000));
});

test('cursor changes, invalid projections, aborted reads and mismatched capture data are rejected', async (t) => {
  const f = await fixture(t, [decision('first'), decision('second')]), source = scope();
  const first = await readPlaytestActionPage(f.path, source, { limit: 1 }, noCapture);
  for (const options of [{ offset: 1 }, { offset: -1 }, { offset: 0, limit: 9 },
    { offset: 999, snapshot: first.snapshot }])
    await assert.rejects(readPlaytestActionPage(f.path, source, options, noCapture));
  await writeFile(f.path, f.text + ' ');
  await assert.rejects(readPlaytestActionPage(f.path, source, first.nextCursor!, noCapture), /版本已变化/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readPlaytestActionPage(f.path, source, {}, noCapture, controller.signal), /abort/i);
  await assert.rejects(readPlaytestActionPage(f.path, source, {}, async () => ({
    status: 'available', id: '../file', sha256: 'bad', bytes: 100, capturedAt: 'today', seconds: 1,
  } as any)));
  for (const bad of [
    { ...first, returned: 0 }, { ...first, nextCursor: { offset: 1, snapshot: 'b'.repeat(64) } },
    { ...first, acceptance: true }, { ...first, rows: [{ ...first.rows[0], index: 10 }] },
    { ...first, rows: [{ ...first.rows[0], execution: { operation: 'PRESS_KEY', recordIndex: 1 } }] },
    { ...first, rows: [{ ...first.rows[0], record: { index: 0, offset: 0, end: first.totalChars + 1 } }] },
  ]) assert.equal(playtestActionPageContext(bad), undefined);
});

test('action tool keeps its own session and cursor parameters separate from other log views', async () => {
  const source = scope(), calls: any[] = [], owner = randomUUID(), run = randomUUID();
  const service = {
    get: () => ({ id: source.playtestId, projectId: source.projectId, sessionId: source.sessionId, runId: run }),
    traceActions: async (...args: any[]) => { calls.push(args); return { read: true }; },
  };
  const tool = createPlaytestTools({
    service, owner, project: source.projectId, session: source.sessionId, run, token: '',
    allowed: ['read_playtest_log'], runs: new Set([run]),
    authorize: async () => {}, authorizeGodot: async () => {},
  } as any)[0];
  const invoke = (extra: any) => tool.execute('read', { jobId: source.playtestId, ...extra });
  assert(!(await invoke({ view: 'actions', limit: 2 })).details?.failed);
  assert.deepEqual(calls[0].slice(0, 3), [owner, source.playtestId, { offset: 0, limit: 2, snapshot: undefined }]);
  for (const extra of [{ view: 'raw', limit: 2 }, { view: 'actions', assetPath: 'image.png' },
    { view: 'actions', limit: 9 }, { view: 'actions', captureIds: ['capture-0'] }])
    assert((await invoke(extra)).details?.failed);
  service.get = () => ({ id: source.playtestId, projectId: source.projectId, sessionId: randomUUID(), runId: run });
  assert((await invoke({ view: 'actions' })).details?.failed);
  assert.equal(calls.length, 1);
});
