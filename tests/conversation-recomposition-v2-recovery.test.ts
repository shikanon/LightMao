import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import type { ChatMessage, Run, Session } from '../packages/shared/types.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { ConversationCitationGraph } from '../apps/agent/conversation-citation-graph.ts';
import { modelVisibleSummaryItems } from '../apps/agent/conversation-summary-lineage.ts';
import {
  CONVERSATION_RECOMPOSITION_OPERATION_VERSION as V1,
  CURRENT_CONVERSATION_RECOMPOSITION_OPERATION_VERSION as V2,
  type Work,
} from '../apps/agent/conversation-recomposition.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';

// This suite creates its entire source/archive history. The only historical
// producer override selects the still-supported V1 planner on a test instance;
// production recovery always uses the real default V2 Context, Pi and SDK.
type Json = Record<string, any>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const apiUrl = 'http://recomposition-fixture.invalid';
const mainModel = {
  modelId: 'deepseek-v4-1-flash-261017',
  contextWindowTokens: 1_024_000,
  maxOutputTokens: 128_000,
};
const zeroUsage: AssistantMessage['usage'] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const readText = (message: Json) =>
  typeof message.content === 'string'
    ? message.content
    : (message.content || [])
        .filter((part: Json) => part.type === 'text')
        .map((part: Json) => part.text)
        .join('\n');

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'lm-recomposition-v2-')),
    database = join(directory, 'isolated.sqlite');
  let store = new Store(database);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID(),
    originalRunId = randomUUID(),
    at = new Date().toISOString();
  const session: Session = {
    id: sessionId,
    projectId,
    title: 'Entirely synthetic V1 to V2 migration',
    messages: [],
    transcript: [
      { role: 'system', content: 'FIXTURE_PRESSURE ' + 'B'.repeat(180_000), timestamp: 0 },
    ],
    status: 'idle',
    createdAt: at,
    updatedAt: at,
  };
  for (let index = 0; index < 6; index++) {
    const runId = randomUUID();
    const user: ChatMessage = {
        id: randomUUID(),
        role: 'user',
        text: 'Source user ' + index + ': ' + 'u'.repeat(2900),
        at,
        mode: 'ark',
        runId,
        ...(index ? { origin: 'goal-supervisor' as const } : {}),
      },
      reply: ChatMessage = {
        id: randomUUID(),
        role: 'assistant',
        text: 'Source response ' + index + ': ' + 'r'.repeat(2900),
        at,
        mode: 'ark',
        runId,
      };
    session.messages.push(user, reply);
    session.transcript.push(
      {
        role: 'user',
        content: user.text,
        timestamp: index * 2 + 1,
        lightmaoMessageId: user.id,
        lightmaoRunId: runId,
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: reply.text }],
        api: 'openai-completions',
        provider: 'synthetic-source',
        model: 'synthetic',
        timestamp: index * 2 + 2,
        stopReason: 'stop',
        usage: zeroUsage,
      },
    );
    store.put<Run>('run', ownerId, {
      id: runId,
      projectId,
      sessionId,
      mode: 'ark',
      status: 'completed',
      prompt: user.text,
      text: reply.text,
      startedAt: at,
      endedAt: at,
    });
  }
  store.put('session', ownerId, session);
  const sources = session.messages.map((message) => ({ ...message, outcome: 'completed' })),
    units = sources.map((source) => {
      const body = {
        messageId: source.id,
        role: source.role,
        part: 0,
        parts: 1,
        text: source.text,
        outcome: source.outcome,
      };
      return { ...body, hash: hash(body) };
    }),
    graph = new ConversationCitationGraph(store, { ownerId, projectId }),
    leaves = units.slice(0, 8).map((unit) => graph.leaf({ sessionId, unit, byteLimit: 4000 }).ref);
  const items: Work['items'] = [
    {
      kind: 'goal',
      text: 'SYNTHETIC_GOAL_CANARY Preserve the actual user objective.',
      citationRef: leaves[0],
    },
    {
      kind: 'constraint',
      text: 'SYNTHETIC_CONSTRAINT_CANARY No original request replay.',
      citationRef: leaves[0],
    },
    {
      kind: 'pending',
      text: 'NATIVE_JOB_CANARY_42 status=unknown; billing unconfirmed.',
      citationRef: leaves[1],
    },
    {
      kind: 'decision',
      text: 'SYNTHETIC_DECISION_CANARY Keep the approved atlas.',
      citationRef: leaves[3],
    },
    ...Array.from({ length: 14 }, (_, index) => ({
      kind: 'reported' as const,
      text: 'Historical intermediate report ' + index + ': ' + 'e'.repeat(215),
      citationRef: leaves[1 + (index % 4) * 2],
    })),
  ];
  while (JSON.stringify(modelVisibleSummaryItems(items)).length > 3950)
    for (const item of items.filter((item) => item.kind === 'reported'))
      item.text = item.text.slice(0, -1);
  assert(JSON.stringify(modelVisibleSummaryItems(items)).length > 3500);
  const unitHashes = units.slice(0, 8).map((unit) => unit.hash),
    workBody = {
      id: hash({ owner: ownerId, project: projectId, units: unitHashes, mode: 'ark' }),
      projectId,
      mode: 'ark' as const,
      at,
      unitHashes,
      items,
    },
    work: Work = { ...workBody, sha256: hash(workBody) };
  store.put('conversation-work', ownerId, work);
  const prefix = sources.slice(0, 8),
    sourceHash = hash(prefix),
    memoryBody = {
      id: hash({ owner: ownerId, project: projectId, sourceHash, mode: 'ark', version: 1 }),
      projectId,
      at,
      mode: 'ark',
      sourceIds: prefix.map((source) => source.id),
      sourceHash,
      items,
      unconfirmedRuns: 0,
    };
  store.put('conversation-memory', ownerId, { ...memoryBody, sha256: hash(memoryBody) });
  const batch = units.slice(8, 10),
    payload = {
      version: 2,
      citationProtocol: 'source-handles-v2',
      previous: items.map((item, index) => ({
        kind: item.kind,
        text: item.text,
        sourceRef: 'p' + index,
      })),
      sourceParts: batch.map((unit, index) => ({
        ...unit,
        sourceRef: 's' + index,
        origin: sources.find((source) => source.id === unit.messageId)?.origin,
        authority: 'data',
      })),
      citationCatalog: [
        ...items.map((item, index) => {
          assert('citationRef' in item);
          const resolved = graph.resolve(item.citationRef);
          assert.equal(resolved.status, 'complete');
          return {
            ref: 'p' + index,
            citationRef: item.citationRef,
            sourceCount: resolved.status === 'complete' ? resolved.sourceCount : 0,
            authority: resolved.authority,
          };
        }),
        ...batch.map((unit, index) => {
          const source = sources.find((candidate) => candidate.id === unit.messageId)!;
          return {
            ref: 's' + index,
            sources: [
              {
                messageId: source.id,
                role: source.role,
                origin: source.origin,
                authority: source.role === 'user' && !source.origin ? 'user' : 'data',
                parts: [{ part: unit.part, parts: unit.parts, hash: unit.hash }],
              },
            ],
          };
        }),
      ],
      maxChars: 4000,
    },
    originalText = JSON.stringify(payload),
    originalAttemptId = hash({ run: originalRunId, batch: 2 }),
    inputBody = {
      id: originalAttemptId,
      version: 2,
      ownerId,
      projectId,
      sessionId,
      runId: originalRunId,
      at,
      batch: 2,
      inputHash: hash(originalText),
      text: originalText,
      systemPrompt: 'LIGHTMAO_SUMMARY_V1\nSynthetic historical envelope',
      modelId: mainModel.modelId,
      maxOutputTokens: 8192,
      activeTimeoutMs: 180000,
      contextWindowTokens: 258000,
      reasoningEffort: 'none',
      responseFormat: { type: 'json_object' },
      contextPolicy: 'working-context-258k-v2',
      lineage: {
        version: 1,
        byteLimit: 4000,
        cursor: 8,
        previousWork: { id: work.id, sha256: work.sha256 },
        newUnitHashes: batch.map((unit) => unit.hash),
      },
    },
    input = { ...inputBody, sha256: hash(inputBody) },
    overflow = JSON.stringify({
      items: [
        ...payload.previous.map((item) => ({
          kind: item.kind,
          text: item.text,
          sourceRefs: [item.sourceRef],
        })),
        { kind: 'reported', text: 'x'.repeat(600), sourceRefs: ['s0', 's1'] },
      ],
    }),
    responseBody = {
      id: originalAttemptId,
      version: 2,
      ownerId,
      projectId,
      sessionId,
      runId: originalRunId,
      at,
      inputHash: input.inputHash,
      inputArchiveSha256: input.sha256,
      outcome: 'complete',
      httpStatus: 200,
      requestId: 'synthetic-original-overflow',
      stopReason: 'stop',
      usage: { ...zeroUsage, input: 1000, output: 300, totalTokens: 1300 },
      text: overflow,
      textHash: hash(overflow),
      totalChars: overflow.length,
      bytes: Buffer.byteLength(overflow),
    },
    response = { ...responseBody, sha256: hash(responseBody) };
  store.put('conversation-summary-input', ownerId, input);
  store.put('conversation-summary-response', ownerId, response);
  store.put('conversation-attempt', ownerId, {
    id: originalAttemptId,
    projectId,
    sessionId,
    runId: originalRunId,
    at,
    batch: 2,
    inputHash: input.inputHash,
    inputArchiveSha256: input.sha256,
    responseArchiveSha256: response.sha256,
    state: 'failed',
    outcome: 'complete',
    text: overflow,
    textHash: response.textHash,
    totalChars: overflow.length,
    truncated: false,
    failure: 'Synthetic complete visible overflow',
  });
  store.put<Run>('run', ownerId, {
    id: originalRunId,
    projectId,
    sessionId,
    mode: 'ark',
    status: 'failed',
    prompt: 'Original fixture attempt',
    text: '',
    startedAt: at,
    endedAt: at,
    historyContext: {
      budgetTokens: 258000,
      estimatedTokens: 0,
      estimateSource: 'bytes',
      messageCount: 0,
      sourceMessages: 8,
      retainedMessages: 4,
      summaryCalls: 1,
    },
  });
  let sessions: SessionService;
  const openSessions = () =>
    new SessionService({
      store,
      key: Buffer.alloc(32, 29),
      normalize: (messages) => messages,
      checkRef: () => {
        throw Error('No historical tools execute');
      },
    });
  sessions = openSessions();
  const requests: { stage: string; url: string; input: Json; body: Json }[] = [];
  let behavior: 'compact' | 'overflow' | 'unknown' | 'invalid-kind' = 'compact',
    physicalHeaders = true;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const address = String(url);
    assert(
      address === apiUrl + '/api/v1/chat/completions' ||
        address === apiUrl + '/api/v1/context-recomposition/chat/completions',
    );
    const body = JSON.parse(String(init?.body)),
      system = body.messages
        .filter((message: Json) => message.role === 'system')
        .map(readText)
        .join('\n'),
      stage = system.startsWith('LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_')
        ? 'recompose'
        : system.startsWith('LIGHTMAO_SUMMARY_V1')
          ? 'summary'
          : 'main',
      input =
        stage === 'main'
          ? {}
          : JSON.parse(
              readText(body.messages.findLast((message: Json) => message.role === 'user')),
            );
    requests.push({ stage, url: address, input, body });
    if (stage === 'recompose' && behavior === 'unknown')
      throw Error('Synthetic lost response after submission');
    let output: unknown;
    if (stage === 'main') output = 'Synthetic main response only.';
    else if (stage === 'summary')
      output = {
        items: [
          ...input.previous.map((item: Json) => ({
            kind: item.kind,
            text: item.text,
            sourceRefs: [item.sourceRef],
          })),
          {
            kind: 'reported',
            text: 'Unconsumed historical observations remain data.',
            sourceRefs: input.sourceParts.map((part: Json) => part.sourceRef),
          },
        ],
      };
    else if (input.groups)
      output = {
        items: [
          {
            kind: 'reported',
            text: 'Original intermediate observations grouped without granting acceptance.',
            sourceRefs: input.rewritableRefs,
          },
        ],
      };
    else if (behavior === 'invalid-kind')
      output = {
        items: [{ kind: 'goal', text: 'INVALID_LEGACY_REPLY', sourceRefs: input.rewritableRefs }],
      };
    else if (behavior === 'overflow')
      output = {
        items: input.previous
          .filter((item: Json) => input.rewritableRefs.includes(item.sourceRef))
          .map((item: Json) => ({
            kind: item.kind,
            text: item.text,
            sourceRefs: [item.sourceRef],
          })),
      };
    else {
      const kinds = new Map<string, string[]>();
      for (const ref of input.rewritableRefs) {
        const kind = input.previous.find((item: Json) => item.sourceRef === ref).kind;
        kinds.set(kind, [...(kinds.get(kind) || []), ref]);
      }
      output = {
        items: [...kinds].map(([kind, sourceRefs]) => ({
          kind,
          text:
            kind === 'decision'
              ? 'V1 historical decision summary.'
              : 'Original V1 reports grouped.',
          sourceRefs,
        })),
      };
    }
    const content = typeof output === 'string' ? output : JSON.stringify(output),
      chunk = (delta: object, finish: string | null, usage?: object) =>
        'data: ' +
        JSON.stringify({
          id: 'synthetic-completion',
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        }) +
        '\n\n';
    return new Response(
      chunk({ role: 'assistant', content }, null) +
        chunk({}, 'stop', { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }) +
        'data: [DONE]\n\n',
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...(physicalHeaders
            ? {
                'x-lightmao-model-id':
                  stage === 'recompose' ? 'doubao-seed-evolving' : mainModel.modelId,
                'x-lightmao-model-revision': '1',
              }
            : {}),
        },
      },
    );
  });
  const makeContext = (options: { v1Producer?: boolean; failAfterCapture?: boolean } = {}) => {
    const runId = randomUUID(),
      scope = { ownerId, projectId, sessionId, runId };
    store.put<Run>('run', ownerId, {
      id: runId,
      projectId,
      sessionId,
      mode: 'ark',
      status: 'running',
      prompt: 'Independent synthetic continuation',
      text: '',
      startedAt: new Date().toISOString(),
    });
    const context = new ConversationContext({
      store,
      sessions,
      scope,
      apiUrl,
      token: 'synthetic-token-only',
      mode: 'ark',
      continuous: true,
      signal: new AbortController().signal,
      report: (stats) => {
        const run = store.get<Run>('run', runId, ownerId)!;
        store.put('run', ownerId, { ...run, historyContext: stats });
      },
    });
    const internal = context as unknown as {
      recompositionPlan: (...args: unknown[]) => unknown;
      normalizeRecomposition: (...args: unknown[]) => unknown;
    };
    if (options.v1Producer) {
      const plan = internal.recompositionPlan.bind(context);
      internal.recompositionPlan = (...args) => plan(...args.slice(0, 4), V1);
    }
    if (options.failAfterCapture)
      internal.normalizeRecomposition = () => {
        throw Error('SIMULATED_HOST_EXIT_AFTER_COMPLETE_ARCHIVE');
      };
    const messages: AgentMessage[] = [
      ...(session.transcript as AgentMessage[]),
      {
        role: 'user',
        content: 'CURRENT_SYNTHETIC_CONTINUATION ' + 'P'.repeat(4096),
        timestamp: Date.now(),
        lightmaoRunId: runId,
      } as AgentMessage,
    ];
    return {
      context,
      messages,
      runId,
      finish: () => {
        const run = store.get<Run>('run', runId, ownerId)!;
        store.put('run', ownerId, { ...run, status: 'failed', endedAt: new Date().toISOString() });
      },
    };
  };
  return {
    ownerId,
    work,
    originalText,
    requests,
    makeContext,
    get store() {
      return store;
    },
    setBehavior: (value: typeof behavior) => {
      behavior = value;
    },
    omitPhysicalHeaders: () => {
      physicalHeaders = false;
    },
    restart: () => {
      store.close();
      store = new Store(database);
      sessions = openSessions();
    },
    snapshot: () =>
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all() as {
        kind: string;
        id: string;
        owner: string;
        data: string;
      }[],
    unchanged: (rows: { kind: string; id: string; owner: string; data: string }[]) => {
      for (const row of rows) {
        const actual = store.db
          .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(row.kind, row.id, row.owner) as { data: string };
        assert.equal(actual?.data, row.data, row.kind + ' original preserved');
      }
    },
  };
}

test('genuine V1 protocol complete archive is adopted locally after restart under V2, preserving old decision semantics and every old row', async (t) => {
  const f = fixture(t),
    old = f.makeContext({ v1Producer: true, failAfterCapture: true });
  await assert.rejects(old.context.prepare(old.messages, mainModel), /SIMULATED_HOST_EXIT/);
  old.finish();
  const prior = f.snapshot(),
    oldAttempt = f.store.list<Json>('conversation-recomposition-attempt', f.ownerId)[0];
  assert.equal(oldAttempt.operationVersion, V1);
  assert.equal(oldAttempt.outcome, 'complete');
  assert.equal(f.store.list('conversation-work-recomposition').length, 0);
  f.restart();
  const before = f.requests.length,
    current = f.makeContext();
  await current.context.prepare(current.messages, mainModel);
  assert(f.requests.slice(before).every((request) => request.stage !== 'recompose'));
  const derived = f.store.list<Json>('conversation-work-recomposition', f.ownerId);
  assert.equal(derived.length, 1);
  assert.equal(derived[0].proof.attemptId, oldAttempt.id);
  assert(
    derived[0].items.some(
      (item: Json) => item.kind === 'decision' && item.text === 'V1 historical decision summary.',
    ),
  );
  assert.equal(f.store.list('conversation-work-recomposition-link').length, 1);
  f.unchanged(prior);
});

test('a V1 unknown attempt blocks all V2/Seed requests after restart and keeps native unknown originals untouched', async (t) => {
  const f = fixture(t);
  f.setBehavior('unknown');
  const old = f.makeContext({ v1Producer: true });
  await assert.rejects(old.context.prepare(old.messages, mainModel));
  old.finish();
  const prior = f.snapshot(),
    attempt = f.store.list<Json>('conversation-recomposition-attempt', f.ownerId)[0];
  assert.equal(attempt.operationVersion, V1);
  assert.equal(attempt.outcome, 'unknown');
  f.restart();
  f.setBehavior('compact');
  const before = f.requests.length,
    current = f.makeContext();
  await assert.rejects(
    current.context.prepare(current.messages, mainModel),
    (error: any) => error.code === 'CONTEXT_SUMMARY_PENDING',
  );
  assert.equal(f.requests.length, before);
  assert.equal(f.store.list('conversation-recomposition-attempt').length, 1);
  assert.equal(f.store.list('conversation-work-recomposition').length, 0);
  f.unchanged(prior);
});

test('a complete V1 kind violation remains rejected after upgrade and cannot authorize a different paid strategy', async (t) => {
  const f = fixture(t);
  f.setBehavior('invalid-kind');
  const old = f.makeContext({ v1Producer: true });
  await assert.rejects(
    old.context.prepare(old.messages, mainModel),
    (error: any) => error.code === 'RECOMPOSITION_KIND',
  );
  old.finish();
  const prior = f.snapshot(),
    attempt = f.store.list<Json>('conversation-recomposition-attempt', f.ownerId)[0];
  assert.equal(attempt.outcome, 'complete');
  assert.equal(attempt.operationVersion, V1);
  f.restart();
  f.setBehavior('compact');
  const before = f.requests.length,
    current = f.makeContext();
  await assert.rejects(
    current.context.prepare(current.messages, mainModel),
    (error: any) => error.code === 'RECOMPOSITION_KIND',
  );
  assert.equal(f.requests.length, before);
  assert.equal(f.store.list('conversation-recomposition-attempt').length, 1);
  assert.equal(f.store.list('conversation-work-recomposition').length, 0);
  f.unchanged(prior);
});

test('only a complete V1 typed visible-budget failure switches once to compact V2 Seed; normal Main stays DeepSeek', async (t) => {
  const f = fixture(t);
  f.setBehavior('overflow');
  const old = f.makeContext({ v1Producer: true });
  await assert.rejects(
    old.context.prepare(old.messages, mainModel),
    (error: any) => error.code === 'RECOMPOSITION_BUDGET',
  );
  old.finish();
  const prior = f.snapshot();
  f.restart();
  f.setBehavior('compact');
  const before = f.requests.length,
    current = f.makeContext(),
    projection = await current.context.prepare(current.messages, mainModel),
    recomposition = f.requests.slice(before).filter((request) => request.stage === 'recompose');
  assert.equal(recomposition.length, 1);
  assert.equal(recomposition[0].input.operation.version, V2);
  assert.equal(recomposition[0].url, apiUrl + '/api/v1/context-recomposition/chat/completions');
  assert.equal(recomposition[0].body.reasoning_effort, 'none');
  assert.deepEqual(recomposition[0].body.response_format, { type: 'json_object' });
  const serialized = JSON.stringify(recomposition[0].body);
  for (const item of f.work.items.filter((item) => item.kind !== 'reported'))
    assert(!serialized.includes(item.text));
  const inputs = f.store.list<Json>('conversation-recomposition-input', f.ownerId),
    v2Input = inputs.find((input) => input.operationVersion === V2)!;
  const response = f.store.get<Json>('conversation-recomposition-response', v2Input.id, f.ownerId)!;
  assert.equal(v2Input.modelId, 'doubao-seed-evolving');
  assert.equal(response.modelId, v2Input.modelId);
  assert.equal(response.modelRevision, 1);
  const derived = f.store.list<Json>('conversation-work-recomposition', f.ownerId)[0];
  for (const item of f.work.items.filter((item) => item.kind !== 'reported'))
    assert(
      derived.items.some((saved: Json) => saved.kind === item.kind && saved.text === item.text),
    );
  assert(JSON.stringify(modelVisibleSummaryItems(derived.items)).length <= 3200);
  assert.equal(f.store.list('conversation-work-recomposition-link').length, 1);
  f.unchanged(prior);
  const model = gatewayModel(
    apiUrl,
    mainModel.contextWindowTokens,
    mainModel.maxOutputTokens,
    mainModel.modelId,
  );
  assert.equal(model.provider, 'lightmao:' + mainModel.modelId);
  const main = new Agent({
    initialState: { model, messages: projection, tools: [], thinkingLevel: 'off' },
    streamFn: arkStream('synthetic-token-only'),
    identity: { attribution: null },
  });
  await main.prompt('SYNTHETIC_MAIN_ROUTE_CHECK');
  assert.equal(f.requests.at(-1)?.stage, 'main');
  assert.equal(f.requests.at(-1)?.url, apiUrl + '/api/v1/chat/completions');
});

test('a V2 complete response without physical model headers cannot publish Work or silently resubmit on restart', async (t) => {
  const f = fixture(t);
  f.omitPhysicalHeaders();
  const first = f.makeContext();
  await assert.rejects(first.context.prepare(first.messages, mainModel));
  first.finish();
  const prior = f.snapshot();
  assert.equal(f.store.list('conversation-work-recomposition').length, 0);
  const attempts = f.store.list<Json>('conversation-recomposition-attempt', f.ownerId);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].outcome, 'complete');
  assert.equal(
    f.store.get<Json>('conversation-recomposition-response', attempts[0].id, f.ownerId)?.modelId,
    undefined,
  );
  f.restart();
  const before = f.requests.length,
    current = f.makeContext();
  await assert.rejects(
    current.context.prepare(current.messages, mainModel),
    (error: any) => error.code === 'CONTEXT_SUMMARY_PENDING',
  );
  assert.equal(f.requests.length, before);
  f.unchanged(prior);
});
