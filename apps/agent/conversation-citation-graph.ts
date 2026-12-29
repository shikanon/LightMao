import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Store } from '../../packages/shared/store.ts';
import { type ChatMessage, type Run, type Session, isHistoricalUser } from '../../packages/shared/types.ts';

export const CONVERSATION_CITATION_NODE_KIND = 'conversation-citation-node';
export const CONVERSATION_CITATION_FANOUT = 4;

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const integer = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();
const origin = z.enum(['goal-supervisor', 'host-diagnostic', 'browser-delegation', 'personal-delegation']).optional();
const role = z.enum(['user', 'assistant']);
const outcome = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'sample',
  'unknown',
]);
const scopeSchema = z.object({ ownerId: identifier, projectId: identifier }).strict();
const unitSchema = z
  .object({
    messageId: identifier,
    role,
    part: integer,
    parts: positive,
    text: z.string(),
    outcome,
    hash: sha,
  })
  .strict();
const leafInputSchema = z
  .object({ sessionId: identifier, unit: unitSchema, byteLimit: positive })
  .strict();
const sourceSchema = z
  .object({
    sessionId: identifier,
    messageId: identifier,
    role,
    origin,
    messageSha256: sha,
    part: integer,
    parts: positive,
    unitHash: sha,
    byteLimit: positive,
    offset: integer,
    end: integer,
    textSha256: sha,
    outcome,
  })
  .strict();
const leafSchema = z
  .object({
    version: z.literal(1),
    scope: scopeSchema,
    kind: z.literal('leaf'),
    source: sourceSchema,
  })
  .strict();
const branchSchema = z
  .object({
    version: z.literal(1),
    scope: scopeSchema,
    kind: z.literal('branch'),
    children: z.array(sha).min(2).max(CONVERSATION_CITATION_FANOUT),
  })
  .strict();
const nodeSchema = z.discriminatedUnion('kind', [leafSchema, branchSchema]);
const recordSchema = z.object({ id: sha, sha256: sha, node: nodeSchema }).strict();
const messageSchema = z
  .object({
    id: identifier,
    role,
    origin,
    text: z.string(),
    runId: identifier.optional(),
    sample: z.boolean().optional(),
  })
  .passthrough();

export type ConversationCitationScope = z.infer<typeof scopeSchema>;
// Accept the existing Context Unit type, whose outcome is typed as string; runtime
// validation still permits only the named host outcomes above.
export type ConversationCitationUnit = Omit<z.infer<typeof unitSchema>, 'outcome'> & {
  outcome: string;
};
export type ConversationCitationNode = z.infer<typeof nodeSchema>;
export type ConversationCitationRecord = z.infer<typeof recordSchema>;
export type ConversationCitationRef = Readonly<{ ref: string; sha256: string }>;
export interface ConversationCitationSource {
  messageId: string;
  role: ChatMessage['role'];
  origin?: ChatMessage['origin'];
  messageSha256: string;
  authority: 'user' | 'data';
  parts: Array<{
    sessionId: string;
    part: number;
    parts: number;
    hash: string;
    byteLimit: number;
    offset: number;
    end: number;
    textSha256: string;
  }>;
}
export type ConversationCitationResolution =
  | {
      status: 'complete';
      ref: string;
      sha256: string;
      authority: 'user' | 'data';
      sourceCount: number;
      partCount: number;
      sources: ConversationCitationSource[];
      scannedNodes: number;
    }
  | {
      status: 'partial';
      ref: string;
      sha256: string;
      authority: 'unknown';
      sourceCountSoFar: number;
      partCountSoFar: number;
      cursor: string;
      scannedNodes: number;
    };

interface Traversal {
  root: string;
  frames: Array<{ ref: string; exit: boolean }>;
  active: Set<string>;
  done: Set<string>;
  leaves: Map<string, z.infer<typeof leafSchema>>;
  sources: Map<string, ConversationCitationSource>;
  verify?: string[];
  verifyIndex: number;
  scannedNodes: number;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error('Conversation citation operation cancelled.'), {
      name: 'AbortError',
      code: 'CITATION_CANCELLED',
    });
}
function parse<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const result = schema.safeParse(value);
  if (!result.success) fail(code, 'Invalid conversation citation structure.');
  return result.data;
}
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}
const digest = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(ordered(value)))
    .digest('hex');
const textDigest = (value: string) => createHash('sha256').update(value).digest('hex');
// Keep the old Context Unit hash order exactly; v1 Work/Memory hashes are untouched.
const unitDigest = (unit: Omit<ConversationCitationUnit, 'hash'>) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        messageId: unit.messageId,
        role: unit.role,
        part: unit.part,
        parts: unit.parts,
        text: unit.text,
        outcome: unit.outcome,
      }),
    )
    .digest('hex');

function pages(text: string, byteLimit: number, signal?: AbortSignal) {
  const result: Array<{ text: string; offset: number; end: number }> = [];
  let part = '',
    size = 0,
    offset = 0;
  for (const char of text) {
    cancelled(signal);
    const length = Buffer.byteLength(char);
    if (size + length > byteLimit && part) {
      result.push({ text: part, offset, end: offset + part.length });
      offset += part.length;
      part = '';
      size = 0;
    }
    part += char;
    size += length;
  }
  result.push({ text: part, offset, end: offset + part.length });
  return result;
}

/**
 * Host-only, owner/project-scoped provenance. Nodes contain hashes, never message text.
 * Links verify child integrity/scope; only a complete resolve verifies original sources
 * and supplies authority. New summaries can link previous roots without copying their
 * transitive source lists. No graph-depth limit is used.
 */
export class ConversationCitationGraph {
  private readonly scope: ConversationCitationScope;
  private readonly cursors = new Map<string, Traversal>();

  constructor(
    private readonly store: Store,
    scope: ConversationCitationScope,
  ) {
    this.scope = parse(scopeSchema, scope, 'CITATION_SCOPE_INVALID');
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_conversation_citation_update
      BEFORE UPDATE ON records WHEN OLD.kind='conversation-citation-node'
      BEGIN SELECT RAISE(ABORT,'immutable conversation citation node'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_conversation_citation_delete
      BEFORE DELETE ON records WHEN OLD.kind='conversation-citation-node'
      BEGIN SELECT RAISE(ABORT,'immutable conversation citation node'); END;
    `);
  }

  private source(sessionId: string, messageId: string, sessions?: Map<string, Session>) {
    const session =
      sessions?.get(sessionId) ?? this.store.get<Session>('session', sessionId, this.scope.ownerId);
    if (
      !session ||
      session.id !== sessionId ||
      session.projectId !== this.scope.projectId ||
      !Array.isArray(session.messages)
    )
      fail('CITATION_SOURCE_INVALID', 'Conversation citation source is not in this owner/project.');
    sessions?.set(sessionId, session);
    const found = session.messages.filter((message) => message && message.id === messageId);
    if (found.length !== 1)
      fail('CITATION_SOURCE_INVALID', 'Conversation citation source is missing or ambiguous.');
    const message = parse(messageSchema, found[0], 'CITATION_SOURCE_INVALID');
    // Match Context.sources exactly; a foreign/missing run is unknown, never read
    // without owner scope. Outcome is evidence, not an authority grant.
    const sourceOutcome = message.sample
      ? 'sample'
      : message.runId
        ? this.store.get<Run>('run', message.runId, this.scope.ownerId)?.status || 'unknown'
        : 'unknown';
    return {
      message,
      messageSha256: digest(found[0]),
      sourceOutcome: parse(outcome, sourceOutcome, 'CITATION_SOURCE_INVALID'),
    };
  }

  private read(ref: string): ConversationCitationNode {
    parse(sha, ref, 'CITATION_NODE_INVALID');
    const raw = this.store.get(CONVERSATION_CITATION_NODE_KIND, ref, this.scope.ownerId);
    if (!raw) fail('CITATION_NODE_INVALID', 'Unknown or unavailable conversation citation node.');
    const record = parse(recordSchema, raw, 'CITATION_NODE_INVALID');
    if (
      record.id !== ref ||
      record.sha256 !== ref ||
      digest(record.node) !== ref ||
      record.node.scope.ownerId !== this.scope.ownerId ||
      record.node.scope.projectId !== this.scope.projectId
    )
      fail('CITATION_NODE_INVALID', 'Conversation citation hash or scope does not match.');
    if (record.node.kind === 'branch') {
      const children = [...new Set(record.node.children)].sort();
      if (JSON.stringify(children) !== JSON.stringify(record.node.children))
        fail('CITATION_NODE_INVALID', 'Conversation citation children are not canonical.');
    }
    return record.node;
  }

  private save(value: ConversationCitationNode, signal?: AbortSignal): ConversationCitationRef {
    cancelled(signal);
    const node = parse(nodeSchema, value, 'CITATION_NODE_INVALID'),
      ref = digest(node),
      existing = this.store.get(CONVERSATION_CITATION_NODE_KIND, ref, this.scope.ownerId);
    if (existing) this.read(ref);
    else {
      this.store.db
        .prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
        .run(
          CONVERSATION_CITATION_NODE_KIND,
          ref,
          this.scope.ownerId,
          JSON.stringify({ id: ref, sha256: ref, node }),
        );
      this.read(ref);
    }
    return { ref, sha256: ref };
  }

  leaf(
    raw: { sessionId: string; unit: ConversationCitationUnit; byteLimit: number },
    signal?: AbortSignal,
  ): ConversationCitationRef {
    cancelled(signal);
    const { sessionId, unit, byteLimit } = parse(leafInputSchema, raw, 'CITATION_SOURCE_INVALID'),
      { message, messageSha256, sourceOutcome } = this.source(sessionId, unit.messageId),
      split = pages(message.text, byteLimit, signal),
      page = split[unit.part];
    if (
      !page ||
      unit.role !== message.role ||
      unit.outcome !== sourceOutcome ||
      unit.parts !== split.length ||
      unit.text !== page.text ||
      unit.hash !== unitDigest(unit)
    )
      fail(
        'CITATION_SOURCE_INVALID',
        'Conversation citation unit does not match its original source.',
      );
    return this.save(
      {
        version: 1,
        scope: this.scope,
        kind: 'leaf',
        source: {
          sessionId,
          messageId: message.id,
          role: message.role,
          ...(message.origin ? { origin: message.origin } : {}),
          messageSha256,
          part: unit.part,
          parts: unit.parts,
          unitHash: unit.hash,
          byteLimit,
          offset: page.offset,
          end: page.end,
          textSha256: textDigest(page.text),
          outcome: unit.outcome,
        },
      },
      signal,
    );
  }

  /** Bounded fanout, not a source-count cap. This never supplies authority by itself. */
  join(refs: readonly string[], signal?: AbortSignal): ConversationCitationRef {
    cancelled(signal);
    if (!Array.isArray(refs) || !refs.length || refs.length > CONVERSATION_CITATION_FANOUT)
      fail('CITATION_FANOUT_INVALID', 'Use union for more than four citation roots.');
    const children = [...new Set(refs)].sort();
    for (const child of children) {
      cancelled(signal);
      this.read(child);
    }
    return children.length === 1
      ? { ref: children[0], sha256: children[0] }
      : this.save({ version: 1, scope: this.scope, kind: 'branch', children }, signal);
  }

  /** O(new references) new storage; previous summary roots are retained as edges. */
  union(refs: readonly string[], signal?: AbortSignal): ConversationCitationRef {
    cancelled(signal);
    if (!Array.isArray(refs) || !refs.length)
      fail('CITATION_FANOUT_INVALID', 'At least one citation root is required.');
    let layer = [...new Set(refs)].sort();
    // Always validate singleton roots too; an unknown root must not become a citation.
    if (layer.length === 1) return this.join(layer, signal);
    while (layer.length > 1) {
      const next: string[] = [];
      for (let index = 0; index < layer.length; index += CONVERSATION_CITATION_FANOUT) {
        cancelled(signal);
        next.push(this.join(layer.slice(index, index + CONVERSATION_CITATION_FANOUT), signal).ref);
      }
      layer = [...new Set(next)].sort();
    }
    return { ref: layer[0], sha256: layer[0] };
  }

  private verifyLeaf(
    node: z.infer<typeof leafSchema>,
    signal?: AbortSignal,
    sessions?: Map<string, Session>,
  ) {
    const s = node.source,
      { message, messageSha256, sourceOutcome } = this.source(s.sessionId, s.messageId, sessions),
      split = pages(message.text, s.byteLimit, signal),
      page = split[s.part];
    if (
      messageSha256 !== s.messageSha256 ||
      message.role !== s.role ||
      message.origin !== s.origin ||
      sourceOutcome !== s.outcome ||
      !page ||
      split.length !== s.parts ||
      page.offset !== s.offset ||
      page.end !== s.end ||
      textDigest(page.text) !== s.textSha256 ||
      unitDigest({
        messageId: message.id,
        role: message.role,
        part: s.part,
        parts: s.parts,
        text: page.text,
        outcome: s.outcome,
      }) !== s.unitHash
    )
      fail('CITATION_SOURCE_INVALID', 'Conversation citation original source or unit has changed.');
    return message;
  }

  /** Drop an unfinished, host-only traversal. It can always be restarted from its root. */
  release(cursor: string) {
    return this.cursors.delete(cursor);
  }

  /**
   * Iterative, cancellable traversal. maxNodes budgets per-call scan work (including
   * exits and final source rechecks), never graph depth or total provenance. Cursors
   * are opaque, one-use capabilities of this graph instance; no caller-supplied
   * visited sets or authority are accepted. A restart can resolve the persisted root
   * from scratch. Only complete results may be used for grounding/authority checks.
   */
  resolve(
    ref: string,
    options: { cursor?: string; maxNodes?: number; signal?: AbortSignal } = {},
  ): ConversationCitationResolution {
    let state: Traversal;
    if (options.cursor) {
      const found = this.cursors.get(options.cursor);
      if (!found || found.root !== ref)
        fail('CITATION_CURSOR_INVALID', 'Unknown, stale or differently scoped citation cursor.');
      this.cursors.delete(options.cursor);
      state = found;
    } else {
      parse(sha, ref, 'CITATION_NODE_INVALID');
      state = {
        root: ref,
        frames: [{ ref, exit: false }],
        active: new Set(),
        done: new Set(),
        leaves: new Map(),
        sources: new Map(),
        verifyIndex: 0,
        scannedNodes: 0,
      };
    }
    cancelled(options.signal);
    const budget = parse(positive, options.maxNodes ?? 256, 'CITATION_SCAN_BUDGET_INVALID');
    // Cache original Session reads only within this synchronous scan. Never keep
    // source bodies or authority across a cursor boundary/restart, where they may
    // have changed. This avoids parsing the entire history for every unit leaf.
    const sessions = new Map<string, Session>();
    for (let work = 0; work < budget; work++) {
      cancelled(options.signal);
      const frame = state.frames.pop();
      if (frame) {
        if (frame.exit) {
          state.active.delete(frame.ref);
          state.done.add(frame.ref);
          continue;
        }
        if (state.active.has(frame.ref))
          fail('CITATION_NODE_INVALID', 'Cyclic conversation citation graph.');
        if (state.done.has(frame.ref)) continue;
        const node = this.read(frame.ref);
        state.scannedNodes++;
        if (node.kind === 'branch') {
          state.active.add(frame.ref);
          state.frames.push({ ref: frame.ref, exit: true });
          for (let index = node.children.length - 1; index >= 0; index--)
            state.frames.push({ ref: node.children[index], exit: false });
        } else {
          this.verifyLeaf(node, options.signal, sessions);
          state.leaves.set(frame.ref, node);
          state.done.add(frame.ref);
        }
        continue;
      }
      state.verify ??= [...state.leaves.keys()];
      if (state.verifyIndex >= state.verify.length) return this.complete(state);
      // Recheck actual records after traversal, including leaves reached before a
      // partial cursor was returned. No stored role/authority grants user authority.
      const node = state.leaves.get(state.verify[state.verifyIndex++])!,
        message = this.verifyLeaf(node, options.signal, sessions),
        s = node.source,
        existing = state.sources.get(message.id);
      if (existing && existing.messageSha256 !== s.messageSha256)
        fail('CITATION_SOURCE_INVALID', 'Conflicting original conversation message identities.');
      const source: ConversationCitationSource = existing ?? {
        messageId: message.id,
        role: message.role,
        ...(message.origin ? { origin: message.origin } : {}),
        messageSha256: s.messageSha256,
        authority: isHistoricalUser(message) ? 'user' : 'data',
        parts: [],
      };
      source.parts.push({
        sessionId: s.sessionId,
        part: s.part,
        parts: s.parts,
        hash: s.unitHash,
        byteLimit: s.byteLimit,
        offset: s.offset,
        end: s.end,
        textSha256: s.textSha256,
      });
      state.sources.set(message.id, source);
    }
    if (state.verify && state.verifyIndex >= state.verify.length) return this.complete(state);
    const cursor = randomUUID();
    this.cursors.set(cursor, state);
    return {
      status: 'partial',
      ref,
      sha256: ref,
      authority: 'unknown',
      sourceCountSoFar: state.sources.size,
      partCountSoFar: state.leaves.size,
      cursor,
      scannedNodes: state.scannedNodes,
    };
  }

  private complete(state: Traversal): ConversationCitationResolution {
    const sources = [...state.sources.values()].sort((a, b) =>
      a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0,
    );
    for (const source of sources)
      source.parts.sort((a, b) =>
        a.sessionId < b.sessionId
          ? -1
          : a.sessionId > b.sessionId
            ? 1
            : a.offset - b.offset || a.end - b.end || a.hash.localeCompare(b.hash),
      );
    return {
      status: 'complete',
      ref: state.root,
      sha256: state.root,
      authority: sources.some((source) => source.authority === 'user') ? 'user' : 'data',
      sourceCount: sources.length,
      partCount: state.leaves.size,
      sources,
      scannedNodes: state.scannedNodes,
    };
  }
}
