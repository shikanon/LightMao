// Independent original-reply audit. Builtins only: no product/helper imports,
// provider effects or semantic acceptance. Every original occurrence remains.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const extractionReplyProtocol = 'lightmao-required-rule-extraction-reply-v2';
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => JSON.stringify(key) + ':' + canonical(child)).join(',') + '}' : JSON.stringify(value);
const hash = (value: any) => createHash('sha256').update(canonical(value)).digest('hex');
const keys = (value: any, expected: string[]) => {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
};
const array = (value: any, max: number, min = 0): any[] => {
  assert(Array.isArray(value) && value.length >= min && value.length <= max);
  return value;
};
const unique = (values: any[]) => assert.equal(new Set(values.map(value => JSON.stringify(value))).size, values.length);
const choice = (value: any, values: string[]) => { assert(values.includes(value)); return value; };
const note = (value: any, trim = false): string => {
  assert.equal(typeof value, 'string');
  const full = trim ? value.trim() : value;
  assert(full.trim().length > 0 && full.length <= 1600);
  return full;
};
const position = (value: any, max: number): number => {
  assert(Number.isSafeInteger(value) && value >= 0 && value < max); return value;
};
function unitResolver(packet: any) {
  array(packet.units, 2048, 1); unique(packet.units.map((unit: any) => unit.id));
  const registry = packet.units.map((unit: any, index: number) => ({ id: unit.id, key: 'u' + (index + 1) }));
  return (value: any): string => {
    assert(typeof value === 'string' && value.length > 0 && value.length <= 64);
    const matches = registry.filter((unit: any) => unit.id === value || unit.key === value);
    assert.equal(matches.length, 1); return matches[0].id;
  };
}

export function auditExtractionReplyDescriptor(value: any, packet: any) {
  keys(value, ['protocol', 'sourcePacketSha256', 'unitCount']);
  unitResolver(packet);
  assert.deepEqual(value, {
    protocol: extractionReplyProtocol, sourcePacketSha256: hash(packet), unitCount: packet.units.length,
  });
}

/** Full expansion validates declared types, dictionary use and uniqueness
 * separately. Reading a dictionary for validation is not actual reply use. */
export function auditCompleteExtractionTable(value: any, packet: any) {
  keys(value, ['protocol', 'status', 'summary', 'texts', 'textSets', 'unitSets', 'rules', 'unitReview', 'openQuestions']);
  assert.equal(value.protocol, extractionReplyProtocol);
  choice(value.status, ['extracted', 'partial']);
  const resolve = unitResolver(packet);
  array(value.texts, 8192).forEach(item => note(item)); unique(value.texts);
  array(value.textSets, 8192); array(value.unitSets, 8192);
  const usedTexts = new Set<number>(), usedTextSets = new Set<number>(), usedUnitSets = new Set<number>();
  const text = (item: any, record = true): string => {
    if (typeof item === 'string') return note(item);
    const index = position(item, value.texts.length);
    if (record) usedTexts.add(index);
    return value.texts[index];
  };
  const texts = (items: any, record = true) => array(items, 16).map(item => text(item, record));
  const units = (items: any) => { const ids = array(items, 96, 1).map(resolve); unique(ids); return ids; };
  unique(value.textSets.map((items: any) => texts(items, false)));
  unique(value.unitSets.map(units));
  const textSet = (item: any) => {
    if (Array.isArray(item)) return texts(item);
    const index = position(item, value.textSets.length); usedTextSets.add(index); return texts(value.textSets[index]);
  };
  const unitSet = (item: any) => {
    if (Array.isArray(item)) return units(item);
    const index = position(item, value.unitSets.length); usedUnitSets.add(index); return units(value.unitSets[index]);
  };
  const rules = array(value.rules, 128).map(row => {
    array(row, 11, 11);
    const initialConditions = textSet(row[3]), visibleEffects = textSet(row[6]);
    array(initialConditions, 12, 1); array(visibleEffects, 12, 1);
    const lifecycle = array(row[9], 6, 1).map(item =>
      choice(item, ['entry', 'input', 'stage-transition', 'terminal', 'restart', 'ongoing']));
    unique(lifecycle);
    return {
      unitIds: unitSet(row[0]), classification: choice(row[1], ['observed', 'constraint', 'uncertain']),
      title: text(row[2]), initialConditions, inputIntent: text(row[4]), expectedTransition: text(row[5]), visibleEffects,
      audio: { obligation: choice(row[7], ['required-signal', 'explicitly-not-required', 'unknown']), expectation: text(row[8]) },
      lifecycle, uncertainties: textSet(row[10]),
    };
  });
  const unitReview = array(value.unitReview, 2048, 1).map(row => {
    array(row, 4, 4);
    const ruleIndices = array(row[2], 128).map(item => position(item, 128)); unique(ruleIndices);
    return { unitId: resolve(row[0]), disposition: choice(row[1], ['rules', 'outside-rule-scope', 'unknown']),
      ruleIndices, reason: text(row[3]) };
  });
  const openQuestions = array(value.openQuestions, 128).map(row => {
    array(row, 3, 3);
    return { unitIds: unitSet(row[0]), question: text(row[1]), nextObservation: text(row[2]) };
  });
  const summary = text(value.summary);
  assert.equal(usedTexts.size, value.texts.length); assert.equal(usedTextSets.size, value.textSets.length);
  assert.equal(usedUnitSets.size, value.unitSets.length);
  return { status: value.status, summary, rules, unitReview, openQuestions };
}

/** Independently reconstruct normalized semantics, canonical v1 rule IDs and
 * parser-specific interpretation from the complete saved HTTP response. */
export function auditRequiredRuleExtractionOriginal(
  raw: { httpStatus: number; responseText: string }, packet: any,
  parserVersion: 'required-rule-parser-v1' | 'required-rule-parser-v2',
) {
  assert(['required-rule-parser-v1', 'required-rule-parser-v2'].includes(parserVersion));
  assert(Number.isInteger(raw.httpStatus) && raw.httpStatus >= 200 && raw.httpStatus < 300);
  assert(Buffer.byteLength(raw.responseText) <= 1_000_000);
  const envelope = JSON.parse(raw.responseText);
  const response = array(envelope.choices, 1, 1)[0];
  assert.equal(response.finish_reason, 'stop'); assert.equal(response.message.role, 'assistant');
  const content = response.message.content;
  assert(typeof content === 'string' && content.length > 0 && content.length <= 256000);
  assert(response.message.tool_calls === undefined || response.message.tool_calls === null ||
    Array.isArray(response.message.tool_calls) && response.message.tool_calls.length === 0);
  assert(response.message.function_call === undefined || response.message.function_call === null);
  assert(!/<\/?[|｜]*DSML(?:[|｜]+\s*|\s+)(?:calls?|invoke|parameter)\b|<\/?(?:tool_call|function_calls)\b/iu.test(content));
  const original = JSON.parse(content);
  const expanded = parserVersion === 'required-rule-parser-v2' && original?.protocol === extractionReplyProtocol
    ? auditCompleteExtractionTable(original, packet) : original;
  keys(expanded, ['status', 'summary', 'rules', 'unitReview', 'openQuestions']);
  const status = choice(expanded.status, ['extracted', 'partial']), summary = note(expanded.summary, true);
  const resolve = unitResolver(packet);
  const units = (values: any) => {
    const ids = array(values, 96, 1).map(resolve).sort(); unique(ids); return ids;
  };
  const rules = array(expanded.rules, 128).map(row => {
    keys(row, ['unitIds', 'classification', 'title', 'initialConditions', 'inputIntent', 'expectedTransition',
      'visibleEffects', 'audio', 'lifecycle', 'uncertainties']);
    keys(row.audio, ['obligation', 'expectation']);
    const unitIds = units(row.unitIds), sources = unitIds.map(id => packet.units.find((unit: any) => unit.id === id));
    const classification = choice(row.classification, ['observed', 'constraint', 'uncertain']);
    if (classification === 'observed') assert(sources.some(unit => unit.kind === 'reference-observation'));
    if (classification === 'constraint') assert(sources.some(unit => unit.kind === 'user-requirement'));
    const obligation = choice(row.audio.obligation, ['required-signal', 'explicitly-not-required', 'unknown']);
    if (obligation === 'required-signal') assert(sources.some(unit =>
      unit.kind === 'user-requirement' || unit.kind === 'reference-observation' && unit.span?.modality === 'audio'));
    if (obligation === 'explicitly-not-required') assert(sources.some(unit => unit.kind === 'user-requirement'));
    const lifecycle = array(row.lifecycle, 6, 1).map(item =>
      choice(item, ['entry', 'input', 'stage-transition', 'terminal', 'restart', 'ongoing']));
    unique(lifecycle);
    return { unitIds, classification, title: note(row.title, true),
      initialConditions: array(row.initialConditions, 12, 1).map(item => note(item, true)),
      inputIntent: note(row.inputIntent, true), expectedTransition: note(row.expectedTransition, true),
      visibleEffects: array(row.visibleEffects, 12, 1).map(item => note(item, true)),
      audio: { obligation, expectation: note(row.audio.expectation, true) }, lifecycle,
      uncertainties: array(row.uncertainties, 16).map(item => note(item, true)) };
  });
  const unitReview = array(expanded.unitReview, 2048, 1).map(row => {
    keys(row, ['unitId', 'disposition', 'ruleIndices', 'reason']);
    const ruleIndices = array(row.ruleIndices, 128).map(item => position(item, 128)); unique(ruleIndices);
    return { unitId: resolve(row.unitId), disposition: choice(row.disposition, ['rules', 'outside-rule-scope', 'unknown']),
      ruleIndices, reason: note(row.reason, true) };
  });
  assert.equal(unitReview.length, packet.units.length); unique(unitReview.map(row => row.unitId));
  assert(packet.units.every((unit: any) => unitReview.some(row => row.unitId === unit.id)));
  for (const row of unitReview) {
    const actual = rules.flatMap((rule, index) => rule.unitIds.includes(row.unitId) ? [index] : []);
    assert.deepEqual([...row.ruleIndices].sort((a, b) => a - b), actual);
    assert.equal(row.disposition === 'rules', actual.length > 0);
  }
  const openQuestions = array(expanded.openQuestions, 128).map(row => {
    keys(row, ['unitIds', 'question', 'nextObservation']);
    return { unitIds: units(row.unitIds), question: note(row.question, true), nextObservation: note(row.nextObservation, true) };
  });
  assert(unitReview.filter(row => row.disposition === 'unknown').every(row =>
    openQuestions.some(question => question.unitIds.includes(row.unitId))));
  const partial = packet.gaps.length > 0 || openQuestions.length > 0 || unitReview.some(row => row.disposition === 'unknown') ||
    rules.some(rule => rule.classification === 'uncertain' || rule.uncertainties.length > 0 || rule.audio.obligation === 'unknown');
  if (status === 'extracted') assert(!partial);
  const normalized = rules.map(rule => {
    const refs = new Map<string, any>();
    for (const id of rule.unitIds) for (const ref of packet.units.find((unit: any) => unit.id === id).sourceRefs)
      refs.set(`${ref.kind}:${ref.id}:${ref.sha256}`, ref);
    return { ...rule, id: hash({ protocol: 'required-rule-parser-v1', rule }), sourceRefs: [...refs.values()] };
  });
  unique(normalized.map(rule => rule.id));
  return { status, summary, rules: normalized, unitReview, openQuestions, parserVersion,
    sourcePacketSha256: hash(packet), requiredRuleCompleteness: 'not-certified',
    wholeGameVerified: false, grantsAcceptance: false, grantsPermissions: false };
}
