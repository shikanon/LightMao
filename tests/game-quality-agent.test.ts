import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import {
  visualCriteria,
  type PerceptionJob,
  type ReferenceMedia,
} from '../packages/shared/perception.ts';
import type {
  AgentGoal,
  LocalBootstrap,
  PlaytestJob,
  Plugin,
  Project,
  Run,
  SessionView,
  Skill,
} from '../packages/shared/types.ts';
import {
  parseGoalReviewInput,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';
import type { TraceEvent } from '../packages/shared/trace.ts';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
type Body = {
  stream?: boolean;
  messages: { role: string; content: unknown }[];
  tools?: { function: { name: string } }[];
};
type Reply = { text: string } | { tool: [string, Record<string, unknown>] };
const textOf = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((part) => textOf(part?.text)).join('\n')
      : JSON.stringify(value);
const names = (body: Body) => (body.tools || []).map((tool) => tool.function.name);
async function sourceFiles(root: string, prefix = ''): Promise<{ path: string; sha256: string }[]> {
  const files: { path: string; sha256: string }[] = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? prefix + '/' + item.name : item.name;
    assert(!item.isSymbolicLink());
    if (item.isDirectory()) files.push(...(await sourceFiles(root, path)));
    else files.push({ path, sha256: sha(await readFile(join(root, path))) });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function fixture(
  fn: (f: {
    root: string;
    api: Awaited<ReturnType<typeof createApi>>;
    local: Awaited<ReturnType<typeof createLocalAgent>>;
    owner: string;
    headers: { authorization: string };
    project: Project;
    session: SessionView;
    main: Body[];
    reviews: GoalReviewInput[];
    visionCalls: () => number;
    respond: (reply: (body: Body, count: number) => Reply) => void;
    start: (payload: Record<string, unknown>) => Promise<Run>;
    until: (check: () => boolean, label: string) => Promise<void>;
    seed: (goal: AgentGoal) => Promise<{
      reference: ReferenceMedia;
      candidates: { text: string; play: PlaytestJob; job: PerceptionJob; assessmentId: string }[];
    }>;
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-quality-pi-')));
  const main: Body[] = [],
    reviews: GoalReviewInput[] = [],
    errors: string[] = [];
  let reply: (body: Body, count: number) => Reply = () => ({
    text: '本轮仅检查交接，不声明游戏完成。',
  });
  let score = 68,
    visionCount = 0;
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw) as Body;
      assert(request.url?.endsWith('/chat/completions'));
      const vision = body.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
      );
      if (vision) {
        visionCount++;
        assert.equal(body.stream, false);
        const result = {
          summary: 'RAW_SCORE_SUMMARY_NOT_MAIN_AUTHORITY',
          observations: [
            {
              evidenceId: 'actual-final',
              text: 'Local synthetic image fixture only.',
              confidence: 1,
            },
          ],
          unknowns: ['Fixture is not a real game quality assessment.'],
          scores: visualCriteria.map((c) => ({
            criterion: c.id,
            reason: 'The provided actual-final fixture is visible; no creative acceptance.',
            evidenceIds: ['actual-final'],
            band: 'recognizable',
            score,
          })),
        };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'local-vision-' + visionCount,
            model: 'local-unbilled-vision',
            choices: [
              {
                message: { role: 'assistant', content: JSON.stringify(result) },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }),
        );
        return;
      }
      if (body.stream === false) {
        assert(
          body.messages.some((m) => textOf(m.content).includes('LIGHTMAO_GOAL_SUPERVISOR_V1')),
        );
        const encoded = body.messages
          .map((m) => textOf(m.content))
          .join('\n')
          .match(/<review_snapshot untrusted="true">\s*([\s\S]*?)\s*<\/review_snapshot>/)?.[1];
        assert(encoded, 'the actual review request must carry its bounded snapshot wrapper');
        const input = parseGoalReviewInput(JSON.parse(encoded));
        reviews.push(input);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: 'local-quality-review',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    action: 'needs_user',
                    summary: '质量交接专项已观察，等待下一项测试选择。',
                    newAttempts: [],
                    question: '下一项专项是什么？',
                    completionAssessment: {
                      status: 'unknown',
                      explanation: '未验证游戏完成。',
                      missingEvidence: ['真实游戏产物验收'],
                    },
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
          }),
        );
        return;
      }
      assert.equal(body.stream, true);
      const report = body.messages.some(
        (m) =>
          m.role === 'system' && textOf(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      );
      const answer = report
        ? { text: JSON.stringify({ summary: '本轮仅核对质量交接，未写游戏，完成仍待原门槛。' }) }
        : (main.push(body), reply(body, main.length));
      const delta =
        'tool' in answer
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'quality-call-' + main.length,
                  type: 'function',
                  function: { name: answer.tool[0], arguments: JSON.stringify(answer.tool[1]) },
                },
              ],
            }
          : { role: 'assistant', content: answer.text };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish] of [
        [delta, null],
        [{}, 'tool' in answer ? 'tool_calls' : 'stop'],
      ] as const)
        response.write(
          'data: ' +
            JSON.stringify({
              id: 'local-quality-main',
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
      response.end(
        JSON.stringify({ error: 'Explicit local quality fixture rejected the request.' }),
      );
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const api = await createApi({
    dataDir: root,
    demo: true,
    arkKey: 'local-quality-fixture-not-a-real-key',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: root,
    apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    tickMs: 3600000,
  });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner: string = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const disabled = await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/collaboration',
      headers,
      payload: { enabled: false },
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    const bootstrap = (
      await local.app.inject({ url: '/local/bootstrap', headers })
    ).json<LocalBootstrap>();
    const project = bootstrap.projects[0];
    await writeFile(
      join(project.root, 'index.html'),
      '<!doctype html><title>Unmodified current fixture</title>',
    );
    const session = (
      await local.app.inject({
        method: 'POST',
        url: '/local/sessions',
        headers,
        payload: { projectId: project.id },
      })
    ).json<SessionView>();
    const until = async (check: () => boolean, label: string) => {
      const deadline = Date.now() + 18000;
      while (!check() && !errors.length && Date.now() < deadline) await delay(20);
      assert(
        check(),
        label +
          ': ' +
          JSON.stringify({
            errors,
            main: main.length,
            reviews: reviews.length,
            runs: local.store
              .list<Run>('run', owner)
              .map((r) => ({ id: r.id, status: r.status, error: r.error })),
          }),
      );
      assert.deepEqual(errors, []);
    };
    const start = async (payload: Record<string, unknown>) => {
      const response = await local.app.inject({
        method: 'POST',
        url: '/local/sessions/' + session.id + '/runs',
        headers,
        payload: { mode: 'ark', ...payload },
      });
      assert.equal(response.statusCode, 200, response.body);
      const run = response.json<Run>();
      await until(
        () => local.store.get<Run>('run', run.id, owner)?.status !== 'running',
        'Pi Main did not finish',
      );
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      return final;
    };
    const seed = async (goal: AgentGoal) => {
      const referencePng = encodePng({
        width: 1,
        height: 1,
        data: new Uint8Array([12, 34, 56, 255]),
      });
      const reference: ReferenceMedia = {
        id: randomUUID(),
        projectId: project.id,
        name: 'Reference synthetic video fixture',
        mime: 'video/mp4',
        bytes: 12,
        sha256: sha('synthetic reference video bytes'),
        createdAt: new Date(Date.now() - 60000).toISOString(),
        status: 'ready',
        durationSeconds: 2,
        width: 1,
        height: 1,
        hasAudio: false,
        frames: [
          { id: 'frame-0', seconds: 0, sha256: sha(referencePng), bytes: referencePng.length },
        ],
        audios: [],
      };
      local.store.put('reference-media', owner, { ...reference, ownerId: owner });
      const candidates = [];
      for (let index = 0; index < 3; index++) {
        const startedAt = new Date().toISOString();
        score = [68, 61, 55][index];
        const text = `// genuine historical fixture ${index}\nexport const hero = ${index};\n`,
          bytes = Buffer.from(text),
          previewId = randomUUID(),
          playtestId = randomUUID(),
          runId = randomUUID();
        const folder = join(root, 'playtests', owner, previewId);
        await mkdir(join(folder, 'project'), { recursive: true });
        await writeFile(join(folder, 'project/render.js'), bytes);
        const files = [{ path: 'render.js', bytes: bytes.length, sha256: sha(bytes) }],
          source = hash(files);
        const actual = encodePng({
          width: 1,
          height: 1,
          data: new Uint8Array([100 + index, 56, 78, 255]),
        });
        const endedAt = new Date().toISOString();
        const play: PlaytestJob = {
          id: playtestId,
          projectId: project.id,
          sessionId: session.id,
          runId,
          requestId: randomUUID(),
          status: 'passed',
          goal: 'GAME_SELF_REPORT_NOT_MAIN_AUTHORITY',
          startedAt,
          endedAt,
          previewId,
          sourceSha256: source,
          steps: 2,
          inputActions: 1,
          requestIds: [],
          screenshotSha256: sha(actual),
          finalCaptureSeconds: 1,
          captures: [],
          assertions: [{ field: 'phase', op: 'eq', value: 'won', observed: 'won', passed: true }],
        };
        await mkdir(join(root, 'playtests', owner, playtestId), { recursive: true });
        await writeFile(join(root, 'playtests', owner, playtestId, 'screenshot.png'), actual);
        local.store.put('run', owner, {
          id: runId,
          ownerId: owner,
          projectId: project.id,
          sessionId: session.id,
          goalId: goal.id,
          mode: 'ark',
          status: 'completed',
          startedAt: play.startedAt,
          endedAt,
          text: 'Historical fixture main-only.',
          prompt: 'Synthetic historical round.',
        });
        local.store.put('playtest', owner, play);
        local.store.put('game-preview', owner, {
          id: previewId,
          ownerId: owner,
          projectId: project.id,
          sessionId: session.id,
          runId,
          folder,
          sourceSha256: source,
          snapshot: {
            sha256: source,
            files,
            totalBytes: bytes.length,
            excluded: [],
            excludedCount: 0,
          },
          entry: 'index.html',
          url: 'http://127.0.0.1:1/expired',
          active: false,
          expiresAt: endedAt,
        });
        const imageProvenance = [
          { id: 'reference-frame-0', seconds: 0, bytes: referencePng },
          { id: 'actual-final', seconds: 1, bytes: actual },
        ].map((image) => ({
          id: image.id,
          seconds: image.seconds,
          version: 'perception-image-transport-v1',
          original: { sha256: sha(image.bytes), bytes: image.bytes.length, mime: 'image/png' },
          encoded: { sha256: sha(image.bytes), bytes: image.bytes.length, mime: 'image/png' },
          method: 'original',
          alpha: 'unchanged',
        }));
        const assessmentId =
          'visual:game-visual-v3:' + sha(reference.sha256 + ':' + source + ':' + playtestId);
        const submitted = await api.app.inject({
          method: 'POST',
          url: '/api/perception',
          headers,
          payload: {
            requestId: assessmentId,
            projectId: project.id,
            sessionId: session.id,
            runId,
            purpose: 'score',
            question: 'Explicit local synthetic fixture; preserve all four actual score criteria.',
            sourceVersion: source,
            referenceVersion: reference.sha256,
            frames: [
              {
                id: 'reference-frame-0',
                seconds: 0,
                mime: 'image/png',
                data: referencePng.toString('base64'),
              },
              {
                id: 'actual-final',
                seconds: 1,
                mime: 'image/png',
                data: actual.toString('base64'),
              },
            ],
          },
        });
        assert.equal(submitted.statusCode, 202, submitted.body);
        const jobId = submitted.json<PerceptionJob>().id;
        let job: PerceptionJob = submitted.json();
        const deadline = Date.now() + 8000;
        while (['queued', 'running'].includes(job.status) && Date.now() < deadline) {
          await delay(10);
          const result = await api.app.inject({ url: '/api/perception/' + jobId, headers });
          assert.equal(result.statusCode, 200, result.body);
          job = result.json();
        }
        assert.equal(job.status, 'completed', JSON.stringify(job));
        assert.equal(job.visualScore, score);
        assert.equal(job.result!.scores!.length, 4);
        const originalOutput = api.store.get<{ text: string }>('perception-output', job.id, owner);
        const responseReceipt = api.store.get<{
          httpStatus: number;
          finishReason: string;
          transportOutcome: string;
          rawOutput: { sha256: string };
        }>('perception-response', job.id, owner);
        assert(originalOutput && responseReceipt);
        assert.equal(sha(originalOutput.text), job.outputSha256);
        assert.equal(responseReceipt.rawOutput.sha256, job.outputSha256);
        assert.equal(responseReceipt.httpStatus, 200);
        assert.equal(responseReceipt.finishReason, 'stop');
        assert.equal(responseReceipt.transportOutcome, 'received');
        const assessment = {
          id: assessmentId,
          projectId: project.id,
          jobId: job.id,
          referenceId: reference.id,
          playtestId,
          sourceSha256: source,
          referenceSha256: reference.sha256,
          coverage: imageProvenance.map(({ id, seconds }) => ({ id, seconds })),
          imageProvenance,
          samplingVersion: 'game-visual-v3',
          createdAt: endedAt,
        };
        local.store.put('visual-assessment', owner, assessment);
        local.store.put('visual-assessment-intent', owner, {
          id: assessmentId,
          sessionId: session.id,
          coverage: assessment.coverage,
          imageProvenance,
        });
        candidates.push({ text, play, job, assessmentId });
      }
      return { reference, candidates };
    };
    await fn({
      root,
      api,
      local,
      owner,
      headers,
      project,
      session,
      main,
      reviews,
      visionCalls: () => visionCount,
      respond: (fn) => {
        reply = fn;
      },
      start,
      until,
      seed,
    });
    assert.deepEqual(errors, []);
  } finally {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

test('actual Main receives current missing-slot handoff and the coverage tool without generated jobs', { timeout: 45000 },
  async () => fixture(async (f) => {
    for (const id of ['image-generation', 'audio-generation', 'video-generation']) {
      const disabled = await f.api.app.inject({
        method: 'PATCH', url: '/api/plugins/' + id, headers: f.headers, payload: { enabled: false },
      });
      assert.equal(disabled.statusCode, 200, disabled.body);
    }
    const objective = '开发完整可玩的浏览器游戏，持续打磨玩法、画面和角色。';
    const goal = f.local.workflows.create(f.owner, f.session.id, f.project.id, objective, 'ark', {
      evidencePolicy: 'playtest',
    });
    await mkdir(join(f.project.root, 'docs'), { recursive: true });
    await writeFile(join(f.project.root, 'docs/game-contract.json'), JSON.stringify({
      version: 1, observedFacts: [], unknowns: ['Synthetic fixture, not reference fidelity'],
      modules: { main: { path: 'index.html', owner: 'main' } }, entry: 'index.html',
      assets: { slots: [{ slot: 'hero_hood', path: 'assets/hero-hood.png', required: true }] },
    }));
    const before = await sourceFiles(f.project.root);
    f.respond((body, count) => {
      const wire = body.messages.filter((message) => message.role === 'system')
        .map((message) => textOf(message.content)).join('\n');
      assert(wire.includes('game-asset-coverage-v1'), 'coverage must reach the actual Main request');
      assert(wire.includes('hero_hood'));
      assert(wire.includes('assets/hero-hood.png'));
      assert(names(body).includes('list_game_asset_slots'));
      assert(!names(body).includes('get_media_job'), 'coverage works independently of generation-history tools');
      if (count === 1) return { tool: ['list_game_asset_slots', { view: 'coverage' }] };
      assert(body.messages.some((message) => message.role === 'tool' &&
        textOf(message.content).includes('missingRequired')));
      return { text: '合同槽位仍缺文件；保留下一步素材核验工作，不声明还原完成。' };
    });
    const run = await f.start({ prompt: '继续', workMode: 'goal' });
    assert.equal(f.main.length, 2);
    const trace = f.local.traces.events(f.owner, run.id);
    assert.equal(trace.integrity, true);
    assert(trace.events.some((event: TraceEvent) => event.kind === 'goal.asset_coverage.observed'));
    assert.deepEqual(await sourceFiles(f.project.root), before);
    assert.equal(f.visionCalls(), 0);
    assert.equal(f.local.workflows.goal(f.owner, f.session.id)?.contractHash, goal.contractHash);
    assert.equal(f.local.workflows.goal(f.owner, f.session.id)?.completion, undefined);
  }));

test(
  'asset-only Goal receives media handoff on the actual Pi request without widening the deliverable to a whole game',
  { timeout: 45000 },
  async () =>
    fixture(async (f) => {
      const objective =
        '根据这段游戏视频，制作与原片一致的一名主角和攻击动画，先展示素材效果并与原视频对比。';
      const goal = f.local.workflows.create(f.owner, f.session.id, f.project.id, objective, 'ark', {
        evidencePolicy: 'artifact',
      });
      const before = await sourceFiles(f.project.root);
      f.respond((body) => {
        const wire = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n');
        assert(wire.includes('媒体交接索引'));
        assert(wire.includes('qaIssueCounts'));
        assert(wire.includes('旧manifest可能只有逐帧QA'));
        assert(wire.includes('art-production'));
        assert(wire.includes('"phase":"art-production"'));
        return { text: '仅核对素材交接，未制作或验收整款游戏。' };
      });
      const run = await f.start({ prompt: '继续', workMode: 'goal' });
      assert.equal(f.main.length, 1);
      const trace = f.local.traces.events(f.owner, run.id);
      assert.equal(trace.integrity, true);
      assert(trace.events.some((e: TraceEvent) => e.kind === 'goal.media_inventory.observed'));
      assert.equal(f.local.workflows.goal(f.owner, f.session.id)?.objective, objective);
      assert.equal(f.local.workflows.goal(f.owner, f.session.id)?.contractHash, goal.contractHash);
      assert.deepEqual(await sourceFiles(f.project.root), before);
      assert.equal(f.visionCalls(), 0);
    }),
);

test(
  'real HTTP Pi Main backfills historical score receipts and keeps one orchestration skill with traceable diagnoses',
  { timeout: 45000 },
  async () =>
    fixture(async (f) => {
      const objective = '按这个视频复刻一个可玩的游戏。';
      let goal = f.local.workflows.create(f.owner, f.session.id, f.project.id, objective, 'ark', {
        evidencePolicy: 'playtest',
        visualMinScore: 85,
      });
      goal = f.local.workflows.enableSupervision(f.owner, f.session.id, { maxOutputTokens: 2048 });
      const contracts = f.local.store
        .list<{ id: string; goalId: string }>('goal-contract', f.owner)
        .filter((record) => record.goalId === goal.id);
      assert.equal(contracts.length, 1);
      const seeded = await f.seed(goal);
      const sourceBefore = await sourceFiles(f.project.root),
        originalAssessments = f.local.store.list('visual-assessment', f.owner),
        originalJobs = f.api.store.list('perception-job', f.owner);
      assert.equal(f.visionCalls(), 3);
      assert.equal(f.local.store.list('goal-quality-attempt', f.owner).length, 0);
      const skills = f.api.store.list<Skill>('skill', f.owner),
        art = skills.find((s) => s.slug === 'game-art-production')!,
        orchestration = skills.find((s) => s.slug === 'game-development-orchestration')!;
      assert(art && orchestration);
      f.respond((body) => {
        const wire = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n');
        assert(wire.includes('game-quality-handoff-v2'));
        assert(wire.includes('"signal":"change_strategy"'));
        assert(wire.includes('"lowScoreDistinctSources":3'));
        assert(wire.includes('"currentRelation":"historical_only"'));
        assert(wire.includes('"mainResponsibility":"orchestration"'));
        assert(wire.includes('phase-alignment'));
        assert(wire.includes('attested-data'));
        const latest = seeded.candidates.at(-1)!.job,
          reason = latest.result!.scores![0].reason,
          actual = latest.inputManifest.find((frame) => frame.id.startsWith('actual-'))!;
        assert(
          wire.includes(JSON.stringify(reason)),
          'Verified criterion prose reaches the actual Main wire',
        );
        assert(wire.includes('"reasonSha256":' + JSON.stringify(sha(reason))));
        assert(wire.includes('"id":' + JSON.stringify(actual.id)));
        assert(wire.includes('"sha256":' + JSON.stringify(actual.sha256)));
        assert(wire.includes('"phasePairing":"not_established_by_frame_metadata"'));
        assert.equal(
          wire.split(JSON.stringify(orchestration.content)).length - 1,
          1,
          'only the exact current Main orchestration skill body is injected',
        );
        assert(
          !wire.includes(JSON.stringify(art.content)),
          'Main is not replaced by a restricted child art role or stacked role bodies',
        );
        assert(!wire.includes('RAW_SCORE_SUMMARY_NOT_MAIN_AUTHORITY'));
        assert(!wire.includes('GAME_SELF_REPORT_NOT_MAIN_AUTHORITY'));
        assert(names(body).includes('read_game_version'));
        assert(
          !names(body).includes('delegate_subagent'),
          'collaboration is intentionally disabled only for fixture isolation',
        );
        return {
          text: '质量轨迹已显示三份低分历史实现。下一步需按美术职责取得真实素材；本轮不写游戏，不宣布完成。',
        };
      });
      // The public endpoint resumes the actual persistent simple-sentence Goal;
      // private supervisor-only goalId parameters are deliberately not used.
      const run = await f.start({
        prompt: '继续',
        workMode: 'goal',
        referenceIds: [seeded.reference.id],
      });
      await f.local.tick();
      await f.until(
        () => f.reviews.length > 0,
        'Main-only supervisor did not receive its actual request',
      );
      assert.equal(f.main.length, 1);
      assert.equal(
        f.visionCalls(),
        3,
        'independent historical reconciliation performs GETs, never fresh model scoring',
      );
      const attempts = f.local.store.list<{ evidence: { sourceSha256: string; score: number } }>(
        'goal-quality-attempt',
        f.owner,
      );
      assert.equal(attempts.length, 3);
      assert.deepEqual(
        new Set(attempts.map((a) => a.evidence.sourceSha256)),
        new Set(seeded.candidates.map((c) => c.play.sourceSha256)),
      );
      assert.deepEqual(attempts.map((a) => a.evidence.score).sort(), [55, 61, 68]);
      assert.deepEqual(
        f.local.store
          .list<{ goalId: string }>('goal-contract', f.owner)
          .filter((record) => record.goalId === goal.id),
        contracts,
      );
      assert.equal(f.local.workflows.goal(f.owner, f.session.id)!.contractHash, goal.contractHash);
      assert.equal(f.local.workflows.goal(f.owner, f.session.id)!.objective, objective);
      assert.deepEqual(await sourceFiles(f.project.root), sourceBefore);
      assert.deepEqual(f.local.store.list('visual-assessment', f.owner), originalAssessments);
      assert.deepEqual(f.api.store.list('perception-job', f.owner), originalJobs);

      assert.equal(f.local.collaboration.tasks(f.owner, f.session.id).length, 0);
      const review = f.reviews[0];
      assert.equal(review.contract.goalId, goal.id);
      assert.equal(review.contract.contractHash, goal.contractHash);
      assert(review.conversation.every((m) => ['user', 'assistant'].includes(m.role)));
      assert(!JSON.stringify(review).includes('RAW_SCORE_SUMMARY_NOT_MAIN_AUTHORITY'));
      assert(!JSON.stringify(review).includes('GAME_SELF_REPORT_NOT_MAIN_AUTHORITY'));
      assert(
        !JSON.stringify(review).includes(art.content),
        'the supervisor does not inherit the Main tool/skill context',
      );
      assert(!Object.hasOwn(review, 'children'));
      assert(!Object.hasOwn(review, 'tools'));
      const trace = f.local.traces.events(f.owner, run.id);
      assert.equal(trace.integrity, true);
      const observed = trace.events.find(
        (event: TraceEvent) => event.kind === 'goal.quality.observed',
      );
      assert(observed, 'routing must have a genuine Trace receipt');
      assert(
        trace.events.some((event: TraceEvent) => event.kind === 'goal.media_inventory.observed'),
        'material inventory is read before choosing the one phase skill, without requiring an already activated body',
      );
      assert.equal(
        trace.events.filter((event: TraceEvent) => event.kind === 'skill.activated').length,
        1,
        'the actual selected phase has one activation receipt including the default phase',
      );
    }),
);

test(
  'real Pi read-only Plan reads original historical source; disabled workspace neither declares nor executes the same tool',
  { timeout: 45000 },
  async () =>
    fixture(async (f) => {
      const goal = f.local.workflows.create(
        f.owner,
        f.session.id,
        f.project.id,
        '复刻参考游戏。',
        'ark',
        { evidencePolicy: 'playtest', visualMinScore: 85 },
      );
      const seeded = await f.seed(goal);
      f.local.workflows.control(f.owner, f.session.id, 'pause', goal.revision);
      f.local.store.put('project', f.owner, { ...f.project, access: 'read' });
      const before = await sourceFiles(f.project.root);
      let calls = 0;
      const original = f.local.playtests.readHistoricalSource.bind(f.local.playtests);
      f.local.playtests.readHistoricalSource = async (...args) => {
        calls++;
        return original(...args);
      };
      let baseline = f.main.length;
      f.respond((body, count) => {
        assert(names(body).includes('read_game_version'));
        assert(!names(body).includes('write_file'));
        assert(!names(body).includes('edit_file'));
        if (count === baseline + 1)
          return {
            tool: [
              'read_game_version',
              { playtestId: seeded.candidates[0].play.id, path: 'render.js', limit: 4000 },
            ],
          };
        assert(
          body.messages.some(
            (m) =>
              m.role === 'tool' &&
              textOf(m.content).includes(seeded.candidates[0].play.sourceSha256),
          ),
        );
        return { text: '已回读原始历史实现，仅供比较。计划等待确认，不修改工程。' };
      });
      await f.start({ prompt: '回读历史源码后给我比较计划。', workMode: 'plan' });
      assert.equal(calls, 1);
      const disabled = await f.api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/workspace',
        headers: f.headers,
        payload: { enabled: false },
      });
      assert.equal(disabled.statusCode, 200, disabled.body);
      baseline = f.main.length;
      f.respond((body, count) => {
        assert(!names(body).includes('read_game_version'));
        if (count === baseline + 1)
          return {
            tool: [
              'read_game_version',
              { playtestId: seeded.candidates[0].play.id, path: 'render.js' },
            ],
          };
        return { text: '工作区插件已禁用，未执行历史源码读取。' };
      });
      const blocked = await f.start({ prompt: '确认当前插件边界。', workMode: 'plan' });
      assert.equal(calls, 1, 'a model-invented call cannot bypass the disabled plugin');
      assert.equal(blocked.toolErrorCount, 1);
      assert.deepEqual(await sourceFiles(f.project.root), before);
      assert.equal(f.local.store.get<Project>('project', f.project.id, f.owner)!.access, 'read');
      assert.equal(f.visionCalls(), 3);
    }),
);

test('HTTP workspace history-tool upgrade is once-only and preserves disabled/custom/deleted selections', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-quality-upgrade-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json(),
      owner: string = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const id = owner + ':workspace',
      marker = owner + ':workspace-game-version-v1';
    const original = {
      ...api.store.get<Plugin & { catalogId: string }>('plugin', id, owner)!,
      tools: ['custom_reader', 'read_file', 'list_files', 'search_project'],
      installed: true,
      enabled: false,
      name: 'User workspace label',
      revision: 17,
      custom: { keep: 'USER_CONFIGURATION' },
    };
    api.store.put('permissions', owner, { id: owner, mode: 'custom', revision: 7 });
    api.store.put('plugin', owner, original);
    api.store.remove('plugin-upgrade', marker, owner);
    const foreign = { ...original, id: 'foreign:workspace' };
    api.store.put('plugin', 'foreign', foreign);
    const read = () => api.app.inject({ url: '/api/bootstrap', headers });
    const first = await read();
    assert.equal(first.statusCode, 200, first.body);
    const upgraded = api.store.get<typeof original>('plugin', id, owner)!;
    assert.deepEqual(upgraded, { ...original, tools: [...original.tools, 'read_game_version'] });
    const receipt = api.store.get('plugin-upgrade', marker, owner);
    assert(receipt);
    assert.equal(first.json().plugins.find((p: Plugin) => p.id === 'workspace').enabled, false);
    assert.deepEqual(api.store.get('plugin', foreign.id, 'foreign'), foreign);
    await read();
    assert.deepEqual(api.store.get('plugin', id, owner), upgraded);
    assert.deepEqual(api.store.get('plugin-upgrade', marker, owner), receipt);
    const removed = { ...upgraded, tools: original.tools };
    api.store.put('plugin', owner, removed);
    await read();
    assert.deepEqual(api.store.get('plugin', id, owner), removed);
    api.store.remove('plugin', id, owner);
    await read();
    assert.equal(api.store.get('plugin', id, owner), undefined);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  'completed score diagnostics reach the actual Main despite an unrelated original unknown generation, preserving its raw status and fees',
  { timeout: 30000 },
  async () =>
    fixture(async (f) => {
      const goal = f.local.workflows.create(
        f.owner,
        f.session.id,
        f.project.id,
        '复刻这个视频中的可玩游戏，并保留未核验状态。',
        'ark',
        { evidencePolicy: 'playtest', visualMinScore: 85 },
      );
      const seeded = await f.seed(goal);
      const oldRun: Run = {
        id: randomUUID(),
        projectId: f.project.id,
        sessionId: f.session.id,
        goalId: goal.id,
        workMode: 'goal',
        mode: 'ark',
        status: 'completed',
        prompt: 'Old local fixture only',
        text: '',
        startedAt: new Date(Date.now() - 20000).toISOString(),
        endedAt: new Date(Date.now() - 10000).toISOString(),
      };
      f.local.store.put('run', f.owner, oldRun);
      const unrelatedUnknown = {
        id: randomUUID(),
        projectId: f.project.id,
        sessionId: f.session.id,
        runId: oldRun.id,
        requestId: oldRun.id + ':unresolved-fixture',
        kind: 'image',
        name: 'Original unresolved synthetic receipt',
        model: 'local-unbilled-fixture',
        status: 'unknown',
        createdAt: oldRun.startedAt,
        updatedAt: oldRun.endedAt,
      };
      f.api.store.put('generation', f.owner, unrelatedUnknown);
      const unknownOriginal = f.api.store.get('generation', unrelatedUnknown.id, f.owner);

      const sourceBefore = await sourceFiles(f.project.root);
      f.respond((body) => {
        const wire = body.messages
          .filter((m) => m.role === 'system')
          .map((m) => textOf(m.content))
          .join('\n');
        assert(
          wire.includes('game-quality-handoff-v2'),
          'the old unknown must not hide completed diagnostic evidence',
        );
        assert(wire.includes('"lowScoreDistinctSources":3'));
        assert(wire.includes('"currentRelation":"historical_only"'));
        return {
          text: '三份历史评分仍是历史诊断，原未知任务保持未知；本轮没有新素材或当前评分，不宣称完成。',
        };
      });
      await f.start({ prompt: '继续', workMode: 'goal', referenceIds: [seeded.reference.id] });
      assert.equal(f.main.length, 1);
      assert.equal(f.visionCalls(), 3, 'diagnostic reconciliation performs no fresh scoring');
      assert.equal(f.local.store.list('goal-quality-attempt', f.owner).length, 3);
      assert.deepEqual(
        f.api.store.get('generation', unrelatedUnknown.id, f.owner),
        unknownOriginal,
      );
      assert.deepEqual(await sourceFiles(f.project.root), sourceBefore);
      assert.notEqual(f.local.workflows.goal(f.owner, f.session.id)!.status, 'completed');
    }),
);
