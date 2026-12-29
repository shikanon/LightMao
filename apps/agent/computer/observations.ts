import { randomUUID } from 'node:crypto';
import { ComputerError } from './target.ts';

// Run-local immutable text only. Never hold a target, action token, URL, pixels
// or a renderer handle here. A saved page is not evidence of a fresh read.
export class ObservationCache<T> {
  private entries = new Map<string, { value: T; query?: string; size: number; expiry: number }>();
  clear() {
    this.entries.clear();
  }
  save(value: T, size: number, query?: string) {
    const snapshotId = randomUUID();
    this.entries.set(snapshotId, { value, query, size, expiry: Date.now() + 5 * 60_000 });
    // Keep the latest observation readable even when it alone fills the budget.
    let used = 0;
    for (const [id, entry] of [...this.entries].reverse()) {
      used += entry.size;
      if (id !== snapshotId && (entry.expiry <= Date.now() || used > 4_000_000)) this.entries.delete(id);
    }
    while (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
    return snapshotId;
  }
  read(id: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.expiry <= Date.now()) {
      this.entries.delete(id);
      throw new ComputerError('观察快照已失效，请去掉 snapshotId 和 page，重新读取当前界面。', 'SNAPSHOT_EXPIRED');
    }
    return entry;
  }
}

export function observationCoverage(scope: string, reasons: string[], count: number, page: number) {
  return {
    page,
    nextPage: page + 1 < count ? page + 1 : null,
    pages: count,
    truncated: reasons.length > 0 || count > 1,
    coverage: scope,
    sourceTruncated: reasons.length > 0,
    ...(reasons.length > 0 && { sourceLimitReached: true, sourceTruncationReasons: reasons }),
  };
}

// A single line can span dozens of pages. With a filter, expose context around
// each match instead of requiring the reader to page past a long prefix.
export function matchingLine(line: string, query: string, budget: number) {
  const lower = line.toLowerCase();
  let hit = lower.indexOf(query);
  if (hit < 0) return '';
  if (line.length <= budget) return line;
  const radius = Math.min(96, Math.floor((budget - query.length) / 2));
  const parts: string[] = [];
  for (;;) {
    let start = Math.max(0, hit - radius);
    let end = Math.min(line.length, hit + query.length + radius);
    if (start && /[\uDC00-\uDFFF]/.test(line[start])) start--;
    if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end++;
    parts.push((start ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : ''));
    if (end >= line.length) break;
    hit = lower.indexOf(query, end - query.length + 1);
    if (hit < 0) break;
  }
  return parts.join('\n');
}
