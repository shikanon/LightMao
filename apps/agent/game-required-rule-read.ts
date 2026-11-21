import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentGoal } from '../../packages/shared/types.ts';
import type { GoalReadCoverage, GoalRequiredRuleRead } from '../../packages/shared/long-horizon.ts';
import { mergeReadCoverage } from './read-coverage.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const scopeSchema = z.object({
  ownerId: z.string().min(1), projectId: z.string().min(1), sessionId: z.string().min(1),
  goalId: z.string().min(1), goalContractHash: digest,
});
const rangeSchema = scopeSchema.extend({
  snapshot: digest, textSha256: digest,
  offset: z.number().int().nonnegative().safe(), end: z.number().int().nonnegative().safe(),
  totalChars: z.number().int().positive().max(1_000_000).safe(),
});
export const requiredRuleReadSchema = z.discriminatedUnion('kind', [
  rangeSchema.extend({ kind: z.literal('required-rule-inventory-read'), inventoryRef: digest }).strict(),
  rangeSchema.extend({ kind: z.literal('required-rule-mapping-read'), mappingRef: digest }).strict(),
  rangeSchema.extend({ kind: z.literal('required-rule-review-read'), reviewRef: digest }).strict(),
]).refine(p => p.end > p.offset && p.end <= p.totalChars && p.end - p.offset <= 3000);
const pageKinds = new Map<string, GoalRequiredRuleRead['kind']>([
  ['lightmao-required-rule-inventory-page-v1', 'required-rule-inventory-read'],
  ['lightmao-required-rule-inventory-page-v2', 'required-rule-inventory-read'],
  ['lightmao-required-rule-mapping-page-v2', 'required-rule-mapping-read'],
  ['lightmao-required-rule-review-page-v2', 'required-rule-review-read'],
]);
const canonical = (v: unknown): string => Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}' : JSON.stringify(v);

type Scope = z.infer<typeof scopeSchema>;
type PageAuthority = { scope: Scope; kind: GoalRequiredRuleRead['kind'];
  analysisSha256: string; pageText: string; page: {
  protocol: string; ref: string; snapshot: string; offset: number; totalChars: number; text: string;
}; textSha256: string };
// Only a live rule service seals a page after authenticating the whole
// original chain and current sources. Serialized metadata and archive wrappers
// cannot acquire this process-local authority.
const pages = new WeakMap<object, PageAuthority>();
const results = new WeakMap<object, PageAuthority>();
const reads = new WeakMap<object, string>();
export function sealRequiredRulePage(page: object, scope: Scope, fullText: string,
  analysis: Record<string, unknown> = { purpose: 'required-rules' }) {
  const p = page as PageAuthority['page'] & { applicability?: string };
  const kind = pageKinds.get(p.protocol);
  if (!kind || p.applicability !== 'current' || !p.text.length) return;
  scopeSchema.strict().parse(scope);
  if (!digest.safeParse(p.ref).success || !digest.safeParse(p.snapshot).success ||
    !Number.isSafeInteger(p.offset) || p.offset < 0 || p.text.length > 3000 ||
    p.offset + p.text.length > p.totalChars || p.totalChars > 1_000_000 ||
    fullText.length !== p.totalChars || fullText.slice(p.offset, p.offset + p.text.length) !== p.text)
    throw Error('规则页认证与完整原文不一致');
  pages.set(page, { scope: structuredClone(scope), kind, analysisSha256: sha(canonical(analysis)),
    page: structuredClone(p),
    pageText: JSON.stringify(page), textSha256: sha(fullText) });
}
export function bindRequiredRuleToolResult(value: unknown, result: object) {
  const authority = value && typeof value === 'object' ? pages.get(value) : undefined;
  const content = (result as { content?: unknown }).content;
  // Ordinary source-effect wrappers copy the result/details while retaining
  // this exact content array. Bind that live array; serialization or an
  // archive summary creates another array and cannot revive its authority.
  if (authority && Array.isArray(content) && JSON.stringify(value) === authority.pageText)
    results.set(content, authority);
  return result;
}
/** Only characters in the ordinary bounded summary count as investigation.
 * This records available tool content, not SDK wire delivery or rule semantics. */
export function requiredRuleInvestigation(name: string, args: unknown, result: unknown,
  scope: Scope, displayedSummary: string): GoalRequiredRuleRead | undefined {
  if (!result || typeof result !== 'object') return;
  const content = (result as { content?: { type: string; text?: string }[] }).content;
  const authority = Array.isArray(content) ? results.get(content) : undefined, p = authority?.page;
  if (!authority || !p || Object.entries(authority.scope).some(([key, value]) =>
    scope[key as keyof Scope] !== value)) return;
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text' ||
    content[0].text !== authority.pageText) return;
  if (name === 'analyze_reference') {
    if (p.offset !== 0 || !args || typeof args !== 'object' ||
      sha(canonical(args)) !== authority.analysisSha256) return;
  } else if (name === 'list_references') {
    const variants = {
      'required-rule-inventory-read': { view: z.literal('required_rules'), requiredRuleRef: digest },
      'required-rule-mapping-read': { view: z.literal('required_rule_mapping'), mappingRef: digest },
      'required-rule-review-read': { view: z.literal('required_rule_review'), reviewRef: digest },
    };
    const a = z.object({ ...variants[authority.kind],
      offset: z.number().int().nonnegative().safe().default(0), snapshot: digest.optional(),
    }).strict().safeParse(args);
    if (!a.success) return;
    const request = a.data;
    const ref = 'requiredRuleRef' in request ? request.requiredRuleRef :
      'mappingRef' in request ? request.mappingRef : request.reviewRef;
    if (ref !== p.ref || request.offset !== p.offset ||
      (p.offset > 0 && request.snapshot !== p.snapshot) ||
      (request.snapshot !== undefined && request.snapshot !== p.snapshot)) return;
  } else return;
  try {
    const displayed = JSON.parse(displayedSummary);
    if (displayed.protocol !== p.protocol ||
      displayed.ref !== p.ref || displayed.snapshot !== p.snapshot || displayed.offset !== p.offset ||
      displayed.totalChars !== p.totalChars || typeof displayed.text !== 'string' || !displayed.text.length ||
      displayed.text !== p.text.slice(0, displayed.text.length) ||
      displayed.applicability !== 'current' || displayed.grantsAcceptance !== false ||
      displayed.grantsPermissions !== false || displayed.wholeGameVerified !== false) return;
    // Formatting may shorten only text and its cursor. All other native
    // headers (scope/status/unknown semantics included) must be identical.
    const { text: _text, nextOffset: _next, complete: _complete, contextOmittedChars: _omitted, ...header } = displayed;
    const { text: _nativeText, nextOffset: _nativeNext, complete: _nativeComplete, ...nativeHeader } =
      p as PageAuthority['page'] & { nextOffset: number | null; complete: boolean };
    if (canonical(header) !== canonical(nativeHeader) ||
      (_omitted !== undefined && _omitted !== p.text.length - displayed.text.length)) return;
    const end = p.offset + displayed.text.length;
    if (displayed.nextOffset !== (end < p.totalChars ? end : null) ||
      displayed.complete !== (end === p.totalChars)) return;
    const identity = authority.kind === 'required-rule-inventory-read' ? { inventoryRef: p.ref } :
      authority.kind === 'required-rule-mapping-read' ? { mappingRef: p.ref } : { reviewRef: p.ref };
    const read = requiredRuleReadSchema.parse({ ...scope, kind: authority.kind,
      ...identity, snapshot: p.snapshot, textSha256: authority.textSha256,
      offset: p.offset, end, totalChars: p.totalChars });
    reads.set(read, sha(JSON.stringify(read)));
    return read;
  } catch { return; }
}
export function requiredRuleReadCurrent(raw: GoalRequiredRuleRead | undefined, owner: string,
  goal: AgentGoal | undefined) {
  return !!raw && reads.get(raw) === sha(JSON.stringify(raw)) &&
    requiredRuleReadSchema.safeParse(raw).success && raw.ownerId === owner &&
    goal?.status === 'active' && raw.projectId === goal.projectId && raw.sessionId === goal.sessionId &&
    raw.goalId === goal.id && raw.goalContractHash === goal.contractHash;
}
/** Exact union retains overlap/repeat accounting across checkpoints and runs.
 * Reading never resets core no-progress, validation, failure or rewrite debt. */
export function mergeRequiredRuleReads(previous: GoalReadCoverage[], raw: GoalRequiredRuleRead) {
  const p = requiredRuleReadSchema.parse(raw);
  const ref = p.kind === 'required-rule-inventory-read' ? p.inventoryRef :
    p.kind === 'required-rule-mapping-read' ? p.mappingRef : p.reviewRef;
  const prefix = p.kind === 'required-rule-inventory-read' ? 'required-rules' :
    p.kind === 'required-rule-mapping-read' ? 'required-rule-mapping' : 'required-rule-review';
  return mergeReadCoverage(previous, { origin: 'tool-archive',
    path: `${prefix}/${ref}/${p.snapshot}`, fileSha256: p.textSha256,
    offset: p.offset, end: p.end, totalChars: p.totalChars, archiveRef: ref });
}
