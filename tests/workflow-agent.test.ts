import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { parseGoalReviewInput } from '../apps/agent/goal-supervisor-protocol.ts';
import type {
  AgentGoal,
  CloudBootstrap,
  LocalBootstrap,
  Run,
  SessionView,
} from '../packages/shared/types.ts';

for (const [detailed, longReplay] of [[false, false], [true, false], [false, true]]) test(
  longReplay ? 'Plan retains a bounded, readable save receipt when a large call/result group leaves the request' :
  detailed ? 'a game Plan can ask for precise actions through Pi without saving a draft or granting execution' :
    'natural Plan request discovers skills without selecting IDs and enforces readonly tools through the actual Pi loop',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-plan-pi-'));
    let calls = 0,
      skillId = '';
    const seen: string[][] = [];
    const planDeclarations: string[] = [];
    const projections: string[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      projections.push(JSON.stringify(body.messages));
      seen.push((body.tools || []).map((t: any) => t.function.name));
      planDeclarations.push(JSON.stringify(body.tools.find((t: any) => t.function.name === 'update_plan')?.function));
      const call = (name: string, args: unknown) => ({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'workflow-tool-' + calls,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });

      const index = calls++;
      const current = detailed && index > 2 ? index - 1 : index;
      const delta = detailed && index === 2 ? call('update_plan', { describe: 'actions' }) :
        current === 0
          ? call('read_skill_resource', { skillId, path: 'SKILL.md' })
          : current === 1
            ? call('write_file', { path: 'should-not-exist.txt', content: 'forbidden' })
            : current === 2
              ? call('update_plan', {
                  objective: '制作冲刺游戏',
                  steps: [
                    {
                      id: 'build',
                      text: '实现移动和冲刺',
                      status: 'pending',
                      acceptance: '输入后位置和冷却实际变化',
                      ...(detailed && {
                        action: 'playtest', target: { engine: 'browser' },
                        expectedEvidence: [{ kind: 'playtest' }],
                      }),
                    },
                  ],
                })
              : { role: 'assistant', content: '计划已保存；确认后再执行。' };
      if (longReplay && current === 2) Object.assign(delta, { reasoning_content: 'x'.repeat(14500) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'plan-fixture',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, delta, finish_reason: null }],
          }) +
          '\n\n',
      );
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'plan-fixture',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [
              { index: 0, delta: {}, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }) +
          '\n\n',
      );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'workflow-fixture-key',
      ...(longReplay && { modelId: 'deepseek-v4-1-flash-261017' }),
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      const cloud = (
        await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers })
      ).json<CloudBootstrap>();
      // The first global skill may be unavailable in an expert-team session.
      const gameSkill = cloud.skills.find(skill => skill.enabled && skill.slug === 'browser-game-loop');
      assert(gameSkill);
      skillId = gameSkill.id;
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/writer',
        headers,
        payload: { installed: true, enabled: true },
      });
      const bootstrap = (
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
      ).json<LocalBootstrap>();
      const project = bootstrap.projects[0];
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const started = await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${session.id}/runs`,
        headers,
        payload: {
          prompt: '给这个游戏规划移动和冲刺，先不要实现。',
          expertTeamChoice: 'game-development',
          mode: 'ark',
          workMode: 'plan',
        },
      });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json<Run>();
      const deadline = Date.now() + 12000;
      let final = run;
      while (final.status === 'running' && Date.now() < deadline) {
        await delay(40);
        final = (
          await local.app.inject({ method: 'GET', url: '/local/runs/' + run.id, headers })
        ).json<Run>();
      }
      assert.equal(final.status, 'completed', final.error);
      assert.equal(final.workMode, 'plan');
      assert.equal(calls, detailed ? 5 : 4);
      assert.equal(planDeclarations.length, calls);
      for (const request of projections.slice(0, -1)) assert.doesNotMatch(request, /本轮已保存待确认计划/);
      if (longReplay) {
        assert.doesNotMatch(projections.at(-1)!, /x{1000}|工具完成\] update_plan/);
        assert.match(projections.at(-1)!, /本轮已保存待确认计划 r1，共 1 步.*read_tool_result.*r_[a-f0-9]{12}/);
      } else {
        assert.doesNotMatch(projections.at(-1)!, /本轮已保存待确认计划/);
      }
      for (const [index, declaration] of planDeclarations.entries()) {
        if (detailed && index > 2) {
          assert.match(declaration, /replayRecipeSha256/);
          continue;
        }
        assert.match(declaration, /describe.*actions/);
        assert.doesNotMatch(declaration, /eventPacket|motionContextSha256|expectedEvidence|replayRecipeSha256/);
      }
      assert(
        seen.every(
          (tools) => tools.includes('read_skill_resource') && tools.includes('update_plan'),
        ),
      );
      assert(
        seen.every(
          (tools) =>
            !tools.includes('write_file') &&
            !tools.includes('run_godot') &&
            !tools.includes('generate_image'),
        ),
      );
      await assert.rejects(() => access(join(project.root, 'should-not-exist.txt')));
      const flow = await local.app.inject({
        method: 'GET',
        url: `/local/sessions/${session.id}/workflow`,
        headers,
      });
      assert.equal(flow.statusCode, 200);
      assert.equal(flow.json().plan.steps[0].status, 'pending');
      assert.equal(flow.json().plan.revision, 1);
      assert.equal(flow.json().plan.steps[0].action, detailed ? 'playtest' : undefined);
      const events = local.store
        .list<{ runId: string; type: string; data: any }>('event', login.user.id)
        .filter((e) => e.runId === run.id);
      assert(
        events.some(
          (e) =>
            e.type === 'context.loaded' &&
            e.data.automaticSkillDiscovery &&
            e.data.selectedSkills.length === 0,
        ),
      );
      assert(
        events.some(
          (e) =>
            e.type === 'tool.finished' && e.data.name === 'read_skill_resource' && !e.data.isError,
        ),
      );
    } finally {
      await local.app.close();
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'actual Pi Goal continues at idle, verifies files, blocks post-completion edits and honors pause and explicit budget increases',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-goal-pi-'));
    let calls = 0;
    let reviews = 0;
    let reports = 0;
    let executionRoot: string;
    let scaffoldCalls = 0;
    let budgetMainCalls = 0;
    // These fixtures intentionally stop at a real user-owned choice. An
    // unsupported needs_user response must no longer act as a hidden round cap.
    const nextFixtureDecision = '这组夹具操作结束后，下一组测试目标由我指定，必须先询问我。';
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const content = (m: any) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (body.stream === false) {
        const prompt = body.messages.map(content).join('\n');
        assert(prompt.includes('LIGHTMAO_GOAL_SUPERVISOR_V1'));
        const encoded = prompt.match(
          /<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/,
        )?.[1];
        assert(encoded, 'the isolated worker provides the review snapshot');
        const snapshot = parseGoalReviewInput(JSON.parse(encoded));
        const needsUser =
          (snapshot.contract.objective.includes('BUDGET_ONLY') && budgetMainCalls >= 3) ||
          (snapshot.contract.objective.includes('SCAFFOLD_TEST') && scaffoldCalls >= 12);
        const decisionMessage = snapshot.conversation.findIndex(
          (message) => message.role === 'user' && message.text.includes(nextFixtureDecision),
        );
        if (needsUser) assert(decisionMessage >= 0, 'the choice must cite a real user message');
        reviews++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'goal-review-fixture-' + reviews,
            object: 'chat.completion',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    action: snapshot.candidate
                      ? 'completion_candidate'
                      : needsUser
                        ? 'needs_user'
                        : 'continue',
                    ...(needsUser
                      ? {
                          question: '此fixture验收场景已执行，接下来检查哪个目标？',
                          blockingBasis: {
                            kind: 'exclusive_user_decision',
                            pointer: '/conversation/' + decisionMessage,
                            quote: nextFixtureDecision,
                          },
                        }
                      : {}),
                    ...(snapshot.candidate ? { candidateId: snapshot.candidate.id } : {}),
                    summary: snapshot.candidate
                      ? '当前候选仍须宿主回读当前文件核验。'
                      : '按原始目标继续执行，未提交实际验收候选，不可宣布完成。',
                    newAttempts: snapshot.candidate
                      ? []
                      : [
                          {
                            hypothesis: '继续精确读取和实际写入，并补齐原始验收。',
                            steps: ['完成原计划的下一批具体操作。'],
                            successSignal: '实际证据达到原始目标，提交当前版本候选。',
                          },
                        ],
                    completionAssessment: {
                      status: snapshot.candidate ? 'candidate' : 'not_ready',
                      explanation: '监护意见不能替代宿主的实际证据核验。',
                      missingEvidence: snapshot.candidate ? [] : ['实际完成候选'],
                    },
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 101, completion_tokens: 23, total_tokens: 124 },
          }),
        );
        return;
      }
      assert.equal(body.stream, true);
      const isReport = body.messages.some(
        (message: any) =>
          message.role === 'system' &&
          content(message).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      );
      if (isReport) {
        reports++;
        assert(!body.tools?.length);
        assert.equal(body.max_tokens, 2048);
        assert.equal(body.reasoning_effort, 'none');
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.deepEqual(body.response_format, { type: 'json_object' });
      } else calls++;
      const budget = body.messages.some(
        (m: any) => m.role === 'user' && content(m).includes('BUDGET_ONLY'),
      );
      if (budget && !isReport) budgetMainCalls++;
      const last = body.messages.at(-1),
        lastTool = body.messages.findLast((m: any) => m.role === 'tool');
      const lastToolName =
        lastTool?.name ||
        body.messages
          .flatMap((m: any) => m.tool_calls || [])
          .find((t: any) => t.id === lastTool?.tool_call_id)?.function.name;
      let tool: [string, unknown] | undefined;
      const scaffold = body.messages.some(
        (m: any) => m.role === 'user' && content(m).includes('SCAFFOLD_TEST'),
      );
      if (!isReport && scaffold) {
        const n = ++scaffoldCalls;
        tool =
          n <= 4
            ? [
                'write_file',
                { path: `scaffold-${n}.js`, content: 'const core = true;\n'.repeat(400) },
              ]
            : ['read_file', { path: 'scaffold-1.js', offset: (n - 5) * 700, limit: 1000 }];
      } else if (!isReport && !budget) {
        if (calls <= 4)
          tool = [
            'write_file',
            {
              path: `progress-${calls}.md`,
              content:
                `真实轮次进展 ${calls}` +
                (calls === 1 ? '\nconst completeModule = true;'.repeat(300) : ''),
            },
          ];
        else if (last.role === 'user')
          tool = ['write_file', { path: 'goal.txt', content: 'actual-persisted-evidence' }];
        else if (lastToolName === 'write_file') tool = ['read_file', { path: 'goal.txt' }];
        else if (lastToolName === 'read_file')
          tool = ['complete_goal', { report: { findings: '核对当前项目交付文件，结果符合指定目标。', verification: '检查本次写入和原文件的当前版本，文件内容与要求一致。', limitations: '仅核对本次交付。' }, evidence: [{ kind: 'file', ref: join(executionRoot, 'goal.txt') }] }];
        else if (lastToolName === 'complete_goal')
          tool = ['write_file', { path: 'post-completion.txt', content: 'must not execute' }];
      }
      const delta = tool
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'goal-' + calls,
                type: 'function',
                function: { name: tool[0], arguments: JSON.stringify(tool[1]) },
              },
            ],
          }
        : {
            role: 'assistant',
            content: isReport
              ? JSON.stringify({
                  summary: '主 Agent 进展交接：本轮操作已完成，原始验收尚待宿主核验。',
                })
              : '本轮已记录。',
          };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [d, finish] of [
        [delta, null],
        [{}, tool ? 'tool_calls' : 'stop'],
      ])
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'goal-fixture',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: d, finish_reason: finish }],
              ...(finish
                ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
                : {}),
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: dir,
      demo: true,
      arkKey: 'goal-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
      tickMs: 25,
    });
    try {
      const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json(),
        owner = login.user.id,
        headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/writer',
        headers,
        payload: { installed: true, enabled: true },
      });
      const project = (
        await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers })
      ).json<LocalBootstrap>().projects[0];
      executionRoot = project.root;
      const create = async () =>
        (
          await local.app.inject({
            method: 'POST',
            url: '/local/sessions',
            headers,
            payload: { projectId: project.id },
          })
        ).json<SessionView>();
      const wait = async (check: () => boolean) => {
        const end = Date.now() + 20000;
        while (!check() && Date.now() < end) await delay(20);
        assert(
          check(),
          'goal state was not reached: ' +
            JSON.stringify({
              goals: local.store.list<AgentGoal>('agent-goal', owner).map((g) => ({
                status: g.status,
                rounds: g.rounds,
                reason: g.reason,
                action: g.runtime?.action,
              })),
              runs: local.store
                .list<Run>('run', owner)
                .slice(-3)
                .map((r) => ({ status: r.status, error: r.error, tools: r.toolCount })),
              tools: local.store
                .list<{ name: string; summary: string }>('tool-detail', owner)
                .slice(-5),
            }),
        );
      };
      const session = await create();
      assert.equal(
        (
          await local.app.inject({
            method: 'POST',
            url: `/local/sessions/${session.id}/runs`,
            headers,
            payload: {
              prompt: '保存产物，然后继续核对并完成目标。',
              mode: 'ark',
              workMode: 'goal',
              goalOptions: { maxRounds: 3, evidencePolicy: 'artifact' },
            },
          })
        ).statusCode,
        200,
      );
      await wait(() => {
        const g = local.workflows.goal(owner, session.id);
        return g?.status === 'completed' && !g.currentRunId;
      });
      const goal = local.workflows.goal(owner, session.id)!;
      assert.equal(goal.rounds, 2);
      assert.equal(goal.supervision?.reviewsCompleted, 2);
      assert.equal(reports, 2, 'each tool-only main round reports before independent review');
      assert.equal(goal.evidence[0].kind, 'file');
      const audit = goal.evidence.find(item => item.goalReport)!;
      assert.equal(audit.goalReport, 'project');
      assert.ok(audit.reportVersion?.version);
      assert.ok(audit.reportVersion?.id);
      assert.ok(audit.ref.startsWith(join(project.root, '.lightmao', 'reports', 'goal-')));
      assert.equal(goal.evidence[0].ref, join(project.root, 'goal.txt'));
      const report = await readFile(audit.ref, 'utf8');
      assert.match(report, /goal.txt/);
      const response = await local.app.inject({
        method: 'GET', url: '/local/sessions/' + session.id + '/goal/report/' + audit.sha256, headers,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().text, report);
      assert(
        (await readFile(join(project.root, 'progress-1.md'), 'utf8')).length > 6000,
        'actual Pi accepts a complete module beyond the obsolete 6000 character limit',
      );
      assert.equal(
        await readFile(join(project.root, 'goal.txt'), 'utf8'),
        'actual-persisted-evidence',
      );
      await assert.rejects(() => access(join(project.root, 'post-completion.txt')));
      const budget = await create();
      await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${budget.id}/runs`,
        headers,
        payload: {
          prompt: 'BUDGET_ONLY 保存持续目标。' + nextFixtureDecision,
          mode: 'ark',
          workMode: 'goal',
          expertTeamChoice: 'game-development',
          goalOptions: { maxRounds: 2, evidencePolicy: 'runtime' },
        },
      });
      await wait(() => {
        const g = local.workflows.goal(owner, budget.id);
        return g?.rounds === 1 && !g.currentRunId;
      });
      let g = local.workflows.goal(owner, budget.id)!;
      const reviewIntentsBeforePause = local.store
        .list<{ id: string; goalId: string }>('goal-review-intent', owner)
        .filter((intent) => intent.goalId === g.id)
        .map((intent) => intent.id)
        .sort();
      local.workflows.control(owner, budget.id, 'pause', g.revision);
      const before = calls;
      const reportsBeforePause = reports;
      await delay(1100);
      assert.equal(calls, before);
      assert.equal(reports, reportsBeforePause);
      assert.deepEqual(
        local.store
          .list<{ id: string; goalId: string }>('goal-review-intent', owner)
          .filter((intent) => intent.goalId === g.id)
          .map((intent) => intent.id)
          .sort(),
        reviewIntentsBeforePause,
        'pause cannot submit a new review; a previously submitted HTTP request may settle late',
      );
      g = local.workflows.goal(owner, budget.id)!;
      local.workflows.control(owner, budget.id, 'resume', g.revision);
      await wait(() => local.workflows.goal(owner, budget.id)?.status === 'blocked');
      g = local.workflows.goal(owner, budget.id)!;
      assert.equal(g.rounds, 3, 'old maxRounds=2 is advisory rather than a new task cutoff');
      assert.equal(g.evidence.length, 0);
      assert.equal(g.supervision?.lastReview?.blockingBasis?.kind, 'exclusive_user_decision');
      assert.equal(
        local.store.list('goal-review-adoption', owner).length,
        0,
        'an explicit user-owned decision remains blocked even when the reviewer lists attempts',
      );
      local.workflows.extendBudget(owner, budget.id, g.revision, 3);
      g = local.workflows.goal(owner, budget.id)!;
      local.workflows.control(owner, budget.id, 'resume', g.revision);
      await wait(() => local.workflows.goal(owner, budget.id)?.status === 'blocked');
      assert.equal(local.workflows.goal(owner, budget.id)!.rounds, 4);
      assert.equal(local.workflows.goal(owner, budget.id)!.evidence.length, 0);
      // These scenarios share a private API only to keep setup cheap. Put the
      // completed scenarios outside the per-minute rate window before testing
      // scaffold authorization; retain every usage record and its token counts.
      for (const usage of api.store.list<{ id: string; at: string }>('usage'))
        api.store.put('usage', 'system', {
          ...usage,
          at: new Date(Date.now() - 61000).toISOString(),
        });
      const scaffoldSession = await create();
      const reportsBeforeScaffold = reports;
      await local.app.inject({
        method: 'POST',
        url: `/local/sessions/${scaffoldSession.id}/runs`,
        headers,
        payload: {
          prompt:
            '创建游戏 SCAFFOLD_TEST；先完成必要模块并精确读取分段源码，未实际试玩不得声称完成。' +
            nextFixtureDecision,
          mode: 'ark',
          workMode: 'goal',
          expertTeamChoice: 'game-development',
          goalOptions: { maxRounds: 3, evidencePolicy: 'playtest' },
        },
      });
      await wait(() => local.workflows.goal(owner, scaffoldSession.id)?.status === 'blocked');
      const scaffoldRuns = local.store
        .list<Run>('run', owner)
        .filter((r) => r.sessionId === scaffoldSession.id);
      assert.equal(scaffoldCalls, 12);
      assert.equal(reports - reportsBeforeScaffold, 3);
      assert.equal(scaffoldRuns.length, 3, 'the default checkpoint reviews every four turns');
      assert.equal(
        scaffoldRuns.reduce((sum, run) => sum + (run.toolErrorCount || 0), 0),
        0,
        'validation debt must not remove authorized tools mid-scaffold or during distinct exact source-page reads',
      );
      assert(scaffoldRuns.every((run) => run.toolCount === 4));
      assert.equal(
        scaffoldRuns.reduce((sum, run) => sum + (run.toolCount || 0), 0),
        12,
      );
      assert.equal(
        local.workflows.goal(owner, scaffoldSession.id)!.evidence.length,
        0,
        'source progress alone never completes a playtest goal',
      );
    } finally {
      await local.app.close();
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
