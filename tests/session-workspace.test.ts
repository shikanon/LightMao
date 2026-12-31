import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import {
  SessionWorkspace,
  initWorkspace,
  collectWorkspaceGarbage,
  forkWorkspace,
  purgeWorkspace,
  checkpointWorkspace,
} from '../apps/agent/session-workspace.ts';
import { WorkspaceOutput, recoverOutputs } from '../apps/agent/workspace-output.ts';
import { ReportDraft } from '../apps/agent/report-draft.ts';
import { blobPath } from '../apps/agent/workspace-storage.ts';
import type { WorkspaceItem } from '../packages/shared/session-workspace.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lm-workspace-'));
  const dbPath = join(root, 'local.sqlite');
  let store = new Store(dbPath);
  const scope = { ownerId: 'user', projectId: 'project', sessionId: 'session', runId: 'run' };
  store.put('session', 'user', { id: 'session', projectId: 'project' });
  const open = (extra: Partial<ConstructorParameters<typeof SessionWorkspace>[2]> = {}) =>
    new SessionWorkspace(store, root, { ...scope, ...extra });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const path = (item: WorkspaceItem) =>
    blobPath(
      store.db,
      String(
        store.db
          .prepare('SELECT blob FROM workspace_versions WHERE id=? AND version=?')
          .get(item.id, item.version)!.blob,
      ),
    );
  const restart = () => {
    store.close();
    store = new Store(dbPath);
    initWorkspace(store.db, root);
    recoverOutputs(store, root);
    return open();
  };
  return { open, root, path, restart, store, files: open() };
}

test('the session owns all revisions. Long unicode pages, historical search, cold text and exact direct reads survive a restart', (t) => {
  const { root, files, restart } = setup(t);
  const text = '📂一二三'.repeat(8000) + '旧版数字1338';
  const request = { action: 'create' as const, path: '调研/分析.md', text, operationId: 'a' };
  const first = files.execute(request).item!;
  const { id } = first;
  assert.equal(files.execute(request).item?.id, id);
  assert.throws(() => files.execute({ ...request, text: '不同' }), /编号/);
  const current = files.execute({ action: 'replace', id, version: 1, text: '新版数字 abc' }).item!;
  assert.equal(current.version, 2);
  assert.equal(files.execute({ action: 'list', query: '旧版' }).items?.length, 0);
  files.execute({ action: 'organize' });
  const after = restart();
  const cold = after.execute({ action: 'list', scope: 'history', query: '版数字1' }).items![0];
  assert.equal(cold.id, id);
  assert.equal(cold.compressed, true);
  assert.equal(after.execute({ action: 'list', scope: 'history', query: '旧版' }).items?.length, 1);
  assert.equal(
    after.execute({ action: 'read', id: id.slice(2, 12), version: 2 }).text,
    '新版数字 abc',
  );
  let offset: number | null = 0,
    whole = '';
  while (offset !== null) {
    const page = after.execute({ action: 'read', id, version: 1, offset, limit: 901 });
    assert.ok(page.text && !/[\ud800-\udbff]$/.test(page.text));
    whole += page.text;
    offset = page.nextOffset!;
  }
  assert.equal(whole, text);
  const restored = after.execute({ action: 'restore', id, version: 2, fromVersion: 1 }).item!;
  assert.equal(restored.version, 3);
  assert.equal(after.text(restored), text);
  assert.equal(after.text(current), '新版数字 abc');
  assert.equal(after.execute({ action: 'list' }).storage?.versions, 3);
  assert.equal(
    readdirSync(root).some((name) => name === '调研'),
    false,
  );
});

test('inputs invalidate only consumers following the changed source. Stale verdicts cannot be accepted', (t) => {
  const { files } = setup(t);
  const base = files.execute({ action: 'create', path: 'source.csv', text: 'data' }).item!;
  const derived = files.execute({
    action: 'create',
    path: 'report',
    text: 'result',
    sources: [base],
    summary: 'data',
  }).item!;
  const fixed = files.execute({
    action: 'create',
    path: 'fixed',
    text: 'result',
    sources: [{ ...base, fixed: true }],
  }).item!;
  const next = files.execute({
    action: 'create',
    path: 'deck',
    text: 'deck',
    sources: [derived],
  }).item!;
  const d = new ReportDraft(files);
  d.select(next);
  d.begin();
  files.execute({ action: 'append', id: base.id, version: 1, text: 'change' });
  assert.equal(files.head(derived.id).summary, undefined);
  assert.equal(files.head(fixed.id).stale, false);
  assert.equal(files.head(next.id).stale, true);
  assert.throws(() => d.check(), /变化/);
  assert.throws(() => d.select(derived), /变化/);
});

test('concurrent edits save a candidate, only disjoint changes can merge, duplicates do not overwrite', (t) => {
  const { files } = setup(t);
  const { id } = files.execute({ action: 'create', path: '稿件.md', text: '一二三四' }).item!;
  files.execute({ action: 'edit', id, version: 1, oldText: '一', text: 'A' });
  const candidate = files.execute({
    action: 'edit',
    id,
    version: 1,
    oldText: '四',
    text: 'D',
  }).item!;
  assert.equal(candidate.kind, 'candidate');
  const merge = { action: 'merge' as const, id: candidate.id, version: 1 };
  const combined = files.execute(merge).item!;
  assert.equal(files.text(combined), 'A二三D');
  assert.throws(() => files.execute(merge));
  const other = files.execute({ action: 'replace', id, version: 1, text: 'B二三四' }).item!;
  assert.throws(() => files.execute({ action: 'merge', id: other.id, version: 1 }), /冲突/);
  assert.equal(files.text(other), 'B二三四');
  assert.equal(files.text(files.head(id)), 'A二三D');
});

test('scope changes apply to derived files and search, including hidden runs and full receipt refs', (t) => {
  const { files, open, store } = setup(t);
  const ref = 'a'.repeat(64);
  store.put('tool-detail', 'user', {
    id: ref,
    runId: 'run',
    sessionId: 'session',
    projectId: 'project',
  });
  const src = files.execute({
    action: 'create',
    text: 'private',
    path: '工作',
    refs: ['r_' + ref.slice(0, 12)],
  }).item!;
  assert.deepEqual(src.refs, [ref]);
  const next = open({ runId: 'next' });
  const derived = next.execute({
    action: 'create',
    text: 'private',
    path: 'new',
    sources: [src],
  }).item!;
  const restricted = open({ runId: 'next', visibleRun: (id) => id === 'next' });
  for (const w of [
    restricted,
    open({ ownerId: 'other' }),
    open({ sessionId: 'other' }),
    open({ projectId: 'other' }),
  ]) {
    assert.throws(() => w.text(derived));
    assert.deepEqual(w.execute({ action: 'list', query: 'private', scope: 'all' }).items, []);
  }
  assert.throws(() =>
    restricted.execute({ action: 'create', text: 'x', path: 'test', refs: [ref] }),
  );
});

test('a fork fixes the checkpoint, losing the last reference reclaims bytes. Deleting a session fences late writes and preserves exports', (t) => {
  const { files, root, path, open, store } = setup(t);
  const doc = files.execute({ action: 'create', path: 'doc', text: 'first' }).item!;
  const original = path(doc),
    copy = join(root, 'kept.md');
  files.exportFile(doc, copy, 'kept.md');
  checkpointWorkspace(store.db, 'user', 'session', 'run');
  open({ runId: undefined }).execute({ action: 'replace', id: doc.id, version: 1, text: 'later' });
  forkWorkspace(store.db, 'user', 'project', 'session', 'child', new Set(['run']));
  const child = open({ sessionId: 'child' });
  assert.equal(child.head(doc.id).version, 1);
  child.execute({ action: 'replace', id: doc.id, version: 1, text: 'branch' });
  purgeWorkspace(store.db, 'user', 'session');
  collectWorkspaceGarbage(store.db);
  assert.equal(child.text(doc), 'first');
  assert.throws(() => files.execute({ action: 'create', text: '', path: 'late' }), /删除/);
  purgeWorkspace(store.db, 'user', 'child');
  collectWorkspaceGarbage(store.db);
  assert.equal(existsSync(original), false);
  assert.equal(readFileSync(copy, 'utf8'), 'first');
});

test('interrupted text is preserved independently from a complete candidate, with idempotent restart', (t) => {
  const { files, restart } = setup(t);
  const draft = new ReportDraft(files);
  draft.begin('完整报告');
  const journal = new WorkspaceOutput(files);
  journal.append('断');
  journal.append('流');
  const after = restart();
  assert.equal(new ReportDraft(after).inspect().drafts[0], '完整报告');
  const partial = after.execute({ action: 'list' }).items!.find((i) => i.kind === 'partial')!;
  assert.equal(after.text(partial), '断流');
  assert.equal(restart().execute({ action: 'list', scope: 'all' }).items!.length, 2);
});

test('integrity and path checks reject tampering and symbolic directory replacement', (t) => {
  const { files, path, root } = setup(t);
  assert.throws(() => files.execute({ action: 'create', path: '../oops', text: 'x' }));
  const doc = files.execute({ action: 'create', path: 'doc', text: 'content' }).item!;
  writeFileSync(path(doc), 'tampered');
  assert.throws(() => files.text(doc), /损坏/);
  if (process.platform !== 'win32') {
    rmSync(join(root, 'workspaces'), { recursive: true });
    symlinkSync(root, join(root, 'workspaces'));
    assert.throws(() => files.execute({ action: 'create', path: 'new', text: 'body' }), /替换/);
  }
});

test('auto-save is a user choice and does not prevent explicit files or leak streamed text', (t) => {
  const { open, store, files, restart } = setup(t);
  const user = open({ runId: undefined });
  assert.equal(user.execute({ action: 'list' }).autoSave, true);
  assert.throws(() => files.execute({ action: 'autoSave', value: false }), /用户/);
  assert.equal(user.execute({ action: 'autoSave', value: false }).autoSave, false);
  const out = new WorkspaceOutput(files);
  out.append('不额外保存');
  out.end('未完成');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM workspace_streams').get()?.n, 0);
  assert.equal(user.execute({ action: 'list', scope: 'all' }).items!.length, 0);
  store.put('session', 'user', { id: 'session', projectId: 'project', activeRunId: 'run' });
  assert.throws(() => user.execute({ action: 'autoSave', value: true }), /本轮/);
  const file = files.execute({ action: 'create', path: '手动保存.md', text: '保留' }).item!;
  const resumed = restart();
  assert.equal(resumed.autoSave, false);
  assert.equal(resumed.text(file), '保留');
});

test('a missing message_end flushes partial output immediately and exactly once', (t) => {
  const { files, restart } = setup(t);
  const stream = new WorkspaceOutput(files);
  stream.append('一');
  stream.append('二');
  stream.append('三');
  stream.interrupt();
  stream.interrupt();
  const [item] = files.execute({ action: 'list' }).items!;
  assert.equal(files.text(item), '一二三');
  assert.equal(restart().execute({ action: 'list' }).items!.length, 1);
});

test('tampering with a fixed transitive input between selection and acceptance invalidates the review', (t) => {
  const { files, path } = setup(t);
  const first = files.execute({ action: 'create', path: 'inputs', text: '原始数据' }).item!;
  const study = files.execute({
    action: 'create',
    path: 'study',
    text: '分析',
    sources: [{ ...first, fixed: true }],
  }).item!;
  const report = files.execute({
    action: 'create',
    path: 'report',
    text: '结果',
    sources: [study],
  }).item!;
  const draft = new ReportDraft(files);
  draft.select(report);
  draft.begin();
  writeFileSync(path(first), '其他数据');
  assert.throws(() => draft.check(), { code: 'WORKSPACE_DAMAGED' });
  assert.throws(() => draft.select(report), { code: 'WORKSPACE_DAMAGED' });
});

test('a corrupt search hit does not hide readable documents or signal full coverage of the content', (t) => {
  const { files, path } = setup(t);
  const good = files.execute({ action: 'create', path: 'A', text: '查找内容' }).item!;
  const bad = files.execute({ action: 'create', path: '查找B', text: '查找内容2' }).item!;
  rmSync(path(bad));
  const page = files.execute({ action: 'list', query: '查找' });
  assert.equal(page.coverage?.damaged, 1);
  assert.equal(page.items?.find((i) => i.id === bad.id)?.damaged, true);
  assert.ok(page.items?.find((i) => i.id === good.id)?.match);
});

test('restore bypasses the damaged head, retains evidence and makes an intact new version', (t) => {
  const { files, path } = setup(t);
  const doc = files.execute({ action: 'create', path: '正文', text: '初版' }).item!;
  const broken = files.execute({ action: 'append', id: doc.id, version: 1, text: '二版' }).item!;
  rmSync(path(broken));
  const restored = files.execute({
    action: 'restore',
    id: doc.id,
    version: 2,
    fromVersion: 1,
  }).item!;
  assert.equal(restored.version, 3);
  assert.equal(files.text(restored), '初版');
  assert.throws(() => files.text(broken), { code: 'WORKSPACE_DAMAGED' });
});
