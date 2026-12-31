import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { ReportDraft } from '../apps/agent/report-draft.ts';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lm-report-test-'));
  const db = join(root, 'local.sqlite');
  let store = new Store(db);
  const scope = { runId: 'run', projectId: 'project', ownerId: 'owner', sessionId: 'session' };
  const run: Run = {
    id: scope.runId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    status: 'running',
    mode: 'ark',
    prompt: '任务',
    text: '',
    startedAt: new Date().toISOString(),
    assetIds: ['asset'],
    referenceIds: ['media'],
    requirements: { messageIds: ['req'], revision: 1, constraints: [] },
  };
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = (extra: Partial<typeof scope> = {}) =>
    new ReportDraft(new SessionWorkspace(store, root, { ...scope, ...extra }));
  return {
    open,
    files: () => new SessionWorkspace(store, root, scope),
    run,
    store,
    restart: () => {
      store.close();
      store = new Store(db);
      return open();
    },
  };
}

async function call(draft: ReportDraft, args: object) {
  const result = await draft.tool.execute('test', args);
  return JSON.parse((result.content[0] as { text: string }).text);
}

test('restarting restores the complete report, rejected versions, evidence references and original failure', async (t) => {
  const { open, run, store, restart } = fixture(t);
  const draft = open();
  const full = '主题\n' + '😀'.repeat(4567) + '\n结论';
  draft.begin(full);
  store.put('tool-detail', 'owner', {
    id: 'tool',
    projectId: 'project',
    sessionId: 'session',
    runId: 'run',
    name: 'read_file',
    sha256: 'hash',
    state: 'failed',
    summary: 'private data in archive',
  });
  draft.review(run, 'retry', ['回执待核对'], ['tool']);
  draft.begin('补充说明');
  draft.review(run, 'held', ['未取到回执'], ['tool']);
  const resumed = restart();
  const view = resumed.inspect();
  assert.deepEqual(view.drafts, [full, '补充说明']);
  assert.deepEqual(view.reasons, ['未取到回执']);
  assert.equal(readFileSync(view.workingFile, 'utf8'), full);
  const manifest = JSON.parse((await call(resumed, { action: 'review' })).text);
  assert.deepEqual(manifest.reviews[0].assets, ['asset']);
  assert.deepEqual(manifest.reviews[0].references, ['media']);
  assert.deepEqual(manifest.reviews[0].instructions, ['req']);
  assert.equal(manifest.reviews.length, 2);
  assert.deepEqual(manifest.reviews[0].refs, ['tool']);
  assert.equal(manifest.reviews[0].evidenceCount, 1);
  assert.ok(!JSON.stringify(manifest).includes('private data in archive'));
  let offset: number | null = 0;
  let actual = '';
  do {
    const page = await call(resumed, { action: 'read', offset });
    assert.ok(!/[\uD800-\uDBFF]$/.test(page.text));
    actual += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(actual, full);
  const next = open({ runId: 'next' });
  next.resume(run);
  assert.deepEqual(next.inspect().reasons, ['未取到回执']);
  assert.match((await call(next, { action: 'review' })).text, /未取到回执/);
  assert.equal(next.inspect().drafts[0], full);
  assert.equal(next.inspect().workingFile, view.workingFile);
  assert.deepEqual(next.reference, view.workspace);
  assert.throws(() => open({ projectId: 'other' }));
  assert.equal(open({ sessionId: 'other' }).available, false);
  assert.equal(open({ ownerId: 'other' }).available, false);
});

test('edits are exact and version-bound. A later short note is retained without replacing the edited file', async (t) => {
  const { open, run } = fixture(t);
  const draft = open();
  draft.begin('标题\n原句原句\n结论待定');
  draft.review(run, 'retry', ['补充证据']);
  await assert.rejects(
    call(draft, { action: 'edit', version: 1, oldText: '原句', text: '重复' }),
    /唯一/,
  );
  await assert.rejects(call(draft, { action: 'replace', version: 1, text: '  ' }), /不能为空/);
  assert.equal(
    (await call(draft, { action: 'edit', version: 1, oldText: '待定', text: '已复核' })).version,
    2,
  );
  for (const action of ['submit', 'replace', 'edit'])
    await assert.rejects(call(draft, { action, version: 1, text: '错误稿' }), /版本不匹配/);
  const text = draft.begin('已更新。');
  assert.equal(text, '标题\n原句原句\n结论已复核');
  assert.equal(draft.review(run, 'accepted', []), text);
  assert.deepEqual(draft.inspect().drafts, [text, '标题\n原句原句\n结论待定', '已更新。']);
  assert.throws(() => draft.review(run, 'accepted', []), /变化/);
});

test('a different revision or changed bytes can never reuse a prior report review', async (t) => {
  const { open, run } = fixture(t);
  const draft = open();
  draft.begin('原始报告');
  await call(draft, { action: 'replace', version: 1, text: '新报告' });
  assert.throws(() => draft.review(run, 'accepted', []), /变化/);
  draft.begin();
  const file = draft.inspect().workingFile;
  writeFileSync(file, '外部修改');
  assert.throws(() => draft.review(run, 'accepted', []), /变化/);
  await assert.rejects(call(draft, { action: 'submit', version: 2 }), /变化/);
  assert.equal(readFileSync(file, 'utf8'), '外部修改');
  assert.throws(() => draft.inspect(), /变化/);
  assert.equal(readFileSync(file, 'utf8'), '外部修改');
});

test('a user change or amendment arriving during review cannot be released by a late verdict', (t) => {
  const { open, run } = fixture(t);
  const d = open();
  d.begin('待审报告', run);
  run.requirements!.revision++;
  assert.throws(() => d.review(run, 'accepted', []), /变化/);
  d.begin(undefined, run);
  const other = open({ runId: 'other' });
  other.resume(run);
  return call(other, { action: 'replace', version: 1, text: '更新稿' }).then(() => {
    assert.throws(() => d.review(run, 'accepted', []), /变化/);
    assert.deepEqual(d.inspect().drafts, ['待审报告']);
    assert.deepEqual(other.inspect().drafts, ['更新稿', '待审报告']);
  });
});

test('a successful receipt lookup and a short follow-up never supersede the withheld report', (t) => {
  const { open, run } = fixture(t);
  const draft = open();
  const text = '完整报告及逐项依据';
  draft.begin(text, run);
  draft.review(run, 'retry', ['等待回执']);
  run.toolCount = (run.toolCount ?? 0) + 2;
  assert.equal(draft.begin('已核对', run), text);
  assert.deepEqual(draft.inspect().drafts, [text, '已核对']);
  assert.equal(draft.review(run, 'accepted', []), text);
});

test('batch submission freezes the exact versions and cannot partially publish after a late edit', (t) => {
  const { open, files, run, restart } = fixture(t);
  const main = files().execute({ action: 'create', path: '报告.md', text: '完整正文' }).item!;
  const data = files().execute({ action: 'create', path: '表.csv', text: 'a,b' }).item!;
  const draft = open();
  assert.throws(() => draft.select(main, [main]), /清单/);
  draft.select(main, [data]);
  draft.begin(undefined, run);
  draft.review(run, 'retry', ['待验收']);
  const resumed = restart();
  run.text = resumed.begin(undefined, run);
  resumed.review(run, 'accepted', []);
  assert.equal(files().head(main.id).review?.submission?.deliverables[0]?.sha256, data.sha256);
  run.status = 'completed';
  const edited = files().execute({
    action: 'append',
    id: data.id,
    version: data.version,
    text: '追加数据',
  }).item!;
  assert.throws(() => resumed.deliver(run), /变化/);
  assert.equal(files().head(main.id).deliveredAt, undefined);
  assert.equal(files().get(data).deliveredAt, undefined);
  resumed.select(main, [edited]);
  resumed.begin(undefined, run);
  resumed.review(run, 'accepted', []);
  resumed.deliver(run);
  assert.ok(files().head(main.id).deliveredAt);
  assert.ok(files().head(data.id).deliveredAt);
  assert.equal(files().get(data).deliveredAt, undefined);
});
