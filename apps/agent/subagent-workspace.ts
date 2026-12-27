import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, realpath, rm, rmdir, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, matchesGlob, resolve, sep } from 'node:path';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { captureEngineSnapshot } from './engine-files.ts';
import { engineSnapshotLimits, type EngineSnapshot } from './engine-snapshot.ts';
import { checkoutCommit, gitSourcePaths, workspaceGit } from './worktree-git.ts';
import { foldSubagentNetChanges } from './subagent-delivery-scope.ts';

type Workspace = NonNullable<SubAgentTask['workspace']>;
type Assignment = Pick<SubAgentTask, 'projectId' | 'id' | 'workspace'>;
type Options = {
  main: string; frozen?: string; dataDir: string; owner: string; task: Assignment;
  writePaths: string[]; executor: IsolatedExecutor; signal: AbortSignal;
};
const component = (s: string) => {
  if (!/^[\w-]{1,160}$/u.test(s)) throw Error('私有工作区身份无效');
  return s;
};
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
export function legacyWorkspace(dataDir: string, owner: string, id: string) {
  return join(dataDir, 'collaboration', component(owner), component(id), 'project');
}
export function dispatchBaseline(dataDir: string, owner: string, id: string) {
  return join(dataDir, 'collaboration-inputs', component(owner), component(id), 'project');
}
function managedRoot(task: Assignment) {
  const home = process.env.LIGHTMAO_HOME || join(homedir(), '.lightmao');
  if (!isAbsolute(home)) throw Error('LIGHTMAO_HOME 必须是绝对路径');
  return join(resolve(home), 'worktrees', component(task.projectId), component(task.id));
}
async function prospectivePath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (e) {
    if (!missing(e) || dirname(path) === path) throw e;
    return join(await prospectivePath(dirname(path)), basename(path));
  }
}
async function canonicalParent(path: string, create: boolean, excludedRoot?: string): Promise<string> {
  // Canonicalize the user-specified home (e.g. /tmp -> /private/tmp on macOS)
  // but refuse redirected worktrees/projectId/taskId components beneath it.
  const home = dirname(dirname(dirname(path)));
  if (excludedRoot && inside(excludedRoot, await prospectivePath(path)))
    throw Error('私有工作区必须位于主仓库之外');
  if (create) await mkdir(home, { recursive: true, mode: 0o700 });
  let current = await realpath(home);
  if (excludedRoot && inside(excludedRoot, join(current, 'worktrees', basename(dirname(path)), basename(path))))
    throw Error('私有工作区必须位于主仓库之外');
  for (const part of ['worktrees', basename(dirname(path))]) {
    current = join(current, part);
    if (create) await mkdir(current, { mode: 0o700 }).catch(e => {
      if (e.code !== 'EEXIST') throw e;
    });
    if (!(await lstat(current)).isDirectory()) throw Error('私有工作区父目录不可重定向');
  }
  return join(current, basename(path));
}
export async function expectedWorkspaceRoot(dataDir: string, owner: string, task: Assignment, archived = false) {
  if (task.workspace?.kind !== 'git-worktree' || archived)
    return realpath(legacyWorkspace(dataDir, owner, task.id));
  const root = await canonicalParent(managedRoot(task), false);
  if (!(await lstat(root)).isDirectory() || await realpath(root) !== root)
    throw Error('Git worktree 已移动或被替换');
  return root;
}

async function ordinary(root: string, path: string) {
  if (path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') ||
      /[\\\u0000-\u001f]/u.test(path)) throw Error('工作区文件路径无效');
  const absolute = join(root, path);
  if (await realpath(absolute) !== absolute) throw Error('工作区文件不能通过符号链接读取');
  const s = await lstat(absolute);
  if (!s.isFile() || s.nlink !== 1 || s.size > engineSnapshotLimits.file) throw Error('不支持的工作区文件');
  return { absolute, s };
}
async function cloneFile(root: string, path: string, target: string) {
  const { absolute, s } = await ordinary(root, path);
  const dest = join(target, path);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  if (await realpath(dirname(dest)) !== dirname(dest)) throw Error('私有文件的父目录被重定向');
  await copyFile(absolute, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  await chmod(dest, s.mode & 0o111 ? 0o700 : 0o600);
  const after = await lstat(absolute);
  if (after.ino !== s.ino || after.ctimeMs !== s.ctimeMs || !after.isFile())
    throw Error('工作区文件在复制期间变化');
}

const deps = [
  { dir: 'node_modules', manifests: ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'] },
  { dir: '.venv', manifests: ['pyproject.toml', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'setup.py', 'setup.cfg', 'requirements.txt'] },
];
function isDependencyManifest(path: string, names: string[]) {
  return names.includes(basename(path)) ||
    (names.includes('requirements.txt') && /^requirements.*\.txt$/i.test(basename(path)));
}
// A directory grant such as src/ doesn't cover the root manifest. Check for
// actual package manifests in such scopes (including monorepo packages).
async function linkDependencies(o: Options, root: string, snapshot: EngineSnapshot) {
  for (const { dir, manifests } of deps) {
    const manifestsInScope = snapshot.files.filter(f => isDependencyManifest(f.path, manifests));
    if (o.writePaths.some(scope => scope.endsWith('/')
      ? manifestsInScope.some(f => f.path.startsWith(scope))
      : isDependencyManifest(scope, manifests))) continue;
    const source = join(o.main, dir);
    const stat = await lstat(source).catch(e => { if (!missing(e)) throw e; });
    if (!stat?.isDirectory() || await realpath(source) !== source) continue;
    await symlink(source, join(root, dir), 'dir');
  }
}

async function includeRuntimeFiles(main: string, target: string, paths: string[], tracked: Set<string>, signal: AbortSignal) {
  // These Git control files determine which newly-created files can be sealed.
  // Other hidden/sensitive inputs remain subject to the project's normal policy.
  const extras = new Set(paths.filter(p => {
    const parts = p.split('/');
    if (parts.some(part => /^(?:node_modules|credentials|(?:password|secrets?)(?:\..*)?|id_rsa|id_ed25519|\.env(?:\..*)?|\.venv|\.git|\.npmrc|\.netrc|\.aws|\.ssh|\.gnupg)$/i.test(part)))
      return false;
    return ['.gitignore', '.gitattributes', '.editorconfig', '.worktreeinclude'].includes(basename(p)) ||
      (tracked.has(p) && parts.some(part => part.startsWith('.') && part !== '.gdignore'));
  }));
  let rules = '';
  try {
    const { absolute, s } = await ordinary(main, '.worktreeinclude');
    if (s.size > 16384) throw Error('.worktreeinclude 超过 16 KiB');
    const f = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { rules = await f.readFile('utf8'); } finally { await f.close(); }
  } catch (e) { if (!missing(e)) throw e; }
  // Root-relative globs, comments and ordered ! exclusions. Ask Git only for
  // ignored candidates and exclude dependency trees before enumerating files.
  const patterns = rules.split(/\r?\n/).map(p => p.trim()).filter(p => p && !p.startsWith('#'));
  if (patterns.length > 100 || patterns.some(p => /[\\:\u0000]/.test(p) || p.split('/').includes('..')))
    throw Error('.worktreeinclude 规则无效');
  const globs = patterns.map(p => {
    const negative = p.startsWith('!');
    const raw = p.slice(negative ? 1 : 0), anchored = raw.startsWith('/') || raw.includes('/');
    let pat = raw.replace(/^\//, '');
    if (pat.endsWith('/')) pat += '**';
    return { negative, pat: anchored ? pat : '**/' + pat };
  });
  const positive = globs.filter(g => !g.negative);
  if (positive.length) {
    const out = await workspaceGit(main, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--',
      ...positive.map(g => ':(glob)' + g.pat),
      ...['node_modules', '.venv', '.git'].map(p => ':(exclude,glob)**/' + p + '/**')], signal);
    for (const path of out.split('\0').filter(Boolean)) {
      let include = false;
      for (const g of globs) if (matchesGlob(path, g.pat)) include = !g.negative;
      if (include) extras.add(path);
    }
  }
  let bytes = 0;
  for (const path of extras) {
    signal.throwIfAborted();
    if (path.split('/').some(p => ['node_modules', '.venv', '.git', '.lightmao'].includes(p))) continue;
    try {
      const { s } = await ordinary(main, path);
      bytes += s.size;
      if (extras.size > 512 || bytes > 32 * 1024 * 1024) throw Error('工作区配置超过复制预算');
      await cloneFile(main, path, target);
    } catch (e) { if (!missing(e)) throw e; } // tracked config may be dirty-deleted
  }
}

export class CowDirectoryProvider {
  async prepare(o: Options) {
    const root = legacyWorkspace(o.dataDir, o.owner, o.task.id);
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    if (await lstat(root).catch(e => { if (!missing(e)) throw e; })) throw Error('私有工作区已存在');
    const snapshot = await captureEngineSnapshot(o.executor, o.frozen || o.main, root, 20_000, o.signal, 'web');
    try {
      await linkDependencies(o, root, snapshot);
      return { root, snapshot, workspace: { kind: 'cow-directory' } as Workspace };
    } catch (e) { await rm(root, { recursive: true, force: true }); throw e; }
  }
  collectDiff(base: EngineSnapshot, current: EngineSnapshot) {
    const map = (s: EngineSnapshot) => new Map(s.files.map(f => [f.path, f.sha256]));
    return foldSubagentNetChanges(map(base), map(current));
  }
  async cleanup(o: Pick<Options, 'dataDir' | 'owner' | 'task' | 'main'>) {
    await rm(legacyWorkspace(o.dataDir, o.owner, o.task.id), { recursive: true, force: true });
  }
}

export class GitWorktreeProvider extends CowDirectoryProvider {
  override async prepare(o: Options) {
    const main = await realpath(o.main), target = managedRoot(o.task);
    if (inside(main, target)) throw Error('LIGHTMAO_HOME/worktrees 必须位于主仓库之外');
    const root = await canonicalParent(target, true, main);
    if (inside(main, root) || inside(root, main)) throw Error('私有工作区与主检出重叠');
    // Exclusive reservation: failed initialization must never remove another
    // task's pre-existing directory or Git registration.
    await mkdir(root, { mode: 0o700 });
    let registered = false, ownInput = false;
    const input = o.frozen || dispatchBaseline(o.dataDir, o.owner, o.task.id);
    try {
      const baseCommit = await checkoutCommit(main);
      const paths = await gitSourcePaths(main, o.signal);
      if (!paths) throw Error('Git 检出已变化');
      const index = await workspaceGit(main, ['ls-files', '-z', '--stage'], o.signal);
      const tracked = new Set<string>();
      for (const entry of index.split('\0').filter(Boolean)) {
        const m = /^(100644|100755|120000) [a-f0-9]+ 0\t(.+)$/u.exec(entry);
        if (!m) throw Error('暂不支持含子模块或未解决索引冲突的工作区');
        tracked.add(m[2]);
      }
      if (!o.frozen) {
        await mkdir(dirname(dirname(input)), { recursive: true, mode: 0o700 });
        await mkdir(dirname(input), { mode: 0o700 });
        ownInput = true;
      }
      const snapshot = o.frozen
        ? await o.executor.file<EngineSnapshot>(input, false, 'fingerprint_project', {}, o.signal)
        : await captureEngineSnapshot(o.executor, main, input, 20_000, o.signal, 'web');
      // Populate working bytes from the authenticated filesystem snapshot, not
      // checkout filters or an index refresh in Main. This handles binary
      // dirty files, renames, mode bits, untracked files and deletions alike.
      // Let this single administrative operation settle even if dispatch is
      // cancelled: killing Git between registration and exit strands metadata.
      o.signal.throwIfAborted();
      await workspaceGit(main, ['worktree', 'add', '--detach', '--no-checkout', root, baseCommit]);
      registered = true;
      if (o.frozen) await workspaceGit(root, ['read-tree', baseCommit], o.signal);
      else {
        await workspaceGit(root, ['read-tree', '--empty'], o.signal);
        await workspaceGit(root, ['update-index', '-z', '--index-info'], o.signal, index);
      }
      for (const file of snapshot.files) {
        o.signal.throwIfAborted();
        await cloneFile(input, file.path, root);
      }
      await includeRuntimeFiles(main, root, paths, tracked, o.signal);
      await linkDependencies({ ...o, main }, root, snapshot);
      const actual = await o.executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {}, o.signal);
      if (actual.sha256 !== snapshot.sha256 || await checkoutCommit(main) !== baseCommit ||
          (!o.frozen && (await o.executor.file<EngineSnapshot>(main, false, 'fingerprint_project', {}, o.signal)).sha256 !== actual.sha256))
        throw Error('派发期间 Git 或源码已变化，未启动子任务');
      return { root, snapshot: o.frozen ? snapshot : actual, workspace: { kind: 'git-worktree', baseCommit } as Workspace };
    } catch (e) {
      if (registered) await workspaceGit(main, ['worktree', 'remove', '--force', root]);
      else await rmdir(root).catch(() => {}); // Git may remove its reservation on failure.
      if (ownInput) await rm(dirname(input), { recursive: true, force: true });
      throw e;
    }
  }
  override async cleanup(o: Pick<Options, 'dataDir' | 'owner' | 'task' | 'main'>) {
    const root = await expectedWorkspaceRoot(o.dataDir, o.owner, o.task);
    if (o.task.workspace?.kind !== 'git-worktree' || !await this.detached(o.main, root, o.task.workspace.baseCommit))
      throw Error('检出已保留为分支或 Git 身份已变化，未清理');
    await workspaceGit(o.main, ['worktree', 'remove', '--force', root]);
  }
  async detached(main: string, root: string, base: string) {
    const rows = (await workspaceGit(main, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
    return rows.some(row => {
      const fields = row.split('\0');
      return fields[0] === `worktree ${root}` && fields.includes(`HEAD ${base}`) && fields.includes('detached');
    });
  }
}
