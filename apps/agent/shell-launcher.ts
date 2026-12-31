import { launchTerminal, type TerminalSize } from './shell-terminal.ts';
import { protectedMounts } from './file-policy.ts';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { IsolatedExecutor, IsolatedProcess } from './isolation.ts';
import { windowsShellEnvironment } from './windows-shell.ts';
import { shellNetworkEnvironment } from './shell-network.ts';
import { bundledMediaDirectory } from './media-runtime.ts';

export const shellName = process.platform === 'win32' ? 'powershell' : 'bash';

async function workingDirectory(root: string, cwd = '.', fullDisk = false) {
  const path = await realpath(fullDisk && (cwd === '~' || cwd.startsWith('~/') || cwd.startsWith('~' + sep))
    ? resolve(homedir(), '.' + cwd.slice(1)) : resolve(root, cwd));
  const rel = relative(root, path);
  if (!(await stat(path)).isDirectory()) throw Object.assign(Error('命令工作目录必须是文件夹'), { code: 'ENOTDIR' });
  if (!fullDisk && (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)))
    throw Object.assign(Error('命令工作目录必须是当前项目内的目录'), { code: 'PROJECT_PATH_FORBIDDEN', statusCode: 403 });
  return path;
}

const bundledSearch = resolve(import.meta.dirname, '../../dist/runtime/search');
const bashArgs = (command: string) => ['--noprofile', '--norc', '-c', command];
const executable = async (path: string) => {
  try {
    await access(path, constants.X_OK);
    if (!(await stat(path)).isFile()) return;
    return await realpath(path);
  } catch { return undefined; }
};

function systemPath() {
  return [...new Set((process.env.PATH || '').split(delimiter).filter(path => isAbsolute(path)))];
}

// GUI apps often lack a login PATH. Include the bundled tools and the
// standard Homebrew and Xcode toolchains in both execution modes.
function macToolPaths() {
  return [bundledSearch, bundledMediaDirectory(), resolve(import.meta.dirname, '../../dist/tools'),
    '/opt/homebrew/bin', '/usr/local/bin', '/Library/Developer/CommandLineTools/usr/bin',
    '/Applications/Xcode.app/Contents/Developer/usr/bin', '/usr/sbin', '/sbin'];
}

// In restricted mode grant only specific CLI files and their resolved targets
// from personal PATH entries.
async function macTools(root: string, fullDisk = false) {
  const pathEntries = macToolPaths();
  const readPaths = [...pathEntries, '/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer',
    ...['/opt/homebrew', '/usr/local'].flatMap(p => ['Cellar', 'lib', 'opt', 'share'].map(d => join(p, d)))];
  const entries = [...new Set([join(homedir(), '.local/bin'), ...systemPath()])]
    .filter(p => !pathEntries.includes(p) && !['/usr/bin', '/bin'].includes(p) && !/[*?\[\]]/.test(p));
  const candidates = await Promise.all(entries.map(async dir => {
    const paths: string[] = [];
    await Promise.all(['rg', 'fd', 'ffmpeg', 'ffprobe', 'ast-grep', 'node', 'npm', 'npx', 'pnpm', 'yarn'].map(async name => {
      const file = join(dir, name);
      const target = await executable(file);
      if (!target) return;
      paths.push(file, target);
      if (['npm', 'npx', 'pnpm', 'yarn'].includes(name)) {
        const pkg = dirname(dirname(target));
        if (['npm', 'pnpm', 'yarn', 'corepack'].includes(basename(pkg))) {
          paths.push(pkg);
          // ~/.local/bin/npm can be a chain via <node>/bin/npm to
          // <node>/lib/node_modules/npm/bin/npm-cli.js.
          if (basename(dirname(pkg)) === 'node_modules') paths.push(resolve(pkg, '../../../bin', name));
        }
      }
    }));
    return { dir, paths };
  }));
  for (const { dir, paths } of candidates) {
    if (fullDisk || paths.length) {
      pathEntries.push(dir);
      readPaths.push(...paths);
    }
  }
  // Read repository metadata for git status/diff, without adding a grant
  // through an external symlink. The executor still denies writes to .git.
  for (const dir of [join(root, '.git'), join(root, 'node_modules/.bin'), join(root, 'node_modules/.pnpm')]) {
    if (await realpath(dir).catch(() => '') === dir) readPaths.push(dir);
  }
  return { pathEntries, readPaths: [...new Set(readPaths)] };
}

async function windowsPowerShell(system: string, env: NodeJS.ProcessEnv) {
  const candidates = [
    join(env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...(env.PATH || '').split(delimiter).filter(isAbsolute).map(p => join(p, 'pwsh.exe')),
    join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const path of candidates) if (await executable(path)) return path;
  throw Object.assign(Error('未找到 PowerShell，请安装 PowerShell 7 或启用 Windows PowerShell。'),
    { code: 'POWERSHELL_NOT_FOUND' });
}

// PowerShell normally turns a native command's nonzero status into 1. Read
// $? before another statement resets it. Cmdlet errors should also fail the job.
async function powershellArgs(command: string, scratch: string) {
  const script = [
    '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '[Console]::InputEncoding = $OutputEncoding',
    '[Console]::OutputEncoding = $OutputEncoding',
    "$ErrorActionPreference = 'Stop'",
    command,
    'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }',
  ].join('\n');
  let encoded = Buffer.from(script, 'utf16le').toString('base64');
  // Leave space for the executable path under Windows' command line limit.
  if (encoded.length > 30000) {
    await writeFile(join(scratch, 'command.txt'), script, { flag: 'wx' });
    encoded = Buffer.from(
      "& ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $env:TEMP 'command.txt'))))",
      'utf16le',
    ).toString('base64');
  }
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded];
}

async function nativeMacEnvironment(scratch: string) {
  // A packaged client can run without a system Node installation. Keep this
  // fallback last, and scope Electron's Node mode to that executable only.
  const bin = join(scratch, 'bin');
  await mkdir(bin, { mode: 0o700 });
  const node = process.env.LIGHTMAO_SANDBOX_NODE || process.execPath;
  if (process.env.LIGHTMAO_SANDBOX_NODE_IS_ELECTRON === 'true') {
    const quoted = "'" + node.replaceAll("'", "'\\''") + "'";
    await writeFile(join(bin, 'node'), '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ' + quoted + ' "$@"\n',
      { flag: 'wx', mode: 0o700 });
  } else {
    await symlink(node, join(bin, 'node'));
  }
  const paths = [...macToolPaths(), join(homedir(), '.local/bin'), ...systemPath(), '/usr/bin', '/bin', bin];
  const network = shellNetworkEnvironment(key => process.env[key]);
  // Some Unix tools (including curl for HTTP) read only lowercase keys.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'])
    if (network[key]) network[key.toLowerCase()] = network[key];
  return {
    ...network,
    PATH: [...new Set(paths)].join(delimiter),
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  };
}

// Run as the desktop user with an explicit environment. Keep the same process
// group, stop and scratch-directory lifecycle for native pipes and terminals.
async function nativeShell(command: string, root: string, cwd: string, fullDisk: boolean, signal?: AbortSignal, terminal?: TerminalSize): Promise<IsolatedProcess> {
  const windows = process.platform === 'win32';
  const scratch = await mkdtemp(join(tmpdir(), 'lm-shell-'));
  try {
    const home = fullDisk ? homedir() : scratch;
    const env: NodeJS.ProcessEnv = {
      LIGHTMAO_PROJECT_ROOT: root,
      HOME: home, TMPDIR: scratch, TEMP: scratch, TMP: scratch, LANG: 'C.UTF-8',
      ...(windows ? windowsShellEnvironment(process.env, home, fullDisk, bundledSearch)
        : process.platform === 'darwin' ? await nativeMacEnvironment(scratch)
        : { PATH: [...systemPath(), bundledSearch, '/usr/local/bin', '/usr/bin', '/bin'].join(delimiter) }),
    };
    const system = env.SystemRoot || 'C:\\Windows';
    const binary = windows ? await windowsPowerShell(system, env) : '/bin/bash';
    if (process.platform !== 'darwin') env.PATH = bundledMediaDirectory() + delimiter + env.PATH;
    else if (terminal) env.GIT_TERMINAL_PROMPT = '1';
    const args = windows ? await powershellArgs(command, scratch) : bashArgs(command);
    signal?.throwIfAborted();
    if (terminal) return await launchTerminal(binary, windows ? args.filter(arg => arg !== '-NonInteractive') : args,
      cwd, env, scratch, terminal);
    const child = spawn(binary, args, { cwd, env, detached: !windows, windowsHide: true, stdio: 'pipe' });
    const endPipes = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    let stopping = false;
    const killGroup = () => {
      if (!child.pid || stopping) return;
      stopping = true;
      if (windows) {
        const taskkill = spawn(join(system, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
          { stdio: 'ignore', windowsHide: true, timeout: 5000 });
        taskkill.once('error', () => child.kill());
        taskkill.once('close', code => {
          if (code !== 0 && child.exitCode === null) child.kill();
          endPipes();
        });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    };
    const terminate = () => {
      killGroup();
      // Closing stdin before taskkill scans the tree can let the parent
      // exit on EOF, leaving its children undiscoverable.
      if (!windows || child.exitCode !== null) endPipes();
    };
    const done: IsolatedProcess['done'] = new Promise((accept, reject) => {
      child.once('error', reject);
      child.once('exit', () => {
        if (windows) stopping = true;
        else killGroup();
      });
      child.once('close', (code, signal) => accept({ code, signal }));
    });
    return { child, done, scratch, terminate, close: async () => {
      terminate();
      await done.catch(() => {});
      await rm(scratch, { recursive: true, force: true });
    } };
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

export async function launchShell(
  executor: IsolatedExecutor,
  request: { root: string; command: string; cwd?: string; tty?: boolean; cols?: number; rows?: number; fullDisk?: boolean; protectedPaths?: readonly string[]; attachmentPaths?: ReadonlySet<string> },
  signal?: AbortSignal,
): Promise<IsolatedProcess> {
  signal?.throwIfAborted();
  if (!request.command.trim() || request.command.includes('\0')) throw Error('请提供有效的命令');
  const terminal = request.tty ? { cols: request.cols ?? 100, rows: request.rows ?? 28 } : undefined;
  const root = await realpath(request.root);
  const cwd = await workingDirectory(root, request.cwd, request.fullDisk);
  if (process.platform !== 'darwin') {
    if (request.protectedPaths?.length && !await protectedMounts(root, request.protectedPaths))
      throw Object.assign(Error('无法保证指定文件只读，未启动命令。'), { code: 'PROTECTED_PATH_UNAVAILABLE' });
    return nativeShell(request.command, root, cwd, !!request.fullDisk, signal, terminal);
  }
  // The ordinary full-access Bash host needs no additional Seatbelt profile.
  // A protected path or broker is an explicit constraint, even in full mode.
  // Never retry a sandboxed command outside its original policy.
  if (request.fullDisk === true && !request.protectedPaths?.length && !executor.broker)
    return nativeShell(request.command, root, cwd, true, signal, terminal);
  const status = await executor.ready();
  if (!status.available) throw Object.assign(Error(status.error || 'macOS 沙箱不可用'), { code: 'SHELL_UNAVAILABLE' });
  const tools = await macTools(root, request.fullDisk);
  signal?.throwIfAborted();
  return executor.spawn('/bin/bash', bashArgs(request.command), {
    root, cwd, terminal, writable: true, fullDisk: request.fullDisk, ...tools, protectedPaths: request.protectedPaths,
    shellNetwork: request.fullDisk ? 'system' : undefined,
    readPaths: [...tools.readPaths, ...(request.attachmentPaths || [])],
    env: { LIGHTMAO_PROJECT_ROOT: root, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: terminal ? '1' : '0' },
  });
}
