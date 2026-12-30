import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { MemoryDelivery } from '../apps/agent/project-memory-delivery.ts';
import { detailMemoryPage } from '../apps/agent/project-memory-page.ts';
import { projectMemoryIntent } from '../apps/agent/capability-context.ts';
import { ToolContextArchive, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import { assignMemory, grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import type { AgentGoal, AgentPlan } from '../packages/shared/types.ts';

test('archive and final request carry all ranked IDs, exact versioned text, unbroken emoji and source metadata', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'delivery-'));
  const root = join(dir, 'root');
  const notes = join(root, 'memory', 'decisions');
  await mkdir(notes, { recursive: true });
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
  const { ownerId: owner, projectId: project, sessionId: session, runId: run } = scope;
  await grantMemoryProject(store, owner, project, root);
  const files = new ProjectMemoryFiles(store, root);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const archive = new ToolContextArchive(store);
  const delivery = new MemoryDelivery((ids, access, phase) =>
    intake.recordRecall(owner, project, run, ids, access, phase),
  );
  const tool = files.tools(owner, project, session, (...args) => delivery.prepare(...args))[0];
  const metrics = () =>
    intake.metrics(owner, project).usage as {
      recalled: number;
      delivered: number;
      read: number;
      cited: number;
    };
  const body = '🎮"\\\n'.repeat(1100) + '首帧缓存 TS9912 RenderCacheV2 最后一句';
  for (let i = 0; i < 12; i++)
    await writeFile(
      join(notes, i + '.md'),
      ['---', 'title: 规则' + i, 'category: decisions', '---', body + i].join('\n'),
    );
  const ids = new Set<string>();
  for (const n of await files.list(owner, project, '', 0, 50)) {
    await files.review(owner, project, n.id, n.revision, 'approved');
    ids.add(n.id);
  }
  assert.equal(ids.size, 12);
  let serial = 0;
  async function call(args: object) {
    const id = 'call-' + ++serial;
    const result = await tool.execute(id, args);
    const detail = archive.save(
      scope,
      { id, name: tool.name, arguments: args },
      result,
      false,
      new Date().toISOString(),
    );
    const raw = (result.content[0] as { text: string }).text;
    assert.ok(raw.length <= TOOL_CONTEXT_LIMITS.page);
    assert.equal(detail.summary, raw);
    const message = { role: 'tool', tool_call_id: id, content: archive.modelText(detail) };
    if (serial === 1) {
      delivery.observe({
        messages: [
          { ...message, role: 'user' },
          { ...message, tool_call_id: 'spoofed' },
        ],
      });
      assert.equal(metrics().delivered, 0);
      intake.recordCitations(
        owner,
        project,
        run,
        '[memory:' + JSON.parse(raw).memories[0].id + ']',
      );
      assert.equal(metrics().cited, 0);
    }
    delivery.observe({ messages: [message] });
    delivery.observe({ messages: [message] });
    return JSON.parse(raw);
  }
  const query = 'TS9912 首帧 缓存 版本';
  const unique = new Set<string>();
  let search = await call({ query });
  assert.equal(search.total, 12);
  assert.ok(search.nextOffset);
  const stale = search.version;
  for (;;) {
    for (const hit of search.memories) {
      assert.ok(hit.revision && hit.partial && hit.partialMatch);
      assert.match(hit.text, /TS9912/u);
      assert.ok(!unique.has(hit.id));
      unique.add(hit.id);
    }
    if (!search.nextOffset) break;
    search = await call({ query, version: search.version, offset: search.nextOffset });
  }
  assert.deepEqual(unique, ids);
  assert.equal(metrics().delivered, 12);
  assert.equal(metrics().recalled, 12);
  assert.equal(metrics().read, 0);
  const id = [...ids][0];
  const expected = await files.recall(owner, project, undefined, id);
  assert.ok(!Array.isArray(expected));
  const first = await call({ id });
  assert.ok(first.nextOffset);
  assert.equal(metrics().read, 0);
  assert.ok((await call({ id, offset: first.nextOffset })).restart);
  let page = first,
    text = '';
  for (;;) {
    assert.doesNotMatch(page.memories.text, /[\uD800-\uDFFF]/u);
    text += page.memories.text;
    if (page.nextOffset === null) break;
    page = await call({ id, offset: page.nextOffset, version: first.version });
  }
  assert.equal(text, expected.text);
  assert.equal(metrics().read, 1);
  const metadata = await call({ id, metadata: true, version: first.version });
  assert.equal(JSON.parse(metadata.memories.metadataJSON).path, expected.path);
  let topic = await call({ topic: 'decisions' });
  const seen = new Set<string>();
  for (;;) {
    for (const entry of topic.entries) for (const source of entry.sources) seen.add(source.id);
    if (!topic.nextOffset) break;
    topic = await call({ topic: 'decisions', version: topic.version, offset: topic.nextOffset });
  }
  assert.deepEqual(seen, ids);
  await files.review(owner, project, id, expected.revision, 'retired');
  assert.ok((await call({ id, offset: first.nextOffset, version: first.version })).restart);
  assert.ok((await call({ query, offset: 1, version: stale })).restart);
});

test('Goal continuation ranks by current objective and bound target only', () => {
  const goal = {
    id: 'g',
    contractHash: 'a',
    objective: '首帧缓存',
    userConstraints: [{ text: '保留音效' }],
    runtime: { activeErrors: ['TS7016'] },
  } as AgentGoal;
  const plan = {
    goalId: 'g',
    contractHash: 'a',
    steps: [{ status: 'in_progress', text: '首屏', editTarget: { path: 'src/load.ts' } }],
  } as AgentPlan;
  const intent = projectMemoryIntent({ goal, plan, prompt: '继续' });
  for (const keyword of ['首帧缓存', '保留音效', 'TS7016', 'src/load.ts'])
    assert.ok(intent.includes(keyword));
  assert.doesNotMatch(
    projectMemoryIntent({ goal, plan: { ...plan, contractHash: 'old' }, prompt: '继续' }),
    /load.ts/,
  );
});

test('host strategies respect project overrides and shadow captures only IDs and revisions', async (t) => {
  const { memoryStrategy } = await import('../apps/agent/project-memory-policy.ts');
  const config = JSON.stringify({
    default: 'current',
    models: { m: 'guided' },
    projects: { p: 'shadow' },
  });
  assert.equal(memoryStrategy('p', 'm', config), 'shadow');
  assert.equal(memoryStrategy('q', 'm', config), 'guided');
  assert.equal(memoryStrategy('q', 'n', config), 'current');
  assert.equal(memoryStrategy('q', 'n', '{'), 'goal');
  const base = await mkdtemp(join(memoryTempDir(), 'memory-shadow-'));
  const root = join(base, 'project');
  await mkdir(root);
  const store = new Store(join(base, 'store.sqlite'));
  t.after(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  await grantMemoryProject(store, 'u', 'p', root);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const note = {
    id: 'version',
    role: 'user' as const,
    text: '请记住：引擎版本用 4.2',
    mode: 'ark' as const,
    at: new Date().toISOString(),
  };
  assignMemory(note,'s',{action:'remember',title:'引擎版本',value:'4.2'});
  store.put('session', 'u', { id: 's', projectId: 'p', messages: [note] });
  const event = intake.captureUserMessage('u', 'p', 's', note);
  await intake.drainThrough('u', 'p', event?.id);
  const files = new ProjectMemoryFiles(store, root);
  const normal = await files.index('u', 'p', '继续');
  let recorded = false;
  const shadow = await files.index('u', 'p', '继续', undefined, {
    compare: {
      intent: '引擎版本',
      record(a, b) {
        assert.equal(a.length, 0);
        assert.equal(b.length, 1);
        assert.deepEqual(Object.keys(b[0]), ['id', 'revision']);
        recorded = true;
      },
    },
  });
  assert.equal(shadow, normal);
  assert.ok(recorded);
  const guided = await files.index('u', 'p', '引擎版本', undefined, { guided: true });
  assert.match(guided, /同条件断言/);
  assert.match(guided, /4.2/);
});

test('a late provisional hit stays reachable past three results and search includes the matching end of its body', async (t) => {
  const base = await mkdtemp(join(memoryTempDir(), 'memory-tentative-'));
  const root = join(base, 'project');
  await mkdir(root);
  const store = new Store(join(base, 'notes.sqlite'));
  t.after(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  await grantMemoryProject(store, 'u', 'p', root);
  const files = new ProjectMemoryFiles(store, root);
  const messages = Array.from({ length: 10 }, (_, i) => ({
    id: 'ref' + i,
    role: 'user',
    text: '核对启动时的首帧记录 ' + i,
  }));
  store.put('session', 'u', { id: 's', projectId: 'p', messages });
  for (const m of messages)
    await files.createIntakeDraft('u', 'p', m.id + '.md', {
      title: '流程' + m.id,
      category: 'workflows',
      body: '长说明'.repeat(520) + ' TS78123 最后一步 ' + m.id,
      optimistic: true,
      source: {
        kind: 'message',
        sessionId: 's',
        ref: m.id,
        quote: m.text,
        sha256: memoryContentSha(m.text),
      },
    });
  const index = await files.index('u', 'p', 'TS78123');
  assert.equal((index.match(/TS78123/gu) ?? []).length, 2);
  const [tool] = files.tools('u', 'p', 'next');
  let offset = 0,
    version;
  const seen = new Set<string>();
  for (;;) {
    const result = await tool.execute('q' + offset, { query: 'TS78123', offset, version });
    const page = JSON.parse((result.content[0] as { text: string }).text);
    assert.equal(page.total, 10);
    for (const n of page.provisional) {
      assert.match(n.text, /TS78123/u);
      assert.equal(n.status, 'provisional');
      assert(!seen.has(n.id));
      seen.add(n.id);
    }
    if (!page.nextOffset) break;
    offset = page.nextOffset;
    version = page.version;
  }
  assert.equal(seen.size, 10);
});

test('escaped optional metadata cannot block cursor progress', () => {
  const hostile = '\u0001'.repeat(180);
  const note = {
    id: 'sample',
    text: '🎮'.repeat(3000),
    auditStatus: 'pending',
    topic: hostile,
    codePaths: [hostile, hostile],
    category: hostile,
    counterTo: hostile,
    appliesWhen: hostile,
    source: { kind: 'tool', ref: hostile },
    conflicts: Array.from({ length: 5 }, () => ({ id: 'a'.repeat(64) })),
  };
  for (const metadata of [false, true]) {
    const page = detailMemoryPage({ bucket: 'memories', note }, { metadata });
    assert.ok(page.text.length <= TOOL_CONTEXT_LIMITS.page);
    const result = JSON.parse(page.text);
    assert.ok(result.nextOffset > 0 || result.nextOffset === null);
    assert.match(result.memories.caution, /工作稿待审/);
    assert.ok(result.memories[metadata ? 'metadataJSON' : 'text'].length > 0);
  }
});

test('final requests account for out-of-order pages without joining different revisions', () => {
  const reads: string[] = [];
  const delivery = new MemoryDelivery((ids, access, phase) => {
    if (phase === 'delivered' && access === 'read') reads.push(...ids);
  });
  function send(version: string, offset: number, nextOffset: number | null) {
    const text = JSON.stringify({ version, offset, nextOffset, totalChars: 40, metadata: false });
    delivery.prepare(['note'], 'search', text, 'call');
    delivery.observe({ messages: [{ role: 'tool', tool_call_id: 'call', content: text }] });
  }
  send('a', 20, null);
  send('b', 0, 20);
  assert.deepEqual(reads, []);
  send('a', 0, 10);
  assert.deepEqual(reads, []);
  send('a', 10, 20);
  assert.deepEqual(reads, ['note']);
});
