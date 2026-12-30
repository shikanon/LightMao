import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { assignMemory, grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import type { ChatMessage } from '../packages/shared/types.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { projectCorrection, projectObservation } from '../apps/agent/project-memory-correction.ts';
import { MemoryDelivery } from '../apps/agent/project-memory-delivery.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';

async function correctionFixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'memory-corrections-'));
  const root = join(dir, 'project');
  await mkdir(join(root, 'memory', 'decisions'), { recursive: true });
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = 'owner', project = 'project', session = 'session';
  await grantMemoryProject(store, owner, project, root);
  const files = new ProjectMemoryFiles(store, root);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const messages: ChatMessage[] = [];
  function say(text: string, runId?: string, decision?: Parameters<typeof assignMemory>[2]) {
    const message: ChatMessage = {
      id: 'message-' + messages.length, mode: 'ark', at: new Date().toISOString(),
      role: runId ? 'assistant' : 'user', runId, text,
    };
    if(decision)assignMemory(message,session,decision);
    messages.push(message);
    store.put('session', owner, { id: session, projectId: project, messages });
    return intake.captureUserMessage(owner, project, session, message);
  }
  return { owner, project, session, files, intake, store, root, say };
}

test('a rejected correction cannot reappear through observations, queued intake or later review', async t => {
  const { owner, project, files, intake, store, say } = await correctionFixture(t);
  const first = say('请记住：引擎版本用 4.1',undefined,{action:'remember',title:'引擎版本',value:'4.1'})!;
  await intake.drainThrough(owner, project, first.id);
  const [approved] = await files.list(owner, project);
  const directive = '更正：引擎版本从 4.1 改为 4.2';
  const withdrawn = directive + '\n上面只是示例，请不要更正，不要记忆，继续用 4.1。';
  assert.equal(projectCorrection(withdrawn), undefined);
  assert.equal(projectObservation(withdrawn), undefined);
  assert.equal(say(withdrawn), undefined);
  // Simulate a pre-upgrade queue item that captured only the first line.
  const legacy = {
    ...first, id: 'legacy', title: '引擎版本', claim: '引擎版本：4.2',
    source: { kind: 'message', sessionId: 'session', ref: 'message-1', range: { start: 0, end: directive.length } },
  };
  store.put('project-memory-intake', owner, legacy);
  await intake.drainThrough(owner, project, legacy.id);
  assert.equal(store.get<typeof legacy>('project-memory-intake', legacy.id, owner)?.state, 'unavailable');
  await files.dream(owner, project);
  assert.equal((await files.entry(owner, project, approved.id)).rankingFeedback, undefined);
  assert.doesNotMatch(await files.index(owner, project, '引擎版本'), /4\.2|已有反例/);
  const real = say(directive,undefined,{action:'correct',title:'引擎版本',value:'4.2',previous:'4.1'})!;
  await intake.drainThrough(owner, project, real.id);
  assert.match(await files.index(owner, project, '引擎版本'), /引擎版本：4\.2/);
  assert.equal((await files.entry(owner, project, approved.id)).status, 'superseded');
});

test('feedback follows the delivered revision, never a pending draft or an old revision with identical bytes', async t => {
  const { owner, project, files, intake, root, say } = await correctionFixture(t);
  const path = join(root, 'memory', 'decisions', 'build.md');
  const initial = '---\ntitle: 构建命令\ncategory: decisions\n---\n构建命令：npm run build\n';
  await writeFile(path, initial);
  const [candidate] = await files.list(owner, project);
  const note = await files.review(owner, project, candidate.id, candidate.revision, 'approved');
  async function cite(run: string) {
    const delivery = new MemoryDelivery((ids, access, phase) =>
      intake.recordRecall(owner, project, run, ids, access, phase));
    const [tool] = files.tools(owner, project, 'session', (...args) => delivery.prepare(...args));
    const result = await tool.execute(run, { id: note.id });
    const content = (result.content[0] as { text: string }).text;
    assert.equal(JSON.parse(content).memories.text, '构建命令：npm run build');
    delivery.observe({ messages: [{ role: 'tool', tool_call_id: run, content }] });
    const answer = '用 npm run build [memory:' + note.id + ']';
    intake.recordCitations(owner, project, run, answer);
    say(answer, run);
  }
  await cite('before');
  await writeFile(path, '---\ntitle: 音频采样率\ncategory: decisions\n---\n音频采样率：48000\n');
  await files.sync(owner, project);
  say('更正：音频采样率从 48000 改为 44100',undefined,{action:'correct',title:'音频采样率',value:'44100',previous:'48000'});
  const pending = await files.entry(owner, project, note.id);
  assert.equal(pending.effective?.text, '构建命令：npm run build');
  assert.equal(pending.rankingFeedback, undefined);
  for (const objection of ['[memory:' + note.id + '] 不适用', '刚才那条经验不适用']) {
    say(objection,undefined,{action:'feedback',noteId:objection.includes(note.id)?note.id:undefined});
    assert.equal((await files.entry(owner, project, note.id)).rankingFeedback?.reason, objection);
    await files.setRankingFeedback(owner, project, note.id, pending.revision, 'restore', '已核实原命令');
  }
  await writeFile(path, initial);
  await files.sync(owner, project);
  say('刚才那条经验不适用',undefined,{action:'feedback'});
  assert.equal((await files.entry(owner, project, note.id)).rankingFeedback, undefined);
  await cite('after');
  say('更正：构建命令改用 pnpm build',undefined,{action:'correct',title:'构建命令',value:'pnpm build'});
  assert.equal((await files.entry(owner, project, note.id)).rankingFeedback?.kind, 'user-correction');
});

test('capture uses exact original ranges and ignores fenced and quoted instructions', () => {
  assert.equal(projectCorrection('> 更正：引擎版本从 4.1 改为 4.2'), undefined);
  assert.equal(
    projectCorrection('~~~text\n更正：引擎版本从 4.1 改为 4.2\n~~~'),
    undefined,
  );
  assert.equal(projectCorrection('有消息提到 4.2，我们是否要升级？'), undefined);
  assert.equal(
    projectCorrection('以下是读取到的文档。\n更正：引擎版本从 4.1 改为 4.2'),
    undefined,
  );
  const text = '\n  更正：引擎版本从 4.1 改为 4.2。\n';
  const decision={action:'correct',title:'引擎版本',previous:'4.1',value:'4.2'} as const;
  const result = projectCorrection(text,assignMemory({id:'m',text},'s',decision).memoryDirective)!;
  assert.equal(result.subject, '引擎版本');
  assert.equal(result.previous, '4.1');
  assert.equal(result.current, '4.2');
  assert.equal(text.slice(result.start, result.end), text.trim());
  const statement = text.trim();
  for (const ambiguous of [
    statement + '\r\n这只是一个备选方案。',
    statement + '\n背景说明：请撤回这次更正。',
    statement + '\n背景：这条未获确认，先别采纳。',
    statement + '\n附注：实际项目用 4.1。',
    statement + '\n背景：刚刚核对配置。\n不要记住。',
    '这是粘贴的记录。\n' + statement,
    '请记住：引擎版本 = 4.2\n请别记住上面这条。',
  ]) {
    assert.equal(projectCorrection(ambiguous), undefined);
    assert.equal(projectObservation(ambiguous), undefined);
  }
  const context = statement + '\n背景：已核对新版本的发布说明。';
  assert.equal(projectCorrection(context,assignMemory({id:'m',text:context},'s',{...decision,quote:statement}).memoryDirective)?.end, statement.length);
  const observed='已核实工程配置。\n' + statement;
  assert.equal(projectObservation(observed,assignMemory({id:'m',text:observed},'s',{action:'observe',title:'引擎版本',quote:statement}).memoryDirective)?.claim,statement);
});

test('intake retries after restart and an interrupted receipt creates no second note after approval moved it', async (t) => {
  const dir = await mkdtemp(join(memoryTempDir(), 'lightmao-memory-intake-'));
  const dbPath = join(dir, 'db.sqlite');
  const root = join(dir, 'project');
  await mkdir(root);
  let store = new Store(dbPath);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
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
  assignMemory(message,session,{action:'correct',title:'缓存版本',previous:'CacheV1',value:'CacheV2'});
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
  const rule = projectCorrection(text,assignMemory({id:'m',text},'s',{action:'remember',title:'引擎版本',value:'4.2'}).memoryDirective);
  assert.equal(rule?.subject, '引擎版本');
  assert.equal(rule?.current, '4.2');
  assert.equal(text.slice(rule?.start, rule?.end), text);
  for (const ambiguous of ['请记住：引擎版本用 4.2？', '请记住：引擎版本不要用 4.2', '请记住：禁止使用 4.2', '如果请记住：引擎版本用 4.2', '请记住：例如引擎版本用 4.2',
    '请记住：引擎版本用 4.2\n照抄自文档', '“请记住：引擎版本用 4.2”', '> 请记住：引擎版本用 4.2'])
    assert.equal(projectCorrection(ambiguous), undefined);
});
