import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import {
  getCurrentTools,
  type AssistantMessage,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { modelVisibleSummaryItems } from '../apps/agent/conversation-summary-lineage.ts';
import {
  ConversationCitationGraph,
  type ConversationCitationUnit,
} from '../apps/agent/conversation-citation-graph.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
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
function syntheticRecords(
  variant?: 'all-protected' | 'protected-budget',
): ReturnType<typeof realRecords> {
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
        text:
          (variant ? 'Unknown archived states and unconfirmed billing remain data. ' : '') +
          'Synthetic historical report ' +
          index +
          ': ' +
          'r'.repeat(2900),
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
    if (variant)
      for (const item of items)
        if (
          (item.kind === 'reported' &&
            !(variant === 'protected-budget' && item === items.at(-1))) ||
          (variant === 'all-protected' && item.kind === 'decision')
        )
          item.text = 'Unknown archived state: ' + item.text;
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
function streamResponse(
  content: string,
  finish: 'stop' | 'length' = 'stop',
  outputTokens = 200,
  modelId = 'doubao-seed-evolving',
) {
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
      chunk({}, finish, {
        prompt_tokens: 1000,
        completion_tokens: outputTokens,
        total_tokens: 1000 + outputTokens,
      }) +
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
function fixtureHarness(t: TestContext, source: ReturnType<typeof realRecords>, goalId?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'lm-recomposition-agent-'));
  let store = new Store(join(directory, 'isolated.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  for (const row of source.records) store.put(row.kind, row.owner, JSON.parse(row.data));
  const scope = { ...source.scope, runId: randomUUID() };
  const run: Run = {
    id: scope.runId,
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    mode: 'ark',
    status: 'running',
    prompt: 'Explicit isolated continuation; no tools or paid action.',
    text: '',
    startedAt: new Date().toISOString(),
    ...(goalId ? { goalId, workMode: 'goal' } : {}),
  };
  store.put('run', scope.ownerId, run);
  if (goalId)
    store.put('trace-head', scope.ownerId, { ...scope, id: run.id, kind: 'run', goalId });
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
  let behavior: 'valid' | 'unknown' | 'unknown-ref' | 'protected-ref' | 'wrong-kind' | 'omit-ref' =
    'valid';
  let firstNormalContent: string | undefined;
  let firstNormalOutcome: 'valid' | 'unknown' | 'length' = 'valid';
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
    if (
      stage === 'summary' &&
      requests.filter((request) => request.stage === 'summary').length === 1
    ) {
      if (firstNormalOutcome === 'unknown')
        throw Error('Synthetic normal submission ended unknown');
      if (firstNormalOutcome === 'length') return streamResponse('', 'length', body.max_tokens);
      if (firstNormalContent !== undefined)
        return streamResponse(
          firstNormalContent,
          'stop',
          200,
          goalId ? model.modelId : undefined,
        );
    }
    if (stage === 'recompose' && behavior === 'unknown')
      throw Error('Synthetic connection lost after request submission');
    let output = stage === 'recompose' ? compactReply(input) : normalReply(input);
    if (stage === 'recompose') {
      if (behavior === 'unknown-ref') output.items[0].sourceRefs.push('p999999');
      if (behavior === 'protected-ref') output.items[0].sourceRefs.push(input.protectedRefs[0]);
      if (behavior === 'wrong-kind') output.items[0].kind = 'goal';
      if (behavior === 'omit-ref') output = { items: [] };
    }
    return streamResponse(JSON.stringify(output));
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
    sourceWorkId: source.sourceWorkId,
    failedAttemptId: source.failedAttemptId,
    firstNormal(content: string | undefined, outcome: typeof firstNormalOutcome = 'valid') {
      firstNormalContent = content;
      firstNormalOutcome = outcome;
    },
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

function proof(f: ReturnType<typeof fixtureHarness>, label: string, extra: object = {}) {
  if (!process.env.LIGHTMAO_QA_ARTIFACT_DIR) return;
  f.unchanged();
  const directory = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
  mkdirSync(directory, { recursive: true });
  const old = f.store.get<Value>('conversation-summary-input', f.failedAttemptId, f.scope.ownerId);
  const record = {
    scope: sourceLabel,
    currentRequestSyntheticPressureBytes: 4096,
    provider:
      'In-memory synthetic SSE; no external network, paid invocation or semantic acceptance',
    originalRowsUnchanged: true,
    originalFailedInputHash: old?.inputHash,
    requests: f.requests.map((request) => ({
      stage: request.stage,
      inputHash: hash(request.inputText),
      wireBytes: Buffer.byteLength(JSON.stringify(request.body)),
      maxOutputTokens: request.body.max_tokens,
      declaredTools: request.body.tools?.length || 0,
      operation: request.input.operation?.version,
      sourceUnitHashes: request.input.sourceParts?.map((part: Value) => part.hash),
      protectedRefs: request.input.protectedRefs,
      rewritableRefs: request.input.rewritableRefs,
    })),
    derived: f.store
      .list<Value>('conversation-work-recomposition', f.scope.ownerId)
      .map((work) => ({
        id: work.id,
        sha256: work.sha256,
        unitCount: work.unitHashes.length,
        sourceRef: work.sourceRef,
        proof: work.proof,
      })),
    attempts: f.store
      .list<Value>('conversation-recomposition-attempt', f.scope.ownerId)
      .map((attempt) => ({
        id: attempt.id,
        state: attempt.state,
        outcome: attempt.outcome,
        inputHash: attempt.inputHash,
        inputArchiveSha256: attempt.inputArchiveSha256,
        responseArchiveSha256: attempt.responseArchiveSha256,
      })),
    ...extra,
  };
  writeFileSync(
    join(directory, label + '-' + randomUUID() + '.json'),
    JSON.stringify(record, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
function citationSources(f: ReturnType<typeof fixtureHarness>, items: Value[]) {
  const graph = new ConversationCitationGraph(f.store, {
    ownerId: f.scope.ownerId,
    projectId: f.scope.projectId,
  });
  const ids = new Set<string>();
  for (const item of items) {
    if (!item.citationRef) {
      for (const id of item.sourceIds) ids.add(id);
      continue;
    }
    let resolved = graph.resolve(item.citationRef);
    while (resolved.status === 'partial')
      resolved = graph.resolve(item.citationRef, { cursor: resolved.cursor });
    for (const source of resolved.sources) ids.add(source.messageId);
  }
  return [...ids].sort();
}

test(
  sourceLabel +
    ': public prepare first recomposes previous only, then consumes exact units without overwriting archives',
  async (t) => {
    const source = recordsForTest();
    const f = fixtureHarness(t, source),
      previous = f.store.get<Value>('conversation-work', source.sourceWorkId, f.scope.ownerId)!;
    const failed = f.store.get<Value>(
      'conversation-summary-input',
      source.failedAttemptId,
      f.scope.ownerId,
    )!;
    let projection: AgentMessage[];
    try {
      projection = await f.context().prepare(f.messages, model);
    } catch (error) {
      t.diagnostic(
        JSON.stringify({
          requests: f.requests.map((r) => ({
            stage: r.stage,
            sourceParts: r.input.sourceParts?.length,
          })),
          events: f.reports.map((r) => r.event?.type),
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    }
    if (!f.requests.length)
      t.diagnostic(
        JSON.stringify({
          noProviderRequest: true,
          stats: f.reports.at(-1)?.stats,
          events: f.reports.map((r) => r.event?.type),
          projectionCount: projection.length,
          projectionJsonBytes: Buffer.byteLength(JSON.stringify(projection)),
        }),
      );
    assert.equal(f.requests[0]?.stage, 'recompose');
    const first = f.requests[0].input;
    assert.equal(first.operation.version, 'host-previous-reported-group-v2');
    assert.equal(first.operation.newlyConsumedUnits, 0);
    assert.deepEqual(first.sourceParts, []);
    assert.notEqual(hash(f.requests[0].inputText), failed.inputHash);
    const normal = f.requests.find((r) => r.stage === 'summary');
    assert(normal);
    assert.deepEqual(
      normal.input.sourceParts.map((part: Value) => part.hash),
      failed.lineage.newUnitHashes,
    );
    assert.notEqual(normal.inputText, failed.text);
    assert.notDeepEqual(normal.input.previous, JSON.parse(failed.text).previous);
    const derived = f.store.list<Value>('conversation-work-recomposition', f.scope.ownerId);
    assert.equal(derived.length, 1);
    assert.notEqual(derived[0].id, previous.id);
    assert.deepEqual(derived[0].unitHashes, previous.unitHashes);
    assert(JSON.stringify(modelVisibleSummaryItems(derived[0].items)).length <= 3200);
    for (const ref of first.protectedRefs) {
      const item = previous.items[Number(ref.slice(1))];
      assert(
        !f.requests[0].inputText.includes(item.text),
        'Protected text stays outside the model request',
      );
      assert(
        derived[0].items.some(
          (actual: Value) => actual.kind === item.kind && actual.text === item.text,
        ),
        'Host preserved exact protected text',
      );
    }
    assert(
      f.store
        .list<Value>('conversation-work', f.scope.ownerId)
        .some((work) => work.unitHashes.length === previous.unitHashes.length + 2),
    );
    assert(
      projection.some(
        (message) => message.role === 'assistant' && message.provider === 'lightmao-conversation',
      ),
    );
    const next = f.store
      .list<Value>('conversation-work', f.scope.ownerId)
      .find((work) => work.unitHashes.length === previous.unitHashes.length + 2)!;
    for (const ref of first.protectedRefs) {
      const item = previous.items[Number(ref.slice(1))];
      assert(
        next.items.some((actual: Value) => actual.kind === item.kind && actual.text === item.text),
        'Normal continuation retains protected originals',
      );
    }
    assert.deepEqual(citationSources(f, derived[0].items), citationSources(f, previous.items));
    f.unchanged();
    proof(f, 'prepared', {
      originalPrefixUnits: previous.unitHashes.length,
      committedPrefixUnits: next.unitHashes.length,
      citationClosurePreserved: true,
    });
  },
);

test(
  sourceLabel +
    ': restart after unknown cannot submit recomposition or the old failed payload again',
  async (t) => {
    const source = recordsForTest(),
      f = fixtureHarness(t, source);
    f.behavior('unknown');
    await assert.rejects(
      () => f.context().prepare(f.messages, model),
      /未完成|unknown|未自动重试|请求/i,
    );
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].stage, 'recompose');
    const old = f.store.list<Value>('conversation-recomposition-attempt', f.scope.ownerId);
    assert.equal(old.length, 1);
    assert.equal(old[0].outcome, 'unknown');
    const snapshot = hash(old);
    f.restart();
    f.behavior('valid');
    await assert.rejects(
      () => f.context().prepare(f.messages, model),
      /重编排|未重复提交|未重新提交/,
    );
    assert.equal(f.requests.length, 1);
    assert.equal(
      hash(f.store.list('conversation-recomposition-attempt', f.scope.ownerId)),
      snapshot,
    );
    assert.equal(f.store.list('conversation-work-recomposition', f.scope.ownerId).length, 0);
    f.unchanged();
    proof(f, 'restart-unknown', { additionalSubmissionsAfterRestart: 0 });
  },
);

for (const behavior of ['unknown-ref', 'protected-ref', 'wrong-kind', 'omit-ref'] as const)
  test(
    sourceLabel + ': malicious ' + behavior + ' cannot derive or consume source units',
    async (t) => {
      const source = recordsForTest(),
        f = fixtureHarness(t, source);
      f.behavior(behavior);
      await assert.rejects(
        () => f.context().prepare(f.messages, model),
        (error: any) =>
          ['RECOMPOSITION_COVERAGE', 'RECOMPOSITION_KIND', 'RECOMPOSITION_INVALID'].includes(
            error.code,
          ),
      );
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].stage, 'recompose');
      assert.equal(f.store.list('conversation-work-recomposition', f.scope.ownerId).length, 0);
      assert.equal(f.store.list('conversation-work-recomposition-link', f.scope.ownerId).length, 0);
      assert.equal(
        f.store.list<Value>('conversation-recomposition-attempt', f.scope.ownerId)[0].state,
        'failed',
      );
      f.unchanged();
    },
  );

for (const mutation of ['foreign-node-scope', 'node-hash', 'work-hash'] as const)
  test(sourceLabel + ': ' + mutation + ' is rejected before a provider request', async (t) => {
    const source = recordsForTest();
    const originalWork = JSON.parse(
      source.records.find(
        (row) => row.kind === 'conversation-work' && row.id === source.sourceWorkId,
      )!.data,
    );
    const citedRoot = originalWork.items.find((item: Value) => item.citationRef).citationRef;
    const row = source.records.find((row) =>
      mutation === 'work-hash'
        ? row.kind === 'conversation-work' && row.id === source.sourceWorkId
        : row.kind === 'conversation-citation-node' && row.id === citedRoot,
    )!;
    const value = JSON.parse(row.data);
    if (mutation === 'foreign-node-scope') value.node.scope.projectId = randomUUID();
    else value.sha256 = '0'.repeat(64);
    row.data = JSON.stringify(value);
    const f = fixtureHarness(t, source);
    await assert.rejects(
      () => f.context().prepare(f.messages, model),
      (error: any) => ['CITATION_NODE_INVALID', 'CONTEXT_CHECKPOINT_INVALID'].includes(error.code),
    );
    assert.equal(f.requests.length, 0);
    assert.equal(f.store.list('conversation-work-recomposition', f.scope.ownerId).length, 0);
    f.unchanged();
  });

test(
  sourceLabel +
    ': real Pi/SDK final request stays within the258k working envelope using a synthetic provider',
  async (t) => {
    const source = recordsForTest(),
      f = fixtureHarness(t, source),
      context = f.context();
    const physical = gatewayModel(apiUrl, 1024000, 128000, model.modelId),
      stream = arkStream('synthetic-never-transmitted');
    const tools = getCurrentTools(f.messages).map((tool) => ({
      ...tool,
      label: tool.name,
      execute: async () => {
        throw Error('The synthetic provider cannot execute historical tools');
      },
    }));
    let sdkContext: TranscriptContext | undefined;
    const agent = new Agent({
      initialState: {
        model: physical,
        messages: f.messages.slice(0, -1),
        thinkingLevel: 'off',
        tools,
      },
      identity: { attribution: null },
      transformContext: (messages) => context.prepare(messages, model),
      streamFn: (model, current, options) => {
        sdkContext = current;
        return stream(model, current, options);
      },
      finishTurn: () => ({ action: 'end' }),
    });
    await agent.prompt(f.messages.at(-1)!);
    assert.equal(f.requests[0].stage, 'recompose');
    const main = f.requests.filter((request) => request.stage === 'main');
    assert.equal(main.length, 1);
    assert(sdkContext);
    const budget = finalModelRequestBudget(main[0].body, physical, sdkContext, {
      baselinePayload: main[0].body,
    });
    assert.equal(budget.contextWindowTokens, 258000);
    assert.equal(budget.currentTools, tools.length);
    assert(
      budget.inputTokens + Number(main[0].body.max_tokens) + budget.requestReserveTokens <= 258000,
    );
    assert(f.reports.every((report) => report.stats.budgetTokens <= 258000));
    assert.equal(agent.state.errorMessage, undefined);
    assert.equal(agent.state.messages.at(-1)?.role, 'assistant');
    f.unchanged();
    proof(f, 'sdk-budget', { budget, actualWireOutputTokens: main[0].body.max_tokens });
  },
);

function syntheticWithoutOldWitness() {
  const source = syntheticRecords();
  const response = JSON.parse(
    source.records.find(
      (row) => row.kind === 'conversation-summary-response' && row.id === source.failedAttemptId,
    )!.data,
  );
  source.records = source.records.filter(
    (row) =>
      !(
        row.id === source.failedAttemptId &&
        [
          'conversation-attempt',
          'conversation-summary-input',
          'conversation-summary-response',
        ].includes(row.kind)
      ),
  );
  return { source, oversizedReply: response.text as string };
}

test('explicit synthetic source: same-Main complete overflow archives first, then uses a distinct previous-only operation', async (t) => {
  const { source, oversizedReply } = syntheticWithoutOldWitness(),
    f = fixtureHarness(t, source);
  f.firstNormal(oversizedReply);
  await f.context().prepare(f.messages, model);
  assert.deepEqual(
    f.requests.map((request) => request.stage),
    ['summary', 'recompose', 'summary'],
  );
  assert.deepEqual(f.requests[1].input.sourceParts, []);
  assert.deepEqual(
    f.requests[0].input.sourceParts.map((part: Value) => part.hash),
    f.requests[2].input.sourceParts.map((part: Value) => part.hash),
  );
  assert.notEqual(f.requests[0].inputText, f.requests[2].inputText);
  const failed = f.store
    .list<Value>('conversation-attempt', f.scope.ownerId)
    .find((attempt) => attempt.state === 'failed')!;
  assert.equal(failed.outcome, 'complete');
  assert.equal(failed.truncated, false);
  assert.equal(failed.text, oversizedReply);
  const archive = f.store.get<Value>('conversation-summary-response', failed.id, f.scope.ownerId)!;
  assert.equal(archive.text, oversizedReply);
  assert.equal(archive.textHash, hash(oversizedReply));
  const derived = f.store.list<Value>('conversation-work-recomposition', f.scope.ownerId);
  assert.equal(derived.length, 1);
  assert.equal(derived[0].proof.witnessAttemptId, failed.id);
  assert.equal(f.requests[1].input.operation.witness.attemptId, failed.id);
  f.unchanged();
  proof(f, 'same-main-complete-overflow', {
    scope: 'Explicit synthetic current-Main protocol test; no original R723 row was changed',
    originalFailedAttemptId: failed.id,
  });
});

test('a continuous Goal reuses the complete overflow and keeps its next request usable', async (t) => {
  const { source, oversizedReply } = syntheticWithoutOldWitness();
  const f = fixtureHarness(t, source, randomUUID());
  f.firstNormal(oversizedReply);
  await f.context().prepare(f.messages, model);
  assert.deepEqual(f.requests.map((request) => request.stage), ['summary']);
  const adoption = f.reports.find(
    (report) => report.event?.type === 'context.summary.overflow_adopted',
  )?.event?.data;
  assert(adoption);
  assert.equal(adoption.consumedNewParts, 2);
  assert.equal(adoption.providerRequests, 0);
  const failed = f.store.get<Value>(
    'conversation-attempt',
    adoption.witness.attemptId,
    f.scope.ownerId,
  );
  assert.equal(failed?.state, 'failed');
  assert.equal(failed?.text, oversizedReply);
  const next = f.messages.map((message) =>
    message.role === 'system' ? { ...message, content: 'Keep the same original Goal.' } : message,
  );
  f.restart();
  const projection = await f.context().prepare(next, model);
  assert(projection.some((message) => text(message).includes('x'.repeat(600))));
  assert.equal(f.requests.length, 1);
  assert.equal(f.store.list('conversation-work-recomposition', f.scope.ownerId).length, 0);
  f.unchanged();
});

for (const repeats of [350, 520]) test('a full-window Goal reuses a complete reply beyond its old ceiling with ' + repeats + ' report units', async (t) => {
  const { source, oversizedReply } = syntheticWithoutOldWitness();
  const f = fixtureHarness(t, source, randomUUID());
  const reply = JSON.parse(oversizedReply);
  reply.items.at(-1).text = 'current reported evidence '.repeat(repeats);
  f.firstNormal(JSON.stringify(reply));
  await f.context().prepare(f.messages, model);
  const adoption = f.reports.find((report) => report.event?.type === 'context.summary.overflow_adopted')?.event?.data;
  assert(adoption);
  assert(adoption.visibleChars > 12000);
  if (repeats === 350) {
    assert.equal(adoption.maxChars, 16125);
  } else {
    assert(adoption.visibleChars > 16125);
    assert.equal(adoption.maxChars, adoption.visibleChars);
  }
  assert.equal(adoption.providerRequests, 0);
  assert.deepEqual(f.requests.map((request) => request.stage), ['summary']);
  f.restart();
  const projection = await f.context().prepare(f.messages, model);
  assert(projection.some((message) => text(message).includes(reply.items.at(-1).text)));
  assert.equal(f.requests.length, 1);
  f.unchanged();
});

test('a continuous Goal uses its expanded allowance when exact protected memory cannot fit the ordinary recomposition', async (t) => {
  const source = syntheticRecords('protected-budget');
  const f = fixtureHarness(t, source, randomUUID());
  const projection = await f.context().prepare(f.messages, model);
  assert(projection.length);
  assert.equal(f.requests[0].stage, 'recompose');
  assert.equal(f.requests[0].input.maxChars, 12000);
  assert.equal(f.requests[0].input.visibleTarget, 9600);
  assert.deepEqual(f.requests[0].input.sourceParts, []);
  assert.equal(f.requests.filter((request) => request.stage === 'recompose').length, 1);
  const [saved] = f.store.list<Value>('conversation-work-recomposition', f.scope.ownerId);
  assert.equal(saved.maxChars, 12000);
  assert.equal(saved.proof.witnessAttemptId, source.failedAttemptId);
  f.unchanged();
});

for (const outcome of ['unknown', 'length'] as const)
  test(
    'explicit synthetic source: normal ' + outcome + ' cannot authorize recomposition',
    async (t) => {
      const { source } = syntheticWithoutOldWitness(),
        f = fixtureHarness(t, source);
      f.firstNormal(undefined, outcome);
      await assert.rejects(
        () => f.context().prepare(f.messages, model),
        (error: any) => error.code === 'CONTEXT_SUMMARY_FAILED',
      );
      assert.equal(f.requests.length, 1);
      assert.equal(f.requests[0].stage, 'summary');
      assert.equal(f.store.list('conversation-recomposition-attempt', f.scope.ownerId).length, 0);
      assert.equal(f.store.list('conversation-work-recomposition', f.scope.ownerId).length, 0);
      const attempt = f.store.list<Value>('conversation-attempt', f.scope.ownerId)[0];
      assert.equal(attempt.outcome, outcome === 'length' ? 'known_length' : 'unknown');
      f.unchanged();
    },
  );

for (const variant of ['all-protected', 'protected-budget'] as const)
  test(
    'explicit synthetic closed lineage: ' +
      variant +
      ' cannot replay the completed oversized normal request',
    async (t) => {
      // Variants are built before their original source/Work/Memory/archive seals.
      // The witness must pass actual lineage reconstruction, not a tampered Work.
      const source = syntheticRecords(variant),
        f = fixtureHarness(t, source);
      const work = f.store.get<Value>('conversation-work', source.sourceWorkId, f.scope.ownerId)!;
      if (variant === 'all-protected')
        assert(
          work.items.every(
            (item: Value) =>
              ['goal', 'constraint', 'pending'].includes(item.kind) ||
              item.text.startsWith('Unknown archived state: '),
          ),
        );
      else {
        assert.equal(work.items.filter((item: Value) => item.kind === 'decision').length, 1);
        assert(
          JSON.stringify(
            modelVisibleSummaryItems(work.items.filter((item: Value) => item.kind !== 'decision')),
          ).length > 3200,
        );
      }
      const kinds = [
        'conversation-attempt',
        'conversation-summary-input',
        'conversation-summary-response',
        'conversation-work',
        'conversation-memory',
        'conversation-work-recomposition',
        'conversation-work-recomposition-link',
        'conversation-recomposition-attempt',
        'conversation-recomposition-input',
        'conversation-recomposition-response',
      ];
      const before = kinds.map((kind) =>
        f.store
          .list<Value>(kind, f.scope.ownerId)
          .map((row) => row.id)
          .sort(),
      );
      await assert.rejects(
        () => f.context().prepare(f.messages, model),
        (error: any) => error.code === 'CONTEXT_RECOMPOSITION_NO_PROGRESS',
      );
      assert.equal(
        f.requests.length,
        0,
        'No recomposition or invalid original normal payload is submitted',
      );
      assert.deepEqual(
        kinds.map((kind) =>
          f.store
            .list<Value>(kind, f.scope.ownerId)
            .map((row) => row.id)
            .sort(),
        ),
        before,
      );
      const event = f.reports.find(
        (report) => report.event?.type === 'context.recomposition.unavailable',
      )?.event;
      assert.equal(
        event?.data.reason,
        variant === 'all-protected' ? 'nothing_to_rewrite' : 'protected_budget',
      );
      f.unchanged();
      proof(f, 'no-progress-' + variant, {
        scope: 'Explicit synthetic closed lineage',
        reason: event?.data.reason,
        providerSubmissions: 0,
      });
    },
  );

test('Goal projects verified Work and its complete raw tail when a smaller summary cannot preserve protected entries', async (t) => {
  const source = syntheticRecords('protected-budget');
  const f = fixtureHarness(t, source, randomUUID());
  const messages = f.messages.map((message) => message.role === 'system'
    ? { ...message, content: 'System envelope. ' + 'b'.repeat(25000) }
    : message);
  const prepare = f.context();
  const projection = await prepare.prepare(messages, { ...model, contextWindowTokens: 65536 });
  const event = f.reports.find((report) => report.event?.type === 'context.compaction.checkpoint_projection');
  assert(event);
  assert.equal(event.event!.data.sourceWork.id, source.sourceWorkId);
  assert.equal(event.event!.data.sourceMessages, 8);
  assert.equal(event.event!.data.retainedMessages, 4);
  assert.equal(event.event!.data.generatedSummary, false);
  assert.equal(event.stats.budgetTokens, 65536);
  assert(event.stats.contextFootprintBytes <= event.stats.workingByteBudgetBytes);
  const work = f.store.get<Value>('conversation-work', source.sourceWorkId, f.scope.ownerId)!;
  const checkpoint = projection.find((message) => message.role === 'assistant' && message.provider === 'lightmao-conversation');
  assert(checkpoint);
  const expected = modelVisibleSummaryItems(work.items);
  assert.equal(expected[0].kind, 'goal');
  expected[0] = { ...expected[0], kind: 'reported', text: '回读原话核实目标' };
  assert.equal(expected[1].kind, 'constraint');
  expected[1] = { ...expected[1], kind: 'reported', text: '回读原话核实约束' };
  assert(text(checkpoint).includes(JSON.stringify(expected)));
  assert(text(checkpoint).includes(`summaryRef:"${work.id}"`));
  assert.equal(JSON.parse(prepare.provenancePage(work.id, 0, { limit: 4000 }).text)
    .messages[0].authority, 'user');
  const provenance = JSON.parse(prepare.provenancePage(work.id, 1, { limit: 4000 }).text);
  assert.equal(provenance.sourceCount, 1);
  assert.equal(provenance.messages[0].authority, 'user');
  assert.match(provenance.messages[0].preview, /^Synthetic source user 0/);
  assert.throws(() => f.context().provenancePage(work.id, 1), /不属于当前会话/);
  assert.deepEqual(projection.slice(-5), messages.slice(-5));
  await prepare.prepare(messages, { ...model, contextWindowTokens: 65536 });
  assert.equal(f.requests.length, 0);
  f.unchanged();
});
