import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { AgentGoal, Project, Run, Session } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND } from '../apps/agent/goal-recovery-active-context.ts';
import type { WorkflowService } from '../apps/agent/workflows.ts';
import { seedConversation } from './fixtures/conversation.ts';
import { GoalCoordinator, type GoalCoordinationTicket } from '../apps/agent/goal-coordinator.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { SUBAGENT_ATTEMPT_KIND } from '../apps/agent/subagent-recovery.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const hash = (value: unknown) => digest(JSON.stringify(value));
const contentText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('\n')
      : '';
function sse(res: ServerResponse, delta: Record<string, unknown>) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (part: unknown, finish: string | null) =>
    'data: ' +
    JSON.stringify({
      id: randomUUID(),
      model: 'synthetic',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: part, finish_reason: finish }],
      ...(finish
        ? { usage: { prompt_tokens: 500, completion_tokens: 30, total_tokens: 530 } }
        : {}),
    }) +
    '\n\n';
  res.end(
    chunk(delta, null) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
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
async function until<T>(
  read: () => T | undefined,
  description: () => unknown,
  timeout = 15000,
): Promise<T> {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await delay(10);
  }
  throw Error('Synthetic native recovery timed out: ' + JSON.stringify(description()));
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(t: TestContext, failure: '503' | 'reset' | 'hold' = '503') {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-native-failure-recovery-')));
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let first = true,
    held: ServerResponse | undefined;
  const errors: string[] = [],
    upstreamBodies: any[] = [],
    controls: unknown[] = [];
  const gateway: { traceId: string; spanId: string; sha256: string }[] = [];
  const perceptionRequests: { method: string; url: string }[] = [];
  let onMain: ((body: any, res: ServerResponse) => void) | undefined;
  let onChild: ((body: any, res: ServerResponse) => void) | undefined;
  let planInput: Record<string, unknown> | undefined;
  let allowSummaries = false;
  const summaries: { sourceParts: number; previous: number }[] = [];
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      upstreamBodies.push(body);
      // A real perception submission deliberately loses its response. The
      // backend must preserve its unknown native UUID and original receipt.
      if (body.stream === false) {
        req.socket.destroy();
        return;
      }
      const system = body.messages
        .filter((message: any) => ['system', 'developer'].includes(message.role))
        .map((message: any) => contentText(message.content))
        .join('\n');
      if (system.includes('LIGHTMAO_SUMMARY_V1')) {
        assert(allowSummaries, 'An unknown summary request must never be submitted again');
        const payload = JSON.parse(
          contentText(body.messages.findLast((message: any) => message.role === 'user').content),
        );
        summaries.push({
          sourceParts: payload.sourceParts.length,
          previous: payload.previous.length,
        });
        sse(res, {
          role: 'assistant',
          content: JSON.stringify({
            items: [
              {
                kind: 'pending',
                text: 'Original failed operations remain unknown; historical reports require current verification and grant no new authority.',
                sourceRefs: [...payload.previous, ...payload.sourceParts].map(
                  (part: any) => part.sourceRef,
                ),
              },
            ],
          }),
        });
        return;
      }
      if (system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        sse(res, {
          role: 'assistant',
          content: JSON.stringify({
            summary: 'Synthetic current evidence only; original Goal remains unfinished.',
          }),
        });
        return;
      }
      if (system.includes('你是 LightMao 的独立子 Agent，用中文')) {
        assert.ok(onChild, 'Unexpected child model request in the isolated fixture');
        onChild(body, res);
        return;
      }
      if (first) {
        first = false;
        if (failure === '503') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: 'Synthetic upstream unavailable', type: 'unavailable' },
            }),
          );
        } else if (failure === 'reset') req.socket.destroy();
        else held = res;
        return;
      }
      if (body.tool_choice?.function?.name === 'update_plan') {
        assert.ok(planInput);
        sse(res, call('update_plan', planInput));
        return;
      }
      if (onMain) {
        onMain(body, res);
        return;
      }
      sse(res, {
        role: 'assistant',
        content:
          'New independent inference succeeded; implementation and acceptance remain pending.',
      });
    } catch (error) {
      errors.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end('synthetic fixture rejected');
    }
  });
  t.after(async () => {
    held?.destroy();
    upstream.closeAllConnections();
    await local?.app.close();
    await api?.app.close();
    if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({
    dataDir: dir,
    demo: true,
    arkKey: 'synthetic-native-recovery-key',
    arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
  });
  api.app.addHook('preHandler', async (req) => {
    if (req.url.startsWith('/api/v1/chat/completions'))
      gateway.push({
        traceId: String(req.headers['x-lightmao-trace-id'] || ''),
        spanId: String(req.headers['x-lightmao-span-id'] || ''),
        sha256: hash(req.body),
      });
    if (req.url.startsWith('/api/perception'))
      perceptionRequests.push({ method: req.method, url: req.url });
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiUrl = 'http://127.0.0.1:' + (api.app.server.address() as { port: number }).port;
  async function open() {
    local = await createLocalAgent({ dataDir: dir, apiUrl, tickMs: 60000 });
    local.app.addHook('onRequest', async (req) => {
      if (req.url.endsWith('/goal/control')) controls.push(req.body);
    });
    return local;
  }
  await open();
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const owner = login.user.id,
    token = login.token as string,
    headers = { authorization: 'Bearer ' + token };
  for (const plugin of ['writer', 'perception']) {
    const enabled: { statusCode: number; body: string } = await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/' + plugin,
      headers,
      payload: { installed: true, enabled: true },
    });
    assert.equal(enabled.statusCode, 200, enabled.body);
  }
  assert.equal(
    (await local!.app.inject({ method: 'GET', url: '/local/bootstrap', headers })).statusCode,
    200,
  );
  const created = await local!.app.inject({
    method: 'POST',
    url: '/local/projects',
    headers,
    payload: { name: 'Private automatic recovery', engine: 'Web' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const project = created.json<Project>();
  const createdSession = await local!.app.inject({
    method: 'POST',
    url: '/local/sessions',
    headers,
    payload: { projectId: project.id },
  });
  assert.equal(createdSession.statusCode, 200, createdSession.body);
  const session = createdSession.json<Session>();
  const goal = local!.workflows.create(
    owner,
    session.id,
    project.id,
    'Continue the authorized existing module after fresh verification. Preserve unknown receipts and do not claim acceptance.',
    'ark',
    { evidencePolicy: 'artifact' },
  );
  planInput = {
    objective: goal.objective,
    contractHash: goal.contractHash,
    steps: [
      {
        id: 'implement',
        text: 'Read current state and implement independent authorized work',
        status: 'in_progress',
        acceptance: 'Actual file and runtime checks still required',
      },
    ],
  };
  local!.workflows.plan(
    owner,
    session.id,
    project.id,
    planInput as Parameters<WorkflowService['plan']>[3],
  );

  const scope = (runId: string) => ({
    ownerId: owner,
    projectId: project.id,
    sessionId: session.id,
    goalId: goal.id,
    runId,
    contractHash: goal.contractHash!,
  });
  const diagnostic = () => {
    const g = local!.workflows.goal(owner, session.id);
    return {
      goalStatus: g?.status,
      current: g?.currentRunId,
      last: g?.lastRunId,
      recovery: local!.workflows.failureRecovery(owner, session.id),
      runs: local!.store
        .list<Run>('run', owner)
        .map((r) => ({ id: r.id, status: r.status, error: r.error })),
      errors,
    };
  };
  async function start() {
    const response = await local!.app.inject({
      method: 'POST',
      url: '/local/sessions/' + session.id + '/runs',
      headers,
      payload: {
        mode: 'ark',
        workMode: 'goal',
        goalId: goal.id,
        prompt: '继续',
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<Run>();
  }
  async function failed(run: Run) {
    return until(() => {
      const value = local!.store.get<Run>('run', run.id, owner);
      return value &&
        value.status !== 'running' &&
        local!.workflows.failureRecovery(owner, session.id)
        ? value
        : undefined;
    }, diagnostic);
  }
  async function recover(oldRunId: string) {
    const before = local!.workflows.failureRecovery(owner, session.id)!;
    assert.ok(before?.nextCheckAt, JSON.stringify(diagnostic()));
    t.mock.timers.setTime(Math.max(Date.now() + 1, Date.parse(before.nextCheckAt!) + 1));
    // This is the real scheduler entry, not a direct reconcile/resume call.
    await local!.tick();
    return until(
      () =>
        local!.store
          .list<Run>('run', owner)
          .find((run) => run.goalId === goal.id && run.id !== oldRunId && run.status !== 'running'),
      diagnostic,
    );
  }
  return {
    dir,
    get api() {
      return api!;
    },
    get local() {
      return local!;
    },
    owner,
    token,
    headers,
    project,
    session,
    goal,
    scope,
    errors,
    upstreamBodies,
    gateway,
    controls,
    perceptionRequests,
    summaries,
    allowSummaries: () => {
      allowSummaries = true;
    },
    start,
    failed,
    recover,
    diagnostic,
    onMain: (callback: NonNullable<typeof onMain>) => {
      onMain = callback;
    },
    onChild: (callback: NonNullable<typeof onChild>) => {
      onChild = callback;
    },
    async reopen() {
      await local!.app.close();
      await open();
    },
    held: () => held,
  };
}
function oldRunRows(f: Fixture, runId: string) {
  return f.local.store.db
    .prepare(
      "SELECT kind,id,owner,data FROM records WHERE owner=? AND ((kind='run' AND id=?) OR (kind='trace-event' AND json_extract(data,'$.traceId')=?) OR (kind='trace-payload' AND id IN (SELECT json_extract(data,'$.payloadRef') FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=?))) ORDER BY kind,id",
    )
    .all(f.owner, runId, runId, f.owner, runId);
}
async function settledUsages(f: Fixture, runId: string) {
  return until(
    () => {
      const usages = f.api.store
        .list<any>('usage', 'system')
        .filter((row) => row.traceId === runId);
      return usages.length && usages.every((row) => row.status !== 'running') ? usages : undefined;
    },
    () => f.diagnostic(),
  );
}
function assertOriginalRows(f: Fixture, before: ReturnType<typeof oldRunRows>) {
  for (const row of before)
    assert.deepEqual(
      f.local.store.db
        .prepare('SELECT kind,id,owner,data FROM records WHERE kind=? AND id=?')
        .get(row.kind, row.id),
      row,
    );
}
for (const failure of ['503', 'reset'] as const)
  test(
    'actual Main ' +
      failure +
      ' automatically starts a distinct successful Main through the scheduler, without resume or replay',
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t, failure),
        first = await f.start(),
        failed = await f.failed(first);
      assert.equal(failed.status, 'failed', failed.error);
      const original = oldRunRows(f, first.id),
        usage = await settledUsages(f, first.id);
      const originalUsage = usage.map((row) =>
        f.api.store.db
          .prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
          .get(row.id),
      );
      const firstWire = f.gateway.filter((row) => row.traceId === first.id);
      assert.equal(firstWire.length, 1, 'The failed physical request is submitted exactly once');
      const originalHttp = f.local.traces
        .events(f.owner, first.id)
        .events.find((event) => event.kind === 'model.http_request');
      assert.ok(originalHttp?.payloadRef);
      const observed = f.local.traces.payloadValue(
        f.owner,
        first.id,
        originalHttp.payloadRef,
      ) as any;
      assert.equal(observed.requestBody.sha256, firstWire[0].sha256);
      const recovered = await f.recover(first.id);
      assert.equal(recovered.status, 'completed', JSON.stringify(f.diagnostic()));
      assert.notEqual(recovered.id, first.id);
      const newWire = f.gateway.filter((row) => row.traceId === recovered.id);
      assert(newWire.length > 0);
      assert(
        newWire.every(
          (row) => row.spanId !== firstWire[0].spanId && row.sha256 !== firstWire[0].sha256,
        ),
      );
      assert.equal(f.gateway.filter((row) => row.traceId === first.id).length, 1);
      assertOriginalRows(f, original);
      assert.deepEqual(
        usage.map((row) =>
          f.api.store.db
            .prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
            .get(row.id),
        ),
        originalUsage,
      );
      assert.deepEqual(f.controls, []);
      assert.deepEqual(f.errors, []);
      const goal = f.local.workflows.goal(f.owner, f.session.id)!;
      assert.equal(goal.objective, f.goal.objective);
      assert.equal(goal.contractHash, f.goal.contractHash);
      assert.notEqual(goal.status, 'completed');
      assert(f.local.store.list(GOAL_RECOVERY_CONTEXT_ENVELOPE_KIND, f.owner).length > 0);
      assert(
        f.local.traces
          .events(f.owner, first.id)
          .events.some((event) => event.kind === 'goal.recovery.reconciled'),
      );
    },
  );

test(
  'scheduler fresh-context recovery preserves current collaboration and exact source pages across two sealed Main runs without replaying an unknown summary',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 'hold');
    const inputPath = 'recovery-input.txt';
    const inputPrefix = 'UNREAD_PREFIX_MUST_NOT_BECOME_A_WHOLE_FILE_CLAIM\n';
    const inputPage = 'ACTUAL_RECOVERY_INPUT\nEXACT_SOURCE_PAGE_FOR_NEXT_MAIN';
    const inputContents = inputPrefix + inputPage + '\nUNREAD_SUFFIX_REQUIRES_NEXT_OFFSET';
    const inputOffset = inputPrefix.length;
    const inputEnd = inputOffset + inputPage.length;
    const inputSha256 = digest(inputContents);
    const privateThinking = 'PRIVATE_PRIOR_MAIN_REASONING_MUST_NOT_ENTER_WORKING_SET';
    await writeFile(join(f.project.root, inputPath), inputContents);
    const enabled = await f.api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/collaboration',
      headers: f.headers,
      payload: { installed: true, enabled: true },
    });
    assert.equal(enabled.statusCode, 200, enabled.body);
    const childPath = 'worker/delivery.js';
    const childContents = 'export const delivered = "ACTUAL_PRIVATE_SOURCE";\n';
    const privateChildThinking = 'CHILD_PRIVATE_REASONING_MUST_NOT_ENTER_MAIN_CONTEXT';
    const contractText = JSON.stringify({ goalId: f.goal.id, objective: f.goal.objective });
    await mkdir(join(f.project.root, 'docs'));
    await writeFile(join(f.project.root, 'docs/game-contract.json'), contractText);
    const orchestrationId = hash({ protocol: 'isolated-host-baseline', goalId: f.goal.id });
    const baselineRoot = join(
      f.dir,
      'collaboration-baselines',
      f.owner,
      orchestrationId,
      'project',
    );
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    await cp(f.project.root, baselineRoot, { recursive: true, force: false, errorOnExist: true });
    const baseline = await snapshotEngineProject(baselineRoot, false, false);
    let childTurns = 0;
    f.onChild((_body, res) => {
      const turn = childTurns++;
      if (turn === 0)
        sse(res, {
          ...call('write_file', { path: childPath, content: childContents }),
          reasoning_content: privateChildThinking,
        });
      else if (turn === 1) sse(res, call('read_file', { path: childPath, offset: 0, limit: 4000 }));
      else {
        assert.equal(turn, 2, 'One real child execution only; no resumed or redelegated worker');
        sse(res, {
          role: 'assistant',
          content: 'Private source delivered; Main verification and integration remain pending.',
        });
      }
    });
    const oldRun = await f.start();
    await until(() => f.held(), f.diagnostic);
    // The collaboration window belongs to the same workbench as the Main
    // that opened it, including across a fresh-context recovery.
    const collaborationPlan = f.local.collaboration.setPlan(f.owner, f.session.id, f.project.id, {
      objective: f.goal.objective,
      milestones: ['Inspect the real private delivery before Main integration'],
      roles: [
        {
          id: 'worker',
          name: 'Private implementer',
          kind: 'implementer',
          capabilities: ['project'],
          writePaths: ['worker/'],
        },
      ],
    }, oldRun.id);
    const child = await f.local.collaboration.delegate(
      f.owner,
      f.token,
      f.session.id,
      f.project.id,
      oldRun.id,
      'ark',
      {
        roleId: 'worker',
        objective: 'Implement the independent private module',
        acceptance: 'Main must inspect and verify the exact source before integration',
        writePaths: ['worker/'],
        checkpointEveryTurns: 4,
      },
      'actual-original-delegation',
      {
        orchestrationId,
        baselineRoot,
        sourceBinding: {
          contractPath: 'docs/game-contract.json',
          contractSha256: digest(contractText),
          sourceSha256: baseline.sha256,
        },
      },
    );
    // The wait endpoint can return a live task at the poll boundary. Keep
    // observing the same child within the existing 30 s test deadline.
    let reported = await f.local.collaboration.wait(f.owner, f.project.id, child.id, 10);
    if (reported.status === 'queued' || reported.status === 'running')
      reported = await f.local.collaboration.wait(f.owner, f.project.id, child.id, 5);
    assert.equal(reported.status, 'reported', reported.summary);
    assert.equal(reported.changes.length, 1);
    assert.equal(childTurns, 3);
    assert(reported.runtimeAttempt);
    const originalChildAttempt = structuredClone(reported.runtimeAttempt);
    const originalChildRows = f.local.store.db
      .prepare(
        "SELECT kind,id,owner,data FROM records WHERE owner=? AND ((kind=? AND id=?) OR (kind='subagent-base' AND id=?)) ORDER BY kind",
      )
      .all(f.owner, SUBAGENT_ATTEMPT_KIND, originalChildAttempt.id, child.id);
    f.held()!.destroy();
    await f.failed(oldRun);
    await settledUsages(f, oldRun.id);
    const id = hash({ scope: f.scope(oldRun.id), kind: 'original-submitted-summary' });
    const at = new Date().toISOString();
    // A crash-window fixture: only its immutable original archives are injected,
    // not an attested recovery result or a fake scheduler projection.
    const input = {
      id,
      projectId: f.project.id,
      sessionId: f.session.id,
      runId: oldRun.id,
      text: 'ORIGINAL_UNKNOWN_SUMMARY_DO_NOT_ADOPT',
      inputHash: hash('original summary input'),
      at,
    };
    const response = {
      id,
      projectId: f.project.id,
      sessionId: f.session.id,
      runId: oldRun.id,
      text: 'PRIVATE_UNCOMMITTED_UNKNOWN_FACT_MUST_NOT_ENTER_MAIN',
      outcome: 'unknown',
      at,
    };
    f.local.store.put('conversation-summary-input', f.owner, { ...input, sha256: hash(input) });
    f.local.store.put('conversation-summary-response', f.owner, {
      ...response,
      sha256: hash(response),
    });
    f.local.store.put('conversation-attempt', f.owner, {
      id,
      projectId: f.project.id,
      sessionId: f.session.id,
      runId: oldRun.id,
      state: 'started',
      outcome: 'unknown',
      batch: 1,
      inputHash: input.inputHash,
      inputArchiveSha256: hash(input),
      responseArchiveSha256: hash(response),
      at,
    });
    const raw = f.local.store.db
      .prepare(
        "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('conversation-attempt','conversation-summary-input','conversation-summary-response') ORDER BY kind",
      )
      .all(id);
    const original = oldRunRows(f, oldRun.id);
    const turns = new Map<string, number>();
    const declared = new Map<string, string[][]>();
    let firstRecoveryId: string | undefined;
    let inheritedPageRef: string | undefined;
    let inheritedPayloadSha256: string | undefined;
    const inheritedPages = new Map<string, string>();
    const coordinationTasks = new Map<string, string>();
    const outputPath = (runId: string) => 'recovery-output-' + runId + '.txt';
    const outputText = (runId: string) =>
      'ACTUAL_EXECUTED_RECOVERY_' +
      runId +
      (runId === firstRecoveryId ? '' : '\n' + inputPage + '\nEDITED_FROM_VERIFIED_HANDOFF');
    const systemFact = (body: any, selector: string | ((value: any) => boolean)) => {
      const system = body.messages
        .filter((message: any) => ['system', 'developer'].includes(message.role))
        .map((message: any) => contentText(message.content))
        .join('\n');
      const facts: any[] = [];
      for (const line of system.split('\n')) {
        try {
          const value = JSON.parse(line);
          if (typeof selector === 'string' ? value?.protocol === selector : selector(value))
            facts.push(value);
        } catch {
          // Other system sections are prose or wrapped data, not this envelope.
        }
      }
      assert.equal(
        facts.length,
        1,
        'Actual HTTP system must include exactly one ' +
          (typeof selector === 'string' ? selector : 'current collaboration state'),
      );
      return facts[0];
    };
    f.onMain((body, res) => {
      const runId = f.local.workflows.goal(f.owner, f.session.id)!.currentRunId!;
      firstRecoveryId ??= runId;
      const isFirst = runId === firstRecoveryId;
      const names: string[] = (body.tools || []).map((tool: any) => tool.function.name);
      assert(
        names.length > 0,
        'An authorized recovery request must declare actual SDK tools, not accept a plain-text pseudo-execution',
      );
      assert(names.includes('load_capabilities'), JSON.stringify(names));
      const recoveryContext = systemFact(body, 'LIGHTMAO_FAILURE_REPLAN_V1');
      assert.ok(recoveryContext.runtimeDirective);
      assert(Array.isArray(recoveryContext.runtimeDirective.readCoverage));
      assert.equal(recoveryContext.replaysPriorRequest, false);
      assert.equal(recoveryContext.adoptsUnknownSummary, false);
      const available = systemFact(body, 'LIGHTMAO_HOST_TOOLS_V1');
      assert.equal(available.runId, runId);
      assert.deepEqual([...available.tools].sort(), [...names].sort());
      const collaboration = systemFact(
        body,
        (value) =>
          value?.plan?.id === f.session.id &&
          Array.isArray(value.tasks) &&
          Object.hasOwn(value, 'nextWindowGuidance'),
      );
      assert.equal(collaboration.plan.window, collaborationPlan.window);
      assert.equal(collaboration.plan.revision, collaborationPlan.revision);
      assert.equal(collaboration.plan.projectId, f.project.id);
      assert.equal(collaboration.nextWindowGuidance.recommendation, 'verify_and_merge');
      assert.equal(collaboration.nextWindowGuidance.window, collaborationPlan.window);
      assert.equal(collaboration.nextWindowGuidance.revision, collaborationPlan.revision);
      assert.deepEqual(collaboration.nextWindowGuidance.taskIds, [child.id]);
      const delivery = collaboration.tasks.find((task: any) => task.id === child.id);
      assert(delivery, 'Actual host task, not merely a historical Main claim, must enter the wire');
      assert.equal(delivery.parentRunId, oldRun.id);
      assert.equal(delivery.goalBinding.goalId, f.goal.id);
      assert.equal(delivery.goalBinding.contractHash, f.goal.contractHash);
      assert(['reported', 'verified'].includes(delivery.status));
      assert.equal(delivery.changes.length, 1);
      assert.equal(delivery.changes[0].path, childPath);
      assert.equal(
        delivery.settlement.settled,
        false,
        'A finished worker or verified source delivery remains unsettled until actual integration',
      );
      coordinationTasks.set(runId, delivery.id);
      assert.doesNotMatch(
        JSON.stringify(body),
        /CHILD_PRIVATE_REASONING_MUST_NOT_ENTER_MAIN_CONTEXT/,
      );
      const turn = turns.get(runId) || 0;
      turns.set(runId, turn + 1);
      declared.set(runId, [...(declared.get(runId) || []), names]);
      if (!isFirst) {
        const workingSet = systemFact(body, 'LIGHTMAO_GOAL_WORKING_SET_V1');
        assert.equal(workingSet.goalId, f.goal.id);
        assert.equal(workingSet.contractHash, f.goal.contractHash);
        assert.equal(workingSet.referenceOnly, true);
        assert.equal(workingSet.grantsAcceptance, false);
        assert.equal(workingSet.grantsProgress, false);
        const page = workingSet.entries.find(
          (entry: any) => entry.name === 'read_file' && entry.path === inputPath,
        );
        assert.ok(
          page,
          'The actual second Main HTTP request must carry the first Main source page',
        );
        assert.equal(page.runId, firstRecoveryId);
        assert.equal(page.ref, inheritedPageRef);
        assert.equal(page.payloadSha256, inheritedPayloadSha256);
        assert.equal(page.fileSha256, inputSha256);
        assert.equal(page.currentFileVerified, true);
        assert.equal(page.offset, inputOffset);
        assert.equal(page.end, inputEnd);
        assert.equal(page.totalChars, inputContents.length);
        assert.equal(page.nextOffset, inputEnd);
        assert.equal(page.contents, inputPage);
        assert.doesNotMatch(page.contents, /UNREAD_PREFIX|UNREAD_SUFFIX/);
        const coverage = recoveryContext.runtimeDirective.readCoverage.find(
          (entry: any) => entry.path === inputPath && entry.fileSha256 === inputSha256,
        );
        assert.ok(coverage, 'Next Main runtime directive must retain exact version-bound coverage');
        assert(
          coverage.ranges.some(
            ([start, end]: [number, number]) => start <= inputOffset && end >= inputEnd,
          ),
        );
        inheritedPages.set(runId, page.contents);
        assert.doesNotMatch(
          JSON.stringify(body),
          /PRIVATE_PRIOR_MAIN_REASONING|PRIVATE_UNCOMMITTED_UNKNOWN_FACT|ORIGINAL_UNKNOWN_SUMMARY_DO_NOT_ADOPT/,
        );
      }
      if (turn === 0) {
        sse(res, call('load_capabilities', { groups: ['code', 'project', 'collaboration'] }));
        return;
      }
      for (const name of [
        'read_file',
        'write_file',
        'edit_file',
        'read_subagent_changes',
        'verify_subagent_result',
        'delegate_subagent',
        'advance_subagent_window',
      ])
        assert(
          names.includes(name),
          'Newly loaded tool must survive each subsequent reconstructed system: ' +
            name +
            ' turn ' +
            turn,
        );
      if (isFirst && turn === 1)
        sse(res, {
          ...call('read_file', { path: inputPath, offset: inputOffset, limit: inputPage.length }),
          reasoning_content: privateThinking,
        });
      else if (isFirst && turn === 2)
        sse(res, call('write_file', { path: outputPath(runId), content: outputText(runId) }));
      else if (isFirst && turn === 3)
        sse(res, call('read_file', { path: outputPath(runId), offset: 0, limit: 4000 }));
      else if (!isFirst && turn === 1)
        sse(
          res,
          call('read_subagent_changes', {
            taskId: coordinationTasks.get(runId)!,
            path: childPath,
            view: 'after',
            offset: 0,
            limit: 4000,
          }),
        );
      else if (!isFirst && turn === 2) {
        assert(
          body.messages.some(
            (message: any) =>
              message.role === 'tool' &&
              contentText(message.content).includes('ACTUAL_PRIVATE_SOURCE'),
          ),
          'Main must actually receive the private source before verifying this delivery',
        );
        sse(res, call('verify_subagent_result', { taskId: coordinationTasks.get(runId)! }));
      } else if (!isFirst && turn === 3)
        sse(
          res,
          call('write_file', {
            path: outputPath(runId),
            content: 'ACTUAL_EXECUTED_RECOVERY_' + runId + '\n' + inheritedPages.get(runId)!,
          }),
        );
      else if (!isFirst && turn === 4)
        sse(res, call('read_file', { path: outputPath(runId), offset: 0, limit: 4000 }));
      else if (!isFirst && turn === 5)
        sse(
          res,
          call('edit_file', {
            path: outputPath(runId),
            oldText: inheritedPages.get(runId)!,
            newText: inheritedPages.get(runId)! + '\nEDITED_FROM_VERIFIED_HANDOFF',
          }),
        );
      else if (!isFirst && turn === 6)
        sse(res, call('read_file', { path: outputPath(runId), offset: 0, limit: 4000 }));
      else
        sse(res, {
          role: 'assistant',
          content:
            'Actual read and independent file write completed; original summary remains unknown and acceptance remains pending.',
        });
    });
    const assertExecution = async (runId: string) => {
      assert.equal(
        turns.get(runId),
        runId === firstRecoveryId ? 5 : 8,
        'Only a completed real load/read/write/read cycle can satisfy this fixture',
      );
      assert.equal(
        await readFile(join(f.project.root, outputPath(runId)), 'utf8'),
        outputText(runId),
      );
      const details = f.local.store
        .list<any>('tool-detail', f.owner)
        .filter((row) => row.runId === runId);
      for (const name of ['load_capabilities', 'read_file', 'write_file'])
        assert(
          details.some((row) => row.name === name && !row.isError),
          'Actual successful tool receipt missing: ' + name,
        );
      assert(details.filter((row) => row.name === 'read_file' && !row.isError).length >= 2);
      assert.equal(
        details.filter((row) => row.isError).length,
        0,
        JSON.stringify(details.map((row) => ({ name: row.name, summary: row.summary }))),
      );
      const reads = details
        .filter((row) => row.name === 'read_file')
        .map((row) =>
          contentText(
            JSON.parse(f.local.store.get<{ text: string }>('tool-payload', row.id, f.owner)!.text)
              .result.content,
          ),
        );
      assert(
        reads.some((text) => text.includes('ACTUAL_RECOVERY_INPUT')),
        'Actual reads retain the original page, directly or in the independently written output',
      );
      if (runId !== firstRecoveryId) {
        assert.equal(inheritedPages.get(runId), inputPage);
        assert(details.some((row) => row.name === 'edit_file' && !row.isError));
        for (const name of ['read_subagent_changes', 'verify_subagent_result'])
          assert.equal(details.filter((row) => row.name === name && !row.isError).length, 1);
        assert(
          details.every(
            (row) => !['delegate_subagent', 'advance_subagent_window'].includes(row.name),
          ),
          'Open delivery guidance authorizes no duplicate worker or fake window advancement',
        );
        assert(
          details
            .filter((row) => row.name === 'read_file')
            .every((row) => {
              const payload = f.local.store.get<{ text: string }>('tool-payload', row.id, f.owner)!;
              return JSON.parse(payload.text).arguments.path !== inputPath;
            }),
          'Second Main must use inherited exact bytes rather than rereading the original file start',
        );
      }
      assert(
        reads.some((text) => text.includes(outputText(runId))),
        'The actual reread must contain the bytes written by this Main',
      );
      assert(
        declared
          .get(runId)!
          .slice(1)
          .every((names) => names.includes('write_file')),
        'Loaded tools remain declared after the third and following actual tool turns',
      );
      const wire = f.local.traces
        .events(f.owner, runId)
        .events.filter((event) => event.kind === 'model.request')
        .map((event) => f.local.traces.payloadValue(f.owner, runId, event.payloadRef!) as any);
      assert(
        wire.some((payload) =>
          payload.tools?.some((tool: any) => tool.function?.name === 'load_capabilities'),
        ),
      );
      assert(
        wire.filter((payload) =>
          payload.tools?.some((tool: any) => tool.function?.name === 'write_file'),
        ).length >= 4,
        'Trace of actual SDK payloads must include the loaded file tools on all later requests',
      );
    };
    const recovered = await f.recover(oldRun.id);
    assert.equal(recovered.status, 'completed', JSON.stringify(f.diagnostic()));
    await assertExecution(recovered.id);
    const inheritedDetail = f.local.store
      .list<any>('tool-detail', f.owner)
      .find(
        (detail) =>
          detail.runId === recovered.id &&
          detail.name === 'read_file' &&
          JSON.parse(f.local.store.get<{ text: string }>('tool-payload', detail.id, f.owner)!.text)
            .arguments.path === inputPath,
      );
    assert.ok(inheritedDetail);
    const originalPageRef: unknown = inheritedDetail.id;
    assert(typeof originalPageRef === 'string');
    inheritedPageRef = originalPageRef;
    inheritedPayloadSha256 = inheritedDetail.sha256;
    const inheritedRows = f.local.store.db
      .prepare(
        "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('tool-detail','tool-payload') ORDER BY kind",
      )
      .all(originalPageRef);
    const events = f.local.traces.events(f.owner, recovered.id).events;
    const prepared = events.find((event) => event.kind === 'goal.recovery.new_context');
    assert(prepared, 'Actual server transformContext must use the sealed independent lane');
    const witness = f.local.traces.payloadValue(f.owner, recovered.id, prepared.payloadRef!) as any;
    assert.equal(witness.oldRequestReplayed, false);
    assert.equal(witness.priorSummaryAdopted, false);
    assert.equal(witness.contractHash, f.goal.contractHash);
    const requests = events
      .filter((event) => event.kind === 'model.request')
      .map((event) => f.local.traces.payloadValue(f.owner, recovered.id, event.payloadRef!) as any);
    assert(
      requests.some((payload) => JSON.stringify(payload).includes('LIGHTMAO_FAILURE_REPLAN_V1')),
    );
    assert(requests.some((payload) => JSON.stringify(payload).includes(f.goal.objective)));
    for (const request of requests)
      assert.doesNotMatch(
        JSON.stringify(request),
        /PRIVATE_UNCOMMITTED_UNKNOWN_FACT|ORIGINAL_UNKNOWN_SUMMARY_DO_NOT_ADOPT/,
      );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('conversation-attempt','conversation-summary-input','conversation-summary-response') ORDER BY kind",
        )
        .all(id),
      raw,
    );
    assertOriginalRows(f, original);
    assert.equal(f.gateway.filter((request) => request.traceId === oldRun.id).length, 1);
    assert.deepEqual(f.controls, []);
    assert.deepEqual(f.errors, []);
    const recovery = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
    assert(
      ['waiting', 'active'].includes(recovery.status),
      'Unresolved summary stays isolated pending a fresh check',
    );
    assert(
      recovery.quarantines.some(
        (q) => q.id === 'context-summary-barrier:' + f.session.id && q.status === 'unknown',
      ),
    );
    assert.ok(recovery.nextCheckAt);
    t.mock.timers.setTime(
      Math.max(
        Date.now() + 1,
        Date.parse(recovery.nextCheckAt!) + 1,
        Date.parse(f.local.workflows.goal(f.owner, f.session.id)!.nextRunAt || '') + 1 || 0,
      ),
    );
    await f.local.tick();
    const next = await until(
      () =>
        f.local.store
          .list<Run>('run', f.owner)
          .find(
            (run) =>
              run.goalId === f.goal.id &&
              run.id !== oldRun.id &&
              run.id !== recovered.id &&
              run.status !== 'running',
          ),
      f.diagnostic,
    );
    assert.equal(next.status, 'completed', JSON.stringify(f.diagnostic()));
    await assertExecution(next.id);
    assert(
      f.local.traces
        .events(f.owner, next.id)
        .events.some((event) => event.kind === 'goal.recovery.new_context'),
      'A subsequent Main must receive a freshly sealed activation rather than reusing the first active prefix',
    );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('conversation-attempt','conversation-summary-input','conversation-summary-response') ORDER BY kind",
        )
        .all(id),
      raw,
    );
    assert.equal(f.gateway.filter((request) => request.traceId === oldRun.id).length, 1);
    assert.equal(await readFile(join(f.project.root, inputPath), 'utf8'), inputContents);
    const verifiedDelivery = f.local.collaboration.get(f.owner, f.project.id, child.id);
    assert.equal(verifiedDelivery.status, 'verified');
    assert.equal(verifiedDelivery.verifiedRunId, next.id);
    assert.equal(verifiedDelivery.activeParentRunId, next.id);
    assert.equal(verifiedDelivery.parentRunId, oldRun.id);
    assert.deepEqual(verifiedDelivery.runtimeAttempt, originalChildAttempt);
    assert.equal(
      f.local.collaboration.taskSettlement(f.owner, f.project.id, child.id).settled,
      false,
    );
    assert.equal(f.local.collaboration.tasks(f.owner, f.session.id).length, 1);
    assert.equal(
      f.local.collaboration.plan(f.owner, f.session.id)!.window,
      collaborationPlan.window,
    );
    assert.equal(
      f.local.collaboration.plan(f.owner, f.session.id)!.revision,
      collaborationPlan.revision,
    );
    assert.equal(childTurns, 3, 'The existing finished worker is never replayed or redelegated');
    await assert.rejects(
      readFile(join(f.project.root, childPath)),
      { code: 'ENOENT' },
      'Current-Main verification is not a merge or a settled delivery',
    );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE owner=? AND ((kind=? AND id=?) OR (kind='subagent-base' AND id=?)) ORDER BY kind",
        )
        .all(f.owner, SUBAGENT_ATTEMPT_KIND, originalChildAttempt.id, child.id),
      originalChildRows,
    );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('tool-detail','tool-payload') ORDER BY kind",
        )
        .all(originalPageRef),
      inheritedRows,
      'The carried file page remains a reference to unchanged original tool archives',
    );
    const nextWire = f.local.traces
      .events(f.owner, next.id)
      .events.filter((event) => event.kind === 'model.request')
      .map((event) => f.local.traces.payloadValue(f.owner, next.id, event.payloadRef!) as any);
    for (const request of nextWire)
      assert.doesNotMatch(
        JSON.stringify(request),
        /PRIVATE_UNCOMMITTED_UNKNOWN_FACT|ORIGINAL_UNKNOWN_SUMMARY_DO_NOT_ADOPT/,
      );
    assert.deepEqual(f.controls, []);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'closing and reopening the isolated host automatically recovers its interrupted Main, without resume',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 'hold'),
      first = await f.start();
    await until(() => f.held(), f.diagnostic);
    // Closing this private fixture host invokes the production shutdown lifecycle.
    await f.reopen();
    f.held()?.destroy();
    const interrupted = await f.failed(first);
    assert.equal(interrupted.status, 'interrupted', interrupted.error);
    const original = oldRunRows(f, first.id),
      usage = await settledUsages(f, first.id);
    const usageBytes = usage.map((row) =>
      f.api.store.db.prepare("SELECT data FROM records WHERE kind='usage' AND id=?").get(row.id),
    );
    const recovery = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
    assert.equal(recovery.failureKind, 'host_restart');
    const recovered = await f.recover(first.id);
    assert.equal(recovered.status, 'completed', JSON.stringify(f.diagnostic()));
    assertOriginalRows(f, original);
    assert.deepEqual(
      usage.map((row) =>
        f.api.store.db.prepare("SELECT data FROM records WHERE kind='usage' AND id=?").get(row.id),
      ),
      usageBytes,
    );
    assert.equal(f.gateway.filter((request) => request.traceId === first.id).length, 1);
    assert.deepEqual(f.controls, []);
    assert.deepEqual(f.errors, []);
  },
);

for (const repeatedFailure of ['503', 'reset'] as const)
  test(
    'unknown native dependency permits two genuinely failed ' +
      repeatedFailure +
      ' continuations and a third new Main, while same-incident polling never mints another ticket',
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t, 'hold'),
        first = await f.start();
      await until(
        () => f.held(),
        () => f.diagnostic(),
      );
      const png = encodePng({ width: 1, height: 1, data: Uint8Array.from([19, 27, 31, 255]) });
      const job = await f.local.references.understandImage(
        f.owner,
        f.project.id,
        'coordinator-original-capture',
        hash('unchanged original source'),
        png,
        'image/png',
        f.token,
        f.session.id,
        first.id,
      );
      assert.equal(job.status, 'unknown');
      // The real effect precedes the Main interruption. A stopped Goal may
      // query this receipt, but cannot mint a new paid request for a fixture.
      f.held()!.destroy();
      await f.failed(first);
      await settledUsages(f, first.id);
      const originalJob = f.api.store.db
        .prepare("SELECT data FROM records WHERE kind='perception-job' AND id=?")
        .get(job.id);
      const originalUsage = f.api.store.db
        .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
        .get(job.usageId!);
      const originalIntent = f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE kind='image-observation-intent' AND owner=?",
        )
        .all(f.owner);
      assert.ok(originalJob);
      assert.ok(originalUsage);
      assert.equal(JSON.parse(originalUsage.data as string).status, 'unknown');
      const preservedRuns = [oldRunRows(f, first.id)];
      const failedUsages: { id: string; row: unknown }[] = [];
      const tickets: GoalCoordinationTicket[] = [],
        inspect = GoalCoordinator.prototype.inspect;
      // Transparent observation of the actual scheduler coordinator. All inputs,
      // outputs, CAS claims, fresh checks and model dispatches remain real.
      t.mock.method(
        GoalCoordinator.prototype,
        'inspect',
        async function (this: GoalCoordinator, ...args: Parameters<GoalCoordinator['inspect']>) {
          const ticket = (await Reflect.apply(inspect, this, args)) as GoalCoordinationTicket;
          if (ticket.goalId === f.goal.id) tickets.push(structuredClone(ticket));
          return ticket;
        },
      );
      let injectedFailures = 0;
      f.onMain((_body, res) => {
        if (injectedFailures < 2) {
          injectedFailures++;
          if (repeatedFailure === 'reset') res.destroy();
          else {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: { message: 'Synthetic recovered Main HTTP503; preserve original receipt' },
              }),
            );
          }
        } else
          sse(res, {
            role: 'assistant',
            content:
              'Third independent Main succeeded; original external job remains unknown. Acceptance is still pending.',
          });
      });
      const known = new Set([first.id]);
      const activations: { incidentId: string; cause: string; runId: string }[] = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
        assert.ok(before.nextCheckAt);
        assert(
          Date.parse(before.nextCheckAt!) > Date.now(),
          'Each genuinely failed Main retains a future persisted backoff',
        );
        await f.local.tick();
        assert.equal(
          f.local.store.list<Run>('run', f.owner).filter((run) => run.goalId === f.goal.id).length,
          known.size,
          'An early scheduler tick must not bypass backoff',
        );
        t.mock.timers.setTime(Date.parse(before.nextCheckAt!) + 1);
        await f.local.tick();
        const started = f.local.store
          .list<Run>('run', f.owner)
          .find((run) => run.goalId === f.goal.id && !known.has(run.id));
        assert.ok(
          started,
          'A new actual native failure must permit one independent Main even when the same external UUID is still unknown',
        );
        known.add(started.id);
        const done = await until(() => {
          const run = f.local.store.get<Run>('run', started.id, f.owner);
          return run &&
            run.status !== 'running' &&
            !f.local.workflows.goal(f.owner, f.session.id)?.currentRunId
            ? run
            : undefined;
        }, f.diagnostic);
        assert.equal(
          done.status,
          attempt < 2 ? 'failed' : 'completed',
          JSON.stringify(f.diagnostic()),
        );
        const rows = f.local.store
          .list<any>('goal-failure-recovery', f.owner)
          .filter((row) => row.goalId === f.goal.id && row.event === 'activated');
        const activated = rows.at(-1)!;
        activations.push({
          incidentId: activated.state.incidentId,
          cause: activated.state.causalRecoveryKey,
          runId: done.id,
        });
        preservedRuns.push(oldRunRows(f, done.id));
        const usage = await settledUsages(f, done.id);
        for (const row of usage)
          failedUsages.push({
            id: row.id,
            row: f.api.store.db
              .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
              .get(row.id),
          });
      }
      assert.equal(injectedFailures, 2);
      assert.equal(
        new Set(activations.map((row) => row.cause)).size,
        1,
        'No source/environment/new-receipt progress was invented',
      );
      assert.equal(
        new Set(activations.map((row) => row.incidentId)).size,
        3,
        'Only the actual failed Main witness advances the recovery incident',
      );
      const successful = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
      assert.equal(
        successful.incidentId,
        activations.at(-1)!.incidentId,
        'A plain successful handoff cannot invent a new failure incident',
      );
      const claimCount = f.local.store
        .list<any>('goal-coordination-claim', f.owner)
        .filter((row) => row.goalId === f.goal.id).length;
      assert.equal(claimCount, 3);
      // These are test observations, not a product cumulative wait/step limit.
      for (let check = 0; check < 3; check++) {
        const recovery = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
        const goal = f.local.workflows.goal(f.owner, f.session.id)!;
        t.mock.timers.setTime(
          Math.max(
            Date.now() + 1,
            Date.parse(recovery.nextCheckAt!) + 1,
            Date.parse(goal.nextRunAt || '') + 1 || 0,
          ),
        );
        await f.local.tick();
        const after = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
        assert.equal(after.status, 'active');
        assert.equal(after.incidentId, successful.incidentId);
        assert.equal(after.causalRecoveryKey, successful.causalRecoveryKey);
        assert.equal(
          f.local.store.list<Run>('run', f.owner).filter((run) => run.goalId === f.goal.id).length,
          4,
        );
        assert.equal(
          f.local.store
            .list<any>('goal-coordination-claim', f.owner)
            .filter((row) => row.goalId === f.goal.id).length,
          claimCount,
        );
      }
      const limited = tickets.filter((ticket) => ticket.limited && ticket.phase === 'main');
      assert.equal(
        new Set(limited.filter((ticket) => ticket.canProceed).map((ticket) => ticket.recoveryKey))
          .size,
        3,
      );
      assert(
        limited
          .slice(-3)
          .every((ticket) => !ticket.canProceed && ticket.reason === 'waiting-for-evidence'),
        'Actual same-incident fresh inspections retain the consumed material claim',
      );
      for (const rows of preservedRuns) assertOriginalRows(f, rows);
      for (const row of failedUsages)
        assert.deepEqual(
          f.api.store.db
            .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
            .get(row.id),
          row.row,
        );
      assert.deepEqual(
        f.api.store.db
          .prepare("SELECT data FROM records WHERE kind='perception-job' AND id=?")
          .get(job.id),
        originalJob,
      );
      assert.deepEqual(
        f.api.store.db
          .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
          .get(job.usageId!),
        originalUsage,
      );
      assert.deepEqual(
        f.local.store.db
          .prepare(
            "SELECT kind,id,owner,data FROM records WHERE kind='image-observation-intent' AND owner=?",
          )
          .all(f.owner),
        originalIntent,
      );
      assert.equal(f.perceptionRequests.filter((request) => request.method === 'POST').length, 1);
      assert.equal(
        new Set(f.gateway.map((request) => request.sha256)).size,
        f.gateway.length,
        'Every physical Main request is a distinct new body, never a replay',
      );
      assert.deepEqual(f.controls, []);
      assert.deepEqual(f.errors, []);
      const goal = f.local.workflows.goal(f.owner, f.session.id)!;
      assert.equal(goal.objective, f.goal.objective);
      assert.equal(goal.contractHash, f.goal.contractHash);
      assert.notEqual(goal.status, 'completed');
    },
  );

test(
  'an explicit user pause survives host reopen and repeated real scheduler ticks without automatic resume',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 'reset'),
      first = await f.start();
    await f.failed(first);
    const goal = f.local.workflows.goal(f.owner, f.session.id)!;
    const paused = await f.local.app.inject({
      method: 'POST',
      url: '/local/sessions/' + f.session.id + '/goal/control',
      headers: f.headers,
      payload: { action: 'pause', revision: goal.revision },
    });
    assert.equal(paused.statusCode, 200, paused.body);
    const raw = f.local.store.db
      .prepare("SELECT data FROM records WHERE kind='agent-goal' AND id=? AND owner=?")
      .get(f.goal.id, f.owner);
    await f.reopen();
    for (let i = 0; i < 3; i++) {
      t.mock.timers.setTime(Date.now() + 600001);
      await f.local.tick();
    }
    assert.equal(f.local.workflows.goal(f.owner, f.session.id)!.status, 'paused');
    assert.deepEqual(
      f.local.store.db
        .prepare("SELECT data FROM records WHERE kind='agent-goal' AND id=? AND owner=?")
        .get(f.goal.id, f.owner),
      raw,
    );
    assert.equal(
      f.local.store.list<Run>('run', f.owner).filter((run) => run.goalId === f.goal.id).length,
      1,
    );
    assert.equal(f.controls.length, 1, 'The only control action is the original user pause');
    assert.equal(f.gateway.length, 1);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'unknown native perception and write intents stay quarantined while the recovered Main reads the original receipt and writes an independent path',
  { timeout: 45000 },
  async (t) => {
    const f = await fixture(t, 'hold');
    // Existing affected source bytes precede the original request/fingerprint.
    await writeFile(join(f.project.root, 'quarantined.txt'), 'ORIGINAL_BYTES_MUST_REMAIN');
    const first = await f.start();
    await until(
      () => f.held(),
      () => f.diagnostic(),
    );
    const png = encodePng({ width: 1, height: 1, data: Uint8Array.from([1, 2, 3, 255]) });
    const sourceId = 'isolated-native-capture',
      sourceVersion = hash('original captured source');
    const job = await f.local.references.understandImage(
      f.owner,
      f.project.id,
      sourceId,
      sourceVersion,
      png,
      'image/png',
      f.token,
      f.session.id,
      first.id,
    );
    assert.equal(job.status, 'unknown');
    const detail = new ToolContextArchive(f.local.store).begin(
      f.scope(first.id),
      {
        id: 'original-unknown-write',
        name: 'write_file',
        arguments: { path: 'quarantined.txt', content: 'ORIGINAL_UNCERTAIN_WRITE' },
      },
      new Date().toISOString(),
    );
    f.held()!.destroy();
    await f.failed(first);
    await settledUsages(f, first.id);
    const oldTool = f.local.store.db
      .prepare(
        "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('tool-detail','tool-payload') ORDER BY kind",
      )
      .all(detail.id);
    const oldIntent = f.local.store.db
      .prepare(
        "SELECT kind,id,owner,data FROM records WHERE kind='image-observation-intent' AND owner=?",
      )
      .all(f.owner);
    const originalJob = f.api.store.db
      .prepare("SELECT data FROM records WHERE kind='perception-job' AND id=?")
      .get(job.id);
    const originalPerceptionUsage = f.api.store.db
      .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
      .get(job.usageId!);
    assert.ok(originalJob, 'Native API stores the original real receipt');
    assert.ok(originalPerceptionUsage, 'Native API stores the original real usage receipt');
    assert.equal(JSON.parse(originalPerceptionUsage.data as string).status, 'unknown');
    const oldRun = oldRunRows(f, first.id);
    let stage = 0;
    f.onMain((body, res) => {
      const names = body.tools.map((tool: any) => tool.function.name);
      if (!names.includes('get_perception_result') || !names.includes('write_file')) {
        assert(names.includes('load_capabilities'), JSON.stringify(names));
        sse(res, call('load_capabilities', { groups: ['perception', 'project'] }));
        return;
      }
      assert(names.includes('get_perception_result'));
      assert(names.includes('write_file'));
      if (stage++ === 0) sse(res, call('get_perception_result', { jobId: job.id, waitSeconds: 0 }));
      else if (stage === 2)
        sse(
          res,
          call('write_file', { path: 'quarantined.txt', content: 'FORBIDDEN_REPLAY_WRITE' }),
        );
      else if (stage === 3)
        sse(
          res,
          call('write_file', { path: 'independent.txt', content: 'ACTUAL_INDEPENDENT_SOURCE' }),
        );
      else
        sse(res, {
          role: 'assistant',
          content:
            'Original operation remains unknown. Independent source was written; acceptance remains pending.',
        });
    });
    const recovered = await f.recover(first.id);
    assert.equal(recovered.status, 'completed', JSON.stringify(f.diagnostic()));
    assert.equal(
      await readFile(join(f.project.root, 'quarantined.txt'), 'utf8'),
      'ORIGINAL_BYTES_MUST_REMAIN',
    );
    assert.equal(
      await readFile(join(f.project.root, 'independent.txt'), 'utf8'),
      'ACTUAL_INDEPENDENT_SOURCE',
    );
    const toolDetails = f.local.store
      .list<any>('tool-detail', f.owner)
      .filter((row) => row.runId === recovered.id);
    const lookup = toolDetails.find((row) => row.name === 'get_perception_result');
    assert(lookup, 'Recovered Main requested the original job receipt');
    const record = f.local.store.get<{text: string}>('tool-payload', lookup.id, f.owner);
    assert(record);
    const payload = JSON.parse(record.text);
    const observation = JSON.parse(payload.result.content[0].text);
    assert.equal(observation.id, job.id);
    assert.equal(observation.status, 'unknown');
    assert.equal(payload.result.details.outcome, 'unknown');
    assert.equal(lookup.isError, true, 'An unresolved job must not appear to have succeeded');
    assert(
      toolDetails.some(
        (row) => row.name === 'write_file' && row.isError && /quarantined/.test(row.argsSummary),
      ),
    );
    const rejectedWrite = toolDetails.find(
      (row) => row.name === 'write_file' && row.isError && /quarantined/.test(row.argsSummary),
    )!;
    const rejectedPayload = f.local.store.get<{ text: string }>(
      'tool-payload',
      rejectedWrite.id,
      f.owner,
    )!;
    assert.match(
      rejectedPayload.text,
      /原请求\/意图或受影响路径仍未核对/,
      'The real quarantine fence, rather than a schema or environment error, blocks the same path',
    );
    assert(
      toolDetails.some(
        (row) => row.name === 'write_file' && !row.isError && /independent/.test(row.argsSummary),
      ),
    );
    const again = await f.local.references.understandImage(
      f.owner,
      f.project.id,
      sourceId,
      sourceVersion,
      png,
      'image/png',
      f.token,
      f.session.id,
      first.id,
    );
    assert.equal(again.id, job.id);
    assert.equal(again.status, 'unknown');
    assert.equal(
      f.perceptionRequests.filter((request) => request.method === 'POST').length,
      1,
      'Original paid-effect intent is never re-POSTed',
    );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE id=? AND kind IN ('tool-detail','tool-payload') ORDER BY kind",
        )
        .all(detail.id),
      oldTool,
    );
    assert.deepEqual(
      f.local.store.db
        .prepare(
          "SELECT kind,id,owner,data FROM records WHERE kind='image-observation-intent' AND owner=?",
        )
        .all(f.owner),
      oldIntent,
    );
    assert.deepEqual(
      f.api.store.db
        .prepare("SELECT data FROM records WHERE kind='perception-job' AND id=?")
        .get(job.id),
      originalJob,
    );
    assert.deepEqual(
      f.api.store.db
        .prepare("SELECT data FROM records WHERE kind='usage' AND id=?")
        .get(job.usageId!),
      originalPerceptionUsage,
    );
    assertOriginalRows(f, oldRun);
    const recovery = f.local.workflows.failureRecovery(f.owner, f.session.id)!;
    assert(recovery.quarantines.some((q) => q.receiptRef === job.id && q.status === 'unknown'));
    assert(recovery.quarantines.some((q) => q.id === 'tool:' + detail.id));
    assert.deepEqual(f.controls, []);
    assert.deepEqual(f.errors, []);
  },
);

test(
  'ordinary network recovery can commit a new legitimate summary and continue its next real tool turn without the active-summary fallback',
  { timeout: 30000 },
  async (t) => {
    const f = await fixture(t, 'reset'),
      first = await f.start();
    await f.failed(first);
    await settledUsages(f, first.id);
    const old = oldRunRows(f, first.id);
    // Restore accumulated unsummarized protocol history through the existing
    // SessionService checkpoint producer in this disposable fixture. No Memory,
    // attestation or recovery result is fabricated; the real scheduler must
    // verify all raw sources before the next Main. Tiny messages exercise the
    // actual 300-message wire boundary without model-rate pressure or huge text.
    seedConversation(f.local.store, f.owner, f.session.id, 155, 8, 'RESTORED_RAW_SOURCE');
    assert.equal(f.local.store.list('conversation-attempt', f.owner).length, 0);
    assert.equal(f.local.store.list('conversation-memory', f.owner).length, 0);
    f.allowSummaries();
    let ordinary = 0;
    f.onMain((body, res) => {
      if (ordinary++ === 0) {
        assert(body.tools.some((tool: any) => tool.function.name === 'load_capabilities'));
        sse(res, call('load_capabilities', { groups: ['project', 'code'] }));
      } else
        sse(res, {
          role: 'assistant',
          content:
            'New ordinary summary was verified; the next independent tool turn completed. Goal acceptance remains pending.',
        });
    });
    const recovered = await f.recover(first.id);
    assert.equal(recovered.status, 'completed', JSON.stringify(f.diagnostic()));
    assert(ordinary >= 2, 'A second actual Main provider call must follow the real tool result');
    assert(
      f.summaries.length > 0,
      'Normal history.prepare must issue a new summary after activation',
    );
    const attempts = f.local.store
      .list<any>('conversation-attempt', f.owner)
      .filter((row) => row.runId === recovered.id);
    assert(attempts.length > 0);
    assert(attempts.every((row) => row.state === 'validated' && row.outcome === 'complete'));
    assert(
      f.local.store
        .list<any>('conversation-memory', f.owner)
        .some((row) => row.projectId === f.project.id),
    );
    const events = f.local.traces.events(f.owner, recovered.id).events;
    assert(
      !events.some((event) => event.kind === 'goal.recovery.new_context'),
      'A normal network recovery must use ordinary prepare rather than the summary-barrier lane',
    );
    assert(
      events.filter((event) => event.kind === 'model.request' && event.name === 'conversation')
        .length >= 2 ||
        f.gateway.filter((row) => row.traceId === recovered.id).length >= f.summaries.length + 2,
    );
    assertOriginalRows(f, old);
    assert.equal(f.gateway.filter((row) => row.traceId === first.id).length, 1);
    assert.deepEqual(f.controls, []);
    assert.deepEqual(f.errors, []);
  },
);
