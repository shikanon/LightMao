import { z } from 'zod';
import type { PlaytestCondition } from '../../packages/shared/types.ts';

// Numeric segments are canonical JSON array indices (or numeric own keys in
// dictionaries), not expressions, selectors, entity IDs or negative offsets.
export const playtestFieldPattern =
  '^[A-Za-z_]\\w*(\\.(?:[A-Za-z_]\\w*|0|[1-9][0-9]*)){0,5}$(?![\\s\\S])';
const fieldPattern = new RegExp(playtestFieldPattern);
export const isPlaytestField = (field: string) => typeof field === 'string' && fieldPattern.test(field) &&
  !field.split('.').some((key) => ['__proto__', 'prototype', 'constructor'].includes(key));

/** Data comparisons over an observed game contract only; never expressions or selectors. */
export const playtestCondition = z
  .object({
    field: z
      .string()
      .regex(fieldPattern)
      .refine(
        (field) =>
          !field.split('.').some((key) => ['__proto__', 'prototype', 'constructor'].includes(key)),
        '状态字段不能读取原型链',
      ),
    op: z.enum(['eq', 'ne', 'gte', 'lte', 'truthy']),
    value: z.union([z.string().max(300), z.number(), z.boolean(), z.null()]).optional(),
  })
  .strict();

export function playtestConditionValue(state: Record<string, unknown> | undefined, field: string) {
  // Direct/persisted callers must obey the same path semantics as new requests.
  if (!isPlaytestField(field)) return;
  let actual: unknown = state;
  for (const key of field.split('.'))
    actual =
      actual && typeof actual === 'object' && Object.hasOwn(actual, key)
        ? (actual as Record<string, unknown>)[key]
        : undefined;
  return actual;
}

export function playtestConditionMatches(
  condition: PlaytestCondition,
  state: Record<string, unknown> | undefined,
) {
  const actual = playtestConditionValue(state, condition.field);
  return condition.op === 'truthy'
    ? !!actual
    : condition.op === 'eq'
      ? actual !== undefined && actual === condition.value
      : condition.op === 'ne'
        ? actual !== undefined && actual !== condition.value
        : typeof actual === 'number' &&
          Number.isFinite(actual) &&
          typeof condition.value === 'number' &&
          (condition.op === 'gte' ? actual >= condition.value : actual <= condition.value);
}
