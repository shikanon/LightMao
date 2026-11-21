// Independent decoder and exact display-byte binding; Node builtins only.
// Deliberately does not import or execute application encoders/decoders.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const canonical = (value: any): string => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.entries(value).filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(value);
export function auditRequiredRuleDisplay(input: any): any {
  assert.equal(input.protocol, 'lightmao-required-rule-display-v2');
  assert.deepEqual(Object.keys(input).sort(), [
    'dictionary', 'originalChars', 'originalJsonSha256', 'originalUtf8Bytes', 'protocol', 'root',
  ]);
  assert(Array.isArray(input.dictionary)); assert(/^[a-f0-9]{64}$/u.test(input.originalJsonSha256));
  assert(Number.isSafeInteger(input.originalChars) && input.originalChars > 0);
  assert(Number.isSafeInteger(input.originalUtf8Bytes) && input.originalUtf8Bytes > 0);
  const visiting = new Set<number>(), used = new Set<number>();
  const expand = (node: any): any => {
    if (node === null || typeof node === 'string' || typeof node === 'boolean') return node;
    if (typeof node === 'number') { assert(Number.isFinite(node)); return node; }
    assert(node && typeof node === 'object');
    if (Array.isArray(node)) return node.map(expand);
    if (Object.hasOwn(node, '$lmRef')) {
      assert.deepEqual(Object.keys(node), ['$lmRef']);
      const index = node.$lmRef;
      assert(Number.isSafeInteger(index) && index >= 0 && index < input.dictionary.length && !visiting.has(index));
      visiting.add(index); used.add(index);
      const restored = expand(input.dictionary[index]); visiting.delete(index); return restored;
    }
    const literal = Object.hasOwn(node, '$lmLiteral');
    if (literal) assert.deepEqual(Object.keys(node), ['$lmLiteral']);
    const pairs = literal ? node.$lmLiteral : Object.entries(node); assert(Array.isArray(pairs));
    const keys = new Set<string>(), result = [];
    for (const pair of pairs) {
      assert(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && !keys.has(pair[0]));
      keys.add(pair[0]); result.push([pair[0], expand(pair[1])]);
    }
    return Object.fromEntries(result);
  };
  const result = expand(input.root), json = JSON.stringify(result);
  assert.equal(used.size, input.dictionary.length);
  assert.equal(json.length, input.originalChars); assert.equal(Buffer.byteLength(json), input.originalUtf8Bytes);
  assert.equal(sha(json), input.originalJsonSha256); return result;
}
export function auditRequiredRuleDisplaySnapshot(protocol: string, originalSnapshot: string, text: string) {
  assert(/^lightmao-required-rule-(?:inventory|mapping|review)-page-v2$/u.test(protocol));
  return sha(canonical({ protocol, representation: 'lightmao-required-rule-display-v2',
    originalSnapshot, textSha256: sha(text) }));
}
