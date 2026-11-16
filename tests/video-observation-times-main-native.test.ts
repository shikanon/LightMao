import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const files = {
  'main.gd': `extends Node2D
var active := false
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
\t\tactive = true
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.RED if active else Color.BLUE)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MainVideoTimingProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};

test('ordinary supervised Main consumes original and native paired video observation cursors through API Pi and SSE',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-video-times-main-')));
    let api: Awaited<ReturnType<typeof createApi>> | undefined, local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    const requests: any[] = [], perceptions: any[] = [], decisions: any[] = [], cursorReads: any[] = [];
    const runs: Run[] = [], reviews: any[] = [], errors: string[] = [];
    let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
    let owner = '', session = '', contractHash = '', sourceSha = '', project: any, reference: any, passed = false;
    let phase: 'baseline' | 'submission' | 'readback' = 'baseline', turn = 0, loaded = false;
    let readKind = 0, cursor = 0, awaitingPage = false, readbackComplete = false;
    const objective = '检查已有视频观测到原始帧的只读定位，整款游戏复刻仍未验证。';
    const referenceWindow = { startSeconds: .3, durationSeconds: .2, fps: 4 };
    const actualWindow = { startSeconds: .3, durationSeconds: .2, fps: 5 };
    const sources = await Promise.all([
      'apps/agent/video-observation-times.ts', 'apps/agent/video-evidence.ts', 'apps/agent/video-observation.ts',
      'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts', 'apps/agent/playtests.ts',
      'apps/agent/tool-context.ts', 'apps/agent/godot-audiovisual-timeline.ts',
      'apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/goal-observer.ts', 'apps/agent/long-horizon.ts',
      'apps/agent/video-frame-coverage.ts', 'apps/agent/video-observation-investigation.ts',
      'packages/shared/long-horizon.ts',
      'packages/shared/game-development-skills.ts', 'tests/video-observation-times-main-native.test.ts',
      'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(path)) })));
    const latestPage = (body: any) => {
      for (const message of [...body.messages].reverse()) {
        if (message.role !== 'tool' || typeof message.content !== 'string') continue;
        try {
          const start = message.content.indexOf('{');
          if (start < 0) continue;
          const page = JSON.parse(message.content.slice(start, message.content.lastIndexOf('}') + 1));
          if (page.version !== 'video-observation-times-v1') continue;
          assert.equal(page.status, 'mapped'); assert(page.rows.length > 0);
          assert.equal(page.offset, cursor);
          assert.equal(page.nextOffset, cursor + page.rows.length < page.total ? cursor + page.rows.length : null);
          cursorReads.push({ readKind, sourceRequestSha256: sha(JSON.stringify(body)), page });
          return page;
        } catch (e) { if (e instanceof SyntaxError) continue; throw e; }
      }
      throw Error('Ordinary Main received no video observation frame rows');
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        const captured: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
        if (req.url === '/api/v1/systemone') {
          decisions.push(captured);
          const operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
          captured.reply = JSON.stringify({ requestId: 'unbilled-video-timing-main', model: 'local-unbilled-protocol',
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
            })) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(captured.reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        const promptPart = Array.isArray(body.messages[1]?.content)
          ? body.messages[1].content.find((p: any) => p.type === 'text') : undefined;
        const prompt = promptPart && JSON.parse(promptPart.text);
        if (prompt?.evidence) {
          perceptions.push(captured);
          captured.reply = JSON.stringify({ id: 'unbilled-video-timing-main-' + perceptions.length, model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Explicit local protocol fixture; no real model fidelity claim',
              observations: prompt.evidence.map((clip: any) => ({ evidenceId: clip.id, confidence: .5,
                text: 'Full selected interval; event identity and model time precision unknown',
                timeBasis: 'clip-relative', startSeconds: 0, endSeconds: clip.durationSeconds })),
              unknowns: ['Full playable game, visual fidelity, continuous same action and audio synchronization unverified'],
            }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          res.writeHead(200, { 'content-type': 'application/json' }).end(captured.reply); return;
        }
        requests.push(captured);
        const text = JSON.stringify(body.messages), names = body.tools?.map((t: any) => t.function.name) || [];
        let call: { name: string; args: object } | undefined;
        let content = '已有观测的原帧定位完成本地协议核验；真实模型质量与完整游戏复刻仍未验证。';
        if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) content = JSON.stringify({ summary: content });
        else if (phase !== 'baseline' && names.length === 1 && names[0] === 'update_plan') {
          call = { name: 'update_plan', args: { objective, contractHash, steps: [
            { id: 'native', text: '继续已有视频观测的原片和实际影片只读定位',
              acceptance: '原帧及传输谱系；完整复刻保持未验证', status: 'in_progress' },
          ] } };
        } else if (phase !== 'baseline' && !names.includes('inspect_playtest_capture') && !loaded) {
          loaded = true; call = { name: 'load_capabilities', args: { groups: ['perception'] } };
        } else if (phase === 'baseline') switch (turn++) {
          case 0: call = { name: 'inspect_godot_integration', args: {} }; break;
          case 1:
            sourceSha = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
            call = { name: 'update_plan', args: { objective, contractHash, steps: [
              { id: 'native', text: '记录实际原生按键影片并只读消费原观测',
                acceptance: '原AVI与原片逐帧谱系', status: 'in_progress' },
            ] } }; break;
          case 2: call = { name: 'run_godot', args: { action: 'run', frames: 2,
            timeoutSeconds: 30, expectedSourceSha256: sourceSha } }; break;
          case 3: call = { name: 'run_godot_playtest', args: { expectedSourceSha256: sourceSha,
            goal: 'Press Space then wait one engine second', visible: true, viewport: { width: 320, height: 240 },
            maxSteps: 3, maxDurationSeconds: 30, stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
            assertions: [{ field: 'active', op: 'eq', value: true }] } }; break;
          case 4: break;
          default: throw Error('Unexpected Main baseline turn');
        } else {
          const play = local!.store.list<any>('playtest', owner)[0]; assert(play);
          if (phase === 'submission') switch (turn++) {
            case 0: call = { name: 'analyze_reference', args: {
              referenceId: reference.id, purpose: 'vision', videoWindow: referenceWindow } }; break;
            case 1: call = { name: 'inspect_playtest_capture', args: { playtestId: play.id,
              captureKind: 'video', videoClipId: 'native-video', videoWindow: actualWindow,
              referenceVideo: { referenceId: reference.id, window: referenceWindow } } }; break;
            case 2: case 3: {
              const intent = local!.store.list<any>('video-observation-intent', owner)
                .find(i => i.mode === (turn === 3 ? 'reference' : 'playtest')); assert(intent?.jobId);
              call = { name: 'get_perception_result', args: { jobId: intent.jobId, waitSeconds: 25 } }; break;
            }
            case 4: break;
            default: throw Error('Unexpected Main submission turn');
          } else {
            if (awaitingPage) {
              const page = latestPage(body); awaitingPage = false;
              if (page.nextOffset === null) { readKind++; cursor = 0; } else cursor = page.nextOffset;
            }
            if (readKind >= 3) readbackComplete = true;
            else {
              const intent = local!.store.list<any>('video-observation-intent', owner)
                .find(i => i.mode === (readKind === 0 ? 'reference' : 'playtest')); assert(intent?.jobId);
              const selection = { jobId: intent.jobId, observationIndex: readKind === 2 ? 1 : 0 };
              call = readKind === 0 ? { name: 'list_references', args: { referenceId: reference.id,
                view: 'video_observation', videoObservation: selection, offset: cursor, limit: 16 } }
                : { name: 'inspect_playtest_capture', args: { playtestId: play.id,
                  captureKind: 'audiovisual', videoClipId: 'native-video', timelineView: 'video',
                  videoObservation: selection, offset: cursor, limit: 32 } };
              awaitingPage = true; turn++;
            }
          }
        }
        if (call) assert(names.includes(call.name), `${call.name}: ${names}`);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'video-times-main-' + requests.length,
          type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content };
        const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-video-times-main', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        captured.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply);
      } catch (e) { errors.push(String(e)); res.writeHead(500).end('local video timing fixture rejected'); }
    });
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-video-times-main',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
      gatewayRequests = captureNativeGatewayBodies(api.app);
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin,
        godotPath: godot, tickMs: 3600000 });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      const good = async (url: string, payload?: object) => {
        const response = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(response.statusCode, 200, response.body); return response.json();
      };
      await good('/local/bootstrap');
      project = await good('/local/projects', { name: 'Main video PTS diagnostic', engine: 'Godot' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await local.engines.prepare(owner, project.id); await local.engines.confirm(owner, project.id, grant.grantId);
      const executor = new IsolatedExecutor(join(root, 'generator'));
      try {
        assert((await executor.ready()).available);
        const binary = await detectFfmpeg(); assert(binary);
        await runMediaProcess(executor, binary, root, ['-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=30:duration=2',
          '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-use_editlist', '0', 'reference.mp4'],
        undefined, 30000);
      } finally { await executor.close(); }
      reference = await local.references.upload(owner, project.id, 'reference.mp4', 'video/mp4',
        Readable.from(await readFile(join(root, 'reference.mp4'))));
      const readyBy = Date.now() + 30000;
      while (local.references.get(owner, reference.id).status === 'preparing' && Date.now() < readyBy) await delay(20);
      reference = local.references.get(owner, reference.id); assert.equal(reference.status, 'ready');
      session = (await good('/local/sessions', { projectId: project.id })).id;
      const goal = local.workflows.create(owner, session, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
      contractHash = goal.contractHash!; local.workflows.enableSupervision(owner, session);
      local.workflows.plan(owner, session, project.id, { objective, contractHash, steps: [
        { id: 'inspect', text: '检查原生工程与已选原片', acceptance: '原源码和普通工具入口', status: 'in_progress' },
      ] });
      const run = async () => {
        const started = await good(`/local/sessions/${session}/runs`, {
          mode: 'ark', workMode: 'goal', prompt: '继续', referenceIds: [reference.id] });
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && local!.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length)
          await delay(20);
        const ended = local!.store.get<Run>('run', started.id, owner)!; runs.push(ended);
        assert.deepEqual(errors, []); assert.equal(ended.status, 'completed', JSON.stringify(ended));
      };
      const settle = () => {
        const current = local!.workflows.goal(owner, session)!;
        const review = local!.workflows.startReview(owner, session, current.revision).intent;
        reviews.push(review); local!.workflows.recordReview(owner, session, review.id, {
          action: 'continue', summary: '继续本地协议只读定位；完整游戏复刻没有验收证据' });
      };
      const finishPhase = async (done: () => boolean) => {
        do { await run(); if (done()) break;
          assert(runs.length < 16); settle(); loaded = false;
        } while (true);
      };
      await finishPhase(() => turn >= 5);
      const play = local.store.list<any>('playtest', owner)[0]; assert.equal(play.status, 'passed');
      settle(); phase = 'submission'; turn = 0; loaded = false; await finishPhase(() => turn >= 5);
      assert.equal(perceptions.length, 2);
      settle(); phase = 'readback'; turn = 0; loaded = false; await finishPhase(() => readbackComplete);
      assert.equal(perceptions.length, 2, 'Readback cannot resubmit video jobs');
      assert(cursorReads.some(r => r.page.contextOmittedRows > 0), 'Main must follow a truncated context page');
      for (const kind of [0, 1, 2]) {
        const pages = cursorReads.filter(r => r.readKind === kind); assert(pages.length > 1);
        const rows = pages.flatMap(p => p.page.rows);
        assert.equal(rows.length, pages[0].page.total);
        rows.forEach((r, i) => assert.equal(r.index, i));
        assert.equal(pages.at(-1).page.nextOffset, null);
      }
      assert.equal(decisions.length, 2); assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(api.store.list('perception-job', owner).length, 2);
      assert.deepEqual(api.store.list('generation', owner), []); assert.deepEqual(local.store.list('subagent-task', owner), []);
      assert.notEqual(local.workflows.goal(owner, session)?.status, 'completed');
      const runtime = local.workflows.goal(owner, session)?.runtime;
      assert(runtime?.videoReadCoverage?.length === 2);
      assert.equal(runtime.videoReadCoverage.reduce((n, c) => n + c.frameSeconds.length, 0), 18);
      assert.equal(runtime.lastProgressCheckpointId,
        local.store.list<any>('goal-checkpoint', owner).find(c => c.input.operation?.name === 'run_godot_playtest')?.id,
      'Read coverage cannot manufacture core task progress');
      for (const s of sources) assert.equal(sha(await readFile(s.path)), s.sha256);
      for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(project.root, path), 'utf8'), text);
      passed = true;
    } finally {
      const evidence = { protocol: 'video-observation-times-main-v1', root, owner, session, contractHash,
        project, reference, files, referenceWindow, actualWindow, requests, gatewayRequests, perceptions, decisions,
        cursorReads, runs, reviews, errors, sources,
        sourcesAfter: await Promise.all(sources.map(async s => ({ ...s, sha256: sha(await readFile(s.path)) }))),
        plays: local?.store.list('playtest', owner), goal: local?.workflows.goal(owner, session),
        paidCalls: 0, semanticSynchronization: 'unverified', fullGoalComplete: false, passed };
      await local?.app.close(); await api?.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Ordinary Main video timing evidence: ' + join(root, 'evidence.json'));
    }
  });
