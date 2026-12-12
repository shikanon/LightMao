import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, access, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import {
  parseGoalReviewInput,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';
import type {
  AgentGoal,
  LocalBootstrap,
  Run,
  Session,
  SessionView,
} from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { MainProgressReportFailureClassification } from '../apps/agent/main-progress-context.ts';

type Mode =
  | 'continue'
  | 'knownLength'
  | 'unknown'
  | 'permission'
  | 'abort'
  | 'length'
  | 'toolCall'
  | 'codeRead';
type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
  response_format?: unknown;
  max_tokens?: number;
  reasoning_effort?: string;
};
const rawReport = '{"type":"json_object","completed":[]}';
const truncatedReport =
  '{"summary":"PARTIAL_REPORT_NOT_A_MAIN_FACT","receipt":{"echo":"' + '原始收据'.repeat(1100);
const validMain = '已发送本轮本地交付操作，实际验收仍待核验。';
const readSource =
  'export function chooseCard(state) { if (state.phase === "levelup") state.phase = "battle"; }';
const readSummary =
  '已读到选技函数将阶段从升级切回战斗；这是静态代码事实，实际推进与胜利仍待试玩验证。';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const textOf = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));

async function scenario(mode: Mode) {
  const recovers = mode === 'continue' || mode === 'knownLength';
  const reportText =
    mode === 'knownLength'
      ? truncatedReport
      : mode === 'codeRead'
        ? JSON.stringify({ summary: readSummary })
        : rawReport;
  const root = await mkdtemp(join(tmpdir(), 'lm-report-protocol-pi-')),
    main: Body[] = [],
    reports: Body[] = [],
    reviews: GoalReviewInput[] = [],
    errors: string[] = [];
  let api!: Awaited<ReturnType<typeof createApi>>,
    local!: Awaited<ReturnType<typeof createLocalAgent>>,
    owner: string,
    headers: { authorization: string },
    session: SessionView,
    project: LocalBootstrap['projects'][number];
  const upstream = createServer(async (request, response) => {
    try {
      assert(
        request.url?.endsWith('/chat/completions'),
        'only local fake chat requests are allowed',
      );
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      if (body.stream === false) {
        const prompt = body.messages.map((m) => textOf(m.content)).join('\n'),
          encoded = prompt.match(
            /<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/,
          )?.[1];
        assert(encoded, 'only the real independent Goal supervisor uses nonstream calls');
        assert.doesNotMatch(prompt.split('<review_snapshot')[0], /游戏|试玩|GAME_CONTRACT|inspect_playtest_capture/);
        reviews.push(parseGoalReviewInput(JSON.parse(encoded)));
        const shouldContinue = recovers && reviews.length === 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'local-review-' + reviews.length,
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    action: shouldContinue ? 'continue' : 'needs_user',
                    summary: '原目标尚未验收，按主干证据继续独立核验。',
                    newAttempts: shouldContinue
                      ? [
                          {
                            hypothesis: '本轮报告错误不取消已经完成的文件交付。',
                            steps: ['核验新的一份独立交付文件。'],
                            successSignal: '新文件真实写入并可回读，仍须原完成门槛。',
                          },
                        ]
                      : [],
                    completionAssessment: {
                      status: 'not_ready',
                      explanation: '没有通过最终验收。',
                      missingEvidence: ['独立完成核验'],
                    },
                    ...(shouldContinue ? {} : { question: '后续专项选择什么？' }),
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
        return;
      }
      assert.equal(body.stream, true, 'the actual Pi loop must use the streaming gateway');
      const isReport = body.messages.some(
        (m) =>
          m.role === 'system' && textOf(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      );
      let delta: Record<string, unknown>, finish: string;
      if (isReport) {
        reports.push(body);
        assert.doesNotMatch(JSON.stringify(body.messages), /GAME_CONTRACT|gameComparisons|游戏制作|inspect_playtest_capture/);
        assert.equal(reports.length, 1, 'no report model retry is permitted');
        assert(!body.tools?.length, 'the report request must have no tools');
        assert.deepEqual(body.response_format, { type: 'json_object' });
        assert.equal(body.max_tokens, 2048);
        assert.equal(body.reasoning_effort, 'none');
        assert(
          body.messages.some(
            (m) =>
              m.role === 'system' &&
              textOf(m.content).includes('顶层只能有summary这一个字段') &&
              textOf(m.content).includes('不要回显'),
          ),
        );
        const g = local.workflows.goal(owner, session.id)!;
        if (mode === 'codeRead') {
          const receipt = body.messages
            .filter((m) => m.role === 'user')
            .map((m) => {
              try {
                return JSON.parse(textOf(m.content));
              } catch {
                return undefined;
              }
            })
            .find((m) => m?.protocol === 'LIGHTMAO_MAIN_PROGRESS_RECEIPT_V1');
          const set = receipt?.receipt.currentReadWorkingSet;
          assert(set, 'actual Pi report must receive current read semantics');
          assert.equal(set.sourceVersion, g.runtime?.sourceVersion);
          assert.equal(set.entries.length, 1);
          assert.equal(set.entries[0].contents, readSource);
          assert.equal(set.entries[0].fileSha256, sha(readSource));
          assert.equal(set.entries[0].runId, g.currentRunId);
          assert.equal(set.grantsAcceptance, false);
          assert(!JSON.stringify(body.messages).includes('PRIVATE_EXECUTION_REASONING'));
        }
        if (mode === 'unknown') {
          // An actual original owner-scoped server receipt, not a model assertion.
          api.store.put('generation', owner, {
            id: randomUUID(),
            ownerId: owner,
            projectId: project.id,
            sessionId: session.id,
            requestId: g.currentRunId + ':unresolved-original-fixture',
            kind: 'image',
            name: 'original unknown receipt fixture',
            model: 'local-unbilled-fixture',
            status: 'unknown',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        if (mode === 'permission')
          local.workflows.request(
            owner,
            session.id,
            project.id,
            'writer',
            'Test actual pending permission gate',
          );
        if (mode === 'abort') {
          const paused = await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/goal/control`,
            headers,
            payload: { action: 'pause', revision: g.revision },
          });
          assert.equal(paused.statusCode, 200, paused.body);
          if (response.destroyed) return;
        }
        if (mode === 'toolCall') {
          delta = {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'forbidden-report-action',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'must-not-execute.txt',
                    content: 'forbidden action',
                  }),
                },
              },
            ],
          };
          finish = 'tool_calls';
        } else {
          delta = { role: 'assistant', content: reportText };
          finish = mode === 'length' || mode === 'knownLength' ? 'length' : 'stop';
        }
      } else {
        main.push(body);
        const count = main.length;
        assert(body.tools?.some((t) => t.function.name === 'write_file'));
        assert(
          !body.messages.some(
            (m) =>
              m.role === 'system' && textOf(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
          ),
        );
        if (count <= 5) {
          const path = count <= 4 ? `before-report-${count}.txt` : 'after-report-independent.txt';
          delta = {
            role: 'assistant',
            content: validMain,
            tool_calls: [
              {
                index: 0,
                id: 'actual-call-' + count,
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path, content: `real effect ${count}` }),
                },
              },
            ],
          };
          if (mode === 'codeRead') {
            delta.reasoning_content = 'PRIVATE_EXECUTION_REASONING';
            (delta.tool_calls as any[])[0].function = {
              name: 'read_file',
              arguments: JSON.stringify({ path: 'src/main.js', offset: 0, limit: 1000 }),
            };
          }
          finish = 'tool_calls';
        } else {
          delta = { role: 'assistant', content: '新的独立交付已实际写入，Goal仍未验收完成。' };
          finish = 'stop';
        }
      }
      if (response.destroyed) return;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, terminal] of [
        [delta, null],
        [{}, finish],
      ] as const)
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'local-stream',
              object: 'chat.completion.chunk',
              model: 'local-no-paid-model',
              choices: [{ index: 0, delta: part, finish_reason: terminal }],
              ...(terminal
                ? {
                    usage: isReport
                      ? mode === 'knownLength'
                        ? {
                            prompt_tokens: 3416,
                            completion_tokens: 2048,
                            total_tokens: 5464,
                            completion_tokens_details: { reasoning_tokens: 0 },
                          }
                        : { prompt_tokens: 1526, completion_tokens: 10, total_tokens: 1536 }
                      : { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
                  }
                : {}),
            }) +
            '\n\n',
        );
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      if (!response.destroyed)
        response.end(JSON.stringify({ error: 'Local fixture rejected request' }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'local-report-fixture-not-a-real-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: root,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    tickMs: 25,
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    owner = login.user.id;
    headers = { authorization: 'Bearer ' + login.token };
    const disabled = await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/collaboration',
      headers,
      payload: { enabled: false },
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    project = (await local.app.inject({ url: '/local/bootstrap', headers })).json<LocalBootstrap>()
      .projects[0];
    session = (
      await local.app.inject({
        method: 'POST',
        url: '/local/sessions',
        headers,
        payload: { projectId: project.id },
      })
    ).json<SessionView>();
    if (mode === 'codeRead') {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(project.root, 'src'), { recursive: true });
      await writeFile(join(project.root, 'src/main.js'), readSource);
    }
    const started = await local.app.inject({
      method: 'POST',
      url: `/local/sessions/${session.id}/runs`,
      headers,
      payload: {
        prompt: '持续整理本地交付文件，分步保存真实产物，独立核验之后才可宣称完成。',
        mode: 'ark',
        workMode: 'goal',
        goalOptions: { evidencePolicy: 'artifact' },
      },
    });
    assert.equal(started.statusCode, 200, started.body);
    const firstId = started.json<Run>().id;
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + 18000;
      while (!check() && !errors.length && Date.now() < deadline) {
        if (recovers && local.workflows.goal(owner, session.id)?.status === 'interrupted') break;
        await delay(20);
      }
      assert(
        check(),
        JSON.stringify({
          mode,
          errors,
          main: main.length,
          reports: reports.length,
          reviews: reviews.length,
          goal: local.workflows.goal(owner, session.id),
          runs: local.store
            .list<Run>('run', owner)
            .map((r) => ({ id: r.id, status: r.status, error: r.error })),
          latestAssistant: (
            local.store.get<Session>('session', session.id, owner)?.transcript as AgentMessage[]
          )
            ?.filter((m) => m.role === 'assistant')
            .slice(-1)
            .map((m) =>
              m.role === 'assistant'
                ? {
                    stopReason: m.stopReason,
                    errorMessage: m.errorMessage,
                    content: m.content.filter((p) => p.type !== 'thinking'),
                  }
                : undefined,
            ),
          lastFinished: local.store
            .list<TraceEvent>('trace-event', owner)
            .filter((e) => e.traceId === firstId && e.kind === 'model.attempt.finished')
            .slice(-1)
            .map((e) => local.traces.payloadValue(owner, firstId, e.payloadRef!)),
        }),
      );
      assert.deepEqual(errors, []);
    };
    await until(() =>
      recovers || mode === 'codeRead'
        ? local.workflows.goal(owner, session.id)?.supervision?.status === 'needs_user'
        : local.store.get<Run>('run', firstId, owner)?.status !== 'running',
    );
    const goal = local.workflows.goal(owner, session.id)!,
      first = local.store.get<Run>('run', firstId, owner)!,
      proof = local.store.get<MainProgressReportFailureClassification>(
        'main-report-protocol-failure',
        firstId,
        owner,
      ),
      saved = local.store.get<Session>('session', session.id, owner)!;
    for (let i = 1; mode !== 'codeRead' && i <= 4; i++)
      assert.equal(
        await readFile(join(project.root, `before-report-${i}.txt`), 'utf8'),
        `real effect ${i}`,
      );
    assert.equal(reports.length, 1);
    assert.notEqual(goal.status, 'completed');
    assert.equal(goal.completion, undefined);
    assert.deepEqual(goal.evidence, []);
    await assert.rejects(access(join(project.root, 'must-not-execute.txt')));
    const events = local.store
      .list<TraceEvent>('trace-event', owner)
      .filter((e) => e.traceId === firstId);
    if (recovers) {
      assert.equal(first.status, 'completed', first.error);
      assert.equal(first.text, '');
      assert.equal(proof?.classification, 'known_terminal_report_failure');
      if (proof?.classification !== 'known_terminal_report_failure') assert.fail();
      assert.equal(proof.grantsAcceptance, false);
      assert.equal(
        proof.protocolError,
        mode === 'knownLength' ? 'output_truncated' : 'missing_summary',
      );
      const original = local.traces.payloadValue(owner, firstId, proof.response.payloadRef) as {
        content: { type: string; text: string }[];
        stopReason: string;
        usage: { totalTokens: number };
      };
      assert.equal(original.content[0].text, reportText);
      assert.equal(original.stopReason, mode === 'knownLength' ? 'length' : 'stop');
      assert.equal(original.usage.totalTokens, mode === 'knownLength' ? 5464 : 1536);
      assert.equal(proof.rawOutputSha256, sha(reportText));
      assert(events.some((e) => e.kind === 'goal.main_report.protocol_recovery'));
      const host = saved.messages.find(
        (m) => m.runId === firstId && m.origin === 'host-diagnostic',
      );
      assert(host);
      assert(
        !reviews.some((r) =>
          r.conversation.some(
            (m) =>
              m.text === host.text ||
              m.text === reportText ||
              m.text.includes('PARTIAL_REPORT_NOT_A_MAIN_FACT'),
          ),
        ),
      );
      const progress = local.store
        .list<{ runId: string; text: string }>('main-progress', owner)
        .filter((m) => m.runId === firstId);
      assert(
        progress.some((m) => m.text === validMain),
        'last valid Main prose must be preserved',
      );
      assert(!progress.some((m) => m.text === host.text || m.text === reportText));
      assert(!progress.some((m) => m.text.includes('PARTIAL_REPORT_NOT_A_MAIN_FACT')));
      assert.equal(
        await readFile(join(project.root, 'after-report-independent.txt'), 'utf8'),
        'real effect 5',
      );
      assert.equal(main.length, 6);
      assert.equal(reviews.length, 2);
      assert.equal(goal.rounds, 2);
      assert.equal(goal.supervision?.reviewsStarted, 2);
      assert.equal(goal.supervision?.reviewsCompleted, 2);
      assert(reviews.every((r) => r.hostExecution?.sourceRunId));
      assert.equal(
        (saved.transcript as AgentMessage[]).filter((m) => m.role === 'toolResult').length,
        5,
      );
      assert.equal(local.store.list('main-report-protocol-failure', owner).length, 1);
    } else if (mode === 'codeRead') {
      assert.equal(first.status, 'completed', first.error);
      assert.equal(proof, undefined);
      assert.equal(main.length, 4);
      assert.equal(reviews.length, 1);
      assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), readSource);
      assert(reviews[0].conversation.some((message) => message.text === readSummary));
      const reviewText = JSON.stringify(reviews);
      assert(!reviewText.includes('export function chooseCard'));
      assert(!reviewText.includes('currentReadWorkingSet'));
      assert(!reviewText.includes('PRIVATE_EXECUTION_REASONING'));
    } else {
      assert.equal(
        proof,
        undefined,
        'real unknown/permission/cancellation/truncation/tool calls must keep their original failure policy',
      );
      assert(!events.some((e) => e.kind === 'goal.main_report.protocol_recovery'));
      assert(!saved.messages.some((m) => m.origin === 'host-diagnostic'));
      assert.equal(main.length, 4);
      assert.equal(reviews.length, 0);
      await assert.rejects(access(join(project.root, 'after-report-independent.txt')));
      if (mode === 'abort') assert.equal(goal.status, 'paused');
      if (mode === 'permission')
        assert.equal(local.workflows.view(owner, session.id).requests.length, 1);
      if (mode === 'unknown')
        assert.equal(
          api.store
            .list<{ status: string }>('generation', owner)
            .filter((j) => j.status === 'unknown').length,
          1,
        );
    }
    return {
      mode,
      main: main.length,
      reports: reports.length,
      reviews: reviews.length,
      status: goal.status,
      proof: proof?.classification,
    };
  } finally {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

test(
  'actual Pi report sees its just-read code while independent supervisor receives only the resulting Main prose',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    await scenario('codeRead');
  },
);

test(
  'actual Pi preserves a known output-truncated report and continues fresh work without accepting partial prose or retrying the report',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    await scenario('knownLength');
  },
);

test(
  'actual Pi settles a completed bad report as host-only diagnostics and performs new independently checked work without replay',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    await scenario('continue');
  },
);
for (const mode of ['unknown', 'permission', 'abort', 'length', 'toolCall'] as const)
  test(
    `actual Pi does not recover report failure across ${mode}`,
    { skip: process.platform !== 'darwin', timeout: 30000 },
    async () => {
      await scenario(mode);
    },
  );
