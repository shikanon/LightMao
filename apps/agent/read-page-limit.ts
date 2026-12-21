import { Type } from 'typebox';

export const invalidPageLimit = '分页参数 limit 需要正整数。可省略此字段，按返回的续读位置翻页。';

/** Opt in only for reads with a continuation cursor. A page size is a ceiling,
 * never an offset, evidence requirement or permission to fetch multiple pages.
 * Pi runs preparation before validation and archives the original call separately. */
export function readPageLimit<const N extends number>(maximum: N) {
  return {
    maximum,
    parameter: Type.Optional(Type.Integer({ minimum: 1, maximum })),
    prepareArguments(raw: unknown) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('limit' in raw)) return raw;
      const value = raw.limit;
      if (value === null || value === undefined) return raw; // SDK treats optional nulls as absent.
      const limit = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
      // Reject malformed lengths before SDK coercion can silently round them.
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError(invalidPageLimit);
      return limit > maximum ? { ...raw, limit: maximum } : raw;
    },
  };
}

export const textPageLimit = readPageLimit(4000);

export const textPageMessageLimit = textPageLimit.maximum + 800;

/** Measure the JSON that will reach the model, including escaping and any
 * wrapper. A shortened page must publish the cursor for the visible prefix. */
export function serializeReadPage<T extends { offset: number; text: string; nextOffset: number | null }>(
  page: T, wrap: (value: T) => unknown = (value) => value,
) {
  const { text, offset } = page;
  if (/^[\uDC00-\uDFFF]/u.test(text)) throw Error('请从上页返回的 nextOffset 开始读取');
  const encode = (end: number) => JSON.stringify(wrap(end === text.length
    ? page : { ...page, text: text.slice(0, end), nextOffset: offset + end }));
  let end = text.length;
  if (encode(end).length > textPageMessageLimit) {
    let lo = 0, hi = end;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (encode(mid).length <= textPageMessageLimit) lo = mid;
      else hi = mid;
    }
    end = lo;
  }
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  if (end === 0 && text.length) throw Error('无法返回完整字符，请省略 limit 或传入至少 2');
  return encode(end);
}
