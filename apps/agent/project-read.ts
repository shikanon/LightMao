import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { projectPath, readProjectFile, maxPagedProjectTextBytes } from './project-file-access.ts';
import { maxLocatedFileBytes, scanLocatedText } from './project-large-text.ts';
import { fitSourcePage, jsonSourceLimits } from './json-source-selection.ts';
import { checkTable } from './table-check.ts';

const defaultReadFilePageChars = jsonSourceLimits.pageChars;
type PageArgs = {
  path?: string;
  offset?: number;
  limit?: number;
  line?: number;
  fileSha256?: string;
  check?: unknown;
};
export async function readTextPage(root: string, args: PageArgs) {
  if (!args.path) throw Error('需要指定文件路径');
  if (args.fileSha256 !== undefined && args.check === undefined) {
    const { path, offset = 0, limit = defaultReadFilePageChars } = args;
    if (
      !/^[a-f0-9]{64}$/.test(args.fileSha256) ||
      args.line !== undefined ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > defaultReadFilePageChars
    )
      throw Error('版本定位读取仅支持有效的 fileSha256、offset 和 limit');
    const file = await open(
      await projectPath(root, path),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > maxLocatedFileBytes)
        throw Error('定位读取仅支持 8 MiB 内的普通文件');
      const { sha256, totalChars, window, base } = await scanLocatedText(
        file,
        before.size,
        offset,
        limit,
      );
      const after = await lstat(await projectPath(root, path));
      if (
        sha256 !== args.fileSha256 ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.ctimeMs !== after.ctimeMs ||
        before.mtimeMs !== after.mtimeMs
      )
        throw Object.assign(Error('文件版本已变化，请重新搜索定位'), {
          code: 'SEARCH_SOURCE_CHANGED',
        });
      if (offset > totalChars) throw Error('文件分页范围无效');
      return fitSourcePage(
        window,
        offset - base,
        Math.min(totalChars, offset + limit) - base,
        (end) => ({
          path,
          offset,
          totalChars,
          sha256,
          nextOffset: end + base < totalChars ? end + base : null,
          text: window.slice(offset - base, end),
        }),
      );
    } finally {
      await file.close();
    }
  }
  const text = await readProjectFile(root, args.path, undefined, maxPagedProjectTextBytes);

  if (
    args.line !== undefined &&
    (!Number.isInteger(args.line) || args.line < 1 || args.offset !== undefined)
  )
    throw Error('行号无效或与偏移同时提供');
  const lineOffset =
    args.line === undefined
      ? 0
      : text
          .split('\n')
          .slice(0, args.line - 1)
          .reduce((n, line) => n + line.length + 1, 0);
  const offset = args.offset ?? lineOffset,
    // Continuations and the first page must use the same stride. Table
    // checks still reserve room for the computed report.
    limit = args.limit ?? (args.check === undefined ? defaultReadFilePageChars : 2400);
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > text.length ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > defaultReadFilePageChars
  )
    throw Error('文件分页范围无效');
  const sha256 = createHash('sha256').update(text).digest('hex');
  // Table validation needs the entire bounded source. Pin the very same
  // bytes being checked rather than using the larger located-page reader.
  if (args.fileSha256 !== undefined && args.fileSha256 !== sha256)
    throw Object.assign(Error('表格版本已变化，请重新核对当前文件'), {code:'SEARCH_SOURCE_CHANGED'});
  const check = args.check !== undefined ? checkTable(args.path, text, args.check) : undefined;
  return fitSourcePage(text, offset, Math.min(text.length, offset + limit), (end) => ({
    path: args.path,
    offset,
    totalChars: text.length,
    nextOffset: end < text.length ? end : null,
    sha256,
    text: text.slice(offset, end),
    ...(check && { check }),
  }));
}
