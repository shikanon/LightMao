import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { join } from 'node:path';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { imNames, type ImProvider } from '../../../packages/shared/personal-agent.ts';
import { type Account, reject } from './account.ts';
import { personalImSkill } from '../../../packages/skills/personal-im.ts';
import { integrity, versions } from './im-release.ts';

const gzip = promisify(gunzip),
  execute = promisify(execFile);
const maxPackage = 64 * 1024 * 1024;
const maxPayload = 150 * 1024 * 1024;
export type Invoke = (args: string[]) => Promise<unknown>;
export type ImRuntime = {
  install: (a: Account, id: ImProvider, signal: AbortSignal) => Promise<void>;
  withCli: <T>(
    a: Account,
    id: ImProvider,
    signal: AbortSignal,
    use: (invoke: Invoke) => Promise<T>,
  ) => Promise<T>;
  remove: (a: Account, id: ImProvider) => Promise<void>;
};

function manifest(platform: string, id: ImProvider) {
  const version = versions[id];
  const digest = integrity[id][platform] ?? reject(400, '暂不支持在本机安装这个通讯技能。');
  const windows = platform.startsWith('win32-');
  const suffix = windows ? '.zip' : '.tar.gz';
  const label = platform.replace('x64', 'amd64').replace('win32', 'windows');
  const name = 'lark-cli-' + version + '-' + label + suffix;
  const pkg = 'dingtalk-workspace-cli-' + platform;
  const urls =
    id === 'feishu'
      ? [
          'https://github.com/larksuite/cli/releases/download/v' + version + '/' + name,
          'https://registry.npmmirror.com/-/binary/lark-cli/v' + version + '/' + name,
        ]
      : ['https://registry.npmjs.org/' + pkg + '/-/' + pkg + '-' + version + '.tgz'];
  const executable = (id === 'feishu' ? 'lark-cli' : 'dws') + (windows ? '.exe' : '');
  return { version, urls, digest, executable, windows, suffix };
}

function verify(id: ImProvider, digest: string, data: Buffer) {
  if (
    data.length > maxPackage ||
    createHash(id === 'feishu' ? 'sha256' : 'sha512')
      .update(data)
      .digest(id === 'feishu' ? 'hex' : 'base64') !== digest
  )
    reject(409, '通讯技能版本或校验值不符，未运行。请重新安装。');
}
// Only read regular files with an exact, compiled-in member name from an
// authenticated archive. No archive member controls an output path.
async function tarFile(buffer: Buffer, name: string) {
  const raw = await gzip(buffer, { maxOutputLength: maxPayload });
  for (let i = 0; i + 512 <= raw.length;) {
    const field = (offset: number, n: number) =>
      raw
        .toString('ascii', i + offset, i + offset + n)
        .split('\0')[0]
        .trim();
    const file = field(0, 100).replace(/^\.\//, '');
    if (!raw[i]) break;
    const n = parseInt(field(124, 12), 8);
    if (!Number.isSafeInteger(n) || n < 0 || i + 512 + n > raw.length) break;
    if (file === name && (raw[i + 156] === 48 || raw[i + 156] === 0))
      return raw.subarray(i + 512, i + 512 + n);
    i += 512 + Math.ceil(n / 512) * 512;
  }
  return reject(409, '官方包缺少预期的程序，已停止安装。');
}
export async function readVerifiedBinary(bytes: Buffer, id: ImProvider, platform: string) {
  const spec = manifest(platform, id);
  verify(id, spec.digest, bytes);
  const inner =
    id === 'feishu' ? bytes : await tarFile(bytes, 'package/assets/dws-' + platform + spec.suffix);
  if (!spec.windows) return tarFile(inner, spec.executable);
  const files = unzipSync(inner, {
    filter: (f) => f.name === spec.executable && f.originalSize <= maxPayload,
  });
  return files[spec.executable] ?? reject(409, '官方包不适用于本机。');
}
async function download(id: ImProvider, signal: AbortSignal) {
  const spec = manifest(process.platform + '-' + process.arch, id);
  for (const url of spec.urls) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
        credentials: 'omit',
      });
      const host = new URL(response.url);
      if (
        !response.ok ||
        host.protocol !== 'https:' ||
        !/(?:^|\.)(?:github\.com|githubusercontent\.com|npmmirror\.com|npmjs\.org)$/i.test(
          host.hostname,
        ) ||
        Number(response.headers.get('content-length')) > maxPackage ||
        !response.body
      ) {
        await response.body?.cancel();
        continue;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if ((size += value.byteLength) > maxPackage) {
          await reader.cancel();
          throw Error();
        }
        chunks.push(Buffer.from(value));
      }
      const bytes = Buffer.concat(chunks);
      verify(id, spec.digest, bytes);
      return bytes;
    } catch {
      signal.throwIfAborted();
    }
  }
  return reject(502, '无法取得并校验官方技能包，未运行任何程序。请检查网络后重试。');
}

const platform = process.platform + '-' + process.arch;
const folder = (a: Account, id: ImProvider) =>
  join(a.globalDir, 'personal', a.environment, 'skills', a.key, id);
function environment() {
  // Never let a project, user-supplied CLI options or an inherited bot token
  // change which identity or service this read targets.
  const env: NodeJS.ProcessEnv = {
    DWS_NO_UPDATE_CHECK: '1',
    DWS_NO_SKILLS: '1',
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    NO_COLOR: '1',
  };
  for (const k of [
    'HOME',
    'USER',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SystemRoot',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_RUNTIME_DIR',
  ])
    if (process.env[k]) env[k] = process.env[k];
  env.PATH =
    process.platform === 'win32'
      ? (env.SystemRoot || 'C:\\Windows') + '\\System32'
      : '/usr/bin:/bin:/usr/sbin:/sbin';
  return env;
}
export const nativeIm: ImRuntime = {
  async install(a, id, signal) {
    const dir = folder(a, id),
      spec = manifest(platform, id);
    const file = join(dir, spec.version + '.package');
    const skill = personalImSkill(id);
    const document = join(dir, 'SKILL.md');
    try {
      const previous = await lstat(file);
      const doc = await lstat(document);
      if (!previous.isFile() || previous.size > maxPackage || !doc.isFile() || doc.size > 16384)
        throw Error('旧技能包已失效。');
      const old = await readFile(file, { signal });
      await readVerifiedBinary(old, id, platform);
      if (skill.verify(await readFile(document, { signal }))) return;
    } catch {
      /* An invalid cached package is never run. */
    }
    const bytes = await download(id, signal);
    await readVerifiedBinary(bytes, id, platform);
    signal.throwIfAborted();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, randomUUID());
    try {
      await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600, signal });
      signal.throwIfAborted();
      await rename(tmp, file);
      const text = tmp + '.md';
      try {
        await writeFile(text, skill.source, { flag: 'wx', mode: 0o600, signal });
        signal.throwIfAborted();
        await rename(text, document);
      } finally {
        await rm(text, { force: true });
      }
    } finally {
      await rm(tmp, { force: true });
    }
  },
  async withCli(a, id, signal, use) {
    const dir = folder(a, id),
      spec = manifest(platform, id);
    const file = join(dir, spec.version + '.package');
    const doc = join(dir, 'SKILL.md'),
      metadata = await lstat(doc).catch(() => undefined);
    if (
      !metadata?.isFile() ||
      metadata.size > 16384 ||
      !personalImSkill(id).verify(await readFile(doc, { signal }))
    )
      return reject(409, '只读技能内容已变更，请重新安装。');
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile() || info.size > maxPackage)
      return reject(409, '本机只读技能缺失，请重新安装。');
    const program = await readVerifiedBinary(await readFile(file, { signal }), id, platform);
    signal.throwIfAborted();
    const work = await mkdtemp(join(dir, 'run-'));
    try {
      const path = join(work, spec.executable);
      await writeFile(path, program, { flag: 'wx', mode: 0o700, signal });
      return await use(async (args) => {
        signal.throwIfAborted();
        try {
          const { stdout } = await execute(path, args, {
            signal,
            timeout: 45000,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
            encoding: 'utf8',
            env: environment(),
            cwd: work,
          });
          return JSON.parse(stdout);
        } catch {
          // stdout, stderr and arguments can contain private data and authorization codes.
          signal.throwIfAborted();
          return reject(
            409,
            '无法核验' +
              imNames[id] +
              '授权或读取目标。请检查官方客户端的应用配置、登录账号及会话权限。',
          );
        }
      });
    } finally {
      await rm(work, { force: true, recursive: true });
    }
  },
  async remove(a, id) {
    await rm(folder(a, id), { recursive: true, force: true });
  },
};
