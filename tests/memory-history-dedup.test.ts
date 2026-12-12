import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { mineMemoryHistory, historySnapshots } from '../apps/agent/memory-history-learning.ts';
import type { DreamComplete } from '../apps/agent/project-dream-candidates.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'history-input-'));
  const file = join(dir, 'db');
  const db = new Store(file);
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = 'owner', project = 'project';
  const add = (id: string, state: Record<string, unknown> = {}) => {
    db.put('session', owner, { id, projectId: project, status: 'completed', updatedAt: '2026-12-01',
      messages: [{ id: 'msg-' + id, role: 'assistant', text: '共享类型需要先生成再构建。' }], ...state });
    const text = JSON.stringify({ result: { content: [{ type: 'text',
      text: 'TypeScript reports TS7016: unable to resolve declaration file' }] } });
    db.put('tool-detail', owner, { id: 'tool-' + id, projectId: project, sessionId: id,
      state: 'failed', isError: true, payloadChars: text.length, sha256: memoryContentSha(text) });
    db.put('tool-payload', owner, { id: 'tool-' + id, text });
  };
  return { db, file, owner, project, add };
}

test('same history inputs share one model execution across callers, restarts and empty results', async t => {
  const { db, file, owner, project, add } = await fixture(t);
  add('a'); add('b');
  let release!: () => void;
  const barrier = new Promise<void>(r => { release = r; });
  let calls = 0;
  const complete: DreamComplete = async () => { calls++; await barrier; return { text: '{"findings":[]}' }; };
  const opts = { complete, notes: [] };
  const parallel = new Store(file);
  try {
    const first = mineMemoryHistory(db, owner, project, 8, opts);
    const second = mineMemoryHistory(parallel, owner, project, 8, opts);
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 1);
    release();
    assert.equal((await first).findings, 0);
    assert.equal((await second).findings, 0);
  } finally { release(); parallel.close(); }
  const reopened = new Store(file);
  try {
    await mineMemoryHistory(reopened, owner, project, 8, opts);
    assert.equal(calls, 1);
    await mineMemoryHistory(reopened, owner, project, 8, { ...opts, notes: [{ id: 'rule', title: '修订规则', text: '新依据' }] });
    assert.equal(calls, 2);
    // Same excerpt, new full source hash: approval cannot lean on the old result.
    add('a', { updatedAt: '2026-12-02', messages: [{ id:'msg-a', role:'assistant', text:'共享类型需要先生成再构建。后来的解释。' }] });
    await mineMemoryHistory(reopened, owner, project, 8, opts);
    assert.equal(calls, 3);
  } finally { reopened.close(); }
});

test('retained-away payloads and no-longer-completed sessions cannot substantiate a new offline candidate', async t => {
  const { db, owner, project, add } = await fixture(t);
  add('old');
  assert.equal((await mineMemoryHistory(db, owner, project)).findings, 0);
  db.remove('tool-payload', 'tool-old', owner);
  add('fresh');
  assert.equal((await mineMemoryHistory(db, owner, project)).findings, 0);
  add('fresh', { status: 'running', activeRunId: 'resume' });
  add('third');
  assert.equal((await mineMemoryHistory(db, owner, project)).findings, 0);
  assert.equal(historySnapshots(db, owner, project).length, 0);
  add('fourth');
  assert.equal((await mineMemoryHistory(db, owner, project)).findings, 1);
  assert.deepEqual(new Set(historySnapshots(db, owner, project)[0].findings[0].sources.map(s => s.sessionId)),
    new Set(['third', 'fourth']));
});

test('a source removed during inference invalidates the returned finding', async t => {
  const { db, owner, project, add } = await fixture(t);
  add('a'); add('b');
  const result = await mineMemoryHistory(db, owner, project, 8, { notes: [], complete: async ({prompt}) => {
    const samples = JSON.parse(prompt).samples as { sample: number; text: string; kind: string }[];
    const evidence = samples.filter(s => s.kind === 'message').map(s => ({ sample: s.sample, quote: s.text }));
    db.remove('session', 'b', owner);
    return { text: JSON.stringify({ findings: [{ title: '类型生成', claim: '共享包需要先生成类型才能构建。', tags: [], evidence }] }) };
  }});
  assert.equal(result.findings, 0);
  assert.equal(historySnapshots(db, owner, project).length, 0);
});
