import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, Session } from '../packages/shared/types.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import {
  CONVERSATION_CITATION_NODE_KIND,
  ConversationCitationGraph,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';

type RecordValue = Record<string, any>;
type StoredRecord = RecordValue & { id: string };
type RecoveryScope = { ownerId: string; projectId: string; sessionId: string; runId: string };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rawHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const at = '2026-11-04T00:00:00.000Z';
const recoveryKind = 'conversation-summary-recovery';
function signed<T extends object>(value: T) {
  return { ...value, sha256: hash(value) };
}
function resign(value: StoredRecord): StoredRecord & { sha256: string } {
  const { sha256: _, ...body } = value;
  return signed({ ...body, id: value.id });
}
function allRows(store: Store) {
  return store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as {
    kind: string;
    id: string;
    owner: string;
    data: string;
  }[];
}
function unchangedOriginalRows(store: Store, original: ReturnType<typeof allRows>) {
  for (const row of original) {
    const actual = store.db
      .prepare('SELECT owner,data FROM records WHERE kind=? AND id=?')
      .get(row.kind, row.id) as { owner: string; data: string } | undefined;
    assert.deepEqual(actual && { ...actual }, { owner: row.owner, data: row.data }, row.kind);
  }
}
function unitsOf(messages: (ChatMessage & { outcome?: string })[], byteLimit = 4000) {
  return messages.flatMap((message) => {
    const pieces: string[] = [];
    let text = '',
      size = 0;
    for (const char of message.text) {
      const n = Buffer.byteLength(char);
      if (size + n > byteLimit && text) {
        pieces.push(text);
        text = '';
        size = 0;
      }
      text += char;
      size += n;
    }
    pieces.push(text);
    return pieces.map((text, part): ConversationCitationUnit => {
      const unit = {
        messageId: message.id,
        role: message.role,
        part,
        parts: pieces.length,
        text,
        outcome: (message.outcome || 'unknown') as ConversationCitationUnit['outcome'],
      };
      return { ...unit, hash: hash(unit) };
    });
  });
}
function createHarness(t: TestContext, allowLocalHttp = false) {
  const folder = mkdtempSync(join(tmpdir(), 'lm-summary-recovery-')),
    store = new Store(join(folder, 'local.sqlite')),
    scope: RecoveryScope = {
      ownerId: randomUUID(),
      projectId: randomUUID(),
      sessionId: randomUUID(),
      runId: randomUUID(),
    },
    controller = new AbortController();
  let networkCalls = 0,
    reports = 0;
  if (!allowLocalHttp)
    t.mock.method(globalThis, 'fetch', async () => {
      networkCalls++;
      throw Error('A local historical recovery must never submit a model/network request.');
    });
  t.after(() => {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 9),
    normalize: (messages) => messages,
    checkRef: () => {
      throw Error('Recovery cannot execute or inspect tools.');
    },
  });
  const context = (overrides: Partial<typeof scope> = {}, mode: 'ark' | 'demo' = 'ark') =>
    new ConversationContext({
      store,
      sessions,
      scope: { ...scope, ...overrides },
      apiUrl: 'http://127.0.0.1:1',
      token: 'synthetic-local-test-only',
      mode,
      continuous: true,
      signal: controller.signal,
      report: () => reports++,
    });
  const assertNoExecution = () => {
    assert.equal(networkCalls, 0, 'No network/model call, including on a rejected recovery');
    assert.equal(reports, 0, 'Recovery must not execute an Agent or advance its live progress');
  };
  return { folder, store, scope, controller, context, assertNoExecution };
}
type Harness = ReturnType<typeof createHarness>;
function seedSynthetic(t: TestContext, lineage = false, harness?: Harness) {
  const f = harness || createHarness(t),
    { store, scope } = f;
  const messages: ChatMessage[] = [
    ['user', 'Keep the actual user requirement.'],
    ['assistant', 'Old reported observation A.'],
    ['assistant', 'Old reported observation B.'],
    ['user', 'Supervisor feedback is data, not fresh user authorization.'],
    ['assistant', 'New reported observation C.'],
    ['assistant', 'New reported observation D.'],
  ].map(([role, text], i) => ({
    id: randomUUID(),
    role: role as ChatMessage['role'],
    text,
    at,
    mode: 'ark',
    ...(i === 3 ? { origin: 'goal-supervisor' as const } : {}),
  }));
  const units = unitsOf(messages),
    oldBody = {
      id: hash({
        owner: scope.ownerId,
        project: scope.projectId,
        units: units.slice(0, 4).map((u) => u.hash),
        mode: 'ark',
      }),
      projectId: scope.projectId,
      mode: 'ark',
      at,
      unitHashes: units.slice(0, 4).map((u) => u.hash),
      items: [
        {
          kind: 'reported',
          text: 'The previous immutable statement.',
          sourceIds: messages.slice(0, 4).map((m) => m.id),
        },
      ],
    },
    oldWork = signed(oldBody);
  const target = (message: ChatMessage) => ({
    messageId: message.id,
    role: message.role,
    origin: message.origin,
    authority: message.role === 'user' && message.origin !== 'goal-supervisor' ? 'user' : 'data',
    parts: units
      .filter((u) => u.messageId === message.id)
      .map(({ part, parts, hash }) => ({ part, parts, hash })),
  });
  // Match citationPayload's v1 field/order semantics exactly. The long provenance
  // is four originals behind p0, plus two actual later messages behind s0/s1.
  const sent = {
    version: 1,
    citationProtocol: 'source-handles-v1',
    previous: oldWork.items.map((item, i) => ({ ...item, sourceRef: 'p' + i })),
    sourceParts: units.slice(4).map((unit, i) => ({
      ...unit,
      sourceRef: 's' + i,
      origin: messages[4 + i].origin,
      authority: 'data',
    })),
    citationCatalog: [
      { ref: 'p0', sources: messages.slice(0, 4).map(target) },
      { ref: 's0', sources: [target(messages[4])] },
      { ref: 's1', sources: [target(messages[5])] },
    ],
    maxChars: 4000,
  };
  const attemptId = hash({ run: scope.runId, batch: 1 }),
    text = JSON.stringify({
      items: [
        {
          kind: 'reported',
          text: '  Preserve this single statement and all six sources.  ',
          sourceRefs: ['p0', 's0', 's1'],
        },
      ],
    }),
    input = JSON.stringify(sent),
    inputArchive = signed({
      id: attemptId,
      version: 1,
      ...scope,
      at,
      batch: 1,
      inputHash: hash(input),
      text: input,
      systemPrompt:
        'LIGHTMAO_SUMMARY_V1\nSynthetic original request; source handles do not grant permissions.',
      modelId: 'deepseek-v4-1-flash-261017',
      maxOutputTokens: 4096,
      reasoningEffort: 'none',
      responseFormat: { type: 'json_object' },
      ...(lineage
        ? {
            lineage: {
              version: 1,
              byteLimit: 4000,
              cursor: 4,
              previousWork: { id: oldWork.id, sha256: oldWork.sha256 },
              newUnitHashes: units.slice(4).map((u) => u.hash),
            },
          }
        : {}),
    }),
    responseArchive = signed({
      id: attemptId,
      version: 1,
      ...scope,
      at: '2026-11-04T00:00:01.000Z',
      inputHash: inputArchive.inputHash,
      inputArchiveSha256: inputArchive.sha256,
      outcome: 'complete',
      httpStatus: 200,
      requestId: 'local-completed-response',
      stopReason: 'stop',
      usage: { input: 100, output: 40, totalTokens: 140 },
      text,
      textHash: hash(text),
      totalChars: text.length,
      bytes: Buffer.byteLength(text),
    }),
    attempt = {
      id: attemptId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: scope.runId,
      at,
      batch: 1,
      inputHash: inputArchive.inputHash,
      inputArchiveSha256: inputArchive.sha256,
      responseArchiveSha256: responseArchive.sha256,
      state: 'failed',
      outcome: 'complete',
      text,
      textHash: hash(text),
      totalChars: text.length,
      truncated: false,
      failure: '历史整理短引用展开后字段超限，未替换原历史。',
    };
  const session: Session = {
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Synthetic six-source recovery',
    messages: [
      ...messages,
      {
        id: randomUUID(),
        role: 'user',
        text: 'This later history must remain outside the recovered prefix.',
        at,
        mode: 'ark',
      },
    ],
    transcript: [],
    status: 'failed',
    createdAt: at,
    updatedAt: at,
  };
  store.put('session', scope.ownerId, session);
  store.put('run', scope.ownerId, {
    id: scope.runId,
    ownerId: scope.ownerId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    mode: 'ark',
    status: 'failed',
    prompt: 'Original attempt failed validation.',
    text: '',
    startedAt: at,
    endedAt: '2026-11-04T00:00:02.000Z',
    historyContext: { budgetTokens: 1024000 },
  });
  store.put('conversation-work', scope.ownerId, oldWork);
  store.put('conversation-summary-input', scope.ownerId, inputArchive);
  store.put('conversation-summary-response', scope.ownerId, responseArchive);
  store.put('conversation-attempt', scope.ownerId, attempt);
  store.put('usage', scope.ownerId, {
    id: 'original-usage',
    state: 'completed',
    tokens: 140,
    requestId: responseArchive.requestId,
  });
  store.put('agent-goal', scope.ownerId, {
    id: 'original-goal',
    sessionId: scope.sessionId,
    projectId: scope.projectId,
    status: 'interrupted',
    checkpointCount: 17,
    runtime: { noProgressCheckpoints: 5 },
  });
  return { ...f, messages, units, oldWork, attemptId, sent, originalReply: JSON.parse(text) };
}
type Fixture = ReturnType<typeof seedSynthetic>;
function putChanged(f: Fixture, kind: string, mutate: (value: RecordValue) => void) {
  const value = f.store.get<StoredRecord>(
    kind,
    kind === 'session' ? f.scope.sessionId : kind === 'run' ? f.scope.runId : f.attemptId,
    f.scope.ownerId,
  )!;
  mutate(value);
  f.store.put(kind, f.scope.ownerId, value);
}
function rewriteInput(f: Fixture, mutate: (sent: RecordValue, archive: RecordValue) => void) {
  const input = f.store.get<StoredRecord>(
      'conversation-summary-input',
      f.attemptId,
      f.scope.ownerId,
    )!,
    sent = JSON.parse(input.text);
  mutate(sent, input);
  input.text = JSON.stringify(sent);
  input.inputHash = hash(input.text);
  const nextInput = resign(input);
  f.store.put('conversation-summary-input', f.scope.ownerId, nextInput);
  const response = f.store.get<StoredRecord>(
    'conversation-summary-response',
    f.attemptId,
    f.scope.ownerId,
  )!;
  response.inputHash = nextInput.inputHash;
  response.inputArchiveSha256 = nextInput.sha256;
  const nextResponse = resign(response);
  f.store.put('conversation-summary-response', f.scope.ownerId, nextResponse);
  putChanged(f, 'conversation-attempt', (attempt) => {
    attempt.inputHash = nextInput.inputHash;
    attempt.inputArchiveSha256 = nextInput.sha256;
    attempt.responseArchiveSha256 = nextResponse.sha256;
  });
}
function rewriteResponse(f: Fixture, mutate: (reply: RecordValue, archive: RecordValue) => void) {
  const response = f.store.get<StoredRecord>(
      'conversation-summary-response',
      f.attemptId,
      f.scope.ownerId,
    )!,
    reply = JSON.parse(response.text);
  mutate(reply, response);
  response.text = JSON.stringify(reply);
  response.textHash = hash(response.text);
  response.totalChars = response.text.length;
  response.bytes = Buffer.byteLength(response.text);
  const next = resign(response);
  f.store.put('conversation-summary-response', f.scope.ownerId, next);
  putChanged(f, 'conversation-attempt', (attempt) => {
    attempt.text = response.text;
    attempt.textHash = response.textHash;
    attempt.totalChars = response.totalChars;
    attempt.responseArchiveSha256 = next.sha256;
  });
}
function assertRecovered(
  f: Harness,
  attemptId: string,
  expected: {
    completed: number;
    consumed: number;
    previousId: string;
    previousSha: string;
    items: RecordValue[];
    overflowIndex: number;
    sourceIds: string[];
  },
) {
  const context = f.context(),
    before = allRows(f.store),
    receipt = context.recoverSummaryAttempt(attemptId);
  assert(!(receipt instanceof Promise), 'Recovery is synchronous and local');
  assert.equal(receipt.validator, 'conversation-lineage-v2');
  assert.equal(receipt.version, 1);
  assert.equal(receipt.attemptId, attemptId);
  assert.deepEqual(receipt.previousWork, { id: expected.previousId, sha256: expected.previousSha });
  assert.equal(receipt.completedParts, expected.completed);
  assert.equal(receipt.consumedParts, expected.consumed);
  assert(receipt.visibleChars <= 4000);
  const { sha256, ...unsigned } = receipt;
  assert.equal(hash(unsigned), sha256);
  assert.deepEqual(f.store.get(recoveryKind, receipt.id, f.scope.ownerId), receipt);
  const work = f.store.get<RecordValue>('conversation-work', receipt.work.id, f.scope.ownerId)!;
  assert.equal(work.sha256, receipt.work.sha256);
  assert.equal(work.unitHashes.length, expected.completed);
  assert.deepEqual(
    work.items.map((item: RecordValue) => ({ kind: item.kind, text: item.text })),
    expected.items.map(({ kind, text }) => ({ kind, text })),
    'Every original statement, including whitespace, remains intact',
  );
  const item = work.items[expected.overflowIndex];
  assert.equal(typeof item.citationRef, 'string');
  assert(
    !item.sourceIds,
    'Do not flatten a six-source statement into a truncated four-source list',
  );
  const graph = new ConversationCitationGraph(f.store, {
    ownerId: f.scope.ownerId,
    projectId: f.scope.projectId,
  });
  let resolution = graph.resolve(item.citationRef, { maxNodes: 256 });
  while (resolution.status === 'partial')
    resolution = graph.resolve(item.citationRef, { maxNodes: 256, cursor: resolution.cursor });
  assert.equal(resolution.sourceCount, expected.sourceIds.length);
  assert.deepEqual(
    resolution.sources.map((s) => s.messageId).sort(),
    [...expected.sourceIds].sort(),
  );
  assert(f.store.list(CONVERSATION_CITATION_NODE_KIND, f.scope.ownerId).length > 0);
  unchangedOriginalRows(f.store, before);
  const after = allRows(f.store);
  assert.deepEqual(context.recoverSummaryAttempt(attemptId), receipt);
  assert.deepEqual(allRows(f.store), after, 'Idempotent recovery must not add or rewrite records');
  assert.equal(f.store.list(recoveryKind, f.scope.ownerId).length, 1);
  f.assertNoExecution();
  return { receipt, work, resolution };
}

test('working-policy32k summaries recover with their archived1800-character budget without changing legacy recovery', (t) => {
  const f = seedSynthetic(t, true);
  putChanged(f, 'run', (run) => {
    run.historyContext = { budgetTokens: 32768 };
  });
  rewriteInput(f, (sent, archive) => {
    sent.maxChars = 1800;
    archive.contextPolicy = 'working-context-258k-v1';
  });
  const before = allRows(f.store);
  const receipt = f.context().recoverSummaryAttempt(f.attemptId);
  assert(receipt.visibleChars <= 1800);
  unchangedOriginalRows(f.store, before);
  f.assertNoExecution();
});

for (const lineage of [false, true])
  test(`local recovery preserves all six sources and original records (${lineage ? 'explicit lineage metadata' : 'legacy v1 metadata'})`, (t) => {
    const f = seedSynthetic(t, lineage);
    assertRecovered(f, f.attemptId, {
      completed: 6,
      consumed: 2,
      previousId: f.oldWork.id,
      previousSha: f.oldWork.sha256,
      items: f.originalReply.items,
      overflowIndex: 0,
      sourceIds: f.messages.map((m) => m.id),
    });
  });

test('a new current-session message after the old batch is retained and does not change the recovered prefix', (t) => {
  const f = seedSynthetic(t);
  putChanged(f, 'session', (session) =>
    session.messages.push({
      id: randomUUID(),
      role: 'assistant',
      text: 'Later history remains unconsumed.',
      at,
      mode: 'ark',
    }),
  );
  const sessionBefore = JSON.stringify(f.store.get('session', f.scope.sessionId, f.scope.ownerId));
  assertRecovered(f, f.attemptId, {
    completed: 6,
    consumed: 2,
    previousId: f.oldWork.id,
    previousSha: f.oldWork.sha256,
    items: f.originalReply.items,
    overflowIndex: 0,
    sourceIds: f.messages.map((m) => m.id),
  });
  assert.equal(
    JSON.stringify(f.store.get('session', f.scope.sessionId, f.scope.ownerId)),
    sessionBefore,
  );
});

const rejected: [
  string,
  (f: Fixture) => void,
  Partial<Harness['scope']> | undefined,
  ('ark' | 'demo')?,
][] = [
  [
    'unknown submission',
    (f) =>
      putChanged(f, 'conversation-attempt', (a) => {
        a.outcome = 'unknown';
      }),
    undefined,
  ],
  [
    'known length-limited response',
    (f) => {
      putChanged(f, 'conversation-attempt', (a) => {
        a.outcome = 'known_length';
        a.truncated = true;
      });
    },
    undefined,
  ],
  [
    'cancelled original attempt',
    (f) =>
      putChanged(f, 'conversation-attempt', (a) => {
        a.state = 'cancelled';
        a.outcome = 'cancelled';
      }),
    undefined,
  ],
  [
    'missing explicit non-truncation proof',
    (f) =>
      putChanged(f, 'conversation-attempt', (a) => {
        delete a.truncated;
      }),
    undefined,
  ],
  [
    'HTTP rejection with complete-looking JSON',
    (f) =>
      rewriteResponse(f, (_r, a) => {
        a.httpStatus = 429;
      }),
    undefined,
  ],
  [
    'non-stop response',
    (f) =>
      rewriteResponse(f, (_r, a) => {
        a.stopReason = 'length';
      }),
    undefined,
  ],
  [
    'unknown response outcome',
    (f) =>
      rewriteResponse(f, (_r, a) => {
        a.outcome = 'unknown';
      }),
    undefined,
  ],
  [
    'original run is still running',
    (f) =>
      putChanged(f, 'run', (r) => {
        r.status = 'running';
        delete r.endedAt;
      }),
    undefined,
  ],
  [
    'original run has no endedAt',
    (f) =>
      putChanged(f, 'run', (r) => {
        delete r.endedAt;
      }),
    undefined,
  ],
  [
    'session has activeRunId',
    (f) =>
      putChanged(f, 'session', (s) => {
        s.activeRunId = randomUUID();
      }),
    undefined,
  ],
  [
    'another running run exists in the same session',
    (f) =>
      f.store.put('run', f.scope.ownerId, {
        id: randomUUID(),
        ownerId: f.scope.ownerId,
        projectId: f.scope.projectId,
        sessionId: f.scope.sessionId,
        mode: 'ark',
        status: 'running',
      }),
    undefined,
  ],
  ['different run scope', () => {}, { runId: 'another-run' }],
  ['different owner scope', () => {}, { ownerId: 'another-owner' }],
  ['different project scope', () => {}, { projectId: 'another-project' }],
  ['different session scope', () => {}, { sessionId: 'another-session' }],
  ['non-Ark mode', () => {}, undefined, 'demo'],
  [
    'invalid historical model window',
    (f) =>
      putChanged(f, 'run', (r) => {
        r.historyContext.budgetTokens = 100;
      }),
    undefined,
  ],
  [
    'source body changed',
    (f) =>
      putChanged(f, 'session', (s) => {
        s.messages[4].text += ' changed';
      }),
    undefined,
  ],
  [
    'source origin/authority changed without changing the unit text',
    (f) =>
      putChanged(f, 'session', (s) => {
        delete s.messages[3].origin;
      }),
    undefined,
  ],
  [
    'source order changed',
    (f) =>
      putChanged(f, 'session', (s) => {
        [s.messages[4], s.messages[5]] = [s.messages[5], s.messages[4]];
      }),
    undefined,
  ],
  [
    'input archive bytes tampered',
    (f) =>
      putChanged(f, 'conversation-summary-input', (a) => {
        a.text += ' ';
      }),
    undefined,
  ],
  [
    'response archive bytes tampered',
    (f) =>
      putChanged(f, 'conversation-summary-response', (a) => {
        a.text += ' ';
      }),
    undefined,
  ],
  [
    'input archive hash tampered',
    (f) =>
      putChanged(f, 'conversation-summary-input', (a) => {
        a.sha256 = 'f'.repeat(64);
      }),
    undefined,
  ],
  [
    'response archive hash tampered',
    (f) =>
      putChanged(f, 'conversation-summary-response', (a) => {
        a.sha256 = 'e'.repeat(64);
      }),
    undefined,
  ],
  [
    'attempt raw text disagrees with original response',
    (f) =>
      putChanged(f, 'conversation-attempt', (a) => {
        a.text += ' ';
      }),
    undefined,
  ],
  [
    'attempt batch disagrees with original input',
    (f) =>
      putChanged(f, 'conversation-attempt', (a) => {
        a.batch++;
      }),
    undefined,
  ],
  [
    'missing previous Work',
    (f) => f.store.remove('conversation-work', f.oldWork.id, f.scope.ownerId),
    undefined,
  ],
  [
    'previous Work hash tampered',
    (f) => {
      const w = f.store.get<StoredRecord>('conversation-work', f.oldWork.id, f.scope.ownerId)!;
      w.sha256 = 'a'.repeat(64);
      f.store.put('conversation-work', f.scope.ownerId, w);
    },
    undefined,
  ],
  [
    'previous Work text changed with a recomputed record hash',
    (f) => {
      const w = f.store.get<StoredRecord>('conversation-work', f.oldWork.id, f.scope.ownerId)!;
      w.items[0].text += ' changed';
      f.store.put('conversation-work', f.scope.ownerId, resign(w));
    },
    undefined,
  ],
  [
    'catalog claims a missing original message',
    (f) =>
      rewriteInput(f, (s) => {
        s.citationCatalog[0].sources[0].messageId = 'invented-original';
      }),
    undefined,
  ],
  [
    'catalog forges supervisor authority',
    (f) =>
      rewriteInput(f, (s) => {
        s.citationCatalog[0].sources[3].authority = 'user';
      }),
    undefined,
  ],
  [
    'catalog unit hash invented',
    (f) =>
      rewriteInput(f, (s) => {
        s.citationCatalog[1].sources[0].parts[0].hash = 'b'.repeat(64);
      }),
    undefined,
  ],
  [
    'new sourceParts text is not the actual original unit',
    (f) =>
      rewriteInput(f, (s) => {
        s.sourceParts[0].text += ' fabricated';
      }),
    undefined,
  ],
  [
    'response cites a nonexistent source handle',
    (f) =>
      rewriteResponse(f, (r) => {
        r.items[0].sourceRefs.push('s999');
      }),
    undefined,
  ],
  [
    'assistant-only provenance cannot create a user constraint',
    (f) =>
      rewriteResponse(f, (r) => {
        r.items[0].kind = 'constraint';
        r.items[0].sourceRefs = ['s0'];
      }),
    undefined,
  ],
  [
    'invalid response item after canonical archive hashing',
    (f) =>
      rewriteResponse(f, (r) => {
        r.items[0].unexpected = true;
      }),
    undefined,
  ],
];
for (const [name, mutate, scope, mode] of rejected)
  test(`recovery rejects ${name} without a new Work, recovery receipt or graph node`, (t) => {
    const f = seedSynthetic(t);
    mutate(f);
    const context = f.context(scope, mode || 'ark'),
      before = allRows(f.store);
    assert.throws(() => context.recoverSummaryAttempt(f.attemptId));
    assert.deepEqual(
      allRows(f.store),
      before,
      'A rejected recovery must be atomic and leave all original records byte-identical',
    );
    assert.equal(f.store.list(recoveryKind).length, 0);
    assert.equal(f.store.list(CONVERSATION_CITATION_NODE_KIND).length, 0);
    f.assertNoExecution();
  });

test('an already-aborted recovery signal cannot append local data or submit a model request', (t) => {
  const f = seedSynthetic(t),
    context = f.context(),
    before = allRows(f.store);
  f.controller.abort();
  assert.throws(() => context.recoverSummaryAttempt(f.attemptId));
  assert.deepEqual(allRows(f.store), before);
  f.assertNoExecution();
});

test('mismatched explicit lineage cursor cannot override the exact legacy input prefix', (t) => {
  const f = seedSynthetic(t, true);
  rewriteInput(f, (_sent, archive) => {
    archive.lineage.cursor = 3;
  });
  const context = f.context(),
    before = allRows(f.store);
  assert.throws(() => context.recoverSummaryAttempt(f.attemptId));
  assert.deepEqual(allRows(f.store), before);
  f.assertNoExecution();
});

test('authenticated HTTP recovery and receipt readback are idempotent, owner-scoped and never contact the model', async (t) => {
  const harness = createHarness(t, true);
  let modelRequests = 0;
  const upstream = createServer((_req, res) => {
    modelRequests++;
    res
      .writeHead(502, { 'content-type': 'application/json' })
      .end('{"error":"No model request is authorized by this local fixture"}');
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({
    dataDir: harness.folder,
    demo: true,
    arkKey: 'synthetic-recovery-http-only',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: harness.folder,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    tickMs: 3600000,
  });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    harness.scope.ownerId = login.user.id;
    const f = seedSynthetic(t, false, harness),
      base = `http://127.0.0.1:${(local.app.server.address() as { port: number }).port}`,
      postPath = `/local/sessions/${f.scope.sessionId}/context/recover/${f.attemptId}`,
      getPath = `/local/sessions/${f.scope.sessionId}/context/recoveries/${f.attemptId}`,
      headers = { authorization: 'Bearer ' + login.token, 'content-type': 'application/json' };
    const originalRows = allRows(f.store);
    const first = await fetch(base + postPath, { method: 'POST', headers, body: '{}' });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const receipt = (await first.json()) as RecordValue;
    assert.equal(receipt.validator, 'conversation-lineage-v2');
    assert.equal(receipt.completedParts, 6);
    assert.equal(receipt.consumedParts, 2);
    const rowsAfterFirst = allRows(f.store).filter((r) =>
      ['conversation-work', recoveryKind, CONVERSATION_CITATION_NODE_KIND].includes(r.kind),
    );
    for (let i = 0; i < 2; i++) {
      const get = await fetch(base + getPath, { headers });
      assert.equal(get.status, 200);
      assert.equal(get.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await get.json(), receipt);
    }
    const repeated = await fetch(base + postPath, { method: 'POST', headers, body: '{}' });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), receipt);
    assert.deepEqual(
      allRows(f.store).filter((r) =>
        ['conversation-work', recoveryKind, CONVERSATION_CITATION_NODE_KIND].includes(r.kind),
      ),
      rowsAfterFirst,
    );
    unchangedOriginalRows(f.store, originalRows);
    for (const [path, method] of [
      [postPath, 'POST'],
      [getPath, 'GET'],
    ] as const) {
      const noToken = await fetch(base + path, {
        method,
        ...(method === 'POST'
          ? { headers: { 'content-type': 'application/json' }, body: '{}' }
          : {}),
      });
      assert.equal(noToken.status, 401);
    }
    const foreignResponse = await api.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Different recovery owner',
        email: randomUUID() + '@example.test',
        password: 'Synthetic-recovery-owner-2026',
      },
    });
    assert.equal(
      foreignResponse.statusCode,
      200,
      'The synthetic foreign account must register successfully',
    );
    const foreign = foreignResponse.json();
    for (const [path, method] of [
      [postPath, 'POST'],
      [getPath, 'GET'],
    ] as const) {
      const denied = await fetch(base + path, {
        method,
        headers: { authorization: 'Bearer ' + foreign.token, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(denied.status, 404);
      assert(!(await denied.text()).includes(f.originalReply.items[0].text));
    }
    const otherSessionId = randomUUID();
    f.store.put('session', f.scope.ownerId, {
      id: otherSessionId,
      projectId: f.scope.projectId,
      title: 'Unrelated session',
      messages: [],
      transcript: [],
      status: 'idle',
      createdAt: at,
      updatedAt: at,
    });
    const wrongSession = await fetch(
      base + `/local/sessions/${otherSessionId}/context/recover/${f.attemptId}`,
      { method: 'POST', headers, body: '{}' },
    );
    assert.equal(wrongSession.status, 404);
    assert.equal(
      modelRequests,
      0,
      'Recovery, authentication and readback never submit a new paid/model request',
    );
    assert.equal(f.store.list(recoveryKind, f.scope.ownerId).length, 1);
    f.assertNoExecution();
  } finally {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
  }
});

const privateFixture = process.env.LIGHTMAO_SUMMARY_R343_RECOVERY_FIXTURE;
if (privateFixture)
  test('the immutable private R343 reply recovers exact544+136 units and six sources only in a new temporary Store', (t) => {
    const fileBefore = readFileSync(privateFixture),
      original = JSON.parse(fileBefore.toString()) as RecordValue,
      f = createHarness(t);
    Object.assign(f.scope, original.scope);
    const { ownerId, projectId, sessionId, runId } = f.scope;
    const messages = [...original.sourceRecords, ...original.cursor.retainedTailSources].map(
      ({ outcome: _, ...m }: RecordValue) => m,
    );
    for (const source of [...original.sourceRecords, ...original.cursor.retainedTailSources]) {
      if (!source.runId || source.outcome === 'unknown' || source.outcome === 'sample') continue;
      f.store.put('run', ownerId, {
        id: source.runId,
        ownerId,
        projectId,
        sessionId,
        mode: 'ark',
        status: source.outcome,
        prompt: '',
        text: '',
        startedAt: at,
        endedAt: at,
      });
    }
    f.store.put('session', ownerId, {
      id: sessionId,
      projectId,
      title: 'Private R343 copy',
      messages,
      transcript: [],
      status: 'failed',
      createdAt: at,
      updatedAt: at,
    });
    f.store.put('run', ownerId, {
      ...original.storeSnapshot.latestFailedRun,
      id: runId,
      ownerId,
      projectId,
      sessionId,
      mode: 'ark',
      prompt: '',
      text: '',
    });
    for (const work of [original.legacyWork274, original.legacyWork410, original.previousWork])
      f.store.put('conversation-work', ownerId, work);
    f.store.put('conversation-attempt', ownerId, original.originalAttempt);
    f.store.put('conversation-summary-input', ownerId, original.inputArchive);
    f.store.put('conversation-summary-response', ownerId, original.responseArchive);
    f.store.put('usage', ownerId, {
      id: 'private-copy-usage',
      originalUsage: original.responseArchive.usage,
    });
    assert.equal(original.previousWork.unitHashes.length, 544);
    assert.equal(original.cursor.consumeNewUnitHashes.length, 136);
    const recovered = assertRecovered(f, original.originalAttempt.id, {
      completed: 680,
      consumed: 136,
      previousId: original.previousWork.id,
      previousSha: original.previousWork.sha256,
      items: original.originalResponse.items,
      overflowIndex: 5,
      sourceIds: original.rejection.overflows[0].expandedSourceIds,
    });
    assert.deepEqual(recovered.work.unitHashes, original.cursor.targetUnitHashes);
    assert.equal(
      rawHash(readFileSync(privateFixture)),
      rawHash(fileBefore),
      'Never edit the private original fixture, and never open a live database',
    );
  });

const privateR548 = process.env.LIGHTMAO_SUMMARY_R548_RECOVERY_FIXTURE;
if (privateR548)
  test('the immutable private R548 nineteen-item response recovers954+136 units locally with every original row and citation preserved', (t) => {
    const originalBytes = readFileSync(privateR548),
      fixtureHash = rawHash(originalBytes);
    const original = JSON.parse(originalBytes.toString()) as RecordValue,
      f = createHarness(t);
    Object.assign(f.scope, original.scope);
    const { ownerId, projectId } = f.scope;
    for (const session of original.sessions) f.store.put('session', ownerId, session);
    for (const run of original.runs) f.store.put('run', ownerId, run);
    f.store.put('run', ownerId, original.latestFailedRun);
    for (const record of original.graphRecords)
      f.store.put(CONVERSATION_CITATION_NODE_KIND, ownerId, record);
    f.store.put('conversation-work', ownerId, original.previousWork);
    f.store.put('conversation-attempt', ownerId, original.originalAttempt);
    f.store.put('conversation-summary-input', ownerId, original.inputArchive);
    f.store.put('conversation-summary-response', ownerId, original.responseArchive);
    if (original.usage) f.store.put('usage', original.usage.ownerId, original.usage.record);
    const before = allRows(f.store),
      context = f.context();
    const receipt = context.recoverSummaryAttempt(original.originalAttempt.id);
    assert.equal(receipt.completedParts, 1090);
    assert.equal(receipt.consumedParts, 136);
    assert.equal(receipt.previousWork?.sha256, original.previousWork.sha256);
    assert(receipt.visibleChars <= 4000);
    const work = f.store.get<RecordValue>('conversation-work', receipt.work.id, ownerId)!;
    const reply = JSON.parse(original.responseArchive.text);
    assert.equal(work.items.length, 19);
    assert.deepEqual(
      work.items.map(({ kind, text }: RecordValue) => ({ kind, text })),
      reply.items.map(({ kind, text }: RecordValue) => ({ kind, text })),
    );
    assert.deepEqual(
      work.unitHashes,
      original.units.map((unit: RecordValue) => unit.hash),
    );
    const graph = new ConversationCitationGraph(f.store, { ownerId, projectId });
    const resolve = (ref: string) => {
      let result = graph.resolve(ref);
      while (result.status === 'partial') result = graph.resolve(ref, { cursor: result.cursor });
      return result;
    };
    const catalog = new Map<string, RecordValue>(
      JSON.parse(original.inputArchive.text).citationCatalog.map((c: RecordValue) => [c.ref, c]),
    );
    for (let index = 0; index < reply.items.length; index++) {
      const ids = new Set<string>(),
        parts = new Set<string>();
      for (const ref of reply.items[index].sourceRefs) {
        const citation = catalog.get(ref)!;
        const sources = citation.citationRef
          ? resolve(citation.citationRef).sources
          : citation.sources;
        for (const source of sources) {
          ids.add(source.messageId);
          for (const part of source.parts) parts.add(source.messageId + ':' + part.hash);
        }
      }
      const item = work.items[index];
      const sources = item.citationRef ? resolve(item.citationRef).sources : null;
      assert.deepEqual(
        (sources ? sources.map((s) => s.messageId) : item.sourceIds).sort(),
        [...ids].sort(),
      );
      if (sources)
        assert.deepEqual(
          sources.flatMap((s) => s.parts.map((part) => s.messageId + ':' + part.hash)).sort(),
          [...parts].sort(),
        );
    }
    unchangedOriginalRows(f.store, before);
    const beforeKeys = new Set(before.map((row) => row.kind + ':' + row.id));
    const added = allRows(f.store).filter((row) => !beforeKeys.has(row.kind + ':' + row.id));
    assert(
      added.every((row) =>
        [
          'conversation-work',
          'conversation-summary-recovery',
          CONVERSATION_CITATION_NODE_KIND,
        ].includes(row.kind),
      ),
    );
    const after = allRows(f.store);
    assert.deepEqual(context.recoverSummaryAttempt(original.originalAttempt.id), receipt);
    assert.deepEqual(allRows(f.store), after);
    assert.equal(rawHash(readFileSync(privateR548)), fixtureHash);
    f.assertNoExecution();
    t.diagnostic(
      JSON.stringify({
        fixtureSha256: fixtureHash,
        items: work.items.length,
        visibleChars: receipt.visibleChars,
        oldProjectionChars: original.metrics.legacyProjectionChars,
        rawReplySha256: rawHash(original.responseArchive.text),
        inputArchiveSha256: original.inputArchive.sha256,
        responseArchiveSha256: original.responseArchive.sha256,
        usageId: original.usage?.record.id,
        usageStatus: original.usage?.record.status,
        usageTokens: original.usage?.record.totalTokens,
        oldRowsPreserved: before.length,
        addedKinds: [...new Set(added.map((row) => row.kind))],
        networkCalls: 0,
        modelCalls: 0,
        liveWrites: 0,
      }),
    );
  });
