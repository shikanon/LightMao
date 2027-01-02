import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveFileTarget } from './full-disk-files.ts';
import { projectPath } from './project-file-access.ts';
import { projectPathPartBlocked } from './missing-directory-observation.ts';
import { validDeliveryPath } from '../../packages/shared/run-results.ts';
import { projectMediaKind } from '../../packages/shared/media-canvas-state.ts';
import { ShellRequestError } from './shell-log.ts';
import type { IsolatedExecutor } from './isolation.ts';

export type DeliveryScope = {
  root: string;
  fullDisk?: boolean;
  protectedPaths?: readonly string[];
};

// Retain relative names only inside the project worker. Never resolve a historic
// receipt relative to the currently selected project, process cwd, or shell cwd.
export function projectDeliveryPath(root: string, value: string) {
  if (!isAbsolute(value)) return value;
  const local = relative(root, value);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) return;
  return local.split(sep).join('/');
}

// Translate only structured tool fields before their existing project-only
// schemas and write scopes run. Do not rewrite prompts, commands or source text.
export function projectToolPaths(root: string, raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map((item) => projectToolPaths(root, item));
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  const local = (value: unknown) =>
    typeof value === 'string' && isAbsolute(value) && validDeliveryPath(value)
      ? (projectDeliveryPath(root, value) ?? value)
      : value;
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => {
      if (key === 'path' || key === 'replacementPath' || (key === 'ref' && obj.kind === 'file'))
        return [key, local(value)];
      if ((key === 'contextPaths' || key === 'assetPaths') && Array.isArray(value))
        return [key, value.map(local)];
      return [key, projectToolPaths(root, value)];
    }),
  );
}

function invalid(message: string): never {
  throw new ShellRequestError('OUTPUT_PATH_INVALID', message, { notExecuted: true });
}

function checkPath(raw: string) {
  if (
    !validDeliveryPath(raw) ||
    (!isAbsolute(raw) && !/^[^:\\]+$/u.test(raw)) ||
    (process.platform === 'win32' && /^[\\/](?![\\/])/.test(raw))
  )
    invalid('交付文件路径无效，请给出完整绝对路径，不含 ..、盘符相对路径或控制字符。');
}

// Route aliases and not-yet-created ancestors through the same resolver
// as the project file tools. The file worker subsequently refuses links.
export async function deliveryTarget(scope: DeliveryScope, raw: string, create = false) {
  checkPath(raw);
  const root = await realpath(scope.root);
  const input = resolve(root, raw);
  const target = await resolveFileTarget(
    root,
    create ? 'write_file' : 'read_file',
    input,
    undefined,
    4096,
  );
  const absolute = typeof target === 'string' ? resolve(root, target) : (target?.absolute ?? input);
  const within = projectDeliveryPath(root, absolute);
  if (!within && !scope.fullDisk) invalid('当前权限只允许本项目交付文件，请改用项目内绝对路径。');
  if (absolute === root || !basename(absolute)) invalid('交付目标必须是普通文件。');
  if (
    create &&
    scope.protectedPaths?.some((path) => {
      const target = resolve(root, path);
      return absolute === target || absolute.startsWith(target + sep);
    })
  )
    invalid('交付文件在当前任务的受保护范围内。');
  const workerRoot = !within && typeof target === 'object' ? target.root : root;
  const path = within ?? (typeof target === 'object' ? target.path : invalid('交付目录无法定位。'));
  if (path.split('/').some(projectPathPartBlocked)) invalid('交付路径包含受保护的文件或目录。');
  try {
    const dest = await projectPath(workerRoot, path);
    const stat = await lstat(dest, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) invalid('仅可验收普通文件，不能使用链接或目录。');
    if ((await realpath(dest)) !== absolute) invalid('交付文件身份已变化，请重新检查路径。');
    const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    return { root: workerRoot, path, absolute, external: !within, version, size: stat.size };
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { root: workerRoot, path, absolute, external: !within, version: '', size: 0n };
  }
}

export async function prepareOutputs(scope: DeliveryScope, paths: string[]) {
  const before = new Map<string, string>();
  for (const raw of new Set(paths)) {
    if (typeof raw !== 'string' || !isAbsolute(raw))
      invalid(
        'outputs 必须使用完整绝对路径。本次项目根目录为 ' +
          JSON.stringify(scope.root) +
          '，与 cwd 无关。',
      );
    const target = await deliveryTarget(scope, raw, true);
    before.set(target.absolute, target.version);
  }
  return before;
}

export async function outputVersions(scope: DeliveryScope, paths: string[], final = false) {
  const versions = new Map<string, string>();
  for (const path of new Set(paths)) {
    try {
      const item = await deliveryTarget(scope, path);
      if (item.absolute === path && !(final && !item.size && projectMediaKind(path)))
        versions.set(path, item.version);
    } catch {
      /* Missing, unreadable, replaced and redirected outputs are not evidence. */
    }
  }
  return versions;
}

export async function verifyDelivery(
  executor: IsolatedExecutor,
  scope: DeliveryScope,
  ref: string,
  signal: AbortSignal,
) {
  const before = await deliveryTarget(scope, ref);
  const file = await executor.file<{ sha256: string; bytes: number }>(
    before.root,
    false,
    'hash_file',
    { path: before.path, delivery: true },
    signal,
    undefined,
    undefined,
    before.external ? 'external' : undefined,
  );
  const after = await deliveryTarget(scope, before.absolute);
  if (after.absolute !== before.absolute || after.version !== before.version)
    throw Error('校验期间交付文件发生变化，请核对当前版本。');
  return { ...file, absolute: before.absolute, version: before.version, external: before.external };
}
