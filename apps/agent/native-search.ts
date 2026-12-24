import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { projectPath } from './project-file-access.ts';
import { directoryInput, directoryPage } from './project-directory.ts';
import { matchesProjectPath } from './project-glob.ts';
import { projectPathPartBlocked as blocked } from './missing-directory-observation.ts';
import {
  projectSearchInput,
  projectSearchLimits,
  searchProjectContents,
  type NativeScan,
  type SearchReuse,
} from './project-search.ts';
import type { IsolatedExecutor } from './isolation.ts';

// No PATH lookup or tool-selected executable. Windows' Node permission
// runner cannot grant a native process an equivalent filesystem boundary.
export function nativeSearchPath() {
  if (process.platform === 'win32' || process.env.LIGHTMAO_NATIVE_SEARCH === '0') return;
  const dir = resolve(import.meta.dirname, '../../dist/runtime/search');
  if (existsSync(join(dir, 'lightmao-search')) && existsSync(join(dir, 'fd'))) return dir;
}

const messages: Record<string, string> = {
  SEARCH_SOURCE_CHANGED: '文件在搜索期间发生变化，请重新定位。',
  SEARCH_CURSOR_STALE: '文件版本或偏移已失效，请从第一页重新搜索。',
  SEARCH_PATTERN_INVALID: '请使用非空 Rust 正则，命中长度限 400 字符，不支持环视和反向引用。',
  SEARCH_AST_INVALID: '无效的结构模式，请指定单一语言的 glob 和完整代码表达式，不能组合 flags。',
  SEARCH_AST_TOO_LONG: '匹配的语法节点超过 400 字符，请缩小模式或搜索具体调用。',
};

export async function nativeProjectSearch(
  executor: IsolatedExecutor,
  dir: string,
  root: string,
  raw: unknown,
  signal?: AbortSignal,
  reuse?: SearchReuse,
) {
  const args = projectSearchInput.parse(raw);
  if (args.mode === 'symbol') return;
  const path = (p: string) => projectPath(root, p);
  // Keep large, targeted reads on the bounded streaming implementation.
  if (args.path && args.mode !== 'ast') {
    const info = await lstat(await path(args.path));
    if (info.isFile() && info.size > projectSearchLimits.fileBytes) return;
  }
  const nativeScan: NativeScan = async (input) => {
    const reply = await executor.runJSON<Awaited<ReturnType<NativeScan>> | { error: string }>(
      join(dir, 'lightmao-search'),
      [],
      { root, writable: false },
      input,
      signal,
    );
    if ('error' in reply)
      throw Object.assign(Error(messages[reply.error] ?? '项目检索参数无效'), {
        code: reply.error,
      });
    return reply;
  };
  return searchProjectContents(root, args, { path, blocked, nativeScan }, signal, reuse);
}

export async function nativeFindFiles(
  executor: IsolatedExecutor,
  dir: string,
  root: string,
  raw: unknown,
  signal?: AbortSignal,
) {
  const args = directoryInput.parse(raw);
  if (!args.query && !args.glob) return;
  let base: string;
  try {
    base = await projectPath(root, args.path);
  } catch (error) {
    // The Node worker emits a typed missing-directory observation.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const before = await lstat(base);
  if (!before.isDirectory()) throw Error('文件查找需要目录路径');
  // fd sees only constant options. No shell, --exec, config, or implicit
  // .gitignore. Never pass user paths as executable arguments.
  const data = await executor.runFileDiscovery(join(dir, 'fd'), base, signal);
  const files = new TextDecoder('utf-8', { fatal: true }).decode(data).split('\0');
  if (files.pop() !== '') throw Error('文件列表未正常结束');
  let partial = files.length > 50000;
  const names: string[] = [];
  for (const name of files) {
    const parts = name.split('/');
    if (!name || parts.some((part) => !part || blocked(part))) continue;
    if (name.length > 400 || parts.length > 25 || /[\\\u0000-\u001f\u007f]/.test(name)) {
      partial = true;
      continue;
    }
    if (!args.glob || matchesProjectPath(name, args.glob)) names.push(name);
  }
  names.sort();
  let ranked = names;
  if (args.query && names.length) {
    const indices = await executor.runJSON<number[]>(
      join(dir, 'lightmao-search'),
      [],
      { root: base, writable: false },
      { mode: 'rank', query: args.query, paths: names },
      signal,
    );
    if (!Array.isArray(indices) || indices.some((i) => !Number.isSafeInteger(i) || !names[i]))
      throw Error('模糊查找返回无效位置');
    ranked = indices.map((i) => names[i]);
  }
  const after = await lstat(await projectPath(root, args.path));
  if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeMs !== after.ctimeMs)
    throw Object.assign(Error('查找期间目录发生变化'), { code: 'DIRECTORY_CURSOR_STALE' });
  return directoryPage(
    args,
    ranked.map((name) => ({ name, type: 'file' })),
    partial,
  );
}
