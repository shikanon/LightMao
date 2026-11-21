import {
  requiredRuleExtractionInstruction, requiredRuleUnitRegistry, REQUIRED_RULE_PARSER_VERSION,
} from './game-required-rule-protocol.ts';
import {
  REQUIRED_RULE_EXTRACTION_PARSER_VERSION, requiredRuleCompactExtractionInstruction,
  requiredRuleExtractionReplyDescriptor,
} from './game-required-rule-extraction-reply.ts';
import { requiredRuleHash, type RequiredRuleSourcePacket } from './game-required-rule-source.ts';
import type { RequiredRuleExtractionRequest } from './game-required-rule-inventory.ts';

export type RequiredRuleExtractionParser =
  typeof REQUIRED_RULE_PARSER_VERSION | typeof REQUIRED_RULE_EXTRACTION_PARSER_VERSION;

/** Version selection belongs to an immutable original request. A newer default
 * must not change the identity, bytes or interpretation of a saved attempt. */
export function requiredRuleExtractionRequest(
  packet: RequiredRuleSourcePacket,
  parser: RequiredRuleExtractionParser = REQUIRED_RULE_EXTRACTION_PARSER_VERSION,
): RequiredRuleExtractionRequest {
  if (parser !== REQUIRED_RULE_PARSER_VERSION && parser !== REQUIRED_RULE_EXTRACTION_PARSER_VERSION)
    throw Error('必需规则原请求的构造版本无效');
  const compact = parser === REQUIRED_RULE_EXTRACTION_PARSER_VERSION;
  return {
    model: 'doubao', stream: false, tools: [], tool_choice: 'none',
    response_format: { type: 'json_object' }, reasoning_effort: 'none', max_tokens: 8192,
    messages: [
      { role: 'system', content: requiredRuleExtractionInstruction +
        (compact ? requiredRuleCompactExtractionInstruction : '') },
      { role: 'user', content: JSON.stringify({
        ...packet, unitRegistry: requiredRuleUnitRegistry(packet),
        ...(compact ? { reply: requiredRuleExtractionReplyDescriptor(packet) } : {}),
      }) },
    ],
  };
}

/** Detect only the sealed descriptor, then reconstruct the entire wire for
 * that version. Unknown or damaged descriptors cannot fall back to legacy. */
export function validateRequiredRuleExtractionRequest(
  request: RequiredRuleExtractionRequest, packet: RequiredRuleSourcePacket,
): RequiredRuleExtractionParser {
  const wire: unknown = JSON.parse(request.messages[1]?.content || '');
  if (!wire || typeof wire !== 'object' || Array.isArray(wire))
    throw Error('必需规则原请求缺少完整原始来源对象');
  const parser = Object.hasOwn(wire, 'reply')
    ? REQUIRED_RULE_EXTRACTION_PARSER_VERSION : REQUIRED_RULE_PARSER_VERSION;
  if (requiredRuleHash(request) !== requiredRuleHash(requiredRuleExtractionRequest(packet, parser)))
    throw Error('必需规则原请求的构造版本、完整线报或无工具边界不符');
  return parser;
}
