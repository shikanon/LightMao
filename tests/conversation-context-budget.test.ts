import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { normalizeContext, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import type { Session } from '../packages/shared/types.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext, contextSegments } from '../apps/agent/conversation-context.ts';
import { ConversationMeasurement } from '../apps/agent/conversation-measurement.ts';
import {
  finalModelRequestBudget,
  finalModelRequestPayload,
} from '../apps/agent/model-request-budget.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { seedConversation } from './fixtures/conversation.ts';

const rawHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-context-budget-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  let requests = 0;
  const sent: { body?: BodyInit | null }[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    requests++;
    sent.push({ body: init?.body });
    throw Error('No model request is authorized by this budget-only fixture');
  });
  const ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID();
  const session: Session = {
    id: sessionId,
    projectId,
    title: 'Budget fixture',
    messages: [],
    transcript: [],
    status: 'completed',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    revision: 1,
  };
  store.put('session', ownerId, session);
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 4),
    normalize: (messages) => messages,
    checkRef: () => {
      throw Error('Not a tool execution');
    },
  });
  const reports: {
    stats: Record<string, any>;
    event?: { type: string; data: Record<string, unknown> };
  }[] = [];
  const context = (
    scope: { ownerId: string; projectId: string; sessionId: string; runId: string } = {
      ownerId,
      projectId,
      sessionId,
      runId: randomUUID(),
    },
  ) =>
    new ConversationContext({
      store,
      sessions,
      scope,
      apiUrl: 'http://127.0.0.1:1',
      token: 'disposable-never-transmitted',
      mode: 'ark',
      continuous: true,
      signal: new AbortController().signal,
      report: (stats, event) => reports.push({ stats, event }),
    });
  return {
    store,
    sessions,
    context,
    ownerId,
    projectId,
    sessionId,
    reports,
    requests: () => requests,
    sent,
  };
}

test('the current host tool declarations are included once in provider-related byte/token budgeting; no permission is inferred', async (t) => {
  const f = await harness(t);
  const messages: AgentMessage[] = [
    { role: 'system', content: 'Current system', timestamp: 1 },
    { role: 'user', content: 'Current request', timestamp: 2 },
  ];
  const tools = [
    {
      name: 'real_current_tool',
      description: 'Host-selected schema',
      parameters: Type.Object({ value: Type.String({ description: '工'.repeat(10000) }) }),
    },
  ] satisfies Pick<AgentTool, 'name' | 'description' | 'parameters'>[];
  const bare = contextSegments(messages).reduce((n, x) => n + x.bytes, 0);
  const withTools = contextSegments(messages, tools).reduce((n, x) => n + x.bytes, 0);
  assert(withTools > bare + 30000, 'Count UTF8 tool schema bytes, not only names');
  await assert.rejects(
    () =>
      f
        .context()
        .prepare(
          messages,
          { modelId: 'small-fixture', contextWindowTokens: 16384, maxOutputTokens: 4096 },
          { tools },
        ),
    /所选资料或工具定义超出上下文预算/,
  );
  const large = await f.context().prepare(
    messages,
    {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: 1024000,
      maxOutputTokens: 128000,
    },
    { tools },
  );
  assert.deepEqual(large, messages);
  assert.equal(f.reports.at(-1)!.stats.summaryCalls, 0);
  assert.equal(f.requests(), 0);
  assert.equal(f.store.list('conversation-memory').length, 0);
});

test('a2MiB gateway envelope remains a hard transport constraint even for a1M model, including non-message tool schema', async (t) => {
  const f = await harness(t);
  const tools = [
    {
      name: 'oversized_schema',
      description: 'Fixed request data cannot be summarized away',
      parameters: Type.Object({ value: Type.String({ description: 'x'.repeat(2 * 1024 * 1024) }) }),
    },
  ];
  await assert.rejects(
    () =>
      f.context().prepare(
        [{ role: 'user', content: 'No old history', timestamp: 1 }],
        {
          modelId: 'deepseek-v4-1-flash-261017',
          contextWindowTokens: 1024000,
          maxOutputTokens: 128000,
        },
        { tools },
      ),
    /超出上下文预算/,
  );
  assert.equal(f.requests(), 0);
  assert.equal(f.store.list('conversation-attempt').length, 0);
});

test('a compressible32K tail can use an actual short summary when the preferred6000 allowance would reject it', async (t) => {
  const f = await harness(t);
  seedConversation(f.store, f.ownerId, f.sessionId, 6, 2500);
  const session = f.store.get<Session>('session', f.sessionId, f.ownerId)!;
  const original = JSON.stringify(session);
  const scope = { ownerId: f.ownerId, projectId: f.projectId, sessionId: f.sessionId,
    runId: 'current-32k-boundary' };
  const current = { role: 'user', content: 'Continue the original Goal. ' + 'x'.repeat(15500),
    timestamp: Date.now(), lightmaoRunId: scope.runId } as AgentMessage;
  const head: AgentMessage = { role: 'system', content: 'Keep original Goal and complete current data.', timestamp: 0 };
  const tools = [{ name: 'read_file', description: 'Current host schema ' + 's'.repeat(300),
    parameters: Type.Object({ path: Type.String() }) }];
  const tailBytes = contextSegments([head, current], tools).reduce((n, segment) => n + segment.bytes, 0);
  assert(tailBytes + 6000 > 19200);
  const sent: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)); sent.push(body);
    assert(!body.tools?.length);
    assert.equal(body.max_tokens, 4096);
    const message = body.messages.findLast((message: any) => message.role === 'user');
    const input = JSON.parse(typeof message.content === 'string' ? message.content : message.content[0].text);
    assert.equal(input.maxChars, 1800);
    const source = input.sourceParts.find((part: any) => part.role === 'user') || input.sourceParts[0];
    const output = { items: input.previous.length ? input.previous.map((item: any) => ({
      kind: item.kind, text: item.text, sourceRefs: [item.sourceRef],
    })) : [{ kind: source.role === 'user' ? 'constraint' : 'reported',
      text: 'Keep the original Goal and unresolved jobs.', sourceRefs: [source.sourceRef] }] };
    return new Response('data: ' + JSON.stringify({
      id: '32k-short-summary', choices: [{ index: 0, delta: {
        role: 'assistant', content: JSON.stringify(output),
      }, finish_reason: 'stop' }],
    }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const projected = await f.context(scope).prepare([head, ...session.transcript as AgentMessage[], current],
    { modelId: 'deepseek-v4-1-flash-261017', contextWindowTokens: 32768, maxOutputTokens: 8192 },
    { tools });
  assert(sent.length > 0);
  assert.equal(projected.at(-1), current);
  assert.equal(JSON.stringify(f.store.get('session', f.sessionId, f.ownerId)), original);
  const stats = f.reports.at(-1)!.stats;
  assert.equal(stats.budgetTokens, 32768); assert.equal(stats.outputReserveTokens, 8192);
  assert.equal(stats.requestReserveTokens, 4096);
  assert(stats.contextFootprintBytes <= stats.workingByteBudgetBytes);
  let calls = 0;
  const sdkModel = gatewayModel('http://127.0.0.1', 32768, 8192);
  const stream = arkStream('unpaid-32k-fixture')(sdkModel,
    normalizeContext({ messages: projected as Message[], tools }), {
      maxTokens: 8192,
      fetch: async (_input, init) => {
        calls++;
        const body = JSON.parse(String(init?.body)), budget = finalModelRequestBudget(body, sdkModel);
        assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 32768);
        const content = body.messages.at(-1).content;
        assert.equal(typeof content === 'string' ? content : content[0].text,
          'Continue the original Goal. ' + 'x'.repeat(15500));
        return new Response('data: ' + JSON.stringify({
          id: '32k-main-after-short-summary', choices: [{ index: 0,
            delta: { role: 'assistant', content: 'Continue after verified compaction.' }, finish_reason: 'stop' }],
        }) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    });
  const result = await stream.result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(calls, 1);
});

test('128k configured output is a ceiling: a140k fixed request fits its8k floor and final wire dynamically keeps the258k bound', async (t) => {
  const f = await harness(t);
  const messages: AgentMessage[] = [
    {
      role: 'system',
      content: 'Preserve every fixed instruction. ' + 'x'.repeat(140000),
      timestamp: 1,
    },
    { role: 'user', content: 'Do independent work.', timestamp: 2 },
  ];
  const model = {
    modelId: 'deepseek-v4-1-flash-261017',
    contextWindowTokens: 1024000,
    maxOutputTokens: 128000,
  };
  const projected = await f.context().prepare(messages, model, { tools: [] });
  assert.deepEqual(projected, messages);
  assert.equal(f.requests(), 0);
  const stats = f.reports.at(-1)!.stats;
  assert.equal(stats.outputCeilingTokens, 128000);
  assert.equal(stats.outputReserveTokens, 8192);
  assert.equal(stats.outputReserveKind, 'minimum');
  assert.equal(stats.inputBudgetTokens, 245712);
  const wire = {
    model: 'doubao',
    messages: messages.map((m) => ({ role: m.role, content: (m as { content: unknown }).content })),
    max_tokens: 128000,
  };
  const sdkModel = gatewayModel('http://127.0.0.1', 1024000, 128000);
  const budget = finalModelRequestBudget(wire, sdkModel);
  assert(budget.outputTokens >= 8192 && budget.outputTokens < 128000);
  assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 258000);
  assert.equal(finalModelRequestPayload(wire, sdkModel).messages, wire.messages);
  for (const window of [8192, 16384, 32768]) {
    const small = await f
      .context()
      .prepare(
        [{ role: 'user', content: 'Small current request.', timestamp: 1 }],
        { modelId: 'small-fixture', contextWindowTokens: window, maxOutputTokens: 4096 },
        { tools: [] },
      );
    assert.equal(small.length, 1);
    const s = f.reports.at(-1)!.stats;
    assert.equal(s.budgetTokens, window);
    assert(s.workingByteBudgetBytes > 0);
    assert(s.workingByteReserveBytes < s.inputBudgetTokens);
  }
});

test('a native180k sample cannot admit a600k raw prefix that the cold final wire guard would reject; prepare compacts without slicing originals', async (t) => {
  const f = await harness(t);
  seedConversation(f.store, f.ownerId, f.sessionId, 75, 4000);
  const session = f.store.get<Session>('session', f.sessionId, f.ownerId)!;
  const original = JSON.stringify(session);
  const scope = {
    ownerId: f.ownerId,
    projectId: f.projectId,
    sessionId: f.sessionId,
    runId: 'current-fixture-run',
  };
  const messages: AgentMessage[] = [
    { role: 'system', content: 'Keep Goal, raw archive and unknown jobs.', timestamp: 0 },
    ...(session.transcript as AgentMessage[]),
    {
      role: 'user',
      content: 'New work only.',
      timestamp: Date.now(),
      lightmaoRunId: scope.runId,
    } as AgentMessage,
  ];
  const model = gatewayModel('http://127.0.0.1', 1024000, 128000);
  const sdkContext = normalizeContext({ messages: messages as Message[] });
  const physical = 'deepseek-v4-1-flash-261017';
  const oldScope = { ...scope, runId: 'previous-sample-run' };
  const tracker = new ConversationMeasurement({
    store: f.store,
    scope: oldScope,
    isCurrent: () => true,
  });
  const sampleWire = { model: 'doubao', messages: sdkContext.messages, max_tokens: 128000 };
  const sampleHash = rawHash(JSON.stringify(sampleWire));
  tracker.prepare(messages, [], contextSegments(messages, []), physical, 0);
  const hooks = tracker.hooks(() => true);
  hooks.onRequest!({
    scope: oldScope,
    spanId: 'old-calibration-span',
    phase: 'conversation',
    model,
    context: sdkContext,
    wire: sampleWire,
    baselinePayload: sampleWire,
  });
  hooks.onHttpRequest!({ spanId: 'old-calibration-span', bodySha256: sampleHash });
  hooks.onResponse!({
    spanId: 'old-calibration-span',
    model,
    response: {
      status: 200,
      headers: {
        'x-request-id': 'old-native-sample',
        'x-lightmao-model-id': physical,
        'x-lightmao-model-revision': '0',
      },
    },
  });
  const observed: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    content: [{ type: 'text', text: 'Historical observed sample.' }],
    usage: {
      input: 180000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 50,
      totalTokens: 180050,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  hooks.onResult!({ spanId: 'old-calibration-span', message: observed });
  tracker.observe(observed);
  assert.equal(tracker.read(physical, 0)?.actualTokens, 180000);
  let summaries = 0;
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    summaries++;
    const user = body.messages.findLast((m: { role: string }) => m.role === 'user');
    const input = JSON.parse(
      typeof user.content === 'string' ? user.content : user.content[0].text,
    );
    const source =
      input.sourceParts.find((part: { role: string }) => part.role === 'user') ||
      input.sourceParts[0];
    const output = {
      items: input.previous.length
        ? input.previous.map((p: { kind: string; text: string; sourceRef: string }) => ({
            kind: p.kind,
            text: p.text,
            sourceRefs: [p.sourceRef],
          }))
        : [
            {
              kind: source.role === 'user' ? 'constraint' : 'reported',
              text: 'Keep the original Goal and unresolved external jobs.',
              sourceRefs: [source.sourceRef],
            },
          ],
    };
    const chunk = (delta: object, finish: string | null) =>
      'data: ' +
      JSON.stringify({
        id: 'cold-envelope-fixture',
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\n';
    return new Response(
      chunk({ role: 'assistant', content: JSON.stringify(output) }, null) +
        chunk({}, 'stop') +
        'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const projected = await f
    .context(scope)
    .prepare(
      messages,
      { modelId: physical, contextWindowTokens: 1024000, maxOutputTokens: 128000, revision: 0 },
      { tools: [] },
    );
  assert(summaries > 0);
  assert(
    f.reports.some((r) =>
      (r.event?.data.reasons as string[] | undefined)?.includes('working_wire_bytes'),
    ),
  );
  assert.equal(JSON.stringify(f.store.get('session', f.sessionId, f.ownerId)), original);
  const stats = f.reports.at(-1)!.stats;
  assert(stats.contextFootprintBytes <= stats.workingByteBudgetBytes);
  let calls = 0;
  const stream = arkStream('fixture-token')(
    model,
    normalizeContext({ messages: projected as Message[] }),
    {
      fetch: async (_input, init) => {
        calls++;
        const wire = JSON.parse(String(init?.body));
        const budget = finalModelRequestBudget(wire, model);
        assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 258000);
        return new Response(
          'data: ' +
            JSON.stringify({
              id: 'main-after-compaction',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'New work may continue.' },
                  finish_reason: 'stop',
                },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    },
  );
  assert.equal((await stream.result()).stopReason, 'stop');
  assert.equal(calls, 1);
});

const privateR617 = process.env.LIGHTMAO_SUMMARY_R617_FIXTURE;
if (privateR617)
  test('the actual R617 history now requires258k compaction; a fresh attempt preserves every old record and never adopts or replays the truncated reply', async (t) => {
    const f = await harness(t),
      originalBytes = await readFile(privateR617),
      original = JSON.parse(originalBytes.toString());
    assert.equal(
      original.originalAttempt.id,
      'e00f31fdc8e13805e9846659954942d78aa9289f53f521ea69bed327cc2d75c5',
    );
    assert.equal(original.originalAttempt.outcome, 'known_length');
    const { ownerId, projectId, sessionId } = original.scope;
    f.store.put('session', ownerId, original.session);
    for (const run of original.runs) f.store.put('run', ownerId, run);
    for (const graph of original.graphRecords)
      f.store.put('conversation-citation-node', ownerId, graph);
    for (const [kind, value] of [
      ['conversation-memory', original.previousMemory],
      ['conversation-work', original.previousWork],
      ['conversation-attempt', original.originalAttempt],
      ['conversation-summary-input', original.inputArchive],
      ['conversation-summary-response', original.responseArchive],
    ] as const)
      f.store.put(kind, ownerId, value);
    f.store.put('usage', original.usage.ownerId, original.usage.record);
    const before = f.store.db
      .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
      .all();
    const currentRunId = randomUUID();
    const current: AgentMessage = {
      role: 'user',
      content:
        'Continue using the original user objective and complete raw tail; do not replay unknown effects.',
      timestamp: Date.now(),
      lightmaoRunId: currentRunId,
    } as AgentMessage;
    const messages: AgentMessage[] = [...original.rawMessages, current];
    const scope = {
      ownerId,
      projectId,
      sessionId,
      runId: currentRunId,
    };
    const context = f.context(scope);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(() => context.prepare(messages, original.limits), /历史整理请求未完成/);
      const view = context.view(original.previousMemory.id);
      assert.deepEqual(
        view.items.map(({ kind, text }) => ({ kind, text })),
        original.previousMemory.items.map(({ kind, text }: { kind: string; text: string }) => ({
          kind,
          text,
        })),
      );
      assert.equal(f.reports.at(-1)!.stats.budgetTokens, 258000);
      assert.equal(f.reports.at(-1)!.stats.summaryCalls, 1);
      assert.equal(f.reports.at(-1)!.event?.type, 'context.compacting');
    }
    assert.equal(f.requests(), 1, 'The failed new request is not automatically retried');
    for (const row of before)
      assert.deepEqual(
        f.store.db
          .prepare('SELECT kind,id,owner,data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(row.kind, row.id, row.owner),
        row,
        'Every existing raw input/response, verified memory, usage and checkpoint remains byte-identical',
      );
    const fresh = f.store
      .list<{ id: string; runId: string; text: string; inputHash: string }>(
        'conversation-summary-input',
        ownerId,
      )
      .filter((item) => item.runId === currentRunId);
    assert.equal(fresh.length, 1);
    assert.notEqual(fresh[0].id, original.originalAttempt.id);
    assert.notEqual(fresh[0].inputHash, original.inputArchive.inputHash);
    assert(
      !fresh[0].text.includes(original.responseArchive.text),
      'The truncated response never becomes memory',
    );
    const body = JSON.parse(String(f.sent[0].body));
    const input = body.messages.findLast(
      (message: { role: string }) => message.role === 'user',
    ).content;
    assert.equal(
      typeof input === 'string'
        ? input
        : input.map((part: { text?: string }) => part.text || '').join(''),
      fresh[0].text,
    );
    assert.equal(f.store.list('conversation-memory', ownerId).length, 1);
    assert.equal(rawHash(await readFile(privateR617)), rawHash(originalBytes));
  });
