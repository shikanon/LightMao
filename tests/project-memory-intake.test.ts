import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import type { ChatMessage } from '../packages/shared/types.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { parseProjectMemoryCorrection } from '../apps/agent/project-memory-correction.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';

test('capture uses exact original ranges and ignores fenced and quoted instructions', () => {
  assert.equal(parseProjectMemoryCorrection('> 更正：引擎版本从 4.1 改为 4.2'), undefined);
  assert.equal(
    parseProjectMemoryCorrection('~~~text\n更正：引擎版本从 4.1 改为 4.2\n~~~'),
    undefined,
  );
  assert.equal(parseProjectMemoryCorrection('有消息提到 4.2，我们是否要升级？'), undefined);
  assert.equal(
    parseProjectMemoryCorrection('以下是读取到的文档。\n更正：引擎版本从 4.1 改为 4.2'),
    undefined,
  );
  const text = '\n  更正：引擎版本从 4.1 改为 4.2。\n';
  const result = parseProjectMemoryCorrection(text)!;
  assert.equal(result.subject, '引擎版本');
  assert.equal(result.previous, '4.1');
  assert.equal(result.current, '4.2');
  assert.equal(text.slice(result.start, result.end), text.trim());
});

test('intake retries after restart and an interrupted receipt creates no second note after approval moved it', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'lightmao-memory-intake-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'db.sqlite');
  const root = join(dir, 'project');
  await mkdir(root);
  let store = new Store(dbPath);
  t.after(() => store.close());
  const owner = 'owner-intake',
    project = 'project-intake',
    session = 'session-intake';
  await grantMemoryProject(store, owner, project, root);
  const message: ChatMessage = {
    id: 'message-intake',
    role: 'user',
    mode: 'ark',
    at: new Date().toISOString(),
    text: '更正：缓存版本从 CacheV1 改为 CacheV2',
  };
  store.put('session', owner, { id: session, projectId: project, messages: [message] });
  const failed = new ProjectMemoryIntake(store, async () => {
    throw new Error('fixture temporarily unavailable');
  });
  assert.equal(
    failed.captureUserMessage(owner, project, session, { ...message, sample: true }),
    undefined,
  );
  assert.equal(
    failed.captureUserMessage(owner, project, session, { ...message, origin: 'goal-supervisor' }),
    undefined,
  );
  const event = failed.captureUserMessage(owner, project, session, message)!;
  assert.equal(failed.captureUserMessage(owner, project, session, message)?.id, event.id);
  await failed.drain(owner, project);
  assert.equal(store.get<typeof event>('project-memory-intake', event.id, owner)?.attempts, 1);
  store.put('project-memory-intake', owner, { ...event, retryAt: '2000-01-01T00:00:00.000Z' });
  store.close();
  store = new Store(dbPath);
  const intake = new ProjectMemoryIntake(store, async () => root);
  await Promise.all([intake.drainIdle(), intake.drain(owner, project)]);
  const memories = new ProjectMemoryFiles(store, root);
  const [draft] = await memories.list(owner, project, '', 0, 8, 'review');
  assert.equal(draft.source?.sha256, memoryContentSha(message.text));
  await memories.review(owner, project, draft.id, draft.revision, 'approved');
  store.put('project-memory-intake', owner, event);
  await intake.drain(owner, project);
  const [approved, extra] = await memories.list(owner, project);
  assert.equal(approved.id, draft.id);
  assert.equal(approved.status, 'approved');
  assert.equal(extra, undefined);
  await assert.rejects(readdir(join(root, 'memory', '_inbox')), { code: 'ENOENT' });
  assert.equal(store.get<typeof event>('project-memory-intake', event.id, owner)?.noteId, draft.id);

  const tool = intake.tool(owner, project, session, new Set());
  const proposed = {
    title: '缓存版本',
    category: 'decisions',
    claim: '缓存版本：CacheV2',
    source: { kind: 'message', ref: message.id, range: { start: 0, end: message.text.length } },
  };
  const duplicate = (await tool.execute('propose', proposed)).content[0] as { text: string };
  assert.equal(JSON.parse(duplicate.text).noteId, approved.id);
  await assert.rejects(
    tool.execute('wrong-source', {
      ...proposed,
      source: { ...proposed.source, ref: 'other-project-message' },
    }),
    /原始证据/,
  );
});

test('one proposal binds a unique verbatim quote to its visible source and disambiguates duplicates with UTF-16 offsets', async t => {
  const dir = await mkdtemp(join(memoryTempDir(), 'lightmao-quote-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const store = new Store(join(dir, 'notes.db'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const owner = 'owner', project = 'project', session = 'session';
  await grantMemoryProject(store, owner, project, root);
  const quote = '先生成共享包再编译主程序';
  const text = '🔎 检查结果：' + quote + '。';
  const m = { id: 'm', role: 'user', text };
  const repeated = { id: 'repeated', role: 'user', text: quote + '\n' + quote };
  const overlap = { id: 'overlap', role: 'user', text: 'aaaaaaaaa' };
  store.put('session', owner, { id: session, projectId: project, messages: [m, repeated, overlap] });
  store.put('session', owner, { id: 'elsewhere', projectId: project, messages: [{ ...m, id: 'foreign' }] });
  const content = JSON.stringify({ result: { content: [{ type: 'text', text }] } });
  for (const runId of ['visible', 'hidden']) {
    store.put('tool-detail', owner, { id: runId, projectId: project, sessionId: session, runId, sha256: memoryContentSha(content) });
    store.put('tool-payload', owner, { id: runId, text: content });
  }
  const intake = new ProjectMemoryIntake(store, async () => root);
  const tool = intake.tool(owner, project, session, new Set(['visible']));
  const files = new ProjectMemoryFiles(store, root);
  const propose = (source: object) => tool.execute('proposal', { title: '构建顺序', claim: quote, category: 'workflows', source });
  const range = { start: text.indexOf(quote), end: text.indexOf(quote) + quote.length };
  for (const source of [{ kind: 'message', ref: 'm' }, { kind: 'tool', ref: 'visible' }]) {
    const result = (await propose({ ...source, quote })).content[0] as { text: string };
    const { noteId } = JSON.parse(result.text);
    const saved = await files.entry(owner, project, noteId);
    assert.deepEqual(saved.source?.range, range);
    assert.equal(saved.source?.quote, quote);
    assert.equal(saved.source?.sha256, memoryContentSha(text));
  }
  await assert.rejects(propose({ kind: 'message', ref: 'repeated', quote }), /出现多次.*range/);
  await assert.rejects(propose({ kind: 'message', ref: 'overlap', quote: 'aaaaaaaa' }), /出现多次.*range/);
  await assert.rejects(propose({ kind: 'message', ref: 'm', quote, range }), /range 或 quote/);
  await assert.rejects(propose({ kind: 'message', ref: 'm' }), /range 或 quote/);
  await assert.rejects(propose({ kind: 'tool', ref: 'hidden', quote }), /可见运行/);
  await assert.rejects(propose({ kind: 'message', ref: 'foreign', quote }), /当前会话/);
  await assert.rejects(propose({ kind: 'message', ref: 'm', quote: '这是没有出现过的引文' }), /原文不匹配/);
  const explicit = (await propose({ kind: 'message', ref: 'repeated',
    range: { start: quote.length + 1, end: repeated.text.length } })).content[0] as { text: string };
  assert.equal((await files.entry(owner, project, JSON.parse(explicit.text).noteId)).source?.range?.start, quote.length + 1);

  // A queued proposal must not bind the same text range to a newer source.
  const pending = { ...m, id: 'changes-before-drain' };
  store.put('session', owner, { id: session, projectId: project, messages: [pending] });
  const drain = intake.drainThrough.bind(intake);
  intake.drainThrough = async (ownerId, projectId, eventId) => {
    store.put('session', owner, { id: session, projectId: project,
      messages: [{ ...pending, text: text + ' 此后补充了不同的适用范围。' }] });
    await drain(ownerId, projectId, eventId);
  };
  const stale = (await propose({ kind: 'message', ref: pending.id, quote })).content[0] as { text: string };
  assert.equal(JSON.parse(stale.text).state, 'unavailable');
  assert.equal(JSON.parse(stale.text).noteId, undefined);
});

test('direct version statements use their original quote and reject hypotheticals, quotations and questions', () => {
  const text = '请记住：引擎版本用 4.2。';
  const rule = parseProjectMemoryCorrection(text);
  assert.equal(rule?.subject, '引擎版本');
  assert.equal(rule?.current, '4.2');
  assert.equal(text.slice(rule?.start, rule?.end), text);
  for (const ambiguous of ['请记住：引擎版本用 4.2？', '请记住：引擎版本不要用 4.2', '请记住：禁止使用 4.2', '如果请记住：引擎版本用 4.2', '请记住：例如引擎版本用 4.2',
    '请记住：引擎版本用 4.2\n照抄自文档', '“请记住：引擎版本用 4.2”', '> 请记住：引擎版本用 4.2'])
    assert.equal(parseProjectMemoryCorrection(ambiguous), undefined);
});
