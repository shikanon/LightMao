import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Project } from '../../packages/shared/types.ts';
import type { ProjectService } from './projects.ts';
import { checkoutCommit, hasCheckout, workspaceGit } from './worktree-git.ts';

type Identity = NonNullable<Project['rootIdentity']>;
/** Persisted only on the host. Never accept a worktree path from the renderer. */
export interface BoardWorktree {
  owner: string;
  projectId: string;
  laneId: string;
  root: string;
  rootIdentity: Identity;
  sourceRoot: string;
  sourceIdentity: Identity;
  gitDir: string;
  gitIdentity: Identity;
  branch: string;
  baseCommit: string;
}

const execute = promisify(execFile);
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
const invalid = (message: string) =>
  Object.assign(Error(message), {
    statusCode: 409,
    code: 'BOARD_WORKTREE_UNAVAILABLE',
  });

async function repository(root: string) {
  if (!(await hasCheckout(root))) throw invalid('独立工作区需要选择 Git 项目的根目录');
  const [common, admin] = (
    await workspaceGit(root, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--absolute-git-dir',
    ])
  )
    .trimEnd()
    .split(/\r?\n/)
    .map((path) => normalize(path));
  // A linked checkout may use its original repository's administration
  // directory, but cannot redirect commondir to an arbitrary third repository.
  if (
    (await realpath(common)) !== common ||
    (await realpath(admin)) !== admin ||
    (admin === join(root, '.git') ? common !== admin : dirname(admin) !== join(common, 'worktrees'))
  )
    throw invalid('Git 工作区的管理目录已重定向');
  // Git creates registration data, branch refs and reflogs inside these
  // directories. Do not follow writable parent symlinks out of the grant.
  for (const part of [
    'objects',
    'worktrees',
    'refs',
    'refs/heads',
    'logs',
    'logs/refs',
    'logs/refs/heads',
  ]) {
    const entry = await lstat(join(common, part)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry && !entry.isDirectory()) throw invalid('Git 工作区的管理目录已重定向');
  }
  return common;
}

/**
 * Materialize HEAD using an isolated temporary Git index and empty config.
 * An ordinary checkout in the source repository would run arbitrary clean,
 * smudge and process filters selected by the tracked .gitattributes file.
 * Use only its object database. No local/global filters, hooks or network.
 */
async function checkout(ref: BoardWorktree, verifyOnly = false) {
  const temp = await mkdtemp(join(dirname(ref.root), '.index-'));
  const git = async (...args: string[]) =>
    (
      await execute('git', args, {
        cwd: temp,
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          LC_ALL: 'C',
          GIT_DIR: temp,
          GIT_WORK_TREE: ref.root,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_OBJECT_DIRECTORY: join(ref.gitDir, 'objects'),
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: '',
        },
      })
    ).stdout;
  try {
    await git(
      'init',
      '-q',
      '--template=',
      '--object-format=' + (ref.baseCommit.length === 64 ? 'sha256' : 'sha1'),
    );
    await git('read-tree', ref.baseCommit);
    if (!verifyOnly) {
      await git('checkout-index', '--all');
      return;
    }
    // Fresh index: don't trust cached stat bits or ignore rules in the lane.
    // A gitlink can contain untracked files invisible to the parent index.
    if (
      (await git('ls-files', '--stage', '-z')).split('\0').some((row) => row.startsWith('160000 '))
    )
      throw invalid('工作区包含子模块，保留工作区');
    await git('update-index', '--really-refresh');
    await git('diff-files', '--quiet');
    if (await git('ls-files', '--others', '--directory', '-z'))
      throw invalid('工作区已有新增文件，保留工作区');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export class BoardWorktrees {
  constructor(private readonly projects: ProjectService) {}

  private async location(owner: string, projectId: string, laneId: string, source: string) {
    const key = createHash('sha256')
      .update(JSON.stringify([owner, projectId, laneId]))
      .digest('hex')
      .slice(0, 24);
    const parent = join(await realpath(this.projects.dataDir), 'board-worktrees');
    if (parent === source || parent.startsWith(source + sep) || source.startsWith(parent + sep))
      throw invalid('独立工作区必须位于原项目之外');
    return { parent, root: join(parent, key), branch: 'lightmao-board-' + key };
  }

  async create(owner: string, projectId: string, laneId: string): Promise<BoardWorktree> {
    const project = await this.projects.requireAccess(projectId, owner, true);
    const sourceRoot = project.root;
    const { parent, root, branch } = await this.location(owner, projectId, laneId, sourceRoot);
    const gitDir = await repository(sourceRoot);
    const { rootIdentity: gitIdentity } = await this.projects.identity(gitDir);
    const baseCommit = await checkoutCommit(sourceRoot).catch(() => {
      throw invalid('请先在原项目中创建一次 Git 提交');
    });
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if ((await realpath(parent)) !== parent) throw invalid('独立工作区父目录已重定向');
    await mkdir(root, { mode: 0o700 });
    const ref = {
      owner,
      projectId,
      laneId,
      root,
      branch,
      sourceRoot,
      sourceIdentity: project.rootIdentity!,
      rootIdentity: (await this.projects.identity(root)).rootIdentity,
      gitDir,
      gitIdentity,
      baseCommit,
    };
    try {
      await workspaceGit(sourceRoot, [
        '-c',
        'submodule.recurse=false',
        'worktree',
        'add',
        '--no-checkout',
        '-b',
        branch,
        root,
        baseCommit,
      ]);
    } catch (error) {
      await rmdir(root).catch(() => {}); // only if our reservation is still empty
      throw error;
    }
    try {
      await workspaceGit(root, ['read-tree', baseCommit]);
      await checkout(ref);
      await this.resolve(owner, projectId, laneId, ref);
      return ref;
    } catch (error) {
      await this.cleanupFailedCreation(ref);
      throw error;
    }
  }

  async resolve(
    owner: string,
    projectId: string,
    laneId: string,
    ref: BoardWorktree,
  ): Promise<Project> {
    const project = await this.projects.requireAccess(projectId, owner, true, ref.sourceRoot);
    const { root, branch } = await this.location(owner, projectId, laneId, project.root);
    if (
      ref.owner !== owner ||
      ref.projectId !== projectId ||
      ref.laneId !== laneId ||
      root !== ref.root ||
      branch !== ref.branch ||
      !same(project.rootIdentity!, ref.sourceIdentity)
    )
      throw invalid('独立工作区与泳道或项目授权不匹配');
    const current = await this.projects.identity(root);
    if (current.root !== root || !same(current.rootIdentity, ref.rootIdentity))
      throw invalid('独立工作区已移动或被替换');
    const gitDir = await repository(project.root);
    if (
      gitDir !== ref.gitDir ||
      !same((await this.projects.identity(gitDir)).rootIdentity, ref.gitIdentity) ||
      (await repository(root)) !== gitDir ||
      (await workspaceGit(root, ['symbolic-ref', '--quiet', 'HEAD'])).trim() !==
        'refs/heads/' + branch
    )
      throw invalid('独立工作区与原仓库或分支不匹配');
    await checkoutCommit(root);
    const authorized = await this.projects.requireAccess(projectId, owner, true, ref.sourceRoot);
    if (authorized.revision !== project.revision) throw invalid('原项目授权已变更，请重试');
    return { ...authorized, ...current };
  }

  /** Best effort, only before publishing a new lane. Never retire a used lane. */
  async cleanupFailedCreation(ref: BoardWorktree): Promise<void> {
    try {
      await this.resolve(ref.owner, ref.projectId, ref.laneId, ref);
      if ((await checkoutCommit(ref.root)) !== ref.baseCommit) return;
      await workspaceGit(ref.root, [
        'diff-index',
        '--cached',
        '--quiet',
        '--no-ext-diff',
        ref.baseCommit,
        '--',
      ]);
      await checkout(ref, true);
      await this.resolve(ref.owner, ref.projectId, ref.laneId, ref);
      // Force skips Git's implicit status (which could invoke clean filters).
      await workspaceGit(ref.sourceRoot, ['worktree', 'remove', '--force', ref.root]);
      await workspaceGit(ref.sourceRoot, [
        'update-ref',
        '-d',
        'refs/heads/' + ref.branch,
        ref.baseCommit,
      ]);
    } catch {
      // A change, revocation or failed verification always preserves the checkout.
    }
  }
}
