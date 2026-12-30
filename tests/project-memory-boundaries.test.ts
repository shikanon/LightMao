import { assignMemory } from './project-memory-fixture.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, CloudBootstrap } from '../packages/shared/types.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { GoalObserver } from '../apps/agent/goal-observer.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { memoryContentSha } from '../apps/agent/memory-evidence.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ProjectMemoryFiles, reconcileAllProjectMemory, migrateLegacyProjectExperience } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { captureMemoryCodeBaseline } from '../apps/agent/project-memory-review.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { gitSourcePaths } from '../apps/agent/worktree-git.ts';

const owner = 'memory-boundary-test';
const intentKind = 'project-memory-file-write';
const registry = 'project-memory-file-v2';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-boundary-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir);
  const project = await projects.create(owner, { name: 'Test', description: '', engine: '通用' });
  const { root, id } = project;
  const memory = new ProjectMemoryFiles(store, root);
  const intake = new ProjectMemoryIntake(store, async (user, p) => (await projects.requireAccess(p, user, true)).root);
  const index = join(dir, 'local.sqlite.memory', 'index',
    memoryContentSha(JSON.stringify(['lightmao-memory-v2', owner, id, 'readme'])).slice(0, 32), 'README.md');
  const enqueue = () => {
    const message: ChatMessage = {
      id: 'user-rule', role: 'user', mode: 'ark', text: '请记住：缓存版本 = CacheV2', at: new Date().toISOString(),
    };
    assignMemory(message,'source',{action:'remember',title:'缓存版本',value:'CacheV2'});
    store.put('session', owner, { id: 'source', projectId: id, messages: [message] });
    return intake.captureUserMessage(owner, id, 'source', message)!;
  };
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(async () => {
    await intake.close();
    store.close();
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, projects, project, root, id, memory, intake, index, enqueue };
}

test('file observations reject symlinks and FIFOs without blocking or dropping a valid peer',
  { skip: process.platform === 'win32' }, async t => {
    const { dir, root } = await fixture(t);
    const fifo = join(root, 'pipe');
    await promisify(execFile)('mkfifo', [fifo]);
    await writeFile(join(root, 'valid.js'), 'valid');
    await symlink(join(dir, 'local.sqlite'), join(root, 'alias.js'));
    // Unblock a regressed blocking open so the test can terminate and report the error.
    let timedOut = false;
    const release = setTimeout(async () => {
      timedOut = true;
      const writer = await open(fifo, constants.O_RDWR | constants.O_NONBLOCK);
      await writer.close();
    }, 2000);
    try {
      const files = await captureMemoryCodeBaseline(root, ['pipe', 'alias.js', 'valid.js']);
      assert.deepEqual(files.map(file => file.state), ['unavailable', 'unavailable', 'read']);
      assert.equal(timedOut, false);
    } finally { clearTimeout(release); }
  });

for (const git of [false, true]) {
  test('memory decisions preserve the playtest and Goal version, runtime Markdown edits invalidate both (' +
    (git ? 'Git' : 'ordinary folder') + ')', async t => {
    const { dir, store, projects, root, id, memory, intake, index, enqueue } = await fixture(t);
    if (git) await promisify(execFile)('git', ['init', '-q'], { cwd: root });
    await mkdir(join(root, 'memory', '_inbox'), { recursive: true });
    const readme = join(root, 'memory', 'README.md');
    const relative = git ? 'memory/_inbox/rules.md' : 'memory/rules.md';
    const input = join(root, relative);
    const raw = '# 游戏计分\n\n每次得分 2 分。\n';
    await writeFile(readme, '用户自己的说明文档');
    await writeFile(input, raw);
    await writeFile(join(root, 'index.html'), '<script>fetch("' + relative + '")</script>');
    const fingerprint = async () => snapshotEngineProject(root, false, false, await gitSourcePaths(root));
    const executor = { file: fingerprint } as unknown as IsolatedExecutor;
    const service = new PlaytestService(store, dir, executor, projects, '');
    const traces = new TraceService(store);
    const workflows = new WorkflowService(store);
    const session = 'test-session', run = 'test-run';
    const created = workflows.create(owner, session, id, '完成页面测试并验证首帧加载情况', 'ark', { evidencePolicy: 'playtest' });
    const goal = workflows.begin(owner, created.id, run);
    traces.start({ owner, project: id, session, run }, { goalId: goal.id });
    const observer = new GoalObserver({
      owner, session, run, goal, root, backend: 'https://backend.example.test', projectRevision: 1,
      executor, workflows, traces, signal: new AbortController().signal, stop: () => {},
      collaboration: () => ({ unresolvedChildren: 0, conflictedLeases: 0, contradictedChildren: 0 }),
    });
    const bootstrap: CloudBootstrap = {
      user: { id: owner, role: 'member', name: 'Test', status: 'active', email: 'fixture@example.test', createdAt: new Date().toISOString() },
      permissions: { mode: 'full', revision: 1 }, plugins: [], skills: [], assets: [],
      model: { alias: 'ark', label: 'Fixture', modelId: 'fixture', enabled: true, revision: 1 },
      arkConfigured: false, demoAllowed: false,
    };
    try {
      await observer.start(bootstrap);
      const before = await fingerprint();
      assert.ok(before.files.some(f => f.path === relative));
      assert.ok(before.files.some(f => f.path === 'memory/README.md'));
      store.put('engine-input', owner, { id: 'baseline', ...before });
      const verify = () => service.verifyEngineVersion(owner, 'baseline', root);
      await verify();
      const [draft] = await memory.list(owner, id);
      const published = await memory.review(owner, id, draft.id, draft.revision, 'approved');
      const locked = await memory.setLocked(owner, id, draft.id, published.revision, true);
      const unlocked = await memory.setLocked(owner, id, draft.id, locked.revision, false);
      await memory.review(owner, id, draft.id, unlocked.revision, 'retired');
      assert.equal(await readFile(input, 'utf8'), raw);
      enqueue();
      await intake.drain(owner, id);
      const automatic = (await memory.list(owner, id)).find(n => n.approvalOrigin === 'user-declaration')!;
      assert.equal(automatic?.hostStored, true);
      assert.match(await readFile(join(store.db.location() + '.memory', automatic.path.slice(1)), 'utf8'), /CacheV2/);
      assert.match(await readFile(index, 'utf8'), /CacheV2/);
      assert.equal(await readFile(readme, 'utf8'), '用户自己的说明文档');
      const after = await fingerprint();
      assert.deepEqual({ ...after, excluded: after.excluded.toSorted() }, {
        ...before,
        excluded: [...before.excluded, '.lightmao'].sort(),
        excludedCount: before.excludedCount + 1,
      });
      assert.match(await readFile(join(root, '.lightmao', 'MEMORY.md'), 'utf8'), /CacheV2/);
      if (git) {
        const status = await promisify(execFile)('git', ['status', '--short', '--', '.lightmao'], { cwd: root });
        assert.equal(status.stdout, '');
      }
      await verify();
      const beforePlaytest = () => observer.before('run_browser_playtest', { entry: 'index.html' }, bootstrap);
      assert.equal((await beforePlaytest()).allowed, true);
      await writeFile(input, raw.replace('2', '3'));
      await assert.rejects(verify(), { statusCode: 409 });
      assert.equal((await beforePlaytest()).action, 'rebase');
    } finally {
      observer.dispose();
      traces.close();
    }
  });
}

for (const state of ['read', 'revoked', 'archived', 'replaced'] as const) {
  test('maintenance, migration and write recovery respect ' + state + ' projects', async t => {
    const { store, project, projects, id, root, memory, intake, index, enqueue } = await fixture(t);
    const folder = join(root, 'memory');
    const path = join(folder, 'rule.md');
    await mkdir(folder);
    await writeFile(path, '# Original\n\noriginal body');
    const [draft] = await memory.list(owner, id);
    const note = await memory.review(owner, id, draft.id, draft.revision, 'approved');
    await unlink(index);
    const prior = store.get<Record<string, unknown>>(registry, note.id, owner)!;
    const raw = '# Replacement\n\nreplacement body';
    const sha = memoryContentSha(raw);
    const next = { ...prior, body: 'replacement body', diskSha: sha, baselineText: raw, baselineSha: sha, liveSha: sha, revision: note.revision + 1 };
    const intent = { id: note.id, projectId: id, previousPath: note.path, previousSha: prior.diskSha,
      rootIdentity: project.rootIdentity, raw, next, action: 'approved' };
    store.put(intentKind, owner, intent);
    store.put('project-experience-v1', owner, { id: 'old', projectId: id, topic: 'legacy', text: 'legacy', status: 'approved' });
    store.put('project-memory-attention', owner, { id: 'old-attention', projectId: id, noteId: 'old' });
    const event = enqueue();
    const pending = store.get('project-memory-intake', event.id, owner);
    if (state === 'replaced') {
      await rename(root, root + '-old');
      await mkdir(folder, { recursive: true });
      await writeFile(path, '# Original\n\noriginal body');
    } else if (state === 'archived') projects.patch(owner, id, { status: 'archived' });
    else store.put('project', owner, { ...project, access: state, revision: 2 });
    const code = { read: 'PROJECT_READ_ONLY', revoked: 'PROJECT_AUTH_REQUIRED',
      archived: 'PROJECT_ARCHIVED', replaced: 'PROJECT_DIRECTORY_CHANGED' }[state];
    if (state === 'read') assert.match(await memory.index(owner, id), /Original/);
    else await assert.rejects(memory.index(owner, id), { code });
    await assert.rejects(memory.setLocked(owner, id, note.id, note.revision, true), { code });
    await reconcileAllProjectMemory(store);
    await intake.drainIdle();
    assert.deepEqual(await migrateLegacyProjectExperience(store), { notes: 0, skipped: 1, audits: 0, attention: 0 });
    assert.deepEqual(store.get(intentKind, note.id, owner), intent);
    assert.deepEqual(store.get(registry, note.id, owner), prior);
    assert.deepEqual(store.get('project-memory-intake', event.id, owner), pending);
    await assert.rejects(readFile(index), { code: 'ENOENT' });
    assert.deepEqual(await readdir(folder), ['rule.md']);
    assert.equal(await readFile(path, 'utf8'), '# Original\n\noriginal body');
    store.put('project', owner, { ...project, ...(await projects.identity(root)), revision: 3 });
    await memory.sync(owner, id);
    assert.equal(store.get(intentKind, note.id, owner), undefined);
    assert.equal(await readFile(path, 'utf8'), state === 'replaced' ? '# Original\n\noriginal body' : raw);
    if (state === 'replaced') assert.ok((await memory.queue(owner, id)).attention.some(a => a.kind === 'write-conflict'));
    assert.equal((await migrateLegacyProjectExperience(store)).notes, 1);
    assert.deepEqual(await readdir(folder), ['rule.md']);
  });
}

async function privateDraft(f: Awaited<ReturnType<typeof fixture>>) {
  const text = '本项目中用新版本执行缓存生成';
  const source = { kind: 'message' as const, ref: 'evidence', sessionId: 'proof', quote: text, sha256: memoryContentSha(text) };
  f.store.put('session', owner, { id: source.sessionId, projectId: f.id, messages: [{ id: source.ref, role: 'user', text }] });
  const id = await f.memory.createIntakeDraft(owner, f.id, 'proof.md', {
    title: '缓存生成', body: '新版生成器', category: 'decisions', source,
  });
  const draft = await f.memory.entry(owner, f.id, id);
  assert.equal(draft.hostDraft, true);
  return { draft, path: join(f.store.db.location() + '.memory', draft.path.slice(1)) };
}

test('an interrupted old inbox approval resumes privately without publishing a source quote into the game', async t => {
  const f = await fixture(t);
  const { draft, path } = await privateDraft(f);
  const record = f.store.get<Record<string, unknown>>(registry, draft.id, owner)!;
  const previousRaw = await readFile(path, 'utf8');
  const raw = previousRaw.replace('status: draft', 'status: approved');
  const sha = memoryContentSha(raw);
  const target = 'decisions/proof.md';
  f.store.put(intentKind, owner, {
    id: draft.id, projectId: f.id, previousPath: draft.path, previousRaw, previousSha: record.diskSha,
    next: { ...record, path: target, status: 'approved', revision: 2, baselineRevision: 2, baselinePath: target,
      diskSha: sha, baselineSha: sha, liveSha: sha, baselineText: raw },
    raw, action: 'approved',
  });
  const resumed = await f.memory.entry(owner, f.id, draft.id);
  assert.equal(resumed.status, 'approved');
  assert.equal(resumed.hostStored, true);
  assert.equal(await readFile(join(f.store.db.location() + '.memory', resumed.path.slice(1)), 'utf8'), raw);
  assert.deepEqual(await readdir(f.root), ['README.md']);
  assert.equal(f.store.get(intentKind, draft.id, owner), undefined);
  assert.equal((await f.memory.sync(owner, f.id)).changed, 0);
});

test('source loss after staging rolls back a replacement, restoring exact private draft bytes', async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, 'memory'));
  await writeFile(join(f.root, 'memory', 'rule.md'), '# 缓存生成\n\n旧生成器');
  const [old] = await f.memory.list(owner, f.id);
  const approved = await f.memory.review(owner, f.id, old.id, old.revision, 'approved');
  const { draft, path } = await privateDraft(f);
  const original = await readFile(path, 'utf8');
  f.store.db.exec(`CREATE TEMP TRIGGER disappear AFTER INSERT ON records
    WHEN NEW.kind='project-memory-file-write' BEGIN
      DELETE FROM records WHERE kind='session' AND id='proof';
    END;`);
  await assert.rejects(f.memory.review(owner, f.id, draft.id, draft.revision, 'approved',
    undefined, undefined, { supersedes: [{ id: approved.id, revision: approved.revision }] }),
  { code: 'MEMORY_REVISION_CONFLICT' });
  assert.equal(await readFile(path, 'utf8'), original);
  assert.equal(f.store.get(intentKind, draft.id, owner), undefined);
  assert.equal((await f.memory.entry(owner, f.id, old.id)).status, 'approved');
  assert.deepEqual(await readdir(join(f.root, 'memory')), ['rule.md']);
});

test('revocation between intent and commit leaves a pending decision and the project untouched', async t => {
  const f = await fixture(t);
  const { draft, path } = await privateDraft(f);
  const original = await readFile(path, 'utf8');
  f.store.db.exec(`CREATE TEMP TRIGGER disconnect AFTER INSERT ON records
    WHEN NEW.kind='project-memory-file-write' BEGIN
      UPDATE records SET data=json_set(data,'$.access','revoked','$.revision',2) WHERE kind='project';
    END;`);
  await assert.rejects(f.memory.review(owner, f.id, draft.id, draft.revision, 'approved'),
    { code: 'PROJECT_AUTH_REQUIRED' });
  await reconcileAllProjectMemory(f.store);
  assert.ok(f.store.get(intentKind, draft.id, owner));
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await readdir(f.root), ['README.md']);
  f.store.put('project', owner, { ...f.project, revision: 3 });
  assert.equal((await f.memory.entry(owner, f.id, draft.id)).status, 'approved');
  assert.deepEqual(await readdir(f.root), ['README.md']);
});

test('a full idle batch of disconnected projects leaves intake receipts pending without starving other grants', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 13; i++) {
    const projectId = 'revoked-' + i;
    f.store.put('project', owner, { ...f.project, id: projectId, access: 'revoked' });
    f.store.put('project-memory-intake', owner, {
      id: 'blocked-' + i, projectId, state: 'pending', attempts: 0, retryAt: '2010-01-01',
    });
  }
  const event = f.enqueue();
  await f.intake.drainIdle();
  await f.intake.drainIdle();
  assert.equal(f.store.get<{ state: string }>('project-memory-intake', event.id, owner)?.state, 'written');
  assert.equal(f.store.get<{ attempts: number }>('project-memory-intake', 'blocked-1', owner)?.attempts, 0);
});

async function codeDraft(f: Awaited<ReturnType<typeof fixture>>, contents: string, filename = 'code-proof.md') {
  const quote = '执行本地打包前先生成共享缓存。';
  const source = { kind: 'message' as const, ref: 'm', sessionId: 'messages', quote, sha256: memoryContentSha(quote) };
  f.store.put('session', owner, { id: source.sessionId, projectId: f.id, messages: [{ id: source.ref, role: 'user', text: quote }] });
  return f.memory.createIntakeDraft(owner, f.id, filename, {
    title: '打包顺序', body: quote, source, optimistic: true, category: 'workflows',
    codeVersions: [{ path: 'build.ts', sha256: memoryContentSha(contents) }],
  });
}

function interruptRegistryCommit(store: Store) {
  store.db.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON records
    WHEN NEW.kind='project-memory-file-v2' BEGIN
      SELECT RAISE(ABORT, 'interrupted registry commit');
    END;`);
}

test('an interrupted intake and its original read receipts recover together even when code has since changed', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'build.ts');
  const start = 'prepareCache(); packageApp();';
  await writeFile(path, start);
  interruptRegistryCommit(f.store);
  await assert.rejects(codeDraft(f, start), /interrupted registry commit/);
  f.store.db.exec('DROP TRIGGER interrupted');
  const [intent] = f.store.list<{ id: string; codeVersions: unknown }>(intentKind, owner);
  const expected = [{ path: 'build.ts', state: 'read', sha256: memoryContentSha(start) }];
  assert.deepEqual(intent.codeVersions, expected);
  assert.equal(f.store.get(registry, intent.id, owner), undefined);
  await writeFile(path, 'packageApp();');
  const reopened = new ProjectMemoryFiles(f.store, f.root);
  const recovered = await reopened.entry(owner, f.id, intent.id);
  assert.deepEqual(recovered.trackedCode, expected);
  assert.equal(recovered.reviewObservations?.[0].kind, 'code-drift');
  assert.deepEqual(await reopened.list(owner, f.id, '', 0, 8, 'provisional'), []);
  assert.equal(f.store.get(intentKind, intent.id, owner), undefined);
  await assert.rejects(reopened.review(owner, f.id, intent.id, recovered.revision, 'approved'), { code: 'MEMORY_CODE_CHANGED' });
  assert.equal((await reopened.entry(owner, f.id, intent.id)).status, 'candidate');
});

test('an initial approval checks original code receipts before staging and again after an interruption', async t => {
  const f = await fixture(t);
  const path = join(f.root, 'build.ts');
  const start = 'prepareCache(); packageApp();';
  await writeFile(path, start);
  const id = await codeDraft(f, start);
  const original = await f.memory.entry(owner, f.id, id);
  const originalPath = join(f.store.db.location() + '.memory', original.path.slice(1));
  const raw = await readFile(originalPath, 'utf8');
  await unlink(path);
  await assert.rejects(f.memory.review(owner, f.id, id, original.revision, 'approved'), { code: 'MEMORY_CODE_CHANGED' });
  assert.equal(f.store.get(intentKind, id, owner), undefined);
  assert.equal(await readFile(originalPath, 'utf8'), raw);
  assert.deepEqual((await f.memory.entry(owner, f.id, id)).trackedCode, original.trackedCode);
  await writeFile(path, start);
  await f.memory.refreshCodeReview(owner, f.id);
  interruptRegistryCommit(f.store);
  await assert.rejects(f.memory.review(owner, f.id, id, original.revision, 'approved'), /interrupted registry commit/);
  f.store.db.exec('DROP TRIGGER interrupted');
  assert.ok(f.store.get(intentKind, id, owner));
  const changed = 'await prepareCache(); packageApp();';
  await writeFile(path, changed);
  const restored = await f.memory.entry(owner, f.id, id);
  assert.equal(restored.status, 'candidate');
  assert.deepEqual(restored.trackedCode, original.trackedCode);
  assert.equal(restored.reviewObservations?.[0].kind, 'code-drift');
  assert.equal(await readFile(originalPath, 'utf8'), raw);
  assert.equal(f.store.get(intentKind, id, owner), undefined);
  const next = await codeDraft(f, changed, 'refreshed.md');
  const approved = await f.memory.review(owner, f.id, next, 1, 'approved');
  assert.equal(approved.status, 'approved');
  assert.deepEqual((await f.memory.entry(owner, f.id, approved.id)).trackedCode,
    [{ path: 'build.ts', state: 'read', sha256: memoryContentSha(changed) }]);
});

test('read-only source inspection does not change review records or quarantine the local registry', async t => {
  const f = await fixture(t);
  const { draft } = await privateDraft(f);
  f.store.put('project', owner, { ...f.project, access: 'read', revision: 2 });
  const entries = () => f.store.db.prepare("SELECT data FROM records WHERE kind LIKE 'project-memory-%' ORDER BY rowid").all();
  const before = entries();
  assert.equal((await f.memory.inspect(owner, f.id, draft.id)).originalStillMatches, true);
  f.store.remove('session', 'proof', owner);
  await assert.rejects(f.memory.inspect(owner, f.id, draft.id), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  assert.deepEqual(entries(), before);
});

test('a forbidden inbox path backs off once even when the root still grants write access', async t => {
  const f = await fixture(t);
  const event = f.enqueue();
  const local = join(f.dir, 'local.sqlite.memory');
  await symlink(f.root, local, 'dir');
  let attempts = 0;
  const errors: unknown[] = [];
  const intake = new ProjectMemoryIntake(f.store, async () => {
    if (++attempts > 2) throw new Error('stalled drain');
    return (await f.projects.requireAccess(f.id, owner, true)).root;
  }, error => errors.push(error));
  await intake.drainThrough(owner, f.id, event.id);
  const pending = f.store.get<typeof event>('project-memory-intake', event.id, owner)!;
  assert.equal(attempts, 1);
  assert.equal((errors[0] as { code: string }).code, 'PROJECT_PATH_FORBIDDEN');
  assert.equal(pending.attempts, 1);
  assert.equal(pending.state, 'pending');
  assert.ok(pending.retryAt > event.retryAt);
  assert.deepEqual(await readdir(f.root), ['README.md']);
  await unlink(local);
  f.store.put('project-memory-intake', owner, { ...pending, retryAt: event.retryAt });
  await intake.drainThrough(owner, f.id, event.id);
  assert.equal(f.store.get<typeof event>('project-memory-intake', event.id, owner)?.state, 'written');
});

test('drainThrough stops on an unchanged queue head and still reaches later batches after reauthorization', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 18; i++) {
    f.store.put('project-memory-intake', owner, {
      id: 'missing-' + i, projectId: f.id, state: 'pending', attempts: 0, retryAt: '2010-01-01',
      source: { kind: 'message', sessionId: 'absent', ref: 'absent', range: { start: 0, end: 10 } },
    });
  }
  const event = f.enqueue();
  let calls = 0;
  const intake = new ProjectMemoryIntake(f.store, async () => {
    if (++calls === 1) throw Object.assign(new Error('grant changed'), { code: 'PROJECT_AUTH_CHANGED' });
    return f.root;
  });
  await intake.drainThrough(owner, f.id, event.id);
  assert.equal(calls, 1);
  assert.equal(f.store.get<typeof event>('project-memory-intake', 'missing-0', owner)?.attempts, 0);
  assert.equal(f.store.get<typeof event>('project-memory-intake', event.id, owner)?.state, 'pending');
  await intake.drainThrough(owner, f.id, event.id);
  assert.equal(f.store.get<typeof event>('project-memory-intake', event.id, owner)?.state, 'written');
});
