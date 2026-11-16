import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { normalizeContext, type AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { gatewayModel } from '../apps/agent/provider.ts';
import {
  ConversationMeasurement,
  CONVERSATION_MEASUREMENT_KIND,
  type MeasurementRequestWitness,
} from '../apps/agent/conversation-measurement.ts';
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-measurement-v2-'));
  const store = new Store(join(dir, 'fixture.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const scope = {
    ownerId: 'owner',
    projectId: 'project',
    sessionId: 'session',
    runId: 'ordinary-run',
  };
  const model = gatewayModel('http://127.0.0.1');
  const physical = model.provider.slice('lightmao:'.length);
  const tools = [
    {
      name: 'observe',
      description: 'Current tool',
      parameters: { type: 'object', properties: {} },
    },
  ];
  const context = normalizeContext({
    systemPrompt: 'Keep Goal and unknown receipts.',
    tools,
    messages: [{ role: 'user', content: 'Current ordinary input.', timestamp: 1 }],
  });
  const wire = {
    model: 'doubao',
    messages: [
      { role: 'system', content: 'Keep Goal and unknown receipts.' },
      { role: 'user', content: 'Current ordinary input.' },
    ],
    tools: tools.map((fn) => ({ type: 'function', function: fn })),
    max_tokens: 128000,
  };
  const segments = [{ hash: hash('actual ordinary footprint'), bytes: 695309 }];
  let current = true,
    ordinary = true;
  const tracker = new ConversationMeasurement({ store, scope, isCurrent: () => current });
  const hooks = tracker.hooks(() => ordinary);
  const witness: MeasurementRequestWitness = {
    scope,
    spanId: 'ordinary-span',
    phase: 'conversation',
    model,
    context,
    wire,
    baselinePayload: wire,
  };
  const response = {
    status: 200,
    headers: {
      'x-request-id': 'backend-request',
      'x-lightmao-model-id': encodeURIComponent(physical),
      'x-lightmao-model-revision': '2',
    },
  };
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'Observed result; no acceptance granted.' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: 'stop',
    timestamp: 2,
    usage: {
      input: 175325,
      cacheRead: 4096,
      cacheWrite: 0,
      output: 192,
      totalTokens: 179613,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const prepare = () => tracker.prepare(context.messages, tools, segments, physical, 2);
  const bind = () => {
    hooks.onRequest!(witness);
    hooks.onHttpRequest!({ spanId: witness.spanId, bodySha256: hash(wire) });
    hooks.onResponse!({ spanId: witness.spanId, response, model });
  };
  return {
    dir,
    store,
    scope,
    model,
    physical,
    tools,
    context,
    wire,
    segments,
    tracker,
    hooks,
    witness,
    response,
    message,
    prepare,
    bind,
    current: (v: boolean) => {
      current = v;
    },
    ordinary: (v: boolean) => {
      ordinary = v;
    },
  };
}

test('v3 appends exactly one prepared ordinary sample with actual HTTP/200 physical-header evidence; legacy raw remains unchanged', async (t) => {
  const f = await fixture(t);
  f.store.put('conversation-measurement', f.scope.ownerId, {
    id: f.scope.sessionId,
    projectId: f.scope.projectId,
    modelKey: f.physical,
    actualTokens: 8262,
    segments: f.segments,
  });
  const original = f.store.db
    .prepare("SELECT data FROM records WHERE kind='conversation-measurement' AND id=?")
    .get(f.scope.sessionId);
  assert.equal(f.tracker.read(f.physical, 2), undefined);
  f.prepare();
  f.bind();
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  const row = f.tracker.read(f.physical, 2)!;
  assert(row);
  assert.equal(row.actualTokens, 179421);
  assert.equal(row.modelRevision, 2);
  assert.equal(row.requestBodySha256, hash(f.wire));
  assert.equal(row.observedBodySha256, row.requestBodySha256);
  assert.deepEqual(row.segments, f.segments);
  const signed = JSON.stringify(row);
  f.message.usage.input = 8262;
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  assert.equal(JSON.stringify(f.tracker.read(f.physical, 2)), signed);
  assert.deepEqual(
    f.store.db
      .prepare("SELECT data FROM records WHERE kind='conversation-measurement' AND id=?")
      .get(f.scope.sessionId),
    original,
  );
});

test('persisted v3 reopens owner/project/session scoped, and optional cache write failure cannot turn a model reply into an unknown result', async (t) => {
  const f = await fixture(t);
  f.prepare();
  f.bind();
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  const reopened = new Store(join(f.dir, 'fixture.sqlite'));
  try {
    const good = new ConversationMeasurement({
      store: reopened,
      scope: { ...f.scope, runId: 'next-run' },
      isCurrent: () => true,
    });
    assert.equal(good.read(f.physical, 2)?.actualTokens, 179421);
    for (const key of ['ownerId', 'projectId', 'sessionId'] as const) {
      const foreign = new ConversationMeasurement({
        store: reopened,
        scope: { ...f.scope, [key]: 'foreign' },
        isCurrent: () => true,
      });
      assert.equal(foreign.read(f.physical, 2), undefined);
    }
  } finally {
    reopened.close();
  }
  const failed = await fixture(t);
  failed.prepare();
  failed.bind();
  t.mock.method(failed.store, 'put', () => {
    throw Error('Synthetic optional cache write failure');
  });
  failed.hooks.onResult!({ spanId: failed.witness.spanId, message: failed.message });
  assert.doesNotThrow(() => failed.tracker.observe(failed.message));
  assert.equal(failed.tracker.read(failed.physical, 2), undefined);
});

test('message event and Trace-result ordering can reverse without borrowing another request or granting an unbound sample', async (t) => {
  const f = await fixture(t);
  f.prepare();
  f.bind();
  f.tracker.observe(f.message);
  assert.equal(f.tracker.read(f.physical, 2), undefined);
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  assert.equal(f.tracker.read(f.physical, 2)?.actualTokens, 179421);
});

test('v3 appends newer scoped samples without replacing old samples or migrating valid v1/v2 rows', async (t) => {
  const f = await fixture(t);
  f.prepare();
  f.bind();
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  const first = f.tracker.read(f.physical, 2)!;
  assert.equal(first.protocol, 'conversation-measurement-v3');
  assert.equal(first.id, `${f.scope.runId}:${first.spanId}:${first.requestBodySha256}`);
  const before = JSON.stringify(first);
  const wire2 = { ...f.wire, max_tokens: 8192 };
  const span2 = 'second-ordinary-span';
  f.prepare();
  f.hooks.onRequest!({ ...f.witness, spanId: span2, wire: wire2, baselinePayload: wire2 });
  f.hooks.onHttpRequest!({ spanId: span2, bodySha256: hash(wire2) });
  f.hooks.onResponse!({
    spanId: span2,
    response: {
      ...f.response,
      headers: { ...f.response.headers, 'x-request-id': 'second-request' },
    },
    model: f.model,
  });
  const message = { ...f.message, usage: { ...f.message.usage, input: 175326 } };
  f.hooks.onResult!({ spanId: span2, message });
  f.tracker.observe(message);
  assert.equal(f.store.list(CONVERSATION_MEASUREMENT_KIND, f.scope.ownerId).length, 2);
  assert.equal(f.tracker.read(f.physical, 2)?.spanId, span2);
  assert.equal(
    JSON.stringify(f.store.get(CONVERSATION_MEASUREMENT_KIND, first.id, f.scope.ownerId)),
    before,
  );
  const other = await fixture(t);
  const { sha256: _oldSignature, ...oldBody } = {
    ...first,
    id: other.scope.sessionId,
    protocol: 'conversation-measurement-v2',
  };
  const v2 = { ...oldBody, sha256: hash(oldBody) };
  const v1 = {
    id: other.scope.sessionId,
    projectId: other.scope.projectId,
    modelKey: other.physical,
    actualTokens: 8262,
    segments: other.segments,
  };
  other.store.put('conversation-measurement', other.scope.ownerId, v1);
  other.store.put('conversation-measurement-v2', other.scope.ownerId, v2);
  const legacy = other.store.db
    .prepare(
      "SELECT kind,data FROM records WHERE kind IN ('conversation-measurement','conversation-measurement-v2') ORDER BY kind",
    )
    .all();
  assert.equal(
    other.tracker.read(other.physical, 2),
    undefined,
    'No legacy migration or cold shortcut',
  );
  other.prepare();
  other.bind();
  other.hooks.onResult!({ spanId: other.witness.spanId, message: other.message });
  other.tracker.observe(other.message);
  assert.deepEqual(
    other.store.db
      .prepare(
        "SELECT kind,data FROM records WHERE kind IN ('conversation-measurement','conversation-measurement-v2') ORDER BY kind",
      )
      .all(),
    legacy,
  );
  assert.equal(other.tracker.read(other.physical, 2)?.protocol, 'conversation-measurement-v3');
});

test('a small progress report cannot overwrite a large ordinary footprint even with identical usage/provider metadata', async (t) => {
  const f = await fixture(t);
  f.prepare();
  f.bind();
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  const before = JSON.stringify(f.tracker.read(f.physical, 2));
  f.prepare();
  f.ordinary(false);
  const report = {
    ...f.message,
    usage: { ...f.message.usage, input: 8262, cacheRead: 0, output: 549, totalTokens: 8811 },
  };
  f.hooks.onRequest!({
    ...f.witness,
    spanId: 'report-span',
    wire: { messages: [{ role: 'user', content: 'Report' }] },
    baselinePayload: { messages: [{ role: 'user', content: 'Report' }] },
  });
  f.hooks.onResult!({ spanId: 'report-span', message: report });
  f.tracker.observe(report);
  assert.equal(JSON.stringify(f.tracker.read(f.physical, 2)), before);
});

test('missing/foreign/malformed physical headers, revisions and non200 responses never establish a calibration', async (t) => {
  for (const change of [
    { headers: {} },
    { headers: { ...(await fixture(t)).response.headers, 'x-lightmao-model-id': '%ZZ' } },
    {
      headers: {
        'x-request-id': 'backend',
        'x-lightmao-model-id': 'another-model',
        'x-lightmao-model-revision': '2',
      },
    },
    {
      headers: {
        'x-request-id': 'backend',
        'x-lightmao-model-id': 'deepseek-v4-1-flash-261017',
        'x-lightmao-model-revision': '3',
      },
    },
    {
      headers: {
        'x-request-id': 'backend',
        'x-lightmao-model-id': 'deepseek-v4-1-flash-261017',
        'x-lightmao-model-revision': 'NaN',
      },
    },
    { status: 500 },
  ]) {
    const f = await fixture(t);
    f.prepare();
    f.hooks.onRequest!(f.witness);
    f.hooks.onHttpRequest!({ spanId: f.witness.spanId, bodySha256: hash(f.wire) });
    f.hooks.onResponse!({
      spanId: f.witness.spanId,
      response: { ...f.response, ...change },
      model: f.model,
    });
    f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
    f.tracker.observe(f.message);
    assert.equal(f.tracker.read(f.physical, 2), undefined);
  }
});

test('no dispatch, foreign scope/model/span, changed projection/tool/wire and appended unprepared input fail closed', async (t) => {
  const cases = ['no-dispatch', 'scope', 'model', 'projection', 'tools', 'wire', 'body', 'span'];
  for (const scenario of cases) {
    const f = await fixture(t);
    f.prepare();
    let w = f.witness;
    if (scenario === 'scope') w = { ...w, scope: { ...w.scope, runId: 'other-run' } };
    if (scenario === 'model') w = { ...w, model: { ...w.model, provider: 'lightmao:foreign' } };
    if (scenario === 'projection')
      w = {
        ...w,
        context: normalizeContext({
          messages: [
            ...w.context.messages,
            { role: 'user', content: 'Unprepared observation', timestamp: 3 },
          ],
        }),
      };
    if (scenario === 'tools') w = { ...w, wire: { ...f.wire, tools: [] } };
    if (scenario === 'wire')
      w = {
        ...w,
        wire: {
          ...f.wire,
          messages: [{ role: 'user', content: 'Host changed input after prepare' }],
        },
      };
    f.hooks.onRequest!(w);
    if (scenario !== 'no-dispatch')
      f.hooks.onHttpRequest!({
        spanId: w.spanId,
        bodySha256: scenario === 'body' ? '0'.repeat(64) : hash(f.wire),
      });
    f.hooks.onResponse!({ spanId: w.spanId, response: f.response, model: f.model });
    f.hooks.onResult!({
      spanId: scenario === 'span' ? 'foreign-span' : w.spanId,
      message: f.message,
    });
    f.tracker.observe(f.message);
    assert.equal(f.tracker.read(f.physical, 2), undefined, scenario);
  }
});

test('errors, missing/zero usage, foreign messages, stale callbacks and mutation of persisted samples cannot calibrate', async (t) => {
  for (const scenario of ['error', 'zero', 'foreign', 'stale']) {
    const f = await fixture(t);
    f.prepare();
    f.bind();
    const m = { ...f.message, usage: { ...f.message.usage } };
    if (scenario === 'error') m.stopReason = 'error';
    if (scenario === 'zero') {
      m.usage.input = 0;
      m.usage.cacheRead = 0;
    }
    if (scenario === 'foreign') m.provider = 'lightmao:foreign';
    if (scenario === 'stale') f.current(false);
    f.hooks.onResult!({ spanId: f.witness.spanId, message: m });
    f.tracker.observe(m);
    assert.equal(f.tracker.read(f.physical, 2), undefined, scenario);
  }
  const f = await fixture(t);
  f.prepare();
  f.bind();
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
  const row = f.tracker.read(f.physical, 2)!;
  assert(row);
  assert.equal(f.tracker.read(f.physical, 1), undefined);
  assert.equal(f.tracker.read('foreign', 2), undefined);
  assert.throws(
    () =>
      f.store.put(CONVERSATION_MEASUREMENT_KIND, f.scope.ownerId, { ...row, actualTokens: 8262 }),
    /immutable conversation measurement/,
  );
  assert.throws(
    () => f.store.remove(CONVERSATION_MEASUREMENT_KIND, row.id, f.scope.ownerId),
    /immutable conversation measurement/,
  );
  assert.equal(f.tracker.read(f.physical, 2)?.actualTokens, 179421);
});

async function reorderedToolsFixture(t: TestContext) {
  const f = await fixture(t);
  f.tools.push(
    {
      name: 'export_reference_frame',
      description: 'Export the actual selected reference frame; no acceptance.',
      parameters: {
        type: 'object',
        properties: { frameId: { type: 'string', pattern: '^frame-\\d+$' } },
      },
    },
    {
      name: 'evaluate_game_visuals',
      description: 'Compare real saved frames; unknown receipts remain unknown.',
      parameters: {
        type: 'object',
        properties: { referenceId: { type: 'string' } },
      },
    },
  );
  const system = f.context.messages[0];
  assert.equal(system.role, 'system');
  assert(system.role === 'system');
  const context = normalizeContext({
    messages: [{ ...system, toolsAdded: f.tools.toReversed() }, ...f.context.messages.slice(1)],
  });
  const wire = {
    ...f.wire,
    tools: [f.tools[1], f.tools[2], f.tools[0]].map((fn) => ({ type: 'function', function: fn })),
  };
  return { ...f, context, wire, witness: { ...f.witness, context, wire, baselinePayload: wire } };
}
function completeReordered(
  f: Awaited<ReturnType<typeof reorderedToolsFixture>>,
  bodyHash = hash(f.wire),
) {
  f.hooks.onRequest!(f.witness);
  f.hooks.onHttpRequest!({ spanId: f.witness.spanId, bodySha256: bodyHash });
  f.hooks.onResponse!({ spanId: f.witness.spanId, response: f.response, model: f.model });
  f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
  f.tracker.observe(f.message);
}

test('different prepared, transcript and actual wire tool order keeps one exact bound sample without rewriting any array or receipt hash', async (t) => {
  const f = await reorderedToolsFixture(t);
  const before = JSON.stringify({ prepared: f.tools, context: f.context, wire: f.wire });
  f.tracker.prepare(f.context.messages, f.tools, f.segments, f.physical, 2);
  completeReordered(f);
  const sample = f.tracker.read(f.physical, 2)!;
  assert(sample);
  assert.equal(sample.preparedToolsSha256, hash(f.tools));
  assert.notEqual(sample.preparedToolsSha256, hash(f.wire.tools.map((tool) => tool.function)));
  assert.equal(sample.requestBodySha256, hash(f.wire));
  assert.equal(sample.requestBodySha256, sample.observedBodySha256);
  assert.equal(sample.actualTokens, 179421);
  assert.equal(JSON.stringify({ prepared: f.tools, context: f.context, wire: f.wire }), before);
  const original = JSON.stringify(sample);
  f.tracker.observe(f.message);
  assert.equal(JSON.stringify(f.tracker.read(f.physical, 2)), original);
  assert.equal(f.store.list(CONVERSATION_MEASUREMENT_KIND).length, 1);
});

test('order-independent tool comparison still rejects duplicate, missing, extra and changed complete definitions at every boundary', async (t) => {
  const scenarios = [
    'prepared-duplicate',
    'sdk-description',
    'sdk-schema',
    'sdk-missing',
    'sdk-extra',
    'wire-duplicate',
    'wire-description',
    'wire-nested-schema',
    'wire-missing',
    'wire-extra',
  ];
  for (const scenario of scenarios)
    await t.test(scenario, async (subtest) => {
      const f = await reorderedToolsFixture(subtest);
      if (scenario === 'prepared-duplicate') f.tools.push(f.tools[0]);
      f.tracker.prepare(f.context.messages, f.tools, f.segments, f.physical, 2);
      const head = f.context.messages[0];
      assert(head.role === 'system' && head.toolsAdded);
      if (scenario.startsWith('sdk-')) {
        head.toolsAdded = structuredClone(head.toolsAdded);
        if (scenario === 'sdk-description') head.toolsAdded[0].description += ' changed authority';
        if (scenario === 'sdk-schema')
          head.toolsAdded[0].parameters = {
            type: 'object',
            properties: { forbidden: { type: 'boolean' } },
          };
        if (scenario === 'sdk-missing') head.toolsAdded.pop();
        if (scenario === 'sdk-extra')
          head.toolsAdded.push({ ...head.toolsAdded[0], name: 'undeclared_extra' });
      }
      if (scenario.startsWith('wire-')) {
        f.wire.tools = structuredClone(f.wire.tools);
        if (scenario === 'wire-duplicate') f.wire.tools.push(f.wire.tools[0]);
        if (scenario === 'wire-description')
          f.wire.tools[0].function.description += ' changed authority';
        if (scenario === 'wire-nested-schema')
          f.wire.tools[0].function.parameters = {
            type: 'object',
            properties: { frameId: { type: 'number' } },
          };
        if (scenario === 'wire-missing') f.wire.tools.pop();
        if (scenario === 'wire-extra')
          f.wire.tools.push({
            ...f.wire.tools[0],
            function: { ...f.wire.tools[0].function, name: 'undeclared_extra' },
          });
      }
      completeReordered(f);
      assert.equal(f.tracker.read(f.physical, 2), undefined);
      assert.equal(f.store.list(CONVERSATION_MEASUREMENT_KIND).length, 0);
    });
});

test('an equivalent reordered tool set cannot substitute an old body hash, physical revision, span, scope, report or unverified usage', async (t) => {
  for (const scenario of ['body', 'revision', 'model', 'span', 'scope', 'report', 'usage'])
    await t.test(scenario, async (subtest) => {
      const f = await reorderedToolsFixture(subtest);
      f.tracker.prepare(f.context.messages, f.tools, f.segments, f.physical, 2);
      if (scenario === 'revision') f.response.headers['x-lightmao-model-revision'] = '3';
      if (scenario === 'model') f.response.headers['x-lightmao-model-id'] = 'kimi-k3-1-pro-261024';
      if (scenario === 'span') f.witness.spanId = 'foreign-span';
      if (scenario === 'scope') f.witness.scope = { ...f.scope, sessionId: 'foreign-session' };
      if (scenario === 'report') f.ordinary(false);
      if (scenario === 'usage') f.message.usage.cacheRead = -1;
      if (scenario === 'span') {
        f.hooks.onRequest!({ ...f.witness, spanId: 'original-span' });
        f.hooks.onHttpRequest!({ spanId: f.witness.spanId, bodySha256: hash(f.wire) });
        f.hooks.onResponse!({ spanId: f.witness.spanId, response: f.response, model: f.model });
        f.hooks.onResult!({ spanId: f.witness.spanId, message: f.message });
        f.tracker.observe(f.message);
      } else
        completeReordered(
          f,
          scenario === 'body'
            ? hash({ ...f.wire, tools: f.wire.tools.toReversed() })
            : hash(f.wire),
        );
      assert.equal(f.tracker.read(f.physical, 2), undefined);
      assert.equal(f.store.list(CONVERSATION_MEASUREMENT_KIND).length, 0);
    });
});
