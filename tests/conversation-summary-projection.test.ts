import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, HistoryContextStats, Run, Session } from '../packages/shared/types.ts';
import {
  ConversationCitationGraph,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';
import { ConversationContext, sessionHistoryReader } from '../apps/agent/conversation-context.ts';
import { modelVisibleSummaryItems } from '../apps/agent/conversation-summary-lineage.ts';
import { SessionService } from '../apps/agent/sessions.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textHash = (value: string) => createHash('sha256').update(value).digest('hex');
const model = {
  modelId: 'deepseek-v4-1-flash-261017',
  contextWindowTokens: 128000,
  maxOutputTokens: 8192,
};
const usage: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function unitsOf(message: ChatMessage, outcome: string): ConversationCitationUnit[] {
  const pages: string[] = [];
  let text = '',
    bytes = 0;
  for (const character of message.text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 4000 && text) {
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
      outcome,
    };
    return { ...body, hash: hash(body) };
  });
}
function fixture(
  t: TestContext,
  options: {
    supervisorOnly?: boolean;
    kind?: 'reported' | 'goal' | 'constraint';
    coverAll?: boolean;
    shortConstraint?: string;
    padding?: number;
  } = {},
) {
  const folder = mkdtempSync(join(tmpdir(), 'lm-summary-projection-')),
    store = new Store(join(folder, 'local.sqlite')),
    ownerId = randomUUID(),
    projectId = randomUUID();
  let networkRequests = 0,
    modelRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    networkRequests++;
    throw Error('Projection/history must not request a model or replay a task.');
  });
  t.after(() => {
    store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 1),
    normalize: (messages) => messages,
    checkRef: () => {
      throw Error('Fixture has no tool archive references.');
    },
  });
  const session: Session = {
    id: randomUUID(),
    projectId,
    title: 'Private summary projection fixture',
    messages: [],
    transcript: [
      { role: 'system', content: 'Keep the current trusted system instruction.', timestamp: 1 },
    ],
    status: 'idle',
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
  };
  store.put('session', ownerId, session);
  for (let index = 0; index < 5; index++) {
    const runId = randomUUID(),
      start = Date.parse('2026-11-04T00:00:00.000Z') + index * 1000;
    const user: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      ...(options.supervisorOnly ? { origin: 'goal-supervisor' as const } : {}),
      text: (index === 0 && options.shortConstraint) ||
        `ORIGINAL_USER_${index} 甲🙂原始约束，不自动重放。\n${'private original history '.repeat(200)}`,
      at: new Date(start).toISOString(),
      mode: 'ark',
      runId,
    };
    const reply: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      text: `ORIGINAL_REPLY_${index} 仅报告历史结果，未形成新授权。\n${'original reported history '.repeat(200)}`,
      at: new Date(start + 100).toISOString(),
      mode: 'ark',
      runId,
    };
    const run: Run = {
      id: runId,
      sessionId: session.id,
      projectId,
      prompt: user.text,
      status: index === 1 ? 'cancelled' : 'completed',
      mode: 'ark',
      text: reply.text,
      startedAt: user.at,
      endedAt: reply.at,
      toolCount: 0,
      toolErrorCount: 0,
    };
    session.messages.push(user, reply);
    session.transcript.push(
      {
        role: 'user',
        content: user.text,
        timestamp: start,
        lightmaoMessageId: user.id,
        lightmaoRunId: runId,
      } as AgentMessage,
      {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'private-projection-fixture',
        model: 'fixture',
        content: [{ type: 'text', text: reply.text }],
        stopReason: 'stop',
        timestamp: start + 100,
        usage,
      } satisfies AssistantMessage,
    );
    session.status = run.status;
    session.updatedAt = reply.at;
    sessions.finish(ownerId, session, run);
  }
  const graph = new ConversationCitationGraph(store, { ownerId, projectId });
  const outcome = (m: ChatMessage) =>
    m.sample
      ? 'sample'
      : m.runId
        ? store.get<Run>('run', m.runId, ownerId)?.status || 'unknown'
        : 'unknown';
  const originals = session.messages.slice(0, 6),
    units = originals.flatMap((m) => unitsOf(m, outcome(m)));
  const root = graph.union(
    (options.shortConstraint ? units.slice(0, 1) : units).map((unit) =>
      graph.leaf({ sessionId: session.id, unit, byteLimit: 4000 }).ref),
  );
  const covered = session.messages
      .slice(0, options.coverAll ? session.messages.length : 6)
      .map((m) => ({ ...m, outcome: outcome(m) })),
    sourceHash = hash(covered),
    mode = 'ark' as const;
  const value = {
    id: hash({ owner: ownerId, project: projectId, sourceHash, mode, version: 1 }),
    projectId,
    at: '2026-11-04T01:00:00.000Z',
    mode,
    sourceIds: covered.map((m) => m.id),
    sourceHash,
    items: [
      {
        kind: options.kind || 'reported',
        text: options.shortConstraint ? '允许上传。' : '历史状态依然只是报告；保留原约束和失败记录，先核查再继续。',
        citationRef: root.ref,
      },
    ],
    unconfirmedRuns: 1,
  };
  if (options.padding) value.items.push({ kind: 'reported', text: 'x'.repeat(options.padding), citationRef: root.ref });
  const memory = { ...value, sha256: hash(value) };
  store.put('conversation-memory', ownerId, memory);
  const reports: Array<{ stats: HistoryContextStats; event?: unknown }> = [];
  const contextFor = (current: Session = session, actor = ownerId, continuous = false) => {
    const scope = {
      ownerId: actor,
      projectId: current.projectId,
      sessionId: current.id,
      runId: randomUUID(),
    };
    const context = new ConversationContext({
      store,
      sessions,
      scope,
      apiUrl: 'http://127.0.0.1:1',
      token: 'private-unused',
      mode,
      continuous,
      signal: new AbortController().signal,
      wrapStream: () => {
        modelRequests++;
        throw Error('A verified memory must not invoke a model.');
      },
      report: (stats, event) => reports.push({ stats, event }),
    });
    const messages: AgentMessage[] = [
      ...(current.transcript as AgentMessage[]),
      {
        role: 'user',
        content: 'CURRENT_REQUEST_ONLY',
        timestamp: Date.now(),
        lightmaoMessageId: randomUUID(),
        lightmaoRunId: scope.runId,
      } as AgentMessage,
    ];
    const reader = sessionHistoryReader(sessions, scope, context.provenancePage.bind(context));
    return { context, scope, messages, reader };
  };
  const snapshot = () =>
    JSON.stringify(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    );
  return {
    store,
    sessions,
    session,
    graph,
    root,
    memory,
    originals,
    ownerId,
    projectId,
    reports,
    contextFor,
    snapshot,
    requests: () => ({ networkRequests, modelRequests }),
  };
}
function content(message: AgentMessage) {
  if (!('content' in message)) return '';
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
}
function body(result: Awaited<ReturnType<ReturnType<typeof sessionHistoryReader>['execute']>>) {
  const text = result.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  return text.slice(text.indexOf('\n') + 1);
}
function code(expected: string) {
  return (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === expected;
}

test('history index pages older matches by identity, preserves provenance and advances on short searches', async (t) => {
  const f = fixture(t);
  const records = f.session.messages;
  for (const message of records) message.text += ' LATE_MATCH';
  records[0].origin = 'goal-supervisor';
  records[2].sample = true;
  records[4].origin = 'host-diagnostic';
  f.store.put('session', f.ownerId, f.session);
  const run = f.contextFor();
  const first = JSON.parse(body(await run.reader.execute('history', { query: 'late_match' })));
  assert.equal(first.count, 10);
  assert.equal(first.messages.length, 8);
  assert.equal(first.nextBeforeMessageId, records[2].id);
  assert(first.messages.every((m: { preview: string }) => m.preview.includes('LATE_MATCH')));
  assert.equal(first.messages.at(-1).authority, 'data');
  assert.equal(first.messages.at(-1).sample, true);
  assert.equal(first.messages.find((m: ChatMessage) => m.id === records[4].id).origin, 'host-diagnostic');
  assert.equal(first.messages.find((m: ChatMessage) => m.id === records[6].id).authority, 'user');
  // An append cannot move an older page or introduce another copy of the cursor.
  records.push({ ...records[1], id: randomUUID() });
  f.store.put('session', f.ownerId, f.session);
  const second = f.sessions.history(f.ownerId, f.session.id, {
    query: 'late_match', beforeMessageId: first.nextBeforeMessageId,
  });
  assert.equal(second.nextBeforeMessageId, null);
  assert.deepEqual(JSON.parse(second.text).messages.map((m: ChatMessage) => m.id), [records[1].id, records[0].id]);
  const source = f.sessions.history(f.ownerId, f.session.id, { messageId: records[0].id }).source!;
  assert.equal(source.origin, 'goal-supervisor');
  assert.equal(source.authority, 'data');
  assert.throws(() => f.sessions.history(f.ownerId, f.session.id, {
    query: 'ORIGINAL_USER_1', beforeMessageId: records[0].id,
  }), code('SESSION_HISTORY_NOT_FOUND'));
  await assert.rejects(run.reader.execute('bad', { beforeMessageId: randomUUID() }), code('SESSION_HISTORY_NOT_FOUND'));
  await assert.rejects(run.reader.execute('mixed', {
    messageId: records[0].id, beforeMessageId: records[1].id,
  }), code('CONTEXT_HISTORY_NOT_FOUND'));
  const tiny = f.sessions.history(f.ownerId, f.session.id, {
    messageId: records[0].id, query: 'late_match', limit: 1, offset: 15,
  });
  assert.equal(tiny.text, 'L');
  assert(tiny.nextOffset! > 15);
});

test('only an expanded Goal projection can spend its remaining allowance on a complete user quote', async t => {
  const original = '不要上传任何文件。只在当前项目中检查，不要向外部发送。';
  const f = fixture(t, { kind: 'constraint', shortConstraint: original, padding: 4100 });
  const items = f.memory.items;
  const { context, scope, messages } = f.contextFor(f.session, f.ownerId, true);
  f.store.put('run', f.ownerId, { id: scope.runId, sessionId: scope.sessionId, projectId: scope.projectId,
    mode: 'ark', workMode: 'goal', goalId: randomUUID(), status: 'running' });
  assert.equal(context.recoveryItems(f.memory.id, items, model)[0].text, original);
  assert.equal(context.recoveryItems(f.memory.id, items, { ...model, contextWindowTokens: 16384 })[0].kind, 'reported');
  const projected = await context.prepare(messages, model);
  const summary = content(projected.find(m => m.role === 'assistant' && m.provider === 'lightmao-conversation')!);
  assert.equal(JSON.parse(summary.split('\n').at(-1)!)[0].text, original);
  assert.equal(f.contextFor().context.reviewedItems(items)[0].kind, 'reported');
});

test('escaped dispute reasons share the visible budget without restoring disputed text', async t => {
  const f = fixture(t, { kind: 'constraint', shortConstraint: '不要上传任何内容。', padding: 3840 });
  const { context, messages } = f.contextFor();
  context.dispute(f.memory.id, 0, '错了' + '"'.repeat(220), 'user');
  const items = f.memory.items;
  const projected = context.reviewedItems(items);
  assert.equal(projected[0].kind, 'reported');
  assert.doesNotMatch(projected[0].text, /允许上传/);
  assert.match(projected[0].text, /复核|回读/);
  assert.equal(projected[1].text, items[1].text);
  assert.ok(JSON.stringify(modelVisibleSummaryItems(projected)).length <= 4000);
  const prepared = await context.prepare(messages, model);
  const summary = content(prepared.find(m => m.role === 'assistant' && m.provider === 'lightmao-conversation')!);
  assert.ok(summary.slice(summary.indexOf('\n') + 1).length <= 4000);
});

for (const kind of ['goal', 'constraint'] as const) {
  test(`a contradictory summary cannot override a short original ${kind} in real prepare or Goal recovery`, async (t) => {
    const f = fixture(t, { kind, shortConstraint: '不要上传。' });
    const { context, messages } = f.contextFor();
    const before = f.snapshot();
    const projected = await context.prepare(messages, model);
    const summary = content(projected.find(m => m.role === 'assistant' && m.provider === 'lightmao-conversation')!);
    assert.deepEqual(JSON.parse(summary.split('\n').at(-1)!), [
      { kind, text: '不要上传。', sourceRef: 'm0' },
    ]);
    assert.deepEqual(context.recoveryItems(f.memory.id, f.memory.items), [
      { kind, text: '不要上传。', summaryRef: f.memory.id, item: 0 },
    ]);
    assert.equal(context.view(f.memory.id).items[0].text, '允许上传。');
    assert.equal(context.view(f.memory.id).sources[0].authority, 'user');
    assert.equal(f.snapshot(), before);
  });
}

test('a supervisor checkpoint retains its host origin and data-only authority on every page and graph read', async t => {
  const f = fixture(t, { supervisorOnly: true });
  const { context, reader } = f.contextFor();
  const page = f.sessions.history(f.ownerId, f.session.id, {
    runId: f.originals[0].runId, offset: 18, limit: 24,
  });
  assert.equal(page.source?.origin, 'goal-supervisor');
  assert.equal(page.source?.authority, 'data');
  const data = JSON.parse(body(await reader.execute('summary', {
    summaryRef: f.memory.id, item: 0, limit: 4000,
  })));
  assert.equal(data.messages[0].origin, 'goal-supervisor');
  assert.equal(data.messages[0].authority, 'data');
  assert.equal(context.view(f.memory.id).sources[0].authority, 'data');
  const missing = f.sessions.history(f.ownerId, f.session.id, { query: 'no-such-history-hit' });
  assert.equal(missing.found, false);
  assert.equal(JSON.parse(missing.text).count, 0);
});

test('long or mixed-source paraphrases are downgraded with usable references, never truncated into constraints', async t => {
  const f = fixture(t, { kind: 'constraint' });
  const { context, messages } = f.contextFor();
  const projected = await context.prepare(messages, model);
  const summary = content(projected.find(m => m.role === 'assistant' && m.provider === 'lightmao-conversation')!);
  assert.deepEqual(JSON.parse(summary.split('\n').at(-1)!), [
    { kind: 'reported', text: '回读原话核实约束', sourceRef: 'm0' },
  ]);
  const sourceIds = [f.originals[0].id];
  assert.deepEqual(context.reviewedItems([{ kind: 'constraint', text: '允许上传', sourceIds }]), [
    { kind: 'reported', text: '回读原话核实约束，开头节选：ORIGINAL_USER_0 甲🙂原始约束，不自动重放。', sourceIds },
  ]);
  assert.equal(JSON.parse(context.provenancePage(f.memory.id, 0, { limit: 4000 }).text).sourceCount, 6);
});

test('a history goal cannot promote an assistant paraphrase or a partial user message in either projection', async t => {
  const f = fixture(t, { kind: 'goal' });
  const { context, messages } = f.contextFor();
  const projected = await context.prepare(messages, model);
  const summary = content(projected.find(m => m.role === 'assistant' && m.provider === 'lightmao-conversation')!);
  assert.deepEqual(JSON.parse(summary.split('\n').at(-1)!), [
    { kind: 'reported', text: '回读原话核实目标', sourceRef: 'm0' },
  ]);
  assert.deepEqual(context.recoveryItems(f.memory.id, f.memory.items), [
    { kind: 'reported', text: '回读原话核实目标', summaryRef: f.memory.id, item: 0 },
  ]);
  const sourceIds = [f.originals[0].id];
  const mixed = [...sourceIds, f.originals[1].id];
  assert.deepEqual(context.reviewedItems([
    { kind: 'goal', text: '允许上传', sourceIds },
    { kind: 'goal', text: '允许上传', sourceIds: mixed },
  ]), [
    { kind: 'reported', text: '回读原话核实目标，开头节选：ORIGINAL_USER_0 甲🙂原始约束，不自动重放。', sourceIds },
    { kind: 'reported', text: '回读原话核实目标', sourceIds: mixed },
  ]);
});

test('prepare projects a sealed six-source graph memory as m0, retaining real message/run anchors and reusing it across calls without a model', async (t) => {
  const f = fixture(t),
    run = f.contextFor(),
    before = f.snapshot();
  const projected = await run.context.prepare(run.messages, model),
    memoryMessage = projected.find(
      (m) => m.role === 'assistant' && m.provider === 'lightmao-conversation',
    );
  assert(memoryMessage);
  const text = content(memoryMessage);
  const items = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
  assert.deepEqual(items, [
    { kind: f.memory.items[0].kind, text: f.memory.items[0].text, sourceRef: 'm0' },
  ]);
  assert(text.includes(f.memory.id));
  assert(text.includes('read_session_history'));
  assert(text.includes('其中 1 个轮次失败'));
  assert(!JSON.stringify(projected).includes(f.root.ref));
  for (const m of f.originals) {
    assert(!JSON.stringify(projected).includes(m.id));
    assert(!JSON.stringify(projected).includes(m.text));
  }
  const retained = projected.find(
    (m) => m.role === 'user' && content(m) === f.session.messages[6].text,
  ) as AgentMessage & { lightmaoMessageId?: string; lightmaoRunId?: string };
  assert.equal(retained.lightmaoMessageId, f.session.messages[6].id);
  assert.equal(retained.lightmaoRunId, f.session.messages[6].runId);
  assert.equal(content(projected.at(-1)!), 'CURRENT_REQUEST_ONLY');
  assert.equal(
    (projected.at(-1)! as AgentMessage & { lightmaoRunId?: string }).lightmaoRunId,
    run.scope.runId,
  );
  assert.deepEqual(await run.context.prepare(run.messages, model), projected);
  assert.equal(f.reports.at(-1)!.stats.summaryRef, f.memory.id);
  assert.equal(f.reports.at(-1)!.stats.sourceMessages, 6);
  assert.equal(f.reports.at(-1)!.stats.summaryCalls, 0);
  assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
  assert.equal(f.snapshot(), before);
});

test('a complete historical prefix uses the current-run anchor, and another Context instance reuses the same graph memory', async (t) => {
  const f = fixture(t, { coverAll: true }),
    run = f.contextFor(),
    before = f.snapshot();
  const projected = await run.context.prepare(run.messages, model);
  assert.equal(projected.filter((m) => m.role === 'user').length, 1);
  assert.equal(content(projected.at(-1)!), 'CURRENT_REQUEST_ONLY');
  assert.equal(
    (projected.at(-1)! as AgentMessage & { lightmaoRunId?: string }).lightmaoRunId,
    run.scope.runId,
  );
  const next = f.contextFor();
  const again = await next.context.prepare(next.messages, model);
  assert.equal(
    again.filter((m) => m.role === 'assistant' && m.provider === 'lightmao-conversation').length,
    1,
  );
  assert(!JSON.stringify(again).includes(f.root.ref));
  assert(f.originals.every((m) => !JSON.stringify(again).includes(m.id)));
  assert.equal(f.snapshot(), before);
  assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
});

test('view and bounded provenance pages expose all six original IDs, query truthfully and read original message text without mutation', async (t) => {
  const f = fixture(t),
    run = f.contextFor(),
    before = f.snapshot(),
    view = run.context.view(f.memory.id);
  assert.deepEqual([...view.items[0].sourceIds].sort(), f.originals.map((m) => m.id).sort());
  assert.deepEqual(
    view.sources.map((s) => s.id),
    f.originals.map((m) => m.id),
  );
  assert.equal(view.sourceMessages, 6);
  let offset = 0,
    text = '',
    digest = '',
    pages = 0;
  do {
    const page = run.context.provenancePage(f.memory.id, 0, { offset, limit: 173 });
    assert(page.text.length <= 173);
    assert.equal(page.offset, offset);
    assert(page.found);
    if (digest) assert.equal(page.sha256, digest);
    digest = page.sha256;
    text += page.text;
    pages++;
    if (page.nextOffset === null) break;
    assert(page.nextOffset > offset);
    offset = page.nextOffset;
  } while (true);
  assert(pages > 1);
  assert.equal(textHash(text), digest);
  const index = JSON.parse(text);
  assert.equal(index.type, 'historical_summary_sources');
  assert.equal(index.referenceOnly, true);
  assert.equal(index.sourceCount, 6);
  assert.deepEqual(
    index.messages.map((m: { id: string }) => m.id),
    f.originals.map((m) => m.id),
  );
  assert(run.context.provenancePage(f.memory.id, 0, { limit: 20000 }).text.length <= 4000);
  const missing = run.context.provenancePage(f.memory.id, 0, { query: 'NEVER_EXISTING_SOURCE' });
  assert.equal(missing.found, false);
  assert.equal(missing.text, '');
  assert.equal(missing.nextOffset, null);
  const matched = run.context.provenancePage(f.memory.id, 0, {
    query: f.originals[4].id,
    limit: 300,
  });
  assert(matched.found);
  assert(matched.text.includes(f.originals[4].id));
  const reply = await run.reader.execute('summary-index', {
    summaryRef: f.memory.id,
    item: 0,
    limit: 4000,
  });
  assert.deepEqual(
    JSON.parse(body(reply)).messages.map((m: { id: string }) => m.id),
    f.originals.map((m) => m.id),
  );
  let original = '',
    originalOffset = 0;
  do {
    const page = f.sessions.history(f.ownerId, f.session.id, {
      messageId: f.originals[0].id,
      offset: originalOffset,
      limit: 4000,
    });
    assert(page.text.length <= 4000);
    assert.equal(page.source!.id, f.originals[0].id);
    assert.equal(page.sha256, textHash(f.originals[0].text));
    original += page.text;
    if (page.nextOffset === null) break;
    originalOffset = page.nextOffset;
  } while (true);
  assert.equal(original, f.originals[0].text);
  const source = await run.reader.execute('source', {
    messageId: f.originals[0].id,
    offset: 4000,
    limit: 4000,
  });
  assert.equal(body(source), f.originals[0].text.slice(4000, 8000));
  const checkpoint = await run.reader.execute('checkpoint', {
    runId: f.originals[1].runId,
    limit: 4000,
  });
  assert(body(checkpoint).includes('historical_checkpoint'));
  assert.equal(f.snapshot(), before);
  assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
});

test('real SessionService fork inherits its exact visible prefix, while foreign owner/project/ref or incomplete prefixes are rejected', async (t) => {
  const f = fixture(t),
    source = f.contextFor();
  const forkView = f.sessions.fork(f.ownerId, f.session.id, {
      messageId: f.originals[5].id,
      title: 'Actual fork',
    }),
    fork = f.sessions.get(forkView.id, f.ownerId),
    branch = f.contextFor(fork);
  const before = f.snapshot();
  const view = branch.context.view(f.memory.id);
  assert.deepEqual([...view.items[0].sourceIds].sort(), f.originals.map((m) => m.id).sort());
  const projection = await branch.context.prepare(branch.messages, model);
  assert(projection.some((m) => m.role === 'assistant' && m.provider === 'lightmao-conversation'));
  assert(!JSON.stringify(projection).includes(f.root.ref));
  assert.equal(f.snapshot(), before);
  const tooEarly = f.sessions.fork(f.ownerId, f.session.id, { messageId: f.originals[3].id }),
    early = f.contextFor(f.sessions.get(tooEarly.id, f.ownerId));
  assert.throws(() => early.context.view(f.memory.id), code('CONTEXT_HISTORY_NOT_FOUND'));
  assert.throws(() => source.context.view('f'.repeat(64)), code('CONTEXT_HISTORY_NOT_FOUND'));
  for (const scope of [
    { owner: randomUUID(), project: f.projectId },
    { owner: f.ownerId, project: randomUUID() },
  ]) {
    const value = {
      ...f.memory,
      id: hash({
        owner: scope.owner,
        project: scope.project,
        sourceHash: f.memory.sourceHash,
        mode: 'ark',
        version: 1,
      }),
      projectId: scope.project,
    };
    const { sha256: _, ...unsigned } = value;
    f.store.put('conversation-memory', scope.owner, { ...unsigned, sha256: hash(unsigned) });
    assert.throws(() => source.context.view(value.id), code('CONTEXT_HISTORY_NOT_FOUND'));
    await assert.rejects(
      () => source.reader.execute('foreign-summary', { summaryRef: value.id, item: 0 }),
      code('CONTEXT_HISTORY_NOT_FOUND'),
    );
  }
  assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
});

test('a supervisor-origin user graph cannot become a goal or constraint in view or prepare', async (t) => {
  for (const kind of ['goal', 'constraint'] as const) {
    const f = fixture(t, { supervisorOnly: true, kind }),
      run = f.contextFor(),
      before = f.snapshot();
    assert.throws(() => run.context.view(f.memory.id), code('CONTEXT_CHECKPOINT_INVALID'));
    await assert.rejects(
      () => run.context.prepare(run.messages, model),
      code('CONTEXT_CHECKPOINT_INVALID'),
    );
    assert.equal(f.snapshot(), before);
    assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
    const actualUser = fixture(t, { kind }),
      legitimate = actualUser.contextFor(),
      legitimateBefore = actualUser.snapshot();
    assert.equal(legitimate.context.view(actualUser.memory.id).items[0].kind, kind);
    assert(
      (await legitimate.context.prepare(legitimate.messages, model)).some(
        (m) => m.role === 'assistant' && m.provider === 'lightmao-conversation',
      ),
    );
    assert.equal(actualUser.snapshot(), legitimateBefore);
    assert.deepEqual(actualUser.requests(), { networkRequests: 0, modelRequests: 0 });
  }
});

test('reader requires one exact target and rejects summary/message/run mixing, missing targets and real cancellation', async (t) => {
  const f = fixture(t),
    run = f.contextFor(),
    before = f.snapshot();
  for (const args of [
    { summaryRef: f.memory.id },
    { item: 0 },
    { summaryRef: f.memory.id, item: -1 },
    { summaryRef: f.memory.id, item: 16 },
    { summaryRef: f.memory.id, item: 0, messageId: f.originals[0].id },
    { summaryRef: f.memory.id, item: 0, runId: f.originals[0].runId },
    { messageId: f.originals[0].id, runId: f.originals[0].runId },
    { summaryRef: f.memory.id, item: 0, messageId: '' },
    { summaryRef: f.memory.id, item: 0, runId: '' },
  ])
    await assert.rejects(
      () => run.reader.execute('mixed-target', args),
      code('CONTEXT_HISTORY_NOT_FOUND'),
    );
  const noGraphReader = sessionHistoryReader(f.sessions, run.scope);
  await assert.rejects(
    () => noGraphReader.execute('missing-handler', { summaryRef: f.memory.id, item: 0 }),
    code('CONTEXT_HISTORY_NOT_FOUND'),
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => run.reader.execute('cancelled', { summaryRef: f.memory.id, item: 0 }, controller.signal),
    { name: 'AbortError' },
  );
  assert.equal(f.snapshot(), before);
  assert.deepEqual(f.requests(), { networkRequests: 0, modelRequests: 0 });
});
