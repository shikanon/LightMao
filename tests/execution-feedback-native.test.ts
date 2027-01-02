import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseGoalReviewInput } from '../apps/agent/goal-supervisor-protocol.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { createApi } from '../apps/api/server.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

test(
  'native Act repairs JSON and TSV, stops stalled edits, and Goal rejects invalid completion before independent review',
  {
    timeout: 120_000,
  },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-feedback-native-'));
    const errors: string[] = [];
    let turns: { system: string; history: string }[] = [];
    let executionRoot: string;
    let scenario = '';
    let declaration: string | undefined;
    let reviews = 0;
    const upstream = createServer(async (request, response) => {
      try {
        let text = '';
        for await (const chunk of request) text += chunk;
        const parsed = JSON.parse(text) as {
          stream?: boolean;
          messages: { role: string; content: unknown }[];
        };
        const system = JSON.stringify(parsed.messages.filter((m) => m.role === 'system'));
        if (parsed.stream === false) {
          const projection = parsed.messages.map((m) => String(m.content)).join('\n');
          const encoded = projection.match(
            /<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/,
          )?.[1];
          assert(
            encoded && scenario === 'goal',
            'only the real isolated supervisor should request review',
          );
          const snapshot = parseGoalReviewInput(JSON.parse(encoded));
          assert(snapshot.candidate, 'the invalid first submission must be rejected before review');
          reviews++;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              id: 'goal-review',
              object: 'chat.completion',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      action: 'completion_candidate',
                      candidateId: snapshot.candidate.id,
                      summary: '已完成纠错，交由宿主重验真实文件。',
                      newAttempts: [],
                      completionAssessment: {
                        status: 'candidate',
                        explanation: '重测已通过，核对当前文件。',
                        missingEvidence: [],
                      },
                    }),
                  },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
            }),
          );
          return;
        }
        const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        const quote = report ? undefined : declaration;
        declaration = undefined;
        if (!quote) turns.push({
          system,
          history: JSON.stringify(parsed.messages.filter((m) => m.role === 'tool')),
        });
        const turn = turns.length;
        assert(turn <= 7, 'run did not stop');
        function nextTool(turn: number) {
          if (report) return;
          if (quote) return {
            name: 'load_capabilities',
            args: {requirements:[{
              quote, action:'deliver', value:'require',
              ...(scenario==='table' ? {path:'result.tsv',format:'tsv',columns:2,rows:1}
                : scenario==='repeated' ? {path:'target.txt'} : {path:'result.json',format:'json'}),
            }]},
          };
          if (scenario === 'table') {
            if (turn === 1)
              return {
                name: 'write_file',
                args: { path: 'result.tsv', content: 'id\tvalue\n007\n' },
              };
            if (turn === 3)
              return {
                name: 'edit_file',
                args: { path: 'result.tsv', oldText: '007', newText: '007\ttrue' },
              };
            if (turn === 4)
              return {
                name: 'read_file',
                args: { path: 'result.tsv', check: { expectedRows: 1 } },
              };
            return;
          }
          if (scenario === 'goal' && (turn === 2 || turn === 4))
            return {
              name: 'complete_goal',
              args: {
                report: { findings: '交付 result.json。', verification: '按 JSON 语法和 ready 字段检查。', limitations: '仅验证当前文件。' },
                evidence: [{ kind: 'file', ref: join(executionRoot, 'result.json') }],
              },
            };
          if (scenario === 'repeated')
            return {
              name: 'edit_file',
              args: { path: 'target.txt', oldText: 'missing', newText: 'after' },
            };
          if ((scenario === 'repair' || scenario === 'goal') && turn === 3)
            return {
              name: 'edit_file',
              args: { path: 'result.json', oldText: 'bad', newText: 'true' },
            };
          if (turn === 1 && scenario !== 'unrelated')
            return { name: 'write_file', args: { path: 'result.json', content: '{"ready":bad}' } };
        }
        const tool = nextTool(turn);
        // Keep the corrected edit and its follow-up verification within the
        // supervisor's four-round checkpoint, after the declaration turn.
        const check = !report && scenario === 'goal' && turn === 3 ? nextTool(4) : undefined;
        const delta = tool
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: scenario + '-' + turn,
                  type: 'function',
                  function: { name: tool.name, arguments: JSON.stringify(tool.args) },
                },
                ...(check ? [{index:1, id:'goal-check', type:'function',
                  function:{name:check.name,arguments:JSON.stringify(check.args)}}] : []),
              ],
            }
          : {
              role: 'assistant',
              content: report
                ? JSON.stringify({ summary: '已按实际目标输出交接结果，请独立复核。' })
                : turn < 4
                  ? 'Premature success.'
                  : 'Verified after correction.',
            };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const end of [false, true]) {
          response.write(
            'data: ' +
              JSON.stringify({
                id: scenario + '-' + turn,
                object: 'chat.completion.chunk',
                created: 1,
                model: 'local-feedback-test',
                choices: [
                  {
                    index: 0,
                    delta: end ? {} : delta,
                    finish_reason: end ? (tool ? 'tool_calls' : 'stop') : null,
                  },
                ],
              }) +
              '\n\n',
          );
        }
        response.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error));
        response.writeHead(400);
        response.end('invalid fixture');
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: join(dir, 'api'),
      demo: true,
      arkKey: 'feedback-local-only',
      arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: join(dir, 'agent'),
      apiUrl: api.app.listeningOrigin,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer']) {
        const enabled = await api.app.inject({
          method: 'PATCH',
          url: '/api/plugins/' + id,
          headers,
          payload: { installed: true, enabled: true },
        });
        assert.equal(enabled.statusCode, 200, enabled.body);
      }
      const bootstrap = await local.app.inject({ method: 'GET', url: '/local/bootstrap', headers });
      const project = bootstrap.json<{ projects: Project[] }>().projects[0];
      executionRoot = project.root;
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      const events = (id: string, kind: string) =>
        local.store
          .list<TraceEvent>('trace-event', owner)
          .filter((event) => event.traceId === id && event.kind === kind);
      async function run(name: string, prompt: string) {
        turns = [];
        scenario = name;
        declaration = name === 'unrelated' ? undefined : prompt;
        const result = await local.app.inject({
          method: 'POST',
          url: '/local/sessions/' + session.id + '/runs',
          headers,
          payload: {
            prompt,
            mode: 'ark',
            expertTeamChoice: 'none',
            ...(name === 'goal'
              ? { workMode: 'goal', goalOptions: { evidencePolicy: 'artifact' } }
              : { workMode: 'act' }),
          },
        });
        assert.equal(result.statusCode, 200, result.body);
        const { id } = result.json<Run>();
        const deadline = Date.now() + 30_000;
        do {
          const current = local.store.get<Run>('run', id, owner);
          if (current?.endedAt) return current;
          await delay(30);
        } while (Date.now() < deadline && !errors.length);
        assert.fail('run did not finish: ' + JSON.stringify({ errors, name, turns: turns.length }));
      }
      const repaired = await run('repair', '请写入 result.json，内容是有效 JSON。');
      assert.equal(
        repaired.status,
        'completed',
        JSON.stringify([repaired.error, turns.length, turns.at(-1)?.history.slice(-800)]),
      );
      assert.equal(turns.length, 4);
      const explore = /检查发现交付差距.*search_capabilities.*原标准复验/u;
      assert.doesNotMatch(turns[0].system, /规划时从交付目标|检查发现交付差距/);
      assert.match(turns[1].system, explore);
      assert.equal(turns.filter(t => explore.test(t.system)).length, 1);
      assert.match(turns[1].system, /不是有效 JSON/);
      assert.match(turns[2].system, /不是有效 JSON/);
      assert.doesNotMatch(turns[3].system, /不是有效 JSON/);
      assert.equal(repaired.text, 'Verified after correction.');
      assert.deepEqual(JSON.parse(await readFile(join(project.root, 'result.json'), 'utf8')), {
        ready: true,
      });
      assert.equal(events(repaired.id, 'execution.feedback.check').length, 1);

      await writeFile(join(project.root, 'target.txt'), 'before');
      const failed = await run('repeated', '修改 target.txt 中的文字');
      assert.equal(failed.status, 'failed', failed.error);
      assert.equal(turns.length, 5);
      assert.match(turns[2].system, /锚点/);
      assert(!turns.some(t => explore.test(t.system)), 'tool argument or anchor errors do not judge output quality');
      assert.equal(events(failed.id, 'execution.feedback.refused').length, 3);
      assert.equal(await readFile(join(project.root, 'target.txt'), 'utf8'), 'before');

      const rejected = await run('reject', '请写入 result.json，内容是有效 JSON。');
      assert.equal(rejected.status, 'failed');
      assert.equal(rejected.text, '');
      assert.match(rejected.error ?? '', /不是有效 JSON/);
      assert.equal(turns.length, 4);
      const progress = local.store.list<{ runId: string; text: string }>('main-progress', owner);
      assert.deepEqual(
        progress.filter((m) => m.runId === rejected.id),
        [],
      );
      assert.deepEqual(
        progress.filter((m) => m.runId === repaired.id).map((m) => m.text),
        ['Verified after correction.'],
      );
      const transcript = local.store.get<{ transcript: unknown[] }>(
        'session',
        session.id,
        owner,
      )?.transcript;
      assert(transcript);
      assert.doesNotMatch(JSON.stringify(transcript), /Premature success/);

      const unrelated = await run('unrelated', '解释 JSON 的类型，不用修改。');
      assert.equal(unrelated.status, 'completed');
      assert.equal(turns.length, 1);
      assert.doesNotMatch(turns[0].system, explore);
      assert.doesNotMatch(turns[0].system, /宿主反馈仅用于诊断/);
      const tableRun = await run(
        'table',
        '请导出 result.tsv，必须可解析，固定 2 列且共 1 行数据。',
      );
      assert.equal(
        tableRun.status,
        'completed',
        JSON.stringify([tableRun.error, turns.at(-1)?.history.slice(-1600)]),
      );
      assert.equal(turns.length, 5);
      assert.match(turns[1].system, /列数不符合/);
      assert.match(turns[1].system, explore);
      assert.equal(
        await readFile(join(project.root, 'result.tsv'), 'utf8'),
        'id\tvalue\n007\ttrue\n',
      );
      assert.equal(tableRun.toolErrorCount, 0);
      const goalRun = await run('goal', '更新 result.json，写入有效 JSON 后再验收。');
      assert.equal(goalRun.status, 'completed', goalRun.error);
      const deadline = Date.now() + 20_000;
      while (
        Date.now() < deadline &&
        !errors.length &&
        local.workflows.goal(owner, session.id)?.status !== 'completed'
      )
        await delay(40);
      assert.deepEqual(errors, []);
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'completed');
      assert.equal(reviews, 1);
      assert.doesNotMatch(turns[0].system, /规划时从交付目标|检查发现交付差距/);
      assert.equal(turns.filter(t => explore.test(t.system)).length, 1);
      assert.match(turns[2].system, /不是有效 JSON/);
      assert.match(turns[2].history, /仍有未解决的操作/);
      assert.equal(
        JSON.parse(await readFile(join(project.root, 'result.json'), 'utf8')).ready,
        true,
      );
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
