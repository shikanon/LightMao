import { parseGoalReviewInput } from '../apps/agent/goal-supervisor-protocol.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Run, Project, Session } from '../packages/shared/types.ts';

import { frameMetrics } from '../apps/agent/visual-quality.ts';
import type { StoredReview } from '../apps/agent/visual-review-history.ts';
import type { VisualArtifact } from '../apps/agent/visual-artifacts.ts';
import type { VisualReviewList } from '../packages/shared/visual-review.ts';

test(
  'Act independently verifies real pixels, retries a premature completion, waits for preference, promotes and rechecks',
  { skip: process.platform !== 'darwin', timeout: 120_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-visual-act-'));
    const html =
      '<body style="margin:0;background:#111928;color:#182031"><h1 style="font:900 92px sans-serif">48%</h1></body>';
    const requests: string[] = [],
      observations: number[][] = [];
    const failures: string[] = [];
    let supervisorCalls = 0;
    let state: () => { artifact?: VisualArtifact; review?: StoredReview } = () => ({});
    const capture = {
      name: 'capture_visual_output',
      args: { path: 'index.html', viewports: [{ width: 400, height: 300 }] },
    };
    const visual = () => ({ name: 'load_capabilities', args: { groups: ['visual'] } });
    const steps: Array<() => { name: string; args: object } | undefined> = [
      visual,
      () => ({ name: 'write_file', args: { path: 'index.html', content: html } }),
      () => capture,
      () => ({ name: 'review_visual_output', args: { artifactId: state().artifact?.id } }),
      () => undefined,
      () => ({
        name: 'create_visual_experiment',
        args: {
          reviewId: state().review?.id,
          hypothesis: '浅色文字可提高指标辨识度',
          change: { path: capture.args.path, edits: [{ oldText: '#182031', newText: '#ffe47d' }] },
        },
      }),
      () => ({ name: 'compare_visual_candidates', args: { candidateId: state().artifact?.id } }),
      () => ({
        name: 'request_visual_preference',
        args: { reviewId: state().review?.id, question: '是否保留暖黄色数字？' },
      }),
      () => ({
        name: 'promote_visual_candidate',
        args: { reviewId: state().review?.id, path: capture.args.path, action: 'promote' },
      }),
      () => undefined,
      () => capture,
      () => ({ name: 'review_visual_output', args: { artifactId: state().artifact?.id } }),
    ];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const wire = Buffer.concat(chunks).toString(),
        body = JSON.parse(wire);
      if (!body.stream) {
        // Deterministic fixture judges the decoded screenshot, not the file, order, or prompt.
        try {
          const encoded = body.messages
            .map((m: { content: unknown }) => String(m.content))
            .join('\n')
            .match(/<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/)?.[1];
          if (encoded) {
            const snapshot = parseGoalReviewInput(JSON.parse(encoded));
            if (snapshot.candidate) supervisorCalls++;
            // A capability load is a real tool call. The periodic reviewer may
            // see an intermediate window before the final submission.
            const content = JSON.stringify(
              !snapshot.candidate
                ? {
                    action: 'continue',
                    summary: '请提交核验结果。',
                    newAttempts: [],
                    completionAssessment: {
                      status: 'not_ready',
                      explanation: '尚未提交候选。',
                      missingEvidence: ['完成候选'],
                    },
                  }
                : {
                    action: 'completion_candidate',
                    candidateId: snapshot.candidate.id,
                    summary: '真实文件待宿主复核',
                    newAttempts: [],
                    completionAssessment: {
                      status: 'candidate',
                      explanation: '关键要求已有直接验证',
                      missingEvidence: [],
                    },
                  },
            );
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'supervisor',
                object: 'chat.completion',
                choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 120, completion_tokens: 50, total_tokens: 170 },
              }),
            );
            return;
          }
          const parts = body.messages.at(-1).content;
          const brief = JSON.parse(parts[0].text);
          assert.doesNotMatch(wire, /游戏制作的证据评审员|浅色文字可提高指标辨识度|#ffe47d/);
          const measurements = brief.visualReview.localObservations;
          assert.match(measurements, /a-1.*亮度/);
          assert.doesNotMatch(measurements, /baseline|candidate|index.html|output.html/);
          const ids: string[] = brief.evidence.map((x: { id: string }) => x.id);
          const contrasts = ids.map(
            (_, i) =>
              frameMetrics(Buffer.from(parts[2 + i * 2].image_url.url.split(',')[1], 'base64'))
                .contrast,
          );
          observations.push(contrasts);
          const bright = Math.max(...contrasts) > 10;
          if (ids.includes('b-1')) {
            assert.match(measurements, /b-1.*亮度/);
            for (const [i, id] of ids.entries()) {
              const row = measurements.split('\n').find((line: string) => line.startsWith(id));
              assert.ok(row?.includes('亮度标准差 ' + contrasts[i]), row);
            }
          }
          const findings = brief.visualReview.criteria.map((_: string, i: number) => ({
            index: i + 1,
            status: bright ? 'met' : 'gap',
            observation: bright ? '左上方数字主体清楚' : '左上方数字接近深蓝底色',
            ...(bright
              ? {}
              : {
                  hypothesis: '文字与底色亮度接近',
                  experiment: '增加前景亮度，再看左上数字可读性',
                }),
            evidenceIds: ids,
          }));
          const content = JSON.stringify({
            summary: bright ? '数字明亮' : '数字偏暗',
            unknowns: [],
            observations: ids.map((evidenceId, i) => ({
              evidenceId,
              text: '像素亮度标准差 ' + contrasts[i],
              confidence: 1,
            })),
            visualReview: {
              preferred: contrasts[1] > contrasts[0] ? 'b' : 'a',
              verdict: bright ? 'pass' : 'revise',
              findings,
            },
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'fixture-' + observations.length,
              model: body.model,
              choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 100, completion_tokens: 150, total_tokens: 250 },
            }),
          );
        } catch (e) {
          failures.push(String(e));
          res.writeHead(400);
          res.end('{}');
        }
        return;
      }
      const imagePolicy = wire.includes('逐条判断是否明确限制或重新允许向当前模型发送图片');
      if (!imagePolicy) requests.push(wire);
      const report = JSON.stringify(
        body.messages.filter((m: { role: string }) => m.role === 'system'),
      ).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
      const call = report || imagePolicy ? undefined : steps.shift()?.();
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'probe-' + requests.length,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              },
            ],
          }
        : {
            role: 'assistant',
            content: imagePolicy ? JSON.stringify({sendImages:'unspecified'}) : report
              ? JSON.stringify({ summary: '版面和文件已核对，请独立复核。' })
              : '已完成。',
          };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const final of [false, true])
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'fixture',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'fixture',
              choices: [
                {
                  index: 0,
                  delta: final ? {} : delta,
                  finish_reason: final ? (call ? 'tool_calls' : 'stop') : null,
                },
              ],
              ...(final
                ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } }
                : {}),
            }) +
            '\n\n',
        );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const api = await createApi({
      modelId: 'deepseek-v4-pro-ga-260813',
      contextWindowTokens: 258000,
      dataDir: dir,
      demo: true,
      arkKey: 'fixture',
      arkBase: base + '/api/v3',
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: dir,
      apiUrl: api.app.listeningOrigin,
      tickMs: 250,
    });
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      async function post<T>(
        url: string,
        payload: Record<string, unknown>,
        method: 'POST' | 'PATCH' = 'POST',
      ) {
        const response = await (url.startsWith('/api/') ? api : local).app.inject({
          method,
          url,
          payload,
          headers,
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json<T>();
      }
      await local.app.inject({ url: '/local/bootstrap', headers });
      for (const plugin of ['writer', 'perception'])
        await post('/api/plugins/' + plugin, { installed: true, enabled: true }, 'PATCH');
      const project = await post<Project>('/local/projects', { name: 'Visibility' });
      capture.args.path = join(project.root, 'index.html');
      const session = await post<Session>('/local/sessions', { projectId: project.id });
      const scope = { ownerId: login.user.id, sessionId: session.id, projectId: project.id };
      state = () => ({
        artifact: local.store
          .list<{ artifact: VisualArtifact }>('visual-artifact', scope.ownerId)
          .map((item) => item.artifact)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0],
        review: local.visualReviews.recent(scope)[0],
      });
      const url = '/local/sessions/' + session.id;
      const run = await post<Run>(url + '/runs', {
        prompt: '创建网页，写入 index.html ，让左上角的 48% 清晰可读，再做视觉评审并改进。',
        mode: 'ark',
        workMode: 'act',
      });
      const deadline = Date.now() + 95000;
      let current: Run,
        answered = false;
      do {
        await delay(60);
        const waiting = local.visualReviews
          .list(scope)
          .reviews.find((row) => row.waitingForPreference);
        if (waiting && !answered) {
          assert.equal(waiting.decision, 'candidate');
          assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html);
          const image = await local.app.inject({
            headers,
            url: url + '/visual-reviews/' + waiting.id + '/frames/candidate-1',
          });
          assert.equal(image.statusCode, 200);
          assert.ok(frameMetrics(image.rawPayload).contrast > 10);
          await post(url + '/visual-reviews/' + waiting.id + '/preference', {
            choice: 'candidate',
            scope: 'session',
            note: '亮色数字更清楚',
          });
          answered = true;
        }
        current = local.store.get<Run>('run', run.id, scope.ownerId)!;
      } while (current.status === 'running' && Date.now() < deadline);
      const debug = () =>
        JSON.stringify({
          status: current.status,
          error: current.error,
          failures,
          observations,
          tools: JSON.parse(requests[0] || '{}').tools?.map((t: any) => t.function.name),
          last: requests.map((req) => JSON.stringify(JSON.parse(req).messages.at(-1)).slice(-330)),
        });
      assert.equal(current.status, 'completed', debug());
      assert.equal(requests.length, 13, debug());
      assert.ok(answered, debug());
      assert.ok(requests[5].includes('视觉目标尚未核实'));
      assert.match(requests[3], /basicCheck/);
      assert.match(requests[4], /basicChecks/);
      assert.ok(requests[10].includes('视觉目标尚未核实'));
      assert.equal(
        await readFile(join(project.root, 'index.html'), 'utf8'),
        html.replace('#182031', '#ffe47d'),
      );
      assert.equal(observations.length, 3);
      assert.ok(observations[0][0] < 10 && observations[1].length === 2 && observations[2][0] > 10);
      const list = (
        await local.app.inject({ url: url + '/visual-reviews', headers })
      ).json<VisualReviewList>();
      assert.deepEqual(
        list.reviews.map((r) => r.decision),
        ['pass', 'candidate', 'revise'],
      );
      assert.ok(list.reviews[1].promoted);
      assert.equal(list.reviews[0].basicChecks?.baseline.passed, true);
      assert.equal(list.reviews[1].basicChecks?.candidate?.passed, true);
      assert.equal(list.preferences.length, 1);
      assert.equal(list.directVision, false);
      assert.ok(
        !JSON.parse(requests[0]).tools.some((t: any) => t.function.name === 'inspect_visual_frame'),
      );
      assert.ok(
        !JSON.parse(requests[0]).tools.some((t: any) =>
          ['plan_subagents', 'run_browser_playtest'].includes(t.function.name),
        ),
      );
      // A second, non-review Act tries to finish immediately after a write. The
      // host obtains feedback locally, then a vision model reads those same bytes.
      await post(
        '/api/model-selection',
        { mode: 'fixed', modelId: 'doubao-seed-evolving', revision: 0 },
        'PATCH',
      );
      const before = requests.length;
      steps.push(
        () => ({
          name: 'write_file',
          args: { path: 'card.html', content: html.replace('#182031', '#eaeaea') },
        }),
        () => undefined,
        visual,
        () => ({
          name: 'inspect_visual_frame',
          args: { artifactId: state().artifact?.id, frameId: state().artifact?.frames[0].id },
        }),
      );
      const card = await post<Run>(url + '/runs', {
        prompt: '创建网页，写入 card.html，展示本周进度。',
        mode: 'ark',
        workMode: 'act',
      });
      do {
        await delay(60);
        current = local.store.get<Run>('run', card.id, scope.ownerId)!;
      } while (current.status === 'running' && Date.now() < deadline);
      assert.equal(current.status, 'completed', debug());
      assert.equal(requests.length, before + 5, debug());
      assert.ok(requests[before + 2].includes('提交前已在本地采集实际输出'), debug());
      assert.ok(requests.at(-1)?.includes('data:image/jpeg;base64,'), debug());
      assert.equal(observations.length, 3);
      const updated = (
        await local.app.inject({ url: url + '/visual-reviews', headers })
      ).json<VisualReviewList>();
      assert.equal(updated.directVision, true);
      assert.equal(updated.available, true);
      const goalStart = requests.length;
      const submit = () => ({
        name: 'complete_goal',
        args: {
          report: {
            findings: '页面显示统计结果。',
            verification: '检查实际画面中 48% 的可读性。',
            limitations: '限当前视口。',
          },
          evidence: [{ kind: 'file', ref: join(project.root, 'output.html') }],
        },
      });
      steps.push(
        () => ({ name: 'load_capabilities', args: { groups: ['project', 'visual'] } }),
        () => ({
          name: 'write_file',
          args: { path: 'output.html', content: html.replace('#182031', '#f1f1f1') },
        }),
        submit,
        // Reuse the host's fresh capture from the failed submission.
        () => ({ name: 'review_visual_output', args: { artifactId: state().artifact?.id } }),
        submit,
      );
      const task = await post<Run>(url + '/runs', {
        prompt: '创建网页，写入 output.html，要求 48% 清晰，再做视觉验收。',
        mode: 'ark',
        workMode: 'goal',
        goalOptions: { evidencePolicy: 'artifact' },
      });
      const end = Date.now() + 25000;
      while (
        Date.now() < end &&
        !failures.length &&
        local.workflows.goal(scope.ownerId, session.id)?.status !== 'completed' &&
        requests.length < goalStart + 10
      )
        await delay(60);
      current = local.store.get<Run>('run', task.id, scope.ownerId)!;
      assert.equal(local.workflows.goal(scope.ownerId, session.id)?.status, 'completed', debug());
      assert.ok(requests[goalStart + 3].includes('提交前已在本地采集实际输出'), debug());
      assert.equal(supervisorCalls, 1);
      const verified = local.workflows.goal(scope.ownerId, session.id)?.evidence.find(file => file.visualReview);
      assert.equal(verified?.ref, join(project.root, 'output.html'));
      assert.equal(observations.length, 4);
      await post('/api/plugins/perception', { installed: true, enabled: false }, 'PATCH');
      assert.equal(
        (await local.app.inject({ url: url + '/visual-reviews', headers })).json<VisualReviewList>()
          .available,
        false,
      );
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      upstream.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
