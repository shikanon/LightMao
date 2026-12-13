import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { fixtureLink } from './helpers/fixture-link.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { BoardWorktrees } from '../apps/agent/board-worktree.ts';
import { checkoutCommit, workspaceGit } from '../apps/agent/worktree-git.ts';

const owner = 'owner';
const commit = (root: string) =>
  workspaceGit(root, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'fixture',
  ]);
async function fixture(t: TestContext) {
  const data = await realpath(await mkdtemp(join(tmpdir(), 'lm board-')));
  const store = new Store(join(data, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(data, { recursive: true, force: true });
  });
  const projects = new ProjectService(store, data);
  const project = await projects.create(owner, { name: 'Test', engine: '通用', description: '' });
  const main = project.root;
  const git = (...args: string[]) => workspaceGit(main, args);
  const initialize = async () => {
    await git('init', '-q', '--template=', '-b', 'main');
    await writeFile(join(main, 'code.ts'), 'committed');
    await writeFile(join(main, '.gitattributes'), 'code.ts filter=unsafe\n');
    await writeFile(join(main, '.gitignore'), 'ignored\n');
    await git('add', '.');
    await commit(main);
  };
  const manager = new BoardWorktrees(projects);
  const create = (lane: string) => manager.create(owner, project.id, lane);
  return { data, store, projects, project, main, manager, create, git, initialize };
}

test('parallel board lanes start at committed HEAD, persist edits and never run checkout hooks or filters', async (t) => {
  const { data, main, git, initialize, create, projects, project } = await fixture(t);
  await initialize();
  const head = await checkoutCommit(main);
  await writeFile(join(main, 'code.ts'), 'staged');
  await git('add', 'code.ts');
  await writeFile(join(main, 'code.ts'), 'dirty');
  await writeFile(join(main, 'ignored'), 'private');
  const marker = join(data, 'FILTER_RAN');
  await mkdir(join(main, '.git/hooks'), { recursive: true });
  await writeFile(join(main, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch "${marker}"\n`, {
    mode: 0o700,
  });
  await git('config', 'filter.unsafe.smudge', `touch "${marker}"; cat`);
  await git('config', 'filter.unsafe.clean', `touch "${marker}"; cat`);
  const [a, b] = await Promise.all([create('lane-one'), create('lane-two')]);
  assert.notEqual(a.root, b.root);
  assert.notEqual(a.branch, b.branch);
  assert.equal(a.baseCommit, head);
  for (const ref of [a, b]) {
    assert.equal(await readFile(join(ref.root, 'code.ts'), 'utf8'), 'committed');
    await assert.rejects(lstat(join(ref.root, 'ignored')), { code: 'ENOENT' });
    assert.equal((await workspaceGit(ref.root, ['branch', '--show-current'])).trim(), ref.branch);
    assert.match(await git('worktree', 'list', '--porcelain'), new RegExp(ref.branch));
  }
  await writeFile(join(a.root, 'code.ts'), 'lane edit');
  const restored = await new BoardWorktrees(projects).resolve(
    owner,
    project.id,
    a.laneId,
    JSON.parse(JSON.stringify(a)),
  );
  assert.equal(restored.id, project.id);
  assert.equal(restored.root, a.root);
  assert.equal(await readFile(join(restored.root, 'code.ts'), 'utf8'), 'lane edit');
  assert.equal(await readFile(join(b.root, 'code.ts'), 'utf8'), 'committed');
  assert.equal(await readFile(join(main, 'code.ts'), 'utf8'), 'dirty');
  assert.equal(await git('show', ':code.ts'), 'staged');
  assert.equal(projects.get(project.id, owner).root, main);
  await new BoardWorktrees(projects).cleanupFailedCreation(b);
  await assert.rejects(lstat(b.root), { code: 'ENOENT' });
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
});

test('board worktree access checks ownership, project authorization, Git root and lane identity', async (t) => {
  const { project, store, initialize, create, manager, git } = await fixture(t);
  await assert.rejects(create('test'), /Git/);
  await initialize();
  await assert.rejects(manager.create('another', project.id, 'test'), /项目不存在/);
  store.put('project', owner, { ...project, access: 'read' });
  await assert.rejects(create('test'), /只读/);
  store.put('project', owner, project);
  const ref = await create('test');
  const resolve = () => manager.resolve(owner, project.id, 'test', ref);
  await assert.rejects(manager.resolve(owner, project.id, 'wrong', ref), /不匹配/);
  store.put('project', owner, { ...project, access: 'revoked' });
  await assert.rejects(resolve(), /断开/);
  store.put('project', owner, project);
  await git('branch', 'different');
  await workspaceGit(ref.root, ['symbolic-ref', 'HEAD', 'refs/heads/different']);
  await assert.rejects(resolve(), /不匹配/);
  await rename(ref.root, ref.root + '-old');
  await mkdir(ref.root);
  await assert.rejects(resolve(), /替换/);
});

test('failed creation removes only pristine lanes and preserves ignored or edited files', async (t) => {
  const { initialize, create, manager, git } = await fixture(t);
  await initialize();
  const a = await create('pristine');
  await manager.cleanupFailedCreation(a);
  await assert.rejects(lstat(a.root), { code: 'ENOENT' });
  assert.equal((await git('branch', '--list', a.branch)).trim(), '');
  for (const path of ['ignored', 'code.ts']) {
    const ref = await create(path);
    await writeFile(join(ref.root, path), 'keep this');
    await manager.cleanupFailedCreation(ref);
    assert.equal(await readFile(join(ref.root, path), 'utf8'), 'keep this');
  }
});

test('board worktree refuses redirected storage', async (t) => {
  const { initialize, create, data, main } = await fixture(t);
  await initialize();
  const admin = join(main, '.git', 'worktrees');
  await fixtureLink(data, admin, true);
  await assert.rejects(create('redirect'), /重定向/);
  await rm(admin);
  await fixtureLink(main, join(data, 'board-worktrees'), true);
  await assert.rejects(create('redirect'), /重定向/);
});
