import { z } from 'zod';

/** This is display formatting only, never read credit or Goal evidence.
 * The archived page stays complete and the displayed cursor counts exactly
 * the original characters actually shown, including escaped JSON text. */
export function requiredRuleImplementationPageContext(name: string, raw: unknown, limit: number) {
  if (!['analyze_reference', 'list_references'].includes(name)) return;
  const sha = z.string().regex(/^[a-f0-9]{64}$/u);
  const fields = {
    ref: sha, snapshot: sha, offset: z.number().int().nonnegative(),
    totalChars: z.number().int().nonnegative(), text: z.string().max(3000),
    nextOffset: z.number().int().nonnegative().nullable(), complete: z.boolean(),
    wholeGameVerified: z.literal(false), grantsAcceptance: z.literal(false), grantsPermissions: z.literal(false),
  };
  const parsed = z.union([
    z.object({ ...fields, protocol: z.literal('lightmao-required-rule-mapping-page-v1'),
      semanticCoverage: z.literal('unknown') }).strict(),
    z.object({ ...fields, protocol: z.literal('lightmao-required-rule-mapping-page-v2'),
      applicability: z.literal('current'),
      semanticCoverage: z.literal('unknown') }).strict(),
    z.object({ ...fields, protocol: z.enum(['lightmao-required-rule-review-page-v1', 'lightmao-required-rule-review-page-v2']),
      applicability: z.enum(['current', 'unknown']), status: z.enum(['reviewed', 'invalid', 'unknown']),
      scope: z.literal('bounded-original-rule-observations'),
      requiredRuleCompleteness: z.literal('not-certified'), coreLoop: z.literal('unverified') }).strict(),
  ]).safeParse(raw);
  if (!parsed.success) return;
  const p = parsed.data;
  if (p.offset + p.text.length > p.totalChars ||
    p.nextOffset !== (p.offset + p.text.length < p.totalChars ? p.offset + p.text.length : null) ||
    p.complete !== (p.offset + p.text.length === p.totalChars)) return;
  let text = p.text;
  const render = () => JSON.stringify({ ...p, text,
    nextOffset: p.offset + text.length < p.totalChars ? p.offset + text.length : null,
    complete: p.offset + text.length === p.totalChars, contextOmittedChars: p.text.length - text.length });
  while (text.length && render().length > limit)
    text = text.slice(0, Math.max(0, text.length - Math.max(1, render().length - limit)));
  return render().length <= limit ? render() : undefined;
}
