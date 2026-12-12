import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { CowDirectoryProvider, GitWorktreeProvider } from '../apps/agent/subagent-workspace.ts';
import { captureEngineSnapshot } from '../apps/agent/engine-files.ts';
import { workspaceGit, worktreeCapability } from '../apps/agent/worktree-git.ts';
import { workspaceCheckTool } from '../apps/agent/subagent-workspace-check.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';

test('two detached checkouts start from dirty Main; native check, handoff, archive and rollback preserve the index',
  { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-dirty-worktree-'));
    const home = process.env.LIGHTMAO_HOME;
    process.env.LIGHTMAO_HOME = join(dir, 'home');
    const store = new Store(join(dir, 'local.sqlite')), executor = new IsolatedExecutor(dir),
      projects = new ProjectService(store, dir), groundTruth = new GroundTruthService(store, dir);
    const owner = 'owner', session = 'session', run = 'run';
    const project = await projects.create(owner, { name: 'Worktree', engine: 'Web', description: '' });
    const main = project.root, git = (...args: string[]) => workspaceGit(main, args);
    const roots: Record<string, string> = {};
    const service = new CollaborationService({ dataDir: dir, store, projects, executor, groundTruth,
      runChild: async ({ task, project: privateProject, signal }) => {
        const root = privateProject.root;
        roots[task.role.id] = root;
        assert.equal(root, join(dir, 'home/worktrees', project.id, task.id));
        assert.equal((await workspaceGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim(), 'HEAD');
        assert.equal(await readFile(join(root, 'iface.ts'), 'utf8'), 'dirty working bytes');
        assert.equal(await readFile(join(root, 'staged.ts'), 'utf8'), 'staged only');
        assert.equal(await readFile(join(root, 'new.ts'), 'utf8'), 'untracked');
        for (const path of ['removed.ts', 'ignored.txt', '.env.local'])
          await assert.rejects(lstat(join(root, path)), { code: 'ENOENT' });
        assert.equal(await readFile(join(root, '.env.test'), 'utf8'), 'fixture');
        if (task.role.id === 'a') {
          assert((await lstat(join(root, 'node_modules'))).isSymbolicLink());
          const check = workspaceCheckTool(executor, root, async () => main);
          const result = await check.execute('check', { check: 'node-test' }, signal);
          assert.equal(result.details.failed, false, JSON.stringify(result.content));
          const ts = await check.execute('types', { check: 'typecheck' }, signal);
          assert.equal(ts.details.failed, false, JSON.stringify(ts.content));
          await executor.file(root, true, 'write_file', { path: 'iface.ts', content: 'child implementation' }, signal);
        } else {
          await assert.rejects(lstat(join(root, 'node_modules')), { code: 'ENOENT' });
          await executor.file(root, true, 'write_file', { path: 'package.json', content: '{"private":true}' }, signal);
        }
        return { turns: 1, summary: 'review private changes' };
      } });
    t.after(async () => {
      await service.close(); await groundTruth.close(); await executor.close(); store.close();
      if (home === undefined) delete process.env.LIGHTMAO_HOME; else process.env.LIGHTMAO_HOME = home;
      await rm(dir, { recursive: true, force: true });
    });
    assert.equal((await worktreeCapability(main, true)).enabled, false);
    assert((await executor.ready()).available);
    await git('init', '-q');
    await writeFile(join(main, '.gitignore'), '.env.*\nnode_modules/\nignored.txt\n');
    await writeFile(join(main, '.worktreeinclude'), '.env.*\n!.env.local\n');
    await writeFile(join(main, 'iface.ts'), 'committed');
    await writeFile(join(main, 'removed.ts'), 'will disappear');
    await writeFile(join(main, 'package.json'), '{}');
    await git('add', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture base');
    const head = (await git('rev-parse', 'HEAD')).trim();
    assert.equal((await worktreeCapability(main, true)).enabled, true);
    await writeFile(join(main, 'iface.ts'), 'staged');
    await writeFile(join(main, 'staged.ts'), 'staged only');
    await git('add', 'iface.ts', 'staged.ts');
    await writeFile(join(main, 'iface.ts'), 'dirty working bytes');
    await rm(join(main, 'removed.ts'));
    for (const [path, text] of [['new.ts', 'untracked'], ['ignored.txt', 'ignored'], ['.env.test', 'fixture'], ['.env.local', 'excluded']])
      await writeFile(join(main, path), text);
    await mkdir(join(main, 'node_modules', 'fixture'), { recursive: true });
    await cp(await realpath('node_modules/typescript'), join(main, 'node_modules/typescript'), {
      recursive: true, mode: constants.COPYFILE_FICLONE,
    });
    await writeFile(join(main, 'check.ts'), 'const n: number = 42;\n');
    await writeFile(join(main, 'tsconfig.json'), '{"files":["check.ts"]}');
    await writeFile(join(main, 'node_modules/fixture/index.js'), 'module.exports = 41;');
    await writeFile(join(main, 'check.test.cjs'), `const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
test('dependencies and local inputs are available read-only',()=>{
assert.equal(require('fixture'),41);
assert.equal(fs.readFileSync('.env.test','utf8'),'fixture');
assert.throws(()=>fs.writeFileSync('node_modules/fixture/index.js','changed'));
assert.throws(()=>fs.writeFileSync('.git','changed'));
});`);
    const index = await git('diff', '--cached', '--binary');
    const roles = [{ id: 'a', name: 'A', kind: 'implementer', writePaths: ['iface.ts'] },
      { id: 'b', name: 'B', kind: 'implementer', writePaths: ['package.json'] }];
    service.setPlan(owner, session, project.id, { objective: 'Parallel worktree test', milestones: ['Review both outputs'], roles });
    const tasks = await Promise.all(roles.map(role => service.delegate(owner, '', session, project.id, run, 'demo', {
      objective: 'Implement private source', acceptance: 'Review diff', roleId: role.id, writePaths: role.writePaths,
    })));
    const [a, b] = await Promise.all(tasks.map(task => service.wait(owner, project.id, task.id, 25)));
    for (const task of [a, b]) {
      assert.equal(task.status, 'reported', task.summary);
      assert.deepEqual(task.workspace, { kind: 'git-worktree', baseCommit: head });
      assert.equal(task.changes.length, 1);
    }
    assert.equal(a.changes[0].before, createHash('sha256').update('dirty working bytes').digest('hex'));
    const retained = await service.keepWorkspace(owner, project.id, b.id);
    assert.equal((await workspaceGit(roots.b, ['branch', '--show-current'])).trim(), retained.branch);
    assert.equal(await readFile(join(main, 'iface.ts'), 'utf8'), 'dirty working bytes');
    const reviews = new SubagentChangesService({ store, dataDir: dir, projects, executor });
    const diff = () => reviews.review({ ownerId: owner, projectId: project.id, sessionId: session,
      taskId: a.id, path: 'iface.ts', view: 'diff' });
    const sealed = await diff();
    assert.match(sealed.text, /dirty working bytes/);
    await service.verify(owner, project.id, run, a.id);
    const merged = await service.merge(owner, project.id, run, a.id, new AbortController().signal);
    assert.equal(merged.status, 'merged');
    assert.equal(await git('diff', '--cached', '--binary'), index);
    assert.equal(await readFile(join(main, 'iface.ts'), 'utf8'), 'child implementation');
    assert(!(await git('worktree', 'list', '--porcelain')).includes(roots.a));
    assert.equal(await readFile(join(projects.get(a.id, owner).root, 'iface.ts'), 'utf8'), 'child implementation');
    assert.equal((await diff()).text, sealed.text);
    assert.deepEqual(service.view(owner, session, project.id).worktreeStates, { [a.id]: 'archived', [b.id]: 'kept' });
    assert(await lstat(join(roots.b, '.git')));
    await service.rollback(owner, project.id, merged.checkpointId!);
    assert.equal(await readFile(join(main, 'iface.ts'), 'utf8'), 'dirty working bytes');
    assert.equal(await git('diff', '--cached', '--binary'), index);
    assert.equal(await new GitWorktreeProvider().detached(main, roots.b, head), false);
  });

test('CoW fallback isolates writes and a frozen dispatch stays pinned; failed Git setup leaves no registration',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-workspace-providers-'));
    const main = join(dir, 'source'), home = process.env.LIGHTMAO_HOME;
    process.env.LIGHTMAO_HOME = join(dir, 'home');
    const executor = new IsolatedExecutor(dir);
    t.after(async () => {
      await executor.close();
      if (home === undefined) delete process.env.LIGHTMAO_HOME; else process.env.LIGHTMAO_HOME = home;
      await rm(dir, { recursive: true, force: true });
    });
    assert((await executor.ready()).available);
    await mkdir(main);
    await mkdir(join(main, '.venv'));
    await writeFile(join(main, 'module.ts'), 'base');
    const o = { main, owner: 'owner', dataDir: dir, executor,
      task: { projectId: 'project', id: 'alpha' }, signal: new AbortController().signal, writePaths: ['module.ts'] };
    const cow = new CowDirectoryProvider();
    const copy = await cow.prepare(o);
    assert.equal(copy.workspace.kind, 'cow-directory');
    assert.equal(await realpath(join(copy.root, '.venv')), join(main, '.venv'));
    await writeFile(join(copy.root, 'module.ts'), 'private');
    assert.equal(await readFile(join(main, 'module.ts'), 'utf8'), 'base');
    await cow.cleanup(o);
    const git = (...args: string[]) => workspaceGit(main, args);
    await git('init', '-q');
    await git('add', 'module.ts');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
    const frozen = join(dir, 'immutable');
    await captureEngineSnapshot(executor, main, frozen, 20000, o.signal, 'web');
    await writeFile(join(main, 'module.ts'), 'later change');
    const provider = new GitWorktreeProvider();
    const checkout = await provider.prepare({ ...o, frozen });
    assert.equal(await readFile(join(checkout.root, 'module.ts'), 'utf8'), 'base');
    await provider.cleanup({ ...o, task: { ...o.task, workspace: checkout.workspace } });
    const registrations = await git('worktree', 'list', '--porcelain');
    await writeFile(join(main, '.worktreeinclude'), '../outside\n');
    await assert.rejects(provider.prepare(o), /worktreeinclude/);
    assert.equal(await git('worktree', 'list', '--porcelain'), registrations);
    await assert.rejects(lstat(checkout.root), { code: 'ENOENT' });
    assert.equal(await readFile(join(main, 'module.ts'), 'utf8'), 'later change');
  });
