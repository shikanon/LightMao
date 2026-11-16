// Self-contained protocol fixture. Optional private R723 input is admitted only
// through its manifest hashes; no production data or live service is required.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { modelVisibleSummaryItems } from '../apps/agent/conversation-summary-lineage.ts';
import {
  ConversationCitationGraph,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';
import type { Run, Session } from '../packages/shared/types.ts';

type Row = { kind: string; id: string; owner: string; data: string; dataSha256?: string };
type Value = Record<string, any>;
const rawHash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => rawHash(JSON.stringify(value));
const apiUrl = 'http://127.0.0.1:1';
const model = {
  modelId: 'deepseek-v4-1-flash-261017',
  contextWindowTokens: 1024000,
  maxOutputTokens: 128000,
};
const realManifest = process.env.LIGHTMAO_R723_RECOMPOSITION_FIXTURE;

function realRecords(path: string) {
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const compressed = readFileSync(join(dirname(path), basename(manifest.fixtureFile.path)));
  assert.equal(rawHash(compressed), manifest.fixtureFile.sha256);
  const bytes = gunzipSync(compressed);
  assert.equal(rawHash(bytes), manifest.fixtureFile.uncompressedSha256);
  const fixture = JSON.parse(bytes.toString('utf8'));
  for (const row of fixture.records as Row[]) {
    assert.equal(rawHash(row.data), row.dataSha256);
    assert.equal(row.owner, fixture.scope.ownerId);
  }
  return fixture as {
    scope: { ownerId: string; projectId: string; sessionId: string; runId: string };
    records: Row[];
    sourceWorkId: string;
    failedAttemptId: string;
  };
}
function syntheticRecords(): ReturnType<typeof realRecords> {
  const root = mkdtempSync(join(tmpdir(), 'lm-recomposition-source-'));
  const store = new Store(join(root, 'source.sqlite'));
  try {
    const ownerId = randomUUID(),
      projectId = randomUUID(),
      sessionId = randomUUID(),
      runId = randomUUID();
    const scope = { ownerId, projectId, sessionId, runId },
      at = new Date().toISOString();
    const zeroUsage: AssistantMessage['usage'] = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const session: Session = {
      id: sessionId,
      projectId,
      title: 'Explicit synthetic source fixture',
      messages: [],
      transcript: [
        {
          role: 'system',
          content: 'Synthetic fixed request budget fixture. ' + 'B'.repeat(180000),
          timestamp: 0,
        },
      ],
      status: 'idle',
      createdAt: at,
      updatedAt: at,
    };
    for (let index = 0; index < 6; index++) {
      const id = randomUUID(),
        user = {
          id: randomUUID(),
          role: 'user' as const,
          text: 'Synthetic source user ' + index + ': ' + 'u'.repeat(2900),
          at,
          mode: 'ark' as const,
          runId: id,
          ...(index ? { origin: 'goal-supervisor' as const } : {}),
        };
      const reply = {
        id: randomUUID(),
        role: 'assistant' as const,
        text: 'Synthetic historical report ' + index + ': ' + 'r'.repeat(2900),
        at,
        mode: 'ark' as const,
        runId: id,
      };
      session.messages.push(user, reply);
      session.transcript.push(
        {
          role: 'user',
          content: user.text,
          timestamp: index * 1000 + 1,
          lightmaoMessageId: user.id,
          lightmaoRunId: id,
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: reply.text }],
          api: 'openai-completions',
          provider: 'synthetic-source',
          model: 'synthetic',
          timestamp: index * 1000 + 2,
          stopReason: 'stop',
          usage: zeroUsage,
        },
      );
      store.put<Run>('run', ownerId, {
        id,
        sessionId,
        projectId,
        mode: 'ark',
        status: 'completed',
        prompt: user.text,
        text: reply.text,
        startedAt: at,
        endedAt: at,
      });
    }
    store.put('session', ownerId, session);
    const sources = session.messages.map((message) => ({ ...message, outcome: 'completed' }));
    const units: ConversationCitationUnit[] = sources.map((source) => {
      const unit = {
        messageId: source.id,
        role: source.role,
        part: 0,
        parts: 1,
        text: source.text,
        outcome: source.outcome,
      };
      return { ...unit, hash: hash(unit) };
    });
    const graph = new ConversationCitationGraph(store, { ownerId, projectId });
    const leaves = units
      .slice(0, 8)
      .map((unit) => graph.leaf({ sessionId, unit, byteLimit: 4000 }).ref);
    const items: Value[] = [
      { kind: 'goal', text: 'Preserve the original synthetic user goal.', citationRef: leaves[0] },
      {
        kind: 'constraint',
        text: 'Do not replay unknown external effects or issue paid calls.',
        citationRef: leaves[0],
      },
      {
        kind: 'pending',
        text: 'EXTERNAL_FIXTURE_JOB_42 status=unknown; billing remains unknown.',
        citationRef: leaves[1],
      },
      {
        kind: 'decision',
        text: 'Read original source records before acting.',
        citationRef: leaves[3],
      },
      ...Array.from({ length: 14 }, (_, i) => ({
        kind: 'reported',
        text: 'Historical intermediate report ' + i + ': ' + 'e'.repeat(215),
        citationRef: leaves[1 + (i % 4) * 2],
      })),
    ];
    while (JSON.stringify(modelVisibleSummaryItems(items as any)).length > 3950)
      for (const item of items.filter((item) => item.kind === 'reported'))
        item.text = item.text.slice(0, -1);
    assert(JSON.stringify(modelVisibleSummaryItems(items as any)).length > 3500);
    const mode = 'ark',
      unitHashes = units.slice(0, 8).map((unit) => unit.hash);
    const workBody = {
      id: hash({ owner: ownerId, project: projectId, units: unitHashes, mode }),
      projectId,
      mode,
      at,
      unitHashes,
      items,
    };
    const work = { ...workBody, sha256: hash(workBody) };
    store.put('conversation-work', ownerId, work);
    const prefix = sources.slice(0, 8),
      sourceHash = hash(prefix);
    const memoryBody = {
      id: hash({ owner: ownerId, project: projectId, sourceHash, mode, version: 1 }),
      projectId,
      at,
      mode,
      sourceIds: prefix.map((source) => source.id),
      sourceHash,
      items,
      unconfirmedRuns: 0,
    };
    store.put('conversation-memory', ownerId, { ...memoryBody, sha256: hash(memoryBody) });
    const batch = units.slice(8, 10),
      target = (unit: ConversationCitationUnit) => {
        const source = sources.find((source) => source.id === unit.messageId)!;
        return {
          messageId: source.id,
          role: source.role,
          origin: source.origin,
          authority: source.role === 'user' && !source.origin ? 'user' : 'data',
          parts: [{ part: unit.part, parts: unit.parts, hash: unit.hash }],
        };
      };
    const payload = {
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
          const resolved = graph.resolve(item.citationRef);
          assert.equal(resolved.status, 'complete');
          return {
            ref: 'p' + index,
            citationRef: item.citationRef,
            sourceCount: resolved.status === 'complete' ? resolved.sourceCount : 0,
            authority: resolved.authority,
          };
        }),
        ...batch.map((unit, index) => ({ ref: 's' + index, sources: [target(unit)] })),
      ],
      maxChars: 4000,
    };
    const inputText = JSON.stringify(payload),
      batchNumber = 2,
      attemptId = hash({ run: runId, batch: batchNumber });
    const inputBody = {
      id: attemptId,
      version: 2,
      ...scope,
      at,
      batch: batchNumber,
      inputHash: hash(inputText),
      text: inputText,
      systemPrompt:
        'LIGHTMAO_SUMMARY_V1\nSynthetic historical size-overflow input, never a paid receipt.',
      modelId: model.modelId,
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
    };
    const input = { ...inputBody, sha256: hash(inputBody) };
    const invalidText = JSON.stringify({
      items: [
        ...payload.previous.map((item) => ({
          kind: item.kind,
          text: item.text,
          sourceRefs: [item.sourceRef],
        })),
        { kind: 'reported', text: 'x'.repeat(600), sourceRefs: ['s0', 's1'] },
      ],
    });
    const responseBody = {
      id: attemptId,
      version: 2,
      ...scope,
      at,
      inputHash: input.inputHash,
      inputArchiveSha256: input.sha256,
      outcome: 'complete',
      httpStatus: 200,
      requestId: 'synthetic-original-overflow',
      modelId: model.modelId,
      modelRevision: 1,
      stopReason: 'stop',
      usage: {
        input: 1000,
        output: 300,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        totalTokens: 1300,
        cost: zeroUsage.cost,
      },
      text: invalidText,
      textHash: hash(invalidText),
      totalChars: invalidText.length,
      bytes: Buffer.byteLength(invalidText),
    };
    const response = { ...responseBody, sha256: hash(responseBody) };
    store.put('conversation-summary-input', ownerId, input);
    store.put('conversation-summary-response', ownerId, response);
    store.put('conversation-attempt', ownerId, {
      id: attemptId,
      projectId,
      sessionId,
      runId,
      at,
      batch: batchNumber,
      inputHash: input.inputHash,
      inputArchiveSha256: input.sha256,
      responseArchiveSha256: response.sha256,
      state: 'failed',
      outcome: 'complete',
      text: invalidText,
      textHash: response.textHash,
      totalChars: invalidText.length,
      truncated: false,
      failure: 'Synthetic complete visible-size overflow; original source preserved.',
    });
    store.put<Run>('run', ownerId, {
      id: runId,
      projectId,
      sessionId,
      mode: 'ark',
      status: 'failed',
      prompt: 'Synthetic prior attempt',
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
    const records = store.db
      .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
      .all() as unknown as Row[];
    return { scope, records, sourceWorkId: work.id, failedAttemptId: attemptId };
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}
const recordsForTest = () => (realManifest ? realRecords(realManifest) : syntheticRecords());
const sourceLabel = realManifest
  ? 'real R723 history plus synthetic current-request pressure'
  : 'explicit synthetic source and provider';
function text(message: Value) {
  return typeof message.content === 'string'
    ? message.content
    : (message.content || [])
        .filter((part: Value) => part.type === 'text')
        .map((part: Value) => part.text)
        .join('\n');
}
function compactReply(input: Value) {
  if (input.groups)
    return {
      items: input.groups.map((group: Value) => ({
        kind: group.kind,
        text: 'Historical intermediate reports grouped; original source records remain available.',
        sourceRefs: group.sourceRefs,
      })),
    };
  const groups = new Map<string, string[]>();
  for (const ref of input.rewritableRefs as string[]) {
    const item = input.previous.find((item: Value) => item.sourceRef === ref);
    assert(item, 'Host supplied a real previous pRef');
    groups.set(item.kind, [...(groups.get(item.kind) || []), ref]);
  }
  return {
    items: [...groups].map(([kind, sourceRefs]) => ({
      kind,
      text:
        kind === 'decision'
          ? 'Historical decision retained as source-bound data.'
          : 'Historical intermediate reports grouped; original source records remain available.',
      sourceRefs,
    })),
  };
}
function normalReply(input: Value) {
  return {
    items: [
      ...input.previous.map((item: Value) => ({
        kind: item.kind,
        text: item.text,
        sourceRefs: [item.sourceRef],
      })),
      {
        kind: 'reported',
        text: 'New historical source observations remain reported, without granting acceptance.',
        sourceRefs: input.sourceParts.map((part: Value) => part.sourceRef),
      },
    ],
  };
}
function streamResponse(content: string, modelId = 'doubao-seed-evolving') {
  const chunk = (delta: object, finish: string | null, usage?: object) =>
    'data: ' +
    JSON.stringify({
      id: 'synthetic-recomposition-provider',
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
        'x-request-id': 'synthetic-' + randomUUID(),
        'x-lightmao-model-id': modelId,
        'x-lightmao-model-revision': '1',
      },
    },
  );
}
function nativeRecoveryFixture(
  t: TestContext,
  source: ReturnType<typeof realRecords>,
  exactScope = false,
) {
  const directory = mkdtempSync(join(tmpdir(), 'lm-recomposition-agent-'));
  let store = new Store(join(directory, 'isolated.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const row of source.records) store.put(row.kind, row.owner, JSON.parse(row.data));
  const scope = { ...source.scope, runId: exactScope ? source.scope.runId : randomUUID() };
  const run: Run = {
    id: scope.runId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    mode: 'ark',
    status: 'running',
    prompt: 'Explicit isolated continuation; no tools or paid action.',
    text: '',
    startedAt: new Date().toISOString(),
  };
  if (!exactScope) store.put('run', scope.ownerId, run);
  const makeSessions = () =>
    new SessionService({
      store,
      key: Buffer.alloc(32, 19),
      normalize: (messages) => messages,
      checkRef: () => {
        throw Error('Historical tools cannot execute in this fixture');
      },
    });
  let sessions = makeSessions();
  const requests: { stage: string; inputText: string; input: Value; body: Value }[] = [];
  let behavior:
    | 'valid'
    | 'unknown'
    | 'unknown-ref'
    | 'protected-ref'
    | 'wrong-kind'
    | 'omit-ref'
    | 'summary-overflow-once' = 'valid';
  let overflowSent = false;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert(String(url).startsWith(apiUrl), 'All provider I/O is an in-memory fetch mock');
    const body = JSON.parse(String(init?.body));
    const system = body.messages
      .filter((m: Value) => m.role === 'system')
      .map(text)
      .join('\n');
    const inputText = text(body.messages.findLast((m: Value) => m.role === 'user'));
    const stage = system.startsWith('LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_V')
      ? 'recompose'
      : system.startsWith('LIGHTMAO_SUMMARY_V1')
        ? 'summary'
        : 'main';
    const input = stage === 'main' ? {} : JSON.parse(inputText);
    requests.push({ stage, inputText, input, body });
    if (stage === 'main')
      return streamResponse(
        'Synthetic provider completed the bounded final request; no game acceptance.',
      );
    if (stage === 'recompose' && behavior === 'unknown')
      throw Error('Synthetic connection lost after request submission');
    let output = stage === 'recompose' ? compactReply(input) : normalReply(input);
    if (stage === 'summary' && behavior === 'summary-overflow-once' && !overflowSent) {
      overflowSent = true;
      output.items.at(-1)!.text += 'x'.repeat(500);
    }
    if (stage === 'recompose') {
      if (behavior === 'unknown-ref') output.items[0].sourceRefs.push('p999999');
      if (behavior === 'protected-ref') output.items[0].sourceRefs.push(input.protectedRefs[0]);
      if (behavior === 'wrong-kind') output.items[0].kind = 'goal';
      if (behavior === 'omit-ref') output = { items: [] };
    }
    return streamResponse(
      JSON.stringify(output),
      stage === 'summary' ? model.modelId : 'doubao-seed-evolving',
    );
  });
  const reports: { stats: Value; event?: { type: string; data: Value } }[] = [];
  const context = () =>
    new ConversationContext({
      store,
      sessions,
      scope,
      apiUrl,
      token: 'synthetic-never-sent',
      mode: 'ark',
      continuous: true,
      signal: new AbortController().signal,
      report: (stats, event) => {
        reports.push({ stats, event });
        if (exactScope) return;
        const current = store.get<Run>('run', scope.runId, scope.ownerId)!;
        store.put('run', scope.ownerId, { ...current, historyContext: stats });
      },
    });
  const session = sessions.get(scope.sessionId, scope.ownerId);
  // A bounded new test request restores compaction pressure lost when private
  // thinking was omitted from the source fixture. Historical Units stay exact.
  const messages: AgentMessage[] = [
    ...(session.transcript as AgentMessage[]),
    {
      role: 'user',
      content:
        'CURRENT_INDEPENDENT_RECOMPOSITION_TEST Continue with unchanged source constraints. Synthetic budget pressure: ' +
        'P'.repeat(4096),
      timestamp: Date.now(),
      lightmaoRunId: scope.runId,
    } as AgentMessage,
  ];
  const unchanged = () => {
    for (const row of source.records) {
      const actual = store.db
        .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(row.kind, row.id, row.owner) as { data: string };
      assert.equal(rawHash(actual.data), rawHash(row.data), 'Original row preserved: ' + row.kind);
    }
  };
  return {
    directory,
    get store() {
      return store;
    },
    scope,
    session,
    requests,
    reports,
    context,
    messages,
    unchanged,
    behavior: (value: typeof behavior) => {
      behavior = value;
    },
    restart() {
      store.close();
      store = new Store(join(directory, 'isolated.sqlite'));
      sessions = makeSessions();
    },
  };
}

const cloneValue = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const recompKinds = [
  'conversation-recomposition-attempt',
  'conversation-recomposition-input',
  'conversation-recomposition-response',
] as const;
/** Capture a real synthetic Pi/native complete response, then construct the old
 * persisted window: immutable response present, original started cache stale.
 * The current writer may commit response+cache atomically; this explicitly
 * preserves the legacy crash state that still has to recover after upgrade. */
async function legacyCompleteFixture(t: TestContext) {
  const source = recordsForTest(),
    f = nativeRecoveryFixture(t, source);
  const nativeFetch = globalThis.fetch,
    nativePut = f.store.put.bind(f.store);
  let started: Value | undefined, response: Value | undefined;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const candidate = f.store.list<Value>(recompKinds[0], f.scope.ownerId)[0];
    if (candidate && !started) started = cloneValue(candidate);
    return nativeFetch(url as RequestInfo, init);
  });
  f.store.put = ((kind: string, owner: string, value: Value & { id: string }) => {
    if (kind === recompKinds[2]) {
      response = cloneValue(value);
      throw Error('SIMULATED_EXIT_AFTER_NATIVE_RESPONSE_BEFORE_CHECKPOINT');
    }
    return nativePut(kind, owner, value);
  }) as typeof f.store.put;
  try {
    await assert.rejects(() => f.context().prepare(f.messages, model));
  } finally {
    f.store.put = nativePut;
  }
  assert(started && response, 'The seed crossed an actual synthetic provider boundary');
  assert.equal(started.state, 'started');
  assert.equal(started.outcome, undefined);
  assert.equal(response.outcome, 'complete');
  assert.equal(response.httpStatus, 200);
  assert.equal(response.stopReason, 'stop');
  assert.deepEqual(
    f.requests.map((request) => request.stage),
    ['recompose'],
  );
  const input = f.store.get<Value>(recompKinds[1], started.id, f.scope.ownerId)!;
  assert(input);
  const issuer = f.store.get<Run>('run', input.runId, f.scope.ownerId)!;
  const records = [...source.records];
  for (const [kind, value] of [
    [recompKinds[0], started],
    [recompKinds[1], input],
    [recompKinds[2], response],
    ['run', { ...issuer, status: 'failed', endedAt: new Date().toISOString() }],
  ] as const)
    records.push({ kind, id: value.id, owner: f.scope.ownerId, data: JSON.stringify(value) });
  const bundle = { ...source, records };
  return { bundle, attempt: started, input, response, baseRequests: f.requests.length };
}
function mutateRecord(
  source: ReturnType<typeof realRecords>,
  kind: string,
  id: string,
  mutate: (value: Value) => void,
  resign = false,
) {
  const result = cloneValue(source),
    record = result.records.find((row) => row.kind === kind && row.id === id)!;
  const value = JSON.parse(record.data);
  mutate(value);
  if (resign) {
    const { sha256: _, ...body } = value;
    value.sha256 = hash(body);
  }
  record.data = JSON.stringify(value);
  return result;
}

test('complete immutable response plus stale started cache recovers locally in a new Context, consumes the original tail and preserves every old byte', async (t) => {
  const legacy = await legacyCompleteFixture(t),
    f = nativeRecoveryFixture(t, legacy.bundle);
  const oldWork = f.store.get<Value>(
    'conversation-work',
    legacy.bundle.sourceWorkId,
    f.scope.ownerId,
  )!;
  const oldFailed = f.store.get<Value>(
    'conversation-summary-input',
    legacy.bundle.failedAttemptId,
    f.scope.ownerId,
  )!;
  const projection = await f.context().prepare(f.messages, model);
  assert(f.requests.length > 0, 'The unconsumed normal summary tail must actually execute');
  assert(
    f.requests.every((request) => request.stage === 'summary'),
    'Never POST an already received recomposition again',
  );
  assert(
    f.requests.every(
      (request) =>
        request.inputText !== oldFailed.text && hash(request.inputText) !== oldFailed.inputHash,
    ),
  );
  const derived = f.store.list<Value>('conversation-work-recomposition', f.scope.ownerId);
  assert.equal(derived.length, 1);
  assert.equal(derived[0].proof.attemptId, legacy.attempt.id);
  assert.equal(derived[0].proof.responseArchiveSha256, legacy.response.sha256);
  assert.deepEqual(derived[0].unitHashes, oldWork.unitHashes);
  assert(JSON.stringify(modelVisibleSummaryItems(derived[0].items)).length <= 3200);
  const longest = f.store
    .list<Value>('conversation-work', f.scope.ownerId)
    .sort((a, b) => b.unitHashes.length - a.unitHashes.length)[0];
  assert.deepEqual(
    longest.unitHashes.slice(
      oldWork.unitHashes.length,
      oldWork.unitHashes.length + oldFailed.lineage.newUnitHashes.length,
    ),
    oldFailed.lineage.newUnitHashes,
  );
  const consumed = f.requests.flatMap((request) =>
    request.input.sourceParts.map((part: Value) => part.hash),
  );
  assert.deepEqual(consumed, longest.unitHashes.slice(oldWork.unitHashes.length));
  assert(
    projection.some(
      (message) => message.role === 'assistant' && message.provider === 'lightmao-conversation',
    ),
  );
  f.unchanged();
});

test('matching native-complete cache metadata also recovers after a later host failure without rewriting that failed attempt', async (t) => {
  const legacy = await legacyCompleteFixture(t);
  const source = mutateRecord(legacy.bundle, recompKinds[0], legacy.attempt.id, (value) => {
    Object.assign(value, {
      state: 'failed',
      outcome: 'complete',
      failure: 'Host failed after complete response before derived commit',
      responseArchiveSha256: legacy.response.sha256,
      text: legacy.response.text,
      textHash: legacy.response.textHash,
      totalChars: legacy.response.totalChars,
      truncated: false,
    });
  });
  const f = nativeRecoveryFixture(t, source);
  await f.context().prepare(f.messages, model);
  assert.equal(f.store.list('conversation-work-recomposition').length, 1);
  assert(f.requests.every((request) => request.stage === 'summary'));
  f.unchanged();
});

test('the new writer rolls back the native response when its terminal-cache write fails, so no half-committed response can authorize a retry', async (t) => {
  const f = nativeRecoveryFixture(t, recordsForTest());
  const nativePut = f.store.put.bind(f.store);
  let responseId: string | undefined,
    injected = false;
  f.store.put = ((kind: string, owner: string, value: Value & { id: string }) => {
    if (kind === recompKinds[2]) responseId = value.id;
    if (kind === recompKinds[0] && value.outcome === 'complete' && responseId && !injected) {
      injected = true;
      throw Error('SIMULATED_TERMINAL_CACHE_WRITE_FAILURE');
    }
    return nativePut(kind, owner, value);
  }) as typeof f.store.put;
  try {
    await assert.rejects(() => f.context().prepare(f.messages, model));
  } finally {
    f.store.put = nativePut;
  }
  assert(injected && responseId);
  assert.equal(
    f.store.get(recompKinds[2], responseId, f.scope.ownerId),
    undefined,
    'Response and terminal cache are one caller-owned SQLite transaction',
  );
  const count = f.requests.length;
  await assert.rejects(() => f.context().prepare(f.messages, model));
  assert.equal(
    f.requests.length,
    count,
    'Missing durable terminal response does not authorize POST',
  );
  assert.equal(f.store.list('conversation-work-recomposition').length, 0);
  f.unchanged();
});

test('missing, uncertain, truncated or tampered native archives cannot recover and cannot dispatch any new model request', async (t) => {
  const legacy = await legacyCompleteFixture(t);
  const cases: { name: string; source: () => ReturnType<typeof realRecords> }[] = [
    {
      name: 'missing-input',
      source: () => ({
        ...cloneValue(legacy.bundle),
        records: legacy.bundle.records.filter(
          (row) => !(row.kind === recompKinds[1] && row.id === legacy.attempt.id),
        ),
      }),
    },
    {
      name: 'missing-response',
      source: () => ({
        ...cloneValue(legacy.bundle),
        records: legacy.bundle.records.filter(
          (row) => !(row.kind === recompKinds[2] && row.id === legacy.attempt.id),
        ),
      }),
    },
    {
      name: 'missing-attempt',
      source: () => ({
        ...cloneValue(legacy.bundle),
        records: legacy.bundle.records.filter(
          (row) => !(row.kind === recompKinds[0] && row.id === legacy.attempt.id),
        ),
      }),
    },
    {
      name: 'raw-body-tamper',
      source: () =>
        mutateRecord(legacy.bundle, recompKinds[2], legacy.attempt.id, (value) => {
          value.text += ' ';
        }),
    },
    {
      name: 'unknown',
      source: () =>
        mutateRecord(
          legacy.bundle,
          recompKinds[2],
          legacy.attempt.id,
          (value) => {
            value.outcome = 'unknown';
          },
          true,
        ),
    },
    {
      name: 'truncated',
      source: () =>
        mutateRecord(
          legacy.bundle,
          recompKinds[2],
          legacy.attempt.id,
          (value) => {
            value.outcome = 'known_length';
            value.stopReason = 'length';
          },
          true,
        ),
    },
    {
      name: 'non200',
      source: () =>
        mutateRecord(
          legacy.bundle,
          recompKinds[2],
          legacy.attempt.id,
          (value) => {
            value.httpStatus = 408;
            value.outcome = 'http_error';
          },
          true,
        ),
    },
    {
      name: 'foreign-input-scope',
      source: () =>
        mutateRecord(
          legacy.bundle,
          recompKinds[1],
          legacy.attempt.id,
          (value) => {
            value.sessionId = randomUUID();
          },
          true,
        ),
    },
  ];
  for (const scenario of cases)
    await t.test(scenario.name, async (subtest) => {
      const f = nativeRecoveryFixture(subtest, scenario.source());
      await assert.rejects(() => f.context().prepare(f.messages, model));
      assert.equal(f.requests.length, 0, scenario.name + ' must not become a POST/retry authority');
      assert.equal(f.store.list('conversation-work-recomposition').length, 0);
      f.unchanged();
    });
});

test('filled cache fields that contradict native complete evidence reject instead of silently rewriting the old attempt', async (t) => {
  const legacy = await legacyCompleteFixture(t);
  const cases: [string, (value: Value) => void][] = [
    [
      'outcome',
      (value) => {
        value.outcome = 'unknown';
      },
    ],
    [
      'text',
      (value) => {
        value.text = 'CONFLICTING_CACHED_REPLY';
      },
    ],
    [
      'textHash',
      (value) => {
        value.textHash = hash('wrong');
      },
    ],
    [
      'responseSHA',
      (value) => {
        value.responseArchiveSha256 = hash('wrong');
      },
    ],
    [
      'inputSHA',
      (value) => {
        value.inputArchiveSha256 = hash('wrong');
      },
    ],
    [
      'inputHash',
      (value) => {
        value.inputHash = hash('wrong');
      },
    ],
    [
      'totalChars',
      (value) => {
        value.totalChars = 1;
      },
    ],
    [
      'truncated',
      (value) => {
        value.truncated = true;
      },
    ],
  ];
  for (const [name, mutate] of cases)
    await t.test(name, async (subtest) => {
      const f = nativeRecoveryFixture(
        subtest,
        mutateRecord(legacy.bundle, recompKinds[0], legacy.attempt.id, mutate),
      );
      await assert.rejects(() => f.context().prepare(f.messages, model));
      assert.equal(f.requests.length, 0);
      assert.equal(f.store.list('conversation-work-recomposition').length, 0);
      f.unchanged();
    });
});

/** Produce the actual same-run sequence, through Pi and the native archives:
 * complete size overflow -> different Seed operation -> new normal summary. */
async function committedOverflowFixture(t: TestContext) {
  const original = syntheticRecords();
  const source = {
    ...original,
    records: original.records.filter(
      (row) =>
        !(
          row.id === original.failedAttemptId &&
          [
            'conversation-attempt',
            'conversation-summary-input',
            'conversation-summary-response',
          ].includes(row.kind)
        ),
    ),
  };
  const f = nativeRecoveryFixture(t, source);
  f.behavior('summary-overflow-once');
  await f.context().prepare(f.messages, model);
  const failed = f.store
    .list<Value>('conversation-attempt', f.scope.ownerId)
    .find((attempt) => attempt.runId === f.scope.runId && attempt.state === 'failed');
  assert(failed, 'The fixture must create a real same-run failure, not a fabricated recovery flag');
  assert.equal(failed.outcome, 'complete');
  assert.equal(failed.truncated, false);
  assert.deepEqual(
    f.requests.slice(0, 3).map((request) => request.stage),
    ['summary', 'recompose', 'summary'],
  );
  const oldInput = f.store.get<Value>('conversation-summary-input', failed.id, f.scope.ownerId)!;
  assert(f.requests.slice(1).every((request) => request.inputText !== oldInput.text));
  const derived = f.store.list<Value>('conversation-work-recomposition', f.scope.ownerId);
  assert.equal(derived.length, 1);
  assert.equal(derived[0].proof.witnessAttemptId, failed.id);
  const records = f.store.db
    .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
    .all() as unknown as Row[];
  f.unchanged();
  return {
    ...source,
    scope: { ...f.scope },
    records,
    failedAttemptId: failed.id as string,
    derivedId: derived[0].id as string,
    committedMemoryId: f.store
      .list<Value>('conversation-memory', f.scope.ownerId)
      .sort((a, b) => b.sourceIds.length - a.sourceIds.length)[0].id as string,
  };
}
function boundedClosureMessages(f: ReturnType<typeof nativeRecoveryFixture>) {
  // The second ordinary request needs no synthetic pressure. Sources and their
  // original text remain in the Session; only the current SDK head is small.
  return f.messages.map((message) =>
    message.role === 'system'
      ? { ...message, content: 'Same Goal, constraints and original effects remain unchanged.' }
      : message,
  ) as AgentMessage[];
}

test('a committed exact derived-to-summary memory closes its same-run complete overflow without replay, mutation or recovery markers, including after restart', async (t) => {
  const source = await committedOverflowFixture(t);
  const f = nativeRecoveryFixture(t, source, true);
  const beforeCount = f.store.db.prepare('SELECT COUNT(*) AS n FROM records').get();
  for (let restart = 0; restart < 2; restart++) {
    if (restart) f.restart();
    const projection = await f.context().prepare(boundedClosureMessages(f), model);
    assert(
      projection.some(
        (message) => message.role === 'assistant' && message.provider === 'lightmao-conversation',
      ),
    );
    assert.equal(f.requests.length, 0, 'Already committed coverage is local proof, not a new POST');
    assert.deepEqual(f.store.db.prepare('SELECT COUNT(*) AS n FROM records').get(), beforeCount);
    const failed = f.store.get<Value>(
      'conversation-attempt',
      source.failedAttemptId,
      f.scope.ownerId,
    )!;
    assert.equal(failed.state, 'failed');
    assert.equal(failed.outcome, 'complete');
    assert.equal(f.store.list('conversation-summary-recovery').length, 0);
    f.unchanged();
  }
});

test('committed-overflow closure rejects uncertain, uncovered, foreign or changed evidence before any provider request', async (t) => {
  const source = await committedOverflowFixture(t);
  const failedResponse = JSON.parse(
    source.records.find(
      (row) => row.kind === 'conversation-summary-response' && row.id === source.failedAttemptId,
    )!.data,
  );
  const successful = source.records
    .filter((row) => row.kind === 'conversation-attempt')
    .map((row) => JSON.parse(row.data))
    .find((attempt) => attempt.state === 'validated');
  assert(successful);
  const missing = (kind: string, id?: string) => ({
    ...cloneValue(source),
    records: source.records.filter((row) => !(row.kind === kind && (!id || row.id === id))),
  });
  const cases: [string, () => ReturnType<typeof realRecords>][] = [
    [
      'started',
      () =>
        mutateRecord(source, 'conversation-attempt', source.failedAttemptId, (v) => {
          v.state = 'started';
        }),
    ],
    [
      'unknown',
      () =>
        mutateRecord(source, 'conversation-attempt', source.failedAttemptId, (v) => {
          v.outcome = 'unknown';
        }),
    ],
    [
      'truncated-cache',
      () =>
        mutateRecord(source, 'conversation-attempt', source.failedAttemptId, (v) => {
          v.truncated = true;
        }),
    ],
    [
      'native-length',
      () =>
        mutateRecord(
          source,
          'conversation-summary-response',
          source.failedAttemptId,
          (v) => {
            v.stopReason = 'length';
          },
          true,
        ),
    ],
    [
      'native-non200',
      () =>
        mutateRecord(
          source,
          'conversation-summary-response',
          source.failedAttemptId,
          (v) => {
            v.httpStatus = 408;
          },
          true,
        ),
    ],
    [
      'native-body-tamper',
      () =>
        mutateRecord(source, 'conversation-summary-response', source.failedAttemptId, (v) => {
          v.text += ' ';
        }),
    ],
    [
      'native-missing-model',
      () =>
        mutateRecord(
          source,
          'conversation-summary-response',
          source.failedAttemptId,
          (v) => {
            delete v.modelId;
          },
          true,
        ),
    ],
    [
      'foreign-owner',
      () =>
        mutateRecord(
          source,
          'conversation-summary-input',
          source.failedAttemptId,
          (v) => {
            v.ownerId = randomUUID();
          },
          true,
        ),
    ],
    [
      'foreign-session',
      () =>
        mutateRecord(
          source,
          'conversation-summary-input',
          source.failedAttemptId,
          (v) => {
            v.sessionId = randomUUID();
          },
          true,
        ),
    ],
    [
      'foreign-project',
      () =>
        mutateRecord(
          source,
          'conversation-summary-input',
          source.failedAttemptId,
          (v) => {
            v.projectId = randomUUID();
          },
          true,
        ),
    ],
    [
      'foreign-goal',
      () =>
        mutateRecord(source, 'run', source.scope.runId, (v) => {
          v.goalId = randomUUID();
        }),
    ],
    [
      'changed-source',
      () =>
        mutateRecord(source, 'session', source.scope.sessionId, (v) => {
          v.messages[0].text += ' changed source';
        }),
    ],
    ['uncovered-memory', () => missing('conversation-memory', source.committedMemoryId)],
    ['missing-native-input', () => missing('conversation-summary-input', source.failedAttemptId)],
    [
      'missing-native-response',
      () => missing('conversation-summary-response', source.failedAttemptId),
    ],
    ['missing-derived', () => missing('conversation-work-recomposition', source.derivedId)],
    [
      'missing-committed-work',
      () =>
        missing(
          'conversation-work',
          JSON.parse(
            source.records.find(
              (row) =>
                row.kind === 'conversation-work' && JSON.parse(row.data).unitHashes.length > 8,
            )!.data,
          ).id,
        ),
    ],
    [
      'unvalidated-replacement',
      () =>
        mutateRecord(source, 'conversation-attempt', successful.id, (v) => {
          v.state = 'started';
        }),
    ],
    [
      'changed-replacement-source-hashes',
      () =>
        mutateRecord(
          source,
          'conversation-summary-input',
          successful.id,
          (v) => {
            v.lineage.newUnitHashes[0] = hash('foreign source');
          },
          true,
        ),
    ],
    [
      'changed-replacement-body',
      () =>
        mutateRecord(source, 'conversation-summary-response', successful.id, (v) => {
          v.text += ' tampered';
        }),
    ],
    [
      're-signed-memory-and-work-without-native-provenance',
      () => {
        const memory = JSON.parse(
          source.records.find(
            (row) => row.kind === 'conversation-memory' && row.id === source.committedMemoryId,
          )!.data,
        );
        const work = source.records.find(
          (row) =>
            row.kind === 'conversation-work' &&
            hash(JSON.parse(row.data).items) === hash(memory.items),
        )!;
        const change = (value: Value) => {
          value.items[0].text = 'Forged replacement goal despite valid local hashes.';
        };
        return mutateRecord(
          mutateRecord(source, 'conversation-memory', memory.id, change, true),
          'conversation-work',
          work.id,
          change,
          true,
        );
      },
    ],
  ];
  assert.equal(failedResponse.httpStatus, 200);
  for (const [name, build] of cases)
    await t.test(name, async (subtest) => {
      const f = nativeRecoveryFixture(subtest, build(), true);
      await assert.rejects(() => f.context().prepare(boundedClosureMessages(f), model));
      assert.equal(f.requests.length, 0, name + ' must not dispatch or reclassify the old request');
      f.unchanged();
    });
  await t.test('changed-physical-model', async (subtest) => {
    const f = nativeRecoveryFixture(subtest, source, true);
    await assert.rejects(() =>
      f.context().prepare(boundedClosureMessages(f), { ...model, modelId: 'doubao-seed-evolving' }),
    );
    assert.equal(f.requests.length, 0);
    f.unchanged();
  });
});
