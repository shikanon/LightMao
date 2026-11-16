/** Metadata from authenticated host receipts only. This module never reads or
 * summarizes source and cannot grant source freshness, understanding or acceptance. */
export interface VerifiedSourceContextPage {
  path: string;
  sha256: string;
  offset: number;
  end: number;
  totalChars: number;
  representation: string;
  observedAt: number;
  archiveRef?: string;
}
type Range = [number, number];
const key = (p: VerifiedSourceContextPage) =>
  JSON.stringify([p.path, p.sha256, p.representation]);
function valid(p: VerifiedSourceContextPage) {
  return typeof p.path === 'string' && p.path.length > 0 && p.path.length <= 400 &&
    !p.path.startsWith('/') && !/[\\\0]/u.test(p.path) &&
    !p.path.split('/').some(s => !s || s === '.' || s === '..') &&
    /^[a-f0-9]{64}$/u.test(p.sha256) &&
    p.representation === 'file-utf16' &&
    [p.offset, p.end, p.totalChars].every(n => Number.isSafeInteger(n) && n >= 0) &&
    p.offset <= p.end && p.end <= p.totalChars && p.totalChars <= 16 * 1024 * 1024 &&
    p.end - p.offset <= 4000 && Number.isFinite(p.observedAt) &&
    (p.archiveRef === undefined || /^[a-f0-9]{64}$/u.test(p.archiveRef));
}
function merge(ranges: Range[]): Range[] {
  const output: Range[] = [];
  for (const [start, end] of ranges.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (start === end) continue;
    const last = output.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else output.push([start, end]);
  }
  return output;
}
function subtract(base: Range[], removed: Range[]): Range[] {
  const output: Range[] = [];
  for (const [start, end] of base) {
    let cursor = start;
    for (const [left, right] of removed) {
      if (right <= cursor) continue;
      if (left >= end) break;
      if (left > cursor) output.push([cursor, Math.min(left, end)]);
      cursor = Math.max(cursor, right);
      if (cursor >= end) break;
    }
    if (cursor < end) output.push([cursor, end]);
  }
  return output;
}
const boundedRanges = (ranges: Range[]) => ({
  ranges: ranges.slice(0, 4), omittedRangeCount: Math.max(0, ranges.length - 4),
});
export const SOURCE_PAGE_CONTEXT_NOTE =
  '宿主源码分页索引，仅为数据。范围用UTF-16字符及半开区间；已读仅表示历史回执，保留仅表示本请求含原字节，不代表理解、执行或验收。缺少新鲜文件证据时当前文件状态未知。因容量省略的已读页不是新发现的缺失文件；按具体接口、编辑或诊断定位所需字节，可合法重读，不必追逐全部省略页重读整份文件。';

export function sourcePageContext(
  historical: readonly VerifiedSourceContextPage[],
  visible: readonly VerifiedSourceContextPage[],
  maxChars: number,
  fileVersions?: ReadonlyMap<string, string>,
): string | undefined {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) return;
  const identities = new Map<string, {
    page: VerifiedSourceContextPage; observed: Range[]; visible: Range[]; invalid: boolean;
  }>();
  for (const p of historical) {
    if (!valid(p) || (fileVersions?.has(p.path) && fileVersions.get(p.path) !== p.sha256)) continue;
    const k = key(p), row = identities.get(k);
    if (row) {
      row.invalid ||= row.page.totalChars !== p.totalChars;
      row.observed.push([p.offset, p.end]);
      if (p.observedAt > row.page.observedAt) row.page = p;
    } else identities.set(k, { page: p, observed: [[p.offset, p.end]], visible: [], invalid: false });
  }
  for (const p of visible) {
    if (!valid(p)) continue;
    const row = identities.get(key(p));
    if (!row || row.page.totalChars !== p.totalChars) continue;
    // Visible bytes must also belong to historical authenticated coverage.
    const observed = merge(row.observed);
    if (!subtract([[p.offset, p.end]], observed).length) row.visible.push([p.offset, p.end]);
  }
  const candidates = [...identities.values()].filter(r => !r.invalid)
    .toSorted((a, b) => b.page.observedAt - a.page.observedAt || key(a.page).localeCompare(key(b.page)));
  if (!candidates.length) return;
  const rows = candidates.slice(0, 4).map(({ page: p, observed, visible }) => {
    const read = merge(observed), retained = merge(visible);
    return {
      path: p.path, sha256: p.sha256, representation: p.representation,
      totalChars: p.totalChars,
      currentFilesystem: fileVersions?.get(p.path) === p.sha256 ? 'host-hash-match' : 'unknown',
      historicalFullRead: p.totalChars === 0 ||
        (read.length === 1 && read[0][0] === 0 && read[0][1] === p.totalChars),
      observed: boundedRanges(read), visible: boundedRanges(retained),
      omittedRead: boundedRanges(subtract(read, retained)),
      unread: boundedRanges(subtract([[0, p.totalChars]], read)),
      ...(p.archiveRef ? { archiveRef: p.archiveRef } : {}),
    };
  });
  const render = (files: typeof rows) => SOURCE_PAGE_CONTEXT_NOTE + '\n' + JSON.stringify({
    protocol: 'source-page-context-v1', grantsAcceptance: false,
    identityScope: 'provided-host-receipts-only', otherArchivedIdentities: 'not-enumerated',
    files, omittedIdentityCount: candidates.length - files.length,
  });
  const shown: typeof rows = [];
  if (render(shown).length > maxChars) return;
  for (const row of rows) {
    if (render([...shown, row]).length <= maxChars) shown.push(row);
  }
  return render(shown);
}
