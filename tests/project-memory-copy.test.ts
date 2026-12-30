import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { saveProjectIntents } from '../apps/agent/memory-intent.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { lessonObservation, memoryToolReceipt } from '../apps/agent/project-memory-receipts.ts';
import { ProjectMemoryFiles, reconcileAllProjectMemory } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { memoryTempDir } from './project-memory-fixture.ts';

const owner = 'owner';
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-project-copy-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir);
  const intake = new ProjectMemoryIntake(store, async (actor, id) =>
    (await projects.requireAccess(id, actor, true)).root);
  t.after(async () => {
    await intake.close();
    store.close();
    await rm(dir, { force: true, recursive: true });
  });
  async function setup() {
    const project = await projects.create(owner, { name: '同名项目', description: '仅限元数据', engine: '通用' });
    const { id, root } = project;
    const folder = join(root, '.lightmao');
    const files = new ProjectMemoryFiles(store, root);
    const session = 'session-' + id;
    const messages: { id: string; text: string; role: string }[] = [];
    async function propose(claim: string, category = 'workflows', temporary = false) {
      const ref = 'message-' + messages.length;
      const quote = '原始凭据仅供审核' + messages.length;
      messages.push({ id: ref, role: 'user', text: quote });
      store.put('session', owner, { id: session, projectId: id, messages });
      const result = await intake.tool(owner, id, session, new Set()).execute('propose', {
        title: '经验' + messages.length, category, claim, temporary, source: { kind: 'message', ref, quote },
      });
      const { noteId } = JSON.parse((result.content[0] as { text: string }).text);
      return files.entry(owner, id, noteId);
    }
    async function approve(claim: string, category?: string) {
      const note = await propose(claim, category);
      return files.review(owner, id, note.id, note.revision, 'approved');
    }
    return { id, root, folder, project, session, files, approve, propose,
      memory: join(folder, 'MEMORY.md'), design: join(folder, 'DESIGN.md'),
      refresh: () => files.refreshProjectCopy(owner, id) };
  }
  return { dir, store, projects, intake, setup };
}

test('Agent-authored project copies publish only active, reviewed experience and real design decisions', async t => {
  const { store, setup } = await fixture(t);
  const a = await setup(), b = await setup();
  saveProjectIntents(store, owner, a.id, { revision: 0, entries: [{ title: '默认导出', text: '自定义偏好' }] });
  await mkdir(join(a.root, 'memory'));
  await writeFile(join(a.root, 'memory', 'manual.md'), '# 个人草稿\n\n人工编写的内容');
  const [manual] = await a.files.list(owner, a.id);
  await a.files.review(owner, a.id, manual.id, manual.revision, 'approved');
  await assert.rejects(a.propose('文件当前导出的内容只是临时数据', 'workflows', true), /临时信息/);
  await a.refresh();
  await assert.rejects(lstat(a.folder), { code: 'ENOENT' });
  await a.approve('先编译共享组件再发布。');
  await assert.rejects(lstat(a.design), { code: 'ENOENT' });
  const decision = await a.approve('应用以事件总线同步视图。', 'architecture');
  await b.approve('另一个项目使用嵌入式存储。', 'decisions');
  const memory = await readFile(a.memory, 'utf8');
  assert.match(memory, /先编译共享组件/);
  assert.match(memory, /事件总线/);
  assert.doesNotMatch(memory, /临时数据|人工编写|自定义偏好|原始凭据|另一个项目|仅限元数据/);
  assert.match(await readFile(a.design, 'utf8'), /事件总线/);
  assert.doesNotMatch(await readFile(a.design, 'utf8'), /先编译共享组件/);
  assert.doesNotMatch(await readFile(b.memory, 'utf8'), /事件总线|先编译共享组件/);
  const next = new ProjectMemoryFiles(store, a.root);
  assert.match(await next.index(owner, a.id, '事件总线'), /事件总线/);
  assert.doesNotMatch(await b.files.index(owner, b.id, '事件总线'), /事件总线/);
  const before = await lstat(a.memory, { bigint: true });
  await Promise.all([a.refresh(), next.refreshProjectCopy(owner, a.id),
    b.files.refreshProjectCopy(owner, a.id), a.files.refreshProjectCopy('another-owner', a.id)]);
  assert.equal((await lstat(a.memory, { bigint: true })).ino, before.ino);
  await a.files.review(owner, a.id, decision.id, decision.revision, 'retired');
  await assert.rejects(lstat(a.design), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(a.memory, 'utf8'), /事件总线/);
  store.remove('session', a.session, owner);
  await reconcileAllProjectMemory(store);
  await assert.rejects(lstat(a.memory), { code: 'ENOENT' });
  assert.match(await readFile(b.memory, 'utf8'), /另一个项目/);
});

test('an Agent can remember a reusable finding across sessions without human review', async t => {
  const { setup } = await fixture(t);
  const a = await setup(), b = await setup();
  const note = await a.propose('导入矢量图后需重新生成缩略图。', 'architecture');
  await a.refresh();
  const content = await readFile(a.memory, 'utf8');
  assert.match(content, /Agent 的暂定经验[\s\S]*重新生成缩略图/);
  assert.doesNotMatch(content, /原始凭据/);
  await assert.rejects(lstat(a.design), { code: 'ENOENT' });
  assert.match(await a.files.index(owner, a.id, '导入矢量图'), /重新生成缩略图/);
  assert.doesNotMatch(await b.files.index(owner, b.id, '导入矢量图'), /重新生成缩略图/);
  await a.files.setProvisionalActive(owner, a.id, note.id, note.revision, false);
  await assert.rejects(lstat(a.memory), { code: 'ENOENT' });
});

test('hand edits to either copy are preserved, never imported or used as authority', async t => {
  const { setup } = await fixture(t);
  const f = await setup();
  await mkdir(join(f.folder, 'skills'), { recursive: true });
  await writeFile(f.design, '手写设计，保留');
  const note = await f.approve('统一使用窄屏信息布局。', 'architecture');
  const initial = await readFile(f.memory, 'utf8');
  const edited = initial.replace('窄屏', '宽屏');
  assert.notEqual(edited, initial);
  await writeFile(f.memory, edited);
  await f.approve('横屏播放支持控件折叠。', 'architecture');
  await f.files.review(owner, f.id, note.id, note.revision, 'retired');
  await f.refresh();
  assert.equal(await readFile(f.memory, 'utf8'), edited);
  assert.equal(await readFile(f.design, 'utf8'), '手写设计，保留');
  assert.doesNotMatch(await f.files.index(owner, f.id, '宽屏'), /宽屏|手写设计/);
  assert.equal((await f.files.list(owner, f.id, '', 0, 30, 'all')).length, 2);
  assert.deepEqual(await readdir(join(f.folder, 'skills')), []);
});

test('reading a generated copy cannot substantiate a new proposal or an independent trial', async t => {
  const { setup, store, intake } = await fixture(t);
  const f = await setup();
  const claim = '通过原始凭据审阅项目内容。';
  await f.approve(claim);
  const text = await readFile(f.memory, 'utf8');
  const path = '.lightmao/MEMORY.md';
  const runId = 'run', toolCallId = 'read-copy';
  const runs = new Set([runId]);
  const id = memoryContentSha([f.id, runId, toolCallId].join('\0'));
  const payload = JSON.stringify({
    arguments: { path },
    result: {
      content: [{ type: 'text', text: '\n<file_contents untrusted="true">\n' + text + '\n</file_contents>' }],
      details: { filePage: true, inspection: {
        path, fileSha256: memoryContentSha(text), offset: 0, end: text.length, totalChars: text.length,
      } },
    },
  });
  store.put('tool-detail', owner, {
    id, ownerId: owner, name: 'read_file', state: 'completed', projectId: f.id, sessionId: f.session,
    runId, toolCallId, sha256: memoryContentSha(payload),
  });
  store.put('tool-payload', owner, { id, text: payload });
  const receipt = memoryToolReceipt(store, owner, f.id, f.session, runs, id);
  assert.ok(receipt);
  assert.equal(lessonObservation(receipt), undefined);
  await assert.rejects(intake.tool(owner, f.id, f.session, runs).execute('loop', {
    title: '再次提议', category: 'workflows', claim, source: { kind: 'tool', ref: id, quote: claim },
  }), /副本不能作为新记忆/);
});

test('project copies skip readonly grants, secondary checkouts and replaced roots', async t => {
  const { dir, store, projects, setup } = await fixture(t);
  const f = await setup();
  await f.approve('发版前执行静态检查。');
  await unlink(f.memory);
  await f.files.index(owner, f.id);
  await assert.rejects(lstat(f.memory), { code: 'ENOENT' });
  for (const extra of [{ access: 'read' }, { internalTaskId: 'private-task' }]) {
    store.put('project', owner, { ...f.project, ...extra });
    await f.refresh();
    await assert.rejects(lstat(f.memory), { code: 'ENOENT' });
  }
  store.put('project', owner, f.project);
  const root = join(dir, 'checkout');
  await mkdir(root);
  const checkout = { ...f.project, ...(await projects.identity(root)) };
  await projects.withWorktree(owner, checkout, () =>
    new ProjectMemoryFiles(store, root).refreshProjectCopy(owner, f.id));
  await assert.rejects(lstat(join(root, '.lightmao')), { code: 'ENOENT' });
  await rename(f.root, f.root + '-original');
  await mkdir(f.root);
  await assert.rejects(f.refresh(), { code: 'PROJECT_DIRECTORY_CHANGED' });
  assert.deepEqual(await readdir(f.root), []);
});

test('a linked export directory, a symbolic file and a hardlink never receive or replace memory',
  { skip: process.platform === 'win32' }, async t => {
    const { dir, setup } = await fixture(t);
    const f = await setup();
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await symlink(outside, f.folder);
    await f.approve('项目依赖背景渲染组件。', 'architecture');
    assert.deepEqual(await readdir(outside), []);
    await unlink(f.folder);
    await f.refresh();
    await link(f.memory, join(outside, 'hardlink'));
    await rename(f.design, join(outside, 'manual'));
    await symlink(join(outside, 'manual'), f.design);
    await f.approve('基础组件复用同一套图标。', 'architecture');
    assert.equal((await lstat(f.memory)).nlink, 2);
    assert.ok((await lstat(f.design)).isSymbolicLink());
    for (const name of ['manual', 'hardlink'])
      assert.doesNotMatch(await readFile(join(outside, name), 'utf8'), /同一套图标/);
  });
