import assert from 'node:assert/strict';
import type { RequiredRuleReviewSnapshot } from '../apps/agent/game-required-rule-review.ts';

/** An authored transport representation, not rule inference. Kept separate
 * from the product decoder and from the builtin-only original auditor. */
export type AuthoredRuleReplyRepresentation = 'dictionary' | 'inline' | 'mixed';
export function compactAuthoredRuleReply(snapshot: RequiredRuleReviewSnapshot, original: any,
  representation: AuthoredRuleReplyRepresentation = 'dictionary') {
  const texts: string[] = [], evidenceSets: string[][] = [];
  const text = (value: string, inline = representation === 'inline'): string | number => {
    if (inline) return value;
    let index = texts.indexOf(value);
    if (index < 0) { index = texts.length; texts.push(value); }
    return index;
  };
  const evidence = (value: string[], inline = representation === 'inline'): string[] | number => {
    if (inline) return value.slice();
    let index = evidenceSets.findIndex(row => JSON.stringify(row) === JSON.stringify(value));
    if (index < 0) { index = evidenceSets.length; evidenceSets.push(value.slice()); }
    return index;
  };
  const rules = original.rules.map((row: any, rowIndex: number) => {
    const index = snapshot.inventory.inventory!.rules.findIndex(rule => rule.id === row.ruleId);
    assert(index >= 0);
    return [index + 1, row.status, ...['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle']
      .map((key, fieldIndex) => text(row[key], representation === 'inline' ||
        representation === 'mixed' && (rowIndex + fieldIndex) % 2 === 0)),
    evidence(row.evidenceIds, representation === 'inline' || representation === 'mixed' && rowIndex % 2 === 0),
    row.uncertainty.map((value: string) => text(value))];
  });
  const groups = new Map<string, number[]>(), unknowns: any[] = [];
  for (const [index, row] of original.unknowns.entries()) {
    if (row.disposition !== 'unresolved' || representation === 'inline' ||
      representation === 'mixed' && index % 2 === 0) {
      unknowns.push([row.key, row.disposition, text(row.reason, representation !== 'dictionary')]); continue;
    }
    const keys = groups.get(row.reason) ?? []; keys.push(Number(row.key.slice(1)));
    groups.set(row.reason, keys);
  }
  for (const [reason, keys] of groups) {
    keys.sort((a, b) => a - b);
    const ranges: number[][] = [];
    for (const key of keys) {
      const last = ranges.at(-1);
      if (last && last[1] + 1 === key) last[1] = key;
      else ranges.push([key, key]);
    }
    unknowns.push([ranges, 'unresolved', text(reason)]);
  }
  return { protocol: 'lightmao-required-rule-review-reply-v2', summary: text(original.summary),
    texts, evidenceSets, rules, unknowns };
}
