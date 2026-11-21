import test from 'node:test';
import assert from 'node:assert/strict';
import { packRequiredRuleDisplay, restoreRequiredRuleDisplay, requiredRuleDisplaySnapshot } from '../apps/agent/game-required-rule-display.ts';

test('complete display retains literal descriptors, ordered repeated values and every unknown', () => {
  const literal = JSON.parse('{"__proto__":{"$lmRef":0},"$lmLiteral":[["original",3]],"$lmRef":"source text","0":"zero","unicode":"🦊\\u2028","ref":"v1"}');
  const repeated = { original: 'Full original uncertainty 🦊'.repeat(40), literal,
    fields: ['first', 'second', null, false, 7], empty: {} };
  const original = { rules: Array.from({ length: 128 }, (_, index) => ({ index, literal, repeated })),
    unknowns: [repeated, repeated], final: true };
  const packed = packRequiredRuleDisplay(original);
  assert.equal(JSON.stringify(restoreRequiredRuleDisplay(packed)), JSON.stringify(original));
  assert(JSON.stringify(packed).length < JSON.stringify(original).length);
  assert.equal(JSON.stringify(packRequiredRuleDisplay(original)), JSON.stringify(packed));
  const snapshot = requiredRuleDisplaySnapshot('lightmao-required-rule-inventory-page-v2', 'a'.repeat(64), JSON.stringify(packed));
  const changed = structuredClone(packed); changed.originalChars++;
  assert.notEqual(requiredRuleDisplaySnapshot('lightmao-required-rule-inventory-page-v2', 'a'.repeat(64), JSON.stringify(changed)), snapshot);
  assert.notEqual(requiredRuleDisplaySnapshot('lightmao-required-rule-mapping-page-v2', 'a'.repeat(64), JSON.stringify(packed)), snapshot);
  assert.notEqual(requiredRuleDisplaySnapshot('lightmao-required-rule-inventory-page-v2', 'b'.repeat(64), JSON.stringify(packed)), snapshot);
  assert.throws(() => restoreRequiredRuleDisplay(changed));
  const omitted = structuredClone(packed); omitted.dictionary.pop();
  assert.throws(() => restoreRequiredRuleDisplay(omitted));
  const unused = structuredClone(packed); unused.dictionary.push('invented');
  assert.throws(() => restoreRequiredRuleDisplay(unused));
  const cyclic = structuredClone(packed); cyclic.dictionary[0] = { $lmRef: 0 };
  assert.throws(() => restoreRequiredRuleDisplay(cyclic));
  const wrongRef = structuredClone(packed); wrongRef.root = { $lmRef: -1 };
  assert.throws(() => restoreRequiredRuleDisplay(wrongRef));
  const duplicate = structuredClone(packed); duplicate.root = { $lmLiteral: [['x', 1], ['x', 2]] };
  assert.throws(() => restoreRequiredRuleDisplay(duplicate));
});

test('complete display leaves unique values plain and does not require inferred defaults', () => {
  for (const value of [null, false, 0, '', {}, [], { unique: 'Unique original text', missing: null },
    JSON.parse('{"$lmRef":0,"$lmLiteral":[],"constructor":"original"}')]) {
    const packed = packRequiredRuleDisplay(value);
    assert.equal(JSON.stringify(restoreRequiredRuleDisplay(packed)), JSON.stringify(value));
    assert.deepEqual(packed.dictionary, []);
  }
  assert.throws(() => packRequiredRuleDisplay(undefined));
});
