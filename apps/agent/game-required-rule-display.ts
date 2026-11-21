import { createHash } from 'node:crypto';
import { requiredRuleHash } from './game-required-rule-source.ts';

export const REQUIRED_RULE_DISPLAY_PROTOCOL = 'lightmao-required-rule-display-v2';
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export interface RequiredRuleDisplay {
  protocol: typeof REQUIRED_RULE_DISPLAY_PROTOCOL;
  originalJsonSha256: string;
  originalChars: number;
  originalUtf8Bytes: number;
  dictionary: Json[];
  root: Json;
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const reserved = (value: object) => Object.hasOwn(value, '$lmRef') || Object.hasOwn(value, '$lmLiteral');

/** Complete, readable JSON display. Only exact repeated values are shared;
 * keys stay literal and every original occurrence is restored in order.
 * This does not change stored source, mapping, decision or evidence records. */
export function packRequiredRuleDisplay(value: unknown): RequiredRuleDisplay {
  const original = JSON.stringify(value);
  if (original === undefined) throw Error('完整规则展示缺少原JSON');
  const input: Json = JSON.parse(original), counts = new Map<string, number>();
  const visit = (value: Json) => {
    const text = JSON.stringify(value);
    if (text.length >= 32) counts.set(text, (counts.get(text) ?? 0) + 1);
    if (value && typeof value === 'object')
      for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child);
  };
  visit(input);
  const keys = new Map<string, number>(), dictionary: Json[] = [];
  const encode = (value: Json, defining = false, share = true): Json => {
    const text = JSON.stringify(value), count = counts.get(text) ?? 0;
    if (share && !defining && count > 1 && (count - 1) * text.length > count * 14 + 1) {
      let key = keys.get(text);
      if (key === undefined) {
        key = dictionary.length; keys.set(text, key); dictionary.push(null);
        dictionary[key] = encode(value, true);
      }
      return { $lmRef: key };
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(child => encode(child, false, share));
    const pairs = Object.entries(value).map(([key, child]) => [key, encode(child, false, share)] as [string, Json]);
    return reserved(value) ? { $lmLiteral: pairs } : Object.fromEntries(pairs);
  };
  const root = encode(input);
  const metadata = { protocol: REQUIRED_RULE_DISPLAY_PROTOCOL as typeof REQUIRED_RULE_DISPLAY_PROTOCOL, originalJsonSha256: digest(original),
    originalChars: original.length, originalUtf8Bytes: Buffer.byteLength(original) };
  const shared: RequiredRuleDisplay = { ...metadata, dictionary, root };
  const literal: RequiredRuleDisplay = { ...metadata, dictionary: [], root: encode(input, false, false) };
  const result = JSON.stringify(shared).length < JSON.stringify(literal).length ? shared : literal;
  if (JSON.stringify(restoreRequiredRuleDisplay(result)) !== original)
    throw Error('完整规则展示未逐项无损保留原JSON');
  return result;
}

export function restoreRequiredRuleDisplay(input: RequiredRuleDisplay): unknown {
  if (input?.protocol !== REQUIRED_RULE_DISPLAY_PROTOCOL || !Array.isArray(input.dictionary) ||
    Object.keys(input).length !== 6 || !/^[a-f0-9]{64}$/u.test(input.originalJsonSha256) ||
    !Number.isSafeInteger(input.originalChars) || input.originalChars < 1 ||
    !Number.isSafeInteger(input.originalUtf8Bytes) || input.originalUtf8Bytes < 1)
    throw Error('完整规则展示协议或原JSON摘要无效');
  const active = new Set<number>(), used = new Set<number>();
  const decode = (value: Json): unknown => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (!value || typeof value !== 'object') throw Error('完整规则展示节点无效');
    if (Array.isArray(value)) return value.map(decode);
    if (Object.hasOwn(value, '$lmRef')) {
      const key = value.$lmRef;
      if (Object.keys(value).length !== 1 || typeof key !== 'number' || !Number.isSafeInteger(key) ||
        key < 0 || key >= input.dictionary.length || active.has(key))
        throw Error('完整规则展示引用缺失、无效或循环');
      active.add(key); used.add(key);
      const result = decode(input.dictionary[key]); active.delete(key); return result;
    }
    const pairs = Object.hasOwn(value, '$lmLiteral') ? value.$lmLiteral : Object.entries(value);
    if (!Array.isArray(pairs) || Object.hasOwn(value, '$lmLiteral') && Object.keys(value).length !== 1)
      throw Error('完整规则展示字面键值无效');
    const keys = new Set<string>(), decoded: Array<[string, unknown]> = [];
    for (const pair of pairs) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || keys.has(pair[0]))
        throw Error('完整规则展示字面键值缺失或重复');
      keys.add(pair[0]); decoded.push([pair[0], decode(pair[1])]);
    }
    return Object.fromEntries(decoded);
  };
  const result = decode(input.root), original = JSON.stringify(result);
  if (used.size !== input.dictionary.length || original.length !== input.originalChars ||
    Buffer.byteLength(original) !== input.originalUtf8Bytes || digest(original) !== input.originalJsonSha256)
    throw Error('完整规则展示未保留全部原数据或原JSON摘要不符');
  return result;
}

/** Offsets belong to these exact display bytes, as well as the original
 * outcome identity. A v1 cursor cannot silently resume a v2 representation. */
export function requiredRuleDisplaySnapshot(protocol: string, originalSnapshot: string, fullText: string) {
  return requiredRuleHash({ protocol, representation: REQUIRED_RULE_DISPLAY_PROTOCOL,
    originalSnapshot, textSha256: digest(fullText) });
}
