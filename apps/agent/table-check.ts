import { createHash } from 'node:crypto';
import { z } from 'zod';
import { selectJsonSourceRange } from './json-source-selection.ts';

const column = z.string().min(1).max(100);
const spec = z
  .object({
    equals: z
      .array(
        z
          .string()
          .max(200)
          .regex(/^[^=]+=/),
      )
      .max(8)
      .default([]),
    product: z.array(column).min(1).max(4).optional(),
    groupBy: column.optional(),
    expectedRows: z.number().int().nonnegative().optional(),
    expectedMatched: z.number().int().nonnegative().optional(),
    expectedTotal: z.string().max(100).optional(),
    expectedDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

type Row = Record<string, string | { json: unknown }>;

// One strict delimited parser for both full table accounting and inexpensive
// shape checks on committed files. Never silently coerce a ragged table.
class ShapeError extends Error {
  constructor(
    readonly kind: 'quotes' | 'ragged',
    message: string,
  ) {
    super(message);
  }
}
function delimited(path: string, text: string, collectRows: boolean) {
  const separator = /\.tsv$/i.test(path) ? '\t' : ',';
  const format = separator === ',' ? 'CSV' : 'TSV';
  const rows: Row[] = [];
  let count = 0;
  let header: string[] | undefined;
  let row: string[] = [],
    cell = '',
    quoted = false,
    closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) throw new ShapeError('quotes', format + ' 引号未闭合');
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += c;
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === separator || c === '\r' || c === '\n' || c === undefined) {
      if (c === undefined && !row.length && !cell && !closed) break;
      if (row.length >= 256) throw Error(format + ' 列数超限');
      row.push(cell);
      cell = '';
      closed = false;
      if (c === separator) continue;
      if (c === '\r' && text[i + 1] === '\n') i++;
      if (!header) {
        if (new Set(row).size !== row.length || row.some((k) => !k))
          throw Error(format + ' 列名重复或为空');
        header = row;
      } else {
        if (row.length !== header.length) throw new ShapeError('ragged', format + ' 列数不一致');
        count++;
        if (collectRows) rows.push(Object.fromEntries(header.map((key, j) => [key, row[j]])));
      }
      row = [];
    } else if (closed) throw new ShapeError('quotes', format + ' 引号后存在多余字符');
    else if (c !== '"') cell += c;
    else if (cell) throw new ShapeError('quotes', format + ' 未转义引号');
    else quoted = true;
  }
  if (!header) throw Error('缺少 ' + format + ' 表头');
  return { rows, count, columns: header.length };
}

/** Diagnostics carry only row and column counts. A dialect, header or size
 * limit we cannot verify doesn't convert a successful write into a failure. */
export function tableShape(path: string, text: string) {
  if (!/\.(?:csv|tsv)$/i.test(path) || text.includes('\uFFFD')) return;
  try {
    const parsed = delimited(path, text.replace(/^\uFEFF/, ''), false);
    return { rows: parsed.count, columns: parsed.columns };
  } catch (error) {
    if (error instanceof ShapeError) return { error: error.kind };
  }
}

function jsonRows(text: string): Row[] {
  selectJsonSourceRange(text, ''); // reject duplicate keys throughout
  // Node 24 supplies the original numeric lexeme. Never round identifiers.
  const data = JSON.parse(text, (key: string, value: unknown, ctx?: { source?: string }) => {
    if (typeof value !== 'number') return value;
    if (!ctx?.source) throw Error('无法核验 JSON 数字原文');
    return ctx.source;
  });
  const rows = Array.isArray(data) ? data : [data];
  return rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('需提供 JSON 行对象');
    // Keep nested cells distinct from literal text in the digest. Arithmetic
    // and filters apply only to scalar columns.
    return Object.fromEntries(
      Object.entries(row).map(([key, v]) => {
        if (typeof v === 'string' || typeof v === 'boolean') return [key, String(v)];
        return [key, { json: v }];
      }),
    );
  });
}

// Fixed-point arithmetic, including products, with no floating point rounding.
function decimal(raw: string) {
  const m = /^(-?\d{1,32})(?:\.(\d{1,12}))?$/.exec(raw);
  if (!m) throw Error('需提供十进制数值，整数最多 32 位，小数最多 12 位');
  return { n: BigInt(m[1] + (m[2] ?? '')), scale: m[2]?.length ?? 0 };
}
function format(n: bigint, scale: number) {
  const s = (n < 0n ? -n : n).toString().padStart(scale + 1, '0');
  return (
    (n < 0n ? '-' : '') +
    (scale ? (s.slice(0, -scale) + '.' + s.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '') : s)
  );
}
function field(row: Row, key: string) {
  if (!Object.hasOwn(row, key)) throw Error('缺少核算列，请核对字段名');
  const value = row[key];
  if (typeof value !== 'string') throw Error('核算列必须为非空标量');
  return value;
}

/** Only the worker's single authorized file snapshot is consumed. This is a
 * check of explicitly selected fields/conditions, not a task acceptance. */
export function checkTable(path: string, source: string, request: unknown) {
  const p = spec.parse(request);
  const text = source.replace(/^\uFEFF/, '');
  if (text.includes('\uFFFD')) throw Error('无法核验编码，请检查 UTF-8');
  if (!/\.(json|csv|tsv)$/i.test(path)) throw Error('核算只支持 CSV、TSV 或 JSON 行数组');
  const rows = /\.(csv|tsv)$/i.test(path) ? delimited(path, text, true).rows : jsonRows(text);
  const filters = p.equals.map((s) => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]);
  const digest = createHash('sha256');
  let total = 0n,
    matched = 0;
  const sums = new Map<string, bigint>();
  const scale = (p.product?.length ?? 0) * 12;
  for (const row of rows) {
    digest.update(
      JSON.stringify(
        Object.keys(row)
          .sort()
          .map((k) => [k, row[k]]),
      ) + '\n',
    );
    const tests = filters.map(([k, v]) => field(row, k) === v);
    const key = p.groupBy ? field(row, p.groupBy) : '';
    if (!tests.every(Boolean)) continue;
    matched++;
    let amount = 1n;
    for (const k of p.product ?? []) {
      const d = decimal(field(row, k));
      amount *= d.n * 10n ** BigInt(12 - d.scale);
    }
    total += amount;
    if (p.groupBy) {
      if (key.length > 100 || (sums.size >= 40 && !sums.has(key)))
        throw Error('分组超限，请缩小范围');
      sums.set(key, (sums.get(key) ?? 0n) + amount);
    }
  }
  const hash = digest.digest('hex');
  if (p.expectedRows !== undefined && rows.length !== p.expectedRows)
    throw Error(
      '总行数与预期不符，实际 ' +
        rows.length +
        ' 行，匹配 ' +
        matched +
        ' 行。筛选数量请用 expectedMatched。',
    );
  if (p.expectedMatched !== undefined && matched !== p.expectedMatched)
    throw Error('筛选数量与预期不符，实际匹配 ' + matched + ' 行。');
  if (p.expectedDigest !== undefined && hash !== p.expectedDigest)
    throw Error('行数据摘要与预期不符');
  if (p.expectedTotal !== undefined) {
    const d = decimal(p.expectedTotal);
    if (total * 10n ** BigInt(d.scale) !== d.n * 10n ** BigInt(scale))
      throw Error('汇总值与预期不符');
  }
  const result = {
    rows: rows.length,
    matched,
    digest: hash,
    total: format(total, scale),
    ...(p.groupBy && {
      groups: Object.fromEntries([...sums].map(([k, n]) => [k, format(n, scale)])),
    }),
  };
  if (JSON.stringify(result).length > 1200) throw Error('分组结果过长，请缩小范围');
  return result;
}
