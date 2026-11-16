import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ChatMessage } from '../../packages/shared/types.ts';
export {
  goalSummaryVisibleLimit,
  maxGoalSummaryVisibleChars,
  standardSummaryVisibleChars,
} from '../../packages/shared/model-budget.ts';
import {
  ConversationCitationGraph,
  type ConversationCitationResolution,
  type ConversationCitationUnit,
} from './conversation-citation-graph.ts';

type SummarySource = Pick<ChatMessage, 'id' | 'role' | 'origin'>;
type Authority = 'user' | 'data';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const role = z.enum(['user', 'assistant']);
const origin = z.enum(['goal-supervisor', 'host-diagnostic']).optional();
const authority = z.enum(['user', 'data']);
const integer = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();
const unitSchema = z
  .object({
    messageId: identifier,
    role,
    part: integer,
    parts: positive,
    text: z.string(),
    outcome: z.enum([
      'running',
      'completed',
      'failed',
      'cancelled',
      'interrupted',
      'sample',
      'unknown',
    ]),
    hash: sha,
  })
  .strict();
const sourceSchema = z
  .object({
    messageId: identifier,
    role,
    origin,
    authority,
    parts: z.array(z.object({ part: integer, parts: positive, hash: sha }).strict()).min(1),
  })
  .strict();
const catalogRef = z.string().regex(/^[sp]\d+$/u);
const citationSchema = z.union([
  z.object({ ref: catalogRef, sources: z.array(sourceSchema).min(1) }).strict(),
  z.object({ ref: catalogRef, citationRef: sha, sourceCount: positive, authority }).strict(),
]);
export type LineageSummaryCitation = z.infer<typeof citationSchema>;
export interface LineageSummaryBinding {
  input: string;
  inputHash: string;
  catalog: readonly LineageSummaryCitation[];
  units: readonly ConversationCitationUnit[];
}

const kind = z.enum(['goal', 'constraint', 'decision', 'reported', 'pending']);
// Validation must not trim or otherwise rewrite an immutable model reply.
const summaryText = z
  .string()
  .min(1)
  .refine((text) => !!text.trim());
// A sourceRefs reply can persist as sourceIds without inheriting the legacy
// wire limit. Stored text is bounded by the whole visible summary projection.
export const storedConversationMemoryItemSchema = z.union([
  z.object({ kind, text: summaryText, sourceIds: z.array(identifier).min(1).max(4) }).strict(),
  z.object({ kind, text: summaryText, citationRef: sha }).strict(),
]);
export type StoredConversationMemoryItem = z.infer<typeof storedConversationMemoryItemSchema>;
const legacyItemSchema = z
  .object({
    kind,
    text: summaryText.max(600),
    sourceIds: z.array(z.string().min(1).max(128)).min(1).max(4),
  })
  .strict();
const refItemSchema = (maximumRefs: number) =>
  z
    .object({
      kind,
      text: summaryText,
      sourceRefs: z.array(z.string().min(1).max(128)).min(1).max(maximumRefs),
    })
    .strict();
const legacySummarySchema = z.object({ items: z.array(legacyItemSchema).min(1).max(16) }).strict();
const wireSchema = (maximum: number, maximumRefs: number) =>
  z
    .object({
      items: z
        .array(z.union([legacyItemSchema, refItemSchema(maximumRefs)]))
        .min(1)
        .max(maximum),
    })
    .strict();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textDigest = (value: string) => createHash('sha256').update(value).digest('hex');
const trueUser = (source: SummarySource) => source.role === 'user' && !source.origin;
const sourceAuthority = (source: SummarySource): Authority => (trueUser(source) ? 'user' : 'data');
function invalid(
  message: string,
  details?:
    | { reason: 'visible_budget_exceeded'; visibleChars: number; maxChars: number }
    | { reason: 'data_authority_claim'; itemIndexes: number[] },
): never {
  throw Object.assign(new Error(message), {
    code: 'CONTEXT_SUMMARY_INVALID',
    statusCode: 422,
    ...details,
  });
}
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error('Conversation summary lineage operation cancelled.'), {
      name: 'AbortError',
      code: 'CITATION_CANCELLED',
    });
}
function parse<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) invalid(message);
  return parsed.data;
}
function unitDigest(unit: ConversationCitationUnit) {
  return digest({
    messageId: unit.messageId,
    role: unit.role,
    part: unit.part,
    parts: unit.parts,
    text: unit.text,
    outcome: unit.outcome,
  });
}

type Complete = Extract<ConversationCitationResolution, { status: 'complete' }>;
function resolveComplete(
  graph: ConversationCitationGraph,
  ref: string,
  signal?: AbortSignal,
): Complete {
  let cursor: string | undefined;
  try {
    for (;;) {
      cancelled(signal);
      const result = graph.resolve(ref, { ...(cursor ? { cursor } : {}), maxNodes: 256, signal });
      cursor = undefined;
      if (result.ref !== ref || result.sha256 !== ref)
        invalid('历史整理引用图根与原目录不一致，原历史保留。');
      if (result.status === 'complete') return result;
      cursor = result.cursor;
    }
  } finally {
    if (cursor) graph.release(cursor);
  }
}

interface Selection {
  ids: Set<string>;
  units: Map<string, ConversationCitationUnit>;
  roots: Set<string>;
  authority: Authority;
}
function selection(): Selection {
  return { ids: new Set(), units: new Map(), roots: new Set(), authority: 'data' };
}
function combine(target: Selection, source: Selection) {
  for (const id of source.ids) target.ids.add(id);
  for (const [hash, unit] of source.units) target.units.set(hash, unit);
  for (const root of source.roots) target.roots.add(root);
  if (source.authority === 'user') target.authority = 'user';
}

/** Only the short projection is fed back to the model. Graph hashes and their
 * transitive original IDs remain in host storage and are available via history. */
export function modelVisibleSummaryItems(items: readonly StoredConversationMemoryItem[]) {
  return items.map((item, index) =>
    'citationRef' in item
      ? { kind: item.kind, text: item.text, sourceRef: 'm' + index }
      : { kind: item.kind, text: item.text, sourceIds: [...item.sourceIds] },
  );
}

export interface LineageSummaryNormalization {
  items: StoredConversationMemoryItem[];
  visibleChars: number;
  provenance: {
    version: 1;
    itemSources: Array<{
      index: number;
      sourceCount: number;
      partCount: number;
      graph: boolean;
      authority: Authority;
    }>;
    notes: string[];
  };
}

/**
 * Host-only, lossless normalization of an exact summary response. Binding units
 * are Context's normalized Units, never sourceParts with projection-only fields.
 * The caller owns the transaction enclosing graph writes and the new Work item.
 * Original archives, v1 Work and the strict v1 exported validator are untouched.
 */
export function normalizeConversationSummaryLineage(options: {
  value: unknown;
  sources: readonly SummarySource[];
  maxChars: number;
  binding: LineageSummaryBinding;
  graph?: ConversationCitationGraph;
  sessionId: string;
  byteLimit: number;
  signal?: AbortSignal;
}): LineageSummaryNormalization {
  const { sources, binding, graph, sessionId, byteLimit, signal, maxChars } = options;
  cancelled(signal);
  parse(identifier, sessionId, '历史整理会话标识无效，原历史保留。');
  parse(positive, byteLimit, '历史整理原始分段预算无效，原历史保留。');
  parse(positive, maxChars, '历史整理正文预算无效，原历史保留。');
  if (!binding || typeof binding.input !== 'string' || digest(binding.input) !== binding.inputHash)
    invalid('历史整理引用未绑定原始输入，原历史保留。');
  let input: unknown,
    value: unknown = options.value;
  try {
    input = JSON.parse(binding.input);
    if (typeof value === 'string') value = JSON.parse(value);
  } catch {
    invalid('历史整理原始输入或完整回复不是有效 JSON，原历史保留。');
  }
  if (
    !input ||
    typeof input !== 'object' ||
    !Array.isArray((input as { citationCatalog?: unknown }).citationCatalog) ||
    !Array.isArray(binding.catalog) ||
    !Array.isArray(binding.units) ||
    digest((input as { citationCatalog?: unknown }).citationCatalog) !== digest(binding.catalog)
  )
    invalid('历史整理引用目录与原输入不一致，原历史保留。');
  const hasRefs =
    !!value &&
    typeof value === 'object' &&
    Array.isArray((value as { items?: unknown }).items) &&
    (value as { items: unknown[] }).items.some(
      (item) => !!item && typeof item === 'object' && 'sourceRefs' in item,
    );
  // V1's public validator/legacy wire retains its existing16-item contract.
  // Short-reference replies are bounded by the final model-visible projection.
  // A single long, verifiable statement can fit without truncation or splitting.
  const smallestItem = Math.min(
    JSON.stringify({ kind: 'goal', text: 'x', sourceRef: 'm0' }).length,
    JSON.stringify({ kind: 'goal', text: 'x', sourceIds: ['x'] }).length,
  );
  const maximumItems = Math.max(1, Math.floor((maxChars - 1) / (smallestItem + 1)));
  // A graph can retain the complete fan-in from the exact sent catalog. The
  // four-reference legacy wire still applies without a graph; neither this
  // metadata bound nor graph compaction changes the visible text budget.
  const maximumRefs = graph ? Math.max(4, binding.catalog.length) : 4;
  const wire = (hasRefs ? wireSchema(maximumItems, maximumRefs) : legacySummarySchema).safeParse(
    value,
  );
  if (!wire.success) {
    const fields = wire.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'items'}:${issue.code}`)
      .join('，');
    invalid(`历史整理字段不匹配（${fields}），原历史保留。`);
  }
  const parsed = wire.data;
  const originals = new Map<string, SummarySource>();
  for (const source of sources) {
    cancelled(signal);
    parse(identifier, source.id, '历史整理可见来源标识无效，原历史保留。');
    parse(role, source.role, '历史整理可见来源角色无效，原历史保留。');
    parse(origin, source.origin, '历史整理可见来源类别无效，原历史保留。');
    if (originals.has(source.id)) invalid('历史整理可见来源重复，原历史保留。');
    originals.set(source.id, source);
  }
  const units = new Map<string, ConversationCitationUnit>(),
    byMessage = new Map<string, ConversationCitationUnit[]>();
  const coordinates = new Map<string, string>();
  for (const rawUnit of binding.units) {
    cancelled(signal);
    const unit = parse(unitSchema, rawUnit, '历史整理原始分段字段不匹配，原历史保留。');
    const source = originals.get(unit.messageId);
    if (
      !source ||
      source.role !== unit.role ||
      unit.part >= unit.parts ||
      unitDigest(unit) !== unit.hash
    )
      invalid('历史整理原始分段哈希或来源无法核验，原历史保留。');
    const coordinate = `${unit.messageId}:${unit.part}`;
    if (units.has(unit.hash) || coordinates.has(coordinate))
      invalid('历史整理原始分段身份重复，原历史保留。');
    coordinates.set(coordinate, unit.hash);
    units.set(unit.hash, unit);
    const list = byMessage.get(unit.messageId) ?? [];
    if (list.length && list[0].parts !== unit.parts)
      invalid('历史整理同一来源分段总数冲突，原历史保留。');
    list.push(unit);
    byMessage.set(unit.messageId, list);
  }

  function addUnit(
    target: Selection,
    id: string,
    part: { part: number; parts: number; hash: string },
  ) {
    const unit = units.get(part.hash),
      source = originals.get(id);
    if (
      !source ||
      !unit ||
      unit.messageId !== id ||
      unit.role !== source.role ||
      unit.part !== part.part ||
      unit.parts !== part.parts
    )
      invalid('历史整理引用来源或分段无法核验，原历史保留。');
    target.ids.add(id);
    target.units.set(unit.hash, unit);
    if (trueUser(source)) target.authority = 'user';
  }
  function verifyResolved(result: Complete): Selection {
    const selected = selection();
    if (!result.sources.length || result.sourceCount !== result.sources.length)
      invalid('历史整理引用图来源计数不一致，原历史保留。');
    let partCount = 0;
    for (const source of result.sources) {
      cancelled(signal);
      const original = originals.get(source.messageId);
      if (
        !original ||
        selected.ids.has(source.messageId) ||
        source.role !== original.role ||
        source.origin !== original.origin ||
        source.authority !== sourceAuthority(original) ||
        !source.parts.length
      )
        invalid('历史整理引用图包含不可见来源或角色冲突，原历史保留。');
      for (const part of source.parts) {
        addUnit(selected, source.messageId, part);
        const unit = units.get(part.hash)!;
        // Historical fork prefixes may keep their original session and byteLimit.
        // Graph.resolve has authenticated those originals; only visible exact Units
        // may be inherited, never invisible messages from the same project.
        if (
          part.end - part.offset !== unit.text.length ||
          part.textSha256 !== textDigest(unit.text)
        )
          invalid('历史整理引用图原始分段范围或正文哈希冲突，原历史保留。');
        partCount++;
      }
    }
    if (result.partCount !== partCount || result.authority !== selected.authority)
      invalid('历史整理引用图权限或分段计数不一致，原历史保留。');
    return selected;
  }

  const catalog = new Map<string, Selection>(),
    resolved = new Map<string, Complete>();
  for (const rawCitation of binding.catalog) {
    cancelled(signal);
    const citation = parse(citationSchema, rawCitation, '历史整理引用目录字段不匹配，原历史保留。');
    if (catalog.has(citation.ref)) invalid('历史整理引用目录重复，原历史保留。');
    let selected: Selection;
    if ('citationRef' in citation) {
      if (!graph) invalid('历史整理引用图不可用，原历史保留。');
      const result =
        resolved.get(citation.citationRef) ?? resolveComplete(graph, citation.citationRef, signal);
      resolved.set(citation.citationRef, result);
      selected = verifyResolved(result);
      if (citation.sourceCount !== selected.ids.size || citation.authority !== selected.authority)
        invalid('历史整理引用图目录计数或权限不一致，原历史保留。');
      selected.roots.add(citation.citationRef);
    } else {
      selected = selection();
      for (const source of citation.sources) {
        const original = originals.get(source.messageId);
        if (
          !original ||
          source.role !== original.role ||
          source.origin !== original.origin ||
          source.authority !== sourceAuthority(original)
        )
          invalid('历史整理引用目录角色或权限无法核验，原历史保留。');
        for (const part of source.parts) addUnit(selected, source.messageId, part);
      }
    }
    catalog.set(citation.ref, selected);
  }
  const unsupportedClaims: number[] = [];
  const selections = parsed.items.map((item, index) => {
    cancelled(signal);
    const selected = selection();
    if ('sourceIds' in item) {
      for (const id of item.sourceIds) {
        const parts = byMessage.get(id);
        if (!parts?.length) invalid('历史整理引用了未知原始消息，原历史保留。');
        for (const part of parts) addUnit(selected, id, part);
      }
    } else {
      for (const ref of item.sourceRefs) {
        const target = catalog.get(ref);
        if (!target) invalid('历史整理引用了未知短引用，原历史保留。');
        combine(selected, target);
      }
    }
    if ((item.kind === 'goal' || item.kind === 'constraint') && selected.authority !== 'user')
      unsupportedClaims.push(index);
    if (
      (selected.ids.size > 4 ||
        selected.roots.size ||
        ('sourceRefs' in item && item.sourceRefs.length > 4)) &&
      !graph
    )
      invalid('历史整理需要完整引用图，原历史保留。');
    return selected;
  });
  if (unsupportedClaims.length)
    invalid('历史整理目标或约束没有真实用户来源，原历史保留。', {
      reason: 'data_authority_claim',
      itemIndexes: unsupportedClaims,
    });
  const requiresGraph = selections.map((selected, index) => {
    const item = parsed.items[index];
    return (
      selected.ids.size > 4 ||
      !!selected.roots.size ||
      ('sourceRefs' in item && item.sourceRefs.length > 4)
    );
  });
  // Check the exact model-visible representation before creating any graph nodes.
  const projected: StoredConversationMemoryItem[] = parsed.items.map((item, index) => {
    const selected = selections[index];
    return requiresGraph[index]
      ? { kind: item.kind, text: item.text, citationRef: 'pending' }
      : { kind: item.kind, text: item.text, sourceIds: [...selected.ids] };
  });
  let visibleChars = JSON.stringify(modelVisibleSummaryItems(projected)).length;
  const compacted = new Set<number>();
  if (visibleChars > maxChars && graph) {
    // Only provenance representation changes. Select the largest measurable
    // metadata savings first, without merging/reordering text or inventing refs.
    const savings = projected
      .flatMap((item, index) => {
        if ('citationRef' in item) return [];
        const old = JSON.stringify(item).length;
        const compact = JSON.stringify({
          kind: item.kind,
          text: item.text,
          sourceRef: 'm' + index,
        }).length;
        return old > compact ? [{ index, savings: old - compact }] : [];
      })
      .sort((a, b) => b.savings - a.savings || a.index - b.index);
    for (const candidate of savings) {
      cancelled(signal);
      const item = projected[candidate.index];
      projected[candidate.index] = { kind: item.kind, text: item.text, citationRef: 'pending' };
      compacted.add(candidate.index);
      visibleChars = JSON.stringify(modelVisibleSummaryItems(projected)).length;
      if (visibleChars <= maxChars) break;
    }
  }
  if (visibleChars > maxChars)
    invalid(`历史整理正文超过 ${maxChars} 字符，原历史保留。`, {
      reason: 'visible_budget_exceeded',
      visibleChars,
      maxChars,
    });

  const leaves = new Map<string, string>();
  const provenance: LineageSummaryNormalization['provenance'] = {
    version: 1,
    itemSources: [],
    notes: [],
  };
  const items: StoredConversationMemoryItem[] = parsed.items.map((item, index) => {
    cancelled(signal);
    const selected = selections[index],
      useGraph = requiresGraph[index] || compacted.has(index);
    let partCount = selected.units.size;
    let result: StoredConversationMemoryItem;
    if (useGraph) {
      const refs = new Set(selected.roots);
      // Existing roots already preserve all their original leaves. Only create
      // leaves not covered by one of those roots, keeping repeated generations small.
      const covered = new Set<string>();
      for (const ref of selected.roots)
        for (const source of resolved.get(ref)!.sources)
          for (const part of source.parts) covered.add(part.hash);
      for (const unit of selected.units.values()) {
        if (covered.has(unit.hash)) continue;
        cancelled(signal);
        let ref = leaves.get(unit.hash);
        if (!ref) {
          ref = graph!.leaf({ sessionId, unit, byteLimit }, signal).ref;
          leaves.set(unit.hash, ref);
        }
        refs.add(ref);
      }
      const root = graph!.union([...refs], signal);
      const final = resolveComplete(graph!, root.ref, signal),
        verified = verifyResolved(final);
      if (
        verified.ids.size !== selected.ids.size ||
        verified.units.size !== selected.units.size ||
        [...selected.ids].some((id) => !verified.ids.has(id)) ||
        [...selected.units.keys()].some((hash) => !verified.units.has(hash))
      )
        invalid('历史整理引用图未完整保留原始来源，原历史保留。');
      partCount = final.partCount;
      result = { kind: item.kind, text: item.text, citationRef: root.ref };
      provenance.notes.push(
        `item ${index}: ${selected.ids.size} original sources retained in a citation graph; text unchanged.`,
      );
      if (compacted.has(index))
        provenance.notes.push(
          `item ${index}: verified citation metadata compacted to fit the unchanged ${maxChars}-character model budget; no statement removed.`,
        );
    } else result = { kind: item.kind, text: item.text, sourceIds: [...selected.ids] };
    provenance.itemSources.push({
      index,
      sourceCount: selected.ids.size,
      partCount,
      graph: useGraph,
      authority: selected.authority,
    });
    return result;
  });
  cancelled(signal);
  return { items, visibleChars, provenance };
}
