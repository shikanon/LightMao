import { boundedUnifiedDiff } from '../../../../packages/shared/bounded-unified-diff';
import type { TextChange } from '../../../../packages/shared/file-changes';

// Bound the rendered DOM, keeping the entire patch available via page cursors.
const pageSize = 160;
interface Cursor {
  offset: number;
  old: number;
  next: number;
}
export type FileDiff = ReturnType<typeof fileDiff>;

function step(diff: string, cursor: Cursor) {
  const kind = diff[cursor.offset];
  const end = diff.indexOf('\n', cursor.offset);
  if (kind === '@') {
    const numbers = /^@@ -(\d+),\d+ \+(\d+),\d+ @@$/.exec(diff.slice(cursor.offset, end));
    if (numbers) {
      cursor.old = Number(numbers[1]);
      cursor.next = Number(numbers[2]);
    }
  }
  if (kind === '-' || kind === ' ') cursor.old++;
  if (kind === '+' || kind === ' ') cursor.next++;
  cursor.offset = end < 0 ? diff.length : end + 1;
  return kind;
}

export function fileDiff({ path, before, after }: TextChange) {
  // Use a neutral path for the two unused headers. The view renders the path
  // independently, so it can never be interpreted as additional diff lines.
  const diff = boundedUnifiedDiff(
    {
      path: 'file',
      beforeSha256: before === null ? null : 'present',
      afterSha256: after === null ? null : 'present',
    },
    before ?? '',
    after ?? '',
  );
  const pages: Cursor[] = [];
  const cursor = { offset: diff.indexOf('\n@@ ') + 1, old: 0, next: 0 };
  let added = 0,
    removed = 0,
    count = 0;
  while (cursor.offset < diff.length && (before || after)) {
    if (count++ % pageSize === 0) pages.push({ ...cursor });
    const kind = step(diff, cursor);
    if (kind === '-') removed++;
    if (kind === '+') added++;
  }
  return {
    path,
    added,
    removed,
    pages,
    diff,
    label: before === null ? '新增' : after === null ? '删除' : '修改',
    undo: before === null ? '删除' : after === null ? '恢复' : '还原',
  };
}

export function diffRows({ pages, diff }: FileDiff, page: number) {
  if (!pages[page]) return [];
  const cursor = { ...pages[page] };
  const end = pages[page + 1]?.offset ?? diff.length;
  const rows = [];
  while (cursor.offset < end) {
    const { offset, old, next } = cursor;
    const kind = step(diff, cursor);
    const line = diff.slice(offset, cursor.offset - 1);
    rows.push({
      kind,
      old: kind === '-' || kind === ' ' ? old : null,
      next: kind === '+' || kind === ' ' ? next : null,
      text: kind === '@' ? line : kind === '\\' ? '文件末尾没有换行' : line.slice(1),
    });
  }
  return rows;
}
