/** Self-contained JSON display representation. Original outcomes/decisions
 * remain immutable and unchanged. Object keys are literal pairs, so source
 * text cannot impersonate a reference descriptor or executable instruction. */
type Node = string | number | boolean | null |
  { ref: string } | { array: Node[] } | { object: Array<[string, Node]> };
export interface RequiredRuleReviewOutcomeContext {
  protocol: 'lightmao-required-rule-review-outcome-context-v1';
  dictionary: Array<{ key: string; value: Node }>;
  root: Node;
}
export function packRequiredRuleReviewOutcome(value: unknown): RequiredRuleReviewOutcomeContext {
  const original = JSON.stringify(value);
  if (original === undefined) throw Error('规则审阅结果不是完整JSON');
  const input = JSON.parse(original), counts = new Map<string, number>();
  const visit = (value: any) => {
    if (!value || typeof value !== 'object') return;
    const text = JSON.stringify(value);
    if (text.length >= 256) counts.set(text, (counts.get(text) ?? 0) + 1);
    for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child);
  };
  visit(input);
  const keys = new Map<string, string>(), dictionary: RequiredRuleReviewOutcomeContext['dictionary'] = [];
  const encode = (value: any, defining = false): Node => {
    if (!value || typeof value !== 'object') return value;
    const text = JSON.stringify(value);
    if (!defining && (counts.get(text) ?? 0) > 1) {
      let key = keys.get(text);
      if (!key) {
        key = 'v' + (keys.size + 1); keys.set(text, key);
        const entry = { key, value: null as Node }; dictionary.push(entry);
        entry.value = encode(value, true);
      }
      return { ref: key };
    }
    return Array.isArray(value) ? { array: value.map(child => encode(child)) }
      : { object: Object.entries(value).map(([key, child]) => [key, encode(child)]) };
  };
  const root = encode(input);
  const result: RequiredRuleReviewOutcomeContext = {
    protocol: 'lightmao-required-rule-review-outcome-context-v1', dictionary, root,
  };
  if (JSON.stringify(restoreRequiredRuleReviewOutcome(result)) !== original)
    throw Error('规则审阅展示未无损保留全部原JSON');
  return result;
}
export function restoreRequiredRuleReviewOutcome(input: RequiredRuleReviewOutcomeContext): unknown {
  if (input?.protocol !== 'lightmao-required-rule-review-outcome-context-v1' ||
    !Array.isArray(input.dictionary)) throw Error('规则审阅展示协议无效');
  const entries = new Map(input.dictionary.map(entry => [entry.key, entry.value]));
  if (entries.size !== input.dictionary.length) throw Error('规则审阅展示有重复原引用');
  const active = new Set<string>(), used = new Set<string>();
  const decode = (value: Node): any => {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('规则审阅展示节点无效');
    if ('ref' in value && Object.keys(value).length === 1) {
      if (!entries.has(value.ref) || active.has(value.ref)) throw Error('规则审阅展示原引用缺失或循环');
      active.add(value.ref); used.add(value.ref);
      const result = decode(entries.get(value.ref)!); active.delete(value.ref); return result;
    }
    if ('array' in value && Object.keys(value).length === 1 && Array.isArray(value.array))
      return value.array.map(decode);
    if ('object' in value && Object.keys(value).length === 1 && Array.isArray(value.object)) {
      const keys = new Set<string>(), pairs: Array<[string, unknown]> = [];
      for (const pair of value.object) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || keys.has(pair[0]))
          throw Error('规则审阅展示原键值无效或重复');
        keys.add(pair[0]); pairs.push([pair[0], decode(pair[1])]);
      }
      return Object.fromEntries(pairs);
    }
    throw Error('规则审阅展示包含未知节点');
  };
  const result = decode(input.root);
  if (used.size !== entries.size) throw Error('规则审阅展示有未引用原数据');
  return result;
}
