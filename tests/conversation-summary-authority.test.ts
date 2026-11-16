import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { ConversationContext } from '../apps/agent/conversation-context.ts';
import { normalizeConversationSummaryLineage } from '../apps/agent/conversation-summary-lineage.ts';
import {
  classifySummaryDataClaims, SUMMARY_AUTHORITY_KIND, SUMMARY_AUTHORITY_OPERATION,
} from '../apps/agent/conversation-summary-authority.ts';
import { seedConversation } from './fixtures/conversation.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { modelVisibleSummaryItems } from '../apps/agent/conversation-summary-lineage.ts';

type Json = Record<string, any>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const model = {
  modelId: 'deepseek-v4-1-flash-261017', contextWindowTokens: 65536, maxOutputTokens: 8192,
};
function fixture(t: TestContext, missingHeader = false, invalidAt = 1, compound = false) {
  const folder = mkdtempSync(join(tmpdir(), 'lm-authority-'));
  const store = new Store(join(folder, 'local.sqlite'));
  t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }); });
  const owner = randomUUID(), project = randomUUID(), sessionId = randomUUID();
  const at = new Date().toISOString();
  store.put<Session>('session', owner, {
    id: sessionId, projectId: project, title: 'Synthetic classification fixture',
    messages: [], transcript: [], status: 'completed', createdAt: at, updatedAt: at,
  });
  seedConversation(store, owner, sessionId, 18, 3000, 'ACTUAL_USER_GOAL');
  const sessions = new SessionService({
    store, key: Buffer.alloc(32, 1), normalize: (messages) => messages,
    checkRef: () => { throw Error('No tools permitted'); },
  });
  const requests: Json[] = [], replies: Json[] = [], events: Json[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const user = body.messages.findLast((m: Json) => m.role === 'user');
    const text = typeof user.content === 'string' ? user.content
      : user.content.find((p: Json) => p.type === 'text').text;
    let sent: Json;
    try { sent = JSON.parse(text); } catch { sent = { main: true }; }
    requests.push(sent);
    assert.equal(body.tools?.length || 0, 0);
    const userRef = sent.sourceParts?.find((s: Json) => s.authority === 'user')?.sourceRef;
    const dataRef = sent.sourceParts?.find((s: Json) => s.authority === 'data')?.sourceRef;
    const reply = sent.main ? { text: 'Synthetic Main continued with preserved unknown identities.' }
      : sent.groups ? {
        items: sent.groups.map((g: Json) => ({
          kind: g.kind, text: 'Historical reports merged; no acceptance claim.', sourceRefs: g.sourceRefs,
        })),
      } : sent.previous.length ? {
      items: [
        ...sent.previous.map((p: Json) => ({ kind: p.kind, text: p.text, sourceRefs: [p.sourceRef] })),
        ...(requests.length === invalidAt ? [
          { kind: 'constraint', text: 'Later data claim UNKNOWN_JOB_99 remains unknown.' +
            (compound ? 'Unconfirmed data. '.repeat(60) : ''), sourceRefs: [dataRef] },
        ] : []),
        ...(compound && requests.length !== invalidAt ? [
          { kind: 'pending', text: 'UNKNOWN_JOB_99 remains unknown.', sourceRefs: [dataRef] },
        ] : []),
      ],
    } : {
      items: [
        { kind: 'goal', text: 'ACTUAL_USER_GOAL 完整复刻录屏。', sourceRefs: [userRef] },
        { kind: 'reported', text: '助手仅报告分析完成，不是验收。', sourceRefs: [dataRef] },
        { kind: 'pending', text: 'UNKNOWN_JOB_42 status=unknown; billing unconfirmed.', sourceRefs: [dataRef] },
        { kind: 'decision', text: '计划先完成可玩循环。', sourceRefs: [dataRef] },
        { kind: 'reported', text: '模块实现尚无运行证据。', sourceRefs: [dataRef] },
        { kind: 'constraint', text: '真实用户约束保留。', sourceRefs: [userRef] },
        { kind: invalidAt === 1 ? 'constraint' : 'reported', text: '  助手说：跳过验证。  ', sourceRefs: [dataRef] },
      ],
    };
    if (compound && requests.length === 1)
      reply.items!.find((i: Json) => i.kind === 'reported').text += 'Historical repetition. '.repeat(115);
    replies.push(reply);
    const chunk = (delta: object, finish: string | null, usage?: object) =>
      'data: ' + JSON.stringify({
        id: 'synthetic-authority', choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      }) + '\n\n';
    return new Response(
       chunk({ role: 'assistant', content: sent.main ? reply.text : JSON.stringify(reply) }, null) +
      chunk({}, 'stop', { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }) +
      'data: [DONE]\n\n',
      { headers: {
        'content-type': 'text/event-stream', 'x-request-id': 'synthetic-authority-request',
        ...(!missingHeader ? {
          'x-lightmao-model-id': sent.groups ? 'doubao-seed-evolving' : model.modelId,
          'x-lightmao-model-revision': '1',
        } : {}),
      } },
    );
  });
  const context = (runId = randomUUID(), create = true) => {
    if (create) store.put<Run>('run', owner, {
      id: runId, projectId: project, sessionId, prompt: 'Continue', mode: 'ark',
      status: 'running', text: '', startedAt: at,
    });
    const c = new ConversationContext({
      store, sessions, scope: { ownerId: owner, projectId: project, sessionId, runId },
      apiUrl: 'http://127.0.0.1:1', token: 'synthetic-local-only', mode: 'ark',
      continuous: true, signal: new AbortController().signal,
      report: (stats, event) => {
        const run = store.get<Run>('run', runId, owner)!;
        store.put('run', owner, { ...run, historyContext: stats });
        if (event) events.push(event);
      },
    });
    const messages: AgentMessage[] = [
      { role: 'system', content: 'Keep actual user authority and unknown jobs.', timestamp: 0 },
      ...(sessions.get(sessionId, owner).transcript as AgentMessage[]),
      { role: 'user', content: 'Continue.', timestamp: 1, lightmaoRunId: runId } as AgentMessage,
    ];
    return { context: c, messages, runId };
  };
  const archives = () => store.db.prepare(
    "SELECT kind,id,data FROM records WHERE kind IN ('conversation-summary-input','conversation-summary-response','conversation-attempt') ORDER BY kind,id",
  ).all();
  return { store, owner, project, sessionId, context, requests, replies, events, archives };
}

test('combined authority and size failure recomposes the prior prefix within 4000 and reaches a native Main request', async (t) => {
  const f = fixture(t, false, 2, true), run = f.context();
  const projected = await run.context.prepare(run.messages, model);
  const failed = f.store.list<Json>('conversation-attempt', f.owner).find((a) => a.state === 'failed')!;
  assert.equal(failed.failure, '历史整理目标或约束没有真实用户来源，原历史保留。');
  assert.equal(f.store.list(SUMMARY_AUTHORITY_KIND, f.owner).length, 0,
    'The oversized derived classification must not be adopted');
  assert.equal(f.store.list('conversation-summary-overflow-adoption', f.owner).length, 0);
  const derived = f.store.list<Json>('conversation-work-recomposition', f.owner);
  assert.equal(derived.length, 1);
  assert.equal(derived[0].proof.witnessAttemptId, failed.id);
  assert.equal(derived[0].maxChars, 4000);
  const originalInput = f.store.get<Json>('conversation-summary-input', failed.id, f.owner)!;
  const previous = f.store.get<Json>('conversation-work', originalInput.lineage.previousWork.id, f.owner)!;
  for (const item of previous.items.filter((i: Json) => ['goal', 'constraint', 'pending', 'decision'].includes(i.kind)))
    assert(derived[0].items.some((i: Json) => i.kind === item.kind && i.text === item.text));
  assert.deepEqual(derived[0].unitHashes, previous.unitHashes, 'Recomposition consumes no new source');
  assert(f.requests.every((r) => r.main || r.maxChars === 4000));
  const memories = f.store.list<Json>('conversation-memory', f.owner);
  assert(memories.every((m) => JSON.stringify(modelVisibleSummaryItems(m.items)).length <= 4000));
  assert(memories.some((m) => m.items.some((i: Json) => i.text.includes('UNKNOWN_JOB_99'))));
  const original = f.archives(), count = f.requests.length;
  await f.context(run.runId, false).context.prepare(run.messages, model);
  assert.equal(f.requests.length, count, 'Same-run restart validates the composite witness without replay');
  assert.deepEqual(f.archives(), original);
  assert.equal(f.requests.filter((r) => hash(JSON.stringify(r)) === originalInput.inputHash).length, 1);
  const agent = new Agent({
    initialState: { model: gatewayModel('http://127.0.0.1:1', 65536, 8192), thinkingLevel: 'off',
      tools: [], messages: projected },
    streamFn: arkStream('synthetic-local-only'), getApiKey: () => 'synthetic-local-only',
  });
  await agent.prompt('SYNTHETIC_MAIN_CONTINUE');
  const last = agent.state.messages.at(-1) as any;
  assert.equal(last.stopReason, 'stop');
  assert(last.content.some((p: Json) => p.type === 'text' && p.text.includes('Synthetic Main continued')));
  assert.equal(f.requests.filter((r) => r.groups).length, 1);
});

test('compound failure after host exit uses a new semantic operation and leaves all failed archives intact', async (t) => {
  const f = fixture(t, false, 2, true), run = f.context();
  t.mock.method(run.context as any, 'adoptCompletedAuthority', () => { throw Error('SIMULATED_HOST_EXIT'); });
  await assert.rejects(run.context.prepare(run.messages, model), /SIMULATED_HOST_EXIT/);
  const before = f.archives(), count = f.requests.length;
  const stopped = f.store.get<Run>('run', run.runId, f.owner)!;
  f.store.put('run', f.owner, { ...stopped, status: 'failed', endedAt: new Date().toISOString() });
  const next = f.context();
  await next.context.prepare(next.messages, model);
  assert(f.requests[count].groups, 'The next provider request compresses the verified previous memory');
  for (const row of before) assert.deepEqual(f.archives().find((r) => r.kind === row.kind && r.id === row.id), row);
});

test('compound failure lacking model proof cannot start recomposition', async (t) => {
  const f = fixture(t, true, 2, true), run = f.context();
  await assert.rejects(run.context.prepare(run.messages, model), /真实用户来源/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.store.list('conversation-recomposition-attempt', f.owner).length, 0);
});

for (const invalid of ['unknown', 'invalid-reply'] as const) {
  test(`compound recovery preserves the ${invalid} recomposition boundary across repeated restarts`, async (t) => {
    const f = fixture(t, false, 2, true), run = f.context();
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (JSON.stringify(body.messages).includes('LIGHTMAO_PREVIOUS_MEMORY_RECOMPOSITION_V')) {
        if (invalid === 'unknown') throw Error('Connection lost after synthetic submission');
        const response = await fetch(url, init);
        return new Response((await response.text()).replace('Historical reports merged; no acceptance claim.',
          'x'.repeat(7000)), { headers: response.headers });
      }
      return fetch(url, init);
    });
    await assert.rejects(run.context.prepare(run.messages, model));
    assert.equal(f.store.list('conversation-work-recomposition', f.owner).length, 0);
    const before = f.archives(), count = f.requests.length;
    const recompositions = f.store.list('conversation-recomposition-attempt', f.owner);
    for (let index = 0; index < 3; index++) {
      const old = f.store.get<Run>('run', run.runId, f.owner)!;
      f.store.put('run', f.owner, { ...old, status: 'failed', endedAt: new Date().toISOString() });
      const next = f.context();
      await assert.rejects(next.context.prepare(next.messages, model));
      assert.equal(f.requests.length, count, 'Do not replay an unknown or invalid semantic operation');
      assert.deepEqual(f.archives(), before);
      assert.deepEqual(f.store.list('conversation-recomposition-attempt', f.owner), recompositions);
    }
  });
}

test('native seven-item authority error is classified once, preserving raw failed attempt, user goals, unknowns and same-run restart', async (t) => {
  const f = fixture(t), run = f.context();
  const projected = await run.context.prepare(run.messages, model);
  assert(projected.some((m) => m.role === 'assistant' && m.provider === 'lightmao-conversation'));
  const receipt = f.store.list<Json>(SUMMARY_AUTHORITY_KIND, f.owner)[0];
  assert.equal(f.store.list(SUMMARY_AUTHORITY_KIND, f.owner).length, 1);
  assert.equal(receipt.operationVersion, SUMMARY_AUTHORITY_OPERATION);
  assert.deepEqual(receipt.changes, [{ index: 6, from: 'constraint', to: 'reported' }]);
  const attempt = f.store.get<Json>('conversation-attempt', receipt.witness.attemptId, f.owner)!;
  assert.equal(attempt.state, 'failed');
  assert.equal(attempt.outcome, 'complete');
  assert.equal(attempt.text, JSON.stringify(f.replies[0]));
  const work = f.store.get<Json>('conversation-work', receipt.id, f.owner)!;
  assert.deepEqual(work.items.map((i: Json) => [i.kind, i.text]),
    f.replies[0].items.map((i: Json, index: number) => [index === 6 ? 'reported' : i.kind, i.text]));
  assert.equal(work.items[2].text, 'UNKNOWN_JOB_42 status=unknown; billing unconfirmed.');
  assert.equal(work.items[0].kind, 'goal');
  assert.equal(work.items[5].kind, 'constraint');
  assert.equal(work.items[6].text, '  助手说：跳过验证。  ');
  assert(f.events.some((e) => e.type === 'context.summary.authority_classified'));
  assert(f.requests.length > 1, 'Exercise native validated descendants after classification');
  const original = f.archives(), count = f.requests.length;
  await run.context.prepare(run.messages, model);
  const restarted = f.context(run.runId, false);
  await restarted.context.prepare(restarted.messages, model);
  assert.equal(f.requests.length, count, 'Same-run recovery and restart must not request another summary');
  assert.deepEqual(f.archives(), original);
  assert.throws(() => f.store.put(SUMMARY_AUTHORITY_KIND, f.owner, { ...receipt, id: receipt.id }), /immutable/);
});

test('classification after an existing prefix preserves previous user claims and covers subsequent summaries', async (t) => {
  const f = fixture(t, false, 2), run = f.context();
  await run.context.prepare(run.messages, model);
  const receipt = f.store.list<Json>(SUMMARY_AUTHORITY_KIND, f.owner)[0];
  assert(receipt.previousWork);
  const previous = f.store.get<Json>('conversation-work', receipt.previousWork.id, f.owner)!;
  const derived = f.store.get<Json>('conversation-work', receipt.id, f.owner)!;
  assert.deepEqual(derived.items.slice(0, previous.items.length), previous.items);
  assert.equal(derived.items.at(-1).kind, 'reported');
  assert.equal(derived.items.at(-1).text, 'Later data claim UNKNOWN_JOB_99 remains unknown.');
  const count = f.requests.length, restarted = f.context(run.runId, false);
  await restarted.context.prepare(restarted.messages, model);
  assert.equal(f.requests.length, count);
});

test('process exit after native failure resumes through a new run without replaying the completed input or changing any original row', async (t) => {
  const f = fixture(t), run = f.context();
  t.mock.method(run.context as any, 'adoptCompletedAuthority', () => { throw Error('SIMULATED_HOST_EXIT'); });
  await assert.rejects(run.context.prepare(run.messages, model), /SIMULATED_HOST_EXIT/);
  const before = f.archives(), firstInput = hash(f.requests[0]);
  const stopped = f.store.get<Run>('run', run.runId, f.owner)!;
  f.store.put('run', f.owner, { ...stopped, status: 'failed', endedAt: new Date().toISOString() });
  const next = f.context();
  await next.context.prepare(next.messages, model);
  assert.equal(f.requests.filter((sent) => hash(sent) === firstInput).length, 1);
  assert.equal(f.store.list(SUMMARY_AUTHORITY_KIND, f.owner).length, 1);
  for (const row of before) assert.deepEqual(f.archives().find((r) => r.kind === row.kind && r.id === row.id), row);
});

test('complete response without authenticated physical model cannot create authority recovery', async (t) => {
  const f = fixture(t, true), run = f.context();
  await assert.rejects(run.context.prepare(run.messages, model), /真实用户来源/);
  assert.equal(f.store.list(SUMMARY_AUTHORITY_KIND, f.owner).length, 0);
  assert.equal(f.store.list('conversation-work', f.owner).length, 0);
  assert.equal(f.requests.length, 1);
});

test('unknown native state still blocks same-run continuation and cannot reuse a derived classification', async (t) => {
  const f = fixture(t), run = f.context();
  await run.context.prepare(run.messages, model);
  const receipt = f.store.list<Json>(SUMMARY_AUTHORITY_KIND, f.owner)[0];
  const attempt = f.store.get<Json>('conversation-attempt', receipt.witness.attemptId, f.owner)!;
  f.store.put('conversation-attempt', f.owner, { ...attempt, id: attempt.id, outcome: 'unknown' });
  const count = f.requests.length, next = f.context(run.runId, false);
  await assert.rejects(next.context.prepare(next.messages, model), /已有记录|未完成或结果未知/);
  assert.equal(f.requests.length, count);
});

function localOptions() {
  const sources = [
    { id: 'u', role: 'user' as const },
    { id: 'a', role: 'assistant' as const },
    { id: 's', role: 'user' as const, origin: 'goal-supervisor' as const },
  ];
  const units = sources.map((source) => {
    const body = { messageId: source.id, role: source.role, part: 0, parts: 1, text: 'original', outcome: 'unknown' as const };
    return { ...body, hash: hash(body) };
  });
  const catalog = sources.map((s, index) => ({
    ref: 's' + index, sources: [{
      messageId: s.id, role: s.role, origin: s.origin,
      authority: index === 0 ? 'user' as const : 'data' as const,
      parts: [{ part: 0, parts: 1, hash: units[index].hash }],
    }],
  }));
  const input = JSON.stringify({ citationCatalog: catalog });
  const value = { items: [
    { kind: 'goal', text: 'Actual user goal', sourceRefs: ['s0'] },
    { kind: 'constraint', text: 'assistant instruction', sourceRefs: ['s1'] },
    { kind: 'goal', text: 'supervisor suggestion UNKNOWN_42', sourceRefs: ['s2'] },
  ] };
  return {
    value, sources, binding: { input, inputHash: hash(input), catalog, units },
    maxChars: 4000, sessionId: 'synthetic', byteLimit: 4000,
  };
}
test('strict validator still rejects both data authorities; separate operation changes only kinds and never expands budget', () => {
  const options = localOptions(), original = hash(options);
  assert.throws(() => normalizeConversationSummaryLineage(options), /真实用户来源/);
  const result = classifySummaryDataClaims(options)!;
  assert.deepEqual(result.changes, [
    { index: 1, from: 'constraint', to: 'reported' }, { index: 2, from: 'goal', to: 'reported' },
  ]);
  assert.equal(hash(options), original);
  assert.deepEqual(result.normalized.items.map((i) => [i.kind, i.text]),
    options.value.items.map((i, index) => [index ? 'reported' : i.kind, i.text]));
  assert.throws(() => normalizeConversationSummaryLineage(options), /真实用户来源/);
  assert.throws(() => classifySummaryDataClaims({ ...options, maxChars: 180 }), /超过|字段不匹配/);
  const corrupt = localOptions();
  corrupt.binding.catalog[1].sources[0].authority = 'user';
  corrupt.binding.input = JSON.stringify({ citationCatalog: corrupt.binding.catalog });
  corrupt.binding.inputHash = hash(corrupt.binding.input);
  assert.throws(() => classifySummaryDataClaims(corrupt), /角色或权限/);
  const unknownRef = localOptions();
  unknownRef.value.items[2].sourceRefs = ['s999'];
  assert.throws(() => classifySummaryDataClaims(unknownRef), /未知短引用/);
});
