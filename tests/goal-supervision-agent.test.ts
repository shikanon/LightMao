import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { blobPath } from '../apps/agent/workspace-storage.ts';
import { SessionWorkspace } from '../apps/agent/session-workspace.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  buildGoalReviewPrompt,
  parseGoalReviewInput,
  type GoalReviewInput,
  type GoalReviewResult,
} from '../apps/agent/goal-supervisor-protocol.ts';
import type {
  LocalBootstrap,
  Run,
  RunEvent,
  Session,
  SessionView,
} from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import type { TraceReview } from '../packages/shared/trace-review.ts';
import type { GoalReviewIntent } from '../packages/shared/goal-supervision.ts';

type Body = {
  stream?: boolean;
  messages: {
    role: string;
    content: unknown;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  }[];
  tools?: unknown[];
  [key: string]: unknown;
};
const auditReport = { findings: '核对当前项目交付文件，结果符合指定目标。', verification: '检查本次写入和原文件的当前版本，文件内容与要求一致。', limitations: '仅核对本次交付。' };
type MainReply = { text: string } | { tool: [string, Record<string, unknown>] };
type Local = Awaited<ReturnType<typeof createLocalAgent>>;
type Api = Awaited<ReturnType<typeof createApi>>;
type ArchivedReviewInput = {
  id: string;
  text: string;
  sha256: string;
  bytes: number;
  goalId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  contractHash: string;
  sourceVersion?: string;
  environmentVersion?: string;
};
type ReviewWire = {
  body: Body;
  snapshot: GoalReviewInput;
  closedBeforeResponse: boolean;
  inputBeforeResponse: ArchivedReviewInput;
  responseText?: string;
};
const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
const progressReportMarker = 'LIGHTMAO_MAIN_PROGRESS_REPORT_V1';
const progressReportText =
  '主 Agent 正文交接：已推进当前工作，最终验收仍待宿主核实，下一步核验实际产物。';
function gate() {
  let enter!: () => void, release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => enter(),
    release: () => release(),
  };
}
const suggestion = 'INDEPENDENT_NEW_EXPLORATION_' + randomUUID();
const changeStrategy = (): GoalReviewResult => ({
  action: 'change_strategy',
  summary: '主 Agent 的口头完成没有对应实际交付，需要新的可检验行动。',
  newAttempts: [
    {
      hypothesis: suggestion,
      steps: ['实际写入 evidence.txt，然后由宿主重新校验当前文件哈希并提交完成候选。'],
      successSignal: '当前工程真实文件可回读，候选进入独立核验而非口头完成。',
    },
  ],
  completionAssessment: {
    status: 'not_ready',
    explanation: '对话里仅有完成声明。',
    missingEvidence: ['当前文件的独立核验'],
  },
});
const needsUser = (): GoalReviewResult => ({
  action: 'needs_user',
  summary: '测试边界已观测，停止自动续跑。',
  newAttempts: [],
  completionAssessment: {
    status: 'unknown',
    explanation: '尚无可接受的完成候选。',
    missingEvidence: ['用户选择'],
  },
  question: '接下来要验证哪个明确的目标？',
});
const approve = (snapshot: GoalReviewInput): GoalReviewResult => ({
  action: 'completion_candidate',
  candidateId: snapshot.candidate!.id,
  summary: '主干已按原目标提交候选，交给宿主独立核验，文字不是实际验收。',
  newAttempts: [],
  completionAssessment: {
    status: 'candidate',
    explanation: '这里只认可当前快照中的候选标识，不替代当前文件及运行验证。',
    missingEvidence: [],
  },
});

function assertReviewArchives(
  local: Local,
  owner: string,
  projectId: string,
  sessionId: string,
  goalId: string,
  wire: ReviewWire,
  outcome: 'goal.review.finished' | 'goal.review.failed',
) {
  const input = wire.inputBeforeResponse,
    original = JSON.stringify(wire.snapshot),
    inputHash = createHash('sha256').update(original).digest('hex'),
    stored = local.store.get<ArchivedReviewInput>('goal-review-input', input.id, owner),
    intent = local.store.get<GoalReviewIntent>('goal-review-intent', input.id, owner)!;
  assert.deepEqual(
    stored,
    input,
    'input saved before the wire request must remain unchanged after review',
  );
  assert.equal(input.text, original);
  assert.equal(input.sha256, inputHash);
  assert.equal(input.bytes, Buffer.byteLength(original));
  assert.equal(input.goalId, goalId);
  assert.equal(input.projectId, projectId);
  assert.equal(input.sessionId, sessionId);
  assert.equal(input.runId, intent.sourceRunId);
  assert.equal(input.contractHash, intent.contractHash);
  assert.equal(input.contractHash, wire.snapshot.contract.contractHash);
  assert.equal(input.sourceVersion, intent.sourceVersion);
  assert.equal(input.environmentVersion, intent.environmentVersion);
  assert.equal(local.store.get('goal-review-input', input.id, randomUUID()), undefined);
  assert.deepEqual(JSON.parse(input.text), parseGoalReviewInput(wire.snapshot));
  const forbidden = new Set([
    'tools',
    'tool_calls',
    'toolResults',
    'transcript',
    'subagents',
    'children',
    'reasoning',
    'reasoning_content',
    'thinking',
  ]);
  const checkKeys = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      assert(
        !forbidden.has(key),
        'private tool/child/reasoning fields cannot enter archived input',
      );
      checkKeys(item);
    }
  };
  checkKeys(JSON.parse(input.text));
  const events = local.store
      .list<TraceEvent>('trace-event', owner)
      .filter((event) => event.spanId === input.id),
    started = events.find((event) => event.kind === 'goal.review.started')!,
    ended = events.find((event) => event.kind === outcome)!;
  assert(
    started && ended,
    'both start and terminal review trace records must retain the same intent',
  );
  assert.equal(started.traceId, input.runId);
  assert.equal(ended.traceId, input.runId);
  const startPayload = local.traces.payloadValue(
      owner,
      started.traceId,
      started.payloadRef!,
    ) as any,
    endPayload = local.traces.payloadValue(owner, ended.traceId, ended.payloadRef!) as any;
  assert.deepEqual(startPayload.inputArchive, {
    kind: 'goal-review-input',
    id: input.id,
    sha256: inputHash,
    bytes: input.bytes,
  });
  assert.deepEqual(
    startPayload.snapshot,
    wire.snapshot,
    'this fixture has no private secrets requiring trace redaction',
  );
  assert.equal(endPayload.audit.inputHash, inputHash);
  const response = local.store.get<{
    text: string;
    sha256: string;
    bytes: number;
    goalId: string;
    runId: string;
  }>('goal-review-response', input.id, owner)!;
  assert.equal(typeof wire.responseText, 'string');
  assert.equal(
    response.text,
    wire.responseText,
    'raw response must survive normalization or rejection without rewriting',
  );
  assert.equal(response.sha256, createHash('sha256').update(wire.responseText!).digest('hex'));
  assert.equal(response.bytes, Buffer.byteLength(wire.responseText!));
  assert.equal(response.goalId, goalId);
  assert.equal(response.runId, input.runId);
  assert.equal(endPayload.audit.responseHash, response.sha256);
  assert.equal(local.store.get('goal-review-response', input.id, randomUUID()), undefined);
}

async function fixture(
  handlers: {
    main: (body: Body, count: number) => MainReply | Promise<MainReply>;
    report?: (body: Body, count: number) => MainReply | Promise<MainReply>;
    review: (
      snapshot: GoalReviewInput,
      body: Body,
      count: number,
    ) => GoalReviewResult | Promise<GoalReviewResult>;
    release?: () => void;
  },
  fn: (context: {
    api: Api;
    local: Local;
    owner: string;
    headers: { authorization: string };
    project: LocalBootstrap['projects'][number];
    session: SessionView;
    main: Body[];
    reports: Body[];
    reviews: ReviewWire[];
    until: (check: () => boolean, label: string, ms?: number) => Promise<void>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-supervision-pi-'));
  const main: Body[] = [],
    reports: Body[] = [],
    reviews: ReviewWire[] = [],
    errors: string[] = [];
  let reviewOwner: string | undefined;
  let executionRoot: string;
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      if (body.stream === false) {
        assert.deepEqual(
          body.response_format,
          { type: 'json_object' },
          'the real review gateway request must explicitly require JSON',
        );
        const prompt = body.messages.map((message) => text(message.content)).join('\n');
        assert(
          prompt.includes('LIGHTMAO_GOAL_SUPERVISOR_V1'),
          'all nonstream fixture calls must be the independent reviewer',
        );
        const encoded = prompt.match(
          /<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/,
        )?.[1];
        assert(encoded, 'the worker must prepare its own bounded review prompt');
        const snapshot = parseGoalReviewInput(JSON.parse(encoded));
        assert(
          body.messages.some(
            (message) => message.role === 'user' &&
              text(message.content) === buildGoalReviewPrompt(snapshot),
          ),
          'the authenticated native gateway must retain the exact current worker guidance and snapshot',
        );
        assert(reviewOwner);
        const inputBeforeResponse = local.store
          .list<ArchivedReviewInput>('goal-review-input', reviewOwner)
          .find((row) => row.text === JSON.stringify(snapshot));
        assert(
          inputBeforeResponse,
          'original owner-scoped review input must exist before the upstream request arrives',
        );
        const wire: ReviewWire = {
          body,
          snapshot,
          closedBeforeResponse: false,
          inputBeforeResponse,
        };
        reviews.push(wire);
        response.once('close', () => {
          if (!response.writableEnded) wire.closedBeforeResponse = true;
        });
        const result = await handlers.review(snapshot, body, reviews.length);
        wire.responseText = JSON.stringify(result);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'review-' + reviews.length,
            object: 'chat.completion',
            choices: [
              {
                message: { role: 'assistant', content: wire.responseText },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 101, completion_tokens: 23, total_tokens: 124 },
          }),
        );
        return;
      }
      assert.equal(body.stream, true, 'the real Pi main loop must use the streaming gateway');
      const isReport = body.messages.some(
        (message) =>
          message.role === 'system' && text(message.content).includes(progressReportMarker),
      );
      let reply: MainReply;
      if (body.messages.some(m => m.role === 'system' && text(m.content).includes('你是目标调度助手'))) {
        assert(!body.tools?.length);
        const payload = body.messages.at(-1)!.content;
        const {currentUser} = JSON.parse(Array.isArray(payload) ? payload[0].text : text(payload));
        assert.ok(['现在还差什么？', '验收标准是什么？', '进展如何？'].includes(currentUser));
        reply = {text:JSON.stringify({action:'query', quote:currentUser,
          ...(currentUser === '验收标准是什么？' && {topic:'criteria'})})};
      } else if (isReport) {
        reports.push(body);
        assert(!body.tools?.length, 'the main progress handoff must expose no executable tools');
        assert.equal(body.max_tokens, 2048, 'the handoff output must have its own bound');
        assert.equal(body.reasoning_effort, 'none', 'the main handoff must disable reasoning');
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.deepEqual(
          body.response_format,
          { type: 'json_object' },
          'the authenticated gateway must forward the main handoff JSON format',
        );
        reply = handlers.report
          ? await handlers.report(body, reports.length)
          : { text: JSON.stringify({ summary: progressReportText }) };
      } else {
        main.push(body);
        reply = await handlers.main(body, main.length);
      }
      if ('tool' in reply && reply.tool[0] === 'complete_goal') {
        const evidence = reply.tool[1].evidence as {kind:string; ref:string}[];
        for (const file of evidence) if (file.kind === 'file') file.ref = join(executionRoot, file.ref);
      }
      const delta =
        'tool' in reply
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: isReport ? 'report-call-' + reports.length : 'main-call-' + main.length,
                  type: 'function',
                  function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) },
                },
              ],
            }
          : { role: 'assistant', content: reply.text };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish] of [
        [delta, null],
        [{}, 'tool' in reply ? 'tool_calls' : 'stop'],
      ] as const)
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'main-fixture',
              object: 'chat.completion.chunk',
              model: 'local-main-fixture',
              choices: [{ index: 0, delta: part, finish_reason: finish }],
              ...(finish
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            }) +
            '\n\n',
        );
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'local integration fixture rejected the request' }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'local-unbilled-review-fixture',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: root,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    tickMs: 25,
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    reviewOwner = owner;
    const bootstrap = (
      await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
    ).json<LocalBootstrap>();
    const project = bootstrap.projects[0];
    executionRoot = project.root;
    const session = (
      await local.app.inject({
        method: 'POST',
        url: '/local/sessions',
        headers,
        payload: { projectId: project.id },
      })
    ).json<SessionView>();
    const until = async (check: () => boolean, label: string, ms = 15000) => {
      const deadline = Date.now() + ms;
      while (!check() && Date.now() < deadline && !errors.length) await delay(20);
      const goal = local.workflows.goal(owner, session.id);
      assert(
        check(),
        label +
          ': ' +
          JSON.stringify({
            errors,
            main: main.length,
            reports: reports.length,
            reviews: reviews.length,
            goal: goal && {
              status: goal.status,
              reason: goal.reason,
              rounds: goal.rounds,
              supervision: goal.supervision,
            },
            runs: local.store.list<Run>('run', owner).map((run) => ({
              status: run.status,
              error: run.error,
              text: run.text.slice(0, 300),
            })),
          }),
      );
    };
    await fn({ api, local, owner, headers, project, session, main, reports, reviews, until });
    assert.deepEqual(errors, []);
    if (process.env.LIGHTMAO_GOAL_REVIEW_RECEIPT) {
      await writeFile(process.env.LIGHTMAO_GOAL_REVIEW_RECEIPT, JSON.stringify({
        protocol: 'native-goal-review-fixture-receipt-v1',
        at: new Date().toISOString(),
        passed: true,
        providerCalls: 0,
        upstream: 'local-unpaid-deterministic-transport',
        reviews: reviews.map((wire) => ({
          request: wire.body,
          requestSha256: createHash('sha256').update(JSON.stringify(wire.body)).digest('hex'),
          snapshot: wire.snapshot,
          records: Object.fromEntries([
            'goal-review-input', 'goal-review-response', 'goal-review-result', 'goal-review-submission',
          ].map((kind) => [kind, local.store.get(kind, wire.inputBeforeResponse.id, owner)])),
          terminalEvents: local.store.list<TraceEvent>('trace-event', owner)
            .filter((event) => event.spanId === wire.inputBeforeResponse.id &&
              ['goal.review.finished', 'goal.review.failed'].includes(event.kind))
            .map((event) => ({ event, payload: local.traces.payloadValue(owner, event.traceId, event.payloadRef!) })),
        })),
        modelStrategyQualityProved: false,
        gameFidelityProved: false,
        fullGoalComplete: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
    }
  } finally {
    handlers.release?.();
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

for (const candidate of [false, true]) test(
  'Goal waits for a background command before ' + (candidate ? 'completion submission' : 'a final draft'),
  { skip: process.platform !== 'darwin', timeout: 30_000 },
  async () => {
    await fixture({
      main: (_, count) => {
        if (count === 1) return { tool: ['bash', {
          command: 'echo warming; sleep 1; echo done', background: true,
        }] };
        if (count === 2 && candidate) return { tool: ['complete_goal', { evidence: [], report: auditReport }] };
        return { text: count === 2 ? 'PREMATURE_REPORT' : '后台命令已取得退出回执。' };
      },
      review: () => needsUser(),
    }, async ({ local, owner, headers, session, main, until }) => {
      const started = await local.app.inject({
        method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
        payload: { prompt: '执行一次后台命令，取得其退出回执再汇报。', mode: 'ark', workMode: 'goal', expertTeamChoice: 'none' },
      });
      assert.equal(started.statusCode, 200, started.body);
      await until(() => main.length >= 3, 'no model request after process settlement');
      const events = local.store.list<RunEvent>('event', owner).filter(e => e.runId === started.json<Run>().id);
      assert.equal(events.filter(e => e.type === 'tool.started' && e.data.name === 'bash').length, 1);
      assert.equal(events.filter(e => e.type === 'tool.finished' && e.data.origin === 'host.process_receipt').length, 1);
      const prompt = main[2].messages.map(m => text(m.content)).join('\n');
      assert.match(prompt, /自动收取/);
      assert.match(prompt, /"exit_code":0/);
    });
  });

test(
  'the real Main completion tool requires complete recorded sound before accepting a selected recording Goal',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    let refusedForSound = false;
    await fixture({
      main: (body, count) => {
        if (count === 1) return { tool: ['complete_goal', { evidence: [{ kind: 'playtest', ref: randomUUID() }] }] };
        refusedForSound = JSON.stringify(body.messages).includes('本目标要求完整原片声音保真');
        return { text: '当前录音覆盖尚未完成，保留目标和真实缺口。' };
      },
      review: () => needsUser(),
    }, async ({ local, owner, headers, project, session, until }) => {
      const referenceId = randomUUID();
      local.store.put('reference-media', owner, {
        id: referenceId, ownerId: owner, projectId: project.id, name: 'Selected audio fixture',
        mime: 'audio/wav', sha256: createHash('sha256').update('selected-audio').digest('hex'),
        bytes: 48044, status: 'ready', createdAt: new Date().toISOString(),
        durationSeconds: 1, hasAudio: true, frames: [], audios: [],
      });
      const started = await local.app.inject({
        method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: {
          prompt: '复刻该参考录音，并检验真实输出。',
          referenceIds: [referenceId], mode: 'ark', workMode: 'goal',
          expertTeamChoice: 'game-development',
          goalOptions: { evidencePolicy: 'playtest' },
        },
      });
      assert.equal(started.statusCode, 200, started.body);
      await until(() => refusedForSound, 'Main did not receive the sound coverage refusal');
      const goal = local.workflows.goal(owner, session.id)!;
      assert.notEqual(goal.status, 'completed');
      assert.equal(goal.completion, undefined);
      assert.equal(local.store.list('audio-fidelity-coverage', owner).length, 0);
    });
  },
);

test(
  'independent final validation rejects a real candidate when the current session adds an unreviewed original audio track',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const mainReady = gate(), reviewReady = gate();
    const playtestId = randomUUID();
    await fixture({
      main: async (_, count) => {
        if (count === 1) {
          mainReady.enter();
          await mainReady.released;
          return { tool: ['complete_goal', { evidence: [{ kind: 'playtest', ref: playtestId }] }] };
        }
        return { text: '保留完整参考声音覆盖缺口，目标尚未完成。' };
      },
      review: async (snapshot, _, count) => {
        if (count > 1) return needsUser();
        reviewReady.enter();
        await reviewReady.released;
        return approve(snapshot);
      },
      release: () => { mainReady.release(); reviewReady.release(); },
    }, async ({ local, owner, headers, project, session, reviews, until }) => {
      const started = await local.app.inject({
        method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: {
          prompt: '复刻参考录音并检验真实输出。', mode: 'ark', workMode: 'goal',
          expertTeamChoice: 'game-development',
          goalOptions: { evidencePolicy: 'playtest' },
        },
      });
      assert.equal(started.statusCode, 200, started.body);
      await until(() => local.store.list<Run>('run', owner).some((run) => run.status === 'running'), 'Main did not start');
      const runId = started.json<Run>().id;
      const executorDirectory = await mkdtemp(join(tmpdir(), 'lm-audio-candidate-runtime-'));
      const executor = new IsolatedExecutor(executorDirectory);
      await executor.ready();
      try {
        const snapshot = await executor.file<any>(project.root, false, 'snapshot_web', {});
        const previewId = randomUUID();
        // A protocol fixture for a candidate already accepted by the runtime
        // checker. Its current source is measured natively; it claims no actual
        // game fidelity and never creates an audio verdict.
        local.store.put('game-preview', owner, { id: previewId, snapshot });
        local.store.put('playtest', owner, {
          id: playtestId, projectId: project.id, sessionId: session.id, runId,
          ownerId: owner, status: 'passed', sourceSha256: snapshot.sha256,
          previewId, startedAt: new Date().toISOString(), inputActions: 1,
          assertions: [{ field: 'phase', op: 'eq', value: 'playing', observed: 'playing', passed: true }],
        });
        mainReady.release();
        await until(() => reviews.length === 1, 'candidate did not reach independent review');
        assert(reviews[0].snapshot.candidate, 'the Main created an actual supervised candidate');
        const referenceId = randomUUID();
        local.store.put('reference-media', owner, {
          id: referenceId, ownerId: owner, projectId: project.id, name: 'New selected original audio',
          mime: 'audio/wav', sha256: createHash('sha256').update('original-sound').digest('hex'),
          bytes: 48044, status: 'ready', createdAt: new Date().toISOString(),
          durationSeconds: 1, hasAudio: true, frames: [], audios: [],
        });
        const currentSession = local.store.get<Session>('session', session.id, owner)!;
        local.store.put('session', owner, {
          ...currentSession,
          messages: [...currentSession.messages, {
            id: randomUUID(), role: 'user', mode: 'ark', at: new Date().toISOString(),
            text: '这份原片也属于当前参考。', referenceIds: [referenceId],
          }],
        });
        reviewReady.release();
        await until(() => {
          const goal = local.workflows.goal(owner, session.id);
          return !!goal && goal.status !== 'reviewing' && !goal.supervision?.candidate;
        }, 'unreviewed sound did not invalidate independent final acceptance');
        const goal = local.workflows.goal(owner, session.id)!;
        assert.notEqual(goal.status, 'completed');
        assert.equal(goal.completion, undefined);
        assert.match(goal.reason || '', /完整原片声音保真/);
      } finally {
        await executor.close();
        await rm(executorDirectory, { recursive: true, force: true });
      }
    });
  },
);

test(
  'independent real-process review rejects oral completion, returns a fresh main-visible strategy, then exact candidate and host hashes complete the Goal',
  { skip: process.platform !== 'darwin', timeout: 40000 },
  async () => {
    const done = gate(),
      canaries = ['TOOL_ONLY_', 'CHILD_ONLY_', 'TRACE_ONLY_', 'REPORT_EXTRA_'].map(
        (prefix) => prefix + randomUUID(),
      );
    let strategyReachedMain = false;
    await fixture(
      {
        main: async (body, count) => {
          if (count === 1) return { tool: ['read_file', { path: canaries[0] + '.txt' }] };
          if (count === 2) {
            done.enter();
            await done.released;
            return { text: '已经完成所有交付。' };
          }
          if (count === 3) {
            assert(body.tools?.length, 'a later main run must restore executable tools');
            strategyReachedMain = JSON.stringify(body.messages).includes(suggestion);
            return {
              tool: [
                'write_file',
                { path: 'evidence.txt', content: 'real independently verified artifact' },
              ],
            };
          }
          if (count === 4)
            return {
              tool: ['complete_goal', { report: auditReport, evidence: [{ kind: 'file', ref: 'evidence.txt' }] }],
            };
          return { text: '当前完成候选等待独立核验。' };
        },
        report: () => ({
          text: JSON.stringify({
            summary: progressReportText,
            type: 'json_object',
            opaqueExtra: canaries[3],
            tool_calls: [
              {
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'unknown-field-must-not-write.txt',
                    content: canaries[3],
                  }),
                },
              },
            ],
          }),
        }),
        review: (snapshot) => (snapshot.candidate ? approve(snapshot) : changeStrategy()),
        release: done.release,
      },
      async ({ api, local, owner, headers, project, session, main, reports, reviews, until }) => {
        await writeFile(join(project.root, canaries[0] + '.txt'), canaries[0]);
        const child = (
          await local.app.inject({
            method: 'POST',
            url: '/local/sessions',
            headers,
            payload: { projectId: project.id },
          })
        ).json<SessionView>();
        const childRow = local.store.get<any>('session', child.id, owner)!;
        local.store.put('session', owner, {
          ...childRow,
          parentId: session.id,
          messages: [
            {
              id: randomUUID(),
              role: 'assistant',
              text: canaries[1],
              mode: 'ark',
              at: new Date().toISOString(),
            },
          ],
        });
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: 'GOAL_SUPERVISION_CASE 写入 evidence.txt 交付文件，核验后再完成。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { maxRounds: 4, evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(
          () => main.length === 2,
          'main did not reach the controlled oral-completion turn',
        );
        const firstRun = started.json<Run>(),
          goal = local.workflows.goal(owner, session.id)!;
        const childTrace = 'child-trace-' + randomUUID();
        local.traces.start(
          { owner, project: project.id, session: child.id, run: childTrace },
          { kind: 'subagent', parentTraceId: firstRun.id, goalId: goal.id },
        );
        local.traces.observation(owner, childTrace, 'Untrusted child raw result', {
          output: canaries[2],
        });
        local.traces.append(owner, childTrace, {
          kind: 'run.finished',
          name: 'Fixture child finished',
          spanId: childTrace,
          status: 'completed',
        });
        assert(
          local.store
            .list<any>('tool-payload', owner)
            .some((row) => JSON.stringify(row).includes(canaries[0])),
          'the tool-only canary must really exist in a tool result',
        );
        assert(
          JSON.stringify(local.store.get<any>('session', session.id, owner)?.transcript).includes(
            canaries[0],
          ),
          'the current main transcript really contains tool-only material that the reviewer must not receive',
        );
        assert.equal(local.workflows.goal(owner, session.id)?.status, 'active');
        done.release();
        await until(
          () => local.workflows.goal(owner, session.id)?.status === 'completed',
          'supervised Goal did not reach independent final validation',
        );
        const final = local.workflows.goal(owner, session.id)!;
        assert.equal(
          await readFile(join(project.root, 'evidence.txt'), 'utf8'),
          'real independently verified artifact',
        );
        assert.equal(final.rounds, 2);
        assert.equal(main.length, 4);
        assert.equal(reports.length, 1);
        assert.equal(reviews.length, 2);
        const finalRun = local.store.get<Run>('run', final.lastRunId!, owner)!;
        assert.equal(finalRun.text, progressReportText, 'UI-facing run text is parsed prose');
        assert.equal(
          finalRun.toolCount,
          2,
          'unknown JSON fields must not grant extra tool actions',
        );
        await assert.rejects(access(join(project.root, 'unknown-field-must-not-write.txt')));
        const saved = local.store.get<Session>('session', session.id, owner)!;
        assert.equal(
          saved.messages.find(
            (message) => message.runId === finalRun.id && message.role === 'assistant',
          )?.text,
          progressReportText,
          'the final visible assistant message must contain only its parsed summary',
        );
        assert(
          JSON.stringify(saved.transcript).includes(canaries[3]),
          'the original report envelope remains in the durable raw transcript for audit',
        );
        const events = await local.app.inject({
          method: 'GET',
          url: `/local/runs/${finalRun.id}/events`,
          headers,
        });
        assert.equal(events.statusCode, 200, events.body);
        assert.equal(
          events
            .json<RunEvent[]>()
            .filter((event) => event.type === 'text.delta')
            .map((event) => event.data.delta)
            .join(''),
          progressReportText,
          'streaming UI deltas must never expose the JSON envelope or unknown fields',
        );
        assert(
          local.store
            .list<{ runId: string; text: string }>('main-progress', owner)
            .some((entry) => entry.runId === finalRun.id && entry.text === progressReportText),
          'the durable main progress stores parsed prose rather than the JSON envelope',
        );
        assert(
          reviews[1].snapshot.conversation.some((message) => message.text === progressReportText),
          'the reviewer must receive the main Agent handoff text before checking its candidate',
        );
        assert(
          strategyReachedMain,
          'the actual next primary model request must receive the independent new exploration',
        );
        assert.equal(reviews[0].snapshot.candidate, undefined);
        assert(reviews[1].snapshot.candidate?.id);
        for (const review of reviews) {
          assertReviewArchives(
            local,
            owner,
            project.id,
            session.id,
            final.id,
            review,
            'goal.review.finished',
          );
          assert(
            review.body.tools === undefined ||
              (Array.isArray(review.body.tools) && review.body.tools.length === 0),
            'review requests must carry no executable tools',
          );
          assert(
            review.snapshot.conversation.every((message) =>
              ['user', 'assistant'].includes(message.role),
            ),
          );
          for (const canary of canaries)
            assert(
              !JSON.stringify(review.body).includes(canary) &&
                !review.inputBeforeResponse.text.includes(canary),
              'reviewer must not receive tool, child or trace raw content',
            );
        }
        assert.equal(final.supervision?.reviewsStarted, 2);
        assert.equal(final.supervision?.reviewsCompleted, 2);
        assert.equal(final.supervision?.totalTokens, 248);
        assert.equal(
          api.store
            .list<any>('usage')
            .filter((usage) => usage.userId === owner && usage.totalTokens === 124).length,
          2,
          'both review requests are audited by the authenticated real gateway',
        );
        assert.equal(final.evidence[0].kind, 'file');
        assert.equal(
          final.evidence[0].sha256,
          createHash('sha256').update('real independently verified artifact').digest('hex'),
        );
        const reviewEvents = local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((event) => event.kind === 'goal.review.finished');
        assert.equal(reviewEvents.length, 2);
        for (const event of reviewEvents) {
          const payload = local.traces.payloadValue(owner, event.traceId, event.payloadRef!) as {
            audit: {
              workerPid: number;
              invokeStatus: string;
              security: {
                nodePermission: boolean;
                writeAllowed: boolean;
                networkProbeDenied: boolean;
              };
            };
          };
          assert(
            payload.audit.workerPid > 0 && payload.audit.workerPid !== process.pid,
            'review execution must have an independently attested process PID',
          );
          assert.equal(payload.audit.invokeStatus, 'completed');
          assert.equal(payload.audit.security.nodePermission, true);
          assert.equal(payload.audit.security.writeAllowed, false);
          assert.equal(payload.audit.security.networkProbeDenied, true);
        }
        const reviewedTrace = await local.app.inject({
          method: 'GET',
          url: `/local/traces/${firstRun.id}/review`,
          headers,
        });
        assert.equal(reviewedTrace.statusCode, 200, reviewedTrace.body);
        const completionCheck = reviewedTrace
          .json<TraceReview>()
          .checks.find((check) => check.category === 'false_completion');
        assert(completionCheck, 'the completed real Goal must expose a completion trace audit');
        assert(
          completionCheck.findings.every((finding) => finding.code !== 'UNPROVEN_COMPLETION'),
          'a host-validated completion must retain verified evidence in its acceptance trace',
        );
        assert(
          completionCheck.findings.every((finding) => finding.code !== 'ACCEPTANCE_REJECTED'),
          'a valid completion candidate awaiting review is pending, not a rejected acceptance',
        );
      },
    );
  },
);

test(
  'pausing a held independent review cancels its request and a late reply cannot resume main execution',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const held = gate();
    await fixture(
      {
        main: () => ({ text: '我已完成。' }),
        review: async () => {
          held.enter();
          await held.released;
          return changeStrategy();
        },
        release: held.release,
      },
      async ({ local, owner, headers, session, main, reviews, until }) => {
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: '暂停迟回测试：实际写入文件并核验。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { maxRounds: 4, evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(
          () => reviews.length === 1,
          'independent reviewer did not reach its held transport',
        );
        const goal = local.workflows.goal(owner, session.id)!;
        assert.equal(goal.status, 'reviewing');
        assert.equal(goal.supervision?.status, 'running');
        const paused = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/goal/control`,
          headers,
          payload: { action: 'pause', revision: goal.revision },
        });
        assert.equal(paused.statusCode, 200, paused.body);
        await until(
          () => reviews[0].closedBeforeResponse,
          'pause did not abort the in-flight reviewer transport',
          5000,
        );
        held.release();
        await until(
          () =>
            local.store
              .list<any>('goal-review-result', owner)
              .some((result) => result.goalId === goal.id),
          'cancelled review was not durably settled',
        );
        await local.tick();
        await local.tick();
        await delay(120);
        const final = local.workflows.goal(owner, session.id)!;
        assert.equal(final.status, 'paused');
        assert.equal(final.completion, undefined);
        assert.equal(final.supervision?.candidate, undefined);
        assert.equal(main.length, 1);
        assert.equal(reviews.length, 1);
        assert.equal(local.workflows.reviewDue().length, 0);
        assert.equal(local.workflows.due().length, 0);
      },
    );
  },
);

test(
  'four real tool turns produce one bounded main report before independent review, then the next run restores tools',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () =>
    fixture(
      {
        main: (body, count) => {
          if (count <= 4)
            return {
              tool: [
                'write_file',
                { path: `interval-${count}.txt`, content: `real progress ${count}` },
              ],
            };
          assert.equal(count, 5, 'only one new primary request should follow the review');
          assert(body.tools?.length, 'the new main run must restore the tool loadout');
          assert(
            !body.messages.some(
              (message) =>
                message.role === 'system' && text(message.content).includes(progressReportMarker),
            ),
            'the one-off report instruction must not leak into the next ordinary request',
          );
          return { text: '新一轮已恢复工具，可按独立监护建议继续核验。' };
        },
        review: (_, __, count) => (count === 1 ? changeStrategy() : needsUser()),
      },
      async ({ local, owner, headers, project, session, main, reports, reviews, until }) => {
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: 'INTERVAL_CASE 分步写入交付文件，并按实际证据完成。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { maxRounds: 3, evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(
          () => local.workflows.goal(owner, session.id)?.supervision?.status === 'needs_user',
          'four-turn independent review did not finish',
        );
        assert.equal(main.length, 5);
        assert.equal(reports.length, 1);
        assert.equal(reviews.length, 2);
        assert(
          reviews[0].snapshot.conversation.some((message) => message.text === progressReportText),
          'the report-only main response must reach the independent reviewer as main text',
        );
        assert(
          reviews.every((review) =>
            review.snapshot.conversation.every((message) => message.text !== '运行已完成。'),
          ),
          'host-generated completion placeholders must not become model completion claims',
        );
        const intent = local.store.list<any>('goal-review-intent', owner)[0];
        assert.equal(intent.reason, 'interval');
        for (let index = 1; index <= 4; index++)
          assert.equal(
            await readFile(join(project.root, `interval-${index}.txt`), 'utf8'),
            `real progress ${index}`,
          );
        await assert.rejects(access(join(project.root, 'interval-5.txt')));
      },
    ),
);

test(
  'irrelevant null reviewer fields let the actual Pi Goal continue once without retries or a false completion',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  () =>
    fixture(
      {
        main: (_, count) => {
          if (count === 1)
            return {
              tool: [
                'write_file',
                { path: 'nullable-first.txt', content: 'first actual persisted progress' },
              ],
            };
          if (count === 2) return { text: '第一份文本已经写入；目标尚未完成，继续核对下一份。' };
          if (count === 3)
            return {
              tool: [
                'write_file',
                {
                  path: 'nullable-after-review.txt',
                  content: 'main actually continued after null normalization',
                },
              ],
            };
          assert.equal(
            count,
            4,
            'the fixture must resume exactly one real main run after its first review',
          );
          return { text: '第二份文本已写入；还没有最终验收，不声称完成。' };
        },
        review: (_, __, count) => {
          if (count === 1)
            return {
              ...changeStrategy(),
              candidateId: null,
              question: null,
            } as unknown as GoalReviewResult;
          assert.equal(
            count,
            2,
            'normalizing a response must not retry the first submitted review',
          );
          return needsUser();
        },
      },
      async ({ local, owner, headers, project, session, main, reviews, until }) => {
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: '保存第一份文本，再保存第二份文本，最后核对实际内容。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(
          () => local.workflows.goal(owner, session.id)?.supervision?.status === 'needs_user',
          'valid nullable reviewer fields interrupted the actual Goal',
        );
        const goal = local.workflows.goal(owner, session.id)!;
        assert.equal(
          goal.status,
          'blocked',
          'only the explicit second needs_user fixture response stops continuation',
        );
        assert.equal(goal.rounds, 2);
        assert.equal(goal.completion, undefined);
        assert.equal(main.length, 4);
        assert.equal(reviews.length, 2);
        assert.equal(goal.supervision?.reviewsStarted, 2);
        assert.equal(goal.supervision?.reviewsCompleted, 2);
        assert.equal(
          goal.supervision?.totalTokens,
          248,
          'each distinct review is charged once; normalization adds no invocation',
        );
        assert.equal(
          await readFile(join(project.root, 'nullable-first.txt'), 'utf8'),
          'first actual persisted progress',
        );
        assert.equal(
          await readFile(join(project.root, 'nullable-after-review.txt'), 'utf8'),
          'main actually continued after null normalization',
        );
        const results = local.store
          .list<any>('goal-review-result', owner)
          .filter((record) => record.goalId === goal.id);
        assert.equal(results.length, 2);
        assert(results.every((record) => record.outcome === 'completed' && record.applied));
        assert.equal(results[0].result.action, 'change_strategy');
        assert(!Object.hasOwn(results[0].result, 'candidateId'));
        assert(!Object.hasOwn(results[0].result, 'question'));
        const runs = local.store.list<Run>('run', owner).filter((run) => run.goalId === goal.id);
        assert(runs.every((run) => run.status === 'completed' && !run.error));
      },
    ),
);

test(
  'a known schema failure in a completed development review preserves failure, hashes and charges while the real main Agent continues without replay or false completion',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const firstReply = gate(),
      nextMain = gate(),
      rejectedValue = 'INVALID_REVIEW_MUST_NOT_BE_ADOPTED_' + randomUUID();
    await fixture(
      {
        main: async (body, count) => {
          if (count === 1)
            return {
              tool: [
                'write_file',
                { path: 'protocol-before.txt', content: 'first actual development progress' },
              ],
            };
          if (count === 2)
            return { text: '第一份文件已经保存，开发尚未完成，继续下一份实际交付。' };
          if (count === 3) {
            assert(
              body.tools?.length,
              'a recovered development run must restore the real tool loadout',
            );
            assert(
              !JSON.stringify(body.messages).includes(rejectedValue),
              'invalid review output cannot become a new main instruction',
            );
            return {
              tool: [
                'write_file',
                {
                  path: 'protocol-after.txt',
                  content: 'actual main progress after known review schema failure',
                },
              ],
            };
          }
          assert.equal(count, 4, 'only the normal second main run may continue');
          nextMain.enter();
          await nextMain.released;
          return { text: '第二份真实文件已保存；本测试显式暂停，不宣称完成。' };
        },
        review: async (snapshot, _, count) => {
          assert.equal(count, 1, 'a completed but malformed review must not be resubmitted');
          assert.equal(
            snapshot.candidate,
            undefined,
            'this recovery is development-only, never a completion candidate',
          );
          firstReply.enter();
          await firstReply.released;
          return {
            action: 'continue',
            summary: '这个完整JSON故意包含不受支持的字段，应只保留为失败记录。',
            newAttempts: [],
            completionAssessment: {
              status: 'not_ready',
              explanation: '开发尚未完成',
              missingEvidence: ['后续真实交付'],
            },
            unsupportedField: rejectedValue,
          } as GoalReviewResult;
        },
        release: () => {
          firstReply.release();
          nextMain.release();
        },
      },
      async ({ api, local, owner, headers, project, session, main, reviews, until }) => {
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: '连续开发两份真实文本文件，逐一核对内容；未实际验收前不要完成目标。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(
          () => reviews.length === 1,
          'first development review did not reach the real transport',
        );
        const before = local.workflows.goal(owner, session.id)!;
        assert.equal(before.rounds, 1);
        assert.equal(before.status, 'reviewing');
        assert.equal(before.supervision?.candidate, undefined);
        const checkpoints = local.store
          .list<any>('goal-checkpoint', owner)
          .filter((entry) => entry.goalId === before.id);
        assert(
          checkpoints.length > 0,
          'the first run must have actual immutable runtime checkpoints',
        );
        firstReply.release();
        await until(
          () => main.length === 4,
          'known review schema failure incorrectly interrupted real development',
        );
        const continued = local.workflows.goal(owner, session.id)!;
        assert.equal(continued.id, before.id);
        assert.equal(continued.status, 'active');
        assert.equal(continued.rounds, before.rounds + 1);
        assert.equal(continued.contractHash, before.contractHash);
        assert.equal(continued.completion, undefined);
        assert.deepEqual(continued.evidence, []);
        assert.equal(continued.supervision?.candidate, undefined);
        assert.equal(continued.supervision?.reviewsStarted, 1);
        assert.equal(continued.supervision?.reviewsCompleted, 0);
        assert.equal(
          continued.supervision?.totalTokens,
          124,
          'the failed response still consumes its exact accounted tokens',
        );
        assert((continued.activeElapsedMs || 0) >= (before.activeElapsedMs || 0));
        assert.equal(
          await readFile(join(project.root, 'protocol-after.txt'), 'utf8'),
          'actual main progress after known review schema failure',
        );
        for (const checkpoint of checkpoints)
          assert.deepEqual(
            local.store.get('goal-checkpoint', checkpoint.id, owner),
            checkpoint,
            'recovery cannot clear or rewrite old runtime counts/evidence',
          );
        assert(
          local.store
            .list<any>('goal-checkpoint', owner)
            .filter((entry) => entry.goalId === before.id).length > checkpoints.length,
        );
        const reviewId = reviews[0].inputBeforeResponse.id,
          failed = local.store.get<any>('goal-review-result', reviewId, owner)!;
        assert.equal(failed.outcome, 'failed');
        assert.equal(
          failed.applied,
          true,
          'the failed settlement is durable, not an accepted model decision',
        );
        assert.equal(failed.usage.totalTokens, 124);
        assert.notEqual(
          failed.result.action,
          'continue',
          'the schema-invalid continue decision must never be adopted',
        );
        assertReviewArchives(
          local,
          owner,
          project.id,
          session.id,
          before.id,
          reviews[0],
          'goal.review.failed',
        );
        const recoveryEvents = local.store
          .list<TraceEvent>('trace-event', owner)
          .filter(
            (event) => event.kind === 'goal.review.protocol_recovery' && event.spanId === reviewId,
          );
        assert.equal(recoveryEvents.length, 1);
        assert.equal(recoveryEvents[0].status, 'continued');
        const recovery = local.traces.payloadValue(
          owner,
          recoveryEvents[0].traceId,
          recoveryEvents[0].payloadRef!,
        ) as any;
        assert.equal(recovery.failure, 'schema');
        assert.equal(recovery.networkRequests, 0);
        assert.equal(recovery.reviewAccepted, false);
        assert.equal(recovery.completionAuthorized, false);
        assert.equal(recovery.inputHash, reviews[0].inputBeforeResponse.sha256);
        assert.equal(
          recovery.responseHash,
          createHash('sha256').update(reviews[0].responseText!).digest('hex'),
        );
        const usage = api.store
          .list<any>('usage')
          .filter((row) => row.userId === owner && row.totalTokens === 124);
        assert.equal(usage.length, 1, 'exactly one review gateway request is charged');
        const paused = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/goal/control`,
          headers,
          payload: { action: 'pause', revision: continued.revision },
        });
        assert.equal(paused.statusCode, 200, paused.body);
        nextMain.release();
        await until(
          () => !local.workflows.goal(owner, session.id)?.currentRunId,
          'explicit fixture pause did not settle its second main run',
        );
        await local.tick();
        await delay(80);
        const final = local.workflows.goal(owner, session.id)!;
        assert.equal(final.status, 'paused');
        assert.equal(final.completion, undefined);
        assert.equal(final.rounds, 2);
        assert.equal(reviews.length, 1);
        assert.equal(main.length, 4);
        assert.deepEqual(local.store.get('goal-review-result', reviewId, owner), failed);
        assert.deepEqual(
          api.store
            .list<any>('usage')
            .filter((row) => row.userId === owner && row.totalTokens === 124),
          usage,
        );
        assertReviewArchives(
          local,
          owner,
          project.id,
          session.id,
          before.id,
          reviews[0],
          'goal.review.failed',
        );
      },
    );
  },
);

for (const invalidCandidate of ['null', 'stale'] as const)
  test(
    `an actual Pi completion candidate with ${invalidCandidate} reviewer ID remains rejected after optional-null normalization without retry or fake completion`,
    { skip: process.platform !== 'darwin', timeout: 30000 },
    () =>
      fixture(
        {
          main: (_, count) => {
            if (count === 1)
              return {
                tool: [
                  'write_file',
                  { path: 'strict-candidate.txt', content: 'actual candidate artifact' },
                ],
              };
            assert.equal(count, 2, 'a rejected reviewer must not start another main iteration');
            return {
              tool: [
                'complete_goal',
                { report: auditReport, evidence: [{ kind: 'file', ref: 'strict-candidate.txt' }] },
              ],
            };
          },
          review: (snapshot, __, count) => {
            assert.equal(count, 1, 'invalid candidate IDs must never retry the submitted review');
            assert(snapshot.candidate, 'the host must have submitted a real current candidate');
            return {
              ...approve(snapshot),
              candidateId:
                invalidCandidate === 'null' ? null : '00000000-0000-4000-8000-000000000000',
              question: null,
            } as unknown as GoalReviewResult;
          },
        },
        async ({ local, owner, headers, project, session, main, reports, reviews, until }) => {
          const started = await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/runs`,
            headers,
            payload: {
              prompt: '保存真实文本文件并核对当前候选。',
              mode: 'ark',
              workMode: 'goal',
              goalOptions: { evidencePolicy: 'artifact' },
            },
          });
          assert.equal(started.statusCode, 200, started.body);
          await until(
            () => local.workflows.goal(owner, session.id)?.status === 'interrupted',
            'invalid candidate identity was not rejected',
          );
          await local.tick();
          await delay(120);
          const goal = local.workflows.goal(owner, session.id)!;
          assert.equal(goal.status, 'interrupted');
          assert.equal(goal.completion, undefined);
          assert.equal(goal.supervision?.reviewsStarted, 1);
          assert.equal(main.length, 2);
          assert.equal(reports.length, 1);
          assert.equal(reviews.length, 1);
          assert.equal(
            await readFile(join(project.root, 'strict-candidate.txt'), 'utf8'),
            'actual candidate artifact',
          );
          assert.equal(local.workflows.due().length, 0);
          assert.equal(local.workflows.reviewDue().length, 0);
          const results = local.store
            .list<any>('goal-review-result', owner)
            .filter((record) => record.goalId === goal.id);
          assert.equal(results.length, 1);
          assert.notEqual(results[0].outcome, 'completed');
          assert.notEqual(results[0].result.action, 'completion_candidate');
          assertReviewArchives(
            local,
            owner,
            project.id,
            session.id,
            goal.id,
            reviews[0],
            'goal.review.failed',
          );
        },
      ),
  );

for (const invalidReport of [
  { name: 'empty', raw: '  \n ' },
  {
    name: 'DSML text',
    raw: '<｜DSML｜calls><｜DSML｜invoke name="write_file">bad</｜DSML｜invoke></｜DSML｜calls>',
  },
  {
    name: 'DSML in summary JSON',
    raw: JSON.stringify({
      summary:
        '<｜DSML｜calls><｜DSML｜invoke name="write_file">bad</｜DSML｜invoke></｜DSML｜calls>',
    }),
  },
  { name: 'malformed JSON', raw: '{"summary":"unfinished' },
])
  test(
    `${invalidReport.raw.trim() ? 'a complete invalid' : 'an empty'} ${invalidReport.name} main report preserves tool facts without report retry or acceptance`,
    { skip: process.platform !== 'darwin', timeout: 30000 },
    async () =>
      fixture(
        {
          main: (_, count) => ({
            tool: [
              'write_file',
              { path: `empty-report-${count}.txt`, content: `progress ${count}` },
            ],
          }),
          report: () => ({ text: invalidReport.raw }),
          review: () => {
            assert(
              invalidReport.raw.trim(),
              'an empty report must retain its original failure policy',
            );
            return needsUser();
          },
        },
        async ({ local, owner, headers, project, session, main, reports, reviews, until }) => {
          const started = await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/runs`,
            headers,
            payload: {
              prompt: 'EMPTY_REPORT_CASE 分步保存产物，并以实际证据完成。',
              mode: 'ark',
              workMode: 'goal',
              goalOptions: { maxRounds: 4, evidencePolicy: 'artifact' },
            },
          });
          assert.equal(started.statusCode, 200, started.body);
          const recoverable = !!invalidReport.raw.trim();
          await until(() => {
            const goal = local.workflows.goal(owner, session.id);
            return recoverable
              ? goal?.supervision?.status === 'needs_user'
              : goal?.status === 'interrupted' && !goal.currentRunId;
          }, 'the report did not settle through the correct completion/failure path');
          const run = local.store.get<Run>('run', started.json<Run>().id, owner)!;
          const proof = local.store.get<any>('main-report-protocol-failure', run.id, owner);
          if (recoverable) {
            assert.equal(run.status, 'completed', run.error);
            assert.equal(run.text, '', 'host diagnostics must not become Main-authored prose');
            assert.equal(proof.classification, 'known_terminal_report_failure');
            assert.equal(proof.origin, 'host');
            assert.equal(proof.grantsAcceptance, false);
          } else {
            assert.equal(run.status, 'failed');
            assert.match(run.error || '', /进展交接/);
            assert.equal(proof, undefined);
          }
          assert.equal(local.workflows.goal(owner, session.id)?.completion, undefined);
          assert.deepEqual(local.workflows.goal(owner, session.id)?.evidence, []);
          assert.equal(local.store.list('goal-review-intent', owner).length, recoverable ? 1 : 0);
          assert.equal(main.length, 4);
          assert.equal(reports.length, 1);
          assert.equal(reviews.length, recoverable ? 1 : 0);
          const saved = local.store.get<Session>('session', session.id, owner)!;
          const hostMessage = saved.messages.find(
            (message) => message.runId === run.id && message.origin === 'host-diagnostic',
          );
          if (recoverable) {
            assert(hostMessage, 'visible failure diagnostics must have a distinct host origin');
            assert(
              !reviews[0].snapshot.conversation.some(
                (message) =>
                  message.text === hostMessage.text || message.text === invalidReport.raw,
              ),
              'neither invalid wire data nor host diagnostics are Main review testimony',
            );
          } else assert.equal(hostMessage, undefined);
          const transcript = saved.transcript as AgentMessage[];
          const results = transcript.filter((message) => message.role === 'toolResult');
          assert.equal(results.length, 4, 'settled tool results must survive an invalid handoff');
          assert(results.every((message) => !message.isError));
          assert.equal(
            local.store
              .list<{ runId: string }>('main-progress', owner)
              .filter((entry) => entry.runId === run.id).length,
            0,
            'invalid report text must not be stored as valid main progress',
          );
          for (let index = 1; index <= 4; index++) {
            assert(
              transcript.some(
                (message) =>
                  message.role === 'assistant' &&
                  message.content.some(
                    (part) =>
                      part.type === 'toolCall' &&
                      part.name === 'write_file' &&
                      part.arguments.path === `empty-report-${index}.txt` &&
                      results.some((result) => result.toolCallId === part.id),
                  ),
              ),
              'the retained transcript must pair each actual file write with its result',
            );
            assert.equal(
              await readFile(join(project.root, `empty-report-${index}.txt`), 'utf8'),
              `progress ${index}`,
            );
          }
          await local.tick();
          await local.tick();
          await delay(120);
          assert.equal(main.length, 4, 'the independent needs-user result must stop new work');
          assert.equal(reports.length, 1, 'a failed report must not be silently retried');
          assert.equal(reviews.length, recoverable ? 1 : 0);
          assert.equal(local.workflows.reviewDue().length, 0);
          assert.equal(local.workflows.due().length, 0);
          await assert.rejects(access(join(project.root, 'empty-report-5.txt')));
        },
      ),
  );

for (const tamper of [true, false]) test(
  'a report-only read-only Goal ' + (tamper ? 'rejects changes during review' : 'completes with a verified local report'),
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const held = gate();
    await fixture({
      main: (_, count) => count === 1 ? { tool: ['list_files', {}] } :
        count === 2 ? { tool: ['complete_goal', { evidence: [], report: {
          findings: '已核对当前项目根目录。', verification: '以本轮目录清单为准。', limitations: '未展开子目录。',
        } }] } : { text: '当前核查结束。' },
      review: async snapshot => {
        held.enter();
        await held.released;
        return approve(snapshot);
      },
      release: held.release,
    }, async ({ local, owner, headers, project, session, reviews, until }) => {
      const started = await local.app.inject({
        method: 'POST', url: '/local/sessions/' + session.id + '/runs', headers,
        payload: { prompt: '只读检查项目根目录，不要修改文件。', filePolicy: {mode:'read-only'}, mode: 'ark', workMode: 'goal' },
      });
      assert.equal(started.statusCode, 200, started.body);
      await until(() => reviews.length === 1, 'report was not independently reviewed');
      assert.match(JSON.stringify(reviews[0].snapshot.conversation), /未展开子目录/);
      const candidate = local.workflows.completionCandidate(owner, session.id)!;
      const [report] = candidate.evidence;
      assert.equal(report.goalReport, 'local');
      await assert.rejects(access(join(project.root, '.lightmao', 'reports')));
      assert.ok(report.reportVersion);
      const row = local.store.db.prepare(
        'SELECT blob FROM workspace_versions WHERE owner=? AND session_id=? AND id=? AND version=?',
      ).get(owner, session.id, report.reportVersion.id, report.reportVersion.version);
      assert.ok(row);
      if (tamper) await writeFile(blobPath(local.store.db, String(row.blob)), 'tampered report');
      held.release();
      await until(() => {
        const goal = local.workflows.goal(owner, session.id);
        return !!goal && !goal.supervision?.candidate && goal.status !== 'reviewing';
      }, 'report did not reach the final host check');
      const goal = local.workflows.goal(owner, session.id)!;
      assert.equal(goal.status === 'completed', !tamper);
      assert.equal(goal.evidence.length, tamper ? 0 : 1);
      const files = new SessionWorkspace(local.store, dirname(local.store.db.location()!), {
        ownerId: owner, projectId: project.id, sessionId: session.id,
      });
      const item = files.get(report.reportVersion);
      assert.equal(item.review?.outcome, tamper ? 'held' : 'accepted');
      assert.equal(item.review?.sha256, report.sha256);
      assert.equal(item.review?.version, report.reportVersion.version);
      assert.equal(item.review?.runId, candidate.sourceRunId);
      assert.equal(!!item.deliveredAt, !tamper);
      assert.ok(item.review?.evidenceCount);
      if (tamper) assert.match(item.review!.reasons.join(' '), /变化|损坏/);
      const response = await local.app.inject({
        method: 'GET', url: '/local/sessions/' + session.id + '/goal/report/' + report.sha256, headers,
      });
      assert.equal(response.statusCode, tamper ? 404 : 200, response.body);
      if (!tamper) assert.match(response.json().text, /核对当前项目根目录/);
    });
  },
);

test(
  'a real file changed while the independent reviewer is running cannot pass the final host fingerprint and hash validation',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const held = gate();
    await fixture(
      {
        main: (_, count) =>
          count === 1
            ? { tool: ['write_file', { path: 'evidence.txt', content: 'candidate source bytes' }] }
            : count === 2
              ? { tool: ['complete_goal', { report: auditReport, evidence: [{ kind: 'file', ref: 'evidence.txt' }] }] }
              : { text: 'The source drift must be investigated before completion.' },
        review: async (snapshot) => {
          held.enter();
          await held.released;
          return approve(snapshot);
        },
        release: held.release,
      },
      async ({ local, owner, headers, project, session, main, reviews, until }) => {
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: 'FRESHNESS_CASE 写入 evidence.txt 并以当前文件的真实哈希验收。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { maxRounds: 1, evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(() => reviews.length === 1, 'candidate did not reach the independent review');
        const candidate = local.workflows.goal(owner, session.id)!.supervision!.candidate!;
        assert(candidate.id);
        await writeFile(
          join(project.root, 'evidence.txt'),
          'externally modified after candidate acceptance',
        );
        held.release();
        await until(() => {
          const current = local.workflows.goal(owner, session.id);
          return (
            !!current &&
            current.status !== 'completed' &&
            current.status !== 'reviewing' &&
            !current.supervision?.candidate
          );
        }, 'stale candidate was not invalidated by the actual final readback');
        const final = local.workflows.goal(owner, session.id)!;
        assert.equal(final.completion, undefined);
        assert.deepEqual(final.evidence, []);
        assert.equal(main.length, 2);
        assert.equal(reviews.length, 1);
        assert.equal(
          await readFile(join(project.root, 'evidence.txt'), 'utf8'),
          'externally modified after candidate acceptance',
        );
      },
    );
  },
);

test(
  'source drift during the final evidence hash cannot pass completion with an earlier project fingerprint',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async (t) => {
    const held = gate();
    const originalFile = IsolatedExecutor.prototype.file;
    let targetRoot: string | undefined;
    let reviewingCandidate = () => false;
    let heldOnce = false;
    const finalOperations: string[] = [];
    const finalFingerprints: string[] = [];
    t.mock.method(IsolatedExecutor.prototype, 'file', async function <
      T,
    >(this: IsolatedExecutor, ...args: Parameters<IsolatedExecutor['file']>): Promise<T> {
      const value = await originalFile.call(this, ...args);
      if (args[0] === targetRoot && reviewingCandidate()) {
        finalOperations.push(args[2]);
        if (args[2] === 'fingerprint_project')
          finalFingerprints.push((value as { sha256: string }).sha256);
        if (args[2] === 'hash_file' && args[3].path === 'evidence.txt' && !heldOnce) {
          heldOnce = true;
          held.enter();
          await held.released;
        }
      }
      return value as T;
    });
    await fixture(
      {
        main: (_, count) =>
          count === 1
            ? {
                tool: [
                  'write_file',
                  { path: 'evidence.txt', content: 'unchanged candidate evidence' },
                ],
              }
            : count === 2
              ? { tool: ['complete_goal', { report: auditReport, evidence: [{ kind: 'file', ref: 'evidence.txt' }] }] }
              : { text: 'Source drift requires a new execution and fresh evidence.' },
        review: (snapshot) => approve(snapshot),
        release: held.release,
      },
      async ({ local, owner, headers, project, session, main, reviews, until }) => {
        targetRoot = project.root;
        reviewingCandidate = () =>
          local.workflows.goal(owner, session.id)?.supervision?.status === 'ready';
        await writeFile(join(project.root, 'game.js'), 'export const damage = 10;\n');
        const started = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: {
            prompt: 'FINAL_HASH_RACE_CASE 写入 evidence.txt 并依据当前工程的真实证据验收。',
            mode: 'ark',
            workMode: 'goal',
            goalOptions: { maxRounds: 1, evidencePolicy: 'artifact' },
          },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(() => heldOnce, 'final host hash_file never reached the controlled wait');
        await held.entered;
        const candidate = local.workflows.goal(owner, session.id)!.supervision!.candidate!;
        assert(candidate.id, 'the candidate must already have passed its independent review');
        assert.equal(reviews.length, 1);
        assert.deepEqual(finalOperations, ['fingerprint_project', 'hash_file']);
        assert.deepEqual(finalFingerprints, [candidate.sourceVersion]);

        // Mutate another source only after the final readback has fingerprinted the project.
        // The evidence file and its actual hash remain valid, so a cached fingerprint is unsafe.
        await writeFile(join(project.root, 'game.js'), 'export const damage = 999;\n');
        assert.equal(
          await readFile(join(project.root, 'evidence.txt'), 'utf8'),
          'unchanged candidate evidence',
        );
        held.release();
        await until(() => {
          const current = local.workflows.goal(owner, session.id);
          return (
            current?.status === 'completed' ||
            (!!current && current.status !== 'reviewing' && !current.supervision?.candidate)
          );
        }, 'final validation neither rejected the stale candidate nor settled');
        const final = local.workflows.goal(owner, session.id)!;
        assert.notEqual(
          final.status,
          'completed',
          'final validation reused the old project fingerprint after another source changed during hash_file',
        );
        assert.equal(final.completion, undefined);
        assert.deepEqual(final.evidence, []);
        assert.equal(final.supervision?.candidate, undefined);
        assert.equal(main.length, 2, 'rejection must not silently run another main-model request');
        assert.equal(reviews.length, 1, 'rejection must not replay the review request');
        assert.equal(
          finalFingerprints.length,
          2,
          'final readback must fingerprint again after evidence awaits',
        );
        assert.notEqual(finalFingerprints[1], candidate.sourceVersion);
        assert.equal(
          await readFile(join(project.root, 'game.js'), 'utf8'),
          'export const damage = 999;\n',
        );
      },
    );
  },
);

test(
  'Plan remains read-only and concurrent approval with execute starts just one real execution, while edited old revisions conflict',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () =>
    fixture(
      {
        main: (_, count) =>
          count === 1
            ? {
                tool: [
                  'write_file',
                  { path: 'plan-phase-must-not-write.txt', content: 'forbidden' },
                ],
              }
            : count === 2
              ? {
                  tool: [
                    'update_plan',
                    {
                      objective: '保存审批后的交付文件',
                      steps: [
                        {
                          id: 'write',
                          text: '保存产物并回读核验',
                          status: 'pending',
                          acceptance: '批准后实际文件存在且内容匹配',
                        },
                      ],
                    },
                  ],
                }
              : count === 3
                ? { text: '计划已保存，等待批准。' }
                : count === 4
                  ? {
                      tool: [
                        'write_file',
                        { path: 'approved-output.txt', content: 'written only after approval' },
                      ],
                    }
                  : { text: '审批后的实际交付已保存。' },
        review: () => needsUser(),
      },
      async ({ local, owner, headers, project, session, until }) => {
        const planned = await local.app.inject({
          method: 'POST',
          url: `/local/sessions/${session.id}/runs`,
          headers,
          payload: { prompt: '先规划写入交付文件，不要实现。', mode: 'ark', workMode: 'plan' },
        });
        assert.equal(planned.statusCode, 200, planned.body);
        const planRun = planned.json<Run>();
        await until(
          () => local.store.get<Run>('run', planRun.id, owner)?.status === 'completed',
          'plan did not settle',
        );
        await assert.rejects(access(join(project.root, 'plan-phase-must-not-write.txt')));
        const plan = local.workflows.view(owner, session.id).plan!;
        const request = {
          method: 'POST' as const,
          url: `/local/sessions/${session.id}/plan/approve`,
          headers,
          payload: { revision: plan.revision, execute: true, mode: 'ark' },
        };
        const responses = await Promise.all([local.app.inject(request), local.app.inject(request)]);
        assert(
          responses.some((response) => response.statusCode === 200),
          responses.map((response) => response.body).join('\n'),
        );
        assert(responses.every((response) => [200, 409].includes(response.statusCode)));
        const successes = responses
          .filter((response) => response.statusCode === 200)
          .map((response) => response.json<{ plan: unknown; run: Run }>());
        assert(successes.every((response) => response.plan && response.run?.id));
        assert.equal(new Set(successes.map((response) => response.run.id)).size, 1);
        const executeRun = successes[0].run;
        await until(
          () => local.store.get<Run>('run', executeRun.id, owner)?.status === 'completed',
          'approved plan did not execute',
        );
        assert.equal(
          await readFile(join(project.root, 'approved-output.txt'), 'utf8'),
          'written only after approval',
        );
        assert.equal(
          local.store.list<Run>('run', owner).filter((run) => run.sessionId === session.id).length,
          2,
          'the same approved revision must not start another execution',
        );
        local.workflows.plan(
          owner,
          session.id,
          project.id,
          {
            objective: plan.objective,
            steps: [
              {
                id: 'new',
                text: '用户编辑后的新计划',
                status: 'pending',
                acceptance: '当前新计划重新确认',
              },
            ],
          },
          true,
        );
        const stale = await local.app.inject(request);
        assert.equal(stale.statusCode, 409, stale.body);
        assert.equal(
          local.store.list<Run>('run', owner).filter((run) => run.sessionId === session.id).length,
          2,
        );
      },
    ),
);

test(
  'Goal derives criteria in its existing plan, answers a concurrent query and rechecks delivery',
  { skip: process.platform !== 'darwin', timeout: 40000 },
  async () => {
    const writing = gate();
    const ref = 'analysis.txt';
    const objective = '写入 analysis.txt，汇总稳定率，要能复算。';
    const acceptance = '保留分子和分母，百分比应可复算';
    await fixture(
      {
        main: async (body, count) => {
          if (count === 1)
            return {
              tool: [
                'update_plan',
                {
                  objective,
                  steps: [
                    {
                      id: 'calculate',
                      text: '汇总稳定率',
                      status: 'in_progress',
                      acceptance,
                      action: 'create',
                      target: { path: ref },
                    },
                  ],
                },
              ],
            };
          if (count === 2) {
            assert.match(JSON.stringify(body.tools), /"write_file"/);
            writing.enter();
            await writing.released;
            return { tool: ['write_file', { path: ref, content: '稳定率 = 94 / 100 = 94%' }] };
          }
          if (count === 3)
            return { tool: ['complete_goal', { report: auditReport, evidence: [{ kind: 'file', ref }] }] };
          return { text: '请检查为何未进入核验。' };
        },
        report: () => ({
          text: JSON.stringify({ summary: '已写入 94 / 100，可按原始计数复算。' }),
        }),
        review: (snapshot) =>
          snapshot.candidate
            ? {
                ...approve(snapshot),
                completionAssessment: {
                  status: 'candidate',
                  explanation: '主干给出原始计数与结果，已保留复算路径。',
                  missingEvidence: [],
                },
              }
            : needsUser(),
        release: writing.release,
      },
      async ({ local, owner, project, session, headers, main, reviews, reports, until }) => {
        const url = '/local/sessions/' + session.id;
        const started = await local.app.inject({
          method: 'POST',
          url: url + '/runs',
          headers,
          payload: { prompt: objective, mode: 'ark', workMode: 'goal' },
        });
        assert.equal(started.statusCode, 200, started.body);
        await until(() => main.length === 2, 'missing second main turn');
        const goal = local.workflows.goal(owner, session.id)!;
        const query = await local.app.inject({
          method: 'POST',
          url: url + '/runs',
          headers,
          payload: { prompt: '现在还差什么？', mode: 'ark' },
        });
        assert.equal(query.statusCode, 200, query.body);
        assert.match(query.json().text, /保留分子和分母/);
        const standards = await local.app.inject({
          method: 'POST',
          url: url + '/runs',
          headers,
          payload: { prompt: '验收标准是什么？', mode: 'ark' },
        });
        assert.equal(standards.statusCode, 200);
        assert.match(standards.json().text, /Agent 根据当前目标拟定/);
        assert.equal(local.workflows.goal(owner, session.id)!.currentRunId, started.json().id);
        assert.equal(main.length, 2);
        writing.release();
        await until(
          () => local.workflows.goal(owner, session.id)?.status === 'completed',
          'missing verified delivery',
        );
        assert.equal(reviews.length, 1);
        assert.match(JSON.stringify(main[0].messages), /可修正的假设/);
        assert.match(JSON.stringify(reports[0].messages), /关键取舍/);
        assert.match(JSON.stringify(reviews[0].body.messages), /用户最新纠偏/);
        assert.equal(reviews[0].snapshot.contract.acceptanceAnchorProvenance, 'initial-model-plan');
        assert.equal(reviews[0].snapshot.plan?.steps[0].acceptance, acceptance);
        assert.doesNotMatch(JSON.stringify(reviews[0].snapshot.conversation), /现在还差什么|验收标准是什么/);
        assert.deepEqual(reviews[0].snapshot.contract.userConstraints, []);
        const view = (
          await local.app.inject({ method: 'GET', url: url + '/workflow', headers })
        ).json();
        assert.equal(view.goal.contractHash, goal.contractHash);
        assert.equal(view.goal.evidence[0].ref, join(project.root, ref));
        assert.ok(JSON.stringify(reviews[0].snapshot.conversation).includes(join(project.root, ref)));
        assert.equal(
          view.goal.evidence[0].sha256,
          createHash('sha256').update('稳定率 = 94 / 100 = 94%').digest('hex'),
        );
        const finished = await local.app.inject({
          method: 'POST',
          url: url + '/runs',
          headers,
          payload: { prompt: '进展如何？', mode: 'ark', goalIntent: 'query' },
        });
        assert.equal(finished.statusCode, 200);
        assert.match(finished.json().text, /原始计数复算/);
        assert.match(finished.json().text, /复算路径/);
        assert.equal(main.length, 3);
      },
    );
  },
);
