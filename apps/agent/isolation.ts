import { launchTerminal, type TerminalSize } from './shell-terminal.ts';
import { nativeSearchPath, nativeFindFiles, nativeProjectSearch } from './native-search.ts';
import type { SearchReuse } from './project-search.ts';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, writeFile, realpath, rename, rm, symlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { realpathSync as resolveRootSync } from 'node:fs';
// Use the same native spelling as fs.promises.realpath inside the worker.
// On Windows the JS resolver can retain 8.3 aliases or different casing.
const realpathSync = process.platform === 'win32' ? resolveRootSync.native : resolveRootSync;
import { windowsWorkerRoot } from './windows-file-permissions.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SourceMutationEffect } from '../../packages/shared/source-mutation.ts';
import { fileMutationEffect, directoryMutationEffect, sourceMutationDigest, dispatchedFileMutationTargets,
  retainThrownFileMutationEffects } from './source-mutation.ts';
import { publishRuntimeFile } from './runtime-file.ts';
import { gitSourcePaths } from './worktree-git.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { nativeGraphicsSandboxProfile } from './native-graphics-policy.ts';
import { readPackagedFrontendSurfaces } from './frontend-engine-runtime.ts';
import { PROJECT_DIRECTORY_MISSING, missingDirectoryObservation } from './missing-directory-observation.ts';

export interface IsolationStatus {
  available: boolean;
  projectFiles?: boolean;
  platform: string;
  engine: string;
  error?: string;
}
export interface ExecutionPolicy {
  root: string;
  /** Host-authorized full-access shell only. */
  fullDisk?: boolean;
  /** Explicit per-launch choice. File access alone never grants network access. */
  shellNetwork?: 'system';
  terminal?: TerminalSize;
  cwd?: string;
  pathEntries?: string[];
  writable: boolean;
  readPaths?: string[];
  writePaths?: string[];
  protectedPaths?: readonly string[];
  sensitive?: boolean;
  domains?: string[];
  timeoutMs?: number;
  outputBytes?: number;
  env?: Record<string, string>;
  graphics?: boolean;
}
export interface IsolatedProcess {
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'stdin' | 'stdout' | 'stderr'>;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  terminate: () => void;
  close: () => Promise<void>;
  scratch: string;
}
const failed = (message: string, code = 'SANDBOX_UNAVAILABLE'): never => {
  throw Object.assign(new Error(message), { code, statusCode: 503 });
};
const quote = (word: string) => "'" + word.replaceAll("'", "'\"'\"'") + "'";

// A full-access terminal needs DNS, certificate validation, outbound IP
// connections and temporary loopback services. Keep the SDK filesystem and
// process policies, including explicit task protections, for the entire tree.
const shellNetworkProfile = `
(allow network-outbound (remote ip "*:*"))
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote unix-socket (path "/private/var/run/mDNSResponder")))
(allow mach-lookup (global-name "com.apple.trustd.agent"))
`;

/** Decode only the pinned SDK's quote(argv) output. Never evaluate shell text. */
export function decodeSandboxArgv(text: string) {
  const result: string[] = [];
  let word = '',
    quoted = false,
    present = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === "'") quoted = false;
      else word += char;
      continue;
    }
    if (char === "'") {
      quoted = true;
      present = true;
      continue;
    }
    if (text.slice(index, index + 3) === '"\'"') {
      word += "'";
      present = true;
      index += 2;
      continue;
    }
    if (char === ' ') {
      if (present) {
        result.push(word);
        word = '';
        present = false;
      }
      continue;
    }
    if (!/[A-Za-z0-9_./:=@+,-]/.test(char)) failed('沙箱运行库的命令格式不受支持');
    word += char;
    present = true;
  }
  if (quoted) failed('沙箱运行库返回了不完整的命令');
  if (present) result.push(word);
  return result;
}
const systemReads =
  process.platform === 'darwin'
    ? [
        '/System/Library',
        '/usr/bin',
        '/usr/lib',
        '/usr/share',
        '/bin',
        '/dev/null',
        '/dev/random',
        '/dev/urandom',
        '/dev/fd',
        '/private/etc/ssl',
        '/private/etc/localtime',
      ]
    : [
        '/usr',
        '/bin',
        '/lib',
        '/lib64',
        '/dev',
        '/proc',
        '/sys',
        '/etc/ssl',
        '/etc/ld.so.cache',
        '/etc/localtime',
      ];
let initializing: Promise<void> | undefined,
  references = 0,
  networkSignature = '';
async function initialize(domains: string[]) {
  const signature = JSON.stringify([...domains].sort());
  if (initializing && signature !== networkSignature) failed('网络权限必须由独立的隔离代理承载');
  if (!initializing)
    initializing = (async () => {
      networkSignature = signature;
      if (process.platform !== 'darwin')
        failed('当前隔离运行器已验证 macOS；此平台的隔离执行尚未开放');
      await SandboxManager.initialize(
        {
          network: {
            allowedDomains: domains,
            deniedDomains: [],
            allowLocalBinding: false,
            allowUnixSockets: [],
            strictAllowlist: true,
          },
          filesystem: { denyRead: ['/'], allowRead: systemReads, allowWrite: [], denyWrite: [] },
        },
        undefined,
        false,
      );
      if (!SandboxManager.isSandboxingEnabled()) failed('操作系统隔离未启用');
    })().catch(async (error) => {
      try {
        await SandboxManager.reset();
      } finally {
        initializing = undefined;
      }
      throw error;
    });
  return initializing;
}

// The Windows runner only accepts data operations implemented by our bundled
// worker. It is never used for shell commands, plugin code or project scripts.
const windowsReads = new Set([
  'read_text_bases', 'list_project_files', 'list_files', 'read_file', 'read_file_page', 'read_file_json', 'hash_file',
  'search_project', 'inspect_project', 'inspect_module_links', 'asset_inventory',
  'fingerprint_project', 'snapshot_skill',
]);
// An 8 MiB package expands to nearly 11 MiB in the JSON reply.
const skillSnapshotLimits = { outputBytes: 12 * 1024 * 1024, timeoutMs: 15000 };
const windowsWrites = new Set(['commit_text_changes', 'write_file', 'edit_file', 'delete_file', 'import_asset']);

export class IsolatedExecutor {
  private sourceActivity = new Map<string, { generation: number; inFlight: number }>();
  /** Live native file dispatch/settlement fence, not a filesystem digest or a
   * durable source identity. Actual snapshot checks remain mandatory. */
  fileSourceBoundary(root: string) {
    const current = this.sourceActivity.get(realpathSync(root));
    return { generation: current?.generation ?? 0, inFlight: current?.inFlight ?? 0 };
  }
  private fileObservations = new AsyncLocalStorage<{
    root: string; active: boolean; operations: number; effects: SourceMutationEffect[];
  }>();
  async captureFileMutations<T>(root: string, work: () => Promise<T>) {
    const observation = { root: realpathSync(root), active: true, operations: 0, effects: [] as SourceMutationEffect[] };
    return this.fileObservations.run(observation, async () => {
      try { return { value: await work(), effects: observation.effects }; }
      catch (error) { retainThrownFileMutationEffects(error, observation.effects); throw error; }
      finally { observation.active = false; }
    });
  }
  private recordFileMutations(root: string, effects: SourceMutationEffect[]) {
    const observation = this.fileObservations.getStore();
    if (effects.length && observation?.active && observation.root === root && observation.operations < 16) {
      observation.operations++;
      observation.effects.push(...effects);
    }
  }
  private active = new Set<IsolatedProcess>();
  private closed = false;
  private held = false;
  private serial = new Map<string, Promise<unknown>>();
  private program?: string;
  private runtimeReads: string[] = [];
  private binDir?: string;
  private readiness?: Promise<IsolationStatus>;
  readonly status: IsolationStatus = {
    available: false,
    platform: process.platform,
    engine:
      process.platform === 'darwin'
        ? 'macOS Seatbelt'
        : process.platform === 'linux'
          ? 'Linux bubblewrap'
          : '不可用',
  };
  constructor(
    readonly dataDir: string,
    readonly broker?: { domains: string[] },
  ) {}

  async ready() {
    if (!this.readiness) this.readiness = this.initialize();
    return this.readiness;
  }
  private async initialize(): Promise<IsolationStatus> {
    try {
      if (process.platform === 'win32' && !this.broker) {
        const sandbox = join(this.dataDir, 'sandbox');
        await mkdir(sandbox, { recursive: true });
        const probe = await realpath(await mkdtemp(join(sandbox, 'files-')));
        try {
          await writeFile(join(probe, 'probe.txt'), 'visible');
          const result = await this.windowsFile<{ ok: boolean; value?: string; error?: string }>(
            probe, false, 'read_file', { path: 'probe.txt' },
          );
          if (!result.ok || result.value !== 'visible') failed(result.error || '文件权限自检失败');
          this.status.projectFiles = true;
          this.status.error = 'Windows 文件工具已就绪。需要专用隔离运行器的工具暂不可用。PowerShell 按当前用户权限运行。';
        } finally {
          await rm(probe, { recursive: true, force: true });
        }
        return this.status;
      }
      await initialize(this.broker?.domains || []);
      references++;
      this.held = true;
      this.program = await realpath(process.env.LIGHTMAO_SANDBOX_NODE || process.execPath);
      this.runtimeReads = [this.program];
      if (process.env.LIGHTMAO_SANDBOX_NODE_IS_ELECTRON === 'true')
        this.runtimeReads.push(resolve(dirname(this.program), '../Frameworks'));
      await mkdir(join(this.dataDir, 'sandbox'), { recursive: true, mode: 0o700 });
      // Give scripts a stable "node" command even in packaged Electron. Do not
      // import the user's PATH or grant access to all of the host's tools.
      this.binDir = await realpath(await mkdtemp(join(this.dataDir, 'sandbox', 'bin-')));
      await symlink(this.program, join(this.binDir, 'node'));
      this.runtimeReads.push(this.binDir);
      this.status.available = true;
      const probeRoot = await mkdtemp(join(this.dataDir, 'sandbox', 'probe-'));
      const project = join(probeRoot, 'project');
      await mkdir(project);
      await writeFile(join(project, 'visible.txt'), 'visible');
      await writeFile(join(project, '.env'), 'hidden-canary');
      await writeFile(join(probeRoot, 'outside.txt'), 'outside-canary');
      try {
        // Run the same checks in both processes. A failed spawn or a child
        // without the parent's file restrictions must fail readiness.
        const probe = `
          const fs = require('node:fs');
          const denied = (fn) => {
            try { fn(); return false; }
            catch (error) { return ['EPERM', 'EACCES'].includes(error.code); }
          };
          const ok = fs.readFileSync('visible.txt', 'utf8') === 'visible'
            && denied(() => fs.readFileSync('.env'))
            && denied(() => fs.readFileSync(${JSON.stringify(join(probeRoot, 'outside.txt'))}))
            && denied(() => fs.writeFileSync('forbidden.txt', 'no'));
        `;
        const verified = await this.runJSON<boolean>(
          this.program,
          [
            '-e',
            probe + `
              const child = require('node:child_process').spawnSync(process.execPath,
                ['-e', process.argv[1]], { encoding: 'utf8' });
              console.log(ok && child.status === 0 && child.stdout === 'verified');
            `,
            probe + "if (ok) process.stdout.write('verified');",
          ],
          { root: project, writable: false, sensitive: true, timeoutMs: 8000 },
        );
        if (!verified) failed('隔离自检失败，请检查子进程启动和文件权限继承');
      } finally {
        await rm(probeRoot, { recursive: true, force: true });
      }
    } catch (error) {
      this.status.available = false;
      this.status.error = error instanceof Error ? error.message : '沙箱初始化失败';
    }
    return this.status;
  }

  async prepare(
    command: string,
    args: string[],
    policy: ExecutionPolicy,
    scratch: string,
    commandId = randomBytes(24).toString('base64url'),
  ) {
    if (this.closed || !this.status.available) failed(this.status.error || '工具沙箱尚未就绪');
    const root = await realpath(policy.root);
    const sensitive =
      policy.sensitive !== false
        ? [
            root + '/**/.*',
            root + '/**/[pP][aA][sS][sS][wW][oO][rR][dD].*',
            root + '/**/[sS][eE][cC][rR][eE][tT]*',
            root + '/**/credentials/**',
          ]
        : [];
    const fullDisk = policy.fullDisk === true && policy.writable;
    const systemNetwork = fullDisk && policy.shellNetwork === 'system' &&
      !this.broker && !policy.domains && command === '/bin/bash';
    const custom = {
      filesystem: fullDisk ? {
        denyRead: [], allowRead: [], allowWrite: ['/'], denyWrite: [],
      } : {
        denyRead: ['/', ...sensitive],
        allowRead: [
          ...systemReads,
          ...this.runtimeReads,
          root,
          scratch,
          ...(policy.readPaths || []),
          command,
        ],
        allowWrite: [scratch, ...(policy.writable ? [root] : []), ...(policy.writePaths || [])],
        denyWrite: [...sensitive, ...(!policy.writable ? [root] : [])],
      },
    };
    const wrapped = await SandboxManager.wrapWithSandboxArgv(
      [command, ...args].map(quote).join(' '),
      '/bin/bash',
      custom,
      undefined,
      root,
      { commandId },
    );
    const env: Record<string, string> = {
      PATH: [...(policy.pathEntries || []), '/usr/bin', '/bin', this.binDir].join(':'),
      HOME: scratch,
      TMPDIR: scratch,
      TMP: scratch,
      TEMP: scratch,
      LANG: 'C.UTF-8',
      NODE_NO_WARNINGS: '1',
      NODE_USE_ENV_PROXY: '1',
      ...policy.env,
    };
    if (process.env.LIGHTMAO_SANDBOX_NODE_IS_ELECTRON === 'true') env.ELECTRON_RUN_AS_NODE = '1';
    if (process.platform === 'darwin') {
      if (wrapped.argv[0] !== '/bin/bash' || wrapped.argv[1] !== '-c')
        failed('沙箱运行库的启动格式不受支持');
      const words = decodeSandboxArgv(wrapped.argv[2]);
      const boundary = words.indexOf('/usr/bin/sandbox-exec');
      if (words[0] !== 'env' || boundary < 1 || words[boundary + 1] !== '-p')
        failed('macOS 隔离策略缺失');
      // Never share this exception through SandboxManager's global network
      // state. Its proxy/CA settings belong only to restricted commands.
      for (const assignment of systemNetwork ? [] : words.slice(1, boundary)) {
        const equal = assignment.indexOf('=');
        if (equal <= 0) failed('沙箱环境格式不受支持');
        const name = assignment.slice(0, equal);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) failed('沙箱环境格式不受支持');
        env[name] = assignment.slice(equal + 1);
      }
      // Keep temporary files private even when the shell can use the user's home.
      Object.assign(env, { HOME: fullDisk ? homedir() : scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch });
      env.NO_PROXY = '';
      env.no_proxy = '';
      for (const name of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
      ]) {
        if (!env[name]) continue;
        const proxy = new URL(env[name]);
        if (proxy.hostname === 'localhost') proxy.hostname = '127.0.0.1';
        env[name] = proxy.href;
      }
      // Start the entry point directly with literal argv. Keep the SDK's
      // process-fork/process-exec grants so descendants inherit this profile.
      const protectedRules = (policy.protectedPaths || []).map(path => {
        const target = resolve(root, path);
        if (!target.startsWith(root + sep)) throw Error('保护路径超出工作区');
        // The runtime specifically allows create/unlink under writable roots.
        // A wildcard deny alone does not override those exact operations.
        const subtree = '(subpath ' + JSON.stringify(target) + ')';
        let rules = '(deny file-write* ' + subtree + ')\n' +
          '(deny file-write-create file-write-unlink ' + subtree + ')\n';
        for (let dir = dirname(target); dir !== root; dir = dirname(dir))
          rules += '(deny file-write-unlink (literal ' + JSON.stringify(dir) + '))\n';
        return rules;
      }).join('');
      const profile =
        words[boundary + 2] + (systemNetwork ? shellNetworkProfile : '') + '\n' + protectedRules +
        (policy.graphics ? nativeGraphicsSandboxProfile : '') +
        (fullDisk ? '' : `\n(deny file-write* (subpath ${JSON.stringify(join(root, '.git'))}))\n` +
        `(deny file-write* (require-all ${[scratch, ...(policy.writable ? [root] : []), ...(policy.writePaths || [])].map((path) => `(require-not (subpath ${JSON.stringify(path)}))`).join(' ')} (require-not (literal "/dev/null"))))\n`);
      return {
        command: '/usr/bin/sandbox-exec',
        args: ['-p', profile, command, ...args],
        env,
        root,
      };
    }
    return { command: wrapped.argv[0], args: wrapped.argv.slice(1), env, root };
  }

  async spawn(
    command: string,
    args: string[],
    policy: ExecutionPolicy,
    module?: { source: Buffer; extension: 'cjs' | 'mjs' },
  ): Promise<IsolatedProcess> {
    if (this.closed || !this.status.available) failed(this.status.error || '工具沙箱尚未就绪');
    const scratch = await realpath(await mkdtemp(join(this.dataDir, 'sandbox', 'exec-')));
    let closeBroker: (() => Promise<void>) | undefined;
    let launched: IsolatedProcess | undefined;
    try {
      if (module) {
        const entry = join(scratch, `entry.${module.extension}`);
        await writeFile(entry, module.source, { flag: 'wx', mode: 0o600 });
        args = [entry, ...args];
      }
      const executable = await realpath(command);
      const prepared =
        policy.domains?.length && !this.broker
          ? await this.prepareBroker(executable, args, policy, scratch)
          : { wrapped: await this.prepare(executable, args, policy, scratch), close: undefined };
      closeBroker = prepared.close;
      if (this.closed) failed('工具运行器已停止');
      const wrapped = prepared.wrapped;
      if (policy.terminal) {
        const terminal = await launchTerminal(wrapped.command, wrapped.args, policy.cwd ?? wrapped.root,
          wrapped.env, scratch, policy.terminal);
        launched = { ...terminal, close: async () => {
          try { await terminal.close(); } finally { await closeBroker?.(); this.active.delete(launched!); }
        } };
        this.active.add(launched);
        void launched.done.finally(() => closeBroker?.()).catch(() => {});
        return launched;
      }
      const child = spawn(wrapped.command, wrapped.args, {
        cwd: policy.cwd ?? wrapped.root,
        env: wrapped.env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // The detached leader owns a process group. Its exit can precede
      // 'close' indefinitely if a helper inherited the output pipes.
      let terminated = false;
      const killGroup = () => {
        if (!child.pid || terminated) return;
        terminated = true;
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
        }
      };
      child.once('exit', killGroup);
      const terminate = () => {
        killGroup();
        // A helper in its own session can keep inherited descriptors open
        // even after group termination. Do not let it stall a forced stop.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      launched = {
        child,
        done,
        terminate,
        scratch,
        close: async () => {
          terminate();
          await done.catch(() => {});
          await closeBroker?.();
          this.active.delete(launched!);
          await rm(scratch, { recursive: true, force: true });
        },
      };
      this.active.add(launched);
      void done.finally(() => closeBroker?.()).catch(() => {});
      return launched;
    } catch (error) {
      await closeBroker?.();
      await rm(scratch, { recursive: true, force: true });
      throw error;
    }
  }
  private async prepareBroker(
    command: string,
    args: string[],
    policy: ExecutionPolicy,
    scratch: string,
  ) {
    const brokerDir = await mkdtemp('/tmp/lm-proxy-');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: brokerDir,
      TMPDIR: brokerDir,
      LANG: 'C.UTF-8',
      NODE_NO_WARNINGS: '1',
    };
    if (process.env.LIGHTMAO_SANDBOX_NODE_IS_ELECTRON === 'true') {
      env.ELECTRON_RUN_AS_NODE = '1';
      env.LIGHTMAO_SANDBOX_NODE = this.program;
      env.LIGHTMAO_SANDBOX_NODE_IS_ELECTRON = 'true';
    }
    const child = spawn(
      this.program!,
      [resolve(import.meta.dirname, '../../dist/agent/isolation-broker.js')],
      { cwd: policy.root, env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    let exited = false;
    child.once('exit', () => {
      exited = true;
    });
    child.once('error', () => {
      exited = true;
    });
    const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    let closing: Promise<void> | undefined;
    const close = () => {
      if (!closing)
        closing = (async () => {
          if (child.connected) child.disconnect();
          const timeout = setTimeout(() => {
            if (child.pid && !exited)
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {}
          }, 1500);
          try {
            await done.catch(() => {});
          } finally {
            clearTimeout(timeout);
            await rm(brokerDir, { recursive: true, force: true });
          }
        })();
      return closing;
    };
    try {
      const wrapped = await new Promise<Awaited<ReturnType<IsolatedExecutor['prepare']>>>(
        (resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('插件隔离代理启动超时')), 12000);
          const message = (data: unknown) => {
            const info = data as {
              wrapped?: Awaited<ReturnType<IsolatedExecutor['prepare']>>;
              error?: string;
            };
            clearTimeout(timeout);
            child.off('message', message);
            info.wrapped
              ? resolve(info.wrapped)
              : reject(new Error(info.error || '隔离代理不可用'));
          };
          child.on('message', message);
          void done.then(() => {
            clearTimeout(timeout);
            reject(new Error('插件隔离代理已退出'));
          }, reject);
          child.send!({ command, args, policy, scratch, dataDir: brokerDir });
        },
      );
      return { wrapped, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  get executable() {
    if (!this.program) failed('工具运行器尚未就绪');
    return this.program!;
  }
  async runJSON<T>(
    command: string,
    args: string[],
    policy: ExecutionPolicy,
    input?: unknown,
    signal?: AbortSignal,
    module?: { source: Buffer; extension: 'cjs' | 'mjs' },
  ): Promise<T> {
    signal?.throwIfAborted();
    const proc = await this.spawn(command, args, policy, module);
    return this.collectJSON<T>(proc, policy, input, signal);
  }

  captureWindowsMedia(root: string, path: string, target: string, signal: AbortSignal) {
    return this.windowsSnapshot<{ bytes: number; sha256: string }>(root, target, signal,
      'snapshot_media_file', { path });
  }
  async captureWindowsWeb(root: string, target: string, signal: AbortSignal, browserPreview = false) {
    return this.windowsSnapshot<EngineSnapshot>(root, target, signal, 'snapshot_web',
      { sourcePaths: await gitSourcePaths(root, signal), browserPreview });
  }
  // The worker reads the project and writes only to a fresh private directory.
  // Never pass a caller-chosen output path or a write grant on the project to it.
  private async windowsSnapshot<T>(root: string, target: string, signal: AbortSignal,
    operation: 'snapshot_media_file' | 'snapshot_web', args: Record<string, unknown>) {
    signal.throwIfAborted();
    const status = await this.ready();
    if (process.platform !== 'win32' || !status.projectFiles || this.broker)
      return failed(status.error || '项目文件工具不可用');
    root = await realpath(root);
    const base = await realpath(join(this.dataDir, 'sandbox'));
    const outside = (path: string) => {
      const rel = relative(root, path);
      return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
    };
    if (!outside(base) || !outside(await realpath(dirname(target))) || /[*,?]/.test(base))
      return failed('预览临时目录必须位于项目之外');
    const scratch = await mkdtemp(join(base, 'preview-'));
    try {
      const response = await this.windowsFile<
        { ok: true; value: T } |
        { ok: false; error?: string; code?: string; statusCode?: number }
      >(root, false, operation, args, signal, scratch);
      if (!response.ok)
        throw Object.assign(Error(response.error || '预览采集失败'), {
          code: response.code, statusCode: response.statusCode,
        });
      const stage = join(scratch, operation === 'snapshot_web' ? 'project' : 'media');
      if (operation === 'snapshot_media_file') {
        const file = await open(join(stage, 'content'), 'r+');
        try {
          await file.sync();
        } finally {
          await file.close();
        }
      }
      signal.throwIfAborted();
      await rename(stage, target);
      return response.value;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  private async windowsFile<T>(
    root: string, writable: boolean, operation: string, args: Record<string, unknown>, signal?: AbortSignal,
    scratch?: string, expectedVersion?: string | null | void, reuse?: SearchReuse,
    scope?: 'external',
  ) {
    signal?.throwIfAborted();
    if (this.closed) failed('工具运行器已停止');
    root = realpathSync(root);
    if (scratch) scratch = realpathSync(scratch);
    if (!windowsWorkerRoot(root, scope === 'external'))
      failed('请使用规范的 Windows 盘符或共享目录路径。仅全部权限的外部文件工具可指定盘符或共享根目录。', 'PROJECT_PATH_FORBIDDEN');
    const entry = fileWorkerPath(writable, operation, args);
    const child = spawn(process.execPath, [
      '--permission', '--allow-fs-read=' + root,
      ...(writable ? ['--allow-fs-write=' + root] : []),
      ...(scratch ? ['--allow-fs-write=' + scratch, '--allow-fs-read=' + scratch] : []), entry,
    ], {
      cwd: dirname(entry), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1', TMPDIR: scratch ?? root,
      },
    });
    const done = new Promise<{code: number | null; signal: NodeJS.Signals | null}>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const terminate = () => {
      if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
    };
    const proc: IsolatedProcess = {
      child, done, terminate, scratch: '',
      close: async () => {
        terminate();
        await done.catch(() => {});
        this.active.delete(proc);
      },
    };
    this.active.add(proc);
    return this.collectJSON<T>(proc, {
      root, writable, ...(operation === 'snapshot_skill' && skillSnapshotLimits),
      ...(scratch && (operation === 'snapshot_web'
        ? { timeoutMs: 20000, outputBytes: 2 * 1024 * 1024 }
        : { timeoutMs: 30000, outputBytes: 20000 })),
    }, { root, operation, args, writable, expectedVersion, reuse }, signal);
  }

  async runFileDiscovery(binary: string, root: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const policy = { root, writable: false, outputBytes: 16 * 1024 * 1024 };
    const options = [
      '--type', 'file', '--no-ignore', '--color', 'never', '--print0',
      '--strip-cwd-prefix=always', '--show-errors', '--max-results', '50001', '--threads', '2',
      '--exclude', 'node_modules', '--exclude', 'credentials',
    ];
    const proc = await this.spawn(binary, options, policy);
    return this.collectJSON<Buffer>(proc, policy, undefined, signal, bytes => bytes);
  }
  private async collectJSON<T>(
    proc: IsolatedProcess, policy: ExecutionPolicy, input?: unknown, signal?: AbortSignal,
    decode?: (bytes: Buffer) => T,
  ): Promise<T> {
    const stdout: Buffer[] = [];
    let length = 0, stderr = Buffer.alloc(0),
      exceeded = false,
      timedOut = false;
    const limit = policy.outputBytes || 1024 * 1024;
    const abort = () => proc.terminate();
    const timeout = setTimeout(() => {
      timedOut = true;
      proc.terminate();
    }, policy.timeoutMs || 15000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) proc.terminate();
    proc.child.stdout.on('data', (chunk: Buffer) => {
      if ((length += chunk.length) > limit) {
        exceeded = true;
        proc.terminate();
      } else stdout.push(chunk);
    });
    proc.child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr = Buffer.concat([stderr, chunk]).subarray(0, 8192);
    });
    proc.child.stdin.on('error', () => {});
    proc.child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
    try {
      const result = await proc.done;
      signal?.throwIfAborted();
      if (timedOut) failed('隔离工具执行超时，结果尚未确认', 'TOOL_TIMEOUT');
      if (exceeded) failed('隔离工具输出超过上限，结果尚未确认', 'TOOL_OUTPUT_LIMIT');
      if (decode && (stderr.length || result.code !== 0))
        failed('文件枚举不完整，无法确认目录内容', 'TOOL_PROCESS_FAILED');
      if (result.code !== 0)
        failed('隔离工具执行失败：' + stderr.toString('utf8').slice(0, 600), 'TOOL_PROCESS_FAILED');
      const bytes = Buffer.concat(stdout);
      return decode ? decode(bytes) : JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      // This flag is host-only: the process was started, unlike a queued call,
      // authorization rejection, readiness failure or pre-dispatch abort.
      if (error instanceof Error) Object.assign(error, { isolatedProcessStarted: true });
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      await proc.close();
    }
  }
  file<T>(
    root: string,
    writable: boolean,
    operation: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    beforeWrite?: () => Promise<void | string | null>,
    reuse?: SearchReuse,
    scope?: 'external',
  ): Promise<T> {
    root = realpathSync(root);
    const work = async () => {
      const status = await this.ready();
      const windows = process.platform === 'win32' && status.projectFiles;
      if (windows) {
        if (windowsWrites.has(operation) && !writable)
          throw Object.assign(Error('项目只读，不能写入文件'), { statusCode: 403, code: 'PROJECT_READ_ONLY' });
        if (!(writable ? windowsWrites : windowsReads).has(operation))
          failed('此操作需要系统隔离，当前仅开放项目文件工具');
      } else if (!status.available) failed(status.error || '工具沙箱不可用');
      if (this.closed) failed('工具运行器已停止');
      signal?.throwIfAborted();
      if (!windows && !writable && (operation === 'search_project' || operation === 'list_files')) {
        const dir = nativeSearchPath();
        if (dir) {
          const result = operation === 'search_project'
            ? await nativeProjectSearch(this, dir, root, args, signal, reuse)
            : await nativeFindFiles(this, dir, root, args, signal);
          if (result !== undefined) return result as T;
        }
      }
      // Recheck mutable host authorization after reaching the serialized
      // write boundary, rather than trusting a check made before queueing.
      const expectedVersion = writable && beforeWrite ? await beforeWrite() : undefined;
      const activity = writable ? this.sourceActivity.get(root) ?? { generation: 0, inFlight: 0 } : undefined;
      if (activity) {
        activity.generation++; activity.inFlight++;
        this.sourceActivity.set(root, activity);
      }
      try {
      const workerArgs = ['snapshot_project', 'snapshot_web', 'fingerprint_project', 'read_contract_source_packet', 'inspect_godot_integration'].includes(operation)
        ? { ...args, sourcePaths: await gitSourcePaths(root, signal) }
        : operation === 'inspect_module_links'
        ? { path: args.path, ...(args.sourceObservationFocus===undefined?{}:{sourceObservationFocus:args.sourceObservationFocus}),
          packagedSurfaces: await readPackagedFrontendSurfaces().catch(() => []) } : args;
      let response: {
        ok: boolean;
        value: T;
        error?: string;
        code?: string;
        statusCode?: number;
        directoryObservation?: unknown;
        reuse?: SearchReuse;
        sourceMutation?: unknown;
        directoryMutation?: unknown;
      };
      try {
        if (windows) {
          response = await this.windowsFile<typeof response>(root, writable, operation, workerArgs, signal, undefined, expectedVersion, reuse, scope);
        } else {
          const source = await readFile(fileWorkerPath(writable, operation, args));
          await publishRuntimeFile(join(this.dataDir, 'sandbox', 'runtime'), source);
          response = await this.runJSON<typeof response>(
            this.program!,
            [],
            {
              root,
              writable,
              sensitive: false,
              ...(operation === 'snapshot_skill'
                ? skillSnapshotLimits
                : operation === 'hash_file' && args.delivery === true
                  ? { timeoutMs: 120000 }
                  : operation === 'commit_game_asset_bundle'
                  ? { timeoutMs: 60000 }
                  : {}),
            },
            { root, operation, args: workerArgs, expectedVersion, reuse },
            signal,
            { source, extension: 'cjs' },
          );
        }
      } catch (error) {
        if (writable && (error as { isolatedProcessStarted?: boolean })?.isolatedProcessStarted) {
          const paths = dispatchedFileMutationTargets(operation, workerArgs);
          if (paths.length) this.recordFileMutations(root, [{
            protocol: 'project-file-effects-v1', operation, outcome: 'unknown', paths,
            argumentsSha256: sourceMutationDigest(workerArgs), resultSha256: null,
          }]);
        }
        throw error;
      }
      if (operation === 'search_project' && reuse && response.ok) reuse.inventory = response.reuse?.inventory;
      const { sourceMutation: rawEffect, directoryMutation: rawDirectoryEffect, ...workerResult } = response;
      const effects: SourceMutationEffect[] = [];
      for (const [raw, parse] of [[rawEffect, fileMutationEffect], [rawDirectoryEffect, directoryMutationEffect]] as const) {
        if (!writable || raw === undefined) continue;
        const effect = parse(raw);
        if (!effect || effect.operation !== operation ||
            effect.argumentsSha256 !== sourceMutationDigest(workerArgs) ||
            effect.resultSha256 !== sourceMutationDigest(workerResult) ||
            effect.outcome !== (response.ok ? 'completed' : 'unknown'))
          return failed('原生文件写入回执不匹配，结果尚未确认', 'TOOL_MUTATION_RECEIPT_INVALID');
        effects.push(effect);
      }
      this.recordFileMutations(root, effects);
      if (!response.ok)
        throw Object.assign(new Error(response.error || '文件工具执行失败'), {
          code: response.code,
          statusCode: response.statusCode,
          ...(operation === 'list_files' && response.code === PROJECT_DIRECTORY_MISSING &&
            missingDirectoryObservation(response.directoryObservation, args.path)
            ? { directoryObservation: response.directoryObservation } : {}),
        });
      return response.value;
      } finally {
        if (activity) { activity.inFlight--; activity.generation++; }
      }
    };
    if (!writable) return work();
    return this.exclusive(root, work);
  }
  exclusive<T>(root: string, work: () => Promise<T>): Promise<T> {
    root = realpathSync(root);
    const previous = this.serial.get(root) || Promise.resolve();
    const promise = previous.catch(() => {}).then(work);
    this.serial.set(root, promise);
    return promise.finally(() => {
      if (this.serial.get(root) === promise) this.serial.delete(root);
    });
  }
  async close() {
    this.closed = true;
    await this.readiness;
    await Promise.allSettled([...this.active].map((p) => p.close()));
    if (this.binDir) await rm(this.binDir, { recursive: true, force: true });
    if (this.held) {
      this.held = false;
      if (--references === 0) {
        await SandboxManager.reset();
        initializing = undefined;
      }
    }
  }
}

function fileWorkerPath(writable: boolean, operation: string, args: Record<string, unknown>) {
  const dir = resolve(import.meta.dirname, '../../dist/runtime');
  const light = ['read_file', 'read_file_page', 'list_project_files', 'list_files', 'search_project'];
  // Only syntax navigation needs the full worker's TypeScript parser.
  if (!writable && light.includes(operation) && !(operation === 'search_project' && args.mode === 'symbol')) {
    return join(dir, operation === 'search_project' && args.flags ? 'read-regex-worker.cjs' : 'read-worker.cjs');
  }
  return join(dir, process.platform !== 'win32' && operation === 'fingerprint_project'
    ? 'project-fingerprint-worker.cjs' : 'file-worker.cjs');
}
