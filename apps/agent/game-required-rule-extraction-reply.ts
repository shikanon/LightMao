import { z } from 'zod';
import { requiredRuleHash, type RequiredRuleSourcePacket } from './game-required-rule-source.ts';

export const REQUIRED_RULE_EXTRACTION_REPLY = 'lightmao-required-rule-extraction-reply-v2';
export const REQUIRED_RULE_EXTRACTION_PARSER_VERSION = 'required-rule-parser-v2';
const text = z.string().min(1).max(1600).refine(value => value.trim().length > 0);
const reference = z.number().int().min(0).max(8191);
const note = z.union([text, reference]);
const unit = z.string().min(1).max(64);
const textArray = z.array(note).max(16);
const units = z.array(unit).min(1).max(96);
const textSelection = z.union([textArray, reference]);
const unitSelection = z.union([units, reference]);
const indices = z.array(z.number().int().min(0).max(127)).max(128)
  .refine(values => new Set(values).size === values.length);
const lifecycle = z.array(z.enum(['entry', 'input', 'stage-transition', 'terminal', 'restart', 'ongoing']))
  .min(1).max(6).refine(values => new Set(values).size === values.length);
const schema = z.object({
  protocol: z.literal(REQUIRED_RULE_EXTRACTION_REPLY),
  status: z.enum(['extracted', 'partial']),
  summary: note, texts: z.array(text).max(8192),
  textSets: z.array(textArray).max(8192), unitSets: z.array(units).max(8192),
  rules: z.array(z.tuple([
    unitSelection, z.enum(['observed', 'constraint', 'uncertain']),
    note, textSelection, note, note, textSelection,
    z.enum(['required-signal', 'explicitly-not-required', 'unknown']),
    note, lifecycle, textSelection,
  ])).max(128),
  unitReview: z.array(z.tuple([
    unit, z.enum(['rules', 'outside-rule-scope', 'unknown']), indices, note,
  ])).min(1).max(2048),
  openQuestions: z.array(z.tuple([unitSelection, note, note])).max(128),
}).strict();

export class RequiredRuleExtractionRepresentationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function must(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new RequiredRuleExtractionRepresentationError(code, message);
}
export function requiredRuleExtractionReplyDescriptor(packet: RequiredRuleSourcePacket) {
  must(packet.units.length > 0 && packet.units.length <= 2048 &&
    new Set(packet.units.map(unit => unit.id)).size === packet.units.length,
  'SOURCE_UNIT_COVERAGE', '完整原单元不能建立唯一回复注册表；未删减');
  return { protocol: REQUIRED_RULE_EXTRACTION_REPLY,
    sourcePacketSha256: requiredRuleHash(packet), unitCount: packet.units.length };
}

export const requiredRuleCompactExtractionInstruction = `
完整要求来源、逐规则语义、声音证明、原未知和partial约束保持上述规则。输出可使用完整原JSON对象，或以下显式lightmao-required-rule-extraction-reply-v2表示。不得为了输出预算删行、删字段、删原单元、合并语义、截断或重提。
用户数据的reply描述绑定完整sourcePacketSha256与unitCount，unitRegistry仍列出全部原来源；引用只使用其精确key或原id，不输出自定规则ID。
表格JSON字段恰为protocol,status,summary,texts,textSets,unitSets,rules,unitReview,openQuestions；protocol为lightmao-required-rule-extraction-reply-v2，status和完整文字的原义不变。
texts是完整非空文字数组；summary及下述文字可直接为完整字符串，或为从0开始的texts位置整数。只共享完全相同文字，不作摘要、模板或插值；一次性文字可直接写出。
textSets是文字数组的数组；每个元素仍是完整文字或texts位置。所有文字数组可以直接写出，或使用从0开始的textSets位置整数。空uncertainties仍须显式为空数组或空数组引用。
unitSets是原单元key/id数组的数组；来源数组可以直接写出，或使用从0开始的unitSets位置整数。每个数组至少1项、最多96项，不能重复或引用不存在的原单元。
字典只能含声明类型；不得递归引用。全部字典条目须实际使用，完全展开后相同的文字或数组只能有一个字典条目。直接值和字典引用可混用。
rules逐行输出，每行为11项数组：[unitIds数组或位置,classification,title,initialConditions数组或位置,inputIntent,expectedTransition,visibleEffects数组或位置,audio.obligation,audio.expectation,lifecycle数组,uncertainties数组或位置]。声音两项均逐条保留；lifecycle仍为entry|input|stage-transition|terminal|restart|ongoing数组；其他枚举、字段和原边界不变。
unitReview逐行保留全部原单元，每行4项：[unitId,disposition,ruleIndices数组,reason]；规则索引仍从0开始，不能用范围、默认或删掉空数组。unitReview与各规则来源仍须双向完全一致。
openQuestions逐行3项：[unitIds数组或位置,question,nextObservation]，原未知对应问题不能丢失。任一未决、时段缺口、规则uncertain/uncertainties或声音unknown仍要求partial。表示不授予执行、权限、验收、完整规则或全游戏信用。`;

/** Expansion preserves whole explicit values. The normal semantic parser must
 * subsequently apply every original provenance, coverage and partial guard. */
export function expandRequiredRuleExtractionReply(value: unknown, packet: RequiredRuleSourcePacket) {
  const reply = schema.parse(value);
  requiredRuleExtractionReplyDescriptor(packet);
  const registry = packet.units.map((unit, index) => ({ key: 'u' + (index + 1), id: unit.id }));
  const resolveUnit = (value: string) => {
    const matches = registry.filter(unit => unit.id === value || unit.key === value);
    must(matches.length === 1, 'UNIT_UNKNOWN', '回复引用的原单元不存在或歧义');
    return matches[0].id;
  };
  const usedTexts = new Set<number>(), usedTextSets = new Set<number>(), usedUnitSets = new Set<number>();
  const expandText = (value: z.infer<typeof note>, record = true) => {
    if (typeof value === 'string') return value;
    must(value < reply.texts.length, 'REPRESENTATION_REFERENCE', '完整原文字引用不存在');
    if (record) usedTexts.add(value);
    return reply.texts[value];
  };
  const expandTexts = (values: z.infer<typeof textArray>, record = true) =>
    values.map(value => expandText(value, record));
  const expandUnits = (values: string[]) => {
    const ids = values.map(resolveUnit);
    must(new Set(ids).size === ids.length, 'UNIT_DUPLICATE', '原单元或别名重复');
    return ids;
  };
  const unique = (values: unknown[]) => new Set(values.map(value => JSON.stringify(value))).size === values.length;
  must(unique(reply.texts) &&
    unique(reply.textSets.map(values => expandTexts(values, false))) &&
    unique(reply.unitSets.map(expandUnits)),
  'REPRESENTATION_DUPLICATE', '回复字典存在完全展开后重复的文字或数组');
  const textSet = (value: z.infer<typeof textSelection>) => {
    if (Array.isArray(value)) return expandTexts(value);
    must(value < reply.textSets.length, 'REPRESENTATION_REFERENCE', '完整原文字数组引用不存在');
    usedTextSets.add(value); return expandTexts(reply.textSets[value]);
  };
  const unitSet = (value: z.infer<typeof unitSelection>) => {
    if (Array.isArray(value)) return expandUnits(value);
    must(value < reply.unitSets.length, 'REPRESENTATION_REFERENCE', '完整原来源数组引用不存在');
    usedUnitSets.add(value); return expandUnits(reply.unitSets[value]);
  };
  const rules = reply.rules.map(([units, classification, title, initial, input, transition,
    visible, obligation, expectation, lifecycle, uncertainty]) => {
    const initialConditions = textSet(initial), visibleEffects = textSet(visible);
    must(initialConditions.length > 0 && initialConditions.length <= 12 &&
      visibleEffects.length > 0 && visibleEffects.length <= 12,
    'INVALID_SCHEMA', '完整初始条件或可见效果数组超过原边界');
    return { unitIds: unitSet(units), classification, title: expandText(title), initialConditions,
      inputIntent: expandText(input), expectedTransition: expandText(transition), visibleEffects,
      audio: { obligation, expectation: expandText(expectation) },
      lifecycle: [...lifecycle], uncertainties: textSet(uncertainty) };
  });
  const unitReview = reply.unitReview.map(([unitId, disposition, ruleIndices, reason]) => ({
    unitId: resolveUnit(unitId), disposition, ruleIndices: [...ruleIndices], reason: expandText(reason),
  }));
  const openQuestions = reply.openQuestions.map(([units, question, nextObservation]) => ({
    unitIds: unitSet(units), question: expandText(question), nextObservation: expandText(nextObservation),
  }));
  const summary = expandText(reply.summary);
  must(usedTexts.size === reply.texts.length && usedTextSets.size === reply.textSets.length &&
    usedUnitSets.size === reply.unitSets.length,
  'REPRESENTATION_UNUSED', '回复字典存在未实际使用的完整文字或数组');
  return { status: reply.status, summary, rules, unitReview, openQuestions };
}
