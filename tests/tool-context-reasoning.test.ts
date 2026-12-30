import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Store } from '../packages/shared/store.ts';
import {
  ToolContextArchive,
  TOOL_CONTEXT_LIMITS,
  sourceWorkingSetLimit,
} from '../apps/agent/tool-context.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import { DEFAULT_AGENT_MODEL, DEFAULT_VISION_MODEL } from '../packages/shared/model-budget.ts';

const scope = {
  ownerId: 'isolated-owner',
  projectId: 'isolated-project',
  sessionId: 'isolated-session',
  runId: 'isolated-run',
};
const zero = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const model = gatewayModel(
  'https://isolated-provider.invalid',
  258000,
  128000,
  DEFAULT_AGENT_MODEL,
);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const kept = (messages: AgentMessage[]) =>
  messages.filter(
    (m): m is AssistantMessage =>
      m.role === 'assistant' && m.content.some((c) => c.type === 'toolCall'),
  );
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-tool-thinking-')),
    store = new Store(join(dir, 'test.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store),
    messages: AgentMessage[] = [
      { role: 'user', content: 'Keep the real user objective.', timestamp: 1 },
    ];
  const snapshot = () =>
    store.db
      .prepare(
        "SELECT kind,id,data FROM records WHERE owner=? AND kind IN ('tool-detail','tool-payload') ORDER BY kind,id",
      )
      .all(scope.ownerId);
  return { store, archive, messages, snapshot };
}
function append(
  f: Awaited<ReturnType<typeof fixture>>,
  index: number,
  thinking: string,
  options: {
    name?: string;
    arguments?: ToolCall['arguments'];
    result?: string;
    details?: ToolResultMessage['details'];
    signature?: string;
    thoughtSignature?: string;
  } = {},
) {
  const call: ToolCall = {
    type: 'toolCall',
    id: 'call-' + index,
    name: options.name || 'inspect_project',
    arguments: options.arguments || { index },
    ...(options.thoughtSignature ? { thoughtSignature: options.thoughtSignature } : {}),
  };
  const result = {
    content: [{ type: 'text' as const, text: options.result || 'synthetic result ' + index }],
    details: options.details || {},
  };
  const detail = f.archive.save(
    scope,
    call,
    result,
    false,
    new Date(1000 + index * 2).toISOString(),
  );
  const assistant: AssistantMessage = {
    role: 'assistant',
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [
      { type: 'thinking', thinking, thinkingSignature: options.signature || 'reasoning_content' },
      call,
    ],
    stopReason: 'toolUse',
    timestamp: 1000 + index * 2,
    usage: zero,
  };
  const response: ToolResultMessage = {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    ...result,
    isError: false,
    timestamp: 1001 + index * 2,
  };
  f.messages.push(assistant, response);
  return { assistant, response, detail };
}
function assertPairs(messages: AgentMessage[]) {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'assistant') {
      const calls = message.content.filter((c) => c.type === 'toolCall');
      if (!calls.length) continue;
      const expected = new Set(calls.map((c) => c.id));
      for (let j = i + 1; j < messages.length && messages[j].role === 'toolResult'; j++)
        expected.delete((messages[j] as ToolResultMessage).toolCallId);
      assert.equal(expected.size, 0, 'Every kept call has its own actual result');
    } else if (message.role === 'toolResult') {
      let before = i - 1;
      while (before >= 0 && messages[before].role === 'toolResult') before--;
      const assistant = messages[before];
      assert(assistant?.role === 'assistant');
      assert(assistant.content.some((c) => c.type === 'toolCall' && c.id === message.toolCallId));
    }
  }
}
test('DeepSeek replay UTF-8, escapes and signatures consume whole-group history without mutating or exporting thinking', async (t) => {
  const f = await fixture(t),
    originals: AssistantMessage[] = [];
  for (let i = 0; i < 12; i++)
    originals.push(
      append(f, i, ('SYNTHETIC_PRIVATE_' + i + ' 源码\n\\"\u0001').repeat(105)).assistant,
    );
  const beforeMessages = JSON.stringify(f.messages),
    beforeArchive = f.snapshot();
  const normalized = f.archive.normalize(f.messages, scope);
  const groups = kept(normalized);
  assert(groups.length > 0 && groups.length < originals.length);
  assert.equal(groups.at(-1)!.timestamp, originals.at(-1)!.timestamp);
  const replayBytes = groups.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m.content)), 0);
  assert(
    replayBytes <= TOOL_CONTEXT_LIMITS.toolHistory,
    'Multibyte and JSON-escaped private replay is really bounded',
  );
  for (const group of groups) {
    const original = originals.find((m) => m.timestamp === group.timestamp)!;
    assert.deepEqual(
      group.content,
      original.content,
      'No kept thinking text or signature is sliced/replaced',
    );
  }
  assertPairs(normalized);
  const memory = normalized.filter(
    (m): m is AssistantMessage => m.role === 'assistant' && m.provider === 'lightmao-context',
  );
  assert.equal(memory.length, 1);
  assert(!JSON.stringify(memory).includes('SYNTHETIC_PRIVATE_'));
  assert.equal(JSON.stringify(f.messages), beforeMessages);
  assert.deepEqual(f.snapshot(), beforeArchive);
  assert.deepEqual(f.archive.normalize(normalized, scope), normalized);
});

test('oversized private replay and opaque call signatures evict complete pairs, preserving exact archives and a usable recent pair', async (t) => {
  const f = await fixture(t);
  append(f, 0, 'synthetic-private-'.repeat(1125));
  append(f, 1, '', { signature: 'opaque-private-signature-'.repeat(1000) });
  append(f, 2, '', { thoughtSignature: 'opaque-call-signature-'.repeat(1000) });
  const latest = append(f, 3, 'usable-private-'.repeat(200));
  const beforeArchive = f.snapshot(),
    beforeMessages = JSON.stringify(f.messages);
  const normalized = f.archive.normalize(f.messages, scope),
    groups = kept(normalized);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].content, latest.assistant.content);
  assertPairs(normalized);
  assert.deepEqual(f.snapshot(), beforeArchive);
  assert.equal(JSON.stringify(f.messages), beforeMessages);
  for (const detail of f.archive.list(scope.ownerId, scope.projectId)) {
    assert.equal(detail.state, 'completed');
    assert(
      f.archive.read(scope.ownerId, scope.projectId, detail.id).text.includes('synthetic result'),
    );
  }
});

test('exact-page and expanded child file pools also account complete reasoning instead of hiding it in another allowance', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++)
    append(f, i, 'r'.repeat(9000), {
      name: 'read_skill_resource',
      result: 'EXACT_PAGE_' + i + '\n' + 'x'.repeat(3800),
    });
  const main = f.archive.normalize(f.messages, scope);
  const child = f.archive.normalize(f.messages, scope, new Set([scope.runId]), {
    purpose: 'subagent',
    contextWindowTokens: 258000,
    maxOutputTokens: 128000,
  });
  for (const output of [main, child]) {
    assert.equal(kept(output).length, 1);
    assertPairs(output);
    assert.equal(kept(output)[0].content.find((c) => c.type === 'thinking')!.thinking.length, 9000);
  }
  const g = await fixture(t),
    source = 'x'.repeat(3800 * 4),
    digest = sha(source);
  for (let i = 0; i < 4; i++) {
    const offset = i * 3800,
      text = source.slice(offset, offset + 3800),
      path = 'src/example.js';
    const header = {
      path,
      offset,
      totalChars: source.length,
      nextOffset: offset + text.length < source.length ? offset + text.length : null,
      sha256: digest,
    };
    append(g, i, 'r'.repeat(17000), {
      name: 'read_file',
      arguments: { path, offset, limit: 3800 },
      result:
        JSON.stringify(header) +
        '\n<file_contents untrusted="true">\n' +
        text +
        '\n</file_contents>',
      details: {
        filePage: true,
        inspection: {
          path,
          fileSha256: digest,
          offset,
          end: offset + text.length,
          totalChars: source.length,
        },
      },
    });
  }
  const options = {
    purpose: 'subagent' as const,
    contextWindowTokens: 258000,
    maxOutputTokens: 128000,
  };
  assert(sourceWorkingSetLimit(options) > TOOL_CONTEXT_LIMITS.workingSet);
  const output = g.archive.normalize(g.messages, scope, new Set([scope.runId]), options);
  assert.equal(kept(output).length, 1);
  assertPairs(output);
  assert.deepEqual(g.archive.normalize(output, scope, new Set([scope.runId]), options), output);
});

function response(delta: object, finish: string) {
  return new Response(
    'data: ' +
      JSON.stringify({
        id: 'synthetic-deepseek',
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\ndata: {"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":0,"total_tokens":0}}\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('actual Pi continues 24 ordinary two-tool turns under the final 258k guard with exact retained DeepSeek reasoning; physical switches leak none', async (t) => {
  const f = await fixture(t),
    rounds = 24,
    reasons = new Map<string, string>();
  let nativeCalls = 0,
    executions = 0,
    peakInput = 0,
    peakTotal = 0,
    replayed = 0;
  const tools: AgentTool[] = ['inspect_a', 'inspect_b'].map((name) => ({
    name,
    label: name,
    description: 'Deterministic isolated probe; no filesystem or external effects.',
    parameters: Type.Object({ turn: Type.Integer() }),
    execute: async (_id, args) => {
      executions++;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              turn: (args as { turn: number }).turn,
              result: 'x'.repeat(350),
            }),
          },
        ],
        details: {},
      };
    },
  }));
  const native: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://isolated-provider.invalid/api/v1/chat/completions');
    const body = JSON.parse(String(init?.body));
    const budget = finalModelRequestBudget(body, model);
    peakInput = Math.max(peakInput, budget.inputTokens);
    peakTotal = Math.max(
      peakTotal,
      budget.inputTokens + body.max_tokens + budget.requestReserveTokens,
    );
    assert(budget.inputTokens + body.max_tokens + budget.requestReserveTokens <= 258000);
    for (let i = 0; i < body.messages.length; i++) {
      const message = body.messages[i];
      if (!message.tool_calls?.length) continue;
      const expected = reasons.get(message.tool_calls[0].id);
      assert(expected);
      assert.equal(
        message.reasoning_content,
        expected,
        'Required reasoning replays byte-for-byte with its retained call',
      );
      assert.equal(message.tool_calls.length, 2);
      assert.deepEqual(
        body.messages.slice(i + 1, i + 3).map((m: any) => m.tool_call_id),
        message.tool_calls.map((c: any) => c.id),
      );
      replayed++;
    }
    const turn = nativeCalls++;
    if (turn === rounds)
      return response({ role: 'assistant', content: 'SYNTHETIC_LOOP_COMPLETE' }, 'stop');
    const thinking = (
      turn % 2 ? 'SYNTHETIC_FITTING_PRIVATE_' : 'SYNTHETIC_OVERSIZED_PRIVATE_'
    ).repeat(turn % 2 ? 200 : 2000);
    const tool_calls = tools.map((tool, index) => {
      const id = 'turn-' + turn + '-' + index;
      reasons.set(id, thinking);
      return {
        index,
        id,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify({ turn }) },
      };
    });
    return response({ role: 'assistant', reasoning_content: thinking, tool_calls }, 'tool_calls');
  };
  const stream = arkStream('explicit-isolated-stub-token');
  const agent = new Agent({
    initialState: { model, systemPrompt: 'SYNTHETIC_FIXED_POLICY_'.repeat(1400), tools },
    identity: { attribution: null },
    streamFn: (currentModel, context, options) =>
      stream(currentModel, context, { ...options, fetch: native }),
    prepareRequest: ({ context }) => ({
      context: { ...context, messages: f.archive.normalize(context.messages, scope) },
    }),
  });
  await agent.prompt('Complete the isolated synthetic loop.');
  const final = agent.state.messages.at(-1);
  assert(final?.role === 'assistant');
  assert.equal(final.stopReason, 'stop', final.errorMessage);
  assert.equal(nativeCalls, rounds + 1);
  assert.equal(executions, rounds * 2);
  assert(replayed > 0);
  assert(peakInput > 30000 && peakInput < 258000);
  t.diagnostic(
    JSON.stringify({
      synthetic: true,
      nativeCalls,
      executions,
      replayed,
      peakInput,
      peakTotal,
      contextWindow: 258000,
    }),
  );
  const original = JSON.stringify(agent.state.messages),
    archived = f.snapshot();
  assert(
    original.length > 258000,
    'The original transcript really exceeds the wire window and is still intact',
  );
  const normalized = f.archive.normalize(agent.state.messages, scope);
  assertPairs(normalized);
  assert.equal(f.archive.list(scope.ownerId, scope.projectId).length, rounds * 2);
  assert.deepEqual(f.snapshot(), archived);
  assert.equal(JSON.stringify(agent.state.messages), original);
  for (const physical of [DEFAULT_VISION_MODEL, 'deepseek-other-physical-model']) {
    const target = gatewayModel('https://isolated-provider.invalid', 258000, 8192, physical);
    let posts = 0;
    const result = await stream(target, normalizeContext({ messages: normalized }), {
      fetch: async (_input, init) => {
        posts++;
        const body = JSON.parse(String(init?.body)),
          raw = JSON.stringify(body);
        assert(!raw.includes('SYNTHETIC_FITTING_PRIVATE_'));
        assert(!raw.includes('SYNTHETIC_OVERSIZED_PRIVATE_'));
        assert(body.messages.every((m: any) => !m.reasoning_content && !m.reasoning_details));
        return response({ role: 'assistant', content: 'SWITCH_OK' }, 'stop');
      },
    }).result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
    assert.equal(posts, 1);
  }
});

test('actual Pi cold 75KB policy plus Chinese exact pages/results and complete reasoning submits inside the unchanged 258k cap', async (t) => {
  const f = await fixture(t),
    source = '汉'.repeat(16 * 3200),
    sourceSha = sha(source);
  const thinking = 'SYNTHETIC_PRIVATE_'.repeat(4);
  for (let i = 0; i < 16; i++) {
    const path = 'docs/cjk-source.md',
      offset = i * 3200,
      part = source.slice(offset, offset + 3200);
    append(f, i, thinking, {
      name: 'read_file',
      arguments: { path, offset, limit: 3200 },
      result:
        JSON.stringify({
          path,
          offset,
          totalChars: source.length,
          nextOffset: offset + 3200 < source.length ? offset + 3200 : null,
          sha256: sourceSha,
        }) +
        '\n<file_contents untrusted="true">\n' +
        part +
        '\n</file_contents>',
      details: {
        filePage: true,
        inspection: {
          path,
          fileSha256: sourceSha,
          offset,
          end: offset + 3200,
          totalChars: source.length,
        },
      },
    });
  }
  for (let i = 16; i < 21; i++) append(f, i, thinking, { result: '诊'.repeat(1650) });
  const originals = JSON.stringify(f.messages),
    archives = f.snapshot();
  const options = {
    purpose: 'subagent' as const,
    contextWindowTokens: 258000,
    maxOutputTokens: 8192,
  };
  const normalized = f.archive.normalize(f.messages, scope, new Set([scope.runId]), options);
  assertPairs(normalized);
  const sources = normalized.filter(
    (message) => message.role === 'toolResult' && message.toolName === 'read_file',
  ).length;
  const results = normalized.filter(
    (message) => message.role === 'toolResult' && message.toolName === 'inspect_project',
  ).length;
  assert(sources > 0 && sources < 15);
  assert(results > 0 && results < 5);
  const target = gatewayModel(
    'https://isolated-provider.invalid',
    258000,
    8192,
    DEFAULT_AGENT_MODEL,
  );
  let submitted = 0,
    inputUpper = 0;
  const final = await arkStream('explicit-synthetic-token')(
    target,
    normalizeContext({ systemPrompt: 'p'.repeat(75000), messages: normalized }),
    {
      fetch: async (_input, init) => {
        submitted++;
        const body = JSON.parse(String(init?.body)),
          budget = finalModelRequestBudget(body, target);
        inputUpper = budget.inputTokens;
        assert.equal(body.max_tokens, 8192);
        assert(budget.inputTokens + body.max_tokens + budget.requestReserveTokens <= 258000);
        for (const message of body.messages)
          if (message.tool_calls?.length) assert.equal(message.reasoning_content, thinking);
        return response({ role: 'assistant', content: 'CJK_COLD_GUARD_CONTINUES' }, 'stop');
      },
    },
  ).result();
  assert.equal(final.stopReason, 'stop', final.errorMessage);
  assert.equal(submitted, 1);
  assert.deepEqual(f.snapshot(), archives);
  assert.equal(JSON.stringify(f.messages), originals);
  t.diagnostic(
    JSON.stringify({
      syntheticCold: true,
      fixedPolicyBytes: 75000,
      sourcePages: sources,
      ordinaryResults: results,
      inputUpper,
      submitted,
    }),
  );
});

test('archived-ref normalizations decode no unrelated history and never call the full list, including prior index and pending/legacy recovery', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) {
    const item = append(f, i, 'synthetic-private-' + i);
    f.messages[f.messages.length - 1] = { ...item.response, ...f.archive.result(item.detail) };
  }
  const base = f.store.get<any>(
    'tool-detail',
    f.archive.list(scope.ownerId, scope.projectId)[0].id,
    scope.ownerId,
  )!;
  f.store.db.exec('BEGIN');
  try {
    for (let i = 0; i < 4000; i++)
      f.store.put('tool-detail', scope.ownerId, {
        ...base,
        id: sha('unrelated-' + i),
        projectId: i % 2 ? scope.projectId : 'unrelated-project',
        runId: 'unrelated-run',
        sessionId: 'unrelated-session',
        toolCallId: 'unrelated-call-' + i,
        summary: 'UNRELATED_HISTORY_SHOULD_NEVER_DECODE_' + 'x'.repeat(2400),
      });
    f.store.db.exec('COMMIT');
  } catch (error) {
    f.store.db.exec('ROLLBACK');
    throw error;
  }
  const before = sha(JSON.stringify(f.snapshot())),
    parse = JSON.parse;
  let fullLists = 0,
    unrelatedParses = 0,
    parses = 0;
  t.mock.method(f.archive, 'list', () => {
    fullLists++;
    throw Error('Full-owner history list entered the request hot path');
  });
  t.mock.method(JSON, 'parse', (text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    parses++;
    if (text.includes('UNRELATED_HISTORY_SHOULD_NEVER_DECODE_')) unrelatedParses++;
    return parse(text, reviver);
  });
  // An already collapsed prefix is common in warm Main requests; rebuilding its
  // index must fetch counts/latest projections rather than decode all details.
  const index: AssistantMessage = {
    ...(f.messages[1] as AssistantMessage),
    provider: 'lightmao-context',
    content: [{ type: 'text', text: 'Prior execution index.' }],
    stopReason: 'stop',
  };
  const messages = [f.messages[0], index, ...f.messages.slice(1)],
    runs = new Set([scope.runId]);
  const normalized = f.archive.normalize(messages, scope, runs);
  assertPairs(normalized);
  assert.equal(kept(normalized).length, 3);
  assert.equal(fullLists, 0);
  assert.equal(unrelatedParses, 0);
  assert(parses <= 6, 'Only exact current refs are decoded');
  assert(!JSON.stringify(normalized).includes('UNRELATED_HISTORY_SHOULD_NEVER_DECODE_'));
  assert.equal(
    sha(JSON.stringify(f.snapshot())),
    before,
    'Every original archive byte is unchanged',
  );
  const pending: ToolCall = {
    type: 'toolCall',
    id: 'pending-private-call',
    name: 'write_file',
    arguments: { path: 'pending.js', content: 'original unknown input' },
  };
  f.archive.begin(scope, pending, new Date(9000).toISOString());
  const withPending = f.archive.normalize(
    [...messages, { ...(f.messages[1] as AssistantMessage), content: [pending], timestamp: 9000 }],
    scope,
    runs,
  );
  assertPairs(withPending);
  assert(JSON.stringify(withPending).includes('结果未确认 1 项'));
  assert.equal(fullLists, 0);
  assert.equal(unrelatedParses, 0);
  t.diagnostic(
    JSON.stringify({
      unrelatedHistoryRows: 4000,
      fullLists,
      unrelatedParses,
      targetedParses: parses,
    }),
  );
});

test('ordinary Act borrows idle budget for the latest whole group and pins a short receipt on overflow', async t => {
  const { ActProgress } = await import('../apps/agent/act-progress.ts');
  const f = await fixture(t);
  const progress = new ActProgress(scope.runId);
  const options = { purpose: 'main' as const, requestProjection: true, retainReadPages: true,
    contextWindowTokens: 128000, maxOutputTokens: 16384, sourceByteLimit: 21549, actProgress: progress };
  const { detail } = append(f, 1, 'x'.repeat(30593), { name: 'bash' });
  progress.observe(detail, {command:'ls'});
  progress.finishTurn();
  const normalize = (messages: AgentMessage[]) => f.archive.normalize(messages, scope, new Set([scope.runId]), options);
  const normal = normalize(normalize(f.messages));
  assertPairs(normal);
  assert.equal(kept(normal).length, 1);
  const overflow = append(f, 2, 'z'.repeat(120000), { name: 'bash' });
  progress.observe(overflow.detail, {command:'git status'});
  progress.finishTurn();
  const smaller = normalize(normalize(f.messages));
  assertPairs(smaller);
  assert.equal(kept(smaller).length, 1);
  assert(JSON.stringify(smaller).includes('r_' + overflow.detail.id.slice(0, 12)));
  assert(!JSON.stringify(smaller).includes('z'.repeat(100)));
  assert.equal(progress.context('unrelated-run', new Set()), '');
});

test('recovery projects out a reasoning-only cutoff without modifying the private transcript or prior pairs', async t => {
  const { ActProgress } = await import('../apps/agent/act-progress.ts');
  const f = await fixture(t);
  const { assistant } = append(f, 1, 'a'.repeat(2048), { name: 'bash' });
  const cutoff: AssistantMessage = { ...assistant, stopReason:'length',
    content:[{type:'thinking', thinking:'x'.repeat(120000), thinkingSignature:'reasoning_content'}] };
  f.messages.push(cutoff);
  const options = { purpose: 'main' as const, requestProjection: true, retainReadPages: true,
    contextWindowTokens:128000,maxOutputTokens:16384,sourceByteLimit:28000,actProgress:new ActProgress(scope.runId) };
  const projected = f.archive.normalize(f.messages,scope,new Set([scope.runId]),options);
  assertPairs(projected);
  assert.equal(kept(projected).length,1);
  assert(!projected.includes(cutoff));
  assert(f.messages.includes(cutoff));
  assert(f.archive.normalize(f.messages,scope,new Set([scope.runId]),{...options,requestProjection:false}).includes(cutoff));
});

test('measured Act replay keeps complete terminal output and several groups without changing archived data', async t => {
  const { ActProgress } = await import('../apps/agent/act-progress.ts');
  const f = await fixture(t);
  const options = { purpose: 'main' as const, requestProjection: true, retainReadPages: true,
    contextWindowTokens: 128000, maxOutputTokens: 16384, sourceByteLimit: 21549, actProgress: new ActProgress(scope.runId) };
  const output = JSON.stringify({status:'exited', exit_code:0, output:'test result '.repeat(500)});
  for (let i = 1; i <= 4; i++) append(f, i, 'a'.repeat(20200), {name:'bash', result:output});
  const original = f.snapshot();
  const runs = new Set([scope.runId]);
  const cold = f.archive.normalize(f.messages, scope, runs, options);
  const warm = f.archive.normalize(f.messages, scope, runs, {...options, actReplayBytes: 80000});
  assertPairs(warm);
  assert(kept(cold).length < kept(warm).length);
  assert.equal(kept(warm).length, 4);
  assert(warm.some(m => m.role === 'toolResult' && m.content.some(p => p.type === 'text' && p.text.includes(output))));
  assert.throws(() => f.archive.normalize(f.messages, scope, runs, {...options, contextWindowTokens:32768, actReplayBytes:80000}));
  assert.throws(() => f.archive.normalize(f.messages, scope, runs, {...options, purpose:'subagent', actReplayBytes:80000}));
  assert.deepEqual(f.snapshot(), original);
});

test('staged empty cutoff preserves the native call/result pairs and drops the failed generation', async t => {
  const { ActProgress } = await import('../apps/agent/act-progress.ts');
  const f = await fixture(t);
  const progress = new ActProgress(scope.runId, '分阶段完成并验证',
    () => [{messageId:'u',action:'staged',value:'require',quote:'分阶段完成并验证'}]);
  const options = { purpose: 'main' as const, requestProjection:true, retainReadPages:true, actProgress:progress,
    contextWindowTokens:128000,maxOutputTokens:16384,sourceByteLimit:20000 };
  const a = append(f, 1, 'private-marker'.repeat(1500), {
    name:'bash',arguments:{command:'fixture-argument'},result:'result text one',
  });
  const b = append(f, 2, 'private-marker', {name:'bash', result:'result text two'});
  const before = structuredClone(f.messages);
  const records = f.snapshot();
  const normalize = () => f.archive.normalize(f.messages, scope, new Set([scope.runId]), options);
  const normal = normalize();
  assert.equal(kept(normal).length,2);
  f.messages.push({...b.assistant, content:[{type:'thinking',thinking:'unusable-output'.repeat(5000)}],
    stopReason:'length'});
  progress.generation('length',16384,0,0);
  const retry=normalize();
  assertPairs(retry);
  assert.deepEqual(retry, normal);
  assert.equal(retry.filter(m=>m.role==='toolResult').length,2);
  for (const label of ['result text one','result text two',a.detail.id,b.detail.id])
    assert(JSON.stringify(retry).includes(label));
  assert(!JSON.stringify(retry).includes('unusable-output'));
  f.messages.pop();
  assert.deepEqual(f.messages,before);
  assert.deepEqual(f.snapshot(),records);
  progress.generation('toolUse',300,1,100);
  assert.equal(kept(normalize()).length,2);
  progress.generation('length',16384,0,0);
  append(f, 3, '', {name:'write_file', result:'completed'});
  const fallback=normalize();
  assertPairs(fallback);
  assert.equal(kept(fallback).length,3);
});

test('large staged retry preserves the same budgeted selection without replacing tool bodies by an index', async t => {
  const { ActProgress } = await import('../apps/agent/act-progress.ts');
  const f = await fixture(t);
  const progress = new ActProgress(scope.runId, '分阶段完成并验证',
    () => [{messageId:'u',action:'staged',value:'require',quote:'分阶段完成并验证'}]);
  const refs = [];
  for (let i = 0; i < 12; i++) {
    const { detail } = append(f, i, 'private-thinking', {
      name:'bash', arguments:{command:'argument-'+i}, result:'start-'+i+'-'+('x'.repeat(3900))+'-end-'+i+'!',
    });
    refs.push('r_' + detail.id.slice(0,12));
  }
  const before = structuredClone(f.messages);
  const original = f.snapshot();
  const normalize = () => f.archive.normalize(f.messages, scope, new Set([scope.runId]), {
    purpose:'main',requestProjection:true,retainReadPages:true,actProgress:progress,
    contextWindowTokens:128000,maxOutputTokens:16384,sourceByteLimit:34000,actReplayBytes:120000,
  });
  const normal = normalize();
  assert.equal(kept(normal).length,12);
  progress.generation('length',16384,0,0);
  const retry = normalize();
  assert.deepEqual(retry,normal);
  assertPairs(retry);
  assert.equal(retry.filter(x=>x.role==='toolResult').length,refs.length);
  assert(!JSON.stringify(retry).includes('archivedOnly'));
  for (let i=0;i<refs.length;i++)
    assert(JSON.stringify(retry).includes('start-'+i+'-'+('x'.repeat(3900))+'-end-'+i+'!'));
  assert.deepEqual(f.messages,before);
  assert.deepEqual(f.snapshot(),original);
});
