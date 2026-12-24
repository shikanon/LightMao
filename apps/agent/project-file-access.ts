import { constants } from 'node:fs';
import { lstat, realpath, readdir, open, mkdir } from 'node:fs/promises';
import { relative, resolve, join, sep, isAbsolute } from 'node:path';
import { recordWorkerDirectoryMutation } from './source-mutation.ts';
import {
  PROJECT_DIRECTORY_MISSING,
  projectPathPartBlocked as blocked,
  type MissingDirectoryObservation,
  observedDirectoryPath,
} from './missing-directory-observation.ts';

export const maxProjectTextBytes = 128_000;
export const maxPagedProjectTextBytes = 512 * 1024;
export const denied = (message: string): never => {
  throw Object.assign(new Error(message), { statusCode: 403, code: 'PROJECT_PATH_FORBIDDEN' });
};
export async function projectPath(root: string, path: string, create = false) {
  if (!path || isAbsolute(path) || path.includes('\0') || path.includes('\\'))
    denied('只允许项目内的相对路径');
  const parts = path.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..' || blocked(p))) denied('路径超出许可范围');
  if (
    process.platform === 'win32' &&
    parts.some(
      (part) =>
        /[<>:"|?*\u0000-\u001f]|[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?: *\.|$)/i.test(part),
    )
  )
    denied('不允许 Windows 设备名、数据流或歧义路径');
  const canonical = await realpath(root);
  const destination = resolve(canonical, ...parts);
  const rel = relative(canonical, destination);
  if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) denied('路径超出项目目录');
  let cursor = canonical;
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]);
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink()) denied('不允许访问符号链接');
      if (process.platform === 'win32') {
        if (stat.isFile() && stat.nlink !== 1) denied('不允许访问硬链接');
        // A short DOS alias must never bypass the hidden/credential name policy.
        if (relative(cursor, await realpath(cursor))) denied('不允许使用路径别名');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!create) throw error;
      if (i < parts.length - 1) {
        await mkdir(cursor, { mode: 0o700 });
        recordWorkerDirectoryMutation(canonical, parts.slice(0, i + 1).join('/'));
      }
    }
  }
  return destination;
}
export async function listFiles(root: string, path = '.', signal?: AbortSignal) {
  signal?.throwIfAborted();
  // A lost project root is not an observation about a requested subdirectory.
  const canonical = await realpath(root);
  try {
    const dir = await projectPath(canonical, path);
    const entries = await readdir(dir, { withFileTypes: true });
    signal?.throwIfAborted();
    return entries
      .filter((e) => !blocked(e.name) && !e.isSymbolicLink())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      .map((e) => ({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' }));
  } catch (error) {
    signal?.throwIfAborted();
    const observed = observedDirectoryPath(path);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !observed) throw error;
    // Do not classify disappearance/replacement of the root as a missing child.
    if ((await realpath(root).catch(() => undefined)) !== canonical) throw error;
    if (!(await lstat(canonical)).isDirectory()) throw error;
    signal?.throwIfAborted();
    const directoryObservation: MissingDirectoryObservation = {
      protocol: 'project-directory-observation-v1',
      path: observed,
      status: 'missing',
    };
    throw Object.assign(new Error(`项目目录尚不存在：${observed}`), {
      code: PROJECT_DIRECTORY_MISSING,
      directoryObservation,
    });
  }
}
export async function readProjectFile(
  root: string,
  path: string,
  signal?: AbortSignal,
  maxBytes = maxProjectTextBytes,
  strictText = false,
) {
  signal?.throwIfAborted();
  const destination = await projectPath(root, path);
  const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) denied('只允许访问普通文件，不允许硬链接');
    if (stat.size > maxBytes)
      throw Object.assign(
        new Error(
          maxBytes === maxPagedProjectTextBytes
            ? '常规分页仅支持 512 KiB 内的文件。更大文本请用 search_project 搜索，再传入 fileSha256 和 offset 定位读取'
            : '只允许读取 128 KB 以内的普通文件',
        ),
        { code: 'FILE_TOO_LARGE' },
      );
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (
      offset !== bytes.length ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw Error('读取期间文件变化，请按当前版本重新读取');
    const text = bytes.toString('utf8');
    if (strictText && (text.includes('\0') || !Buffer.from(text).equals(bytes)))
      throw Object.assign(Error('只能修改有效的 UTF-8 文本文件'), { code: 'NOT_TEXT' });
    return text;
  } finally {
    await file.close();
  }
}
