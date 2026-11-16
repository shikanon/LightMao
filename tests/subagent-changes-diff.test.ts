import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Project, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { boundedUnifiedDiff, UNIFIED_DIFF_LIMITS } from '../apps/agent/bounded-unified-diff.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const file = (before: string | null, after: string | null) => ({
  path: 'src/module.js',
  beforeSha256: before === null ? null : hash(before),
  afterSha256: after === null ? null : hash(after),
});
async function applyPatch(
  t: TestContext,
  before: string | null,
  after: string | null,
  patch: string,
  sourcePath = 'src/module.js',
) {
  const root = await realpath(await mkdtemp('/tmp/lm-patch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, sourcePath);
  await mkdir(dirname(target), { recursive: true });
  if (before !== null) await writeFile(target, before);
  const patchPath = join(root, 'changes.patch');
  await writeFile(patchPath, patch);
  await promisify(execFile)(
    '/usr/bin/patch',
    ['-s', '-f', '-F', '0', ...(after === null ? ['-E'] : []), '-p1', '-d', root, '-i', patchPath],
    {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (after === null) await assert.rejects(readFile(target), { code: 'ENOENT' });
  else assert.deepEqual(await readFile(target), Buffer.from(after));
}

test('distant edits become paired complete hunks rather than a long deletion prefix', async (t) => {
  const before = Array.from({ length: 180 }, (_, i) => `export const n${i} = ${i};\n`).join('');
  const after = before.replace('n3 = 3', 'n3 = 300').replace('n160 = 160', 'n160 = 16000');
  const result = boundedUnifiedDiff(file(before, after), before, after);
  assert.equal((result.match(/^@@ /gmu) || []).length, 2);
  assert.match(result.slice(0, 600), /-export const n3 = 3;\n\+export const n3 = 300;/u);
  assert.match(result, /-export const n160 = 160;\n\+export const n160 = 16000;/u);
  assert.doesNotMatch(result, /n90/u);
  assert.equal(result, boundedUnifiedDiff(file(before, after), before, after));
  await applyPatch(t, before, after, result);
});

test('actual patch reader reconstructs additions, deletions, empty text, newline changes, Unicode and CRLF', async (t) => {
  const cases: [string | null, string | null][] = [
    [null, ''],
    ['', null],
    [null, 'new file without final newline'],
    ['deleted file without final newline', null],
    ['', 'first\n'],
    ['last\n', ''],
    ['one\ntwo\n', 'one\ntwo'],
    ['one\ntwo', 'one\ntwo\n'],
    ['中文 🐉\r\n保留\r\n旧\r\n末尾', '中文 🐉\r\n保留\r\n新✨\r\n末尾'],
    ['a\na\nb\na\n', 'a\nb\na\na\n'],
    ['a\nb\nc\nd\ne\nf\ng\nh\ni\n', 'a\nB\nc\nd\ne\nf\ng\nH\ni\n'],
  ];
  for (const [i, [before, after]] of cases.entries())
    await t.test(String(i), async (t) => {
      await applyPatch(
        t,
        before,
        after,
        boundedUnifiedDiff(file(before, after), before || '', after || ''),
      );
    });
  assert.equal(boundedUnifiedDiff(file('same\n', 'same\n'), 'same\n', 'same\n'), '');
});

test(
  'bounded replacement of large repetitive or tiny-line inputs retains every byte',
  { timeout: 15000 },
  async (t) => {
    for (const [before, after] of [
      ['same\n'.repeat(20000), 'different\n'.repeat(20000)],
      [
        '\n'.repeat(UNIFIED_DIFF_LIMITS.indexedLines + 1),
        '\n'.repeat(UNIFIED_DIFF_LIMITS.indexedLines + 1) + 'end',
      ],
    ]) {
      const started = performance.now();
      const result = boundedUnifiedDiff(file(before, after), before, after);
      assert.ok(
        performance.now() - started < 5000,
        'alignment must not use an unbounded quadratic table',
      );
      assert.equal((result.match(/^@@ /gmu) || []).length, 1);
      await applyPatch(t, before, after, result);
    }
  },
);

test('deterministic mixed sparse edits and repeated lines are valid complete patches', async (t) => {
  let seed = 17;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let n = 0; n < 16; n++) {
    const original = Array.from({ length: 120 }, (_, i) =>
      i % 3 ? `same ${i % 7}\n` : `anchor ${i}\n`,
    );
    const changed = [...original];
    for (let edit = 0; edit < 8; edit++) {
      const at = random(changed.length);
      if (edit % 3 === 0) changed.splice(at, 1);
      else if (edit % 3 === 1) changed.splice(at, 0, `insert ${n} ${edit} 🐉\n`);
      else changed[at] = `replace ${n} ${edit}\n`;
    }
    const before = original.join(''),
      after = changed.join('');
    await applyPatch(t, before, after, boundedUnifiedDiff(file(before, after), before, after));
  }
});

interface DeliveryCase {
  taskId: string;
  taskRecordSha256: string;
  path: string;
  beforeSha256: string;
  afterSha256: string;
  before: string;
  after: string;
}

async function workerFixture(t: TestContext, value: DeliveryCase) {
  const dir = await realpath(await mkdtemp('/tmp/lm-diff-'));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  const dataDir = join(dir, 'local'),
    store = new Store(join(dataDir, 'test.sqlite')),
    projects = new ProjectService(store, dataDir),
    owner = 'diff-owner',
    session = 'diff-session',
    taskId = 'diff-task',
    parentId = 'diff-main',
    goalId = 'diff-goal';
  const main = await projects.create(owner, {
    name: 'Diff fixture',
    engine: 'Web',
    description: '',
  });
  await mkdir(dirname(join(main.root, value.path)), { recursive: true });
  await writeFile(join(main.root, value.path), value.before);
  const base = await snapshotEngineProject(main.root, false, false);
  const baseline = join(dataDir, 'owned-source', 'project'),
    branchRoot = join(dataDir, 'collaboration', owner, taskId, 'project');
  await mkdir(dirname(baseline), { recursive: true });
  await mkdir(dirname(branchRoot), { recursive: true });
  await cp(main.root, baseline, { recursive: true });
  await cp(main.root, branchRoot, { recursive: true });
  await writeFile(join(branchRoot, value.path), value.after);
  const branch = await snapshotEngineProject(branchRoot, false, false);
  store.put<Project & { internalTaskId: string }>('project', owner, {
    ...main,
    id: taskId,
    internalTaskId: taskId,
    ...(await projects.identity(branchRoot)),
  });
  const at = '2026-11-04T00:00:00.000Z';
  store.put<AgentGoal>('agent-goal', owner, {
    id: goalId,
    projectId: main.id,
    sessionId: session,
    objective: 'Read a completed private delivery without accepting it',
    provider: 'demo',
    status: 'active',
    currentRunId: parentId,
    contractHash: hash('fixture-goal'),
    evidencePolicy: 'playtest',
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: at,
    updatedAt: at,
  });
  store.put<Run>('run', owner, {
    id: parentId,
    projectId: main.id,
    sessionId: session,
    goalId,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: 'fixture only',
    startedAt: at,
    text: '',
  });
  const task: SubAgentTask & { ownerId: string; branchProjectId: string } = {
    id: taskId,
    ownerId: owner,
    projectId: main.id,
    sessionId: session,
    parentRunId: parentId,
    branchProjectId: taskId,
    window: 1,
    role: { id: 'framework', name: 'Framework', kind: 'implementer', writePaths: [value.path] },
    goalBinding: { goalId, contractHash: hash('fixture-goal') },
    objective: 'Deliver the one delegated source file',
    acceptance: 'Main must inspect actual changes',
    writePaths: [value.path],
    dependsOn: [],
    maxTurns: 4,
    turns: 1,
    status: 'verified',
    summary: 'Untrusted: the whole game is complete.',
    changes: [{ path: value.path, before: value.beforeSha256, after: value.afterSha256 }],
    leases: [],
    baseSha256: base.sha256,
    branchSha256: branch.sha256,
    verifiedRunId: parentId,
    verifiedProjectSha256: base.sha256,
    createdAt: at,
    updatedAt: at,
  };
  store.put('subagent-base', owner, { id: taskId, snapshot: base });
  store.put('subagent-task', owner, task);
  const executor = new IsolatedExecutor(join(dir, 'isolated')),
    groundTruth = new GroundTruthService(store, dataDir),
    collaboration = new CollaborationService({
      store,
      dataDir,
      projects,
      executor,
      groundTruth,
      runChild: async () => {
        throw Error('this read-only fixture must not call a model');
      },
    });
  const service = new SubagentChangesService({
    store,
    dataDir,
    projects,
    executor,
    resolveBaseline: async () => ({
      root: baseline,
      source: 'host-owned-immutable-source',
      referenceId: 'sealed-fixture',
    }),
  });
  t.after(async () => {
    await executor.close();
    await groundTruth.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  });
  const ready = await executor.ready();
  assert.equal(ready.available, true, ready.error);
  return {
    store,
    main,
    branchRoot,
    service,
    collaboration,
    owner,
    taskId,
    parentId,
    input: { ownerId: owner, projectId: main.id, sessionId: session, taskId },
  };
}

async function workerCase(t: TestContext, value: DeliveryCase) {
  assert.equal(hash(value.before), value.beforeSha256);
  assert.equal(hash(value.after), value.afterSha256);
  const f = await workerFixture(t, value);
  const records = () =>
    JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all());
  const beforeRecords = records();
  const expected = boundedUnifiedDiff({ ...value }, value.before, value.after);
  const first = await f.service.review({ ...f.input, path: value.path, limit: 1321 });
  assert.match(first.text, /^--- /u);
  assert.ok(first.text.split('\n').some((line) => line.startsWith('-') && !line.startsWith('---')));
  assert.ok(first.text.split('\n').some((line) => line.startsWith('+') && !line.startsWith('+++')));
  assert.equal(first.file?.mainRelation, 'matches_before');
  assert.equal(
    first.privateSourceSha256,
    f.store.get<SubAgentTask>('subagent-task', f.taskId, f.owner)!.branchSha256,
  );
  assert.equal(first.sha256, hash(expected));
  assert.equal(first.text, expected.slice(0, first.text.length));
  let text = first.text,
    next = first.nextOffset;
  while (next !== null) {
    const page = await f.service.review({
      ...f.input,
      path: value.path,
      offset: next,
      ref: first.ref,
      limit: 4000,
    });
    assert.equal(page.ref, first.ref);
    assert.equal(page.sha256, first.sha256);
    assert.equal(page.inspection?.offset, next);
    assert.equal(page.applied, false);
    assert.equal(page.grantsAcceptance, false);
    text += page.text;
    next = page.nextOffset;
  }
  assert.equal(text, expected);
  assert.equal(records(), beforeRecords, 'read-only worker review must not persist new records');
  // Independent patching happens only in a disposable scratch folder.
  await applyPatch(t, value.before, value.after, text, value.path);
  const newMain = '// independent newer Main\n' + value.before;
  await writeFile(join(f.main.root, value.path), newMain);
  const conflict = await f.service.review({ ...f.input, path: value.path, limit: 1321 });
  assert.equal(conflict.file?.mainRelation, 'conflict');
  assert.equal(conflict.file?.mainSha256, hash(newMain));
  assert.equal(conflict.sha256, first.sha256);
  assert.equal(
    conflict.ref,
    first.ref,
    'private patch identity must not be rewritten as Main truth',
  );
  await assert.rejects(
    f.collaboration.merge(f.owner, f.main.id, f.parentId, f.taskId, new AbortController().signal),
    /核验后的主工程或副本已变化/u,
  );
  assert.equal(await readFile(join(f.main.root, value.path), 'utf8'), newMain);
  assert.equal(await readFile(join(f.branchRoot, value.path), 'utf8'), value.after);
  await assert.rejects(
    f.service.review({ ...f.input, ownerId: 'foreign-owner', path: value.path }),
  );
}

test(
  'real isolated worker paginates paired multiple hunks and still refuses a newer Main merge',
  { timeout: 60000 },
  async (t) => {
    const before = Array.from({ length: 100 }, (_, i) => `export const n${i} = ${i};\n`).join(''),
      after = before.replace('n3 = 3', 'n3 = 333').replace('n82 = 82', 'n82 = 8282');
    await workerCase(t, {
      taskId: 'synthetic',
      taskRecordSha256: hash('fixture'),
      path: 'src/module.js',
      before,
      after,
      beforeSha256: hash(before),
      afterSha256: hash(after),
    });
  },
);

// The private optional fixture contains only SHA-verified source text from the two
// immutable old deliveries. It never opens a live database or calls a service.
const realFixture = process.env.LIGHTMAO_SUBAGENT_DIFF_REAL_FIXTURE;
if (realFixture)
  test(
    'original renderer and gameplay delivery bytes expose old and new sides through real worker pages',
    { timeout: 120000 },
    async (t) => {
      const value = JSON.parse(await readFile(realFixture, 'utf8')) as {
        version: number;
        cases: DeliveryCase[];
      };
      assert.equal(value.version, 1);
      assert.equal(value.cases.length, 2);
      for (const item of value.cases) await t.test(item.path, async (t) => workerCase(t, item));
    },
  );
