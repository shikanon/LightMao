import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import {
  OUTPUT_LIMIT_TRACE_RANGE_SQL,
  readProviderOutputLimitForRecovery,
} from '../apps/agent/provider-output-recovery.ts';
import {
  createProviderOutputLimitHint,
  outputLimitHash,
  verifyProviderOutputLimitHint,
} from '../packages/shared/provider-output-limit.ts';
import type { AgentGoal, Project, Run, Session, Usage } from '../packages/shared/types.ts';

const modelId = 'deepseek-v4-1-flash-261017';
const token = 'fixture-only-output-limit-integrity-token';
const nativeId = 'native-output-limit-request';
const message = (got: number, max = 4096) =>
  `The parameter \`max_tokens\` specified in the request are not valid: integer above maximum value, expected a value <= ${max}, but got ${got} instead. Request id: ${nativeId}`;
const payload = (got: number, max = 4096) => ({
  error: { code: 'InvalidParameter', param: 'max_tokens', message: message(got, max) },
  request_id: nativeId,
});
const scope = {
  ownerId: 'owner',
  projectId: 'project',
  sessionId: 'session',
  goalId: 'goal',
  contractHash: 'a'.repeat(64),
  sourceRunId: 'source-run',
  spanId: 'source-span',
};
function hintInput() {
  return {
    payload: payload(8192),
    status: 400,
    headers: new Headers(),
    scope,
    modelId,
    modelRevision: 1,
    gatewayRequestId: 'gateway-request',
    gatewayBodySha256: 'b'.repeat(64),
    upstreamBody: { model: modelId, max_tokens: 8192 },
    upstreamBodySha256: 'c'.repeat(64),
    token,
  };
}

test('only exact complete provider parameter evidence can produce a scoped integrity-protected hint', () => {
  const hint = createProviderOutputLimitHint(hintInput());
  assert(hint);
  assert.equal(hint.observedMaxTokens, 4096);
  assert.deepEqual(verifyProviderOutputLimitHint(hint, token), hint);
  for (const change of [
    { status: 408 },
    { payload: { error: { code: 'Other', param: 'max_tokens', message: message(8192) } } },
    {
      payload: {
        error: { code: 'InvalidParameter', param: 'temperature', message: message(8192) },
      },
    },
    { payload: payload(8193) },
    { payload: payload(8192, 8192) },
    { payload: payload(8192, 9007199254740992) },
    { payload: { ...payload(8192), request_id: 'another-native-request' } },
    { payload: '<html>' + message(8192) + '</html>' },
    { upstreamBody: { model: 'another-physical-model', max_tokens: 8192 } },
  ])
    assert.equal(createProviderOutputLimitHint({ ...hintInput(), ...change }), undefined);
  for (const changed of [
    { ...hint, observedMaxTokens: 8191 },
    { ...hint, scope: { ...hint.scope, goalId: 'foreign-goal' } },
    { ...hint, scope: { ...hint.scope, ownerId: 'foreign-owner' } },
    { ...hint, modelRevision: 2 },
    { ...hint, route: '/api/v1/context-recomposition/chat/completions' },
    { ...hint, extra: 'not allowed' },
  ])
    assert.equal(verifyProviderOutputLimitHint(changed, token), undefined);
  assert.equal(verifyProviderOutputLimitHint(hint, 'different-token'), undefined);
  assert(!JSON.stringify(hint).includes(token));
});

function sse(response: ServerResponse, delta: Record<string, unknown>) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(
    'data: ' +
      JSON.stringify({
        id: randomUUID(),
        model: modelId,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      }) +
      '\n\ndata: {"choices":[],"usage":{"prompt_tokens":300,"completion_tokens":20,"total_tokens":320}}\n\ndata: [DONE]\n\n',
  );
}
const call = (name: string, args: unknown) => ({
  role: 'assistant',
  tool_calls: [
    {
      index: 0,
      id: randomUUID(),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
async function until<T>(read: () => T | undefined, details: () => unknown): Promise<T> {
  for (let index = 0; index < 1000; index++) {
    const value = read();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw Error('Native output recovery timed out: ' + JSON.stringify(details()));
}

async function nativeFixture(
  t: TestContext,
  budgetError = true,
  largePrefix = false,
  observedMaximum = 4096,
) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-native-output-limit-')));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  const bodies: any[] = [],
    gateway: { runId: string; spanId: string; sha256: string }[] = [],
    controls: string[] = [],
    errors: string[] = [];
  let plan: Record<string, unknown>;
  let wrote = false,
    read = false;
  let inspectNew: (() => void) | undefined;
  let activeGatewayToken = '';
  const upstream = createServer(async (req, response) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      bodies.push(body);
      if (bodies.length === 1) {
        assert(body.max_tokens > observedMaximum);
        response.writeHead(400, { 'content-type': 'application/json' });
        const error = payload(body.max_tokens, observedMaximum);
        if (!budgetError) error.error.param = 'temperature';
        response.end(JSON.stringify(error));
        return;
      }
      const system = body.messages
        .filter((value: any) => ['system', 'developer'].includes(value.role))
        .map((value: any) => JSON.stringify(value.content))
        .join('\n');
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        sse(response, {
          role: 'assistant',
          content: JSON.stringify({
            summary: 'Local file changed and read back; final acceptance remains pending.',
          }),
        });
        return;
      }
      if (budgetError) {
        assert.equal(body.max_tokens, observedMaximum);
        assert(system.includes('outputBudget'));
        assert(system.includes('configuredCeiling'));
      } else assert(body.max_tokens > 4096, 'an unrelated400 must not lower this new request');
      const inspect = inspectNew;
      inspectNew = undefined;
      inspect?.();
      if (body.tool_choice?.function?.name === 'update_plan') {
        sse(response, call('update_plan', plan));
        return;
      }
      const names = body.tools?.map((tool: any) => tool.function.name) || [];
      if (!wrote) {
        if (!names.includes('write_file')) {
          assert(names.includes('load_capabilities'));
          sse(response, call('load_capabilities', { groups: ['project'] }));
          return;
        }
        assert(names.includes('write_file'), 'the actual SDK must declare the authorized writer');
        wrote = true;
        sse(
          response,
          call('write_file', {
            path: 'recovered-module.js',
            content: 'export const recovered = true;\n',
          }),
        );
      } else if (!read) {
        assert(names.includes('read_file'));
        read = true;
        sse(response, call('read_file', { path: 'recovered-module.js' }));
      } else
        sse(response, {
          role: 'assistant',
          content:
            'A new independent implementation was written and read; the original Goal remains unfinished.',
        });
    } catch (error) {
      errors.push(String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('isolated fixture assertion failed');
    }
  });
  t.after(async () => {
    await local?.app.close();
    await api?.app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: 'only-local-output-limit-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    maxOutputTokens: 128000,
  });
  api.app.addHook('preHandler', async (req) => {
    if (req.url === '/api/v1/chat/completions') {
      activeGatewayToken = String(req.headers.authorization || '').replace(/^Bearer /i, '');
      gateway.push({
        runId: String(req.headers['x-lightmao-trace-id']),
        spanId: String(req.headers['x-lightmao-span-id']),
        sha256: outputLimitHash(JSON.stringify(req.body)),
      });
    }
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: dir, apiUrl: api.app.listeningOrigin, tickMs: 60000 });
  local.app.addHook('onRequest', async (req) => {
    if (req.url.endsWith('/goal/control')) controls.push(req.url);
  });
  const auth = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = auth.user.id as string,
    headers = { authorization: 'Bearer ' + auth.token };
  assert.equal(
    (
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/writer',
        headers,
        payload: { installed: true, enabled: true },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })).statusCode,
    200,
  );
  const project = (
    await local.app.inject({
      method: 'POST',
      url: '/local/projects',
      headers,
      payload: { name: 'Private provider output recovery', engine: 'Web' },
    })
  ).json<Project>();
  const session = (
    await local.app.inject({
      method: 'POST',
      url: '/local/sessions',
      headers,
      payload: { projectId: project.id },
    })
  ).json<Session>();
  const goal = local.workflows.create(
    owner,
    session.id,
    project.id,
    '读取当前模块，并编写独立源文件后回读验证；保留原始未知请求，不声称最终验收。',
    'ark',
    { evidencePolicy: 'artifact' },
  );
  plan = {
    objective: goal.objective,
    contractHash: goal.contractHash,
    steps: [
      {
        id: 'implement',
        text: 'Read current module and write independent implementation',
        status: 'in_progress',
        acceptance: 'Actual write and readback, final acceptance pending',
      },
    ],
  };
  local.workflows.plan(
    owner,
    session.id,
    project.id,
    plan as Parameters<typeof local.workflows.plan>[3],
  );
  const details = () => ({
    errors,
    goal: local!.workflows.goal(owner, session.id)?.status,
    runs: local!.store
      .list<Run>('run', owner)
      .map((r) => ({ id: r.id, status: r.status, error: r.error })),
    recovery: local!.workflows.failureRecovery(owner, session.id),
  });
  const prefixPayloads = new Set<string>();
  if (largePrefix) {
    const start = local.traces.start.bind(local.traces);
    local.traces.start = (traceScope, options) => {
      const head = start(traceScope, options);
      if (options?.goalId === goal.id && !prefixPayloads.size)
        for (let index = 0; index < 2100; index++) {
          const event = local!.traces.append(owner, traceScope.run, {
            kind: 'observation',
            name: 'Isolated unrelated earlier host event',
            spanId: traceScope.run,
            payload: { index, referenceOnly: true },
          });
          prefixPayloads.add(event.payloadRef!);
        }
      return head;
    };
  }
  const started = await local.app.inject({
    method: 'POST',
    url: `/local/sessions/${session.id}/runs`,
    headers,
    payload: { mode: 'ark', workMode: 'goal', goalId: goal.id, prompt: '继续当前授权模块' },
  });
  assert.equal(started.statusCode, 200, started.body);
  const first = started.json<Run>();
  await until(() => {
    const run = local!.store.get<Run>('run', first.id, owner);
    return run?.status === 'failed' && local!.workflows.failureRecovery(owner, session.id)
      ? run
      : undefined;
  }, details);
  return {
    api,
    local,
    auth,
    owner,
    headers,
    project,
    session,
    goal,
    first,
    bodies,
    gateway,
    prefixPayloads,
    gatewayToken: () => activeGatewayToken,
    controls,
    errors,
    details,
    inspect: (callback: () => void) => (inspectNew = callback),
    async recover() {
      const state = local!.workflows.failureRecovery(owner, session.id)!;
      assert(state.nextCheckAt);
      t.mock.timers.setTime(Date.parse(state.nextCheckAt!) + 1);
      await local!.tick();
      return until(
        () =>
          local!.store
            .list<Run>('run', owner)
            .find(
              (run) => run.goalId === goal.id && run.id !== first.id && run.status !== 'running',
            ),
        details,
      );
    },
  };
}

for (const [budgetError, observedMaximum] of [
  [true, 4096],
  [false, 4096],
  [true, 64],
] as const)
  test(
    `real API/Pi scheduler ${budgetError ? 'uses the bound temporary' + observedMaximum + ' ceiling' : 'does not adopt an unrelated400'} for a new Main and actual write_file`,
    { timeout: 30000 },
    async (t) => {
      const largePrefix = budgetError && observedMaximum === 4096;
      const f = await nativeFixture(t, budgetError, largePrefix, observedMaximum);
      const originalGoal = f.local.workflows.goal(f.owner, f.session.id)!;
      const original = f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE owner=? AND ((kind='run' AND id=?) OR (kind='trace-event' AND json_extract(data,'$.traceId')=?) OR (kind='trace-payload' AND id IN (SELECT json_extract(data,'$.payloadRef') FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=?))) ORDER BY kind,id",
        )
        .all(f.owner, f.first.id, f.first.id, f.owner, f.first.id);
      const oldUsage = f.api.store
        .list<Usage>('usage', 'system')
        .find((usage) => usage.traceId === f.first.id)!;
      const usageRaw = f.api.store.db
        .prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
        .get(oldUsage.id);
      assert.equal(oldUsage.status, 'upstream_400');
      assert.equal(oldUsage.totalTokens, undefined);
      const seen = f.local.traces
        .events(f.owner, f.first.id)
        .events.filter((event) => event.kind === 'model.output_limit.observed');
      assert.equal(seen.length, budgetError ? 1 : 0);
      if (largePrefix) {
        assert.equal(f.prefixPayloads.size, 2100);
        assert(seen[0].sequence > 2048);
        const plan = f.local.store.db
          .prepare('EXPLAIN QUERY PLAN ' + OUTPUT_LIMIT_TRACE_RANGE_SQL)
          .all(f.owner, f.first.id, seen[0].sequence - 8, seen[0].sequence + 8);
        assert(
          plan.some((row) =>
            String(row.detail).includes(
              'SEARCH records USING INDEX provider_output_trace_scope_v1',
            ),
          ),
        );
        const bytecode = f.local.store.db
          .prepare('EXPLAIN ' + OUTPUT_LIMIT_TRACE_RANGE_SQL)
          .all(f.owner, f.first.id, seen[0].sequence - 8, seen[0].sequence + 8);
        assert(
          !bytecode.some(
            (row) => row.opcode === 'Function' && /json_(extract|valid)/.test(String(row.p4)),
          ),
          'the selected attempt range must use indexed metadata, not reparse unrelated event JSON',
        );
      }
      f.inspect(() => {
        const goal = f.local.workflows.goal(f.owner, f.session.id)!;
        const guardedStore = {
          db: f.local.store.db,
          get: ((kind: string, id: string, owner?: string) => {
            assert(
              !f.prefixPayloads.has(id),
              'unrelated earlier bodies cannot be reread for an output budget',
            );
            return f.local.store.get(kind, id, owner);
          }) as typeof f.local.store.get,
        };
        const input = {
          store: guardedStore,
          ownerId: f.owner,
          goal,
          currentRunId: goal.currentRunId!,
          model: f.api.store.get<any>('config', 'model', 'system')!,
          apiUrl: f.api.app.listeningOrigin,
          token: f.gatewayToken(),
        };
        assert.equal(!!readProviderOutputLimitForRecovery(input), budgetError);
        if (budgetError) {
          const sourceEvents = f.local.traces.events(f.owner, f.first.id).events;
          for (const ref of [
            seen[0].payloadRef,
            sourceEvents.find(
              (event) => event.kind === 'model.http_response' && event.spanId === seen[0].spanId,
            )!.payloadRef,
          ]) {
            const corrupt = {
              db: f.local.store.db,
              get: ((kind: string, id: string, owner?: string) => {
                const value = guardedStore.get<any>(kind, id, owner);
                return kind === 'trace-payload' && id === ref
                  ? { ...value, text: value.text + ' ' }
                  : value;
              }) as typeof f.local.store.get,
            };
            assert.equal(
              readProviderOutputLimitForRecovery({ ...input, store: corrupt }),
              undefined,
            );
          }
        }
        for (const change of [
          { ownerId: 'foreign-owner' },
          { token: 'wrong-token' },
          { model: { ...input.model, revision: 999 } },
          { model: { ...input.model, modelId: 'foreign-model' } },
          { apiUrl: 'http://127.0.0.1:1' },
          { goal: { ...goal, status: 'paused' as const } },
          { goal: { ...goal, contractHash: 'f'.repeat(64) } },
        ])
          assert.equal(readProviderOutputLimitForRecovery({ ...input, ...change }), undefined);
      });
      const next = await f.recover();
      assert.equal(next.status, 'completed', JSON.stringify(f.details()));
      assert.notEqual(next.id, f.first.id);
      assert.equal(
        await readFile(join(f.project.root, 'recovered-module.js'), 'utf8'),
        'export const recovered = true;\n',
      );
      assert(
        f.local.traces
          .events(f.owner, next.id)
          .events.some(
            (event) =>
              event.kind === 'tool.finished' &&
              event.name === 'write_file' &&
              event.status === 'completed',
          ),
      );
      const applied = f.local.traces
        .events(f.owner, next.id)
        .events.filter((event) => event.kind === 'model.output_limit.applied');
      assert.equal(applied.length, budgetError ? 1 : 0);
      assert.equal(f.gateway.filter((wire) => wire.runId === f.first.id).length, 1);
      assert(
        f.gateway
          .filter((wire) => wire.runId === next.id)
          .every(
            (wire) => wire.sha256 !== f.gateway[0].sha256 && wire.spanId !== f.gateway[0].spanId,
          ),
      );
      for (const row of original)
        assert.deepEqual(
          f.local.store.db
            .prepare('SELECT kind,id,owner,data FROM records WHERE kind=? AND id=?')
            .get(row.kind, row.id),
          row,
        );
      assert.deepEqual(
        f.api.store.db
          .prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
          .get(oldUsage.id),
        usageRaw,
      );
      assert.equal(f.api.store.get<any>('config', 'model', 'system')!.maxOutputTokens, 128000);
      assert.equal(
        f.local.workflows.goal(f.owner, f.session.id)!.contractHash,
        originalGoal.contractHash,
      );
      assert.equal(
        f.local.workflows.goal(f.owner, f.session.id)!.objective,
        originalGoal.objective,
      );
      assert.equal(f.local.store.list('subagent-task', f.owner).length, 0);
      assert.deepEqual(f.controls, []);
      assert.deepEqual(f.errors, []);
    },
  );

test(
  'a genuine budget hint never authorizes recovery past an explicit user pause',
  { timeout: 30000 },
  async (t) => {
    const f = await nativeFixture(t);
    const goal = f.local.workflows.goal(f.owner, f.session.id)!;
    const paused = await f.local.app.inject({
      method: 'POST',
      url: `/local/sessions/${f.session.id}/goal/control`,
      headers: f.headers,
      payload: { action: 'pause', revision: goal.revision },
    });
    assert.equal(paused.statusCode, 200, paused.body);
    t.mock.timers.setTime(Date.now() + 600001);
    await f.local.tick();
    assert.equal(f.local.workflows.goal(f.owner, f.session.id)!.status, 'paused');
    assert.equal(f.gateway.filter((wire) => wire.runId === f.first.id).length, 1);
    assert.equal(f.local.store.list<Run>('run', f.owner).length, 1);
    assert.equal(f.bodies.length, 1);
  },
);
