import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeContext, type AssistantMessage } from '@earendil-works/pi-ai';
import { Store } from '../packages/shared/store.ts';
import { gatewayModel, arkStream } from '../apps/agent/provider.ts';
import { TraceService } from '../apps/agent/trace.ts';
import {
  finalModelRequestBudget,
  finalModelRequestPayload,
} from '../apps/agent/model-request-budget.ts';
import {
  WireCalibrationTracker,
  calibratedWireInput,
} from '../apps/agent/model-wire-calibration.ts';
import { modelProtocolPayload } from '../packages/shared/model-protocol.ts';

const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const model = gatewayModel('http://127.0.0.1', 258000, 128000, undefined, 1);
const headers = {
  'content-type': 'text/event-stream',
  'x-lightmao-model-id': model.provider.slice('lightmao:'.length),
  'x-lightmao-model-revision': '1',
  'x-request-id': 'native-fixture-response',
};
const first = {
  model: 'doubao',
  max_tokens: 16000,
  messages: [
    {
      role: 'system',
      content: 'Goal unchanged.\n\n' + 'source'.repeat(34000) + '\n\nTimestamp: old',
    },
    { role: 'user', content: 'Recreate the video.' },
  ],
};
const next = {
  ...first,
  max_tokens: 128000,
  messages: [
    {
      ...first.messages[0],
      content: first.messages[0].content.replace('Timestamp: old', 'Timestamp: new'),
    },
    ...first.messages.slice(1),
    { role: 'user', content: 'new tool result '.repeat(4500) },
  ],
};
const result = (): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'Next experiment.' }],
  provider: model.provider,
  api: model.api,
  model: model.id,
  timestamp: 2,
  stopReason: 'stop',
  usage: {
    input: 60000,
    cacheRead: 20000,
    cacheWrite: 0,
    output: 12,
    totalTokens: 80012,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
function observe(
  tracker: WireCalibrationTracker,
  change?: (value: { digest: string; headers: typeof headers; message: AssistantMessage }) => void,
) {
  const value = { digest: hash(first), headers: { ...headers }, message: result() };
  change?.(value);
  const r = tracker.begin(model);
  r.request(first);
  r.httpRequest(value.digest);
  r.response({ status: 200, headers: value.headers });
  r.result(value.message);
}

test('verified wire usage survives refreshed policy and charges all new fragments without subtracting removed input', () => {
  const tracker = new WireCalibrationTracker();
  observe(tracker);
  const calibration = tracker.read(model)!;
  assert(calibration);
  assert.throws(() => finalModelRequestPayload(next, model));
  const budget = finalModelRequestBudget(next, model, undefined, { calibration });
  assert.equal(budget.estimateSource, 'observed_wire_plus_additions');
  assert(budget.inputTokens >= 80000 + Buffer.byteLength(next.messages.at(-1)!.content));
  assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 258000);
  assert(budget.outputTokens > 64000);
  const guarded = finalModelRequestPayload(next, model, undefined, { calibration });
  assert.deepEqual(
    finalModelRequestPayload(guarded, model),
    guarded,
    'Second provider guard retains the exact witness',
  );
  assert.throws(
    () => finalModelRequestPayload(JSON.parse(JSON.stringify(guarded)), model),
    'No JSON-authored calibration',
  );
  assert.throws(() =>
    finalModelRequestPayload(guarded, {
      ...model,
      headers: { 'X-Lightmao-Expected-Model-Revision': '2' },
    }),
  );
  const without = calibratedWireInput({ ...first, messages: [] }, model, calibration)!;
  assert(without >= 80000, 'Removed input never gives speculative token credit');
  const duplicate = calibratedWireInput(
    { ...first, messages: [...first.messages, ...first.messages] },
    model,
    calibration,
  )!;
  assert(duplicate > 280000, 'Exact original multiplicity is retained');
  assert.throws(() =>
    finalModelRequestPayload(
      { ...next, tools: [{ description: 'x'.repeat(300000) }] },
      model,
      undefined,
      { calibration },
    ),
  );
  guarded.messages = [{ role: 'system', content: 'x'.repeat(500000) }];
  assert.throws(
    () => finalModelRequestPayload(guarded, model),
    'Mutating the original object invalidates its witness',
  );
});

test('unknown transport, model/revision mismatch, missing usage and failed results cannot calibrate', () => {
  for (const change of [
    (v: any) => {
      v.digest = 'wrong';
    },
    (v: any) => {
      v.headers['x-lightmao-model-id'] = 'another-model';
    },
    (v: any) => {
      v.headers['x-lightmao-model-revision'] = '2';
    },
    (v: any) => {
      delete v.headers['x-request-id'];
    },
    (v: any) => {
      v.message.stopReason = 'error';
    },
    (v: any) => {
      v.message.provider = 'lightmao:foreign';
    },
    (v: any) => {
      v.message.usage.totalTokens = 0;
    },
    (v: any) => {
      v.message.usage.input = -1;
    },
  ]) {
    const tracker = new WireCalibrationTracker();
    observe(tracker, change);
    assert.equal(tracker.read(model), undefined);
  }
  const tracker = new WireCalibrationTracker();
  observe(tracker);
  assert.equal(tracker.read({ ...model, baseUrl: 'http://other/api/v1' }), undefined);
  assert.equal(new WireCalibrationTracker().read(model), undefined, 'No cross-run sharing');
});

test('Kimi calibration binds the normalized transport and accounts for new Unicode content', () => {
  const kimi = gatewayModel('http://127.0.0.1', 258000, 32768, 'kimi-k3-1-pro-261024', 3);
  const tracker = new WireCalibrationTracker(),
    request = tracker.begin(kimi);
  request.request(first);
  request.httpRequest(
    hash(modelProtocolPayload('kimi-k3-1-pro-261024', first, { combinedOutputTokens: 16000 })),
  );
  request.response({
    status: 200,
    headers: {
      ...headers,
      'x-lightmao-model-id': 'kimi-k3-1-pro-261024',
      'x-lightmao-model-revision': '3',
    },
  });
  request.result({ ...result(), provider: kimi.provider });
  const sample = tracker.read(kimi)!;
  assert(sample);
  const content = '技能释放✨\n\n' + '角色身体对齐'.repeat(1000);
  const budget = calibratedWireInput(
    { ...first, messages: [...first.messages, { role: 'user', content }] },
    kimi,
    sample,
  )!;
  assert(budget >= sample.actualInputTokens + Buffer.byteLength(content));
  assert.equal(
    sample.requestBodySha256,
    hash(modelProtocolPayload('kimi-k3-1-pro-261024', first, { combinedOutputTokens: 16000 })),
  );
});

test('real SDK and Trace carry calibrated budget through both guards after a newer system timestamp', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-wire-budget-'));
  const store = new Store(join(dir, 'fixture.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const traces = new TraceService(store);
  traces.start({ owner: 'owner', project: 'project', session: 'session', run: 'run' });
  const stream = traces.wrap('owner', 'run', arkStream('fixture-token'));
  const captured: any[] = [];
  const transport: typeof fetch = async (_url, init) => {
    captured.push(JSON.parse(String(init?.body)));
    return new Response(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'Next experiment.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 80000, completion_tokens: 12, total_tokens: 80012 },
        }) +
        '\n\ndata: [DONE]\n\n',
      { headers },
    );
  };
  const initial = normalizeContext({
    systemPrompt: first.messages[0].content,
    messages: [{ role: 'user', content: first.messages[1].content, timestamp: 1 }],
  });
  const r1 = await stream(model, initial, { fetch: transport }).result();
  assert.equal(r1.stopReason, 'stop');
  const current = normalizeContext({
    systemPrompt: next.messages[0].content,
    messages: [
      { role: 'user', content: first.messages[1].content, timestamp: 1 },
      r1,
      { role: 'user', content: next.messages.at(-1)!.content, timestamp: Date.now() },
    ],
  });
  current.messages[0].timestamp = Date.now() + 1000;
  const r2 = await stream(model, current, { fetch: transport }).result();
  assert.equal(r2.stopReason, 'stop', r2.errorMessage);
  assert.equal(captured.length, 2, 'Exactly one submission per turn, no retry');
  const event = traces
    .page('owner', 'run', 0, 100)
    .events.filter((e) => e.kind === 'context.budget')
    .at(-1)!;
  const budget = traces.payloadValue('owner', 'run', event.payloadRef!) as any;
  assert.equal(budget.estimateSource, 'observed_wire_plus_additions');
  assert.equal(captured[1].max_tokens, budget.outputTokens);
  assert.equal(budget.calibration.requestBodySha256, hash(captured[0]));
  assert.equal(budget.calibration.actualInputTokens, 80000);
  assert(budget.inputTokens + captured[1].max_tokens + 4096 <= 258000);
  const switched = await stream(
    { ...model, headers: { 'X-Lightmao-Expected-Model-Revision': '2' } },
    current,
    { fetch: transport },
  ).result();
  assert.equal(switched.stopReason, 'error');
  assert.equal(captured.length, 2, 'A new revision requires its own observed usage');
});

test('blank lines inside one textual tool receipt do not spend hundreds of frame reserves', () => {
  const tracker = new WireCalibrationTracker();
  observe(tracker);
  const calibration = tracker.read(model)!;
  const text = ('unit' + 'x'.repeat(90) + '\n\n').repeat(500);
  const tool = { role:'tool', tool_call_id:'read-report', content:text };
  const payload = { ...first, messages:[...first.messages, tool] };
  const budget = finalModelRequestBudget(payload, model, undefined, {calibration});
  const charged = budget.inputTokens - calibration.actualInputTokens;
  const size = Buffer.byteLength(JSON.stringify(tool));
  assert.equal(budget.estimateSource, 'observed_wire_plus_additions');
  assert(charged >= size && charged < size + 1800);
  assert.equal(budget.outputTokens, 16000);
  const twice = calibratedWireInput({...payload, messages:[...payload.messages,tool]}, model, calibration)!;
  assert(twice >= budget.inputTokens + size);
  assert.throws(() => finalModelRequestPayload(payload, model), 'no calibration means no discount');
  assert.throws(() => finalModelRequestPayload({...payload, messages:[...payload.messages,
    { ...tool, content:'x'.repeat(260000) }]}, model, undefined, {calibration}));
});
