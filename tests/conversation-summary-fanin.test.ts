import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Store } from '../packages/shared/store.ts';
import type { ChatMessage } from '../packages/shared/types.ts';
import {
  ConversationCitationGraph,
  CONVERSATION_CITATION_NODE_KIND,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';
import { validateConversationSummary } from '../apps/agent/conversation-context.ts';
import {
  modelVisibleSummaryItems,
  normalizeConversationSummaryLineage,
  type LineageSummaryCitation,
} from '../apps/agent/conversation-summary-lineage.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const owner = 'fanin-owner',
  project = 'fanin-project',
  session = 'fanin-session';
const invalid = (error: unknown) =>
  error instanceof Error && (error as { code?: string }).code === 'CONTEXT_SUMMARY_INVALID';

function fixture(count = 9, oneMessage = false, supervisor = false) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,owner TEXT,data TEXT,PRIMARY KEY(kind,id));');
  const store = {
    db,
    get(kind: string, id: string, who: string) {
      const row = db
        .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(kind, id, who) as { data: string } | undefined;
      return row && JSON.parse(row.data);
    },
    put(kind: string, who: string, value: { id: string }) {
      db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(
        kind,
        value.id,
        who,
        JSON.stringify(value),
      );
      return value;
    },
  } as unknown as Store;
  const messages: ChatMessage[] = Array.from({ length: oneMessage ? 1 : count }, (_, index) => ({
    id: 'message-' + index,
    role: supervisor ? 'user' : 'assistant',
    ...(supervisor ? { origin: 'goal-supervisor' as const } : {}),
    text: oneMessage ? 'x'.repeat(count) : 'original-' + index,
    at: '2026-11-05T00:00:00Z',
    mode: 'ark',
  }));
  store.put('session', owner, { id: session, projectId: project, messages });
  const graph = new ConversationCitationGraph(store, { ownerId: owner, projectId: project });
  const units: ConversationCitationUnit[] = Array.from({ length: count }, (_, index) => {
    const body = {
      messageId: messages[oneMessage ? 0 : index].id,
      role: messages[oneMessage ? 0 : index].role,
      part: oneMessage ? index : 0,
      parts: oneMessage ? count : 1,
      text: oneMessage ? 'x' : messages[index].text,
      outcome: 'unknown',
    };
    return { ...body, hash: hash(body) };
  });
  const catalog: LineageSummaryCitation[] = units.map((unit, index) => ({
    ref: 's' + index,
    sources: [
      {
        messageId: unit.messageId,
        role: unit.role,
        ...(supervisor ? { origin: 'goal-supervisor' as const } : {}),
        authority: 'data',
        parts: [{ part: unit.part, parts: unit.parts, hash: unit.hash }],
      },
    ],
  }));
  const bind = (entries = catalog) => {
    const input = JSON.stringify({ citationCatalog: entries });
    return { input, inputHash: hash(input), catalog: entries, units };
  };
  const normalize = (value: unknown, binding = bind(), maxChars = 4000, withGraph = true) =>
    normalizeConversationSummaryLineage({
      value,
      sources: messages,
      binding,
      maxChars,
      graph: withGraph ? graph : undefined,
      sessionId: session,
      byteLimit: oneMessage ? 1 : 4000,
    });
  const snapshot = () =>
    JSON.stringify(
      db
        .prepare('SELECT * FROM records WHERE kind<>? ORDER BY kind,id')
        .all(CONVERSATION_CITATION_NODE_KIND),
    );
  const graphCount = () =>
    Number(
      (
        db
          .prepare('SELECT count(*) AS n FROM records WHERE kind=?')
          .get(CONVERSATION_CITATION_NODE_KIND) as { n: number }
      ).n,
    );
  return { db, store, messages, units, catalog, bind, graph, normalize, snapshot, graphCount };
}

const reply = (
  count: number,
  text = '  Preserve this exact received statement.  ',
  kind = 'reported',
) => ({
  items: [{ kind, text, sourceRefs: Array.from({ length: count }, (_, i) => 's' + i) }],
});

for (const count of [9, 8])
  test(`${count} bound short refs preserve the complete graph and original text/archives`, () => {
    const f = fixture(count);
    try {
      const value = reply(count),
        raw = JSON.stringify(value),
        binding = f.bind();
      for (const kind of [
        'conversation-summary-input',
        'conversation-summary-response',
        'conversation-attempt',
        'usage',
      ])
        f.store.put(kind, owner, {
          id: 'original-' + kind,
          raw,
          input: binding.input,
          state: 'failed',
        });
      const before = f.snapshot(),
        result = f.normalize(raw),
        item = result.items[0];
      assert('citationRef' in item);
      const resolved = f.graph.resolve(item.citationRef);
      assert(resolved.status === 'complete');
      assert.equal(resolved.sourceCount, count);
      assert.equal(resolved.partCount, count);
      assert.deepEqual(
        resolved.sources.map((s) => s.messageId).sort(),
        f.messages.map((m) => m.id).sort(),
      );
      assert.equal(item.text, value.items[0].text);
      assert.equal(item.kind, value.items[0].kind);
      assert.equal(result.items.length, 1);
      assert(result.visibleChars <= 4000);
      assert.deepEqual(modelVisibleSummaryItems(result.items), [
        { kind: 'reported', text: value.items[0].text, sourceRef: 'm0' },
      ]);
      assert.equal(f.snapshot(), before);
      assert.equal(JSON.stringify(value), raw);
      assert.throws(
        () => validateConversationSummary(value, f.messages, 4000, binding as never),
        invalid,
      );
    } finally {
      f.db.close();
    }
  });

test('more than four handles for one original still archive every selected part in a graph', () => {
  const f = fixture(9, true);
  try {
    const result = f.normalize(reply(9)),
      item = result.items[0];
    assert('citationRef' in item);
    const resolved = f.graph.resolve(item.citationRef);
    assert(resolved.status === 'complete');
    assert.equal(resolved.sourceCount, 1);
    assert.equal(resolved.partCount, 9);
    assert.deepEqual(
      resolved.sources[0].parts.map((p) => p.hash).sort(),
      f.units.map((u) => u.hash).sort(),
    );
  } finally {
    f.db.close();
  }
});

test('no-graph and legacy sourceIds paths keep their four-reference contract', () => {
  const f = fixture();
  try {
    assert.throws(() => f.normalize(reply(9), f.bind(), 4000, false), invalid);
    assert.throws(
      () =>
        f.normalize({
          items: [{ kind: 'reported', text: 'old wire', sourceIds: f.messages.map((m) => m.id) }],
        }),
      invalid,
    );
    assert.equal(f.graphCount(), 0);
  } finally {
    f.db.close();
  }
});

test('wide fan-in still rejects unknown refs, changed input/unit hashes and supervisor authority before writes', () => {
  for (const change of ['unknown', 'input-hash', 'unit-hash', 'authority', 'constraint']) {
    const f = fixture(9, false, true);
    try {
      const value = reply(9),
        binding = f.bind();
      if (change === 'unknown') value.items[0].sourceRefs[8] = 's999';
      if (change === 'input-hash') binding.inputHash = '0'.repeat(64);
      if (change === 'unit-hash') f.units[8].hash = '0'.repeat(64);
      if (change === 'authority') {
        const entries = structuredClone(f.catalog);
        if ('sources' in entries[8]) entries[8].sources[0].authority = 'user';
        Object.assign(binding, f.bind(entries));
      }
      if (change === 'constraint') value.items[0].kind = 'constraint';
      const before = f.snapshot();
      assert.throws(() => f.normalize(value, binding), invalid, change);
      assert.equal(f.graphCount(), 0);
      assert.equal(f.snapshot(), before);
    } finally {
      f.db.close();
    }
  }
});

test('catalog capacity and unchanged visible budget remain bounds before graph writes', () => {
  const f = fixture();
  try {
    assert.throws(() => f.normalize(reply(9, 'x'.repeat(600)), f.bind(), 500), /超过 500/u);
    const overCatalog = reply(9);
    overCatalog.items[0].sourceRefs.push('s0');
    assert.throws(() => f.normalize(overCatalog), invalid);
    assert.throws(
      () => f.normalize({ items: [{ ...reply(9).items[0], untrusted: true }] }),
      invalid,
    );
    assert.equal(f.graphCount(), 0);
  } finally {
    f.db.close();
  }
});
