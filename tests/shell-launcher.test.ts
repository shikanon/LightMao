import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { launchShell, shellName } from '../apps/agent/shell-launcher.ts';

async function setup(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-native-shell-')));
  const root = join(dir, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(dir);
  t.after(async () => {
    await executor.close();
    await rm(dir, { force: true, recursive: true });
  });
  const run = async (command: string, cwd?: string, stdin = '') => {
    const proc = await launchShell(executor, { root, command, cwd });
    let output = '', error = '';
    try {
      proc.child.stdout.setEncoding('utf8').on('data', data => output += data);
      proc.child.stderr.setEncoding('utf8').on('data', data => error += data);
      proc.child.stdin.on('error', () => {});
      proc.child.stdin.end(stdin);
      return { ...(await proc.done), output, error };
    } finally {
      await proc.close();
      await assert.rejects(access(proc.scratch), { code: 'ENOENT' });
    }
  };
  return { dir, root, executor, run };
}

test('native shell passes the command as a script, resolves the working directory and preserves output and exit code',
  { timeout: 20000 }, async t => {
    const { root, run } = await setup(t);
    const safeDir = "工作目录 $(echo hi) '";
    await mkdir(join(root, safeDir));
    const windows = process.platform === 'win32';
    assert.equal(shellName, windows ? 'powershell' : 'bash');
    const key = 'LIGHTMAO_SHELL_CREDENTIAL_CANARY';
    process.env[key] = 'do-not-inherit';
    t.after(() => { delete process.env[key]; });
    const result = await run(windows
      ? `if ($env:${key}) {exit 1}
         [IO.File]::WriteAllText((Join-Path $PWD 'proof.txt'), [Console]::ReadLine())
         [Console]::Error.Write('err')
         '中文' | Write-Output
         exit 7`
      : `test -z "$${key}" || exit 1
         read -r input
         printf '%s' "$input" > proof.txt
         printf err >&2
         printf '中文' | cat
         exit 7`, safeDir, '你好 world\n');
    assert.equal(result.code, 7, result.error);
    assert.equal(result.output.trim(), '中文');
    assert.match(result.error, /err/);
    assert.equal(await readFile(join(root, safeDir, 'proof.txt'), 'utf8'), '你好 world');
  });

test('PowerShell preserves native exit codes, fails on cmdlet errors and supports long input',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const { run } = await setup(t);
    assert.equal((await run('cmd.exe /d /c exit 17')).code, 17);
    assert.notEqual((await run('Get-Content missing-file; Write-Output unreachable')).code, 0);
    assert.equal((await run('#' + 'x'.repeat(16000) + '\nWrite-Output long')).output.trim(), 'long');
  });

test('shell rejects path escapes, non-directories, invalid commands and pre-dispatch cancellation', async t => {
  const { root, dir, executor, run } = await setup(t);
  await writeFile(join(root, 'file'), 'data');
  await symlink(dir, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const cwd of ['..', 'file', 'link', dir])
    await assert.rejects(run('echo unexpected', cwd),
      { message: /工作目录/, code: cwd === 'file' ? 'ENOTDIR' : 'PROJECT_PATH_FORBIDDEN' });
  for (const command of [' ', '\0']) await assert.rejects(run(command), /有效的命令/);
  await assert.rejects(launchShell(executor, { root, command: 'echo unexpected' }, AbortSignal.abort()),
    { name: 'AbortError' });
});

test('macOS Bash discovers runtime commands, reads Git state and inherits project bounds',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const { root, dir, run } = await setup(t);
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    await writeFile(join(root, '.env'), 'credential');
    await writeFile(join(dir, 'outside'), 'not in scope');
    await writeFile(join(root, 'visible.txt'), 'visible');
    const result = await run(`set -e
      node -e "console.log('found-node')"
      git status --short
      ! cat .env
      ! cat ../outside
      ! touch .git/must-not-write
      cat visible.txt`);
    assert.equal(result.code, 0, result.error);
    assert.match(result.output, /found-node/);
    assert.match(result.output, /\?\? visible.txt/);
    assert.match(result.output, /visible$/);
    assert.doesNotMatch(result.output, /credential|not in scope/);
    await assert.rejects(access(join(root, '.git/must-not-write')), { code: 'ENOENT' });
  });

test('scoped protection covers shell descendants and ancestor renames while siblings stay writable',
  { timeout: 20000 }, async t => {
    const { root, executor } = await setup(t);
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data/source.txt'), 'unchanged');
    const start = () => launchShell(executor, { root, protectedPaths: ['data/source.txt'],
      command: "sh -c 'echo overwritten > data/source.txt' || :; mv data moved || :; echo ok > data/sibling.txt" });
    if (process.platform !== 'darwin') {
      await assert.rejects(start, /只读/);
      return;
    }
    const proc = await start();
    try {
      proc.child.stdout.resume();
      proc.child.stderr.resume();
      assert.equal((await proc.done).code, 0);
      assert.equal(await readFile(join(root, 'data/source.txt'), 'utf8'), 'unchanged');
      assert.equal(await readFile(join(root, 'data/sibling.txt'), 'utf8'), 'ok\n');
    } finally { await proc.close(); }
  });
