import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, Session } from '../packages/shared/types.ts';
import {
  CONVERSATION_CITATION_NODE_KIND,
  ConversationCitationGraph,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';
import { validateConversationSummary } from '../apps/agent/conversation-context.ts';
import {
  modelVisibleSummaryItems,
  normalizeConversationSummaryLineage,
  type LineageSummaryBinding,
  type LineageSummaryCitation,
  type StoredConversationMemoryItem,
} from '../apps/agent/conversation-summary-lineage.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rawHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const ownerId = 'lineage-owner',
  projectId = 'lineage-project';
function message(role: ChatMessage['role'], text: string, supervisor = false): ChatMessage {
  return {
    id: randomUUID(),
    role,
    text,
    ...(supervisor ? { origin: 'goal-supervisor' as const } : {}),
    at: '2026-11-04T00:00:00.000Z',
    mode: 'ark',
  };
}
function unitsOf(message: ChatMessage, byteLimit = 4000): ConversationCitationUnit[] {
  const pages: string[] = [];
  let text = '',
    bytes = 0;
  for (const character of message.text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > byteLimit && text) {
      pages.push(text);
      text = '';
      bytes = 0;
    }
    text += character;
    bytes += size;
  }
  pages.push(text);
  return pages.map((text, part) => {
    const body = {
      messageId: message.id,
      role: message.role,
      part,
      parts: pages.length,
      text,
      outcome: 'unknown',
    };
    return { ...body, hash: hash(body) };
  });
}
function citation(
  ref: string,
  messages: ChatMessage[],
  units: readonly ConversationCitationUnit[],
): LineageSummaryCitation {
  return {
    ref,
    sources: messages.map((m) => ({
      messageId: m.id,
      role: m.role,
      ...(m.origin ? { origin: m.origin } : {}),
      authority: m.role === 'user' && !m.origin ? ('user' as const) : ('data' as const),
      parts: units
        .filter((u) => u.messageId === m.id)
        .map(({ part, parts, hash }) => ({ part, parts, hash })),
    })),
  };
}
function bind(
  catalog: readonly LineageSummaryCitation[],
  units: readonly ConversationCitationUnit[],
): LineageSummaryBinding {
  const input = JSON.stringify({ citationProtocol: 'source-handles-v1', citationCatalog: catalog });
  return { input, inputHash: hash(input), catalog, units };
}
function fixture(t: TestContext, messages: ChatMessage[], byteLimit = 4000) {
  const folder = mkdtempSync(join(tmpdir(), 'lm-summary-lineage-')),
    store = new Store(join(folder, 'local.sqlite')),
    graph = new ConversationCitationGraph(store, { ownerId, projectId });
  const session: Session = {
    id: randomUUID(),
    projectId,
    title: 'Private lineage fixture',
    messages,
    transcript: [],
    status: 'idle',
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
  };
  store.put('session', ownerId, session);
  t.after(() => {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const units = messages.flatMap((m) => unitsOf(m, byteLimit)),
    catalog = messages.map((m, i) => citation('s' + i, [m], units));
  const normalize = (value: unknown, binding = bind(catalog, units), maxChars = 4000) =>
    normalizeConversationSummaryLineage({
      value,
      binding,
      sources: messages,
      maxChars,
      graph,
      sessionId: session.id,
      byteLimit,
    });
  return { store, graph, session, units, catalog, normalize, byteLimit };
}
function reply(sourceRefs: string[], kind = 'reported', text = 'Keep this exact statement.') {
  return { items: [{ kind, text, sourceRefs }] };
}
function graphRef(item: StoredConversationMemoryItem) {
  assert('citationRef' in item);
  return item.citationRef;
}
function complete(graph: ConversationCitationGraph, ref: string) {
  let result = graph.resolve(ref, { maxNodes: 2 });
  while (result.status === 'partial')
    result = graph.resolve(ref, { cursor: result.cursor, maxNodes: 2 });
  return result;
}
const invalid = (error: unknown) =>
  error instanceof Error && (error as { code?: string }).code === 'CONTEXT_SUMMARY_INVALID';

test('p4 + s119 + s115 retains all six originals without altering one statement, raw archives, or v1 validator', (t) => {
  const messages = [
    message('user', 'An actual user requirement.'),
    message('assistant', 'Old report A.'),
    message('assistant', 'Old report B.'),
    message('user', 'Supervisor instructions are data.', true),
    message('assistant', 'Later report C.'),
    message('assistant', 'Later report D.'),
  ];
  const f = fixture(t, messages),
    catalog = [
      citation('p4', messages.slice(0, 4), f.units),
      citation('s119', [messages[4]], f.units),
      citation('s115', [messages[5]], f.units),
    ],
    binding = bind(catalog, f.units),
    value = reply(['p4', 's119', 's115'], 'reported', '  原句和空格完整保留，不拆成两条。  '),
    raw = JSON.stringify(value),
    before = hash([raw, binding]);
  const oldWork = {
    id: 'old-work',
    items: [
      {
        kind: 'reported',
        text: 'Old Work untouched.',
        sourceIds: messages.slice(0, 4).map((m) => m.id),
      },
    ],
    sha256: 'old-work-sha',
  };
  f.store.put('conversation-work', ownerId, oldWork);
  assert.throws(
    () => validateConversationSummary(value, messages, 4000, binding as never),
    invalid,
  );
  const result = f.normalize(raw, binding),
    resolved = complete(f.graph, graphRef(result.items[0]));
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].kind, value.items[0].kind);
  assert.equal(result.items[0].text, value.items[0].text);
  assert.equal(resolved.sourceCount, 6);
  assert.equal(resolved.partCount, 6);
  assert.deepEqual(
    resolved.sources.map((s) => s.messageId).sort(),
    messages.map((m) => m.id).sort(),
  );
  assert.equal(resolved.sources.find((s) => s.messageId === messages[3].id)!.authority, 'data');
  assert.equal(result.provenance.itemSources[0].sourceCount, 6);
  assert.equal(result.provenance.itemSources[0].graph, true);
  const projected = modelVisibleSummaryItems(result.items);
  assert.deepEqual(projected, [{ kind: 'reported', text: value.items[0].text, sourceRef: 'm0' }]);
  assert.equal(result.visibleChars, JSON.stringify(projected).length);
  assert(!JSON.stringify(projected).includes(graphRef(result.items[0])));
  assert(messages.every((m) => !JSON.stringify(projected).includes(m.id)));
  assert.equal(hash([raw, binding]), before);
  assert.deepEqual(f.store.get('conversation-work', oldWork.id, ownerId), oldWork);
  assert.throws(
    () => validateConversationSummary(value, messages, 4000, binding as never),
    invalid,
  );
});

test('legacy sourceIds and <=4 expanded sources retain shape, order, authority, and complete multipart provenance', (t) => {
  const messages = [message('user', '甲🙂乙abc\n下一行🙂'), message('assistant', 'report')],
    f = fixture(t, messages, 9);
  const value = {
    items: [
      { kind: 'constraint', text: 'Same exact text.', sourceIds: [messages[0].id, messages[1].id] },
    ],
  };
  assert.deepEqual(f.normalize(value).items, value.items);
  const short = f.normalize(reply(['s0', 's1', 's0'], 'constraint'));
  assert.deepEqual(short.items[0], {
    kind: 'constraint',
    text: 'Keep this exact statement.',
    sourceIds: messages.map((m) => m.id),
  });
  assert.equal(short.provenance.itemSources[0].partCount, f.units.length);
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
  assert.deepEqual(
    modelVisibleSummaryItems(value.items as StoredConversationMemoryItem[]),
    value.items,
  );
});

test('wire >4 refs/IDs, unknown fields, mixed fields, fabricated IDs, invalid text and JSON remain rejected without writes', (t) => {
  const messages = [message('user', 'Real requirement.'), message('assistant', 'Report.')],
    f = fixture(t, messages);
  const good = reply(['s0']).items[0];
  for (const value of [
    reply(['s0', 's1', 's0', 's1', 's0']),
    { items: [{ kind: 'reported', text: 'bad', sourceIds: Array(5).fill(messages[0].id) }] },
    { items: [{ ...good, sourceIds: [messages[0].id] }] },
    { items: [{ ...good, citationRef: 'a'.repeat(64) }] },
    { items: [{ ...good, arbitrary: true }] },
    { items: [good], other: true },
    reply(['s999']),
    reply([messages[0].id]),
    { items: [{ kind: 'reported', text: 'fake', sourceIds: [randomUUID()] }] },
    reply(['s0'], 'reported', '   '),
    reply(['s0'], 'reported', 'x'.repeat(4001)),
    { items: [{ kind: 'reported', text: 'x'.repeat(601), sourceIds: [messages[0].id] }] },
    JSON.stringify(reply(['s0'])).slice(0, -1),
  ])
    assert.throws(() => f.normalize(value), invalid);
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
});

test('a long source-bound statement survives intact within the actual model-visible budget', (t) => {
  const original = message('assistant', 'An unverified report.');
  const f = fixture(t, [original]);
  const text = '  历史汇报仍须回读。'.padEnd(771, '字') + ' ';
  const raw = JSON.stringify(reply(['s0'], 'reported', text));
  const normal = f.normalize(raw);
  assert.deepEqual(normal.items, [{ kind: 'reported', text, sourceIds: [original.id] }]);
  const minimum = JSON.stringify([{ kind: 'reported', text, sourceRef: 'm0' }]).length;
  assert.throws(() => f.normalize(raw, undefined, minimum - 1), /正文超过/);
  const compact = f.normalize(raw, undefined, minimum);
  assert.equal(compact.visibleChars, minimum);
  assert.equal(compact.items[0].text, text);
  assert.equal(complete(f.graph, graphRef(compact.items[0])).sources[0].messageId, original.id);
  assert.throws(() => f.normalize(reply(['s0'], 'constraint', text)), invalid);
});

test('legacy schema diagnostics preserve bounded path/code and explicit character-budget errors without echoing text', (t) => {
  const source = message('user', 'Original private source.'),
    f = fixture(t, [source]),
    canary = 'PRIVATE_REPLY_CANARY';
  const wide = { items: [{ kind: 'reported', text: canary, sourceIds: Array(5).fill(source.id) }] };
  assert.throws(
    () => f.normalize(wide),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /sourceIds:too_big/);
      assert(!error.message.includes(canary));
      return invalid(error);
    },
  );
  const overlong = {
    items: Array.from({ length: 8 }, () => ({
      kind: 'reported',
      text: 'x'.repeat(590),
      sourceIds: [source.id],
    })),
  };
  assert.throws(() => f.normalize(overlong), /超过 4000 字符/);
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
});

test('binding input, every Unit, catalog role/origin/authority and part hashes are checked, including unused entries', (t) => {
  const messages = [
      message('user', 'Requirement.'),
      message('user', 'Not user authority.', true),
      message('assistant', 'Reported.'),
    ],
    f = fixture(t, messages),
    b = bind(f.catalog, f.units);
  assert.throws(() => f.normalize(reply(['s0']), { ...b, inputHash: '0'.repeat(64) }), invalid);
  assert.throws(() => f.normalize(reply(['s0']), { ...b, catalog: [] }), invalid);
  for (const input of ['{}', '{"citationCatalog":null}', '[]'])
    assert.throws(
      () => f.normalize(reply(['s0']), { ...b, input, inputHash: hash(input) }),
      invalid,
    );
  const changedUnit = structuredClone(f.units);
  changedUnit[2].text += 'forged';
  assert.throws(() => f.normalize(reply(['s0']), bind(f.catalog, changedUnit)), invalid);
  const projectionUnit = [{ ...f.units[0], sourceRef: 's0' }, ...f.units.slice(1)];
  assert.throws(() => f.normalize(reply(['s0']), bind(f.catalog, projectionUnit)), invalid);
  for (const mutation of [
    (c: LineageSummaryCitation[]) => {
      if ('sources' in c[2]) c[2].sources[0].role = 'user';
    },
    (c: LineageSummaryCitation[]) => {
      if ('sources' in c[1]) delete c[1].sources[0].origin;
    },
    (c: LineageSummaryCitation[]) => {
      if ('sources' in c[1]) c[1].sources[0].authority = 'user';
    },
    (c: LineageSummaryCitation[]) => {
      if ('sources' in c[2]) c[2].sources[0].parts[0].part = 1;
    },
    (c: LineageSummaryCitation[]) => {
      if ('sources' in c[2]) c[2].sources[0].parts[0].hash = 'f'.repeat(64);
    },
  ]) {
    const entries = structuredClone(f.catalog);
    mutation(entries);
    assert.throws(() => f.normalize(reply(['s0']), bind(entries, f.units)), invalid);
  }
  for (const kind of ['goal', 'constraint']) {
    assert.throws(() => f.normalize(reply(['s1'], kind)), invalid);
    assert.throws(() => f.normalize(reply(['s2'], kind)), invalid);
  }
  assert.equal(f.normalize(reply(['s1'], 'reported')).provenance.itemSources[0].authority, 'data');
  assert.equal(
    f.normalize(reply(['s0'], 'constraint')).provenance.itemSources[0].authority,
    'user',
  );
});

test('opaque roots require complete verified visible-prefix provenance, never claimed authority/count or another scope', (t) => {
  const messages = [
      message('user', 'Not an actual user.', true),
      message('assistant', 'Original report.'),
      message('user', 'User requirement.'),
    ],
    f = fixture(t, messages);
  const root = f.graph.union(
    f.units
      .slice(0, 2)
      .map((unit) => f.graph.leaf({ sessionId: f.session.id, unit, byteLimit: f.byteLimit }).ref),
  );
  const entry: LineageSummaryCitation = {
      ref: 'p0',
      citationRef: root.ref,
      sourceCount: 2,
      authority: 'data',
    },
    b = bind([entry], f.units);
  const originalResolve = f.graph.resolve.bind(f.graph);
  let partials = 0;
  f.graph.resolve = (ref, options) => {
    const value = originalResolve(ref, { ...options, maxNodes: 1 });
    if (value.status === 'partial') partials++;
    return value;
  };
  const valid = f.normalize(reply(['p0']), b);
  assert(partials > 0);
  assert.equal(valid.provenance.itemSources[0].authority, 'data');
  assert.throws(() => f.normalize(reply(['p0'], 'goal'), b), invalid);
  for (const changed of [
    { ...entry, authority: 'user' as const },
    { ...entry, sourceCount: 3 },
    { ...entry, citationRef: 'f'.repeat(64) },
  ])
    assert.throws(() => f.normalize(reply(['p0']), bind([changed], f.units)));
  assert.throws(
    () =>
      normalizeConversationSummaryLineage({
        value: reply(['p0']),
        binding: bind([entry], [f.units[2]]),
        sources: [messages[2]],
        maxChars: 4000,
        graph: f.graph,
        sessionId: f.session.id,
        byteLimit: f.byteLimit,
      }),
    invalid,
  );
  const changedUnits = structuredClone(f.units);
  changedUnits[0].text += ' changed';
  const { hash: _, ...changedBody } = changedUnits[0];
  changedUnits[0].hash = hash(changedBody);
  assert.throws(() => f.normalize(reply(['p0']), bind([entry], changedUnits)), invalid);
  const foreign = new ConversationCitationGraph(f.store, { ownerId: 'foreign-owner', projectId });
  assert.throws(() =>
    normalizeConversationSummaryLineage({
      value: reply(['p0']),
      binding: b,
      sources: messages,
      maxChars: 4000,
      graph: foreign,
      sessionId: f.session.id,
      byteLimit: f.byteLimit,
    }),
  );
  const otherProject = new ConversationCitationGraph(f.store, {
    ownerId,
    projectId: 'another-project',
  });
  assert.throws(() =>
    normalizeConversationSummaryLineage({
      value: reply(['p0']),
      binding: b,
      sources: messages,
      maxChars: 4000,
      graph: otherProject,
      sessionId: f.session.id,
      byteLimit: f.byteLimit,
    }),
  );
  assert.throws(
    () =>
      normalizeConversationSummaryLineage({
        value: reply(['p0']),
        binding: b,
        sources: messages,
        maxChars: 4000,
        sessionId: f.session.id,
        byteLimit: f.byteLimit,
      }),
    invalid,
  );
});

test('dozens of summary generations reuse roots without flattening original IDs into model text, repeated roots/parts deduplicate', (t) => {
  const messages = Array.from({ length: 51 }, (_, i) =>
      message(i === 0 ? 'user' : 'assistant', 'Source ' + i),
    ),
    f = fixture(t, messages);
  const initial = citation('p0', messages.slice(0, 6), f.units),
    first = f.normalize(reply(['p0']), bind([initial], f.units));
  let item = first.items[0];
  for (let index = 6; index < messages.length; index++) {
    const entries: LineageSummaryCitation[] = [
      { ref: 'p0', citationRef: graphRef(item), sourceCount: index, authority: 'user' },
      citation('s0', [messages[index]], f.units),
    ];
    const next = f.normalize(reply(['p0', 's0', 'p0']), bind(entries, f.units), 500);
    item = next.items[0];
    assert.equal(next.provenance.itemSources[0].sourceCount, index + 1);
    assert.equal(next.visibleChars, first.visibleChars);
    assert(next.visibleChars < 150);
    assert(!JSON.stringify(modelVisibleSummaryItems(next.items)).includes(messages[0].id));
  }
  const result = complete(f.graph, graphRef(item));
  assert.equal(result.sourceCount, 51);
  assert.equal(result.partCount, 51);
  const records = f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId);
  assert(records.length < 110);
  assert(!JSON.stringify(records).includes(messages[0].text));
});

test('visible inherited fork-prefix roots may keep their real historical session while later leaves use the current fork', (t) => {
  const messages = [
      message('user', 'Shared user requirement.'),
      message('assistant', 'Shared history.'),
    ],
    f = fixture(t, messages),
    root = f.graph.union(
      f.units.map(
        (unit) => f.graph.leaf({ sessionId: f.session.id, unit, byteLimit: f.byteLimit }).ref,
      ),
    );
  const added = message('assistant', 'Fork-only new report.'),
    fork = { ...f.session, id: randomUUID(), messages: [...messages, added] };
  f.store.put('session', ownerId, fork);
  const units = [...f.units, ...unitsOf(added)],
    catalog: LineageSummaryCitation[] = [
      { ref: 'p0', citationRef: root.ref, sourceCount: 2, authority: 'user' },
      citation('s0', [added], units),
    ];
  const result = normalizeConversationSummaryLineage({
    value: reply(['p0', 's0']),
    binding: bind(catalog, units),
    sources: fork.messages,
    maxChars: 500,
    graph: f.graph,
    sessionId: fork.id,
    byteLimit: f.byteLimit,
  });
  const sources = complete(f.graph, graphRef(result.items[0])).sources;
  assert.equal(sources.length, 3);
  assert(
    sources
      .find((s) => s.messageId === messages[0].id)!
      .parts.every((p) => p.sessionId === f.session.id),
  );
  assert(
    sources.find((s) => s.messageId === added.id)!.parts.every((p) => p.sessionId === fork.id),
  );
});

test('500/1800/4000 budgets measure the exact projection and reject full text overflow before graph writes', (t) => {
  const messages = Array.from({ length: 6 }, (_, i) => message('assistant', 'Fact ' + i)),
    f = fixture(t, messages),
    b = bind([citation('p0', messages, f.units)], f.units);
  for (const maxChars of [500, 1800, 4000]) {
    const one = { kind: 'reported', text: 'x'.repeat(150), sourceRefs: ['p0'] },
      count = Math.min(16, Math.floor((maxChars - 2) / 200)),
      value = { items: Array.from({ length: count }, () => ({ ...one })) };
    const result = f.normalize(value, b, maxChars);
    assert(result.visibleChars <= maxChars);
    assert.equal(
      result.visibleChars,
      JSON.stringify(modelVisibleSummaryItems(result.items)).length,
    );
    const exactBudget = result.visibleChars;
    assert.equal(f.normalize(value, b, exactBudget).visibleChars, exactBudget);
    assert.throws(() => f.normalize(value, b, exactBudget - 1), invalid);
    const before = f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length;
    const overflow = {
      items: Array.from({ length: Math.min(16, Math.ceil(maxChars / 600) + 1) }, () => ({
        ...one,
        text: 'z'.repeat(600),
      })),
    };
    assert.throws(() => f.normalize(overflow, b, maxChars), invalid);
    assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, before);
  }
});

test('real abort before/during graph construction returns no partial item; caller transaction rolls all new nodes back', (t) => {
  const messages = Array.from({ length: 6 }, (_, i) => message('assistant', 'Source ' + i)),
    f = fixture(t, messages),
    b = bind([citation('p0', messages, f.units)], f.units),
    controller = new AbortController();
  controller.abort();
  assert.throws(
    () =>
      normalizeConversationSummaryLineage({
        value: reply(['p0']),
        binding: b,
        sources: messages,
        maxChars: 500,
        graph: f.graph,
        sessionId: f.session.id,
        byteLimit: f.byteLimit,
        signal: controller.signal,
      }),
    { name: 'AbortError' },
  );
  const midway = new AbortController(),
    leaf = f.graph.leaf.bind(f.graph);
  let writes = 0;
  f.graph.leaf = (input, signal) => {
    const result = leaf(input, signal);
    writes++;
    midway.abort();
    return result;
  };
  f.store.db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(
      () =>
        normalizeConversationSummaryLineage({
          value: reply(['p0']),
          binding: b,
          sources: messages,
          maxChars: 500,
          graph: f.graph,
          sessionId: f.session.id,
          byteLimit: f.byteLimit,
          signal: midway.signal,
        }),
      { name: 'AbortError' },
    );
  } finally {
    f.store.db.exec('ROLLBACK');
  }
  assert.equal(writes, 1);
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
  assert.deepEqual(f.store.get<Session>('session', f.session.id, ownerId), f.session);
});

test('nineteen valid short-reference statements fit the unchanged budget by compacting only verified citation metadata', (t) => {
  const messages = Array.from({ length: 19 }, (_, i) =>
    message(i === 0 ? 'user' : 'assistant', 'Original fact ' + i),
  );
  const f = fixture(t, messages);
  const items = messages.map((_, index) => ({
    kind: index === 0 ? 'constraint' : 'reported',
    text: `Exact unchanged statement ${index}: `.padEnd(145, 'x'),
    sourceRefs: ['s' + index],
  }));
  const original = JSON.stringify({ items });
  const expanded = items.map(({ sourceRefs, ...item }, index) => ({
    ...item,
    sourceIds: [messages[index].id],
  }));
  assert(JSON.stringify(expanded).length > 4000);
  assert.throws(
    () => validateConversationSummary(original, messages, 4000, bind(f.catalog, f.units) as never),
    invalid,
  );
  const result = f.normalize(original);
  assert.equal(result.items.length, 19);
  assert(result.visibleChars <= 4000);
  assert.equal(result.visibleChars, JSON.stringify(modelVisibleSummaryItems(result.items)).length);
  assert(result.provenance.notes.some((note) => note.includes('metadata compacted')));
  for (let index = 0; index < result.items.length; index++) {
    const item = result.items[index];
    assert.equal(item.kind, items[index].kind);
    assert.equal(item.text, items[index].text);
    const ids =
      'citationRef' in item
        ? complete(f.graph, item.citationRef).sources.map((s) => s.messageId)
        : item.sourceIds;
    assert.deepEqual(ids, [messages[index].id]);
  }
  const prior: LineageSummaryCitation[] = result.items.map((item, index) =>
    'citationRef' in item
      ? {
          ref: 'p' + index,
          citationRef: item.citationRef,
          sourceCount: 1,
          authority: index === 0 ? 'user' : 'data',
        }
      : citation('p' + index, [messages[index]], f.units),
  );
  const repeated = f.normalize(
    {
      items: items.map(({ sourceRefs, ...item }, index) => ({
        ...item,
        sourceRefs: ['p' + index],
      })),
    },
    bind(prior, f.units),
  );
  assert.deepEqual(
    repeated.items,
    result.items,
    'Persisted nineteen-item graph summaries remain reusable in a later summary generation',
  );
  assert.equal(JSON.stringify({ items }), original);
});

test('a nineteen-item reply still rejects an invented reference, forged user authority and actual text overflow before graph writes', (t) => {
  const messages = Array.from({ length: 19 }, (_, i) =>
    message(i === 0 ? 'user' : 'assistant', 'Known original ' + i),
  );
  const f = fixture(t, messages);
  const items = messages.map((_, index) => ({
    kind: index === 0 ? 'goal' : 'reported',
    text: 'Valid compact fact ' + index,
    sourceRefs: ['s' + index],
  }));
  assert.throws(
    () =>
      f.normalize({
        items: items.map((item, i) => (i === 18 ? { ...item, sourceRefs: ['s999'] } : item)),
      }),
    invalid,
  );
  assert.throws(
    () =>
      f.normalize({
        items: items.map((item, i) => (i === 18 ? { ...item, kind: 'constraint' } : item)),
      }),
    invalid,
  );
  assert.throws(
    () => f.normalize({ items: items.map((item) => ({ ...item, text: 'y'.repeat(220) })) }),
    /超过 4000 字符/u,
  );
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
  assert.throws(
    () => f.normalize({ items: Array.from({ length: 200 }, () => ({ ...items[1] })) }),
    invalid,
  );
  assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 0);
});

const privateFixture = process.env.LIGHTMAO_PRIVATE_SUMMARY_LINEAGE_FIXTURE;
test(
  'private immutable R343 complete response normalizes locally without rewriting original raw/Work/fees',
  { skip: !privateFixture },
  (t) => {
    const bytes = readFileSync(privateFixture!),
      before = rawHash(bytes),
      input = JSON.parse(bytes.toString('utf8'));
    const f = fixture(t, input.sourceRecords);
    const session = {
      ...f.session,
      id: input.scope.sessionId,
      projectId: input.scope.projectId,
      messages: input.sourceRecords,
    };
    f.store.put('session', input.scope.ownerId, session);
    const graph = new ConversationCitationGraph(f.store, {
      ownerId: input.scope.ownerId,
      projectId: input.scope.projectId,
    });
    for (const source of input.sourceRecords)
      if (source.runId)
        f.store.put('run', input.scope.ownerId, { id: source.runId, status: source.outcome });
    const binding: LineageSummaryBinding = {
      input: input.inputArchive.text,
      inputHash: input.originalAttempt.inputHash,
      catalog: input.catalog,
      units: input.units,
    };
    const previous = JSON.stringify([
      input.previousWork,
      input.legacyWork274,
      input.legacyWork410,
      input.receivedCompletionProof,
    ]);
    assert.throws(
      () =>
        validateConversationSummary(
          input.originalResponse,
          input.sources,
          input.maxChars,
          binding as never,
        ),
      invalid,
    );
    f.store.db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = normalizeConversationSummaryLineage({
        value: input.responseArchive.text,
        sources: input.sources,
        maxChars: input.maxChars,
        binding,
        graph,
        sessionId: session.id,
        byteLimit: input.reconstruction.byteLimit,
      });
      f.store.db.exec('COMMIT');
    } catch (error) {
      f.store.db.exec('ROLLBACK');
      throw error;
    }
    assert.equal(result.items.length, input.originalResponse.items.length);
    assert(
      result.items.every(
        (item, index) =>
          item.kind === input.originalResponse.items[index].kind &&
          item.text === input.originalResponse.items[index].text,
      ),
    );
    const overflowing = input.rejection.overflows[0],
      item = result.items[overflowing.itemIndex],
      resolved = complete(graph, graphRef(item));
    assert.equal(resolved.sourceCount, 6);
    assert.deepEqual(
      resolved.sources.map((s) => s.messageId).sort(),
      [...overflowing.expandedSourceIds].sort(),
    );
    assert(result.visibleChars <= 4000);
    assert.equal(rawHash(readFileSync(privateFixture!)), before);
    assert.equal(
      JSON.stringify([
        input.previousWork,
        input.legacyWork274,
        input.legacyWork410,
        input.receivedCompletionProof,
      ]),
      previous,
    );
    t.diagnostic(
      JSON.stringify({
        fixtureSha256: before,
        originalInputRawSha256: rawHash(input.inputArchive.text),
        originalResponseRawSha256: rawHash(input.responseArchive.text),
        items: result.items.length,
        sixSourceItem: overflowing.itemIndex,
        preservedSources: resolved.sourceCount,
        visibleChars: result.visibleChars,
        maxChars: input.maxChars,
        modelCalls: 0,
        liveWrites: 0,
      }),
    );
  },
);
