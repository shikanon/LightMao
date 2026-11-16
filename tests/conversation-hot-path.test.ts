import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeContext, type AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store, SESSION_CONTEXT_INDEX, TOOL_CONTEXT_INDEX } from '../packages/shared/store.ts';
import {
  SessionService,
  SESSION_HEADER_SQL,
  SESSION_CONTEXT_SOURCES_SQL,
} from '../apps/agent/sessions.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import {
  ConversationMeasurement,
  type ConversationMeasurementSample,
} from '../apps/agent/conversation-measurement.ts';
import { gatewayModel } from '../apps/agent/provider.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { Session, ChatMessage, HistoryContextStats } from '../packages/shared/types.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'current' };
const model = {
  modelId: 'deepseek-v4-1-flash-261017',
  contextWindowTokens: 258000,
  maxOutputTokens: 128000,
  revision: 2,
};
async function fixture(t: TestContext, count = 100, transcriptBytes = 2 * 1024 * 1024) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-history-hot-path-'));
  const path = join(dir, 'fixture.sqlite');
  const store = new Store(path);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const messages: ChatMessage[] = Array.from({ length: count }, (_, i) => ({
    id: `message-${i}`,
    role: i % 2 ? 'assistant' : 'user',
    text: 'Original visible fact ' + i,
    at: '2026-01-01T00:00:00.000Z',
    runId: 'old-run-' + Math.floor(i / 2),
    mode: 'ark',
  }));
  for (let i = 0; i < Math.ceil(count / 2); i++)
    store.put('run', scope.ownerId, { id: 'old-run-' + i, status: 'completed' });
  store.put('run', scope.ownerId, {
    id: scope.runId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    status: 'running',
  });
  const session: Session = {
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Isolated history fixture',
    status: 'running',
    activeRunId: scope.runId,
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [
      ...messages,
      {
        id: 'current-input',
        role: 'user',
        text: 'Continue under the original constraints.',
        at: '2026-01-01T00:01:00.000Z',
        runId: scope.runId,
        mode: 'ark',
      },
    ],
    transcript: [
      { role: 'system', content: 'TRANSCRIPT_ONLY_CANARY' + 'x'.repeat(transcriptBytes) },
    ],
  };
  store.put('session', scope.ownerId, session);
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32),
    normalize: (value) => value,
    checkRef: () => {},
  });
  const stats: HistoryContextStats[] = [];
  const context = () =>
    new ConversationContext({
      store,
      sessions,
      scope,
      mode: 'ark',
      continuous: true,
      apiUrl: 'http://not-used.invalid',
      token: 'synthetic-not-a-credential',
      signal: new AbortController().signal,
      report: (value) => stats.push(value),
    });
  const input: AgentMessage[] = [
    { role: 'system', content: 'Keep the original Goal and unknown receipts.', timestamp: 1 },
    {
      role: 'user',
      content: 'Continue under the original constraints.',
      timestamp: 2,
      lightmaoRunId: scope.runId,
      lightmaoMessageId: 'current-input',
    } as AgentMessage,
  ];
  const raw = (kind: string, id: string) =>
    store.db
      .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, scope.ownerId)!.data as string;
  const sources = messages.map((message) => ({ ...message, outcome: 'completed' }));
  const memory = (id: string, covered = sources.length, extra: Record<string, unknown> = {}) => {
    const prefix = sources.slice(0, covered);
    const body = {
      id,
      projectId: scope.projectId,
      mode: 'ark',
      at: '2026-01-01T00:00:00.000Z',
      sourceIds: prefix.map((m) => m.id),
      sourceHash: hash(prefix),
      items: [
        {
          kind: 'reported',
          text: 'Historical observations; no acceptance.',
          sourceIds: [prefix[0].id],
        },
      ],
      unconfirmedRuns: 0,
      ...extra,
    };
    return store.put('conversation-memory', scope.ownerId, { ...body, sha256: hash(body) });
  };
  return {
    dir,
    path,
    store,
    sessions,
    session,
    messages,
    sources,
    stats,
    context,
    input,
    raw,
    memory,
  };
}

test('Session projections execute only index Column reads, without decoding the large original data value', async (t) => {
  const f = await fixture(t, 1000, 8 * 1024 * 1024);
  const original = f.raw('session', scope.sessionId);
  const indexRoot = f.store.db
    .prepare('SELECT rootpage FROM sqlite_master WHERE name=?')
    .get(SESSION_CONTEXT_INDEX)!.rootpage;
  const get = t.mock.method(f.store, 'get', () => {
    throw Error('No full JSON get is allowed');
  });
  for (const sql of [SESSION_HEADER_SQL, SESSION_CONTEXT_SOURCES_SQL]) {
    const ops = f.store.db.prepare('EXPLAIN ' + sql).all(scope.ownerId, scope.sessionId);
    const indexCursor = ops.find((op) => op.opcode === 'OpenRead' && op.p2 === indexRoot)!.p1;
    const columns = ops.filter((op) => op.opcode === 'Column');
    assert(columns.length > 0);
    assert(
      columns.every((op) => op.p1 === indexCursor),
      'The original records.data cursor must never be materialized',
    );
    assert(
      !ops.some((op) => op.opcode === 'Function' && /json_/.test(String(op.p4))),
      'JSON functions must use the stored index expression',
    );
  }
  assert.equal(f.sessions.header(scope.sessionId, scope.ownerId).activeRunId, scope.runId);
  assert.deepEqual(
    f.sessions.contextSources(scope.sessionId, scope.ownerId).messages,
    f.session.messages,
  );
  assert.equal(get.mock.callCount(), 0);
  assert.equal(f.raw('session', scope.sessionId), original);
  assert.throws(() => f.sessions.header(scope.sessionId, 'foreign-owner'), /会话不存在/);
});

test('session index projections follow other Store commits, same-connection SQL, rollback and removal without a mutable cache', async (t) => {
  const f = await fixture(t);
  const second = new Store(f.path);
  try {
    f.sessions.header(scope.sessionId, scope.ownerId);
    const changed = structuredClone(f.session);
    changed.projectId = 'switched-project';
    changed.activeRunId = 'new-run';
    changed.revision = 2;
    changed.messages.push({
      id: 'constraint',
      role: 'user',
      text: 'Preserve this new constraint.',
      mode: 'ark',
      at: changed.updatedAt,
    });
    second.put('session', scope.ownerId, changed);
    assert.equal(f.sessions.header(scope.sessionId, scope.ownerId).projectId, changed.projectId);
    assert.equal(
      f.sessions.contextSources(scope.sessionId, scope.ownerId).messages.at(-1)!.text,
      'Preserve this new constraint.',
    );
    const committed = f.raw('session', scope.sessionId);
    f.store.db.exec('BEGIN IMMEDIATE');
    f.store.db
      .prepare(
        "UPDATE records SET data=json_set(data,'$.activeRunId','temporary','$.messages[0].text','uncommitted') WHERE kind='session' AND id=? AND owner=?",
      )
      .run(scope.sessionId, scope.ownerId);
    assert.equal(f.sessions.header(scope.sessionId, scope.ownerId).activeRunId, 'temporary');
    assert.equal(
      f.sessions.contextSources(scope.sessionId, scope.ownerId).messages[0].text,
      'uncommitted',
    );
    f.store.db.exec('ROLLBACK');
    assert.equal(
      f.sessions.header(scope.sessionId, scope.ownerId).activeRunId,
      changed.activeRunId,
    );
    assert.equal(
      f.sessions.contextSources(scope.sessionId, scope.ownerId).messages[0].text,
      changed.messages[0].text,
    );
    assert.equal(f.raw('session', scope.sessionId), committed);
    f.store.db
      .prepare(
        "UPDATE records SET data=json_remove(data,'$.activeRunId') WHERE kind='session' AND id=? AND owner=?",
      )
      .run(scope.sessionId, scope.ownerId);
    assert.equal(f.sessions.header(scope.sessionId, scope.ownerId).activeRunId, undefined);
  } finally {
    second.close();
  }
});

test('actual tool archive counts and bounded index rows use covered metadata without decoding full ToolDetail JSON', async (t) => {
  const f = await fixture(t, 20, 0);
  for (let i = 0; i < 256; i++)
    f.store.put('tool-detail', scope.ownerId, {
      id: 'unrelated-' + i,
      projectId: 'foreign-project',
      sessionId: 'foreign-session',
      runId: 'foreign-run',
      state: 'completed',
      argsSummary: 'Unrelated original data '.repeat(500),
    });
  f.store.put('tool-detail', scope.ownerId, {
    id: 'current-unknown',
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    runId: scope.runId,
    name: 'read_file',
    summary: 'Unknown receipt remains unknown.',
    state: 'unknown',
    isError: false,
    at: '2026-01-01T00:00:00.000Z',
  });
  const indexRoot = f.store.db
    .prepare('SELECT rootpage FROM sqlite_master WHERE name=?')
    .get(TOOL_CONTEXT_INDEX)!.rootpage;
  const tableRoot = f.store.db
    .prepare("SELECT rootpage FROM sqlite_master WHERE name='records'")
    .get()!.rootpage;
  const prepare = f.store.db.prepare.bind(f.store.db);
  const queries: { sql: string; args: unknown[] }[] = [];
  f.store.db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (['get', 'all'].includes(String(key)) && /^SELECT (?:COUNT\(\*\)|id,)/.test(sql))
            queries.push({ sql, args });
          return Reflect.apply(value, target, args);
        };
      },
    });
  }) as typeof f.store.db.prepare;
  const list = t.mock.method(f.store, 'list', () => {
    throw Error('No owner-wide tool list');
  });
  const output = new ToolContextArchive(f.store).normalize(f.input, scope, new Set([scope.runId]));
  assert.equal(list.mock.callCount(), 0);
  assert(output.some((message) => message.role === 'assistant'));
  assert.equal(queries.length, 3, 'One count and two bounded metadata projections');
  for (const query of queries) {
    const statement = prepare('EXPLAIN ' + query.sql);
    const ops = Reflect.apply(statement.all, statement, query.args) as Record<string, unknown>[];
    const cursor = ops.find((op) => op.opcode === 'OpenRead' && op.p2 === indexRoot)?.p1;
    assert.notEqual(cursor, undefined, 'The actual query must use the metadata index');
    const tableCursor = ops.find((op) => op.opcode === 'OpenRead' && op.p2 === tableRoot)?.p1;
    assert(!ops.some((op) => op.opcode === 'Column' && op.p1 === tableCursor && op.p2 === 3));
    assert(
      !ops.some((op) => op.opcode === 'Function' && /json_(?:extract|valid)/.test(String(op.p4))),
    );
  }
});

test('prepare decodes only visible sources and batches unique Run status reads at 100 and1000 historical messages', async (t) => {
  for (const count of [100, 1000]) {
    const f = await fixture(t, count, 4 * 1024 * 1024);
    const before = f.raw('session', scope.sessionId);
    const gets: [string, string][] = [];
    const nativeGet = f.store.get.bind(f.store);
    f.store.get = ((kind: string, id: string, owner?: string) => {
      gets.push([kind, id]);
      return nativeGet(kind, id, owner);
    }) as Store['get'];
    const nativeList = f.store.list.bind(f.store);
    const lists: string[] = [];
    f.store.list = ((kind: string, owner?: string) => {
      lists.push(kind);
      return nativeList(kind, owner);
    }) as Store['list'];
    const prepare = f.store.db.prepare.bind(f.store.db);
    let runQueries = 0;
    f.store.db.prepare = ((sql: string) => {
      if (sql.startsWith("SELECT id,json_extract(data,'$.status') AS status")) runQueries++;
      return prepare(sql);
    }) as typeof f.store.db.prepare;
    const parse = JSON.parse;
    let largestParsed = 0;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      largestParsed = Math.max(largestParsed, Buffer.byteLength(text));
      assert(!text.includes('TRANSCRIPT_ONLY_CANARY'));
      return parse(text, reviver);
    }) as typeof JSON.parse;
    try {
      const projection = await f.context().prepare(f.input, model, { tools: [] });
      assert.equal(projection.length, 2);
    } finally {
      JSON.parse = parse;
    }
    assert(largestParsed < before.length / 4);
    assert.equal(gets.filter(([kind]) => kind === 'session').length, 0);
    assert(gets.filter(([kind]) => kind === 'run').every(([, id]) => id === scope.runId));
    assert.equal(runQueries, Math.ceil(Math.ceil(count / 2) / 256));
    assert.deepEqual(lists, []);
    assert.equal(f.raw('session', scope.sessionId), before);
    assert.equal(f.stats.at(-1)!.budgetTokens, 258000);
  }
});

test('memory selection validates one best prefix instead of every historical prefix and preserves stable equal-coverage order', async (t) => {
  const f = await fixture(t, 200);
  for (let i = 1; i < 100; i++) f.memory('memory-' + i, i * 2);
  const best = f.memory('best');
  f.memory('same-coverage-later');
  f.memory('foreign-project', 200, { projectId: 'elsewhere' });
  const original = f.raw('conversation-memory', best.id);
  const ctx = f.context();
  const inspect = ctx as unknown as { eligible: (...args: unknown[]) => boolean };
  const eligible = inspect.eligible.bind(inspect);
  let checked = 0;
  inspect.eligible = (...args) => {
    checked++;
    return eligible(...args);
  };
  await ctx.prepare(f.input, model, { tools: [] });
  assert.equal(checked, 1);
  assert.equal(f.stats.at(-1)!.summaryRef, best.id);
  assert.equal(f.raw('conversation-memory', best.id), original);
});

test('memory candidates page past invalid prefixes; body/source changes and rollback cannot hide behind cached length or timestamps', async (t) => {
  const f = await fixture(t, 120);
  const best = f.memory('original-best', 118);
  for (let i = 0; i < 70; i++) f.memory('invalid-prefix-' + i, 120, { sourceHash: 'f'.repeat(64) });
  // The next real user boundary belongs to the raw tail, so an118-message prefix is projectable.
  const tail: AgentMessage[] = [
    f.input[0],
    {
      role: 'user',
      content: f.messages[118].text,
      timestamp: 1,
      lightmaoMessageId: f.messages[118].id,
    } as AgentMessage,
    f.input[1],
  ];
  const ctx = f.context();
  await ctx.prepare(tail, model, { tools: [] });
  assert.equal(f.stats.at(-1)!.summaryRef, best.id);
  const before = f.raw('conversation-memory', best.id);
  f.store.db.exec('BEGIN');
  f.store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.items[0].text','different body') WHERE kind='conversation-memory' AND id=? AND owner=?",
    )
    .run(best.id, scope.ownerId);
  await assert.rejects(ctx.prepare(tail, model, { tools: [] }), /校验|检查点/);
  f.store.db.exec('ROLLBACK');
  await ctx.prepare(tail, model, { tools: [] });
  assert.equal(f.raw('conversation-memory', best.id), before);
  f.store.db
    .prepare(
      "UPDATE records SET data=json_set(data,'$.messages[0].text','Changed constraint with the same ID and timestamp') WHERE kind='session' AND id=? AND owner=?",
    )
    .run(scope.sessionId, scope.ownerId);
  await ctx.prepare(tail, model, { tools: [] });
  assert.equal(f.stats.at(-1)!.summaryRef, undefined);
});

test('scoped pending-attempt reads exclude foreign histories but unknown or malformed current receipts still block without any provider request', async (t) => {
  for (const kind of ['conversation-attempt', 'conversation-recomposition-attempt']) {
    const f = await fixture(t);
    for (let i = 0; i < 80; i++)
      f.store.put(kind, scope.ownerId, {
        id: 'foreign-' + i,
        projectId: 'foreign',
        sessionId: 'other',
        state: 'started',
        outcome: 'unknown',
      });
    const ctx = f.context();
    await ctx.prepare(f.input, model, { tools: [] });
    f.store.put(kind, scope.ownerId, {
      id: 'native-unknown',
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: 'old-run-0',
      state: 'started',
      outcome: 'unknown',
    });
    const raw = f.raw(kind, 'native-unknown');
    await assert.rejects(ctx.prepare(f.input, model, { tools: [] }), /未完成|未确认|未知|终态/);
    assert.equal(f.raw(kind, 'native-unknown'), raw);
    f.store.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind, 'native-unknown');
    f.store.db
      .prepare('INSERT INTO records(kind,id,owner,data)VALUES(?,?,?,?)')
      .run(kind, 'broken', scope.ownerId, '{broken-json');
    await assert.rejects(ctx.prepare(f.input, model, { tools: [] }), /损坏/);
  }
});

function sample(id: string, overrides: Partial<ConversationMeasurementSample> = {}) {
  const body = {
    ...scope,
    id: `${id}:span-${id}:${'b'.repeat(64)}`,
    runId: id,
    protocol: 'conversation-measurement-v3' as const,
    purpose: 'ordinary' as const,
    modelKey: model.modelId,
    modelRevision: 2,
    actualTokens: 3000,
    segments: [{ hash: 'c'.repeat(64), bytes: 10000 }],
    preparedProjectionSha256: 'd'.repeat(64),
    preparedToolsSha256: 'e'.repeat(64),
    spanId: 'span-' + id,
    requestBodySha256: 'b'.repeat(64),
    observedBodySha256: 'b'.repeat(64),
    responseRequestId: 'request-' + id,
    responseStatus: 200 as const,
    provider: 'lightmao:' + model.modelId,
    api: 'openai-completions',
    modelAlias: 'doubao',
    messageSha256: 'f'.repeat(64),
    ...overrides,
  };
  return { ...body, sha256: hash(body) };
}
test('measurement reads only scoped candidates, pages to newest valid and follows append/rollback/model changes without replacing any sample', async (t) => {
  const f = await fixture(t);
  const tracker = new ConversationMeasurement({ store: f.store, scope, isCurrent: () => true });
  const old = sample('old');
  f.store.put('conversation-measurement-v3', scope.ownerId, old);
  for (let i = 0; i < 500; i++)
    f.store.put(
      'conversation-measurement-v3',
      scope.ownerId,
      sample('foreign-' + i, { sessionId: 'foreign-session' }),
    );
  for (let i = 0; i < 70; i++)
    f.store.put('conversation-measurement-v3', scope.ownerId, {
      ...sample('invalid-' + i),
      sha256: '0'.repeat(64),
    });
  const original = f.raw('conversation-measurement-v3', old.id);
  const list = t.mock.method(f.store, 'list', () => {
    throw Error('No owner-wide list');
  });
  assert.equal(tracker.read(model.modelId, 2)?.id, old.id);
  assert.equal(list.mock.callCount(), 0);
  const second = new Store(f.path);
  try {
    const newer = sample('newer');
    second.put('conversation-measurement-v3', scope.ownerId, newer);
    assert.equal(tracker.read(model.modelId, 2)?.id, newer.id);
    f.store.db.exec('BEGIN');
    const temporary = sample('temporary');
    f.store.put('conversation-measurement-v3', scope.ownerId, temporary);
    assert.equal(tracker.read(model.modelId, 2)?.id, temporary.id);
    f.store.db.exec('ROLLBACK');
    assert.equal(tracker.read(model.modelId, 2)?.id, newer.id);
    assert.equal(tracker.read('kimi-k3-1-pro-261024', 2), undefined);
    assert.equal(tracker.read(model.modelId, 3), undefined);
    assert.equal(f.raw('conversation-measurement-v3', old.id), original);
  } finally {
    second.close();
  }
});

test('ordinary prepare/request/200/result lifecycle uses small Session headers and records one immutable exact-wire sample', async (t) => {
  const f = await fixture(t, 1000, 4 * 1024 * 1024);
  const original = f.raw('session', scope.sessionId);
  const nativeGet = f.store.get.bind(f.store);
  let sessionReads = 0;
  f.store.get = ((kind: string, id: string, owner?: string) => {
    if (kind === 'session') sessionReads++;
    return nativeGet(kind, id, owner);
  }) as Store['get'];
  const ctx = f.context();
  const prepared = await ctx.prepare(f.input, model, { tools: [] });
  const sdkContext = normalizeContext({ systemPrompt: '', tools: [], messages: prepared });
  const physical = gatewayModel('http://not-used.invalid', 258000, 128000, model.modelId);
  const wire = {
    model: 'doubao',
    messages: [{ role: 'user', content: 'exact synthetic ordinary body' }],
    tools: [],
    max_tokens: 8192,
  };
  const hooks = ctx.measurementHooks(() => true);
  hooks.onRequest!({
    scope,
    spanId: 'actual-span',
    phase: 'conversation',
    model: physical,
    context: sdkContext,
    wire,
    baselinePayload: wire,
  });
  hooks.onHttpRequest!({ spanId: 'actual-span', bodySha256: hash(wire) });
  hooks.onResponse!({
    spanId: 'actual-span',
    model: physical,
    response: {
      status: 200,
      headers: {
        'x-request-id': 'actual-request',
        'x-lightmao-model-id': model.modelId,
        'x-lightmao-model-revision': '2',
      },
    },
  });
  const reply: AssistantMessage = {
    role: 'assistant',
    provider: physical.provider,
    api: physical.api,
    model: physical.id,
    content: [{ type: 'text', text: 'Unverified ordinary result' }],
    timestamp: 5,
    stopReason: 'stop',
    usage: {
      input: 100,
      cacheRead: 10,
      cacheWrite: 0,
      output: 10,
      totalTokens: 120,
      cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 },
    },
  };
  hooks.onResult!({ spanId: 'actual-span', message: reply });
  ctx.observe(reply);
  assert.equal(sessionReads, 0);
  assert.equal(f.raw('session', scope.sessionId), original);
  assert.equal(
    f.store.list<ConversationMeasurementSample>('conversation-measurement-v3', scope.ownerId)
      .length,
    1,
  );
});
