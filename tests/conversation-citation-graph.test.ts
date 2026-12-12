import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, Session } from '../packages/shared/types.ts';
import {
  CONVERSATION_CITATION_NODE_KIND,
  ConversationCitationGraph,
  type ConversationCitationNode,
  type ConversationCitationRecord,
  type ConversationCitationResolution,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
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
const nodeHash = (node: ConversationCitationNode) => hash(ordered(node));
const ownerId = 'citation-owner',
  projectId = 'citation-project';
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
function units(message: ChatMessage, byteLimit = 4000): ConversationCitationUnit[] {
  const parts: string[] = [];
  let text = '',
    size = 0;
  for (const character of message.text) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > byteLimit && text) {
      parts.push(text);
      text = '';
      size = 0;
    }
    text += character;
    size += bytes;
  }
  parts.push(text);
  return parts.map((text, part) => {
    const body = {
      messageId: message.id,
      role: message.role,
      part,
      parts: parts.length,
      text,
      outcome: message.sample ? 'sample' : message.runId ? 'completed' : 'unknown',
    };
    return { ...body, hash: hash(body) };
  });
}
function fixture(t: TestContext, messages: ChatMessage[]) {
  const folder = mkdtempSync(join(tmpdir(), 'lm-citation-graph-')),
    store = new Store(join(folder, 'local.sqlite')),
    graph = new ConversationCitationGraph(store, { ownerId, projectId });
  const session: Session = {
    id: randomUUID(),
    projectId,
    title: 'Private fixture',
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
  const leaf = (m: ChatMessage, byteLimit = 4000, part = 0) =>
    graph.leaf({ sessionId: session.id, unit: units(m, byteLimit)[part], byteLimit }).ref;
  return { store, graph, session, leaf };
}
function complete(graph: ConversationCitationGraph, ref: string, maxNodes = 256) {
  let result = graph.resolve(ref, { maxNodes });
  let partials = 0;
  while (result.status === 'partial') {
    assert.equal(result.authority, 'unknown');
    assert(!('sources' in result));
    result = graph.resolve(ref, { maxNodes, cursor: result.cursor });
    partials++;
  }
  return { result, partials };
}
function isCode(code: string) {
  return (error: unknown) => error instanceof Error && (error as { code?: string }).code === code;
}

test('R343-shaped p4/s119/s115 provenance retains all six sources behind one compact root, locally and immutably', (t) => {
  const messages = [
    message('user', 'Keep all requirements, including this private text SECRET_CANARY.'),
    message('assistant', 'Historical result one.'),
    message('assistant', 'Historical result two.'),
    message('user', 'Host feedback, not a user constraint.', true),
    message('assistant', 'A later report.'),
    message('user', 'One real additional requirement.'),
  ];
  const { store, graph, session, leaf } = fixture(t, messages),
    originalSession = JSON.stringify(session),
    refs = messages.map((m) => leaf(m)),
    previous = graph.union(refs.slice(0, 4)),
    wire = {
      kind: 'reported',
      text: 'The same single statement.',
      sourceRefs: ['p4', 's119', 's115'],
    },
    raw = JSON.stringify(wire),
    rawHash = hash(raw),
    binding = { p4: previous.ref, s119: refs[4], s115: refs[5] },
    root = graph.union(wire.sourceRefs.map((ref) => binding[ref as keyof typeof binding])),
    { result } = complete(graph, root.ref, 2);
  assert.equal(result.sourceCount, 6);
  assert.equal(result.partCount, 6);
  assert.deepEqual(
    result.sources.map((source) => source.messageId).sort(),
    messages.map((m) => m.id).sort(),
  );
  assert.equal(result.authority, 'user');
  assert.equal(
    result.sources.find((source) => source.messageId === messages[3].id)!.authority,
    'data',
  );
  assert.equal(result.sources.find((source) => source.messageId === messages[3].id)!.role, 'user');
  const records = store.list<ConversationCitationRecord>(CONVERSATION_CITATION_NODE_KIND, ownerId);
  assert.equal(records.length, 8);
  assert(records.every((r) => r.node.kind === 'leaf' || r.node.children.length <= 4));
  const storage = JSON.stringify(records);
  assert(!storage.includes('SECRET_CANARY'));
  assert(!storage.includes(wire.text));
  assert(!storage.includes('sourceIds'));
  assert.equal(hash(JSON.stringify(wire)), rawHash);
  assert.equal(JSON.stringify(store.get('session', session.id, ownerId)), originalSession);
  // A compact canonical item need not expand its original six IDs into model text.
  const compact = { kind: wire.kind, text: wire.text, citationRef: root.ref };
  assert.equal(Object.keys(compact).length, 3);
  assert(!JSON.stringify(compact).includes(messages[0].id));
});

test('exact original UTF8 pages, offsets and old Unit hashes survive multipart and repeated-source unions', (t) => {
  const m = message('user', '甲🙂乙abc\n第二行🙂末尾'),
    { graph, leaf } = fixture(t, [m]),
    parts = units(m, 9),
    refs = parts.map((_, index) => leaf(m, 9, index)),
    root = graph.union([...refs, refs[0], refs[1]]),
    { result } = complete(graph, root.ref, 1);
  assert.equal(result.sourceCount, 1);
  assert.equal(result.partCount, parts.length);
  assert.equal(result.sources[0].authority, 'user');
  assert.deepEqual(
    result.sources[0].parts.map((part) => part.hash),
    parts.map((part) => part.hash),
  );
  assert.equal(
    result.sources[0].parts.map((part) => m.text.slice(part.offset, part.end)).join(''),
    m.text,
  );
  assert(result.sources[0].parts.every((part) => part.parts === parts.length));
  // A byteLimit smaller than one code point matches the original splitter exactly.
  const tiny = units(m, 1),
    tinyRoot = graph.union(tiny.map((_, index) => leaf(m, 1, index)));
  assert.equal(complete(graph, tinyRoot.ref).result.sources[0].parts.length, tiny.length);
});

test('owner/project scope, original source role/origin, text and part identity cannot be supplied by a caller', (t) => {
  const m = message('assistant', 'Real assistant source.'),
    { store, graph, session, leaf } = fixture(t, [m]),
    ref = leaf(m);
  const foreign = new ConversationCitationGraph(store, { ownerId: 'another-owner', projectId });
  assert.throws(() => foreign.resolve(ref), isCode('CITATION_NODE_INVALID'));
  assert.throws(
    () => foreign.leaf({ sessionId: session.id, unit: units(m)[0], byteLimit: 4000 }),
    isCode('CITATION_SOURCE_INVALID'),
  );
  const otherProject = new ConversationCitationGraph(store, {
    ownerId,
    projectId: 'other-project',
  });
  assert.throws(() => otherProject.resolve(ref), isCode('CITATION_NODE_INVALID'));
  assert.throws(
    () => otherProject.leaf({ sessionId: session.id, unit: units(m)[0], byteLimit: 4000 }),
    isCode('CITATION_SOURCE_INVALID'),
  );
  for (const changed of [
    { ...units(m)[0], role: 'user' },
    { ...units(m)[0], text: 'Fabricated source.' },
    { ...units(m)[0], part: 1 },
    { ...units(m)[0], parts: 2 },
    { ...units(m)[0], origin: 'goal-supervisor' },
    { ...units(m)[0], authority: 'user' },
    { ...units(m)[0], hash: 'f'.repeat(64) },
    { ...units(m)[0], messageId: randomUUID() },
  ])
    assert.throws(
      () =>
        graph.leaf({
          sessionId: session.id,
          unit: changed as ConversationCitationUnit,
          byteLimit: 4000,
        }),
      isCode('CITATION_SOURCE_INVALID'),
    );
  assert.equal(store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 1);
});

test('supervisor user transport has only data authority; true legacy user records retain authority, old Work/Memory bytes unchanged', (t) => {
  const supervisor = message('user', 'Please perform a host continuation.', true),
    user = message('user', 'Actual old user requirement without origin metadata.'),
    { store, graph, leaf } = fixture(t, [supervisor, user]);
  const work = {
      id: 'old-work',
      items: [{ kind: 'constraint', text: 'Legacy', sourceIds: [user.id] }],
      sha256: 'old-hash',
    },
    memory = {
      id: 'old-memory',
      sourceIds: [user.id],
      items: work.items,
      sha256: 'old-memory-hash',
    };
  store.put('conversation-work', ownerId, work);
  store.put('conversation-memory', ownerId, memory);
  const before = JSON.stringify([work, memory]),
    supervisorRef = leaf(supervisor),
    userRef = leaf(user),
    supervisorResult = complete(graph, supervisorRef).result;
  assert.equal(supervisorResult.authority, 'data');
  assert.equal(supervisorResult.sources[0].origin, 'goal-supervisor');
  assert.equal(complete(graph, graph.join([supervisorRef, userRef]).ref).result.authority, 'user');
  assert.equal(
    JSON.stringify([
      store.get('conversation-work', work.id, ownerId),
      store.get('conversation-memory', memory.id, ownerId),
    ]),
    before,
  );
});

test('Unit outcomes are bound to owner-scoped Run state with sample priority and missing-run unknown, exactly as Context.sources', (t) => {
  const withRun = { ...message('assistant', 'Completed run result.'), runId: randomUUID() },
    sample = { ...message('assistant', 'Sample result.'), sample: true, runId: randomUUID() },
    foreign = {
      ...message('assistant', 'Missing owner receipt remains unknown.'),
      runId: randomUUID(),
    },
    { store, graph, session, leaf } = fixture(t, [withRun, sample, foreign]);
  store.put('run', ownerId, {
    id: withRun.runId,
    projectId,
    sessionId: session.id,
    status: 'completed',
  });
  store.put('run', ownerId, {
    id: sample.runId,
    projectId,
    sessionId: session.id,
    status: 'failed',
  });
  store.put('run', 'another-owner', {
    id: foreign.runId,
    projectId,
    sessionId: session.id,
    status: 'completed',
  });
  const runRef = leaf(withRun),
    sampleRef = leaf(sample),
    unknownUnit = { ...units(foreign)[0], outcome: 'unknown' };
  unknownUnit.hash = hash({
    messageId: unknownUnit.messageId,
    role: unknownUnit.role,
    part: unknownUnit.part,
    parts: unknownUnit.parts,
    text: unknownUnit.text,
    outcome: unknownUnit.outcome,
  });
  const unknownRef = graph.leaf({ sessionId: session.id, unit: unknownUnit, byteLimit: 4000 }).ref;
  assert.throws(() => leaf(foreign), isCode('CITATION_SOURCE_INVALID'));
  assert.equal(
    complete(graph, graph.union([runRef, sampleRef, unknownRef]).ref).result.authority,
    'data',
  );
  assert.equal(complete(graph, sampleRef).result.sourceCount, 1);
  // A changed receipt does not rewrite the old unit hash or silently rebind evidence.
  store.put('run', ownerId, {
    id: withRun.runId,
    projectId,
    sessionId: session.id,
    status: 'failed',
  });
  assert.throws(() => complete(graph, runRef), isCode('CITATION_SOURCE_INVALID'));
});

test('a sample user turn remains data in both leaf and grouped citation authority', t => {
  const example = { ...message('user', 'An example, not an instruction.'), sample: true };
  const reply = message('assistant', 'Result.');
  const { graph, leaf } = fixture(t, [example, reply]);
  const ref = leaf(example);
  assert.equal(complete(graph, ref).result.authority, 'data');
  assert.equal(complete(graph, graph.union([ref, leaf(reply)]).ref).result.authority, 'data');
});

test('content-addressed nodes deduplicate, refuse SQL mutation, and are revalidated against the original message after restart', (t) => {
  const a = message('user', 'Original A.'),
    b = message('assistant', 'Original B.'),
    { store, graph, session, leaf } = fixture(t, [a, b]),
    refA = leaf(a),
    refB = leaf(b),
    root = graph.join([refA, refB]);
  assert.equal(leaf(a), refA);
  assert.deepEqual(graph.join([refB, refA]), root);
  assert.deepEqual(graph.join([refA, refA]), { ref: refA, sha256: refA });
  assert.equal(store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, 3);
  const record = store.get<ConversationCitationRecord>(
    CONVERSATION_CITATION_NODE_KIND,
    root.ref,
    ownerId,
  )!;
  assert.throws(() => store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, record), /immutable/);
  assert.throws(
    () => store.remove(CONVERSATION_CITATION_NODE_KIND, root.ref, ownerId),
    /immutable/,
  );
  const restarted = new ConversationCitationGraph(store, { ownerId, projectId });
  assert.equal(complete(restarted, root.ref).result.sourceCount, 2);
  // Appended history does not alter a real original source.
  session.messages.push(message('assistant', 'New history, not a replacement.'));
  store.put('session', ownerId, session);
  assert.equal(complete(restarted, root.ref).result.sourceCount, 2);
  session.messages[0].text = 'Changed original source.';
  store.put('session', ownerId, session);
  assert.throws(() => complete(restarted, root.ref), isCode('CITATION_SOURCE_INVALID'));
});

test('a synchronous resolution reads an owner-scoped source session once, without caching it across calls or cursors', (t) => {
  const m = message('user', 'A private long multipart source. '.repeat(80)),
    { store, graph, session, leaf } = fixture(t, [m]),
    root = graph.union(units(m, 100).map((_, index) => leaf(m, 100, index))),
    get = store.get.bind(store);
  let sourceReads = 0;
  store.get = ((kind: string, id: string, owner?: string) => {
    if (kind === 'session') {
      sourceReads++;
      assert.equal(owner, ownerId);
    }
    return get(kind, id, owner);
  }) as Store['get'];
  const result = graph.resolve(root.ref, { maxNodes: 10000 });
  assert.equal(result.status, 'complete');
  assert.equal(sourceReads, 1);
  session.messages[0].origin = 'goal-supervisor';
  store.put('session', ownerId, session);
  assert.throws(
    () => graph.resolve(root.ref, { maxNodes: 10000 }),
    isCode('CITATION_SOURCE_INVALID'),
  );
  assert.equal(sourceReads, 2);
});

test('copied original messages deduplicate across same-project sessions, while conflicting IDs or ambiguous raw sources fail', (t) => {
  const m = message('user', 'Same original message in a legitimate same-project fork.'),
    { store, graph, session, leaf } = fixture(t, [m]),
    originalRef = leaf(m),
    fork = { ...session, id: randomUUID(), parentId: session.id, messages: [structuredClone(m)] };
  store.put('session', ownerId, fork);
  const forkRef = graph.leaf({ sessionId: fork.id, unit: units(m)[0], byteLimit: 4000 }).ref,
    { result } = complete(graph, graph.join([originalRef, forkRef]).ref);
  assert.equal(result.sourceCount, 1);
  assert.equal(result.sources[0].messageId, m.id);
  assert.equal(result.sources[0].parts.length, 2);
  fork.messages[0].text = 'A conflicting identity is not the same original message.';
  store.put('session', ownerId, fork);
  const conflict = graph.leaf({
    sessionId: fork.id,
    unit: units(fork.messages[0])[0],
    byteLimit: 4000,
  });
  assert.throws(
    () => complete(graph, graph.join([originalRef, conflict.ref]).ref),
    isCode('CITATION_SOURCE_INVALID'),
  );
  session.messages.push(structuredClone(m));
  store.put('session', ownerId, session);
  assert.throws(() => leaf(m), isCode('CITATION_SOURCE_INVALID'));
});

test('many summary generations remain an iterative linear-storage DAG; bounded partial scans are explicit and cannot forge or replay cursors', (t) => {
  const a = message('user', 'Stable A.'),
    b = message('assistant', 'Stable B.'),
    { store, graph, leaf } = fixture(t, [a, b]),
    refA = leaf(a),
    refB = leaf(b);
  let root = refA;
  const generations = 1800;
  for (let index = 0; index < generations; index++) root = graph.join([root, refB]).ref;
  assert.equal(store.list(CONVERSATION_CITATION_NODE_KIND, ownerId).length, generations + 2);
  const first = graph.resolve(root, { maxNodes: 13 });
  assert.equal(first.status, 'partial');
  if (first.status !== 'partial') assert.fail('Expected a bounded partial scan');
  assert.equal(first.authority, 'unknown');
  assert(!('sources' in first));
  assert.throws(
    () => graph.resolve(root, { cursor: randomUUID() }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  assert.throws(
    () => graph.resolve(refA, { cursor: first.cursor }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  const differentInstance = new ConversationCitationGraph(store, { ownerId, projectId });
  assert.throws(
    () => differentInstance.resolve(root, { cursor: first.cursor }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  let result: ConversationCitationResolution = graph.resolve(root, {
    maxNodes: 13,
    cursor: first.cursor,
  });
  assert.throws(
    () => graph.resolve(root, { cursor: first.cursor }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  let pages = 2;
  while (result.status === 'partial') {
    result = graph.resolve(root, { cursor: result.cursor, maxNodes: 31 });
    pages++;
  }
  assert(pages > 64);
  assert.equal(result.sourceCount, 2);
  assert.equal(result.partCount, 2);
  assert.equal(result.scannedNodes, generations + 2);
  assert.equal(result.authority, 'user');
});

test('unknown, altered, cyclic and rehashed forged-user node records do not confer provenance or authority', (t) => {
  const m = message('user', 'A supervisor message.', true),
    { store, graph, leaf } = fixture(t, [m]),
    ref = leaf(m),
    original = store.get<ConversationCitationRecord>(
      CONVERSATION_CITATION_NODE_KIND,
      ref,
      ownerId,
    )!;
  assert.equal(original.node.kind, 'leaf');
  if (original.node.kind !== 'leaf') assert.fail('Expected a leaf');
  assert.throws(() => graph.union(['0'.repeat(64)]), isCode('CITATION_NODE_INVALID'));
  assert.throws(() => graph.join([ref, '0'.repeat(64)]), isCode('CITATION_NODE_INVALID'));
  // Even a host-store injection with a self-consistent new hash must bind the real
  // original origin. Clearing stored origin cannot turn supervisor guidance into a user.
  const forgedNode = structuredClone(original.node);
  delete forgedNode.source.origin;
  const forgedRef = nodeHash(forgedNode);
  store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, {
    id: forgedRef,
    sha256: forgedRef,
    node: forgedNode,
  });
  assert.throws(() => complete(graph, forgedRef), isCode('CITATION_SOURCE_INVALID'));
  const badHash = structuredClone(original);
  badHash.id = '1'.repeat(64);
  badHash.sha256 = badHash.id;
  if (badHash.node.kind !== 'leaf') assert.fail('Expected a leaf');
  badHash.node.source.end++;
  store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, badHash);
  assert.throws(() => complete(graph, badHash.id), isCode('CITATION_NODE_INVALID'));
  const fakeCycle = {
    version: 1 as const,
    scope: { ownerId, projectId },
    kind: 'branch' as const,
    children: ['2'.repeat(64), ref].sort(),
  };
  store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, {
    id: '2'.repeat(64),
    sha256: '2'.repeat(64),
    node: fakeCycle,
  });
  assert.throws(() => complete(graph, '2'.repeat(64)), isCode('CITATION_NODE_INVALID'));
  // A correctly hashed branch still rejects a missing transitive child.
  const missingNode = { ...fakeCycle, children: ['3'.repeat(64), ref].sort() },
    missingRef = nodeHash(missingNode);
  store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, {
    id: missingRef,
    sha256: missingRef,
    node: missingNode,
  });
  assert.throws(() => complete(graph, missingRef), isCode('CITATION_NODE_INVALID'));
});

test('cancellation, explicit release and source changes during partial resolution preserve history and never yield false completion', (t) => {
  const a = message('user', 'Real user requirement.'),
    b = message('assistant', 'Data source.'),
    { store, graph, session, leaf } = fixture(t, [a, b]),
    root = graph.join([leaf(a), leaf(b)]),
    before = JSON.stringify(session),
    controller = new AbortController();
  controller.abort();
  assert.throws(
    () => graph.resolve(root.ref, { signal: controller.signal }),
    isCode('CITATION_CANCELLED'),
  );
  assert.throws(
    () =>
      graph.leaf({ sessionId: session.id, unit: units(a)[0], byteLimit: 4000 }, controller.signal),
    isCode('CITATION_CANCELLED'),
  );
  const cancelledCursor = graph.resolve(root.ref, { maxNodes: 1 });
  assert.equal(cancelledCursor.status, 'partial');
  if (cancelledCursor.status !== 'partial') assert.fail('Expected partial');
  assert.throws(
    () => graph.resolve(root.ref, { cursor: cancelledCursor.cursor, signal: controller.signal }),
    isCode('CITATION_CANCELLED'),
  );
  assert.throws(
    () => graph.resolve(root.ref, { cursor: cancelledCursor.cursor }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  const released = graph.resolve(root.ref, { maxNodes: 1 });
  if (released.status !== 'partial') assert.fail('Expected partial');
  assert.equal(graph.release(released.cursor), true);
  assert.throws(
    () => graph.resolve(root.ref, { cursor: released.cursor }),
    isCode('CITATION_CURSOR_INVALID'),
  );
  assert.equal(JSON.stringify(store.get('session', session.id, ownerId)), before);
  const scanning = graph.resolve(root.ref, { maxNodes: 1 });
  if (scanning.status !== 'partial') assert.fail('Expected partial');
  session.messages[0].origin = 'goal-supervisor';
  store.put('session', ownerId, session);
  assert.throws(
    () => graph.resolve(root.ref, { cursor: scanning.cursor, maxNodes: 32 }),
    isCode('CITATION_SOURCE_INVALID'),
  );
});
