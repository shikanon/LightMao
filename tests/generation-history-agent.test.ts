import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  allGenerationHistory,
  readGenerationHistoryPage,
} from '../apps/agent/generation-history.ts';
import type { GenerationHistoryPage } from '../packages/shared/generation-history.ts';
import type { GenerationJob } from '../packages/shared/types.ts';

const projectId = randomUUID(),
  sessionId = randomUUID();
const job = (overrides: Partial<GenerationJob> = {}): GenerationJob => ({
  id: randomUUID(),
  projectId,
  sessionId,
  kind: 'image',
  name: 'Historical original asset',
  requestId: randomUUID() + ':original',
  status: 'completed',
  model: 'fixture',
  createdAt: '2026-11-04T00:00:00.000Z',
  updatedAt: '2026-11-04T00:00:00.000Z',
  ...overrides,
});
const page = (overrides: Partial<GenerationHistoryPage> = {}): GenerationHistoryPage => ({
  protocol: 'generation-history-v1',
  items: [job()],
  nextCursor: null,
  complete: true,
  snapshotRowid: 3000,
  observedAt: '2026-11-04T00:00:00.000Z',
  ...overrides,
});

test('host complete scan follows all authenticated GET pages beyond recent UI history', async () => {
  const rows = Array.from({ length: 241 }, () => job());
  const calls: string[] = [];
  const result = await allGenerationHistory({
    projectId,
    sessionId,
    kind: 'image',
    get: async (path) => {
      calls.push(path);
      const url = new URL(path, 'http://fixture.invalid');
      assert.equal(url.pathname, '/api/generations/history');
      assert.equal(url.searchParams.get('limit'), '100');
      assert.equal(url.searchParams.get('projectId'), projectId);
      assert.equal(url.searchParams.get('sessionId'), sessionId);
      assert.equal(url.searchParams.get('kind'), 'image');
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const items = rows.slice(start, start + 100);
      const next = start + items.length;
      return page({
        items,
        complete: next >= rows.length,
        nextCursor: next >= rows.length ? null : String(next),
      });
    },
  });
  assert.deepEqual(result, rows);
  assert.equal(calls.length, 3);
});

test('local query validation, pre-cancel and cancellation during GET do not claim complete inventory', async () => {
  let gets = 0;
  const get = async () => {
    gets++;
    return page();
  };
  for (const options of [
    { projectId: 'invalid' },
    { projectId, sessionId: 'invalid' },
    { projectId, limit: 0 },
    { projectId, limit: 101 },
    { projectId, kind: 'music' as 'image' },
    { projectId, cursor: '' },
  ])
    await assert.rejects(readGenerationHistoryPage({ ...options, get }));
  assert.equal(gets, 0);
  await assert.rejects(allGenerationHistory({ projectId, get, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  assert.equal(gets, 0);
  const controller = new AbortController();
  await assert.rejects(
    allGenerationHistory({
      projectId,
      signal: controller.signal,
      get: async (_path, signal) => {
        assert.equal(signal, controller.signal);
        gets++;
        controller.abort();
        return page();
      },
    }),
    { name: 'AbortError' },
  );
  assert.equal(gets, 1);
});

test('scope mismatches, duplicate IDs and malformed complete/cursor pages never become a complete receipt set', async () => {
  const same = job();
  const invalid: unknown[] = [
    page({ items: [job({ projectId: randomUUID() })] }),
    page({ items: [job({ sessionId: randomUUID() })] }),
    page({ items: [job({ kind: 'video' })] }),
    page({ items: [same, same] }),
    page({ complete: true, nextCursor: 'not-terminal' }),
    page({ complete: false, nextCursor: null }),
    page({ complete: false, nextCursor: 'empty-next', items: [] }),
    page({ snapshotRowid: 0 }),
    page({ items: [job({ id: 'not-a-uuid' })] }),
    page({ items: [job({ requestId: 'not/a/request' })] }),
    {
      ...page(),
      items: [
        {
          id: randomUUID(),
          projectId,
          sessionId,
          requestId: 'partial-record',
          kind: 'image',
          status: 'completed',
        },
      ],
    },
    { ...page(), unknown: 'not a protocol field' },
  ];
  for (const raw of invalid)
    await assert.rejects(
      readGenerationHistoryPage({ projectId, sessionId, kind: 'image', get: async () => raw }),
    );
  await assert.rejects(
    readGenerationHistoryPage({
      projectId,
      cursor: 'same',
      get: async () => page({ complete: false, nextCursor: 'same' }),
    }),
    /没有前进/u,
  );
  await assert.rejects(
    readGenerationHistoryPage({
      projectId,
      limit: 1,
      get: async () => page({ items: [job(), job()] }),
    }),
    /条数/u,
  );
});

test('multi-page snapshot changes, repeated task IDs and nontrivial cursor cycles abort without partial success', async () => {
  const common = job();
  for (const replies of [
    [page({ complete: false, nextCursor: 'a' }), page({ snapshotRowid: 3001 })],
    [page({ items: [common], complete: false, nextCursor: 'a' }), page({ items: [common] })],
    [
      page({ complete: false, nextCursor: 'a' }),
      page({ complete: false, nextCursor: 'b' }),
      page({ complete: false, nextCursor: 'a' }),
    ],
  ]) {
    let calls = 0;
    await assert.rejects(
      allGenerationHistory({ projectId, get: async () => replies[calls++] }),
      /快照|重复|游标/u,
    );
    assert.equal(calls, replies.length);
  }
});

test('empty original history is complete, while backend errors propagate without list fallback or submit retry', async () => {
  assert.deepEqual(
    await allGenerationHistory({
      projectId,
      get: async () => page({ items: [], snapshotRowid: 0 }),
    }),
    [],
  );
  let calls = 0;
  await assert.rejects(
    allGenerationHistory({
      projectId,
      get: async () => {
        calls++;
        throw Object.assign(Error('history unsupported or original lookup failed'), {
          statusCode: 404,
        });
      },
    }),
    /unsupported/u,
  );
  assert.equal(calls, 1);
});
