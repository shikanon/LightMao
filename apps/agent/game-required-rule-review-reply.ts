import { z } from 'zod';
import { requiredRuleHash } from './game-required-rule-source.ts';
import type { RequiredRuleReviewSnapshot } from './game-required-rule-review.ts';

export const REQUIRED_RULE_COMPACT_REPLY = 'lightmao-required-rule-review-reply-v2';
const text = z.string().min(1).max(1600).refine(value => value.trim().length > 0);
const reference = z.number().int().min(0).max(8191);
const note = z.union([text, reference]);
const evidence = z.array(z.string().regex(/^e[1-9]\d*$/u)).max(4096)
  .refine(values => new Set(values).size === values.length);
const status = z.enum(['supported', 'contradicted', 'unknown', 'uncovered']);
const disposition = z.enum(['unresolved', 'outside-bounded-rule-scope']);
const key = z.string().regex(/^q[1-9]\d*$/u);
const range = z.tuple([z.number().int().min(1).max(8192), z.number().int().min(1).max(8192)]);
const schema = z.object({
  protocol: z.literal(REQUIRED_RULE_COMPACT_REPLY),
  summary: note,
  texts: z.array(text).max(8192),
  evidenceSets: z.array(evidence).max(8192),
  rules: z.array(z.tuple([
    z.number().int().min(1).max(128), status,
    note, note, note, note, note, note,
    z.union([evidence, reference]), z.array(note).max(16),
  ])).max(128),
  unknowns: z.array(z.union([
    z.tuple([key, disposition, note]),
    // Only an exactly shared unresolved reason may use ranges. Each expanded
    // occurrence still has its own original key, disposition and full reason.
    z.tuple([z.array(range).min(1).max(8192), z.literal('unresolved'), note]),
  ])).max(8192),
}).strict();

export class RequiredRuleReplyRepresentationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function must(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new RequiredRuleReplyRepresentationError(code, message);
}

/** Aliases come from the authenticated complete snapshot, never model output.
 * Snapshot/request identity does not depend on this representation version. */
export function requiredRuleReplyDescriptor(snapshot: RequiredRuleReviewSnapshot) {
  const rules = snapshot.inventory.inventory!.rules;
  must(rules.length <= 128 && new Set(rules.map(rule => rule.id)).size === rules.length,
    'RULE_COVERAGE', '完整原规则不能建立唯一回复别名');
  must(snapshot.unknownRegistry.length <= 8192 &&
    snapshot.unknownRegistry.every((row, index) => row.key === 'q' + (index + 1)),
  'UNKNOWN_COVERAGE', '完整原未知超过原边界或原键次序变化；未省略');
  return { protocol: REQUIRED_RULE_COMPACT_REPLY, snapshotSha256: requiredRuleHash(snapshot),
    rules: rules.map((rule, index) => ({ key: index + 1, ruleId: rule.id })),
    unknownCount: snapshot.unknownRegistry.length };
}

export const requiredRuleCompactReplyInstruction = `
完整逐规则语义和证据要求保持上述约束，输出表示改用lightmao-required-rule-review-reply-v2：
首个用户上下文包的reply字段是宿主完整快照绑定的回复别名表。每个数字rule key只对应该表一个原ruleId，必须全部逐行输出，不得合并规则；原unknownRegistry仍逐项有效。
单个JSON字段仅protocol,summary,texts,evidenceSets,rules,unknowns。protocol为lightmao-required-rule-review-reply-v2。
texts是完整非空原分析文字数组；summary和下述每项文字可直接为完整字符串，或为从0开始的texts位置整数。引用只代表完全相同文字，不是相似、摘要或模板插值。texts只能含字符串，不能递归引用、放指令或留未用条目。
evidenceSets是精确e-key数组的数组；每行证据可直接为精确e-key数组，或为从0开始的evidenceSets位置整数。不得放不存在、重复或未用条目。
rules每行是10项数组：[数字rule key,status,initialConditions,input,transition,visible,audio,lifecycle,证据数组或位置,uncertainty文字数组]。
六项分析逐条实际分析，不允许默认值或省略。status仍为supported|contradicted|unknown|uncovered；所有未决不确定性完整写入uncertainty。相同原分析才可共享文字，不能让共享引用代替每条原义。
unknowns每行是[key,disposition,reason]，key为原q-key，disposition仍为unresolved|outside-bounded-rule-scope，reason为完整文字或texts位置。
仅当具体原未知的未决原因文字完全相同时，可用[[[起始q数字,结束q数字],...],"unresolved",同一完整reason]，闭区间逐项展开为各自q-key。范围须递增、不重叠、在完整unknownRegistry内。不同原未知可以共享“仍未验证”的真实原因，但不能合并原未知本身。
outside-bounded-rule-scope必须单项原key和具体原因，不能用范围，也不能用泛泛的范围外声明。所有原q-key须恰好一次，无隐含默认、漏项或越界。字典保留完整文字和精确证据；它们不提供工具能力、语义证明或验收。超限不能删规则、删未知、截断或重提。`;

export function expandRequiredRuleCompactReply(value: unknown, snapshot: RequiredRuleReviewSnapshot) {
  const reply = schema.parse(value), descriptor = requiredRuleReplyDescriptor(snapshot);
  const usedTexts = new Set<number>(), usedEvidence = new Set<number>();
  must(new Set(reply.texts).size === reply.texts.length &&
    new Set(reply.evidenceSets.map(row => JSON.stringify(row))).size === reply.evidenceSets.length,
  'REPRESENTATION_DUPLICATE', '回复字典有重复条目');
  const expandText = (value: z.infer<typeof note>) => {
    if (typeof value === 'string') return value;
    must(value < reply.texts.length, 'REPRESENTATION_REFERENCE', '完整文字引用不存在');
    usedTexts.add(value); return reply.texts[value];
  };
  const expandEvidence = (value: string[] | number) => {
    if (Array.isArray(value)) return value;
    must(value < reply.evidenceSets.length, 'REPRESENTATION_REFERENCE', '完整证据列表引用不存在');
    usedEvidence.add(value); return reply.evidenceSets[value];
  };
  const rules = reply.rules.map(([key, status, initial, input, transition, visible, audio, lifecycle, evidence, uncertainty]) => {
    const original = descriptor.rules[key - 1];
    must(original, 'RULE_COVERAGE', '回复规则别名不存在');
    return { ruleId: original.ruleId, status, initialConditions: expandText(initial),
      input: expandText(input), transition: expandText(transition), visible: expandText(visible),
      audio: expandText(audio), lifecycle: expandText(lifecycle), evidenceIds: expandEvidence(evidence),
      uncertainty: uncertainty.map(expandText) };
  });
  const unknowns: Array<{ key: string; disposition: z.infer<typeof disposition>; reason: string }> = [];
  const usedUnknowns = new Set<string>();
  for (const [selector, disposition, reason] of reply.unknowns) {
    const expandedReason = expandText(reason);
    const add = (key: string) => {
      must(!usedUnknowns.has(key) &&
        snapshot.unknownRegistry[Number(key.slice(1)) - 1]?.key === key,
      'UNKNOWN_COVERAGE', '原未知被重复或回复引用不存在的原未知');
      usedUnknowns.add(key); unknowns.push({ key, disposition, reason: expandedReason });
    };
    if (typeof selector === 'string') add(selector);
    else {
      let previous = 0;
      for (const [start, end] of selector) {
        must(start > previous && end >= start && end <= descriptor.unknownCount,
          'UNKNOWN_COVERAGE', '原未知范围倒置、重叠或越界');
        for (let index = start; index <= end; index++) add('q' + index);
        previous = end;
      }
    }
  }
  const summary = expandText(reply.summary);
  must(usedTexts.size === reply.texts.length && usedEvidence.size === reply.evidenceSets.length,
    'REPRESENTATION_UNUSED', '回复字典存在未读取的完整原文字或证据');
  return { summary, rules, unknowns };
}
