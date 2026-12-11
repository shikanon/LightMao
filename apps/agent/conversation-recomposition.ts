import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { Mode } from '../../packages/shared/types.ts';
import { maxGoalRecoverySummaryVisibleChars } from '../../packages/shared/model-budget.ts';
import {
  maxGoalSummaryVisibleChars,
  modelVisibleSummaryItems,
  standardSummaryVisibleChars,
  storedConversationMemoryItemSchema,
  type StoredConversationMemoryItem,
} from './conversation-summary-lineage.ts';

export const CONVERSATION_RECOMPOSITION_OPERATION_VERSION = 'host-previous-only-recomposition-v1';
/** Archive protocols are immutable. New planning uses an explicit version so a
 * later host never reinterprets a paid V1 response as another operation. */
export const CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION =
  'host-previous-reported-group-v2';
export type RecompositionOperationVersion =
  | typeof CONVERSATION_RECOMPOSITION_OPERATION_VERSION
  | typeof CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION;
export function isRecompositionOperationVersion(
  value: unknown,
): value is RecompositionOperationVersion {
  return (
    value === CONVERSATION_RECOMPOSITION_OPERATION_VERSION ||
    value === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION
  );
}
export const CONVERSATION_RECOMPOSITION_KINDS = {
  work: 'conversation-work-recomposition',
  link: 'conversation-work-recomposition-link',
} as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const kind = z.enum(['goal', 'constraint', 'decision', 'reported', 'pending']);
const text = z
  .string()
  .min(1)
  .refine((value) => !!value.trim());
const scopeSchema = z
  .object({ ownerId: id, projectId: id, sessionId: id, mode: z.enum(['ark', 'demo']) })
  .strict();
const refSchema = z
  .object({
    kind: z.enum(['conversation-work', CONVERSATION_RECOMPOSITION_KINDS.work]),
    id: sha,
    sha256: sha,
  })
  .strict();
const workItemsSchema = z.array(storedConversationMemoryItemSchema).min(1)
  .refine((items) => JSON.stringify(modelVisibleSummaryItems(items)).length <= maxGoalRecoverySummaryVisibleChars);
const workFields = {
  id: sha,
  projectId: id,
  mode: z.enum(['ark', 'demo']),
  at: z.iso.datetime(),
  unitHashes: z.array(sha).min(1),
  items: workItemsSchema,
  sha256: sha,
};
const workSchema = z.object(workFields).strict();
const witnessSchema = z
  .object({ attemptId: sha, inputArchiveSha256: sha, responseArchiveSha256: sha })
  .strict();
const proofSchema = z
  .object({
    attemptId: sha,
    inputArchiveSha256: sha,
    responseArchiveSha256: sha,
    witnessAttemptId: sha,
    planSha256: sha,
  })
  .strict();

export type Scope = z.infer<typeof scopeSchema>;
export type WorkRef = z.infer<typeof refSchema>;
export type Witness = z.infer<typeof witnessSchema>;
export type Proof = z.infer<typeof proofSchema>;
export interface Work {
  id: string;
  projectId: string;
  mode: Mode;
  at: string;
  unitHashes: string[];
  items: StoredConversationMemoryItem[];
  sha256: string;
}
type Previous = {
  kind: StoredConversationMemoryItem['kind'];
  text: string;
  sourceRef: string;
  sourceIds?: string[];
};
type Payload = Record<string, unknown> & {
  previous: Previous[];
  sourceParts: unknown[];
  citationCatalog: Record<string, unknown>[];
  maxChars: number;
};
export interface ReadyPlan {
  version: 1;
  operationVersion: RecompositionOperationVersion;
  scope: Scope;
  sourceRef: WorkRef;
  work: Work;
  witness: Witness;
  payload: Payload;
  maxChars: number;
  visibleTarget: number;
  textTarget: number;
  protectedRefs: string[];
  rewritableRefs: string[];
  inputText: string;
  sha256: string;
}
export interface DerivedWork extends Work {
  version: 1;
  scope: Scope;
  sourceRef: WorkRef;
  proof: Proof;
  maxChars: number;
  visibleTarget: number;
}
export type Validation = (
  witness: Readonly<
    | {
        phase: 'source';
        scope: Scope;
        sourceRef: WorkRef;
        sourceWork: Work;
        work: Work;
        proof: null;
      }
    | {
        phase: 'recomposition';
        scope: Scope;
        sourceRef: WorkRef;
        sourceWork: Work;
        work: DerivedWork;
        proof: Proof;
      }
  >,
) => { status: 'verified' } | { status: 'invalid' | 'unknown'; reason?: string };
const derivedSchema = z
  .object({
    ...workFields,
    version: z.literal(1),
    scope: scopeSchema,
    sourceRef: refSchema,
    proof: proofSchema,
    maxChars: z.number().int().positive().max(maxGoalSummaryVisibleChars),
    visibleTarget: z.number().int().positive().max(Math.floor(maxGoalSummaryVisibleChars * 0.8)),
  })
  .strict();
const linkSchema = z
  .object({
    version: z.literal(1),
    id: sha,
    scope: scopeSchema,
    sourceRef: refSchema,
    childRef: refSchema.extend({ kind: z.literal(CONVERSATION_RECOMPOSITION_KINDS.work) }),
    sha256: sha,
  })
  .strict();
type Link = z.infer<typeof linkSchema>;

export class ConversationRecompositionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ConversationRecompositionError';
  }
}
function must(value: unknown, code: string, message: string): asserts value {
  if (!value) throw new ConversationRecompositionError(code, message);
}
function parsed<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  must(result.success, 'RECOMPOSITION_INVALID', label + ' is invalid');
  return result.data;
}
// Legacy Work seals retain their original JSON property order. New operation
// IDs use a canonical digest so different callers cannot invent another key.
const legacyDigest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ordered = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(ordered)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, child]) => [key, ordered(child)]),
        )
      : value;
export const conversationRecompositionDigest = (value: unknown) => legacyDigest(ordered(value));
const eq = (a: unknown, b: unknown) =>
  conversationRecompositionDigest(a) === conversationRecompositionDigest(b);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function frozen<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}
function seal(value: { sha256: string }, legacy = false) {
  const { sha256, ...body } = value;
  must(
    (legacy ? legacyDigest(body) : conversationRecompositionDigest(body)) === sha256,
    'RECOMPOSITION_CORRUPT',
    'Recomposition/Work seal differs',
  );
}
function checkWork(work: Work, ref: WorkRef, scope: Scope) {
  parsed(ref.kind === 'conversation-work' ? workSchema : derivedSchema, work, 'Source Work');
  seal(work, true);
  must(
    work.id === ref.id &&
      work.sha256 === ref.sha256 &&
      work.projectId === scope.projectId &&
      work.mode === scope.mode,
    'RECOMPOSITION_SCOPE',
    'Source Work identity/project/mode differs',
  );
  if (ref.kind === 'conversation-work')
    must(
      work.id ===
        legacyDigest({
          owner: scope.ownerId,
          project: scope.projectId,
          units: work.unitHashes,
          mode: work.mode,
        }),
      'RECOMPOSITION_SCOPE',
      'Legacy Work prefix identity differs',
    );
}
export function conversationRecompositionAttemptId(options: {
  scope: Scope;
  sourceRef: WorkRef;
  witness: Witness;
  operationVersion?: RecompositionOperationVersion;
}) {
  const operationVersion = options.operationVersion || CONVERSATION_RECOMPOSITION_OPERATION_VERSION;
  must(
    isRecompositionOperationVersion(operationVersion),
    'RECOMPOSITION_INVALID',
    'Unknown recomposition protocol',
  );
  return conversationRecompositionDigest({
    operationVersion,
    scope: parsed(scopeSchema, options.scope, 'Scope'),
    sourceRef: parsed(refSchema, options.sourceRef, 'Source ref'),
    witness: parsed(witnessSchema, options.witness, 'Failure witness'),
  });
}
const uncertain =
  /\b(?:unknown|unconfirmed|unverified|uncertain|unresolved|not[_ -]?started|resubmit|retry|billing|fee|fees|charge|payment)\b|未知|未确认|未核验|待核对|费用|计费|收费|重发|重提|重试|重复提交|投递未明|回执未明/iu;
export function hasUnresolvedConversationMemoryRisk(text: string) {
  return uncertain.test(text);
}

const protectedItem = (
  item: StoredConversationMemoryItem,
  version: RecompositionOperationVersion,
) =>
  ['goal', 'constraint', 'pending'].includes(item.kind) ||
  (version === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION && item.kind === 'decision') ||
  hasUnresolvedConversationMemoryRisk(item.text);
export function isProtectedConversationMemoryItem(item: StoredConversationMemoryItem) {
  return protectedItem(item, CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION);
}
const shortest = (items: readonly { kind: string; text: string }[]) =>
  JSON.stringify(
    items.map((item, index) => ({ kind: item.kind, text: item.text, sourceRef: 'm' + index })),
  ).length;

/** View-only sizing telemetry; never appended to existing sealed plans. */
export function conversationRecompositionPressure(
  items: readonly StoredConversationMemoryItem[],
  visibleTarget: number,
  version: RecompositionOperationVersion = CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION,
) {
  const protectedItems = items.filter(item => protectedItem(item, version));
  const protectedVisibleChars = shortest(protectedItems);
  return {
    protectedItems: protectedItems.length,
    rewritableItems: items.length - protectedItems.length,
    protectedVisibleChars,
    visibleTarget,
    protectedUsage: protectedVisibleChars / Math.max(visibleTarget, 1),
  };
}


/** Previous-only host operation. The caller has already checked original Units
 * and citation authority; normalization still verifies that exact closure. */
export function planConversationRecomposition(options: {
  scope: Scope;
  sourceRef: WorkRef;
  work: Work;
  payload: unknown;
  maxChars: number;
  witness: Witness;
  operationVersion?: RecompositionOperationVersion;
}):
  | { status: 'ready'; plan: ReadyPlan }
  | {
      status: 'not_compressible';
      reason: 'nothing_to_rewrite' | 'protected_budget';
      protectedVisibleChars: number;
      visibleTarget: number;
    } {
  const scope = parsed(scopeSchema, options.scope, 'Scope'),
    sourceRef = parsed(refSchema, options.sourceRef, 'Source ref'),
    witness = parsed(witnessSchema, options.witness, 'Failure witness');
  const operationVersion = options.operationVersion || CONVERSATION_RECOMPOSITION_OPERATION_VERSION;
  must(
    isRecompositionOperationVersion(operationVersion),
    'RECOMPOSITION_INVALID',
    'Unknown recomposition protocol',
  );
  const protect = (item: StoredConversationMemoryItem) => protectedItem(item, operationVersion);
  checkWork(options.work, sourceRef, scope);
  const limit = operationVersion === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION
    ? maxGoalSummaryVisibleChars
    : standardSummaryVisibleChars;
  const maxChars = parsed(
    z.number().int().positive().max(limit),
    options.maxChars,
    'Visible budget',
  );
  const payload = clone(options.payload) as Payload;
  must(
    !!payload &&
      typeof payload === 'object' &&
      Array.isArray(payload.previous) &&
      Array.isArray(payload.sourceParts) &&
      payload.sourceParts.length === 0 &&
      Array.isArray(payload.citationCatalog) &&
      payload.maxChars === maxChars &&
      payload.previous.length === options.work.items.length &&
      payload.citationCatalog.length === options.work.items.length,
    'RECOMPOSITION_INVALID',
    'A complete verified previous-only citation payload is required',
  );
  const protectedRefs: string[] = [],
    rewritableRefs: string[] = [];
  options.work.items.forEach((item, index) => {
    const ref = 'p' + index,
      previous = payload.previous[index],
      citation = payload.citationCatalog[index];
    must(
      previous?.sourceRef === ref &&
        previous.kind === item.kind &&
        previous.text === item.text &&
        citation?.ref === ref,
      'RECOMPOSITION_INVALID',
      'Previous item or pRef order differs from verified Work',
    );
    if ('citationRef' in item)
      must(
        citation.citationRef === item.citationRef && previous.sourceIds === undefined,
        'RECOMPOSITION_INVALID',
        'Previous graph reference differs',
      );
    else
      must(
        eq(previous.sourceIds, item.sourceIds) &&
          Array.isArray(citation.sources) &&
          eq(
            (citation.sources as { messageId: string }[]).map((source) => source.messageId).sort(),
            [...new Set(item.sourceIds)].sort(),
          ),
        'RECOMPOSITION_INVALID',
        'Previous source closure differs',
      );
    (protect(item) ? protectedRefs : rewritableRefs).push(ref);
  });
  const visibleTarget = Math.floor(maxChars * 0.8);
  const protectedItems = options.work.items.filter(protect),
    protectedVisibleChars = shortest(protectedItems);
  if (!rewritableRefs.length)
    return {
      status: 'not_compressible',
      reason: 'nothing_to_rewrite',
      protectedVisibleChars,
      visibleTarget,
    };
  const groups = [
    ...new Set(options.work.items.filter((item) => !protect(item)).map((item) => item.kind)),
  ];
  const minimum = shortest([...protectedItems, ...groups.map((kind) => ({ kind, text: 'x' }))]);
  const protectedTextChars = protectedItems.reduce((sum, item) => sum + item.text.length, 0);
  const preferredTextTarget = Math.min(
    operationVersion === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION ? 600 : Infinity,
    Math.floor(maxChars * 0.65) - protectedTextChars,
    visibleTarget - minimum + groups.length,
  );
  // Older successful plans must reconstruct byte-for-byte. For a Goal plan
  // that the reserve would reject, the exact serialized headroom is safe.
  const textTarget = operationVersion === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION &&
    maxChars > standardSummaryVisibleChars && preferredTextTarget < groups.length
    ? Math.min(600, visibleTarget - minimum + groups.length)
    : preferredTextTarget;
  if (minimum > visibleTarget || textTarget < groups.length)
    return {
      status: 'not_compressible',
      reason: 'protected_budget',
      protectedVisibleChars,
      visibleTarget,
    };
  const operation = {
    version: operationVersion,
    name: 'recompose_previous_working_memory',
    composition: 'host_preserved_protected_plus_model_rewritten',
    sourceRef,
    witness,
    newlyConsumedUnits: 0,
  };
  const inputText = JSON.stringify(
    operationVersion === CONVERSATION_RECOMPOSITION_OPERATION_VERSION
      ? { ...payload, operation, protectedRefs, rewritableRefs, visibleTarget, textTarget }
      : {
          operation,
          groups: [
            {
              kind: 'reported',
              sourceRefs: rewritableRefs,
              maxTextChars: textTarget,
              originals: rewritableRefs.map((sourceRef) => ({
                sourceRef,
                text: payload.previous[Number(sourceRef.slice(1))].text,
              })),
            },
          ],
          // Full provenance remains bound to the exact request without exposing
          // the protected statements to a model that cannot rewrite them.
          citationCatalog: payload.citationCatalog,
          sourceParts: [],
          maxChars,
          protectedRefs,
          rewritableRefs,
          visibleTarget,
          textTarget,
        },
  );
  const body = {
    version: 1 as const,
    operationVersion,
    scope,
    sourceRef,
    work: clone(options.work),
    witness,
    payload,
    maxChars,
    visibleTarget,
    textTarget,
    protectedRefs,
    rewritableRefs,
    inputText,
  };
  return {
    status: 'ready',
    plan: frozen({ ...body, sha256: conversationRecompositionDigest(body) }) as ReadyPlan,
  };
}

/** No graph/storage writes and no repair of the model reply. Protected originals
 * are added by the declared host operation, never attributed to model output. */
export function composeConversationRecomposition(options: { plan: ReadyPlan; value: unknown }) {
  const { plan } = options;
  seal(plan);
  const replanned = planConversationRecomposition(plan);
  must(
    replanned.status === 'ready' && replanned.plan.sha256 === plan.sha256,
    'RECOMPOSITION_INVALID',
    'Plan does not match the exact verified source and input',
  );
  let raw = options.value;
  if (typeof raw === 'string') {
    must(
      Buffer.byteLength(raw) <= 128000,
      'RECOMPOSITION_INVALID',
      'Unbounded recomposition reply',
    );
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new ConversationRecompositionError(
        'RECOMPOSITION_INVALID',
        'Recomposition reply is not complete JSON',
      );
    }
  }
  const output = parsed(
    z
      .object({
        items: z
          .array(
            z
              .object({
                kind,
                text: text.max(600),
                sourceRefs: z.array(z.string()).min(1).max(plan.rewritableRefs.length),
              })
              .strict(),
          )
          .max(plan.visibleTarget),
      })
      .strict(),
    raw,
    'Recomposition reply',
  );
  const allowed = new Set(plan.rewritableRefs),
    covered = new Set<string>();
  const records = output.items.map((item, order) => {
    must(
      new Set(item.sourceRefs).size === item.sourceRefs.length,
      'RECOMPOSITION_COVERAGE',
      'Duplicate pRef in one rewritten item',
    );
    for (const ref of item.sourceRefs) {
      must(
        allowed.has(ref),
        'RECOMPOSITION_COVERAGE',
        'Protected/unknown/new-source references cannot be rewritten',
      );
      must(
        plan.payload.previous[Number(ref.slice(1))].kind === item.kind,
        'RECOMPOSITION_KIND',
        'Merged references must keep the same kind',
      );
      covered.add(ref);
    }
    return { item, index: Math.min(...item.sourceRefs.map((ref) => Number(ref.slice(1)))), order };
  });
  must(
    plan.rewritableRefs.every((ref) => covered.has(ref)),
    'RECOMPOSITION_COVERAGE',
    'Rewritten reply omitted an original pRef',
  );
  if (plan.operationVersion === CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION)
    must(
      output.items.length === 1 &&
        output.items[0].kind === 'reported' &&
        output.items[0].text.length <= plan.textTarget &&
        eq(output.items[0].sourceRefs, plan.rewritableRefs),
      'RECOMPOSITION_GROUP',
      'Reported-group reply must merge every given pRef once within its text target',
    );
  for (const ref of plan.protectedRefs) {
    const index = Number(ref.slice(1)),
      previous = plan.work.items[index];
    records.push({
      item: { kind: previous.kind, text: previous.text, sourceRefs: [ref] },
      index,
      order: -1,
    });
  }
  records.sort((a, b) => a.index - b.index || a.order - b.order);
  const items = records.map((record) => record.item),
    minimumVisibleChars = shortest(items);
  must(
    minimumVisibleChars <= plan.visibleTarget,
    'RECOMPOSITION_BUDGET',
    'Recomposition still exceeds the reserved visible target',
  );
  return {
    items,
    visibleTarget: plan.visibleTarget,
    normalizationMaxChars: plan.visibleTarget,
    minimumVisibleChars,
    operation: 'host_preserved_protected_plus_model_rewritten' as const,
  };
}

const reference = (work: Work, kind: WorkRef['kind']): WorkRef => ({
  kind,
  id: work.id,
  sha256: work.sha256,
});
const linkId = (scope: Scope, sourceRef: WorkRef) =>
  conversationRecompositionDigest({
    version: 'conversation-work-recomposition-link-v1',
    scope,
    sourceRef,
  });
function childIdentity(work: Omit<DerivedWork, 'id' | 'sha256' | 'at'>) {
  return conversationRecompositionDigest({
    protocol: 'conversation-work-recomposition-v1',
    ...work,
  });
}

/** Caller owns BEGIN IMMEDIATE/COMMIT/ROLLBACK. Mandatory synchronous host proof
 * validation authenticates original archive terminal state and normalization;
 * self-reported hashes alone never authorize a derived checkpoint. */
export class ConversationRecompositionStore {
  constructor(private store: Store) {
    for (const [name, kind] of Object.entries(CONVERSATION_RECOMPOSITION_KINDS))
      store.db
        .exec(`CREATE TRIGGER IF NOT EXISTS immutable_conversation_recomposition_${name}_update BEFORE UPDATE ON records WHEN OLD.kind='${kind}' BEGIN SELECT RAISE(ABORT,'immutable conversation recomposition'); END;
        CREATE TRIGGER IF NOT EXISTS immutable_conversation_recomposition_${name}_delete BEFORE DELETE ON records WHEN OLD.kind='${kind}' BEGIN SELECT RAISE(ABORT,'immutable conversation recomposition'); END;`);
  }
  private row(kind: string, id: string, owner: string): unknown | undefined {
    const row = this.store.db
      .prepare('SELECT owner,data FROM records WHERE kind=? AND id=?')
      .get(kind, id) as { owner: string; data: string } | undefined;
    if (!row) return;
    must(row.owner === owner, 'RECOMPOSITION_SCOPE', 'Record belongs to another owner');
    try {
      return JSON.parse(row.data);
    } catch {
      throw new ConversationRecompositionError(
        'RECOMPOSITION_CORRUPT',
        'Invalid recomposition JSON',
      );
    }
  }
  private validate(callback: Validation, witness: Parameters<Validation>[0]) {
    must(
      typeof callback === 'function',
      'RECOMPOSITION_PROOF_UNVERIFIED',
      'A host proof validator is required',
    );
    const result = callback(frozen(clone(witness)) as Parameters<Validation>[0]);
    must(
      result?.status === 'verified' && typeof (result as { then?: unknown }).then !== 'function',
      'RECOMPOSITION_PROOF_UNVERIFIED',
      'Original scope/proof/normalization is not verified',
    );
  }
  private link(scope: Scope, sourceRef: WorkRef): Link | undefined {
    const raw = this.row(
      CONVERSATION_RECOMPOSITION_KINDS.link,
      linkId(scope, sourceRef),
      scope.ownerId,
    );
    if (raw === undefined) {
      const orphan = this.store.db
        .prepare(
          `SELECT 1 FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.scope.projectId')=? AND json_extract(data,'$.scope.sessionId')=? AND json_extract(data,'$.scope.mode')=? AND json_extract(data,'$.sourceRef.kind')=? AND json_extract(data,'$.sourceRef.id')=? AND json_extract(data,'$.sourceRef.sha256')=? LIMIT 1`,
        )
        .get(
          CONVERSATION_RECOMPOSITION_KINDS.work,
          scope.ownerId,
          scope.projectId,
          scope.sessionId,
          scope.mode,
          sourceRef.kind,
          sourceRef.id,
          sourceRef.sha256,
        );
      must(!orphan, 'RECOMPOSITION_CORRUPT', 'Derived Work exists without its immutable link');
      return;
    }
    const link = parsed(linkSchema, raw, 'Recomposition link');
    seal(link);
    must(
      link.id === linkId(scope, sourceRef) &&
        eq(link.scope, scope) &&
        eq(link.sourceRef, sourceRef),
      'RECOMPOSITION_SCOPE',
      'Link scope/source differs',
    );
    return link;
  }
  private source(scope: Scope, ref: WorkRef, validate: Validation): Work {
    let current = ref;
    const active = new Set<string>(),
      descendants: { ref: WorkRef; work: DerivedWork }[] = [];
    for (;;) {
      const key = current.kind + ':' + current.id;
      must(!active.has(key), 'RECOMPOSITION_CYCLE', 'Recomposition ancestry is cyclic');
      active.add(key);
      const raw = this.row(current.kind, current.id, scope.ownerId);
      must(raw !== undefined, 'RECOMPOSITION_CORRUPT', 'Source Work/history is missing');
      let work = raw as Work;
      checkWork(work, current, scope);
      if (current.kind === 'conversation-work') {
        this.validate(validate, {
          phase: 'source',
          scope,
          sourceRef: current,
          sourceWork: work,
          work,
          proof: null,
        });
        for (const descendant of descendants.reverse()) {
          const link = this.link(scope, current);
          must(
            link && eq(link.childRef, descendant.ref),
            'RECOMPOSITION_CORRUPT',
            'Derived Work is not the unique linked child',
          );
          this.checkDerived(scope, current, work, descendant.work, validate);
          current = descendant.ref;
          work = descendant.work;
        }
        return work;
      }
      const derived = work as DerivedWork;
      must(eq(derived.scope, scope), 'RECOMPOSITION_SCOPE', 'Derived scope/session differs');
      descendants.push({ ref: current, work: derived });
      current = derived.sourceRef;
    }
  }
  private checkDerived(
    scope: Scope,
    sourceRef: WorkRef,
    sourceWork: Work,
    work: DerivedWork,
    validate: Validation,
  ) {
    const { id, sha256, at, ...identity } = work;
    must(
      work.id === childIdentity(identity) &&
        eq(work.scope, scope) &&
        eq(work.sourceRef, sourceRef) &&
        eq(work.unitHashes, sourceWork.unitHashes) &&
        work.projectId === sourceWork.projectId &&
        work.mode === sourceWork.mode &&
        work.visibleTarget === Math.floor(work.maxChars * 0.8) &&
        JSON.stringify(modelVisibleSummaryItems(work.items)).length <= work.visibleTarget,
      'RECOMPOSITION_CORRUPT',
      'Derived Work identity/prefix/visible budget differs',
    );
    const remaining = work.items.map((item) => ({ kind: item.kind, text: item.text }));
    for (const original of sourceWork.items.filter((item) =>
      protectedItem(item, CONVERSATION_RECOMPOSITION_OPERATION_VERSION),
    )) {
      const match = remaining.findIndex(
        (item) => item.kind === original.kind && item.text === original.text,
      );
      must(
        match >= 0,
        'RECOMPOSITION_PROTECTED',
        'Protected original kind/text was removed or rewritten',
      );
      remaining.splice(match, 1);
    }
    this.validate(validate, {
      phase: 'recomposition',
      scope,
      sourceRef,
      sourceWork,
      work,
      proof: work.proof,
    });
  }
  /** Exact historical lookup; authenticate ancestry but never follow a newer
   * equal-prefix child while reconstructing an archived request. */
  read(options: { scope: Scope; ref: WorkRef; validate: Validation }): Work {
    const scope = parsed(scopeSchema, options.scope, 'Scope'),
      ref = parsed(refSchema, options.ref, 'Work ref');
    return this.source(scope, ref, options.validate);
  }
  resolve(options: { scope: Scope; rootRef: WorkRef; validate: Validation }) {
    const scope = parsed(scopeSchema, options.scope, 'Scope'),
      rootRef = parsed(refSchema, options.rootRef, 'Root ref');
    let ref = rootRef,
      work = this.read({ scope, ref, validate: options.validate });
    const chain: WorkRef[] = [],
      active = new Set<string>([ref.kind + ':' + ref.id]);
    for (;;) {
      const link = this.link(scope, ref);
      if (!link) return { ref, work, chain };
      const key = link.childRef.kind + ':' + link.childRef.id;
      must(!active.has(key), 'RECOMPOSITION_CYCLE', 'Recomposition link chain is cyclic');
      active.add(key);
      const raw = this.row(link.childRef.kind, link.childRef.id, scope.ownerId);
      must(raw !== undefined, 'RECOMPOSITION_CORRUPT', 'Linked child/history is missing');
      const child = raw as DerivedWork;
      checkWork(child, link.childRef, scope);
      this.checkDerived(scope, ref, work, child, options.validate);
      chain.push(link.childRef);
      ref = link.childRef;
      work = child;
    }
  }
  append(options: {
    scope: Scope;
    sourceRef: WorkRef;
    proof: Proof;
    items: StoredConversationMemoryItem[];
    at: string;
    maxChars: number;
    validate: Validation;
  }): DerivedWork {
    must(
      this.store.db.isTransaction,
      'RECOMPOSITION_TRANSACTION',
      'Root transaction is required before append',
    );
    const scope = parsed(scopeSchema, options.scope, 'Scope'),
      sourceRef = parsed(refSchema, options.sourceRef, 'Source ref'),
      proof = parsed(proofSchema, options.proof, 'Proof');
    const sourceWork = this.source(scope, sourceRef, options.validate);
    const maxChars = parsed(
      z.number().int().positive().max(maxGoalSummaryVisibleChars),
      options.maxChars,
      'Visible budget',
    );
    const identity = {
      projectId: scope.projectId,
      mode: scope.mode,
      unitHashes: [...sourceWork.unitHashes],
      items: parsed(
        workItemsSchema,
        options.items,
        'Normalized items',
      ) as StoredConversationMemoryItem[],
      version: 1 as const,
      scope,
      sourceRef,
      proof,
      maxChars,
      visibleTarget: Math.floor(maxChars * 0.8),
    };
    const body = {
      id: childIdentity(identity),
      ...identity,
      at: parsed(z.iso.datetime(), options.at, 'Timestamp'),
    };
    const candidate = { ...body, sha256: legacyDigest(body) };
    const existingLink = this.link(scope, sourceRef);
    if (existingLink) {
      must(
        existingLink.childRef.id === candidate.id,
        'RECOMPOSITION_CONFLICT',
        'Source already has another immutable child',
      );
      const existing = this.source(scope, existingLink.childRef, options.validate) as DerivedWork;
      return existing;
    }
    this.checkDerived(scope, sourceRef, sourceWork, candidate, options.validate);
    // The host callback is read-only: recheck the source after it runs, and do
    // all validation before any insertion. Caller rolls back any CAS conflict.
    const sourceAgain = this.row(sourceRef.kind, sourceRef.id, scope.ownerId);
    must(
      eq(sourceAgain, sourceWork),
      'RECOMPOSITION_CONFLICT',
      'Source changed during proof validation',
    );
    const linkBody = {
      version: 1 as const,
      id: linkId(scope, sourceRef),
      scope,
      sourceRef,
      childRef: reference(candidate, CONVERSATION_RECOMPOSITION_KINDS.work),
    };
    const link = { ...linkBody, sha256: conversationRecompositionDigest(linkBody) };
    for (const [kind, value] of [
      [CONVERSATION_RECOMPOSITION_KINDS.work, candidate],
      [CONVERSATION_RECOMPOSITION_KINDS.link, link],
    ] as const) {
      const result = this.store.db
        .prepare(
          'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
        )
        .run(kind, value.id, scope.ownerId, JSON.stringify(value));
      must(
        Number(result.changes) === 1,
        'RECOMPOSITION_CONFLICT',
        'Immutable recomposition append lost its CAS',
      );
    }
    return candidate;
  }
}
