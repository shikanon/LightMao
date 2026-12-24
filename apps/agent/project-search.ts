import type { locateProjectSymbols } from './project-symbols.ts';
import { matchesProjectPath, validProjectGlob } from './project-glob.ts';
import { compileProjectPattern, locateMatches } from './project-match.ts';
import { scanLocatedText, maxLocatedFileBytes } from './project-large-text.ts';
import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { basename, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const projectSearchLimits = {
  outputBytes: 5800,
  matches: 8,
  snippetChars: 800,
  fileBytes: 1024 * 1024,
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
      .refine((value) => !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value)),
    path: pathInput.optional(),
    mode: z.enum(['files', 'count', 'content', 'symbol', 'ast']).optional(),
    flags: z
      .string()
      .regex(/^[riw]{1,3}$/)
      .optional(),
    context: z.number().int().min(0).max(5).optional(),
    glob: z.string().min(1).max(80).refine(validProjectGlob).optional(),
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
type Stat = Pick<Awaited<ReturnType<typeof lstat>>, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>;
const stamp = ({ dev, ino, size, mtimeMs, ctimeMs }: Stat): Stat => ({
  dev,
  ino,
  size,
  mtimeMs,
  ctimeMs,
});

// Host-side only, one short-lived inventory per tool set. Never store source
// or results. File identity and content are always checked inside the worker.
export interface SearchInventory {
  root: string;
  scope: string;
  created: number;
  candidates: string[];
  directories: { path: string; stat: Stat }[];
  entries: number;
  skipped: Record<string, number>;
}
export interface SearchReuse {
  inventory?: SearchInventory;
}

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
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.swift',
  '.scala',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.php',
  '.rb',
  '.vue',
  '.svelte',
  '.astro',
  '.dart',
  '.m',
  '.mm',
  '.r',
  '.ps1',
  '.bat',
  '.cmd',
  '.less',
  '.sass',
  '.pyi',
  '.cc',
  '.cxx',
  '.zig',
  '.ex',
  '.exs',
  '.erl',
  '.hs',
  '.proto',
  '.graphql',
  '.mdx',
  '.tsv',
  '.ndjson',
  '.jsonl',
  '.properties',
  '.gradle',
  '.cmake',
  '.tex',
  '.wgsl',
  '.pl',
  '.jl',
  '.clj',
  '.hlsl',
]);
const searchError = (message: string, code = 'PROJECT_SEARCH_INVALID'): never => {
  throw Object.assign(Error(message), { code });
};
export { matchesProjectGlob } from './project-glob.ts';

export interface ProjectSearchMatch {
  path: string;
  line: number;
  charOffset: number;
  matchLength: number;
  role?: 'declaration' | 'call' | 'reference';
  caller?: string;
  count?: number;
  lowerBound?: boolean;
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
    mode?: 'files' | 'count' | 'content' | 'symbol' | 'ast';
    flags?: string;
    context?: number;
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
  alsoFoundIn?: string[];
  blockedVersion?: string;
  scanVersion?: string;
  guidance?: string;
  issues: { path: string; reason: string }[];
  complete: boolean;
  truncated: boolean;
  stoppedBy: string | null;
  next: ProjectSearchCursor | null;
}
export type NativeScan = (
  input: { paths: string[] } & Omit<z.infer<typeof projectSearchInput>, 'path' | 'glob'>,
) => Promise<{
  matches: ProjectSearchMatch[];
  also: string[];
  skipped: Record<string, number>;
  issues: ProjectSearchResult['issues'];
  files: number;
  bytes: number;
  version: string;
  blocked: string | null;
  next: Omit<ProjectSearchCursor, 'querySha256'> | null;
  stop: string | null;
}>;

// Both backends use the same inventory, path checks, cursors and result budget.

export async function searchProjectContents(
  root: string,
  raw: unknown,
  policy: {
    path: (path: string) => Promise<string>;
    blocked: (name: string) => boolean;
    symbols?: typeof locateProjectSymbols;
    nativeScan?: NativeScan;
  },
  signal?: AbortSignal,
  reuse?: SearchReuse,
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
      mode: args.mode,
      flags: args.flags,
      context: args.context,
    }),
  );
  if (args.cursor && args.cursor.querySha256 !== querySha256)
    searchError('搜索游标不属于当前查询、目录、筛选或协议', 'SEARCH_CURSOR_STALE');
  const result: ProjectSearchResult = {
    protocolVersion: 'project-search-v1',
    scope: {
      path: scopePath,
      ...(args.glob ? { glob: args.glob } : {}),
      mode: args.mode,
      flags: args.flags,
      context: args.context,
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
  const nativeScan = policy.nativeScan;
  const entryLimit = nativeScan ? 65536 : projectSearchLimits.entries;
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
    directories.push({ path, stat: stamp(info) });
    if (result.scanned.entries >= entryLimit) {
      skip('entry_budget', undefined, true);
      enumerationLimited = true;
      return;
    }
    const handle = await opendir(destination, { bufferSize: 32 }),
      entries = [];
    for await (const entry of handle) {
      signal?.throwIfAborted();
      if (result.scanned.entries >= entryLimit) {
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
  if (
    args.mode === 'symbol' &&
    (args.flags ||
      !policy.symbols ||
      !/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(scopePath) ||
      !(await lstat(directory)).isFile())
  )
    searchError('symbol 需要单个 JS/TS 文件路径和标识符，不接受 flags');
  if (args.mode === 'ast' && (!nativeScan || args.flags))
    searchError(
      !nativeScan ? '当前平台未安装结构搜索；请使用文字搜索。' : 'ast 模式不能同时使用 flags',
      !nativeScan ? 'SEARCH_AST_UNAVAILABLE' : 'SEARCH_AST_INVALID',
    );
  const re = nativeScan ? undefined : compileProjectPattern(args.query, args.flags);
  const grouped = args.mode === 'files' || args.mode === 'count';
  try {
    const previous = reuse?.inventory;
    async function validInventory(prior: SearchInventory) {
      if (
        prior.root !== canonical ||
        prior.scope !== scopePath ||
        Date.now() - prior.created > 15000
      )
        return false;
      for (const entry of prior.directories) {
        signal?.throwIfAborted();
        try {
          if (!same(entry.stat, await lstat(await policy.path(entry.path)))) return false;
        } catch {
          return false;
        }
      }
      return true;
    }
    if (previous && (await validInventory(previous))) {
      candidates.push(...previous.candidates);
      directories.push(...previous.directories);
      result.scanned.entries = previous.entries;
      result.skipped = { ...previous.skipped };
    } else {
      await walk(scopePath, 0);
      candidates.sort();
      if (reuse) {
        const snapshot = {
          root: canonical,
          scope: scopePath,
          created: Date.now(),
          candidates,
          directories,
          entries: result.scanned.entries,
          skipped: { ...result.skipped },
        };
        reuse.inventory =
          directories.length &&
          result.complete &&
          Buffer.byteLength(JSON.stringify(snapshot)) <= (nativeScan ? 4 * 1024 * 1024 : 64 * 1024)
            ? snapshot
            : undefined;
      }
    }
    if (args.cursor && !candidates.includes(args.cursor.path))
      searchError('搜索游标文件已不存在或不在当前许可范围，先重新定位', 'SEARCH_CURSOR_STALE');
    let cursorValidated = !args.cursor;
    let last: ProjectSearchCursor | null = null;
    let previewFiles = 0;
    const checks: { path: string; stat: Stat }[] = [];
    const versions = createHash('sha256');
    const nativePaths: string[] = [];
    for (const path of candidates) {
      signal?.throwIfAborted();
      if (args.cursor && path < args.cursor.path) continue;
      if (
        args.glob &&
        !matchesProjectPath(
          scopePath === '.' || scopePath === path ? path : path.slice(scopePath.length + 1),
          args.glob,
        )
      ) {
        skip('glob_filtered');
        continue;
      }
      if (
        !textExtensions.has(extname(path).toLowerCase()) &&
        !/^(Dockerfile|Makefile|GNUmakefile|Jenkinsfile|Vagrantfile|Gemfile|Rakefile)$/i.test(
          basename(path),
        )
      ) {
        skip('unsupported_extension');
        if (scopePath === path) {
          const info = await lstat(await policy.path(path));
          result.blockedVersion = sha(JSON.stringify(stamp(info)));
          result.guidance = '不支持此扩展名，请核对类型，已知为小型文本时可用 read_file。';
          skip('non_text_target', path, true);
        }
        continue;
      }
      if (nativeScan) {
        nativePaths.push(path);
        continue;
      }
      if (result.matches.length >= projectSearchLimits.matches && ++previewFiles > 16) break;
      if (result.scanned.files >= projectSearchLimits.files) {
        skip('file_budget', undefined, true);
        result.next ??= last;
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
        const large = before.size > projectSearchLimits.fileBytes;
        if (
          large &&
          (scopePath !== path || before.size > maxLocatedFileBytes || re || args.mode === 'symbol')
        ) {
          if (scopePath === path)
            result.blockedVersion = sha(
              JSON.stringify([
                path,
                before.dev,
                before.ino,
                before.size,
                before.mtimeMs,
                before.ctimeMs,
              ]),
            );
          result.guidance =
            scopePath !== path
              ? '指定单个文件可字面搜索至 8 MiB'
              : before.size > maxLocatedFileBytes
                ? '文件超过 8 MiB 上限，停止换词，请拆分源文件'
                : '超过 1 MiB 的文件请用无 flags 的字面搜索';
          skip('file_too_large', path, true);
          continue;
        }
        if (!large && result.scanned.bytes + before.size > projectSearchLimits.scanBytes) {
          skip('byte_budget', undefined, true);
          result.next ??= last;
          break;
        }
        result.scanned.files++;
        file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
        if (!same(before, await file.stat()))
          searchError('搜索前文件已被替换', 'SEARCH_SOURCE_CHANGED');
        const from = args.cursor?.path === path ? args.cursor.offset : 0;
        const preview = result.matches.length >= projectSearchLimits.matches;
        const limit = grouped || preview ? 1 : projectSearchLimits.matches - result.matches.length;
        if (large) {
          const data = await scanLocatedText(file, before.size, from, limit, args.query, signal);
          if (data.count)
            result.guidance = '大文件只展示命中本身。使用 fileSha256 与 offset 读取附近的原文。';
          result.scanned.bytes += before.size;
          versions.update(JSON.stringify([path, data.sha256]));
          if (!same(before, await file.stat()))
            searchError('搜索期间文件内容变化', 'SEARCH_SOURCE_CHANGED');
          checks.push({ path, stat: before });
          if (args.cursor && (args.cursor.fileSha256 !== data.sha256 || from > data.totalChars))
            searchError('文件已变化，请重新定位', 'SEARCH_CURSOR_STALE');
          cursorValidated = true;
          for (const { index, line } of data.hits)
            result.matches.push({
              path,
              line,
              charOffset: index,
              matchLength: args.query.length,
              snippetOffset: index,
              snippetEnd: index + args.query.length,
              snippet: args.query,
              fileSha256: data.sha256,
              totalChars: data.totalChars,
              ...(args.mode === 'count' && { count: data.count }),
            });
          if (!grouped && data.count > limit) {
            result.complete = false;
            result.truncated = true;
            result.stoppedBy = 'match_limit';
            result.next = {
              path,
              offset: data.hits.at(-1)!.index + args.query.length,
              fileSha256: data.sha256,
              querySha256,
            };
          }
          continue;
        }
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
        if (scopePath === path && bytes.includes(0)) result.blockedVersion = sha(bytes);
        if (bytes.includes(0)) {
          skip('binary', path, true);
          continue;
        }
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          if (scopePath === path) result.blockedVersion = sha(bytes);
          skip('invalid_utf8', path, true);
          continue;
        }
        const fileSha256 = sha(bytes);
        versions.update(JSON.stringify([path, fileSha256]));
        if (
          args.cursor?.path === path &&
          (args.cursor.fileSha256 !== fileSha256 || args.cursor.offset > text.length)
        )
          searchError('搜索游标对应文件已变化或偏移无效', 'SEARCH_CURSOR_STALE');
        if (args.cursor?.path === path) cursorValidated = true;
        const found =
          args.mode === 'symbol'
            ? policy.symbols!(path, text, from, args.query, limit)
            : locateMatches(text, bytes, from, args.query, re, limit, args.mode === 'count');
        if (preview) {
          if (found.hits.length) (result.alsoFoundIn ??= []).push(path);
          if (result.alsoFoundIn?.length === 8) break;
          continue;
        }
        for (const hit of found.hits) {
          const { index, length, line } = hit;
          const endMatch = index + length;
          let start = Math.max(0, index - 80),
            end = Math.min(text.length, endMatch + 80);
          if (args.context !== undefined) {
            start = index;
            end = endMatch;
            for (let i = 0; i <= args.context; i++) {
              if (start > 0)
                start = Math.max(index - 180, text.lastIndexOf('\n', start - (i ? 2 : 1)) + 1);
              if (end < text.length) {
                const newline = text.indexOf('\n', end);
                end = Math.min(endMatch + 180, newline < 0 ? text.length : newline + 1);
              }
            }
          }
          if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
          if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end--;
          result.matches.push({
            path,
            line,
            charOffset: index,
            matchLength: length,
            snippetOffset: start,
            ...('role' in hit && { role: hit.role, caller: hit.caller }),
            snippetEnd: end,
            snippet: text.slice(start, end),
            fileSha256,
            totalChars: text.length,
            ...(args.mode === 'count' && {
              count: found.count,
              ...(found.lowerBound && { lowerBound: true }),
            }),
          });
        }
        if (result.matches.length >= projectSearchLimits.matches) {
          result.complete = false;
          result.truncated = true;
          result.stoppedBy = 'match_limit';
          const hit = found.hits.at(-1)!;
          result.next = {
            path,
            offset: grouped ? text.length : hit.index + hit.length,
            fileSha256,
            querySha256,
          };
          if (grouped || args.mode || args.cursor || scopePath === path) break;
          // A first-page preview never moves the content cursor past any hits.
          continue;
        }
        last = { path, offset: text.length, fileSha256, querySha256 };
      } catch (error) {
        if ((error as { code?: string }).code?.startsWith('SEARCH_')) throw error;
        signal?.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        skip(
          code === 'NOT_TEXT'
            ? 'binary'
            : code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
              ? 'invalid_utf8'
              : 'unreadable_or_changed',
          path,
          true,
        );
      } finally {
        await file?.close();
      }
    }
    if (nativeScan) {
      if (args.cursor && nativePaths[0] !== args.cursor.path)
        searchError('游标文件已失效，请重新定位', 'SEARCH_CURSOR_STALE');
      const { query, mode, flags, context, cursor } = args;
      const page = await nativeScan({ paths: nativePaths, query, mode, flags, context, cursor });
      result.matches = page.matches;
      if (page.also.length) result.alsoFoundIn = page.also;
      Object.assign(result.skipped, page.skipped);
      result.scanned.files = page.files;
      result.scanned.bytes = page.bytes;
      result.issues.push(...page.issues.slice(0, 4 - result.issues.length));
      result.stoppedBy ??= page.stop ?? page.issues[0]?.reason ?? null;
      if (page.stop || page.issues.length) {
        result.complete = false;
        result.truncated = true;
      }
      if (page.next) result.next = { ...page.next, querySha256 };
      if (page.blocked && scopePath === nativePaths[0]) result.blockedVersion = page.blocked;
      if (page.files && !page.matches.length) result.scanVersion = page.version;
      if (page.skipped.file_too_large) result.guidance = '指定单个文件可字面搜索至 8 MiB。';
      if (page.skipped.unsupported_language)
        result.guidance = '结构搜索请指定单一语言的 glob，如 **/*.ts。';
      cursorValidated = true;
    }
    if (nativeScan && directories.length === 0) await policy.path(scopePath);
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
    if (!nativeScan && result.scanned.files && !result.matches.length)
      result.scanVersion = versions.digest('hex');
    if (!result.scanned.files && result.skipped.unsupported_extension && result.complete) {
      result.complete = false;
      result.truncated = true;
      result.stoppedBy = 'unsupported_extension';
    }
    if (!result.complete && !result.next)
      result.guidance ??= '未覆盖全部目标，检查 skipped 和 issues 并缩小范围，不要重复换词。';
    return boundProjectSearchResult(result);
  } finally {
    re?.free();
  }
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
    if (
      result.alsoFoundIn?.length &&
      (result.matches.length <= 1 || result.alsoFoundIn.length > 2)
    ) {
      result.alsoFoundIn.pop();
      continue;
    }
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
