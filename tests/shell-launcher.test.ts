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
  const run = async (command: string, cwd?: string, stdin = '', fullDisk = false) => {
    const proc = await launchShell(executor, { root, command, cwd, fullDisk });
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

test('Windows full-access PowerShell and its child can use the current profile, external files and loopback',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const { root, dir, run } = await setup(t);
    const outside = join(dir, '外部, 文件');
    await mkdir(outside);
    await writeFile(join(outside, 'child.cjs'), [
      "const assert = require('node:assert/strict'), net = require('node:net');",
      "assert.ok(process.env.APPDATA && process.env.LOCALAPPDATA && process.env.USERPROFILE);",
      "assert.equal(process.env.LIGHTMAO_PROJECT_ROOT, " + JSON.stringify(root) + ");",
      "assert.equal(process.env.LIGHTMAO_SHELL_CREDENTIAL_CANARY, undefined);",
      "assert.equal(process.env.HTTPS_PROXY, 'http://127.0.0.1:18888');",
      "const server = net.createServer(socket => { socket.end('ok'); server.close(); });",
      "server.listen(0, '127.0.0.1', () => {",
      "  const client = net.connect(server.address().port, '127.0.0.1');",
      "  client.pipe(require('node:fs').createWriteStream('结果.txt'));",
      "});",
    ].join('\n'));
    const old = { HTTPS_PROXY: process.env.HTTPS_PROXY, LIGHTMAO_SHELL_CREDENTIAL_CANARY: process.env.LIGHTMAO_SHELL_CREDENTIAL_CANARY };
    t.after(() => {
      for (const [key, value] of Object.entries(old))
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
    process.env.HTTPS_PROXY = 'http://127.0.0.1:18888';
    process.env.LIGHTMAO_SHELL_CREDENTIAL_CANARY = 'private';
    const result = await run("if (-not $env:LOCALAPPDATA) { exit 12 }\n& '" +
      process.execPath.replaceAll("'", "''") + "' child.cjs", outside, '', true);
    assert.equal(result.code, 0, result.error);
    assert.equal(await readFile(join(outside, '结果.txt'), 'utf8'), 'ok');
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

test('the project anchor is independent of a custom shell working directory', async t => {
  const { root, dir, run } = await setup(t);
  const result = await run(shellName === 'powershell'
    ? '[Console]::Write($env:LIGHTMAO_PROJECT_ROOT)' : 'printf %s "$LIGHTMAO_PROJECT_ROOT"', dir, '', true);
  assert.equal(result.code, 0, result.error);
  assert.equal(result.output.trim(), root);
});

test('macOS full Bash reads render progress and inspects its own process without Seatbelt in pipes and PTYs',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const { root, executor, run } = await setup(t);
    await writeFile(join(root, 'render.log'), 'frame 450/900\n');
    t.mock.method(executor, 'ready', async () => ({ available: false, error: 'sandbox offline' }));
    const command = 'set -e; tail -1 render.log; /bin/ps -p $$ -o pid=; echo inspected-$$';
    for (const tty of [false, true]) {
      const proc = await launchShell(executor, { root, command, fullDisk: true, tty });
      try {
        let output = '';
        for (const stream of [proc.child.stdout, proc.child.stderr])
          stream.on('data', data => output += data);
        assert.equal((await proc.done).code, 0, output);
        assert.match(output, /frame 450\/900\s+(\d+)\s+inspected-\1\b/);
      } finally { await proc.close(); }
    }
    await assert.rejects(run('echo unavailable'), { code: 'SHELL_UNAVAILABLE' });
    await assert.rejects(launchShell(executor, {
      root, command, fullDisk: true, protectedPaths: ['render.log'],
    }), { code: 'SHELL_UNAVAILABLE' });
    const broker = new IsolatedExecutor(root, { domains: ['example.com'] });
    t.mock.method(broker, 'ready', async () => ({ available: false, error: 'broker offline' }));
    await assert.rejects(launchShell(broker, { root, command, fullDisk: true }), { code: 'SHELL_UNAVAILABLE' });
    await broker.close();
  });

test('macOS full Bash passes only required environment to descendants and keeps a packaged Node fallback',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const { dir, run } = await setup(t);
    const node = join(dir, "LightMao's Node");
    await symlink(process.execPath, node);
    const env = {
      HTTPS_PROXY: 'http://127.0.0.1:18888', HTTP_PROXY: 'http://private:canary@localhost:18080',
      NO_PROXY: 'corp.example', SSL_CERT_FILE: '/local/ca.pem',
      LIGHTMAO_SHELL_CREDENTIAL_CANARY: 'private', LIGHTMAO_SANDBOX_NODE: node,
      LIGHTMAO_SANDBOX_NODE_IS_ELECTRON: 'true',
    };
    for (const [key, value] of Object.entries(env)) {
      const prior = process.env[key];
      t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
      process.env[key] = value;
    }
    const result = await run([
      'set -e',
      'test -z "$ELECTRON_RUN_AS_NODE"',
      'test -z "$LIGHTMAO_SHELL_CREDENTIAL_CANARY$HTTP_PROXY$http_proxy"',
      'test "$https_proxy" = "$HTTPS_PROXY"',
      'test "$HTTPS_PROXY" = http://127.0.0.1:18888',
      'test "$SSL_CERT_FILE" = /local/ca.pem',
      'echo "$no_proxy"',
      'PATH="$TMPDIR/bin:/usr/bin:/bin" node -p "process.env.ELECTRON_RUN_AS_NODE"',
    ].join('\n'), undefined, '', true);
    assert.equal(result.code, 0, result.error);
    assert.match(result.output, /corp.example,localhost,127.0.0.1.*\n1\n/);
  });

test('macOS full access can serve loopback without leaking network access across shell launches',
  { skip: process.platform !== 'darwin', timeout: 20000 }, async t => {
    const { run } = await setup(t);
    const command = `node -e '
      const net = require("node:net");
      const server = net.createServer(socket => socket.end("ok"));
      server.once("error", e => { console.error(e.code); process.exitCode = 1; });
      server.listen(0, "127.0.0.1", () => {
        net.connect(server.address().port, "127.0.0.1").pipe(process.stdout);
        server.once("connection", () => server.close());
      });'`;
    for (const fullDisk of [true, false, true]) {
      const result = await run(command, undefined, '', fullDisk);
      assert.equal(result.code, fullDisk ? 0 : 1, result.error);
      if (fullDisk) assert.equal(result.output, 'ok');
      else assert.match(result.error, /EPERM|EACCES/);
    }
  });

for (const fullDisk of [false, true]) test('scoped protection covers shell descendants and ancestor renames while siblings stay writable, fullDisk=' + fullDisk,
  { timeout: 20000 }, async t => {
    const { root, executor } = await setup(t);
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data/source.txt'), 'unchanged');
    const start = () => launchShell(executor, { root, fullDisk, protectedPaths: ['data/source.txt'],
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
