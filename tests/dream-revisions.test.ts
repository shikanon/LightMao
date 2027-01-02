import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Store } from '../packages/shared/store.ts';
import { learnFromMemoryHistory } from '../apps/agent/memory-history-learning.ts';
import { reviewDreamClaims } from '../apps/agent/dream-evidence.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { DreamComplete } from '../apps/agent/project-dream-candidates.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';

const owner = 'user',
  project = 'repo',
  file = 'rules.txt';
const lesson = {
  type: 'pattern',
  title: '财务日报',
  claim: '本项目财务日报按受理号去重。',
  appliesWhen: '本项目财务日报',
  verifyWith: '按受理号核对原始明细',
  withdrawWhen: '统计口径变更时停用',
  tags: ['财务日报'],
  evidence: [0, 1],
};
const correction =
  '更正，撤销本项目财务日报按受理号去重的旧规则。从今天起改为保留受理号重复的所有行，按原始行逐笔统计。';
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'dream-revisions-'));
  const root = join(dir, project);
  await mkdir(root);
  const store = new Store(join(dir, 'db'));
  await grantMemoryProject(store, owner, project, root);
  const mem = new ProjectMemoryFiles(store, root);
  const archive = new ToolContextArchive(store);
  const start = Date.now() - 60_000;
  let executor: IsolatedExecutor | undefined;
  t.after(async () => {
    await executor?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  function session(n: number, text?: string) {
    const at = new Date(start + n * 1000).toISOString();
    const sessionId = 'session-' + n,
      runId = 'run-' + n;
    store.put('session', owner, {
      id: sessionId,
      projectId: project,
      status: 'completed',
      createdAt: at,
      updatedAt: at,
      messages: text ? [{ role: 'user', text, at, id: 'user-' + n, runId }] : [],
    });
    store.put('run', owner, {
      id: runId,
      ownerId: owner,
      sessionId,
      projectId: project,
      status: 'completed',
      startedAt: at,
      endedAt: at,
    });
    return { sessionId, runId, at };
  }
  async function read(n: number, path = file) {
    if (!executor) {
      await useProjectFiles(t, dir);
      executor = new IsolatedExecutor(dir);
    }
    const { sessionId, runId, at } = session(n);
    const [tool] = createProjectTools(
      root,
      ['read_file'],
      executor,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { fullDisk: true },
    );
    const call = { id: 'read-' + n, name: 'read_file', arguments: { path } };
    const result = await tool.execute(call.id, call.arguments);
    archive.save(
      { ownerId: owner, projectId: project, sessionId, runId },
      call,
      result,
      result.details.failed === true,
      at,
    );
    return result;
  }
  async function learn(findings: unknown[], key = 'model', review?: DreamComplete['review']) {
    return learnFromMemoryHistory(store, owner, project, root, 8, {
      notes: [],
      complete: Object.assign(async () => ({ text: JSON.stringify({ findings }) }), {
        cacheKey: key,
        review:
          review ?? (async (_ctx: unknown, items: unknown[]) => new Set(items.map((_, i) => i))),
      }),
    });
  }
  const index = (query: string = lesson.title, onDependencyDrift?: (paths: string[]) => void) =>
    mem.index(owner, project, query, undefined, {
      sessionId: 'next',
      prompt: query,
      onDependencyDrift,
    });
  return { store, mem, root, session, read, learn, index };
}
test('real read_file pages pin Dream to the inspected file and suppress stale startup advice and searches', async (t) => {
  const { mem, root, read, learn, index } = await fixture(t);
  await writeFile(join(root, file), lesson.claim);
  assert.equal((await read(1)).details.filePage, true);
  assert.equal((await read(2)).details.filePage, true);
  assert.equal((await learn([lesson])).findings, 1);
  assert.match(await index(), /按受理号去重/);
  assert.deepEqual(mem.provisionalSearch(owner, project, lesson.title)[0].codePaths, [file]);
  await writeFile(join(root, file), correction);
  const affected: string[] = [];
  const prompt = await index(lesson.title, (paths) => affected.push(...paths));
  assert.deepEqual(affected, [file]);
  assert.match(prompt, /rules\.txt/);
  assert.doesNotMatch(prompt, /按受理号去重/);
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 0);
  assert.deepEqual(await index('调试图标显示'), '');
});

test('Dream cannot rebind an old absolute-path file receipt to the newer file on disk', async (t) => {
  const { root, read, learn, index } = await fixture(t);
  const path = join(root, file);
  await writeFile(path, lesson.claim);
  assert.equal((await read(1, path)).details.filePage, true);
  assert.equal((await read(2, path)).details.filePage, true);
  await writeFile(path, correction);
  assert.equal((await learn([lesson])).findings, 1);
  assert.doesNotMatch(await index(), /按受理号去重/);
});

test('conflicting historical file versions cannot be counted as one stable baseline', async (t) => {
  const { root, read, learn, index, mem } = await fixture(t);
  await writeFile(join(root, file), lesson.claim);
  await read(1);
  await writeFile(join(root, file), correction);
  await read(2);
  assert.equal((await learn([lesson])).findings, 1);
  assert.doesNotMatch(await index(), /按受理号去重/);
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 0);
});

test('one scoped warning for an unresolved read failure, none after success or for another file', async (t) => {
  const { root, read, learn, index, mem, session } = await fixture(t);
  assert.equal((await read(1)).details.failed, true);
  assert.equal((await read(2)).details.failed, true);
  const warning = { ...lesson, type: 'warning', claim: '财务日报遇到 ENOENT 请先核对输入位置。' };
  assert.equal((await learn([warning])).findings, 1);
  const [entry] = await mem.list(owner, project, '', 0, 10, 'provisional');
  assert.match(mem.provisionalSearch(owner, project, undefined, entry.id)[0].text, /核对输入位置/);
  session(3, lesson.claim);
  session(4, lesson.claim);
  assert.equal((await learn([lesson], 'business')).findings, 1);
  const query = '财务日报 ' + file;
  assert.doesNotMatch(await index('财务日报 other.txt'), /ENOENT|核对输入位置/);
  const prompt = await index(query);
  assert.match(prompt, /按受理号去重/);
  assert.match(prompt, /ENOENT/);
  assert.doesNotMatch(prompt, /核对输入位置/);
  await writeFile(join(root, file), lesson.claim);
  assert.equal((await read(5)).details.filePage, true);
  assert.doesNotMatch(await index(query), /ENOENT|核对输入位置/);
  assert.match(await index(query), /按受理号去重/);
});

test('one newer user correction needs an independent review to pause a trial and cannot create its replacement', async (t) => {
  const { mem, session, learn, index } = await fixture(t);
  session(1, lesson.claim);
  session(2, lesson.claim);
  await learn([lesson]);
  assert.match(await index(), /按受理号去重/);
  session(3, correction);
  const invalid = [{ ...lesson, claim: correction, evidence: [0], supersedes: [0] }];
  let reviews = 0;
  const decide = (accept: boolean) => async (ctx: unknown, items: unknown[]) => {
    reviews++;
    assert.equal((ctx as { priorTrials: unknown[] }).priorTrials.length, 1);
    assert.deepEqual(
      items.map((i) => (i as { type: string }).type),
      ['withdrawal'],
    );
    return new Set(accept ? [0] : []);
  };
  await learn(invalid, 'no', decide(false));
  assert.match(await index(), /按受理号去重/);
  await learn(invalid, 'yes', decide(true));
  assert.equal(reviews, 2);
  assert.equal(mem.provisionalSearch(owner, project, lesson.title).length, 0);
  assert.doesNotMatch(await index(), /按受理号去重|逐笔统计/);
});
test('neither a model supersedes index nor an older, temporary or unrelated message can revoke a trial', async (t) => {
  const { session, learn, index } = await fixture(t);
  session(1, lesson.claim);
  session(2, lesson.claim);
  await learn([lesson]);
  session(0, correction);
  session(3, '仅本次' + correction);
  session(4, '更正，研发日报不再展示测试结果。');
  let reviews = 0;
  await learn([{ ...lesson, evidence: [0], supersedes: [0] }], 'attempt', async () => {
    reviews++;
    return new Set([0]);
  });
  assert.equal(reviews, 0);
  assert.match(await index(), /按受理号去重/);
});

test('a revoked rule cannot count as a second independent source for its replacement', async (t) => {
  const { session, learn, index } = await fixture(t);
  session(1, lesson.claim);
  session(2, lesson.claim);
  await learn([lesson]);
  session(3, correction);
  const revised = { ...lesson, claim: '本项目财务日报按原始行逐笔统计。' };
  const result = await learn([{ ...revised, supersedes: [0] }, revised], 'mixed');
  assert.equal(result.findings, 0);
  assert.doesNotMatch(await index(), /按受理号去重|逐笔统计/);
  const replay = await learn(
    [{ ...lesson, title: '日报口径', evidence: [1, 2] }, revised],
    'replay',
  );
  assert.equal(replay.findings, 0);
  assert.doesNotMatch(await index(), /按受理号去重|逐笔统计/);
  session(4, revised.claim);
  assert.equal((await learn([revised], 'later')).findings, 1);
  assert.match(await index(), /逐笔统计/);
});

test('editing the counterexample during independent review invalidates the withdrawal', async (t) => {
  const { session, learn, index } = await fixture(t);
  session(1, lesson.claim);
  session(2, lesson.claim);
  await learn([lesson]);
  session(3, correction);
  let reviewed = false;
  await learn([], 'race', async () => {
    reviewed = true;
    session(3, '没有修改财务日报的统计口径。');
    return new Set([0]);
  });
  assert.equal(reviewed, true);
  assert.match(await index(), /按受理号去重/);
});

test('old note review can see a later correction without treating it as permission to edit', async (t) => {
  const { session, mem, learn, index } = await fixture(t);
  session(1, lesson.claim);
  session(2, lesson.claim);
  await learn([lesson]);
  const prompts: string[] = [];
  const pass = () =>
    mem.generateDreamCandidates(owner, project, async ({ prompt }) => {
      prompts.push(prompt);
      return { text: '{"candidates":[]}' };
    });
  assert.equal((await pass()).called, 1);
  assert.equal((await pass()).called, 0);
  session(3, correction);
  assert.equal((await pass()).called, 1);
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[0].includes(correction) && prompts[1].includes(correction));
  assert.match(await index(), /按受理号去重/);
});

test('a full generation batch leaves room for six independent withdrawal verdicts', async () => {
  const claims = Array.from({ length: 12 }, (_, i) => ({ type: i < 6 ? 'pattern' : 'withdrawal' }));
  const pass = await reviewDreamClaims(
    async () => ({
      text: JSON.stringify({
        verdicts: claims.map((_, index) => ({
          index,
          entailed: true,
          scopePreserved: true,
          noContradiction: true,
          noCausalLeap: true,
        })),
      }),
    }),
    {},
    claims,
  );
  assert.equal(pass.size, 12);
});
