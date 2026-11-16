import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cp,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { Project } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { snapshotEngineProject, type EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { SUBAGENT_CHANGE_LIMITS, SubagentChangesService } from '../apps/agent/subagent-changes.ts';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const owner = 'changes-owner',
  taskId = 'changes-task',
  session = 'changes-session';
const original = Array.from({ length: 160 }, (_, n) => `export const value_${n} = ${n};\n`).join(
  '',
);
const updated = original.replace('value_70 = 70', 'value_70 = 7000');
type StoredTask = SubAgentTask & {
  ownerId: string;
  branchProjectId: string;
  baselineRoot?: string;
};
async function fixture(
  t: TestContext,
  options: {
    baseline?: boolean;
    status?: SubAgentTask['status'];
    before?: Record<string, string | Buffer>;
    after?: Record<string, string | Buffer>;
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-subagent-changes-')));
  const dataDir = join(root, 'local');
  const store = new Store(join(dataDir, 'test.sqlite'));
  const projects = new ProjectService(store, dataDir);
  const main = await projects.create(owner, {
    name: 'Private changes fixture',
    description: '',
    engine: 'Web',
  });
  await mkdir(join(main.root, 'src'));
  await mkdir(join(main.root, 'docs'));
  await writeFile(join(main.root, 'docs', 'game-contract.json'), '{"version":1,"interfaces":{}}');
  const before = options.before ?? { 'src/game.js': original };
  for (const [path, content] of Object.entries(before))
    await writeFile(join(main.root, path), content);
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  });
  const base = await snapshotEngineProject(main.root, false, false);
  const branchRoot = join(dataDir, 'collaboration', owner, taskId, 'project');
  await mkdir(join(branchRoot, '..'), { recursive: true });
  await cp(main.root, branchRoot, { recursive: true, force: false });
  const branch = store.put<Project & { internalTaskId: string }>('project', owner, {
    ...main,
    id: taskId,
    internalTaskId: taskId,
    ...(await projects.identity(branchRoot)),
  });
  const after = options.after ?? { 'src/game.js': updated };
  for (const [path, content] of Object.entries(after))
    await writeFile(join(branchRoot, path), content);
  let task: StoredTask = {
    id: taskId,
    ownerId: owner,
    parentRunId: 'changes-parent',
    sessionId: session,
    projectId: main.id,
    branchProjectId: taskId,
    window: 1,
    goalBinding: { goalId: 'changes-goal', contractHash: hash('goal') },
    role: { id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: ['src/'] },
    objective: 'Review only the delegated module',
    acceptance: 'Main must verify actual source, not a report',
    writePaths: ['src/'],
    dependsOn: [],
    maxTurns: 4,
    turns: 80,
    status: options.status ?? 'reported',
    summary: 'Untrusted report claims no changes and complete acceptance.',
    changes: [],
    leases: [],
    baseSha256: base.sha256,
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
  };
  store.put('subagent-base', owner, { id: taskId, snapshot: base });
  if (options.baseline) {
    const intentId = hash('private-orchestration');
    const baselineRoot = join(dataDir, 'collaboration-baselines', owner, intentId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    await cp(main.root, baselineRoot, { recursive: true, force: false });
    const contract = base.files.find((file) => file.path === 'docs/game-contract.json')!;
    task = {
      ...task,
      orchestrationId: intentId,
      baselineRoot,
      sourceBinding: {
        contractPath: 'docs/game-contract.json',
        contractSha256: contract.sha256,
        sourceSha256: base.sha256,
      },
    };
    store.put('game-collaboration-dispatch', owner, {
      id: intentId,
      projectId: main.id,
      sessionId: session,
      goalId: task.goalBinding!.goalId,
      goalContractHash: task.goalBinding!.contractHash,
      parentRunId: task.parentRunId,
      baselineRoot,
      sourceSha256: base.sha256,
      contractSha256: contract.sha256,
      taskIds: [taskId],
      status: 'started',
    });
  }
  const reseal = async (patch: Partial<StoredTask> = {}) => {
    const current = await snapshotEngineProject(branchRoot, false, false);
    const before = new Map(base.files.map((file) => [file.path, file.sha256]));
    const changes = current.files
      .filter((file) => before.get(file.path) !== file.sha256)
      .map((file) => ({
        path: file.path,
        before: before.get(file.path) ?? null,
        after: file.sha256,
      }));
    task = store.put('subagent-task', owner, {
      ...task,
      branchSha256: current.sha256,
      changes,
      ...patch,
    });
    return task;
  };
  await reseal();
  const calls: { root: string; operation: string; writable: boolean }[] = [];
  let intercept: ((root: string, signal?: AbortSignal) => Promise<void>) | undefined;
  const executor = {
    file: async <T>(
      root: string,
      writable: boolean,
      operation: string,
      _args: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      signal?.throwIfAborted();
      calls.push({ root, operation, writable });
      assert.equal(writable, false);
      assert.equal(operation, 'fingerprint_project');
      await intercept?.(root, signal);
      signal?.throwIfAborted();
      return (await snapshotEngineProject(root, false, false)) as T;
    },
  };
  const service = new SubagentChangesService({ store, dataDir, projects, executor });
  const input = { ownerId: owner, projectId: main.id, sessionId: session, taskId };
  return {
    root,
    dataDir,
    store,
    projects,
    main,
    branch,
    branchRoot,
    base,
    calls,
    executor,
    service,
    input,
    get task() {
      return task;
    },
    reseal,
    intercept: (handler: typeof intercept) => {
      intercept = handler;
    },
  };
}

test('actual manifest and compact unified diff ignore the report and use byte-matched Main as an explicit before source', async (t) => {
  const f = await fixture(t);
  const beforeRecords = JSON.stringify(
    f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
  );
  const manifest = await f.service.review(f.input);
  assert.equal(manifest.status, 'sealed');
  assert.equal(manifest.totalFiles, 1);
  assert.match(manifest.text, /src\/game.js/u);
  assert.match(manifest.text, /matches_before/u);
  assert.doesNotMatch(manifest.text, /Untrusted report/u);
  const diff = await f.service.review({ ...f.input, path: 'src/game.js' });
  assert.equal(diff.beforeSource, 'current-main-matches-sealed-before');
  assert.equal(diff.file?.beforeSha256, hash(original));
  assert.equal(diff.file?.afterSha256, hash(updated));
  assert.equal(diff.file?.mainSha256, hash(original));
  assert.match(diff.text, /-export const value_70 = 70;/u);
  assert.match(diff.text, /\+export const value_70 = 7000;/u);
  assert.doesNotMatch(diff.text, /value_159/u);
  assert.ok(diff.text.length < 1000);
  assert.equal(diff.inspection?.origin, 'subagent-changes');
  assert.equal(diff.inspection?.fileSha256, hash(diff.text));
  assert.equal(diff.inspection?.archiveRef, diff.ref);
  assert.equal(diff.inspection?.sourceSha256, f.task.branchSha256);
  assert.equal(diff.grantsAcceptance, false);
  assert.equal(diff.grantsPermissions, false);
  assert.equal(diff.applied, false);
  assert.equal(
    JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()),
    beforeRecords,
  );
  assert.equal(await readFile(join(f.main.root, 'src/game.js'), 'utf8'), original);
  assert.equal(await readFile(join(f.branchRoot, 'src/game.js'), 'utf8'), updated);
});

test('changed Main without original bytes is beforeUnavailable while real after and independent conflict SHA remain readable', async (t) => {
  const f = await fixture(t);
  const mainText = 'Current Main work is different; never pretend it was the old base.\n';
  await writeFile(join(f.main.root, 'src/game.js'), mainText);
  const diff = await f.service.review({ ...f.input, path: 'src/game.js', view: 'diff' });
  assert.equal(diff.beforeUnavailable, true);
  assert.equal(diff.beforeSource, 'unavailable');
  assert.equal(diff.contentStatus, 'before_unavailable');
  assert.equal(diff.format, 'metadata');
  assert.equal(diff.inspection, undefined);
  assert.equal(diff.file?.mainRelation, 'conflict');
  assert.equal(diff.file?.mainSha256, hash(mainText));
  assert.doesNotMatch(diff.text, /Current Main work/u);
  const after = await f.service.review({
    ...f.input,
    path: 'src/game.js',
    view: 'after',
    limit: 4000,
  });
  assert.equal(after.contentStatus, 'text');
  assert.equal(after.beforeUnavailable, true);
  assert.equal(after.sha256, hash(updated));
  assert.equal(after.text, updated.slice(0, 4000));
});

test('per-file before fallback remains exact when other Main files changed, and the actual unified diff applies to an independent scratch copy', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.main.root, 'src/unrelated-new-file.js'), 'independent Main work\n');
  const page = await f.service.review({ ...f.input, path: 'src/game.js' });
  assert.notEqual(page.mainSourceSha256, f.base.sha256);
  assert.equal(page.file?.mainRelation, 'matches_before');
  assert.equal(page.beforeSource, 'current-main-matches-sealed-before');
  const scratch = join(f.root, 'patch-verification-only');
  await mkdir(join(scratch, 'src'), { recursive: true });
  await writeFile(join(scratch, 'src/game.js'), original);
  const patch = join(f.root, 'actual-diff.patch');
  await writeFile(patch, page.text);
  await promisify(execFile)('/usr/bin/patch', ['-s', '-p1', '-d', scratch, '-i', patch], {
    timeout: 5000,
  });
  assert.equal(await readFile(join(scratch, 'src/game.js'), 'utf8'), updated);
  assert.equal(await readFile(join(f.main.root, 'src/game.js'), 'utf8'), original);
  assert.equal(await readFile(join(f.branchRoot, 'src/game.js'), 'utf8'), updated);
});

test('optional host-owned source is fully checked, and a different snapshot cannot masquerade as old before bytes', async (t) => {
  const f = await fixture(t);
  const owned = join(f.dataDir, 'owned-source-snapshot', 'project');
  await mkdir(join(owned, '..'), { recursive: true });
  await cp(f.main.root, owned, { recursive: true, force: false });
  await writeFile(join(f.main.root, 'src/game.js'), 'new Main');
  const service = new SubagentChangesService({
    store: f.store,
    dataDir: f.dataDir,
    projects: f.projects,
    executor: f.executor,
    resolveBaseline: async (scope) => {
      assert.deepEqual(scope, {
        ownerId: owner,
        projectId: f.main.id,
        sessionId: session,
        taskId,
        baseSha256: f.base.sha256,
      });
      return {
        root: owned,
        referenceId: 'host-owned-source-receipt',
        source: 'host-owned-immutable-source',
      };
    },
  });
  const before = await service.review({ ...f.input, path: 'src/game.js', view: 'before' });
  assert.equal(before.beforeSource, 'host-owned-immutable-source');
  assert.equal(before.sha256, hash(original));
  await writeFile(join(owned, 'src/game.js'), 'different source');
  await assert.rejects(service.review({ ...f.input, path: 'src/game.js', view: 'before' }), {
    code: 'SUBAGENT_CHANGES_BASELINE_INVALID',
  });
});

test('owned host baseline supplies exact old bytes despite Main changes; intent scope, full base SHA and bytes are checked', async (t) => {
  const f = await fixture(t, { baseline: true });
  await writeFile(join(f.main.root, 'src/game.js'), 'independent new Main work\n');
  const before = await f.service.review({ ...f.input, path: 'src/game.js', view: 'before' });
  assert.equal(before.beforeSource, 'host-orchestration-baseline');
  assert.equal(before.sha256, hash(original));
  assert.equal(before.file?.mainRelation, 'conflict');
  const [intent] = f.store.list<Record<string, unknown> & { id: string }>(
    'game-collaboration-dispatch',
    owner,
  );
  f.store.put('game-collaboration-dispatch', owner, { ...intent, sessionId: 'another-session' });
  await assert.rejects(f.service.review({ ...f.input, path: 'src/game.js' }), {
    code: 'SUBAGENT_CHANGES_BASELINE_INVALID',
  });
  f.store.put('game-collaboration-dispatch', owner, intent);
  await writeFile(join(f.task.baselineRoot!, 'src/game.js'), 'tampered old baseline\n');
  await assert.rejects(f.service.review({ ...f.input, path: 'src/game.js' }), {
    code: 'SUBAGENT_CHANGES_BASELINE_INVALID',
  });
});

test('stale source, incorrect declared changes and corrupt frozen manifest refuse honest-looking reports', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.branchRoot, 'src/game.js'), updated + '// late write\n');
  await assert.rejects(f.service.review(f.input), { code: 'SUBAGENT_CHANGES_STALE' });
  await f.reseal({ summary: 'Everything is correct', changes: [] });
  await assert.rejects(f.service.review(f.input), {
    code: 'SUBAGENT_CHANGES_DECLARATION_MISMATCH',
  });
  await f.reseal();
  f.store.put('subagent-base', owner, {
    id: taskId,
    snapshot: { ...f.base, files: f.base.files.map((file) => ({ ...file, sha256: hash('fake') })) },
  });
  await assert.rejects(f.service.review(f.input), { code: 'SUBAGENT_CHANGES_INTEGRITY' });
});

test('scope, requested paths, task write fence and revoked access fail closed with no DB migration', async (t) => {
  const f = await fixture(t);
  for (const input of [
    { ...f.input, ownerId: 'foreign-owner' },
    { ...f.input, sessionId: 'foreign-session' },
    { ...f.input, projectId: 'foreign-project' },
    { ...f.input, taskId: 'foreign-task' },
  ])
    await assert.rejects(f.service.review(input), { code: 'SUBAGENT_CHANGES_SCOPE' });
  for (const path of ['../escape', '/tmp/escape', 'a\\b', 'src/../docs/game-contract.json'])
    await assert.rejects(f.service.review({ ...f.input, path }), {
      code: 'SUBAGENT_CHANGES_INVALID',
    });
  await assert.rejects(f.service.review({ ...f.input, path: '.env' }), {
    code: 'SUBAGENT_CHANGES_PATH_NOT_CHANGED',
  });
  await f.reseal({ writePaths: [] });
  await assert.rejects(f.service.review(f.input), { code: 'SUBAGENT_CHANGES_OUTSIDE_TASK' });
  await f.reseal({ writePaths: ['src/'] });
  f.store.put('project', owner, { ...f.main, access: 'revoked' });
  await assert.rejects(f.service.review(f.input), { code: 'SUBAGENT_CHANGES_PERMISSION' });
  const { rootIdentity: _, ...legacy } = f.main;
  f.store.put('project', owner, legacy);
  const row = JSON.stringify(f.store.get('project', f.main.id, owner));
  await assert.rejects(f.service.review(f.input), {
    code: 'SUBAGENT_CHANGES_PROJECT_IDENTITY_REQUIRED',
  });
  assert.equal(JSON.stringify(f.store.get('project', f.main.id, owner)), row);
});

test('private symlink, hardlink and root relocation refuse reads instead of following another task or source', async (t) => {
  const f = await fixture(t);
  const file = join(f.branchRoot, 'src/game.js'),
    outside = join(f.root, 'outside');
  await writeFile(outside, updated);
  await unlink(file);
  await symlink(outside, file);
  await assert.rejects(f.service.review(f.input), /符号链接/u);
  await unlink(file);
  await link(outside, file);
  await assert.rejects(f.service.review(f.input), /硬链接/u);
  await unlink(file);
  await writeFile(file, updated);
  await rename(f.branchRoot, f.branchRoot + '-moved');
  await mkdir(f.branchRoot);
  await assert.rejects(f.service.review(f.input), { code: 'SUBAGENT_CHANGES_ROOT_CHANGED' });
});

test('running and interrupted source is not_final and does not treat empty task claims or diffs as acceptance', async (t) => {
  const f = await fixture(t, { status: 'running' });
  await f.reseal({ changes: [], branchSha256: f.base.sha256 });
  const page = await f.service.review({ ...f.input, path: 'src/game.js', view: 'after' });
  assert.equal(page.status, 'not_final');
  assert.equal(page.file?.afterSha256, hash(updated));
  assert.equal(page.totalFiles, 1);
  assert.equal(page.grantsAcceptance, false);
  await f.reseal({ status: 'interrupted', changes: [] });
  assert.equal((await f.service.review(f.input)).status, 'not_final');
  await f.reseal({ status: 'stale' });
  assert.equal((await f.service.review(f.input)).status, 'sealed');
});

test('binary, invalid UTF-8 and content budget are explicit and never expose fabricated replacement text or read coverage', async (t) => {
  const f = await fixture(t, {
    before: {
      'src/picture.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]),
      'src/raw.txt': Buffer.from([255, 254, 253]),
      'src/large.js': 'before\n',
    },
    after: {
      'src/picture.png': Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1]),
      'src/raw.txt': Buffer.from([255, 254, 252]),
      'src/large.js': 'x'.repeat(SUBAGENT_CHANGE_LIMITS.textFileBytes + 1),
    },
  });
  for (const [path, status] of [
    ['src/picture.png', 'binary'],
    ['src/raw.txt', 'invalid_utf8'],
    ['src/large.js', 'too_large'],
  ] as const) {
    const page = await f.service.review({ ...f.input, path, view: 'after' });
    assert.equal(page.contentStatus, status);
    assert.equal(page.text, '');
    assert.equal(page.inspection, undefined);
    assert.ok(page.file?.afterSha256);
  }
});

test('stable refs paginate exact after bytes and stale refs reject a later sealed source without silently rebasing', async (t) => {
  const expected = '源码 🐉\r\n'.repeat(1100);
  const f = await fixture(t, { after: { 'src/game.js': expected } });
  let offset = 0,
    ref: string | undefined,
    text = '';
  while (true) {
    const page = await f.service.review({
      ...f.input,
      path: 'src/game.js',
      view: 'after',
      offset,
      limit: 999,
      ...(ref ? { ref } : {}),
    });
    ref = page.ref;
    assert.ok(page.text.length <= 999);
    assert.equal(page.inspection?.offset, offset);
    assert.equal(page.inspection?.end, offset + page.text.length);
    assert.equal(page.inspection?.totalChars, expected.length);
    assert.equal(page.inspection?.fileSha256, hash(expected));
    text += page.text;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.equal(text, expected);
  await writeFile(join(f.branchRoot, 'src/game.js'), expected + 'new');
  await f.reseal();
  await assert.rejects(f.service.review({ ...f.input, path: 'src/game.js', view: 'after', ref }), {
    code: 'SUBAGENT_CHANGES_STALE_REF',
  });
  await assert.rejects(f.service.review({ ...f.input, limit: 4001 }), {
    code: 'SUBAGENT_CHANGES_INVALID',
  });
});

test('source change or task cancellation during an async read returns no mixed-version page and never revives the task', async (t) => {
  const f = await fixture(t);
  let privateReads = 0;
  f.intercept(async (root) => {
    if (root === f.branchRoot && ++privateReads === 2)
      await writeFile(join(root, 'src/game.js'), updated + '// environment changed\n');
  });
  await assert.rejects(f.service.review({ ...f.input, path: 'src/game.js' }), {
    code: 'SUBAGENT_CHANGES_STALE',
  });
  await f.reseal();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let blocked = false;
  f.intercept(async () => {
    if (!blocked) {
      blocked = true;
      entered();
      await gate;
    }
  });
  const pending = f.service.review(f.input);
  await started;
  f.store.put('subagent-task', owner, {
    ...f.task,
    status: 'cancelled',
    cancellation: { origin: 'user', at: '2026-11-04T00:00:00.000Z' },
  });
  release();
  await assert.rejects(pending, { code: 'SUBAGENT_CHANGES_STALE' });
  assert.equal(f.store.get<SubAgentTask>('subagent-task', taskId, owner)?.status, 'cancelled');
});

test('pre-cancel and active sandbox cancellation perform no state transitions or project mutation', async (t) => {
  const f = await fixture(t);
  const before = JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all());
  await assert.rejects(f.service.review(f.input, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(f.calls.length, 0);
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  f.intercept(async (_root, signal) => {
    entered();
    await new Promise<void>((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    });
  });
  const controller = new AbortController();
  const pending = f.service.review(f.input, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(
    JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()),
    before,
  );
  assert.equal(await readFile(join(f.branchRoot, 'src/game.js'), 'utf8'), updated);
});

test('new/deleted files and no-newline markers are real unified diffs, not summaries', async (t) => {
  const f = await fixture(t, {
    status: 'running',
    before: { 'src/deleted.js': 'old without newline' },
    after: { 'src/added.js': 'new without newline' },
  });
  await unlink(join(f.branchRoot, 'src/deleted.js'));
  const added = await f.service.review({ ...f.input, path: 'src/added.js' });
  assert.match(added.text, /^--- \/dev\/null\n\+\+\+ b\/src\/added.js\n@@ -0,0 \+1,1 @@/u);
  assert.match(added.text, /\\ No newline at end of file/u);
  assert.equal(added.beforeSource, 'absent');
  const deleted = await f.service.review({ ...f.input, path: 'src/deleted.js' });
  assert.match(deleted.text, /^--- a\/src\/deleted.js\n\+\+\+ \/dev\/null/u);
  assert.equal(deleted.file?.kind, 'deleted');
  assert.equal(deleted.file?.afterSha256, null);
});

test('real IsolatedExecutor and ProjectService review reads the private snapshot without writing DB or either project', async (t) => {
  const f = await fixture(t, { baseline: true });
  // Keep the sandbox SDK's UNIX socket below the macOS path length limit.
  const shortTmp = await mkdtemp('/tmp/lm-chg-');
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = shortTmp;
  const executor = new IsolatedExecutor(join(f.root, 'isolated'));
  try {
    const ready = await executor.ready();
    assert.equal(ready.available, true, ready.error);
    const service = new SubagentChangesService({
      store: f.store,
      dataDir: f.dataDir,
      projects: f.projects,
      executor,
    });
    const before = JSON.stringify(
      f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(),
    );
    const page = await service.review({ ...f.input, path: 'src/game.js' });
    assert.equal(page.format, 'unified-diff');
    assert.equal(page.beforeSource, 'host-orchestration-baseline');
    assert.equal(page.privateSourceSha256, f.task.branchSha256);
    assert.equal(
      JSON.stringify(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()),
      before,
    );
    assert.equal((await snapshotEngineProject(f.main.root, false, false)).sha256, f.base.sha256);
    assert.equal(
      (await snapshotEngineProject(f.branchRoot, false, false)).sha256,
      f.task.branchSha256,
    );
  } finally {
    await executor.close();
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await rm(shortTmp, { recursive: true, force: true });
  }
});
