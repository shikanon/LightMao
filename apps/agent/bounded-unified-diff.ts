/** Limits apply only to alignment computation, never to the retained patch or an Agent run. */
export const UNIFIED_DIFF_LIMITS = {
  indexedLines: 100000,
  alignmentWork: 1000000,
  exactGapCells: 65536,
  depth: 64,
  context: 3,
} as const;

interface DiffFile {
  path: string;
  beforeSha256: string | null;
  afterSha256: string | null;
}
type Kind = ' ' | '-' | '+';
interface Part {
  kind: Kind;
  a: number;
  b: number;
  count: number;
}
const range = (start: number, count: number) => `${count ? start + 1 : start},${count}`;
const line = (kind: Kind, value: string) =>
  kind + value + (value.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
const headers = (file: DiffFile) =>
  `--- ${file.beforeSha256 ? 'a/' + file.path : '/dev/null'}\n+++ ${file.afterSha256 ? 'b/' + file.path : '/dev/null'}\n`;

/** Stop indexing very many tiny lines. The fallback still emits every original byte in O(n). */
function lines(text: string): string[] | undefined {
  const result: string[] = [];
  for (let from = 0; from < text.length;) {
    if (result.length >= UNIFIED_DIFF_LIMITS.indexedLines) return;
    const newline = text.indexOf('\n', from);
    const end = newline < 0 ? text.length : newline + 1;
    result.push(text.slice(from, end));
    from = end;
  }
  return result;
}
function replacement(file: DiffFile, before: string, after: string) {
  let oldLines = 0,
    newLines = 0,
    body = '';
  for (const value of before.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    oldLines++;
    body += line('-', value[0]);
  }
  for (const value of after.matchAll(/[^\n]*\n|[^\n]+$/gu)) {
    newLines++;
    body += line('+', value[0]);
  }
  return headers(file) + `@@ -${range(0, oldLines)} +${range(0, newLines)} @@\n` + body;
}

/** Deterministic patience anchors with small exact gaps. Hard gaps fall back to
 * complete replacement, not a truncated or guessed alignment. Multiple hunks
 * keep distant changes' old/new sides together instead of a file-sized deletion
 * prefix. The returned body, including any fallback, remains a complete patch. */
export function boundedUnifiedDiff(file: DiffFile, before: string, after: string): string {
  if (before === after)
    return file.beforeSha256 === file.afterSha256 ? '' : replacement(file, before, after);
  const a = lines(before),
    b = lines(after);
  if (!a || !b) return replacement(file, before, after);
  let work = UNIFIED_DIFF_LIMITS.alignmentWork;
  const spend = (amount = 1) => {
    if (amount > work) return false;
    work -= amount;
    return true;
  };
  const parts: Part[] = [];
  const append = (kind: Kind, ai: number, bi: number, count: number) => {
    if (!count) return;
    const last = parts.at(-1);
    if (
      last?.kind === kind &&
      last.a + (kind === '+' ? 0 : last.count) === ai &&
      last.b + (kind === '-' ? 0 : last.count) === bi
    )
      last.count += count;
    else parts.push({ kind, a: ai, b: bi, count });
  };
  const replace = (a0: number, a1: number, b0: number, b1: number) => {
    append('-', a0, b0, a1 - a0);
    append('+', a1, b0, b1 - b0);
  };
  const align = (a0: number, a1: number, b0: number, b1: number, depth: number) => {
    if (!spend(a1 - a0 + b1 - b0) || depth >= UNIFIED_DIFF_LIMITS.depth) {
      replace(a0, a1, b0, b1);
      return;
    }
    const startA = a0,
      startB = b0;
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) {
      a0++;
      b0++;
    }
    append(' ', startA, startB, a0 - startA);
    const endA = a1,
      endB = b1;
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) {
      a1--;
      b1--;
    }
    const middle = () => {
      if (a0 === a1 || b0 === b1) return replace(a0, a1, b0, b1);
      if (!spend(a1 - a0 + b1 - b0)) return replace(a0, a1, b0, b1);
      const left = new Map<string, number>();
      const right = new Map<string, number>();
      for (let i = a0; i < a1; i++) left.set(a[i], left.has(a[i]) ? -1 : i);
      for (let i = b0; i < b1; i++) right.set(b[i], right.has(b[i]) ? -1 : i);
      const candidates: { a: number; b: number; previous: number }[] = [],
        tails: number[] = [];
      for (let i = a0; i < a1; i++) {
        const j = right.get(a[i]);
        if (left.get(a[i]) !== i || j === undefined || j < 0) continue;
        let low = 0,
          high = tails.length;
        while (low < high) {
          if (!spend()) return replace(a0, a1, b0, b1);
          const mid = (low + high) >>> 1;
          if (candidates[tails[mid]].b < j) low = mid + 1;
          else high = mid;
        }
        const index = candidates.push({ a: i, b: j, previous: low ? tails[low - 1] : -1 }) - 1;
        tails[low] = index;
      }
      if (tails.length) {
        const anchors: { a: number; b: number }[] = [];
        for (let at = tails.at(-1)!; at >= 0; at = candidates[at].previous)
          anchors.push(candidates[at]);
        anchors.reverse();
        let ai = a0,
          bi = b0;
        for (const anchor of anchors) {
          align(ai, anchor.a, bi, anchor.b, depth + 1);
          append(' ', anchor.a, anchor.b, 1);
          ai = anchor.a + 1;
          bi = anchor.b + 1;
        }
        return align(ai, a1, bi, b1, depth + 1);
      }
      const n = a1 - a0,
        m = b1 - b0,
        cells = (n + 1) * (m + 1);
      if (cells > UNIFIED_DIFF_LIMITS.exactGapCells || !spend(cells))
        return replace(a0, a1, b0, b1);
      const width = m + 1,
        table = new Uint32Array(cells);
      for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
          table[i * width + j] =
            a[a0 + i] === b[b0 + j]
              ? table[(i + 1) * width + j + 1] + 1
              : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      let i = 0,
        j = 0;
      while (i < n || j < m) {
        if (i < n && j < m && a[a0 + i] === b[b0 + j]) {
          append(' ', a0 + i++, b0 + j++, 1);
        } else if (i < n && (j === m || table[(i + 1) * width + j] >= table[i * width + j + 1])) {
          append('-', a0 + i++, b0 + j, 1);
        } else append('+', a0 + i, b0 + j++, 1);
      }
    };
    middle();
    append(' ', a1, b1, endA - a1);
    // The paired suffix must have identical length on both sides.
    if (endA - a1 !== endB - b1) throw Error('Invalid diff suffix');
  };
  align(0, a.length, 0, b.length, 0);

  const rows: { kind: Kind; text: string; a: number; b: number }[] = [];
  for (const part of parts)
    for (let i = 0; i < part.count; i++)
      rows.push({
        kind: part.kind,
        text: part.kind === '+' ? b[part.b + i] : a[part.a + i],
        a: part.a + (part.kind === '+' ? 0 : i),
        b: part.b + (part.kind === '-' ? 0 : i),
      });
  const changes = rows.flatMap((row, i) => (row.kind === ' ' ? [] : [i]));
  let result = headers(file);
  for (let i = 0; i < changes.length;) {
    const first = changes[i];
    let last = first;
    while (++i < changes.length && changes[i] - last <= UNIFIED_DIFF_LIMITS.context * 2 + 1)
      last = changes[i];
    const start = Math.max(0, first - UNIFIED_DIFF_LIMITS.context),
      end = Math.min(rows.length, last + UNIFIED_DIFF_LIMITS.context + 1),
      hunk = rows.slice(start, end),
      oldCount = hunk.filter((row) => row.kind !== '+').length,
      newCount = hunk.filter((row) => row.kind !== '-').length;
    result += `@@ -${range(rows[start].a, oldCount)} +${range(rows[start].b, newCount)} @@\n`;
    for (const row of hunk) result += line(row.kind, row.text);
  }
  return result;
}
