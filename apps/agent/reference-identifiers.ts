import { createHash } from 'node:crypto';

export interface GoalReferenceIdentifier {
  /** Host-attested ownership and original Goal binding, never inferred from model text. */
  readonly ownerId: string;
  readonly goalId: string;
  readonly id: string;
  /** Original owner-scoped metadata/archive reference, not its contents. */
  readonly provenanceRef?: string;
}
export interface ReferenceIdentifierChange {
  readonly start: number;
  readonly end: number;
  readonly before: string;
  readonly after: string;
  readonly provenanceRefs: readonly string[];
}
export interface UnresolvedReferenceIdentifier {
  readonly start: number;
  readonly end: number;
  readonly prefix: string;
  readonly reason: 'ambiguous' | 'unmatched';
}
export interface RestoredReferenceIdentifiers {
  readonly text: string;
  readonly beforeSha256: string;
  readonly afterSha256: string;
  readonly changes: readonly ReferenceIdentifierChange[];
  readonly unresolved: readonly UnresolvedReferenceIdentifier[];
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/i;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const validId = (id: unknown): id is string =>
  typeof id === 'string' && (uuid.test(id) || sha256.test(id));
const label =
  /(?:\b(?:job|asset|task|run|request|reference)(?:[ _-]?id)?|\bref|\bsha(?:-?256)?|任务(?:\s*id)?|图层任务|资产(?:\s*id)?|素材(?:\s*id)?|归档(?:引用)?|引用|哈希|源码版本|环境版本)\s*[:=：]?\s*[`"']?\s*$/iu;

/** Code examples and URLs are data: never rewrite their bytes as opaque IDs. */
function excludedRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const expression of [
    /```[\s\S]*?(?:```|$)/g,
    /~~~[\s\S]*?(?:~~~|$)/g,
    /https?:\/\/[^\s<>"`]+/gi,
  ])
    for (const match of text.matchAll(expression))
      ranges.push([match.index, match.index + match[0].length]);
  return ranges;
}

/**
 * Deterministic display/handoff repair only. The host supplies references already
 * scoped to the current owner and Goal. No I/O, permissions, task lookup, state
 * mutation or inferred success occurs here. Preserve the original transcript.
 */
export function restoreReferenceIdentifiers(input: {
  readonly text: string;
  readonly ownerId: string;
  readonly goalId: string;
  readonly references: readonly GoalReferenceIdentifier[];
}): RestoredReferenceIdentifiers {
  const indexed = new Map<string, Map<string, { id: string; provenance: Set<string> }>>();
  if (input.ownerId && input.goalId)
    for (const reference of input.references) {
      if (
        reference.ownerId !== input.ownerId ||
        reference.goalId !== input.goalId ||
        !validId(reference.id)
      )
        continue;
      const canonical = reference.id.toLowerCase(),
        prefix = canonical.slice(0, 8);
      let matches = indexed.get(prefix);
      if (!matches) indexed.set(prefix, (matches = new Map()));
      let match = matches.get(canonical);
      if (!match) matches.set(canonical, (match = { id: reference.id, provenance: new Set() }));
      if (validId(reference.provenanceRef)) match.provenance.add(reference.provenanceRef);
    }
  const excluded = excludedRanges(input.text);
  const changes: ReferenceIdentifierChange[] = [];
  const unresolved: UnresolvedReferenceIdentifier[] = [];
  // Only exact eight-hex abbreviations. Longer/shorter fragments and partially
  // expanded UUIDs are not guessed. Bounds also protect full UUIDs and SHA256s.
  const candidate = /(?<![\p{L}\p{N}_-])([a-f0-9]{8})(-?(?:…|\.{3}))?(?![a-f0-9_-])/giu;
  for (const match of input.text.matchAll(candidate)) {
    const start = match.index,
      end = start + match[0].length;
    if (excluded.some(([from, to]) => start < to && end > from)) continue;
    const beforeLabel = input.text.slice(Math.max(0, start - 100), start);
    const hasLabel = label.test(beforeLabel);
    // Unlabelled numbers and arbitrary hex literals are not identifiers. An
    // explicit ellipsis is acceptable for a nonnumeric hex abbreviation only.
    if (!hasLabel && !(match[2] && /[a-f]/i.test(match[1]))) continue;
    const matches = indexed.get(match[1].toLowerCase());
    if (!matches || matches.size !== 1) {
      unresolved.push(
        Object.freeze({
          start,
          end,
          prefix: match[1],
          reason: matches?.size ? 'ambiguous' : 'unmatched',
        }),
      );
      continue;
    }
    const found = [...matches.values()][0];
    changes.push(
      Object.freeze({
        start,
        end,
        before: match[0],
        after: found.id,
        provenanceRefs: Object.freeze([...found.provenance].sort()),
      }),
    );
  }
  let text = '',
    cursor = 0;
  for (const change of changes) {
    text += input.text.slice(cursor, change.start) + change.after;
    cursor = change.end;
  }
  text += input.text.slice(cursor);
  return Object.freeze({
    text,
    beforeSha256: hash(input.text),
    afterSha256: hash(text),
    changes: Object.freeze(changes),
    unresolved: Object.freeze(unresolved),
  });
}
