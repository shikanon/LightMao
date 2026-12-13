import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { registerDesktopUiState } from '../apps/agent/desktop-ui-state.ts';
import { boards, topicFile, type Topic, type Board } from '../apps/web/src/features/official-resources.ts';

test('published files retain names and content across resource categories', async () => {
  const topics: Topic[] = (Object.keys(boards) as Board[]).map((board,i)=>({
    board, id:board, title:board, intro:'',format:i===0?'csv':i===1?'json':'txt',
    content:i===0?'a,b\\n1,2':i===1?'{}':'test'
  }));
  assert.equal(new Set(topics.map(t => t.id)).size, topics.length);
  assert.equal(new Set(topics.map(t => topicFile(t).name)).size, topics.length);
  for (const id of Object.keys(boards)) assert(topics.some(t => t.board === id));
  for (const topic of topics) {
    assert.match(topic.id, /^[a-z0-9-]{1,64}$/);
    const file = topicFile(topic);
    assert(!/[<>:"/\\|?*]/.test(file.name));
    assert(file.size > 0);
    assert.equal((await file.text()).replaceAll('\r\n', '\n'), topic.content);
    if (topic.format === 'json') JSON.parse(topic.content);
    if (topic.format === 'csv') {
      const widths = topic.content.split('\n').map(line => line.split(',').length);
      assert.equal(new Set(widths).size, 1, topic.id);
    }
  }
});

test('resource bookmarks survive restart and are separate per backend and user', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-boards-'));
  const url = '/local/resource-bookmarks';
  async function session(backend: string, owner: string, selected?: boolean) {
    const app = Fastify();
    const store = new Store(join(dir, 'test.sqlite'));
    try {
      registerDesktopUiState(app, {
        store, backend, actor: () => ({ id: owner }),
        access: async () => { throw Error('bookmarks do not belong to a chat'); },
      });
      const result = selected === undefined
        ? await app.inject({ method: 'GET', url })
        : await app.inject({ method: 'PATCH', url, payload: { topic: 'writing', selected } });
      assert.equal(result.statusCode, 200, result.body);
      return result.json();
    } finally {
      await app.close();
      store.close();
    }
  }
  try {
    assert.deepEqual(await session('one', 'alice', true), ['writing']);
    assert.deepEqual(await session('one', 'alice', true), ['writing']);
    assert.deepEqual(await session('two', 'alice'), []);
    assert.deepEqual(await session('one', 'bob'), []);
    assert.deepEqual(await session('one', 'alice'), ['writing']);
    assert.deepEqual(await session('one', 'alice', false), []);
    assert.deepEqual(await session('one', 'alice'), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
