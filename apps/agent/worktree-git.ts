import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Host operations only. Never inherit a caller's GIT_DIR, index, shell or
 * injected Git configuration. No checkout filters, hooks or remote fetches. */
export async function workspaceGit(root: string, args: string[], signal?: AbortSignal, stdin?: string) {
  const pending = run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false',
    '-c', 'protocol.allow=never', ...args,
  ], {
    cwd: root, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, signal,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1' },
  });
  pending.child.stdin?.on('error', () => {}); // child stderr/exit carries the actual error
  pending.child.stdin?.end(stdin);
  return (await pending).stdout;
}

export async function hasCheckout(root: string) {
  const marker = await lstat(join(root, '.git')).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!marker) return false; // Never discover a parent outside the directory grant.
  if (!marker.isFile() && !marker.isDirectory()) throw Error('Git 目录不能是符号链接');
  if (marker.isFile()) {
    if (marker.size > 4096) throw Error('Git 检出指针无效');
    const text = (await readFile(join(root, '.git'), 'utf8')).trimEnd();
    if (!text.startsWith('gitdir: ')) throw Error('Git 检出指针无效');
    const admin = resolve(root, text.slice(8));
    // A linked checkout has a reciprocal pointer. A stray .git file pointing
    // at some other local repository must never authorize worktree add/remove.
    const back = (await readFile(join(admin, 'gitdir'), 'utf8')).trimEnd();
    if (await realpath(resolve(admin, back)) !== join(await realpath(root), '.git') ||
      !dirname(await realpath(admin)).endsWith(sep + 'worktrees')) throw Error('Git 检出的双向目录绑定不一致');
  }
  const top = (await workspaceGit(root, ['rev-parse', '--show-toplevel'])).trimEnd();
  if (await realpath(top) !== await realpath(root)) throw Error('Git 检出与项目授权目录不一致');
  return true;
}

export async function checkoutCommit(root: string) {
  const sha = (await workspaceGit(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw Error('Git 项目缺少有效的基准 commit');
  return sha;
}

export async function worktreeCapability(root: string, writable: boolean) {
  if (!writable) return { enabled: false, reason: '项目只读，不能注册 Git worktree' };
  try {
    if (!await hasCheckout(root)) return { enabled: false, reason: '非 Git 项目，子任务使用私有目录副本' };
    await checkoutCommit(root);
    return { enabled: true, reason: '使用仓外的独立 Git 检出' };
  } catch {
    return { enabled: false, reason: 'Git 不可用或仓库没有可检出的提交' };
  }
}

/** Host supplies Git's view to the sandboxed snapshot reader. The reader
 * still enforces its own path, symlink, secret, count and byte limits. */
export async function gitSourcePaths(root: string, signal?: AbortSignal) {
  if (!await hasCheckout(root)) return undefined;
  const out = await workspaceGit(root,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--',
      ...['node_modules', '.venv', 'lightmao_artifacts'].map(p => `:(exclude,glob,icase)**/${p}/**`)], signal);
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}
