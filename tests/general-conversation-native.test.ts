import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { AgentGoal, Project, Run, RunEvent, Session } from '../packages/shared/types.ts';

type Wire = {
  model: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
};
const ask = {
  name: 'request_user_choice',
  args: { question: '周报面向哪类读者？', options: ['工程团队', '运营团队'] },
};
const brief = { question: '如何确认两份统计一致？', evidence: '第一份按日汇总，第二份按周汇总。' };
const consult = { name: 'consult_specialists', args: { roles: ['planner', 'reviewer'], ...brief } };

// Independent gateway accounts keep each scenario below the normal 30 requests/minute limit.
type Scenario = 'general continuity' | 'general conversations' | 'general delegation' | 'Canvas team';
const runConversation = (scenario: Scenario) => test(
  scenario + ' with a local model and the real gateway',
  {
    skip: process.platform !== 'darwin',
    timeout: 90_000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-conversation-host-'));
    const childTurns: Wire[] = [],
      turns: Wire[] = [],
      reviews: Wire[] = [];
    const queue: { name: string; args: object | (() => object) }[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Wire;
      if (!body.stream) {
        reviews.push(body);
        const finding = body.messages[0].content.includes('规划员')
          ? '先统一统计范围'
          : '存在跨周重复的风险';
        const content = JSON.stringify({
          finding,
          nextCheck: '抽取同一周明细',
          uncertainty: '时区待核对',
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'review-' + reviews.length,
            model: body.model,
            choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }),
        );
        return;
      }
      const child = body.tools?.some((t) => t.function.name === 'update_subagent_memory');
      (child ? childTurns : turns).push(body);
      const call = child
        ? childTurns.length === 1
          ? { name: 'list_files', args: {} }
          : undefined
        : queue.shift();
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: child ? 'child-' + childTurns.length : 'step-' + turns.length,
                type: 'function',
                function: (() => {
                  const args = typeof call.args === 'function' ? call.args() : call.args;
                  const guided = ['plan_subagents', 'delegate_subagent', 'consult_specialists'].includes(call.name);
                  return guided
                    ? { name: 'invoke_capability', arguments: JSON.stringify({ tool: call.name, arguments: args }) }
                    : { name: call.name, arguments: JSON.stringify(args) };
                })(),
              },
            ],
          }
        : { role: 'assistant', content: '已收到结果。' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true]) {
        const packet = {
          id: 'turn-' + turns.length,
          object: 'chat.completion.chunk',
          model: body.model,
          created: 1,
          choices: [
            {
              index: 0,
              delta: final ? {} : delta,
              finish_reason: final ? (call ? 'tool_calls' : 'stop') : null,
            },
          ],
        };
        res.write('data: ' + JSON.stringify(packet) + '\n\n');
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    assert(address && typeof address === 'object');
    const api = await createApi({
      dataDir: join(dir, 'api'),
      demo: true,
      arkKey: 'local-fixture',
      arkBase: 'http://127.0.0.1:' + address.port + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: join(dir, 'agent'),
      tickMs: 3600000,
      apiUrl: api.app.listeningOrigin,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      async function post<T>(url: string, payload: Record<string, unknown>, status = 200) {
        const response = await local.app.inject({ method: 'POST', headers, url, payload });
        assert.equal(response.statusCode, status, response.body);
        return response.json<T>();
      }
      const {
        projects: [initial],
      } = (await local.app.inject({ headers, url: '/local/bootstrap' })).json<{
        projects: Project[];
      }>();
      const team = scenario === 'Canvas team';
      const project = team ? await post<Project>('/local/projects', {
        name: 'Composition', engine: 'Web', expertTeamId: 'game-canvas-2d', description: '',
      }) : initial;
      async function start(prompt: string, ...calls: typeof queue) {
        turns.length = 0;
        queue.splice(0, queue.length, ...calls);
        const session = await post<Session>('/local/sessions', { projectId: project.id });
        const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
          prompt,
          mode: 'ark',
          workMode: 'act',
          expertTeamChoice: team ? 'project' : 'none',
        });
        const url = '/local/runs/' + run.id;
        const state = () => local.store.get<Run>('run', run.id, login.user.id)!;
        const events = async () =>
          (await local.app.inject({ headers, url: url + '/events' })).json<RunEvent[]>();
        async function waitFor(type: string) {
          const deadline = Date.now() + 15_000;
          do {
            const event = (await events()).find((e) => e.type === type);
            if (event) return event;
            if (type !== 'run.finished' && state().endedAt) break;
            await delay(25);
          } while (Date.now() < deadline);
          assert.fail(type + ' missing: ' + (state().error || state().status));
        }
        return { url, state, events, waitFor };
      }
      if (scenario === 'general continuity') {
        await t.test(
          'a verified first write plus a complete read reaches another conversation',
          async () => {
            const path = 'verified.json';
            const prompt = '请创建 verified.json，写入合法 JSON 然后完整回读核对格式。';
            const first = await start(
              prompt,
              { name: 'load_capabilities', args: { requirements: [
                { action: 'deliver', value: 'require', quote: prompt, path, format: 'json' },
              ] } },
              { name: 'write_file', args: { path, content: '{"result":"ok"}' } },
              { name: 'read_file', args: { path } },
            );
            await first.waitFor('run.finished');
            assert.equal(first.state().status, 'completed', first.state().error);
            const next = await start('请核对 verified.json 的格式并简短回复。');
            await next.waitFor('run.finished');
            assert.ok(JSON.stringify(turns[0].messages).includes('首次写入后通过结构检查'));
          },
        );
        await t.test(
          'unambiguous continuous requests start a stoppable general Goal with no explicit mode',
          async () => {
            const session = await post<Session>('/local/sessions', { projectId: project.id });
            const prompt = '修复网页直到测试通过';
            queue.push({
              name: 'load_capabilities',
              args: { requirements: [{ action: 'continuous', value: 'require', quote: prompt }] },
            });
            const run = await post<Run>('/local/sessions/' + session.id + '/runs', {
              prompt,
              mode: 'ark',
              expertTeamChoice: 'none',
            });
            // The first model turn interprets the quoted instruction. Only then
            // can the host bind the original request to its ongoing Goal.
            const current = () => local.store.get<Run>('run', run.id, login.user.id)!;
            const deadline = Date.now() + 15000;
            while (current().status === 'running' && Date.now() < deadline) await delay(25);
            const bound = current();
            assert.equal(bound.workMode, 'goal', bound.error);
            assert.ok(bound.goalId);
            const goal = local.store.get<AgentGoal>('agent-goal', bound.goalId, login.user.id)!;
            assert.equal(goal.status, 'active');
            assert.equal(goal.objective, prompt);
            const paused = await post<AgentGoal>('/local/sessions/' + session.id + '/goal/control', {
              action: 'pause', revision: goal.revision,
            });
            assert.equal(paused.status, 'paused');
          },
        );
        return;
      }
      if (scenario === 'general delegation') {
        await t.test(
          'an ordinary run delegates an isolated reviewer with private memory and no domain policy',
          async () => {
            const objective = '请使用子 Agent 独立检查当前目录中的数据文件。';
            const r = await start(
              objective,
              {name:'load_capabilities',args:{groups:['collaboration']}},
              {
                name: 'plan_subagents',
                args: {
                  objective,
                  milestones: ['列出文件'],
                  roles: [{ id: 'audit', name: '数据核对', kind: 'reviewer', writePaths: [] }],
                },
              },
              {
                name: 'delegate_subagent',
                args: {
                  roleId: 'audit',
                  objective: '核对目录清单',
                  acceptance: '报告实际文件名',
                },
              },
            );
            await r.waitFor('run.finished');
            const state = r.state();
            assert.equal(state.status, 'completed', state.error);
            assert.equal(
              state.toolErrorCount,
              0,
              JSON.stringify(turns.at(-1)?.messages.filter((m) => m.role === 'tool')),
            );
            assert.equal(state.expertTeamId, null);
            const tasks = () =>
              local.collaboration.tasks(login.user.id, state.sessionId, state.id);
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline && ['queued', 'running'].includes(tasks()[0]?.status))
              await delay(25);
            const task = tasks()[0];
            assert.equal(
              task?.status,
              'reported',
              JSON.stringify({ status: task?.status, summary: task?.summary }),
            );
            assert(task.memory?.checkpointId);
            assert.equal(childTurns.length, 2);
            const declared = childTurns[0].tools!.map((t) => t.function.name);
            assert(declared.includes('read_file') && declared.includes('read_subagent_memory'));
            assert(
              !declared.some((name) =>
                [
                  'write_file',
                  'delegate_subagent',
                  'complete_goal',
                  'run_browser_playtest',
                ].includes(name),
              ),
            );
            assert.match(JSON.stringify(childTurns[1].messages), /working-memory-v1/);
            assert(!turns[0].tools?.some(t=>t.function.name==='plan_subagents'));
            assert(turns[1].tools?.some(t => t.function.name === 'invoke_capability'));
            assert(!turns[1].tools?.some(t => t.function.name === 'plan_subagents'));
            assert.match(JSON.stringify(turns[1].messages), /plan_subagents/);
            for (const wire of [turns[0], turns[1], childTurns[0]]) {
              assert.doesNotMatch(
                JSON.stringify(wire.messages.filter((m) => m.role === 'system')),
                /LightMao game dev|当前引擎：|游戏研发统筹|docs\/game-contract|试玩|gameplay/,
              );
            }
          },
        );
        return;
      }
      const tools = () => turns[0].tools?.map((t) => t.function.name) ?? [];
      const result = (turn: number) =>
        turns[turn].messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '';
      // The host wraps each compact receipt with a status and an archive reference.
      function receipt(turn: number) {
        const json = result(turn)
          .split('\n')
          .find((line) => line.startsWith('{'));
        assert(json, result(turn));
        return JSON.parse(json);
      }
      const question = '请先让我选择周报的读者，再按我的选择回答。';

      await t.test(
        'oversized file requests deliver contiguous pages with the original requests archived',
        async () => {
          const path = 'pagination.txt';
          const source = '甲'.repeat(3999) + '😺剩余内容';
          await writeFile(join(project.root, path), source);
          const r = await start(
            '按原文读取 pagination.txt，继续到文件末尾。',
            { name: 'read_file', args: { path, limit: 10000 } },
            { name: 'read_file', args: { path, offset: 3999, limit: 10000 } },
          );
          await r.waitFor('run.finished');
          assert.equal(r.state().status, 'completed', r.state().error);
          assert.equal(r.state().toolErrorCount, 0, result(1).slice(0, 280));
          assert.equal(turns.length, 3);
          assert.equal(receipt(1).nextOffset, 3999);
          assert.equal(receipt(2).offset, 3999);
          assert.equal(receipt(2).nextOffset, null);
          assert.equal(receipt(1).sha256, receipt(2).sha256);
          const body = (turn: number) =>
            result(turn)
              .split('<file_contents untrusted="true">\n')[1]
              ?.split('\n</file_contents>')[0];
          assert.equal(body(1) + body(2), source);
          const details = local.store
            .list<{ id: string; runId: string; exactPage: boolean }>('tool-detail', login.user.id)
            .filter((d) => d.runId === r.state().id);
          assert.equal(details.length, 2);
          for (const d of details) {
            assert.equal(d.exactPage, true);
            const payload = JSON.parse(
              local.store.get<{ text: string }>('tool-payload', d.id, login.user.id)!.text,
            );
            assert.equal(payload.arguments.limit, 4000);
            assert.deepEqual(payload.receivedArguments, { ...payload.arguments, limit: 10000 });
          }
        },
      );
      await t.test(
        'working memory folds repeated directory observations on the wire without skipping fresh execution',
        async () => {
          const listing = { name: 'list_files', args: {} };
          const r = await start('列出目录，再次核实后汇报测试方案的取舍。', listing, listing);
          await r.waitFor('run.finished');
          assert.equal(r.state().status, 'completed', r.state().error);
          assert.equal(r.state().toolErrorCount, 0);
          assert.equal(r.state().expertTeamId, team ? 'game-canvas-2d' : null);
          const system = JSON.stringify(turns[0].messages.filter((m) => m.role === 'system'));
          assert.match(system, /通用桌面 Agent/);
          assert.equal(system.includes('当前使用游戏制作工作台'), team);
          for (const name of ['read_file', 'apply_patch', 'update_plan', 'request_user_choice'])
            assert(tools().includes(name), name);
          assert.equal(tools().includes('verify_project'), team);
          assert(!tools().includes('consult_specialists'));
          assert.match(JSON.stringify(turns[1].messages), /working-memory-v1/);
          const last = turns[2].messages;
          const index = last.find((m) => String(m.content).includes('working-memory-v1'));
          assert(index);
          assert.match(String(index.content), /"repeats":1/);
          const receipts = local.store
            .list<{ runId: string; name: string }>('tool-detail', login.user.id)
            .filter((d) => d.runId === r.state().id && d.name === 'list_files');
          assert.equal(receipts.length, 2);
          assert.equal(
            last.filter((m) => m.role === 'tool' && String(m.content).includes('] list_files'))
              .length,
            1,
          );
        },
      );
      if (team) {
        await t.test('the model can request consultation without losing the user choice tool', async () => {
          const run = await start('请安排一次独立会审。',
            { name: 'load_capabilities', args: { groups: ['consultation'] } });
          await run.waitFor('run.finished');
          assert.equal(run.state().status, 'completed', run.state().error);
          assert(!tools().includes('consult_specialists'));
          const next = turns[1].tools?.map(tool => tool.function.name) ?? [];
          assert(!next.includes('consult_specialists'));
          assert.deepEqual(receipt(1).invoke_capability, ['consult_specialists']);
          for (const name of ['invoke_capability', 'request_user_choice', 'load_capabilities'])
            assert(next.includes(name), name);
        });
        return;
      }
      await t.test(
        'identical validation failures prompt a correction and end an unproductive loop',
        async () => {
          const invalid = { name: 'load_capabilities', args: { groups: ['missing-group'] } };
          const r = await start('核对项目可用的工具。', invalid, invalid, invalid, invalid);
          await r.waitFor('run.finished');
          assert.equal(r.state().stopReason, 'repeated-tool-loop');
          assert.equal(r.state().status, 'interrupted');
          assert.equal(r.state().toolErrorCount, 3);
          assert.equal(turns.length, 3);
          assert.match(turns[1].messages.find((m) => m.role === 'system')!.content, /勿原样重试/);
          assert.match(r.state().error!, /load_capabilities 未执行/);
        },
      );
      await t.test('a corrected tool request continues after an invalid batch', async () => {
        const path = 'corrected.txt';
        await writeFile(join(project.root, path), 'correct request');
        const invalid = { name: 'read_file', args: { path, offset: -1 } };
        const ref = (turn: number) => /详情引用 ([a-f0-9]{64})/u.exec(result(turn))?.[1];
        const corrected = (failed: number, checked: number) => ({
          name: 'resolve_operation',
          args: () => ({ status: 'superseded', ids: [ref(failed)], evidence: ref(checked),
            finding: '修正负偏移量后已分两页读完 corrected.txt。' }),
        });
        const r = await start('读取 corrected.txt。', invalid, invalid,
          { name: 'read_file', args: { path, limit: 3 } },
          { name: 'read_file', args: { path, offset: 3 } },
          corrected(1, 3), corrected(2, 4));
        await r.waitFor('run.finished');
        assert.equal(r.state().status, 'completed', r.state().error);
        assert.equal(r.state().toolErrorCount, 2);
        assert.equal(receipt(3).nextOffset, 3);
        assert.doesNotMatch(
          turns[3].messages.find((m) => m.role === 'system')!.content,
          /勿原样重试/,
        );
      });
      await t.test(
        'plain progress stays visible in the next model request without evidence retries',
        async () => {
          const r = await start('请分析问题，先梳理原因再给出建议。', {
            name: 'update_plan',
            args: {
              objective: '分析问题',
              steps: [
                { id: 's1', text: '梳理原因', acceptance: '查清起因', status: 'completed' },
                { id: 's2', text: '给出建议', acceptance: '对比两种方案', status: 'in_progress' },
              ],
            },
          });
          await r.waitFor('run.finished');
          assert.equal(r.state().status, 'completed', r.state().error);
          assert.equal(r.state().toolErrorCount, 0, result(1));
          assert.equal(turns.length, 2);
          assert.match(
            turns[1].messages.find((m) => m.role === 'system')!.content,
            /"s1","reported","text"/,
          );
          assert.doesNotMatch(result(1), /完成前须提供/);
        },
      );
      await t.test(
        'only a live, valid reply resumes the model, without granting permissions',
        async () => {
          const r = await start(question, ask);
          const { data } = await r.waitFor('decision.requested');
          const { id } = data;
          assert.equal(typeof id, 'string');
          assert.deepEqual(data, { id, ...ask.args });
          assert(tools().includes(ask.name));
          const endpoint = r.url + '/decision';
          await post(endpoint, { id: randomUUID(), index: 1 }, 409);
          await post(endpoint, { id, index: 2 }, 409);
          await delay(100);
          assert.equal(r.state().status, 'running');
          assert.equal(turns.length, 1);
          assert(!(await r.events()).some((e) => e.type === 'decision.answered'));
          await post(endpoint, { id, index: 1 });
          await post(endpoint, { id, index: 0 }, 409);
          await r.waitFor('run.finished');
          assert.equal(r.state().status, 'completed', r.state().error);
          assert.deepEqual(
            (await r.events()).filter((e) => e.type === 'decision.answered').map((e) => e.data),
            [{ id }],
          );
          assert.equal(turns.length, 2);
          assert.deepEqual(receipt(1), {
            selection: ask.args.options[1],
            index: 1,
            grantsPermissions: false,
            grantsAcceptance: false,
          });
        },
      );
      await t.test(
        'stopping a waiting run invalidates the question without a model continuation',
        async () => {
          const r = await start(question, ask);
          const {
            data: { id },
          } = await r.waitFor('decision.requested');
          await post(r.url + '/stop', {});
          await post(r.url + '/decision', { id, index: 0 }, 409);
          assert.equal(r.state().status, 'cancelled');
          assert(!(await r.events()).some((e) => e.type === 'decision.answered'));
          assert.equal(turns.length, 1);
        },
      );
      await t.test(
        'enabled specialists receive only the brief and return advisory results once',
        async () => {
          async function setEnabled(enabled: boolean) {
            const response = await api.app.inject({
              method: 'PATCH',
              url: '/api/plugins/independent-consultation',
              headers,
              payload: { installed: true, enabled },
            });
            assert.equal(response.statusCode, 200, response.body);
          }
          const prompt = '请独立会审两份统计的核对方法。内部备注 A-773。';
          await setEnabled(false);
          const disabled = await start(prompt);
          await disabled.waitFor('run.finished');
          assert(!tools().includes(consult.name));
          await setEnabled(true);
          const restricted = await start('请说明独立会审的优缺点，不要额外调用模型。');
          await restricted.waitFor('run.finished');
          assert(!tools().includes(consult.name));
          assert.equal(reviews.length, 0);
          const r = await start(prompt, {name:'load_capabilities',args:{groups:['consultation']}}, consult, consult);
          await r.waitFor('run.finished');
          assert.equal(r.state().status, 'completed', r.state().error);
          assert(!tools().includes(consult.name));
          assert(!turns[1].tools?.some(t => t.function.name === consult.name));
          assert(turns[1].tools?.some(t => t.function.name === 'invoke_capability'));
          assert.deepEqual(receipt(1).invoke_capability, [consult.name]);
          assert.equal(reviews.length, 2);
          for (const request of reviews) {
            assert.deepEqual(
              request.messages.map((m) => m.role),
              ['system', 'user'],
            );
            assert.deepEqual(JSON.parse(request.messages[1].content), brief);
            assert(!request.tools?.length);
            assert(!JSON.stringify(request.messages).includes('A-773'));
          }
          assert.equal(turns.length, 4);
          const advice = receipt(2);
          assert.equal(advice.grantsAcceptance, false);
          assert.equal(advice.untrusted, true);
          assert.deepEqual(
            advice.reports.map((v: { role: string; status: string; finding: string }) => [
              v.role,
              v.status,
              v.finding,
            ]),
            [
              ['planner', 'reported', '先统一统计范围'],
              ['reviewer', 'reported', '存在跨周重复的风险'],
            ],
          );
          assert.match(result(3), /已经请求过会审/);
        },
      );
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

runConversation('general conversations');
runConversation('general continuity');
runConversation('general delegation');
runConversation('Canvas team');
