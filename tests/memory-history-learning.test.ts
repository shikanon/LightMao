import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import {
  decideHistorySnapshot,
  historySnapshots,
  mineMemoryHistory,
} from '../apps/agent/memory-history-learning.ts';
import {
  getMemoryPreferences,
  saveMemoryPreferences,
  userMemoryContext,
  memoryPreferenceRoutes,
} from '../apps/agent/memory-preferences.ts';
import { projectMemoryRoutes } from '../apps/agent/project-memory-routes.ts';

async function setup(t: TestContext) {
  const path = await mkdtemp(join(memoryTempDir(), 'memory-learning-'));
  const root = join(path, 'repo');
  await mkdir(root);
  const store = new Store(join(path, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(path, { recursive: true, force: true });
  });
  const owner = 'A',
    project = 'P';
  await grantMemoryProject(store, owner, project, root);
  function session(id: string, scope = project, user = owner, parentId?: string) {
    store.put('session', user, {
      id,
      status: 'completed',
      parentId,
      projectId: scope,
      updatedAt: '2026-12-01',
      messages: [
        { id: 'reply-' + id, role: 'assistant', text: '运行 pnpm generate 再检查共享类型。' },
      ],
    });
    const ref = 'ref-' + id;
    const text = JSON.stringify({
      result: {
        content: [{ type: 'text', text: 'src/a.ts: TS7016 Could not find a declaration file.' }],
      },
    });
    store.put('tool-detail', user, {
      id: ref,
      projectId: scope,
      sessionId: id,
      state: 'failed',
      isError: true,
      payloadChars: text.length,
      sha256: memoryContentSha(text),
    });
    store.put('tool-payload', user, { id: ref, text });
  }
  return { root, store, project, owner, session };
}

test('idle mining discovers recurrent host errors across isolated sessions and stages a recoverable private batch', async (t) => {
  const { store, root, project, owner, session } = await setup(t);
  session('one');
  session('other-project', 'other');
  session('other-user', project, 'B');
  session('fork', project, owner, 'one');
  assert.equal((await mineMemoryHistory(store, owner, project)).findings, 0);
  session('two');
  const result = await mineMemoryHistory(store, owner, project);
  assert.equal(result.findings, 1);
  const [batch] = historySnapshots(store, owner, project);
  assert.equal(batch.status, 'pending');
  assert.deepEqual(
    new Set(batch.findings[0].sources.map((s) => s.sessionId)),
    new Set(['one', 'two']),
  );
  assert.equal((await mineMemoryHistory(store, owner, project)).scanned, 0);
  assert.deepEqual(historySnapshots(store, 'B', project), []);
  await assert.rejects(
    decideHistorySnapshot(store, owner, 'other', root, batch.id, 'accept'),
    /不存在/,
  );
  const adopted = await decideHistorySnapshot(store, owner, project, root, batch.id, 'accept');
  const replay = await decideHistorySnapshot(store, owner, project, root, batch.id, 'accept');
  assert.deepEqual(adopted.noteIds, replay.noteIds);
  session('three');
  assert.equal((await mineMemoryHistory(store, owner, project)).findings, 0);
  assert.equal(historySnapshots(store, owner, project).length, 1);
  await assert.rejects(access(join(root, 'memory', '_inbox')), { code: 'ENOENT' });
  const files = new ProjectMemoryFiles(store, root);
  const [draft] = await files.list(owner, project, '', 0, 10, 'review');
  assert.equal(draft.status, 'candidate');
  assert.deepEqual(await files.recall(owner, project, 'TS7016'), []);
  assert.equal(files.provisionalSearch(owner, project, 'TS7016').length, 1);
  const supporting = batch.findings[0].sources.find(s => s.ref !== draft.source?.ref)!;
  store.remove('tool-payload', supporting.ref, owner);
  assert.equal(files.provisionalSearch(owner, project, 'TS7016').length, 0);
  assert.doesNotMatch(await files.index(owner, project, 'TS7016'), /不同会话/u);
  await assert.rejects(files.review(owner, project, draft.id, draft.revision, 'approved'), /来源/);
  await decideHistorySnapshot(store, owner, project, root, batch.id, 'discard');
  session('four');
  assert.equal((await mineMemoryHistory(store, owner, project)).findings, 0);
});

test('model history accepts verbatim evidence from independent sessions, only on request', async (t) => {
  const { store, root, project, owner, session } = await setup(t);
  session('one');
  session('two');
  const app = Fastify();
  t.after(() => app.close());
  let calls = 0;
  projectMemoryRoutes(app, store, async () => ({ owner, root }), {
    dreamComplete:
      () =>
      async ({ prompt }) => {
        calls++;
        const input = JSON.parse(prompt);
        const evidence = input.samples
          .filter((s: { kind: string }) => s.kind === 'message')
          .map((s: { sample: number; text: string }) => ({ sample: s.sample, quote: s.text }));
        const finding = {
          title: '共享包生成顺序',
          claim: '修改共享包后先生成类型，再检查依赖包。',
          tags: ['构建'],
          evidence,
        };
        return {
          model: 'test',
          text: JSON.stringify({
            findings: [
              finding,
              {
                ...finding,
                title: '无依据',
                evidence: [evidence[0], { sample: 0, quote: '编造的来源文本完全没有出现' }],
              },
            ],
          }),
        };
      },
  });
  const url = '/local/projects/P/memory/history-snapshots';
  assert.equal((await app.inject({ method: 'POST', url, payload: {} })).statusCode, 200);
  assert.equal(calls, 0);
  const response = await app.inject({ method: 'POST', url, payload: { useModel: true } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().findings, 1);
  const snapshots = (await app.inject({ method: 'GET', url })).json();
  const batch = snapshots.find((b: { origin: string }) => b.origin === 'model');
  assert.equal(batch.findings[0].title, '共享包生成顺序');
  assert.equal(batch.status, 'accepted');
  const files = new ProjectMemoryFiles(store, root);
  const recall = async () => {
    const tool = files.tools(owner, project, 'fresh-session')[0];
    const response = await tool.execute('lookup', { query: '共享包生成顺序' });
    const text = response.content.find(block => block.type === 'text');
    assert(text && text.type === 'text');
    return JSON.parse(text.text);
  };
  const available = await recall();
  assert.equal(available.dataOnly, true);
  assert.equal(available.grantsPermissions, false);
  assert(available.provisional.some((n: { id: string }) => n.id === batch.noteIds[0]));
  const discard = await app.inject({
    method: 'POST',
    url: url + '/' + batch.id,
    payload: { decision: 'discard' },
  });
  assert.equal(discard.json().status, 'discarded');
  assert(!(await recall()).provisional?.some((n: { id: string }) => n.id === batch.noteIds[0]));
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: url + '/' + batch.id,
        payload: { decision: 'accept' },
      })
    ).statusCode,
    409,
  );
});

test('withdrawing a published history batch preserves a separately confirmed rule and its original evidence', async t => {
  const { store, owner, project, root, session } = await setup(t);
  session('one');
  session('two');
  const { snapshotId } = await mineMemoryHistory(store, owner, project);
  const batch = await decideHistorySnapshot(store, owner, project, root, snapshotId!, 'accept');
  const files = new ProjectMemoryFiles(store, root);
  const draft = await files.entry(owner, project, batch.noteIds![0]);
  assert.equal(draft.hostDraft, true);
  const rule = await files.review(owner, project, draft.id, draft.revision, 'approved');
  assert.equal(rule.hostDraft, undefined);
  await decideHistorySnapshot(store, owner, project, root, batch.id, 'discard');
  const matches = await files.recall(owner, project, 'TS7016');
  assert(Array.isArray(matches));
  assert.deepEqual(matches.map(note => note.id), [rule.id]);
  assert.equal((await files.inspect(owner, project, rule.id)).originalStillMatches, true);
  const reviewed = await files.review(owner, project, rule.id, rule.revision, 'approved', '独立规则复核');
  assert.equal(reviewed.status, 'approved');
  assert.equal(reviewed.hostStored, true);
});

test('explicit personal preferences are scoped, replaceable and overridden by project keys', async (t) => {
  const { store } = await setup(t);
  assert.deepEqual(getMemoryPreferences(store, 'A').entries, []);
  const app = Fastify();
  t.after(() => app.close());
  memoryPreferenceRoutes(app, store, () => 'A');
  const { json, statusCode } = await app.inject({
    method: 'POST',
    url: '/local/memory/preferences',
    payload: {
      revision: 0,
      entries: [
        { key: ' 回复语言 ', value: '中文' },
        { key: '输出格式', value: 'Markdown' },
      ],
    },
  });
  assert.equal(statusCode, 200);
  assert.equal(json().revision, 1);
  assert.match(userMemoryContext(store, 'A', []), /中文/);
  assert.doesNotMatch(userMemoryContext(store, 'A', ['回复语言']), /中文/);
  assert.equal(userMemoryContext(store, 'B', []), '');
  assert.throws(() => saveMemoryPreferences(store, 'A', { revision: 0, entries: [] }), /更新/);
  saveMemoryPreferences(store, 'A', { revision: 1, entries: [] });
  assert.equal(userMemoryContext(store, 'A', []), '');
});

test('unlinked approved notes yield a reviewable consolidation, both originals stay until one atomic approval', async (t) => {
  const { store, root, project, owner, session } = await setup(t);
  const files = new ProjectMemoryFiles(store, root);
  const originals = [];
  for (const [sid, title] of [
    ['one', '打包脚本'],
    ['two', '构建命令'],
  ]) {
    session(sid);
    const text = '运行 pnpm generate 再检查共享类型。';
    const id = await files.createIntakeDraft(owner, project, 'rule-' + sid + '.md', {
      title,
      body: text,
      category: 'workflows',
      source: {
        kind: 'message',
        sessionId: sid,
        ref: 'reply-' + sid,
        quote: text,
        sha256: memoryContentSha(text),
      },
    });
    const view = await files.entry(owner, project, id);
    originals.push(
      await files.review(owner, project, id, view.revision, 'approved', undefined, undefined, {
        supersedes: [],
      }),
    );
  }
  assert.equal((await files.dream(owner, project)).crossNoteProposals, 1);
  const [proposal] = files.listDreamCandidates(owner, project);
  const decision = await files.decideDreamCandidate(owner, project, proposal.id, 'stage-merge');
  assert.equal((await files.list(owner, project, '', 0, 10, 'effective')).length, 2);
  const draft = await files.entry(owner, project, decision.mergeDraftId!);
  await files.review(owner, project, draft.id, draft.revision, 'approved', undefined, undefined, {
    supersedes: originals.map((n) => ({ id: n.id, revision: n.revision })),
  });
  assert.deepEqual(
    (await files.list(owner, project, '', 0, 10, 'effective')).map((x) => x.id),
    [draft.id],
  );
});

test('interrupted batch staging stays private and can be discarded or resumed without publishing a partial batch', async (t) => {
  const { store, root, owner, project, session } = await setup(t);
  session('a');
  session('b');
  const { snapshotId } = await mineMemoryHistory(store, owner, project);
  const [batch] = historySnapshots(store, owner, project);
  // Two independently reviewable drafts let us interrupt between materializations.
  store.put('memory-history-snapshot', owner, {
    ...batch,
    findings: [...batch.findings, { ...batch.findings[0], title: '另一项发现' }],
  });
  store.db
    .exec(`CREATE TRIGGER pause_draft BEFORE INSERT ON records WHEN NEW.kind='project-memory-file-v2'
    AND json_extract(NEW.data,'$.title')='另一项发现' BEGIN SELECT RAISE(ABORT,'fixture interruption'); END;`);
  await assert.rejects(
    decideHistorySnapshot(store, owner, project, root, snapshotId!, 'accept'),
    /fixture interruption/,
  );
  store.db.exec('DROP TRIGGER pause_draft');
  const files = new ProjectMemoryFiles(store, root);
  assert.deepEqual(await files.list(owner, project, '', 0, 50, 'review'), []);
  await decideHistorySnapshot(store, owner, project, root, snapshotId!, 'discard');
  assert.deepEqual(await files.list(owner, project, '', 0, 50, 'review'), []);
});

test('manual review keeps early user corrections and successful checks despite long tails and repeated failures', async t => {
  const { store, owner, project, session } = await setup(t);
  for (const id of ['early-a', 'early-b']) {
    session(id);
    store.put('session', owner, {
      id, status: 'completed', projectId: project, updatedAt: '2026-12-12',
      messages: [
        { id: id + '-fix', role: 'user', text: '更正：引擎版本从 4.1 改为 4.2' },
        ...Array.from({ length: 12 }, (_, i) => ({ id: id + i, role: 'assistant', text: '本轮完成了代码验证 ' + i })),
      ],
    });
    for (let i = 0; i < 10; i++) {
      const ref = id + '-' + i;
      const text = JSON.stringify({result: {content: [{ type: 'text', text: i ? 'TS7016 recurring failure' : 'successful runtime verification' }]}});
      store.put('tool-detail', owner, { id: ref, projectId: project, sessionId: id, name: 'run_browser_playtest',
        state: i ? 'failed' : 'completed', isError: !!i, payloadChars: text.length, sha256: memoryContentSha(text) });
      store.put('tool-payload', owner, { id: ref, text });
    }
  }
  let calls = 0;
  const model = { notes: [], complete: async ({ prompt }: {prompt: string}) => {
    calls++;
    const seen = JSON.parse(prompt).samples;
    assert.equal(seen.filter((s:{text:string}) => s.text.includes('更正：')).length, 2);
    assert.equal(seen.filter((s:{text:string}) => s.text.includes('successful runtime')).length, 2);
    assert.ok(seen.length <= 24);
    return { text: '{"findings":[]}' };
  }};
  await mineMemoryHistory(store, owner, project, 8, model);
  await mineMemoryHistory(store, owner, project, 8, model);
  assert.equal(calls, 1);
});
