import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { projectMemoryRoutes } from '../apps/agent/project-memory-routes.ts';
import { parseProjectMemoryCorrection } from '../apps/agent/project-memory-correction.ts';
import {
  activeIntents,
  parseLocalIntent,
  readProjectIntents,
  saveProjectIntents,
} from '../apps/agent/memory-intent.ts';
import { checkCurrentSources, requestsMemoryHistory } from '../apps/agent/project-memory-policy.ts';
import { memoryConditions } from '../apps/agent/memory-conditions.ts';
import { saveMemoryPreferences, userMemoryContext } from '../apps/agent/memory-preferences.ts';

const owner = 'author',
  project = 'report';
const entry = { title: '导出格式', text: 'PDF' };
const user = (text: string, id = 'msg') => ({
  id,
  role: 'user' as const,
  mode: 'ark' as const,
  text,
  at: new Date().toISOString(),
});
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'project-intent-'));
  const root = join(dir, 'data');
  await mkdir(root);
  const db = new Store(join(dir, 'local.sqlite'));
  await grantMemoryProject(db, owner, project, root);
  const files = new ProjectMemoryFiles(db, root);
  const intake = new ProjectMemoryIntake(db, async () => root);
  t.after(async () => {
    await intake.close();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  function session(id: string, messages: object[], extra: object = {}) {
    db.put('session', owner, { id, projectId: project, messages, ...extra });
  }
  async function query(input: object, id = 'branch', turnId?: string) {
    const [tool] = files.tools(owner, project, id, undefined, turnId);
    const page = await tool.execute('q', input);
    const raw = (page.content[0] as { text: string }).text;
    assert.ok(raw.length <= 4000);
    return JSON.parse(raw);
  }
  async function declare(text = '请记住：导出格式 = JSON', id = 'main') {
    const message = user(text);
    session(id, [message]);
    const receipt = intake.captureUserMessage(owner, project, id, message)!;
    await intake.drainThrough(owner, project, receipt.id);
    const result = db.get<{ noteId: string }>('project-memory-intake', receipt.id, owner)!;
    return { note: await files.entry(owner, project, result.noteId), receipt };
  }
  let serial = 0;
  async function note(title: string, body: string, original = body, path?: string) {
    const id = 'evidence-' + ++serial;
    session(id, [user(original)]);
    const draft = await files.createIntakeDraft(owner, project, id + '.md', {
      title,
      body,
      category: 'workflows',
      source: {
        kind: 'message',
        sessionId: id,
        ref: 'msg',
        quote: original,
        sha256: memoryContentSha(original),
      },
      ...(path ? { codeVersions: [{ path, sha256: memoryContentSha('A') }] } : {}),
    });
    const candidate = await files.entry(owner, project, draft);
    assert.equal(candidate.memoryKind, 'hypothesis');
    assert.equal(candidate.use, 'verify');
    return files.review(
      owner,
      project,
      draft,
      candidate.revision,
      'approved',
      undefined,
      undefined,
      { supersedes: [] },
    );
  }
  return { root, db, files, intake, session, query, declare, note };
}

test('only a current authenticated user can set a local exception; forks and turn changes do not inherit it', async (t) => {
  const { files, session, query, intake, declare } = await fixture(t);
  const { note } = await declare();
  assert.equal(note.memoryKind, 'intent');
  const branch = user('请记住：本分支：导出格式 = CSV', 'fork');
  session('branch', [branch]);
  assert.equal(intake.captureUserMessage(owner, project, 'branch', branch), undefined);
  const index = (sessionId: string, turnId?: string) =>
    files.index(owner, project, '导出格式', undefined, { sessionId, turnId });
  assert.doesNotMatch(await index('branch'), /JSON/);
  assert.match(await index('branch'), /CSV/);
  assert.equal((await query({ query: '导出格式' })).intents[0].scope, 'session');
  assert.deepEqual((await query({ id: note.id })).memories, []);
  assert.deepEqual((await query({ directory: true })).topics, []);
  assert.deepEqual((await query({ topic: note.category })).entries, []);
  const turn = user('请记住：导出格式 = XML（仅本次）', 'now');
  session('branch', [branch, turn, { role: 'assistant', text: '处理中' }]);
  assert.match(await index('branch', 'now'), /XML/);
  assert.equal((await query({ query: '导出格式' }, 'branch', 'now')).intents[0].scope, 'turn');
  session('branch', [branch, turn, user('继续', 'next')]);
  assert.match(await index('branch', 'now'), /CSV/);
  session('fork', [branch, turn, user('继续', 'next')], { parentId: 'branch', forkPoint: 'now' });
  assert.match(await index('fork'), /JSON/);
  assert.match(await index('main'), /JSON/);
  session('branch', [branch, user('本分支：导出格式 = 恢复默认', 'reset')]);
  assert.match(await index('branch'), /JSON/);
  assert.equal((await query({ id: note.id })).memories.use, 'apply');
});

test('turn-local suffixes never become declarations and ambiguous assignments do not set defaults', () => {
  for (const s of [
    '请记住：导出格式 = CSV（仅本次）',
    '请记住：导出格式 = CSV，仅本分支使用',
    '请记住：当前分支：导出格式 = CSV',
  ]) {
    assert.equal(parseProjectMemoryCorrection(s), undefined);
    assert.equal(parseLocalIntent(s)?.text, 'CSV');
  }
  for (const text of [
    '本次：字段 = A；另一个 = B',
    '当前分支：导出格式 = CSV？',
    '假设本次：导出格式 = CSV',
    '本会话：导出格式不要使用 CSV',
  ])
    assert.equal(parseLocalIntent(text), undefined);
});

test('copied, sample and scheduled messages cannot override local settings, many resets cannot revive defaults', async (t) => {
  const { db, session } = await fixture(t);
  db.put('run', owner, { id: 'tick', taskId: 'scheduled' });
  session('s', [
    user('本分支：导出格式 = CSV'),
    ...Array.from({ length: 9 }, (_, i) => user('本分支：条目' + i + ' = 恢复默认', 'r' + i)),
    { ...user('本次会话：导出格式 = XML', 'hidden'), sample: true },
    { ...user('本次会话：导出格式 = XML', 'generated'), origin: 'system' },
    { ...user('本次会话：导出格式 = XML', 'scheduled'), runId: 'tick' },
  ]);
  const active = activeIntents(db, owner, project, { sessionId: 's' });
  assert.equal(active.size, 1);
  assert.equal(active.get('导出格式')?.text, 'CSV');
  assert.equal(activeIntents(db, owner, 'other', { sessionId: 's' }).size, 0);
  assert.equal(activeIntents(db, 'other', project, { sessionId: 's' }).size, 0);
});

test('settings are separate human writes, scoped to owner and project, with revision and read-only checks', async (t) => {
  const { db, root, files, declare, intake, query } = await fixture(t);
  const app = Fastify();
  t.after(async () => {
    await app.close();
  });
  let allowed = false;
  projectMemoryRoutes(app, db, async (_, id, write) => {
    assert.equal(id, project);
    if (write && !allowed) throw Object.assign(new Error('read only'), { statusCode: 403 });
    return { owner, root };
  });
  const { note } = await declare();
  const url = '/local/projects/' + project + '/memory/settings';
  const copy = join(root, '.lightmao', 'MEMORY.md');
  assert.match(await readFile(copy, 'utf8'), /JSON/);
  const update = () =>
    app.inject({ method: 'POST', url, payload: { revision: 0, entries: [entry] } });
  assert.equal((await update()).statusCode, 403);
  assert.match(await readFile(copy, 'utf8'), /JSON/);
  allowed = true;
  assert.equal((await update()).statusCode, 200);
  await assert.rejects(readFile(copy), { code: 'ENOENT' });
  assert.equal((await update()).statusCode, 409);
  assert.deepEqual((await app.inject({ url })).json(), { revision: 1, entries: [entry] });
  assert.equal(readProjectIntents(db, 'other', project).revision, 0);
  assert.equal(readProjectIntents(db, owner, 'other').revision, 0);
  assert.throws(() =>
    saveProjectIntents(db, owner, project, {
      revision: 1,
      entries: [
        { title: '打包命令', text: 'a' },
        { title: '构建', text: 'b' },
      ],
    }),
  );
  assert.equal((await files.entry(owner, project, note.id)).use, 'shadowed');
  assert.deepEqual(await files.recall(owner, project, undefined, note.id), []);
  assert.equal((await query({ query: '导出格式' })).intents[0].text, 'PDF');
  assert.doesNotMatch(await files.index(owner, project, '导出格式'), /JSON/);
  const { receipt } = await declare('请记住：导出格式 = YAML', 'later');
  assert.match(await intake.declarationNotice(owner, project, receipt.id), /项目约定/);
  db.remove('session', 'main', owner);
  db.remove('session', 'later', owner);
  assert.match(await files.index(owner, project, '导出格式'), /PDF/);
  saveProjectIntents(db, owner, project, { revision: 1, entries: [] });
  assert.doesNotMatch(await files.index(owner, project, '导出格式'), /PDF/);
});

test('project aliases override matching personal preferences without changing unrelated preferences', async (t) => {
  const { db, files } = await fixture(t);
  saveMemoryPreferences(db, owner, {
    revision: 0,
    entries: [
      { key: '构建命令', value: 'npm' },
      { key: '语言', value: '中文' },
    ],
  });
  saveProjectIntents(db, owner, project, {
    revision: 0,
    entries: [{ title: '打包脚本', text: 'pnpm' }],
  });
  const prefs = userMemoryContext(db, owner, files.effectivePreferenceKeys(owner, project));
  assert.doesNotMatch(prefs, /npm/);
  assert.match(prefs, /中文/);
});

test('distinct scopes survive identical summaries, topic windows, evidence lookup and conservative conflict handling', async (t) => {
  const { files, note, query } = await fixture(t);
  const body = '保留全部原始字段，按城市分组。';
  const a = await note('外发材料', body, '适用范围：会刊\n失效条件：活动结束\n' + body);
  await note('内部资料', body, '适用范围：会议室\n' + body);
  const long = await note('长说明', '月报'.repeat(500) + '严格保留 account_ref 列。');
  const page = await query({ topic: 'workflows', query: 'account_ref' });
  assert.equal(page.entries[0].title, '长说明');
  const scoped = await query({ query: '会刊 保留全部原始字段' });
  assert.equal(scoped.memories[0].id, a.id);
  const withdrawn = await query({ query: '活动结束 保留全部原始字段' });
  assert.notEqual(withdrawn.memories[0].id, a.id);
  assert.equal(page.entries.length, 3);
  assert.equal(
    page.entries.find((n: { title: string }) => n.title === '长说明').text.includes('account_ref'),
    true,
  );
  assert.equal((await query({ id: a.id })).memories.appliesWhen, '会刊');
  assert.equal((await query({ query: '外发材料' })).memories[0].withdrawWhen, '活动结束');
  assert.equal((await query({ id: long.id })).memories.memoryKind, 'history');
  assert.match(await files.index(owner, project, '外发材料'), /活动结束/);
  assert.deepEqual(memoryConditions({ body: '适用范围：一\n适用范围：二' }), {
    incompleteConditions: true,
  });
  const single = await note('打包命令', '打包命令：npm run build');
  await note('构建脚本', '构建脚本：pnpm build');
  assert.equal((await query({ id: single.id })).memories.use, 'resolve');
  assert.match(await files.index(owner, project, '打包命令'), /同项取值冲突/);
});

test('drift is checked before idle maintenance and compact startup keeps on-demand directory access', async (t) => {
  const { files, root, note, query } = await fixture(t);
  await writeFile(join(root, 'source.txt'), 'A');
  const n = await note('现行术语', '来源文件 A 沿用蓝色代号。', undefined, 'source.txt');
  await note('其他任务', '内部日程按周更新。');
  const index = () => files.index(owner, project, '现行术语', undefined, { sessionId: 'main' });
  assert.equal((await query({ id: n.id })).memories.use, 'reference');
  assert.doesNotMatch(await index(), /其他任务/);
  assert.equal((await query({ directory: true })).topics[0].notes, 2);
  await writeFile(join(root, 'source.txt'), 'B');
  assert.equal((await query({ id: n.id })).memories.use, 'verify');
  assert.match(await index(), /依赖已变化/);
  for (const view of [
    await index(),
    await query({ query: '现行术语' }),
    await query({ topic: 'workflows' }),
  ]) {
    assert.doesNotMatch(JSON.stringify(view), /蓝色代号/);
    assert.match(JSON.stringify(view), /依赖已变化/);
  }
  assert.doesNotMatch(JSON.stringify(await query({ id: n.id })), /蓝色代号/);
  assert.doesNotMatch(JSON.stringify(await query({ id: n.id, history: true })), /蓝色代号/);
  assert.equal(requestsMemoryHistory('请核对当前文件并交付'), false);
  const [tool] = files.tools(
    owner,
    project,
    'main',
    undefined,
    'turn',
    requestsMemoryHistory('复查回滚前的历史记录'),
  );
  const page = await tool.execute('history', { id: n.id, history: true });
  const old = JSON.parse((page.content[0] as { text: string }).text).memories;
  assert.match(old.text, /蓝色代号/);
  assert.match(old.caution, /依赖已变化/);
  await writeFile(join(root, 'source.txt'), 'A');
  assert.equal((await query({ id: n.id })).memories.use, 'reference');
});

test('mixed assignments exclude the execution request from the evidence and the saved value', () => {
  const text = '  请记住：输出通道 = EAST，并生成公告';
  const rule = parseProjectMemoryCorrection(text)!;
  assert.equal(rule.current, 'EAST');
  assert.equal(text.slice(rule.start, rule.end), '请记住：输出通道 = EAST');
  assert.equal(parseProjectMemoryCorrection(text + '，取消记忆'), undefined);
});

test('current checks revalidate Markdown dependencies without hiding source files or draft work', async (t) => {
  const { root, files } = await fixture(t);
  const path = 'memory/decisions/export.md';
  await mkdir(join(root, 'memory', 'decisions'), { recursive: true });
  await writeFile(join(root, 'source.txt'), 'A');
  await writeFile(
    join(root, path),
    '---\ntitle: "导出规范"\ncategory: decisions\ncodePaths: ["source.txt"]\n---\n\n导出使用蓝色代号。\n',
  );
  const [draft] = await files.list(owner, project, '导出规范');
  await files.review(owner, project, draft.id, draft.revision, 'approved', '人工核对');
  const read = (file = path) => files.staleDraftNotice(owner, project, file);
  assert.equal(await read(), undefined);
  await writeFile(join(root, 'source.txt'), 'B');
  const notice = await read('./memory/decisions/../decisions/export.md');
  assert.match(notice ?? '', /source\.txt/);
  assert.doesNotMatch(notice ?? '', /蓝色代号|导出规范/);
  assert.equal(await read('source.txt'), undefined);
  assert.equal(await read('memory/decisions/other.md'), undefined);
  await writeFile(join(root, 'source.txt'), 'A');
  assert.equal(await read(), undefined);
  assert.equal(checkCurrentSources('核对现行规范并交付'), true);
  assert.equal(checkCurrentSources('check the current configuration'), true);
  assert.equal(checkCurrentSources('按当前配置修订 memory/decisions/export.md'), false);
  assert.equal(checkCurrentSources('对比历史与当前规范'), false);
  assert.equal(checkCurrentSources('整理项目文件'), false);
});

test('identical previews in one turn are compacted only after rechecking the current revision', async (t) => {
  const { files, note } = await fixture(t);
  const n = await note('打包', '打包流程执行完毕后应检查文件。'.repeat(20));
  const [tool] = files.tools(owner, project, 'branch', undefined, 'turn');
  const read = async (raw: object) =>
    JSON.parse(((await tool.execute('call', raw)).content[0] as { text: string }).text);
  assert.equal((await read({ query: '打包' })).memories.length, 1);
  await read({ query: '无关问题' });
  assert.equal((await read({ query: '打包' })).unchanged, true);
  assert.equal((await read({ query: '打包' })).memories.length, 1);
  await note('打包完成', '打包完成后再次核对总数。');
  assert.equal((await read({ query: '打包' })).memories.length, 2);
  for (let i = 0; i < 2; i++) assert.equal((await read({ id: n.id })).memories.id, n.id);
});
