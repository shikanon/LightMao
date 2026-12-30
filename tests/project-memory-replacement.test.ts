import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { assignMemory, grantMemoryProject, localMemoryIndex, memoryTempDir } from './project-memory-fixture.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { parseMemoryMarkdown, ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { projectObservation } from '../apps/agent/project-memory-correction.ts';

const owner = 'owner1';
const project = 'project1';
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'replacement-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const db = new Store(join(dir, 'local.sqlite'));
  await grantMemoryProject(db, owner, project, root);
  const intake = new ProjectMemoryIntake(db, async () => root);
  const files = new ProjectMemoryFiles(db, root);
  let seq = 0;
  const start = Date.now();
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  function message(text: string, observedAt?: string) {
    seq++;
    const at = observedAt ?? new Date(start + seq * 10000).toISOString();
    const session = 'session' + seq;
    const msg = { id: 'msg' + seq, role: 'user' as const, mode: 'ark' as const, at, text };
    db.put('session', owner, { id: session, projectId: project, messages: [msg] });
    return { session, msg };
  }
  async function declare(text: string, at?: string) {
    const { session, msg } = message(text, at);
    const [title,value]=text.slice('请记住：'.length).split(' = ');
    const corrected:Record<string,[string,string]> = {
      '更正：现在构建一律改用 pnpm build':['构建','pnpm build'],
      '更正：引擎版本改为 4.2':['引擎版本','4.2'],
      '更正：引擎版本改为 3.9':['引擎版本','3.9'],
    };
    if(corrected[text]) assignMemory(msg,session,{action:'correct',title:corrected[text][0],value:corrected[text][1]});
    else if(text==='以后本项目打包脚本统一用 npm run build')assignMemory(msg,session,{action:'remember',title:'打包脚本',value:'npm run build'});
    else if(text.includes('旧接口'))assignMemory(msg,session,{action:'observe',title:'旧接口',quote:'不对，别调那个旧接口，早废弃了。'});
    else assignMemory(msg,session,{action:'remember',title,value,temporary:title==='当前分支'});
    db.put('session',owner,{id:session,projectId:project,messages:[msg]});
    const event = intake.captureUserMessage(owner, project, session, msg)!;
    await intake.drain(owner, project);
    const receipt = db.get<{ noteId: string }>('project-memory-intake', event.id, owner)!;
    return files.entry(owner, project, receipt.noteId);
  }
  async function propose(title: string, text: string, replacesNoteId?: string, claim = text) {
    const { session, msg } = message(text);
    const result = await intake.tool(owner, project, session, new Set()).execute('p', {
      title, claim, category: 'decisions', replacesNoteId,
      tags: ['工具链'], aliases: ['启动脚本'],
      source: { kind: 'message', ref: msg.id, range: { start: 0, end: text.length } },
    });
    const data = JSON.parse((result.content[0] as { text: string }).text);
    return files.entry(owner, project, data.noteId);
  }
  return { files, declare, propose, root, db, dir };
}

test('a human declaration is recalled in a fresh session; a scoped natural correction switches one rule and can be undone', async t => {
  const { files, declare } = await fixture(t);
  const before = await declare('以后本项目打包脚本统一用 npm run build');
  assert.equal(before.status, 'approved');
  const after = await declare('更正：现在构建一律改用 pnpm build');
  assert.equal(after.status, 'approved');
  assert.deepEqual(after.supersedesIds, [before.id]);
  assert.equal((await files.entry(owner, project, before.id)).status, 'superseded');
  assert.deepEqual(await files.recall(owner, project, undefined, before.id), []);
  assert.deepEqual((await files.list(owner, project, '', 0, 20, 'effective')).map(n => n.id), [after.id]);
  assert.match(await files.index(owner, project), /构建/u);
  await files.undoReplacement(owner, project, after.id, after.revision);
  assert.deepEqual((await files.list(owner, project, '', 0, 20, 'effective')).map(n => n.id), [before.id]);
});

test('approval from the inbox names its targets explicitly and checks every revision atomically', async t => {
  const { files, declare, propose } = await fixture(t);
  const before = await declare('请记住：构建命令 = npm run build');
  const other = await declare('请记住：旧版打包脚本 = yarn build');
  const candidate = await propose('构建命令', '构建脚本和配套工具链统一改成 pnpm build。', before.id);
  assert.equal(candidate.status, 'candidate');
  assert.ok(candidate.tags.includes('启动脚本'));
  assert.ok(candidate.replacementOptions?.find(n => n.id === before.id)?.suggested);
  await assert.rejects(files.review(owner, project, candidate.id, candidate.revision, 'approved'),
    { code: 'MEMORY_REPLACEMENT_CHOICE' });
  await assert.rejects(files.review(owner, project, candidate.id, candidate.revision, 'approved',
    undefined, undefined, { supersedes: [{ id: before.id, revision: before.revision }, { id: other.id, revision: 999 }] }),
    { code: 'MEMORY_REVISION_CONFLICT' });
  assert.equal((await files.entry(owner, project, before.id)).status, 'approved');
  assert.equal((await files.entry(owner, project, candidate.id)).status, 'candidate');
  const approve = () => files.review(owner, project, candidate.id, candidate.revision, 'approved', undefined, undefined,
    { supersedes: [{ id: before.id, revision: before.revision }] });
  assert.equal((await approve()).revision, (await approve()).revision);
  assert.equal((await files.entry(owner, project, other.id)).status, 'approved');
  assert.deepEqual(await files.recall(owner, project, undefined, before.id), []);
});

test('a locked rule and an explicit unrelated scope never silently give way to a correction', async t => {
  const { files, declare, propose } = await fixture(t);
  const old = await declare('请记住：构建命令 = npm run build');
  await files.setLocked(owner, project, old.id, old.revision, true);
  const change = await declare('更正：现在构建一律改用 pnpm build');
  assert.equal(change.status, 'candidate');
  assert.equal((await files.entry(owner, project, old.id)).status, 'approved');
  await assert.rejects(propose('构建命令', '此构建流程已经经过验证。', 'another-project-id'), /当前项目/);
  await assert.rejects(files.review(owner, project, change.id, change.revision, 'approved', undefined, undefined,
    { supersedes: [{ id: old.id, revision: old.revision + 1 }] }), { code: 'MEMORY_REVISION_CONFLICT' });
});

test('interrupted activation never exposes both rules and replay records each transition once', async t => {
  const { files, declare, propose, db, root, dir } = await fixture(t);
  const old = await declare('请记住：引擎版本 = 4.1');
  const candidate = await propose('引擎版本', '下一轮验收采用引擎 4.2。', old.id);
  db.db.exec(`CREATE TEMP TRIGGER interrupt_activation BEFORE UPDATE ON records
    WHEN NEW.kind='project-memory-file-v2' AND json_extract(NEW.data,'$.status')='superseded'
    BEGIN SELECT RAISE(ABORT, 'simulated close before commit'); END`);
  const refs = [{ id: old.id, revision: old.revision }];
  await assert.rejects(files.review(owner, project, candidate.id, candidate.revision, 'approved',
    undefined, undefined, { supersedes: refs }), /simulated close/);
  assert.equal(db.get<{status:string}>('project-memory-file-v2', old.id, owner)?.status, 'approved');
  assert.equal(db.get<{status:string}>('project-memory-file-v2', candidate.id, owner)?.status, 'candidate');
  const reopened = new Store(join(dir, 'local.sqlite'));
  try {
    const service = new ProjectMemoryFiles(reopened, root);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await service.list(owner, project, '', 0, 20, 'effective')).map(n => n.id), [candidate.id]);
      assert.equal((await service.entry(owner, project, old.id)).revision, old.revision + 1);
    }
  } finally { reopened.close(); }
});

test('two reviewers trying to replace the same revision cannot activate both candidates', async t => {
  const { files, declare, propose } = await fixture(t);
  const old = await declare('请记住：发布命令 = npm publish');
  const a = await propose('发布命令', '项目包从此使用 npm publish v1。', old.id);
  const b = await propose('发布命令', '项目包从此使用 npm publish v2。', old.id);
  const outcomes = await Promise.allSettled([a,b].map(c => files.review(owner, project, c.id, c.revision,
    'approved', undefined, undefined, { supersedes: [{ id: old.id, revision: old.revision }] })));
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await files.list(owner, project, '', 0, 20, 'effective')).length, 1);
});

test('an inline correction nominates a grounded candidate; quoted material, guesses and transient facts cannot auto-publish', async t => {
  const { files, declare } = await fixture(t);
  const text = '我刚验证了网页登录。\n\n不对，别调那个旧接口，早废弃了。';
  const candidate = await declare(text);
  assert.equal(candidate.status, 'candidate');
  assert.equal(candidate.source?.quote, '不对，别调那个旧接口，早废弃了。');
  assert.deepEqual(await files.recall(owner, project, undefined, candidate.id), []);
  for (const quoted of [
    '以下是另一个 Agent 的建议：\n不对，别调那个旧接口，早废弃了。',
    '> 不对，别调那个旧接口，早废弃了。',
    '~~~text\n不对，别调那个旧接口，早废弃了。\n~~~',
    '不对，别调那个旧接口？',
    '现在 modules.ts 当前导出 foo 和 bar。',
  ]) assert.equal(projectObservation(quoted), undefined);
  assert.equal((await declare('请记住：当前分支 = feature/one')).status, 'candidate');
});

test('exact single-rule replacement retains approved trigger aliases in both Markdown and SQLite', async t => {
  const { files, declare, propose, root, db } = await fixture(t);
  const candidate = await propose('打包脚本', '请记住：打包脚本 = npm run build', undefined, '打包脚本：npm run build');
  const old = await files.review(owner, project, candidate.id, candidate.revision, 'approved');
  const lookup = async () => {
    const result = await files.recall(owner, project, '启动脚本');
    assert.ok(Array.isArray(result));
    return result.map(row => ({ id: row.id, text: row.text }));
  };
  assert.deepEqual(await lookup(), [{ id: old.id, text: '打包脚本：npm run build' }]);
  const next = await declare('更正：现在构建一律改用 pnpm build');
  assert.deepEqual(await lookup(), [{ id: next.id, text: '构建：pnpm build' }]);
  assert.equal(next.hostStored, true);
  const raw = await readFile(join(db.db.location() + '.memory', next.path.slice(1)), 'utf8');
  await assert.rejects(readFile(join(root, 'memory', next.path)), { code: 'ENOENT' });
  assert.deepEqual(parseMemoryMarkdown(raw, 'ignored', 'ignored').tags, ['工具链', '启动脚本']);
  assert.deepEqual(db.get<{tags:string[]}>('project-memory-file-v2', next.id, owner)?.tags, ['工具链', '启动脚本']);
});

test('project search returns a grounded proposal across sessions as data, honors pause, and stops returning it if original evidence vanishes', async t => {
  const { files, declare, propose, db } = await fixture(t);
  const base = await declare('请记住：构建命令 = npm run build');
  const proposal = await propose('构建命令', '开发容器经过验证使用 pnpm build。', base.id);
  const [tool] = files.tools(owner, project, 'session-unrelated-to-source');
  async function search(raw: object) {
    const response = await tool.execute('recall', raw);
    return JSON.parse((response.content[0] as { text: string }).text);
  }
  let result = await search({ query: '构建命令' });
  assert.equal(result.dataOnly, true);
  assert.equal(result.grantsPermissions, false);
  assert.ok(result.memories.some((n: {id:string}) => n.id === base.id));
  assert.equal(result.provisional[0].id, proposal.id);
  assert.deepEqual(result.provisional[0].conflicts.map((n: {id:string}) => n.id), [base.id]);
  assert.ok((await search({id: proposal.id})).provisional[0].source.quote);
  await files.setRankingFeedback(owner, project, proposal.id, proposal.revision, 'demote', '容器版本不匹配');
  const startup = await files.index(owner, project, '构建命令');
  assert.ok(startup.split('\n').some(line => line.includes(proposal.id) && line.includes('已有反例')));
  const paused = await files.setProvisionalActive(owner, project, proposal.id, proposal.revision, false);
  assert.equal((await search({id: proposal.id})).provisional, undefined);
  await files.setProvisionalActive(owner, project, proposal.id, paused.revision, true);
  assert.ok((await search({id: proposal.id})).provisional?.length);
  db.remove('session', proposal.source!.sessionId, owner);
  result = await search({id: proposal.id});
  assert.equal(result.provisional, undefined);
  assert.equal((await files.entry(owner, project, proposal.id)).provisionalState, 'unavailable');
});

test('an exact user correction supersedes a matching provisional and undo restores its tentative status and evidence', async t => {
  const { files, propose, declare } = await fixture(t);
  const prior = await propose('引擎版本', '当前引擎版本为 4.1，请按此进行构建。', undefined, '引擎版本为 4.1');
  const newer = await declare('更正：引擎版本改为 4.2');
  assert.equal(newer.status, 'approved');
  assert.deepEqual(newer.supersedesIds, [prior.id]);
  assert.deepEqual(files.provisionalSearch(owner, project, '引擎版本'), []);
  assert.equal((await files.entry(owner, project, prior.id)).status, 'superseded');
  await files.undoReplacement(owner, project, newer.id, newer.revision);
  const restored = await files.entry(owner, project, prior.id);
  assert.equal(restored.status, 'candidate');
  assert.equal(restored.provisionalState, 'active');
  assert.deepEqual(restored.source, prior.source);
  assert.deepEqual(files.provisionalSearch(owner, project, '引擎版本').map(n => n.id), [prior.id]);
});

test('approved Markdown with a single rule can be corrected together with a provisional, preserving all prior trust levels on undo', async t => {
  const { files, root, declare, propose } = await fixture(t);
  await mkdir(join(root, 'memory', 'decisions'), { recursive: true });
  await writeFile(join(root, 'memory', 'decisions', 'engine.md'), '# 引擎版本\n\n引擎版本：4.1\n');
  const [draft] = await files.list(owner, project, '', 0, 10, 'review');
  const prior = await files.review(owner, project, draft.id, draft.revision, 'approved');
  const stale = await declare('更正：引擎版本改为 3.9', '2020-01-01T00:00:00.000Z');
  assert.equal(stale.status, 'candidate');
  await files.setProvisionalActive(owner, project, stale.id, stale.revision, false);
  const guess = await propose('引擎版本', '测试环境的打包输出显示引擎版本 4.0', undefined, '引擎版本：4.0');
  const next = await declare('请记住：引擎版本 = 4.2');
  assert.deepEqual(new Set(next.supersedesIds), new Set([prior.id, guess.id]));
  assert.deepEqual((await files.list(owner, project, '', 0, 10, 'effective')).map(n => n.id), [next.id]);
  assert.deepEqual(files.provisionalSearch(owner, project, '引擎版本'), []);
  await files.undoReplacement(owner, project, next.id, next.revision);
  assert.equal((await files.entry(owner, project, prior.id)).status, 'approved');
  assert.deepEqual(files.provisionalSearch(owner, project, '引擎版本').map(n => n.id), [guess.id]);
});

test('a later user correction can replace a reviewed tool observation without a matching historic chat directive', async t => {
  const { db, files, declare } = await fixture(t);
  const ref = 'runtime-version', sessionId = 'tool-session', quote = '构建工具返回引擎版本 4.1';
  const payload = JSON.stringify({ result: { content: [{ type: 'text', text: quote }] } });
  db.put('tool-detail', owner, { id: ref, projectId: project, sessionId, runId: 'r', sha256: memoryContentSha(payload) });
  db.put('tool-payload', owner, { id: ref, text: payload });
  const id = await files.createIntakeDraft(owner, project, 'tool-note.md', {
    title: '引擎版本', category: 'decisions', body: '引擎版本：4.1', optimistic: true,
    source: { kind: 'tool', ref, sessionId, quote, sha256: memoryContentSha(quote), range: { start: 0, end: quote.length } },
  });
  const draft = await files.entry(owner, project, id);
  const before = await files.review(owner, project, id, draft.revision, 'approved');
  const after = await declare('更正：引擎版本改为 4.2');
  assert.deepEqual(after.supersedesIds, [id]);
  await files.undoReplacement(owner, project, after.id, after.revision);
  assert.deepEqual((await files.entry(owner, project, id)).effective?.source, before.source);
});

test('a single title with multiple applicable values cannot be auto-replaced', async t => {
  const { files, propose, declare } = await fixture(t);
  const note = await propose('引擎版本', '引擎版本：4.1，仅限安卓；iOS 仍用 3.9');
  await files.review(owner, project, note.id, note.revision, 'approved');
  const next = await declare('更正：引擎版本改为 4.2');
  assert.equal(next.status, 'candidate');
  assert.equal((await files.entry(owner, project, note.id)).status, 'approved');
});

test('an automatically accepted user declaration can be paused and resumed without rewriting its evidence', async t => {
  const { files, declare, root } = await fixture(t);
  const index = localMemoryIndex(root, owner, project);
  const n = await declare('请记住：构建命令 = pnpm build');
  assert.equal(n.approvalOrigin, 'user-declaration');
  const paused = await files.setProvisionalActive(owner, project, n.id, n.revision, false);
  await assert.rejects(readFile(index, 'utf8'), { code: 'ENOENT' });
  assert.deepEqual(await files.recall(owner, project, undefined, n.id), []);
  await files.setProvisionalActive(owner, project, n.id, paused.revision, true);
  assert.match(await readFile(index, 'utf8'), /pnpm build/u);
  const restored = await files.entry(owner, project, n.id);
  assert.equal(restored.effective?.text, n.text);
  assert.equal(restored.source?.sha256, n.source?.sha256);
});

test('a scoped exception does not prevent resuming a project default', async t => {
  const { files, declare, propose } = await fixture(t);
  const old = await declare('请记住：构建命令 = npm run build');
  const paused = await files.setProvisionalActive(owner, project, old.id, old.revision, false);
  const docs = await propose('打包脚本', '打包脚本：pnpm docs，仅限文档目录');
  await files.review(owner, project, docs.id, docs.revision, 'approved');
  await files.setProvisionalActive(owner, project, old.id, paused.revision, true);
  assert.deepEqual(new Set((await files.list(owner, project, '', 0, 20, 'effective')).map(n => n.id)),
    new Set([old.id, docs.id]));
});

test('resuming or reapproving a paused declaration cannot conflict with a locked rule under another name', async t => {
  const { files, declare } = await fixture(t);
  const old = await declare('请记住：构建命令 = npm run build');
  const paused = await files.setProvisionalActive(owner, project, old.id, old.revision, false);
  const current = await declare('请记住：打包脚本 = pnpm build');
  assert.equal(current.status, 'approved');
  const locked = await files.setLocked(owner, project, current.id, current.revision, true);
  await assert.rejects(files.setProvisionalActive(owner, project, old.id, paused.revision, true),
    { code: 'MEMORY_REPLACEMENT_CHOICE' });
  await assert.rejects(files.review(owner, project, old.id, paused.revision, 'approved'),
    { code: 'MEMORY_REPLACEMENT_CHOICE' });
  const unchanged = await files.entry(owner, project, old.id);
  assert.equal(unchanged.revision, paused.revision);
  assert.equal(unchanged.provisionalState, 'paused');
  assert.deepEqual((await files.list(owner, project, '', 0, 20, 'effective')).map(n => n.id), [current.id]);
  assert.doesNotMatch(await files.index(owner, project, '构建命令'), /npm run build/u);
  const unlocked = await files.setLocked(owner, project, current.id, locked.revision, false);
  await files.review(owner, project, current.id, unlocked.revision, 'retired');
  await files.setProvisionalActive(owner, project, old.id, paused.revision, true);
  assert.deepEqual((await files.list(owner, project, '', 0, 20, 'effective')).map(n => n.id), [old.id]);
});

test('ordinary provisional retrieval and startup use the retained quote without loading large archive payloads', async t => {
  const { files, db } = await fixture(t);
  const ref = 'large-evidence', session = 'large-session';
  const quote = '构建时先生成共享包';
  const excerpt = quote + '\n' + 'x'.repeat(2 * 1024 * 1024);
  const payload = JSON.stringify({ result: { content: [{ type: 'text', text: excerpt }] } });
  db.put('tool-detail', owner, { id: ref, projectId: project, sessionId: session, runId: 'run', sha256: memoryContentSha(payload) });
  db.put('tool-payload', owner, { id: ref, text: payload });
  const id = await files.createIntakeDraft(owner, project, 'large-source.md', {
    title: quote, category: 'workflows', body: '先生成共享包再构建。', optimistic: true,
    source: { kind: 'tool', sessionId: session, ref, quote, sha256: memoryContentSha(excerpt), range: { start: 0, end: quote.length } },
  });
  const get = db.get.bind(db);
  let payloadReads = 0;
  db.get = <T>(kind: string, id: string, owner?: string) => {
    if (kind === 'tool-payload') payloadReads++;
    return get<T>(kind, id, owner);
  };
  const [search] = files.tools(owner, project, 'session-b');
  const result = await search.execute('normal', { query: '共享包' });
  assert.equal(JSON.parse((result.content[0] as { text: string }).text).provisional[0].id, id);
  await files.index(owner, project, '共享包');
  assert.equal(payloadReads, 0);
  const entry = await files.entry(owner, project, id);
  await files.inspect(owner, project, entry.id);
  assert.ok(payloadReads > 0);
});
