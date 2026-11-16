import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import {
  CONVERSATION_MEASUREMENT_KIND,
  type ConversationMeasurementSample,
} from '../apps/agent/conversation-measurement.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { seedConversation } from './fixtures/conversation.ts';

const text = (value: unknown) =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((x) => (x?.type === 'text' ? x.text : '')).join('\n')
      : '';
function sse(res: ServerResponse, delta: object, promptTokens: number) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const frame = (part: object, finish: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'measurement-fixture',
      model: 'fixture',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish
        ? {
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: 25,
              total_tokens: promptTokens + 25,
            },
          }
        : {}),
    }) +
    '\n\n';
  res.end(frame(delta, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
}

async function measurementScenario(
  t: TestContext,
  expandedTools = false,
  reorderedHistory = false,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-measurement-agent-')));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  const requests: { report: boolean; promptTokens: number; tools: number; maxTokens: number }[] =
    [];
  const errors: string[] = [];
  const declaredToolsets: { name: string; description: string; parameters: any }[][] = [];
  let planInput: unknown;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const system = body.messages
        .filter((m: { role: string }) => ['system', 'developer'].includes(m.role))
        .map((m: { content: unknown }) => text(m.content))
        .join('\n');
      const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
      if (system.startsWith('LIGHTMAO_SUMMARY_V1\n')) {
        assert.equal(body.tools?.length ?? 0, 0);
        const input = JSON.parse(text(body.messages.findLast((message: { role: string }) =>
          message.role === 'user').content));
        const user = input.sourceParts.find((part: { role: string; text: string }) =>
          part.role === 'user' && part.text.includes('HISTORY_ONLY_CONSTRAINT'));
        sse(res, { role: 'assistant', content: JSON.stringify({ items: [
          ...input.previous.map((item: { kind: string; text: string; sourceRef: string }) => ({
            kind: item.kind, text: item.text, sourceRefs: [item.sourceRef],
          })),
          ...(user ? [{ kind: 'constraint',
            text: 'HISTORY_ONLY_CONSTRAINT 用户约束：不要修改原始工程，先检查再处理。',
            sourceRefs: [user.sourceRef] }] : []),
          { kind: 'reported', text: '历史轮次仅报告检查结果，真实运行证据仍待采集。',
            sourceRefs: input.sourceParts.map((part: { sourceRef: string }) => part.sourceRef) },
        ] }) }, 1000);
        return;
      }
      const choice = body.tool_choice?.function?.name;
      if (!report && body.tools?.length >= 55)
        declaredToolsets.push(
          body.tools.map((tool: any) => ({
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          })),
        );
      if (choice === 'update_plan') {
        requests.push({
          report: false,
          promptTokens: 12048,
          tools: body.tools?.length || 0,
          maxTokens: body.max_tokens,
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'data: ' +
            JSON.stringify({
              id: 'plan-fixture',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'plan-call',
                        type: 'function',
                        function: { name: 'update_plan', arguments: JSON.stringify(planInput) },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\ndata: ' +
            JSON.stringify({
              id: 'plan-fixture',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 12048, completion_tokens: 25, total_tokens: 12073 },
            }) +
            '\n\ndata: [DONE]\n\n',
        );
        return;
      }
      const tokens = report ? 8262 : 179421;
      requests.push({
        report,
        promptTokens: tokens,
        tools: body.tools?.length || 0,
        maxTokens: body.max_tokens,
      });
      sse(
        res,
        {
          role: 'assistant',
          content: report
            ? JSON.stringify({ summary: '已完成当前只读核对，原目标与后续运行验收仍未完成。' })
            : '已核对当前资料；原目标仍未完成，下一轮继续独立实现与验证。',
        },
        tokens,
      );
    } catch (e) {
      errors.push(String(e));
      if (!res.headersSent) res.writeHead(500);
      res.end('fixture rejected');
    }
  });
  t.after(async () => {
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>((r) => upstream.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: 'synthetic-key',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: dir,
    apiUrl: 'http://127.0.0.1:' + (api.app.server.address() as { port: number }).port,
    tickMs: 60000,
    // Declaration-only fixture: no engine tool is called. A configured host
    // executable keeps the two Godot declarations in the real authorized pool.
    godotPath: expandedTools ? process.execPath : undefined,
  });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = login.user.id;
  const headers = { authorization: 'Bearer ' + login.token };
  if (expandedTools)
    for (const id of [
      'writer',
      'assets',
      'perception',
      'playtest',
      'image-generation',
      'video-generation',
      'godot',
    ]) {
      const enabled: { statusCode: number; body: string } = await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/' + id,
        headers,
        payload: { installed: true, enabled: true },
      });
      assert.equal(enabled.statusCode, 200, enabled.body);
    }
  assert.equal(
    (await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })).statusCode,
    200,
  );
  const p = (
    await local.app.inject({
      method: 'POST',
      url: '/local/projects',
      headers,
      payload: { name: 'Measurement source binding', engine: 'Web' },
    })
  ).json();
  const s = (
    await local.app.inject({
      method: 'POST',
      url: '/local/sessions',
      headers,
      payload: { projectId: p.id },
    })
  ).json();
  const goal = local.workflows.create(
    owner,
    s.id,
    p.id,
    '核对已有模块后继续独立实现，不宣称验收通过' +
      (expandedTools
        ? '；协作实现游戏源码、参考视觉、角色图片与生成视频；既有事实仍需核验'.repeat(70)
        : ''),
    'ark',
    { evidencePolicy: 'artifact' },
  );
  planInput = {
    objective: goal.objective,
    contractHash: goal.contractHash,
    steps: [
      {
        id: 'observe',
        text: '核对资料后继续实现',
        acceptance: '真实运行证据仍待采集',
        status: 'in_progress',
      },
    ],
  };
  if (!expandedTools)
    local.workflows.plan(
      owner,
      s.id,
      p.id,
      planInput as Parameters<typeof local.workflows.plan>[3],
    );
  if (expandedTools) {
    // Advance actual workflow rounds in this disposable fixture, rather than
    // inventing a needsPlanRefresh flag or bypassing the real plan-window gate.
    const history = seedConversation(local.store, owner, s.id, 6, 6000);
    for (const item of history.slice(0, 4)) {
      local.workflows.begin(owner, goal.id, item.runId);
      const prior = local.store.get<Run>('run', item.runId, owner)!;
      const completed = { ...prior, goalId: goal.id };
      local.store.put('run', owner, completed);
      local.workflows.finishRun(owner, completed);
    }
  }
  // Replayed ordinary requests use an unconfigured supervisor across two Main
  // runs. The other cases configure the real progress-report boundary.
  if (!reorderedHistory)
    local.workflows.enableSupervision(owner, s.id, { intervalRounds: expandedTools ? 2 : 1 });
  const legacy = {
    id: s.id,
    projectId: p.id,
    modelKey: 'deepseek-v4-1-flash-261017',
    actualTokens: 8262,
    segments: [{ hash: 'a'.repeat(64), bytes: 695309 }],
  };
  local.store.put('conversation-measurement', owner, legacy);
  const legacyRaw = local.store.db
    .prepare("SELECT data FROM records WHERE kind='conversation-measurement' AND id=?")
    .get(s.id);
  const started = await local.app.inject({
    method: 'POST',
    url: `/local/sessions/${s.id}/runs`,
    headers,
    payload: { mode: 'ark', workMode: 'goal', goalId: goal.id, prompt: '继续' },
  });
  assert.equal(started.statusCode, 200, started.body);
  const run = started.json<Run>();
  const until = Date.now() + 12000;
  while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < until)
    await delay(10);
  const completed = local.store.get<Run>('run', run.id, owner)!;
  assert.equal(completed.status, 'completed', completed.error);
  assert.deepEqual(errors, []);
  if (!reorderedHistory) assert(requests.some((r) => r.report));
  assert(requests.some((r) => !r.report && r.promptTokens === 179421));
  if (expandedTools) {
    assert.equal(requests[0].tools, 1, 'The actual plan gate must precede expansion');
    assert(
      requests.some((r) => !r.report && r.tools >= 55),
      'The next actual Main request declares the full authorized tools: ' +
        JSON.stringify(requests),
    );
    assert.equal(completed.historyContext?.outputCeilingTokens, 128000);
    assert.equal(completed.historyContext?.outputReserveTokens, 8192);
    assert.equal(completed.historyContext?.outputReserveKind, 'minimum');
    assert(
      completed.historyContext!.contextFootprintBytes! > 125904,
      'The expanded request exceeds the old128k-output reservation: ' +
        JSON.stringify(completed.historyContext),
    );
  }
  const measured = local.store
    .list<ConversationMeasurementSample>(CONVERSATION_MEASUREMENT_KIND, owner)
    .reverse()
    .find((sample) => sample.sessionId === s.id);
  assert(measured, 'Actual ordinary server wiring must establish a v3 calibration');
  assert.equal(measured.actualTokens, 179421);
  assert.equal(measured.runId, run.id);
  assert.equal(measured.modelRevision, 0);
  assert.equal(measured.responseStatus, 200);
  assert.equal(measured.requestBodySha256, measured.observedBodySha256);
  assert.deepEqual(
    local.store.db
      .prepare("SELECT data FROM records WHERE kind='conversation-measurement' AND id=?")
      .get(s.id),
    legacyRaw,
  );
  const after = local.workflows.goal(owner, s.id)!;
  assert.equal(after.objective, goal.objective);
  assert.equal(after.contractHash, goal.contractHash);
  assert.notEqual(after.status, 'completed');
  const events = local.traces.events(owner, run.id).events;
  const spanEvents = events.filter((e) => e.spanId === measured.spanId);
  assert(spanEvents.some((e) => e.kind === 'model.request'));
  assert(spanEvents.some((e) => e.kind === 'model.response'));
  assert(spanEvents.some((e) => e.kind === 'model.attempt.finished'));
  const received = spanEvents.find((e) => e.kind === 'model.response')!;
  const receivedPayload = local.traces.payloadValue(owner, run.id, received.payloadRef!) as {
    modelConfiguration: { encodedModelId: string; revision: string };
  };
  assert.equal(
    decodeURIComponent(receivedPayload.modelConfiguration.encodedModelId),
    measured.modelKey,
  );
  assert.equal(Number(receivedPayload.modelConfiguration.revision), measured.modelRevision);
  for (const event of events.filter((e) => e.kind === 'context.budget')) {
    const budget = local.traces.payloadValue(owner, run.id, event.payloadRef!) as {
      inputTokens: number;
      outputTokens: number;
      requestReserveTokens: number;
      contextWindowTokens: number;
    };
    assert.equal(budget.contextWindowTokens, 258000);
    assert(budget.inputTokens + budget.outputTokens + budget.requestReserveTokens <= 258000);
    assert(budget.outputTokens <= 128000);
  }
  const samples = local.store
    .list<ConversationMeasurementSample>(CONVERSATION_MEASUREMENT_KIND, owner)
    .filter((sample) => sample.runId === run.id);
  assert.equal(
    samples.length,
    expandedTools ? 2 : 1,
    'Each ordinary request gets its own immutable sample; report adds none',
  );
  if (reorderedHistory) {
    const hash = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const previousTools = declaredToolsets[0];
    assert(previousTools?.length >= 55);
    const reorderedTools = previousTools.toReversed();
    const originalSamples = samples.map((sample) => ({
      id: sample.id,
      raw: local!.store.db
        .prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
        .get(CONVERSATION_MEASUREMENT_KIND, owner, sample.id),
    }));
    const saved = local.store.get<Session>('session', s.id, owner)!;
    // Reproduce a restarted transcript that declares the same authorized tools
    // in an older order. Later same-name SDK deltas preserve insertion order.
    const historicalDeclaration = {
      role: 'system' as const,
      content: '',
      toolsAdded: reorderedTools,
      timestamp: 0,
    };
    local.store.put('session', owner, {
      ...saved,
      transcript: [historicalDeclaration, ...saved.transcript],
    });
    const nextRequestStart = requests.length;
    const second = await local.app.inject({
      method: 'POST',
      url: `/local/sessions/${s.id}/runs`,
      headers,
      payload: { mode: 'ark', workMode: 'goal', goalId: goal.id, prompt: '继续' },
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondRun = second.json<Run>();
    const secondDeadline = Date.now() + 12000;
    while (
      local.store.get<Run>('run', secondRun.id, owner)?.status === 'running' &&
      Date.now() < secondDeadline
    )
      await delay(10);
    const next = local.store.get<Run>('run', secondRun.id, owner)!;
    assert.equal(next.status, 'completed', next.error);
    assert.deepEqual(errors, []);
    const nextSamples = local.store
      .list<ConversationMeasurementSample>(CONVERSATION_MEASUREMENT_KIND, owner)
      .filter((sample) => sample.runId === secondRun.id);
    assert.equal(
      nextSamples.length,
      requests.slice(nextRequestStart).filter((request) => !request.report).length,
      'Every actual ordinary request, including any real plan gate, gets a sample; the report adds none',
    );
    assert(nextSamples.every((sample) => sample.actualTokens !== 8262));
    const measured = nextSamples.find((sample) => sample.actualTokens === 179421)!;
    assert(
      measured,
      'The full55-tool request must get its actual native measurement: ' +
        JSON.stringify({
          samples: nextSamples.map((sample) => sample.actualTokens),
          requests: requests.slice(nextRequestStart),
          details: local.store
            .list<any>('tool-detail', owner)
            .filter((detail) => detail.runId === secondRun.id)
            .map((detail) => ({
              name: detail.name,
              summary: detail.summary,
              isError: detail.isError,
            })),
        }),
    );
    assert.equal(measured.actualTokens, 179421);
    const nextEvents = local.traces.events(owner, secondRun.id).events;
    const sent = nextEvents.find(
      (event) => event.kind === 'model.request' && event.spanId === measured.spanId,
    )!;
    const boundary = nextEvents.find(
      (event) => event.kind === 'model.http_request' && event.spanId === measured.spanId,
    )!;
    const wire = local.traces.payloadValue(owner, secondRun.id, sent.payloadRef!) as any;
    const observed = local.traces.payloadValue(owner, secondRun.id, boundary.payloadRef!) as any;
    const actualNames = wire.tools.map((tool: any) => tool.function.name);
    const system = wire.messages
      .filter((message: any) => message.role === 'system')
      .map((message: any) => text(message.content))
      .join('\n');
    const currentAvailability = system.match(
      /<lightmao-host-tools>\s*(\{[\s\S]*?\})\s*<\/lightmao-host-tools>/,
    );
    assert(currentAvailability);
    const preparedNames = JSON.parse(currentAvailability[1]).tools;
    assert.deepEqual([...actualNames].sort(), [...preparedNames].sort());
    assert.deepEqual(
      actualNames,
      preparedNames,
      'The host roster follows the actual preserved historical wire order',
    );
    assert.deepEqual(
      actualNames,
      reorderedTools.map((tool) => tool.name),
      'Actual wire keeps transcript order',
    );
    assert.equal(observed.requestBody.sha256, measured.requestBodySha256);
    assert.equal(measured.requestBodySha256, measured.observedBodySha256);
    assert.equal(
      hash(wire),
      measured.requestBodySha256,
      'This synthetic request has no private reasoning redaction',
    );
    for (const old of originalSamples)
      assert.deepEqual(
        local.store.db
          .prepare('SELECT data FROM records WHERE kind=? AND owner=? AND id=?')
          .get(CONVERSATION_MEASUREMENT_KIND, owner, old.id),
        old.raw,
      );
    const untouched = local.store.get<Session>('session', s.id, owner)!;
    assert.deepEqual(
      untouched.transcript[0],
      historicalDeclaration,
      'Stored original tool order is not rewritten',
    );
    const finalGoal = local.workflows.goal(owner, s.id)!;
    assert.equal(finalGoal.objective, goal.objective);
    assert.equal(finalGoal.contractHash, goal.contractHash);
    assert.notEqual(finalGoal.status, 'completed');
  }
}

test(
  'actual API/LocalAgent/Pi/SDK ordinary request appends bound v3 while its later8262-token progress report cannot poison the prefix',
  { timeout: 20000 },
  (t) => measurementScenario(t),
);
test(
  'actual API/LocalAgent/Pi/SDK plan gate expands to55 tools and the next Main request executes under the258k wire guard',
  { timeout: 20000 },
  (t) => measurementScenario(t, true),
);
test(
  'actual API/LocalAgent/Pi/SDK replays55 historical tools in a different order and calibrates exact native usage without rewriting history or old samples',
  { timeout: 30000 },
  (t) => measurementScenario(t, true, true),
);
