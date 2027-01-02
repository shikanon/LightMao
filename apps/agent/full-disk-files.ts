import { lstat, realpath } from 'node:fs/promises';
import { createProjectContextDirectory } from './project-context-directory.ts';
import { homedir } from 'node:os';
import nativePath, { basename, dirname, isAbsolute, resolve, type PlatformPath } from 'node:path';
import { FileEdits, textDigest, type FileChangeHooks } from './file-change-journal.ts';
import type { IsolatedExecutor } from './isolation.ts';
import { fitSourcePage, type JsonSourceSelection } from './json-source-selection.ts';
import type { ProjectSearchResult } from './project-search.ts';

export type ProjectFileOptions = {
  fullDisk?: boolean;
  subtask?: boolean;
  authorizeExternal?: (path: string, operation: string, signal?: AbortSignal) => Promise<void>;
};

export const fullDiskFileTools: ReadonlySet<string> = new Set([
  'read_file', 'search_project', 'list_files', 'write_file', 'edit_file', 'delete_file',
]);

type FileHost = {
  paths: PlatformPath;
  homedir(): string;
  realpath(path: string): Promise<string>;
  isDirectory(path: string): Promise<boolean>;
};
const localHost: FileHost = {
  paths: nativePath, homedir, realpath, isDirectory: async path => (await lstat(path)).isDirectory(),
};

const inside = (root: string, path: string, paths = nativePath) => {
  const name = paths.relative(root, path);
  // On Windows relative() returns an absolute path for another drive.
  return name === '..' || name.startsWith('..' + paths.sep) || paths.isAbsolute(name)
    ? undefined : name.split(paths.sep).join('/') || '.';
};

// If an alias enters the project and a second link exits it again, keep
// the project-relative spelling so the normal worker rejects that second link.
async function projectAlias(base: string, target: string, host: FileHost) {
  const { dirname, resolve, relative } = host.paths;
  for (let dir = dirname(target); dirname(dir) !== dir; dir = dirname(dir)) {
    const mapped = await host.realpath(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (mapped && inside(base, mapped, host.paths))
      return inside(base, resolve(mapped, relative(dir, target)), host.paths);
  }
}

// Preserve the final component for the worker's no-follow and ordinary-file checks.
// Only writes can have non-existent parent directories.
async function directoryFor(path: string, tool: string, host: FileHost) {
  const { dirname, resolve, relative } = host.paths;
  let dir = tool === 'list_files' || (tool === 'search_project' && await host.isDirectory(path))
    ? path : dirname(path);
  for (;;) {
    try {
      const root = await host.realpath(dir);
      return { root, absolute: resolve(root, relative(dir, path)) };
    } catch (error) {
      if (tool !== 'write_file' || (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          dirname(dir) === dir) throw error;
      dir = dirname(dir);
    }
  }
}

export type SeparateFile = {
  root: string;
  absolute: string;
  path: string;
  tool: string;
  details: { projectContextFile: true; readOnly: boolean } | { externalFile: true };
};

// Resolve aliases before choosing a worker. A path into the project, including
// an external symlink to its directory, must go through the usual project hooks.
export async function resolveFileTarget(project: string, operation: string, raw: unknown, host: FileHost = localHost,
  maxLength = 400):
  Promise<string | SeparateFile | undefined> {
  const tool = operation === 'read_file_page' || operation === 'read_file_json' ? 'read_file' : operation;
  if (!fullDiskFileTools.has(tool) || typeof raw !== 'string' || !raw) return;
  const paths = host.paths;
  // The worker accepts only slash-delimited relative names, even on Windows.
  const input = paths.sep === '\\' ? raw.replaceAll('\\', '/') : raw;
  if (paths.sep === '\\' && /^[a-z]:(?!\/)/i.test(input))
    throw Object.assign(Error('请使用包含盘符和根目录的完整路径，例如 D:\\folder\\file.txt'),
      { code: 'WINDOWS_DRIVE_RELATIVE' });
  const home = input === '~' || input.startsWith('~/');
  if (!home && !paths.isAbsolute(input) && !input.split('/').includes('..') && !input.includes('.lightmao'))
    return input === raw ? undefined : input;
  if (raw.length > maxLength || raw.includes('\0')) throw Error(`文件路径无效或超过 ${maxLength} 字符`);
  const base = await host.realpath(project);
  const target = home ? paths.resolve(host.homedir(), '.' + input.slice(1)) : paths.resolve(base, input);
  let path = inside(base, target, paths);
  if (!path) {
    const { root, absolute } = await directoryFor(target, tool, host);
    path = inside(base, absolute, paths) ?? (target !== absolute ? await projectAlias(base, target, host) : undefined);
    if (!path) return { root, absolute, path: inside(root, absolute, paths)!, tool, details: { externalFile: true } };
  }
  if (path !== '.lightmao/DESIGN.md' && path !== '.lightmao/MEMORY.md') return path;
  const root = paths.resolve(base, '.lightmao');
  const readOnly = path === '.lightmao/MEMORY.md';
  return { root, absolute: paths.resolve(base, path), path: path.slice('.lightmao/'.length), tool,
    details: { projectContextFile: true, readOnly } };
}

// A separate worker root keeps the same read limits, no-follow checks, atomic
// updates and version guards without publishing project source changes.
export function separateFileWorker(
  executor: IsolatedExecutor, canRead: boolean, hooks: FileChangeHooks | undefined,
  authorizeExternal: ProjectFileOptions['authorizeExternal'],
) {
  const versions = new Map<string, FileEdits>();
  function editsFor(root: string) {
    if (!canRead) return;
    let edits = versions.get(root);
    if (!edits) {
      // The caller performs the final authorization below, after reading the
      // pre-image. Keep version checks local and never journal separate files.
      edits = new FileEdits(root, executor, { authorize: async () => {}, record: () => {} }, 'external');
      versions.set(root, edits);
    }
    return edits;
  }
  return async (target: SeparateFile, operation: string, input: Record<string, unknown>,
    mutation: boolean, signal?: AbortSignal, id?: string) => {
    const { root, absolute, path, tool } = target;
    if (input.derive !== undefined) throw Error('派生计算需要当前项目的源文件');
    const context = 'projectContextFile' in target.details ? target.details : undefined;
    if (context && tool !== 'read_file' && (context.readOnly || !['edit_file', 'write_file'].includes(tool)))
      throw Error(context.readOnly ? '项目记忆副本只读，请通过项目记忆功能更新。' : '设计文档仅支持读取和编辑。');
    const args = { ...input, path };
    if (tool === 'search_project' && input.cursor) {
      const cursor = input.cursor as { path?: string };
      const name = typeof cursor.path === 'string' && isAbsolute(cursor.path) && inside(root, cursor.path);
      if (!name) throw Error('搜索游标不属于当前目录');
      Object.assign(args, { cursor: { ...cursor, path: name } });
    }
    const authorize = async () => {
      if (authorizeExternal) await authorizeExternal(absolute, tool, signal);
      else if (mutation) await hooks?.authorize([absolute], tool, signal);
      signal?.throwIfAborted();
    };
    const stat = () => lstat(root, { bigint: true });
    const before = await stat().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || !context || tool !== 'write_file' || input.expectedSha256) throw error;
      await authorize();
      if (await realpath(dirname(root)) !== dirname(root)) throw Error('项目目录已变化');
      createProjectContextDirectory(dirname(root));
      return stat();
    });
    const check = async () => {
      await authorize();
      const after = await stat();
      if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino ||
          await realpath(root) !== root) throw Error('文件所在目录已变化，请重新确认路径');
    };
    await check();
    const edits = mutation || tool === 'read_file' ? editsFor(root) : undefined;
    let committed: ((id: string) => void) | undefined;
    const value = await executor.file<Record<string, unknown>>(root, mutation, operation, args, signal,
      mutation ? async () => {
        const guard = await edits?.prepareSingle(operation, args, signal);
        if (!edits && hooks && operation === 'write_file' && !input.expectedSha256)
          Object.assign(args, { createOnly: true });
        await check();
        committed = guard?.committed;
        return guard?.expectedVersion;
      } : undefined, undefined, context ? undefined : 'external');
    if (id) committed?.(id);
    if (tool === 'write_file' && dirname(absolute) !== root && typeof input.content === 'string') {
      // A newly created parent will become the narrower root on the next call.
      editsFor(dirname(absolute))?.noteRead(basename(absolute), textDigest(input.content)!);
    }
    if (tool === 'read_file') {
      if (typeof value.sha256 === 'string') edits?.noteRead(path, value.sha256);
      const { text, offset, jsonSelection } = value as {
        text: string; offset: number; jsonSelection?: JsonSourceSelection;
      };
      // The expanded path must still fit the exact-page envelope.
      return fitSourcePage(text, 0, text.length, end => ({
        ...value, path: absolute, text: text.slice(0, end),
        ...(context && { readOnly: context.readOnly }),
        ...(end < text.length && { nextOffset: offset + end, ...(jsonSelection && {
          jsonSelection: { ...jsonSelection, nextValueOffset: jsonSelection.valueOffset + end },
        }) }),
      }));
    }
    if (tool === 'search_project') {
      const data = value as unknown as ProjectSearchResult;
      data.scope.path = absolute;
      for (const row of [...data.matches, ...data.issues, ...(data.next ? [data.next] : [])])
        row.path = resolve(root, row.path);
      if (data.alsoFoundIn) data.alsoFoundIn = data.alsoFoundIn.map(name => resolve(root, name));
      return data;
    }
    if (Array.isArray(value)) return value;
    return { ...value, path: absolute };
  };
}
