import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { basename, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const projectSearchLimits = {
  outputBytes: 5800,
  matches: 8,
  snippetChars: 800,
  fileBytes: 128000,
  scanBytes: 2 * 1024 * 1024,
  files: 200,
  entries: 4096,
  depth: 16,
} as const;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const pathInput = z.string().min(1).max(400);
export const projectSearchInput = z
  .object({
    query: z
      .string()
      .min(1)
      .max(160)
      .refine((value) => !value.includes('\0')),
    path: pathInput.optional(),
    glob: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => !/[\/\\\[\]{}\u0000-\u001f\u007f]/.test(value))
      .optional(),
    cursor: z
      .object({
        path: pathInput,
        offset: z.number().int().min(0),
        fileSha256: digest,
        querySha256: digest,
      })
      .strict()
      .optional(),
  })
  .strict();
export type ProjectSearchCursor = NonNullable<z.infer<typeof projectSearchInput>['cursor']>;
type Stat = Awaited<ReturnType<typeof lstat>>;
const same = (a: Stat, b: Stat) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;
const textExtensions = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonc',
  '.csv',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.cs',
  '.gd',
  '.tscn',
  '.tres',
  '.godot',
  '.shader',
  '.gdshader',
  '.glsl',
  '.vert',
  '.frag',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.xml',
  '.svg',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.lua',
  '.py',
  '.sql',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.rs',
]);
const searchError = (message: string, code = 'PROJECT_SEARCH_INVALID'): never => {
  throw Object.assign(Error(message), { code });
};
/** Simple basename glob, bounded O(pattern*name), without compiling user regex. */
export function matchesProjectGlob(name: string, pattern: string) {
  const chars = Array.from(name),
    tokens = Array.from(pattern);
  let previous = new Uint8Array(chars.length + 1);
  previous[0] = 1;
  for (const token of tokens) {
    const next = new Uint8Array(chars.length + 1);
    if (token === '*') next[0] = previous[0];
    for (let i = 1; i <= chars.length; i++)
      next[i] =
        token === '*'
          ? Number(!!previous[i] || !!next[i - 1])
          : Number(!!previous[i - 1] && (token === '?' || token === chars[i - 1]));
    previous = next;
  }
  return !!previous[chars.length];
}
export interface ProjectSearchMatch {
  path: string;
  line: number;
  charOffset: number;
  matchLength: number;
  snippetOffset: number;
  snippetEnd: number;
  snippet: string;
  fileSha256: string;
  totalChars: number;
}
export interface ProjectSearchResult {
  protocolVersion: 'project-search-v1';
  scope: {
    path: string;
    glob?: string;
    textOnly: true;
    resumed: boolean;
    enumerationComplete: boolean;
  };
  querySha256: string;
  offsetEncoding: 'utf16-code-units';
  coverage: 'located snippets only; not whole-file reading or project verification';
  matches: ProjectSearchMatch[];
  scanned: { entries: number; files: number; bytes: number };
  skipped: Record<string, number>;
  issues: { path: string; reason: string }[];
  complete: boolean;
  truncated: boolean;
  stoppedBy: string | null;
  next: ProjectSearchCursor | null;
}
/** Runs in the existing readonly file worker. Its caller supplies the same path policy as read_file. */
export async function searchProjectContents(
  root: string,
  raw: unknown,
  policy: { path: (path: string) => Promise<string>; blocked: (name: string) => boolean },
  signal?: AbortSignal,
): Promise<ProjectSearchResult> {
  const args = projectSearchInput.parse(raw);
  signal?.throwIfAborted();
  const canonical = await policy.path('.'),
    rootBefore = await lstat(canonical);
  const directory = await policy.path(args.path || '.');
  const scopePath = relative(canonical, directory).split('\\').join('/') || '.';
  const querySha256 = sha(
    JSON.stringify({
      protocolVersion: 'project-search-v1',
      query: args.query,
      path: scopePath,
      glob: args.glob,
    }),
  );
  if (args.cursor && args.cursor.querySha256 !== querySha256)
    searchError('搜索游标不属于当前查询、目录、筛选或协议', 'SEARCH_CURSOR_STALE');
  const result: ProjectSearchResult = {
    protocolVersion: 'project-search-v1',
    scope: {
      path: scopePath,
      ...(args.glob ? { glob: args.glob } : {}),
      textOnly: true,
      resumed: !!args.cursor,
      enumerationComplete: true,
    },
    querySha256,
    offsetEncoding: 'utf16-code-units',
    coverage: 'located snippets only; not whole-file reading or project verification',
    matches: [],
    scanned: { entries: 0, files: 0, bytes: 0 },
    skipped: {},
    issues: [],
    complete: true,
    truncated: false,
    stoppedBy: null,
    next: null,
  };
  const skip = (reason: string, path?: string, incomplete = false) => {
    result.skipped[reason] = (result.skipped[reason] || 0) + 1;
    if (incomplete) {
      result.complete = false;
      result.truncated = true;
      result.stoppedBy ||= reason;
      if (path && result.issues.length < 4) result.issues.push({ path, reason });
    }
  };
  const stableRoot = async () => {
    signal?.throwIfAborted();
    if (!same(rootBefore, await lstat(canonical)))
      searchError('搜索期间项目根目录已变化，未返回旧位置', 'SEARCH_SOURCE_CHANGED');
  };
  const candidates: string[] = [];
  const directories: { path: string; stat: Stat }[] = [];
  let enumerationLimited = false;
  async function walk(path: string, depth: number) {
    signal?.throwIfAborted();
    if (depth > projectSearchLimits.depth) {
      skip('depth_limit', path, true);
      enumerationLimited = true;
      return;
    }
    const destination = await policy.path(path),
      info = await lstat(destination);
    if (info.isFile()) {
      candidates.push(path);
      return;
    }
    if (!info.isDirectory()) {
      skip('non_regular', path, true);
      return;
    }
    directories.push({ path, stat: info });
    if (result.scanned.entries >= projectSearchLimits.entries) {
      skip('entry_budget', undefined, true);
      enumerationLimited = true;
      return;
    }
    const handle = await opendir(destination, { bufferSize: 32 }),
      entries = [];
    for await (const entry of handle) {
      signal?.throwIfAborted();
      if (result.scanned.entries >= projectSearchLimits.entries) {
        skip('entry_budget', undefined, true);
        enumerationLimited = true;
        break;
      }
      result.scanned.entries++;
      entries.push(entry);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      signal?.throwIfAborted();
      const relativePath = path === '.' ? entry.name : path + '/' + entry.name;
      if (policy.blocked(entry.name)) {
        skip('protected');
        continue;
      }
      if (entry.isSymbolicLink()) {
        skip('symlink');
        continue;
      }
      if (relativePath.length > 400 || /[\\\u0000-\u001f\u007f]/.test(entry.name)) {
        skip('invalid_path', undefined, true);
        continue;
      }
      if (entry.isDirectory()) await walk(relativePath, depth + 1);
      else if (entry.isFile()) candidates.push(relativePath);
      else skip('non_regular', relativePath, true);
    }
  }
  await walk(scopePath, 0);
  candidates.sort();
  if (args.cursor && !candidates.includes(args.cursor.path))
    searchError('搜索游标文件已不存在或不在当前许可范围，先重新定位', 'SEARCH_CURSOR_STALE');
  let cursorValidated = !args.cursor;
  let last: ProjectSearchCursor | null = null;
  const checks: { path: string; stat: Stat }[] = [];
  for (const path of candidates) {
    signal?.throwIfAborted();
    if (args.cursor && path < args.cursor.path) continue;
    if (args.glob && !matchesProjectGlob(basename(path), args.glob)) {
      skip('glob_filtered');
      continue;
    }
    if (!textExtensions.has(extname(path).toLowerCase())) {
      skip('unsupported_extension');
      if (scopePath === path) skip('non_text_target', path, true);
      continue;
    }
    if (result.scanned.files >= projectSearchLimits.files) {
      skip('file_budget', undefined, true);
      result.next = last;
      break;
    }
    await stableRoot();
    let file;
    try {
      const destination = await policy.path(path),
        before = await lstat(destination);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
        skip('non_regular', path, true);
        continue;
      }
      if (before.size > projectSearchLimits.fileBytes) {
        skip('file_too_large', path, true);
        continue;
      }
      if (result.scanned.bytes + before.size > projectSearchLimits.scanBytes) {
        skip('byte_budget', undefined, true);
        result.next = last;
        break;
      }
      result.scanned.files++;
      file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!same(before, await file.stat()))
        searchError('搜索前文件已被替换', 'SEARCH_SOURCE_CHANGED');
      const buffer = Buffer.alloc(before.size + 1);
      let count = 0;
      for (;;) {
        signal?.throwIfAborted();
        const read = await file.read(buffer, count, buffer.length - count, count);
        if (!read.bytesRead) break;
        count += read.bytesRead;
        if (count > before.size)
          searchError('搜索期间文件增大，未读取超预算内容', 'SEARCH_SOURCE_CHANGED');
      }
      const bytes = buffer.subarray(0, count);
      result.scanned.bytes += bytes.length;
      if (bytes.length !== before.size || !same(before, await file.stat()))
        searchError('搜索期间文件内容变化', 'SEARCH_SOURCE_CHANGED');
      const after = await lstat(await policy.path(path));
      if (!same(before, after)) searchError('搜索期间文件路径变化', 'SEARCH_SOURCE_CHANGED');
      checks.push({ path, stat: before });
      if (bytes.includes(0)) {
        skip('binary', path, true);
        continue;
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        skip('invalid_utf8', path, true);
        continue;
      }
      const fileSha256 = sha(bytes);
      if (
        args.cursor?.path === path &&
        (args.cursor.fileSha256 !== fileSha256 || args.cursor.offset > text.length)
      )
        searchError('搜索游标对应文件已变化或偏移无效', 'SEARCH_CURSOR_STALE');
      if (args.cursor?.path === path) cursorValidated = true;
      let from = args.cursor?.path === path ? args.cursor.offset : 0;
      for (;;) {
        const index = text.indexOf(args.query, from);
        if (index < 0) break;
        let start = Math.max(0, index - 80),
          end = Math.min(text.length, index + args.query.length + 80);
        if (
          start > 0 &&
          /[\uDC00-\uDFFF]/.test(text[start]) &&
          /[\uD800-\uDBFF]/.test(text[start - 1])
        )
          start--;
        if (
          end < text.length &&
          /[\uDC00-\uDFFF]/.test(text[end]) &&
          /[\uD800-\uDBFF]/.test(text[end - 1])
        )
          end--;
        result.matches.push({
          path,
          line: text.slice(0, index).split('\n').length,
          charOffset: index,
          matchLength: args.query.length,
          snippetOffset: start,
          snippetEnd: end,
          snippet: text.slice(start, end),
          fileSha256,
          totalChars: text.length,
        });
        from = index + args.query.length;
        last = { path, offset: from, fileSha256, querySha256 };
        if (result.matches.length >= projectSearchLimits.matches) {
          result.complete = false;
          result.truncated = true;
          result.stoppedBy = 'match_limit';
          result.next = last;
          break;
        }
      }
      if (result.matches.length >= projectSearchLimits.matches) break;
      last = { path, offset: text.length, fileSha256, querySha256 };
    } catch (error) {
      if ((error as { code?: string }).code?.startsWith('SEARCH_')) throw error;
      signal?.throwIfAborted();
      skip('unreadable_or_changed', path, true);
    } finally {
      await file?.close();
    }
  }
  if (!cursorValidated) searchError('搜索游标文件不再是可验证的许可文本', 'SEARCH_CURSOR_STALE');
  for (const check of checks) {
    signal?.throwIfAborted();
    if (!same(check.stat, await lstat(await policy.path(check.path))))
      searchError('搜索结束时源码已变化，先重新定位', 'SEARCH_SOURCE_CHANGED');
  }
  for (const check of directories) {
    signal?.throwIfAborted();
    if (!same(check.stat, await lstat(await policy.path(check.path))))
      searchError('搜索期间目录已变化，先重新定位', 'SEARCH_SOURCE_CHANGED');
  }
  await stableRoot();
  // A truncated enumeration cannot offer a misleading cursor over an unknown tail.
  if (enumerationLimited) result.next = null;
  result.scope.enumerationComplete = !enumerationLimited;
  return boundProjectSearchResult(result);
}
export function boundProjectSearchResult(
  result: ProjectSearchResult,
  measure: (value: ProjectSearchResult) => number = (value) =>
    Buffer.byteLength(JSON.stringify(value)),
  limit: number = projectSearchLimits.outputBytes,
) {
  while (measure(result) > limit) {
    result.complete = false;
    result.truncated = true;
    result.stoppedBy = 'output_budget';
    if (result.issues.length) {
      result.issues.pop();
      continue;
    }
    const omitted = result.matches.pop();
    if (!omitted) searchError('搜索元数据超过有界输出，请缩小目录');
    if (result.scope.enumerationComplete)
      result.next = {
        path: omitted!.path,
        offset: omitted!.charOffset,
        fileSha256: omitted!.fileSha256,
        querySha256: result.querySha256,
      };
  }
  return result;
}
