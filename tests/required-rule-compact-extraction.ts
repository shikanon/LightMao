import assert from 'node:assert/strict';
import type { RequiredRule, RequiredRuleInventory } from '../apps/agent/game-required-rule-protocol.ts';
import type { RequiredRuleSourcePacket } from '../apps/agent/game-required-rule-source.ts';
import type { AuthoredRuleReplyRepresentation } from './required-rule-compact-reply.ts';

type PlainExtraction = Pick<RequiredRuleInventory, 'status' | 'summary' | 'unitReview' | 'openQuestions'> & {
  rules: Array<Omit<RequiredRule, 'id' | 'sourceRefs'>>;
};

/** Deterministic HTTP test author, separate from the product decoder. Every
 * row and full value comes from the retained authored plaintext. */
export function compactAuthoredRuleExtractionReply(
  packet: RequiredRuleSourcePacket, original: PlainExtraction,
  representation: AuthoredRuleReplyRepresentation = 'dictionary',
) {
  const registry = packet.units.map((unit, index) => ({ key: 'u' + (index + 1), id: unit.id }));
  const key = (id: string) => {
    const matches = registry.filter(unit => unit.id === id);
    assert.equal(matches.length, 1);
    return matches[0].key;
  };
  const counts = {
    text: new Map<string, number>(), textSet: new Map<string, number>(), unitSet: new Map<string, number>(),
  };
  const count = (values: Map<string, number>, value: string) => values.set(value, (values.get(value) ?? 0) + 1);
  const countText = (value: string) => count(counts.text, value);
  const countTexts = (values: string[]) => {
    count(counts.textSet, JSON.stringify(values)); values.forEach(countText);
  };
  const countUnits = (values: string[]) => count(counts.unitSet, JSON.stringify(values));
  countText(original.summary);
  for (const rule of original.rules) {
    countUnits(rule.unitIds); countText(rule.title); countTexts(rule.initialConditions);
    countText(rule.inputIntent); countText(rule.expectedTransition); countTexts(rule.visibleEffects);
    countText(rule.audio.expectation); countTexts(rule.uncertainties);
  }
  for (const row of original.unitReview) countText(row.reason);
  for (const row of original.openQuestions) {
    countUnits(row.unitIds); countText(row.question); countText(row.nextObservation);
  }
  const shared = (values: Map<string, number>, value: string) =>
    representation === 'dictionary' || representation === 'mixed' && (values.get(value) ?? 0) > 1;
  const texts: string[] = [], textSets: Array<Array<string | number>> = [], unitSets: string[][] = [];
  const textPositions = new Map<string, number>(), textSetPositions = new Map<string, number>();
  const unitSetPositions = new Map<string, number>();
  const text = (value: string): string | number => {
    if (!shared(counts.text, value)) return value;
    let index = textPositions.get(value);
    if (index === undefined) {
      index = texts.length; textPositions.set(value, index); texts.push(value);
    }
    return index;
  };
  const textSet = (values: string[]): Array<string | number> | number => {
    const literal = JSON.stringify(values);
    if (!shared(counts.textSet, literal)) return values.map(text);
    let index = textSetPositions.get(literal);
    if (index === undefined) {
      index = textSets.length; textSetPositions.set(literal, index); textSets.push(values.map(text));
    }
    return index;
  };
  const unitSet = (values: string[]): string[] | number => {
    const literal = JSON.stringify(values);
    if (!shared(counts.unitSet, literal)) return values.map(key);
    let index = unitSetPositions.get(literal);
    if (index === undefined) {
      index = unitSets.length; unitSetPositions.set(literal, index); unitSets.push(values.map(key));
    }
    return index;
  };
  return {
    protocol: 'lightmao-required-rule-extraction-reply-v2',
    status: original.status, summary: text(original.summary), texts, textSets, unitSets,
    rules: original.rules.map(rule => [
      unitSet(rule.unitIds), rule.classification, text(rule.title), textSet(rule.initialConditions),
      text(rule.inputIntent), text(rule.expectedTransition), textSet(rule.visibleEffects),
      rule.audio.obligation, text(rule.audio.expectation), [...rule.lifecycle], textSet(rule.uncertainties),
    ]),
    unitReview: original.unitReview.map(row => [key(row.unitId), row.disposition, [...row.ruleIndices], text(row.reason)]),
    openQuestions: original.openQuestions.map(row => [unitSet(row.unitIds), text(row.question), text(row.nextObservation)]),
  };
}
