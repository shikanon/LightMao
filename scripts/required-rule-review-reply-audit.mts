// Builtin-only reply decoder for physical-original audits. Never imports the
// product parser/representation, test author, SDK or executable game source.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => JSON.stringify(key) + ':' + canonical(child)).join(',') + '}' : JSON.stringify(value);
export function auditReplyDescriptor(parts: any[], snapshot: any) {
  const descriptor = JSON.parse(parts[0].text).reply;
  assert.deepEqual(descriptor, { protocol: 'lightmao-required-rule-review-reply-v2',
    snapshotSha256: sha(canonical(snapshot)),
    rules: snapshot.inventory.inventory.rules.map((rule: any, index: number) => ({ key: index + 1, ruleId: rule.id })),
    unknownCount: snapshot.unknownRegistry.length });
}
export function auditCompleteRuleReply(value: any, snapshot: any) {
  if (value.protocol !== 'lightmao-required-rule-review-reply-v2') return value;
  assert.deepEqual(Object.keys(value).sort(), ['protocol', 'summary', 'texts', 'evidenceSets', 'rules', 'unknowns'].sort());
  assert(value.texts.every((v: any) => typeof v === 'string' && v.trim().length && v.length <= 1600));
  assert.equal(new Set(value.texts).size, value.texts.length);
  assert.equal(new Set(value.evidenceSets.map((row: any) => JSON.stringify(row))).size, value.evidenceSets.length);
  const seenText = new Set<number>(), seenEvidence = new Set<number>();
  const text = (reference: any) => {
    if (typeof reference === 'string') { assert(reference.trim().length); return reference; }
    assert(Number.isSafeInteger(reference) && reference >= 0 && reference < value.texts.length);
    seenText.add(reference); return value.texts[reference];
  };
  const evidence = (reference: any) => {
    let result = reference;
    if (!Array.isArray(reference)) {
      assert(Number.isSafeInteger(reference) && reference >= 0 && reference < value.evidenceSets.length);
      seenEvidence.add(reference); result = value.evidenceSets[reference];
    }
    assert(Array.isArray(result) && result.length <= 4096);
    assert.equal(new Set(result).size, result.length);
    for (const key of result) assert(snapshot.evidenceRegistry.some((row: any) => row.key === key));
    return result;
  };
  const rules = value.rules.map((row: any) => {
    assert(Array.isArray(row) && row.length === 10);
    const key = row[0]; assert(Number.isSafeInteger(key) && key >= 1 && key <= snapshot.inventory.inventory.rules.length);
    assert(['supported', 'contradicted', 'unknown', 'uncovered'].includes(row[1]));
    const result = { ruleId: snapshot.inventory.inventory.rules[key - 1].id, status: row[1],
      ...Object.fromEntries(['initialConditions', 'input', 'transition', 'visible', 'audio', 'lifecycle']
        .map((key, index) => [key, text(row[index + 2])])),
      evidenceIds: evidence(row[8]), uncertainty: row[9].map(text) };
    return result;
  });
  assert.deepEqual(rules.map((row: any) => row.ruleId).sort(),
    snapshot.inventory.inventory.rules.map((row: any) => row.id).sort());
  const unknowns = new Map<string, any>();
  for (const row of value.unknowns) {
    assert(Array.isArray(row) && row.length === 3);
    assert(['unresolved', 'outside-bounded-rule-scope'].includes(row[1]));
    const reason = text(row[2]);
    const add = (key: string) => {
      assert(snapshot.unknownRegistry.some((row: any) => row.key === key) && !unknowns.has(key));
      unknowns.set(key, { key, disposition: row[1], reason });
    };
    if (typeof row[0] === 'string') add(row[0]);
    else {
      assert.equal(row[1], 'unresolved'); assert(Array.isArray(row[0]) && row[0].length > 0);
      let previous = 0;
      for (const pair of row[0]) {
        assert(Array.isArray(pair) && pair.length === 2);
        const [start, end] = pair;
        assert(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
          start > previous && end >= start && end <= snapshot.unknownRegistry.length);
        for (let key = start; key <= end; key++) add('q' + key);
        previous = end;
      }
    }
  }
  assert.equal(unknowns.size, snapshot.unknownRegistry.length);
  const summary = text(value.summary);
  assert.equal(seenText.size, value.texts.length); assert.equal(seenEvidence.size, value.evidenceSets.length);
  return { summary, rules, unknowns: snapshot.unknownRegistry.map((row: any) => unknowns.get(row.key)) };
}
