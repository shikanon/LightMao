import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import {
  ConversationContext,
  CONTEXT_POLICY,
  summaryRequestPolicy,
} from '../apps/agent/conversation-context.ts';
import { seedConversation } from './fixtures/conversation.ts';

async function fixture(t: TestContext, window = 65536) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-summary-policy-'));
  const store = new Store(join(dir, 'fixture.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const owner = randomUUID(),
    project = randomUUID(),
    session = randomUUID();
  const at = new Date().toISOString();
  store.put<Session>('session', owner, {
    id: session,
    projectId: project,
    title: 'Summary policy fixture',
    messages: [],
    transcript: [],
    status: 'completed',
    createdAt: at,
    updatedAt: at,
  });
  seedConversation(
    store,
    owner,
    session,
    window === 16384 ? 8 : 18,
    window === 16384 ? 1600 : 3000,
    'RAW_UNKNOWN_JOB_KEEP_ORIGINAL_ID',
  );
  const original = store.db
    .prepare("SELECT data FROM records WHERE kind='session' AND id=?")
    .get(session);
  const sessions = new SessionService({
    store,
    key: Buffer.alloc(32, 1),
    normalize: (messages) => messages,
    checkRef: () => {
      throw Error('No tools in fixture');
    },
  });
  const requests: { body: any; input: any }[] = [];
  let lengthAt = 0;
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const user = body.messages.findLast((m: { role: string }) => m.role === 'user');
    const text =
      typeof user.content === 'string'
        ? user.content
        : user.content.find((p: { type: string }) => p.type === 'text').text;
    const input = JSON.parse(text);
    requests.push({ body, input });
    const knownLength = requests.length === lengthAt;
    const source =
      input.sourceParts.find((p: { role: string }) => p.role === 'user') || input.sourceParts[0];
    const output = input.previous.length
      ? {
          items: input.previous.map((p: { kind: string; text: string; sourceRef: string }) => ({
            kind: p.kind,
            text: p.text,
            sourceRefs: [p.sourceRef],
          })),
        }
      : {
          items: [
            {
              kind: source.role === 'user' ? 'constraint' : 'reported',
              text: '保留原目标与未知外部任务ID；原文仍可回读。',
              sourceRefs: [source.sourceRef],
            },
          ],
        };
    const content = knownLength ? '' : JSON.stringify(output);
    const chunk = (delta: object, finish: string | null, usage?: object) =>
      'data: ' +
      JSON.stringify({
        id: 'summary-policy-fixture',
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      }) +
      '\n\n';
    return new Response(
      chunk({ role: 'assistant', content }, null) +
        chunk({}, knownLength ? 'length' : 'stop', {
          prompt_tokens: 1000,
          completion_tokens: knownLength ? body.max_tokens : 100,
          total_tokens: 1000 + (knownLength ? body.max_tokens : 100),
        }) +
        'data: [DONE]\n\n',
      {
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'summary-policy-request' },
      },
    );
  });
  const context = (runId = randomUUID()) => {
    store.put<Run>('run', owner, {
      id: runId,
      projectId: project,
      sessionId: session,
      prompt: 'New work',
      mode: 'ark',
      status: 'running',
      text: '',
      startedAt: at,
      toolCount: 0,
      toolErrorCount: 0,
    });
    const current = store.get<Session>('session', session, owner)!;
    const messages: AgentMessage[] = [
      {
        role: 'system',
        content: 'Keep original Goal, raw archive and unknown jobs.',
        timestamp: Date.now(),
      },
      ...(current.transcript as AgentMessage[]),
      {
        role: 'user',
        content: 'Continue new independent work.',
        timestamp: Date.now(),
        lightmaoRunId: runId,
      } as AgentMessage,
    ];
    const c = new ConversationContext({
      store,
      sessions,
      scope: { ownerId: owner, projectId: project, sessionId: session, runId },
      apiUrl: 'http://127.0.0.1:1',
      token: 'never-sent',
      mode: 'ark',
      continuous: true,
      signal: new AbortController().signal,
      report: (stats) => {
        const r = store.get<Run>('run', runId, owner)!;
        store.put('run', owner, { ...r, historyContext: stats });
      },
    });
    return { context: c, messages, runId };
  };
  return {
    store,
    owner,
    project,
    session,
    original,
    requests,
    context,
    model: {
      modelId: 'deepseek-v4-1-flash-261017',
      contextWindowTokens: window,
      maxOutputTokens: window === 16384 ? 4096 : 8192,
    },
    lengthAt: (n: number) => {
      lengthAt = n;
    },
  };
}

test('summary output/deadline are versioned per request while legacy4096 policy and unit identity remain unchanged', () => {
  assert.equal(CONTEXT_POLICY.output, 4096);
  assert.equal(CONTEXT_POLICY.summaryTimeoutMs, 45000);
  for (const window of [16384, 32768, 64000])
    assert.deepEqual(summaryRequestPolicy(window), {
      version: 2,
      contextPolicy: 'working-context-258k-v2',
      contextWindowTokens: window,
      maxOutputTokens: 4096,
      activeTimeoutMs: 45000,
    });
  for (const window of [65536, 128000, 258000])
    assert.equal(summaryRequestPolicy(window).maxOutputTokens, 8192);
  assert.equal(summaryRequestPolicy(258000).activeTimeoutMs, 180000);
});

test('actual Pi summary uses8192/180s active policy, exact v2 archives and4000-byte original units without enlarging visible memory', async (t) => {
  const f = await fixture(t);
  const run = f.context();
  const projection = await run.context.prepare(run.messages, f.model);
  assert(f.requests.length > 0);
  assert(projection.some((m) => m.role === 'assistant' && m.provider === 'lightmao-conversation'));
  for (const { body, input } of f.requests) {
    assert.equal(body.max_tokens, 8192);
    assert.equal(input.maxChars, 4000);
    assert(
      body.messages.some(
        (m: { content: unknown }) =>
          typeof m.content === 'string' && m.content.includes('不能保留previous全部条目再逐条追加'),
      ),
    );
    assert(
      body.messages.some(
        (m: { content: unknown }) => typeof m.content === 'string' && m.content.includes('60%–65%'),
      ),
    );
  }
  const archives = f.store.list<any>('conversation-summary-input', f.owner);
  assert.equal(archives.length, f.requests.length);
  for (const a of archives) {
    assert.equal(a.version, 2);
    assert.equal(a.contextPolicy, 'working-context-258k-v2');
    assert.equal(a.contextWindowTokens, 65536);
    assert.equal(a.maxOutputTokens, 8192);
    assert.equal(a.activeTimeoutMs, 180000);
    assert.equal(a.lineage.byteLimit, 4000);
  }
  assert.deepEqual(
    f.store.db.prepare("SELECT data FROM records WHERE kind='session' AND id=?").get(f.session),
    f.original,
  );
});

test('actual16k summaries retain4096/45s and original1877-byte unit identity', async (t) => {
  const f = await fixture(t, 16384);
  const run = f.context();
  await run.context.prepare(run.messages, f.model);
  assert(f.requests.length > 0);
  for (const a of f.store.list<any>('conversation-summary-input', f.owner)) {
    assert.equal(a.maxOutputTokens, 4096);
    assert.equal(a.activeTimeoutMs, 45000);
    assert.equal(a.lineage.byteLimit, 1877);
  }
});

test('v2 known-length keeps its raw receipt/committed prefix and a new round adapts a smaller batch without resending the old input', async (t) => {
  const f = await fixture(t);
  f.lengthAt(2);
  const first = f.context();
  await assert.rejects(first.context.prepare(first.messages, f.model), /本次上限/);
  const attempts = f.store.list<any>('conversation-attempt', f.owner);
  const old = attempts.find((a) => a.outcome === 'known_length');
  assert(old);
  const originalInput = f.store.get<any>('conversation-summary-input', old.id, f.owner);
  const originalResponse = f.store.get<any>('conversation-summary-response', old.id, f.owner);
  assert.equal(originalInput.maxOutputTokens, 8192);
  assert.equal(originalResponse.usage.output, 8192);
  const works = f.store.list<any>('conversation-work', f.owner);
  assert(works.length > 0);
  const prefix = works.at(-1).unitHashes;
  const r = f.store.get<Run>('run', first.runId, f.owner)!;
  f.store.put('run', f.owner, { ...r, status: 'failed', endedAt: new Date().toISOString() });
  f.lengthAt(0);
  const next = f.context();
  await next.context.prepare(next.messages, f.model);
  assert.deepEqual(f.store.get('conversation-summary-input', old.id, f.owner), originalInput);
  assert.deepEqual(f.store.get('conversation-summary-response', old.id, f.owner), originalResponse);
  assert.deepEqual(f.store.get('conversation-attempt', old.id, f.owner), old);
  const adapted = f.store
    .list<any>('conversation-summary-input', f.owner)
    .filter((a) => a.runId === next.runId);
  assert(adapted.some((a) => a.lineage.adaptedFrom?.attemptId === old.id));
  assert(adapted.every((a) => a.inputHash !== old.inputHash));
  assert.deepEqual(
    f.store.list<any>('conversation-work', f.owner).at(-1).unitHashes.slice(0, prefix.length),
    prefix,
  );
});

test('an older4096-output committed Work prefix remains byte-exact when a new round uses8192 without changing4000-byte units', async (t) => {
  const f = await fixture(t, 64000);
  f.lengthAt(2);
  const first = f.context();
  await assert.rejects(first.context.prepare(first.messages, f.model), /本次上限/);
  const old = f.store
    .list<any>('conversation-attempt', f.owner)
    .find((a) => a.outcome === 'known_length');
  const input = f.store.get<any>('conversation-summary-input', old.id, f.owner);
  assert.equal(input.maxOutputTokens, 4096);
  assert.equal(input.lineage.byteLimit, 4000);
  const previous = f.store.list<any>('conversation-work', f.owner).at(-1);
  const oldWork = JSON.stringify(previous);
  const run = f.store.get<Run>('run', first.runId, f.owner)!;
  f.store.put('run', f.owner, { ...run, status: 'failed', endedAt: new Date().toISOString() });
  f.lengthAt(0);
  const next = f.context();
  await next.context.prepare(next.messages, { ...f.model, contextWindowTokens: 65536 });
  assert.equal(JSON.stringify(f.store.get('conversation-work', previous.id, f.owner)), oldWork);
  const newArchives = f.store
    .list<any>('conversation-summary-input', f.owner)
    .filter((a) => a.runId === next.runId);
  assert(
    newArchives.length > 0 &&
      newArchives.every((a) => a.maxOutputTokens === 8192 && a.lineage.byteLimit === 4000),
  );
  assert.deepEqual(
    f.store
      .list<any>('conversation-work', f.owner)
      .at(-1)
      .unitHashes.slice(0, previous.unitHashes.length),
    previous.unitHashes,
  );
});
