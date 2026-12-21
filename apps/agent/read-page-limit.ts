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
