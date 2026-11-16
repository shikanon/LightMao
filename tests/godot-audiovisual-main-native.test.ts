import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const scene = `extends Node2D
var active := false
var player: AudioStreamPlayer
func _ready():
\tplayer = AudioStreamPlayer.new()
\tvar tone = AudioStreamWAV.new()
\ttone.format = AudioStreamWAV.FORMAT_16_BITS
\ttone.mix_rate = 48000
\tvar data = PackedByteArray()
\tdata.resize(48000 * 2)
\tfor i in range(48000):
\t\tdata.encode_s16(i * 2, int(sin(float(i) * TAU * 1000.0 / 48000.0) * 12000.0))
\ttone.data = data
\tplayer.stream = tone
\tadd_child(player)
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
\t\tactive = true
\t\tplayer.play()
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.WHITE if active else Color.BLACK)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`;
const files = {
  'main.gd': scene,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MainAVDiagnostic" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};

test('supervised ordinary Main reads native audiovisual cursors and existing timed audio through real API and SSE',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-av-main-')));
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
    const requests: any[] = [], decisions: any[] = [], perceptions: any[] = [], cursorReads: any[] = [];
    const runs: Run[] = [], reviews: any[] = [], errors: string[] = [];
    let owner = '', session = '', contractHash = '', sourceSha = '', project: any, passed = false;
    let phase: 'baseline' | 'timeline' | 'readback' = 'baseline', turn = 0;
    let loadedForPhase = false;
    const objective = '验证原生按键录像音画时间读取与已有观测回读；完整游戏复刻继续保持未验证。';
    const sources = await Promise.all([
      'apps/agent/godot-audiovisual-timeline.ts', 'apps/agent/godot-audiovisual-context.ts',
      'apps/agent/godot-movie.ts', 'apps/agent/godot-playtest-media.ts', 'apps/agent/godot-playtest-replay.ts',
      'apps/agent/godot-playtest-harness.ts', 'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts',
      'apps/agent/playtest-audio-observation-times.ts', 'apps/agent/playtests.ts', 'apps/agent/tool-context.ts',
      'apps/agent/playtest-tools.ts', 'apps/agent/engines.ts', 'packages/shared/wav.ts',
      'packages/shared/game-development-skills.ts', 'tests/godot-audiovisual-main-native.test.ts',
      'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(path)) })));
    const latestPage = (body: any, version: string) => {
      for (const message of [...body.messages].reverse()) {
        if (message.role !== 'tool' || typeof message.content !== 'string') continue;
        const start = message.content.indexOf('{');
        if (start < 0) continue;
        try {
          const page = JSON.parse(message.content.slice(start, message.content.lastIndexOf('}') + 1));
          if (page.version !== version) continue;
          assert(page.rows?.length > 0, 'Main must receive actual temporal rows');
          assert.equal(page.nextOffset, page.offset + page.rows.length);
          assert(page.contextOmittedRows > 0, 'exercise a bounded context continuation');
          cursorReads.push({ phase, sourceRequestSha256: sha(JSON.stringify(body)), page });
          return page;
        } catch (error) { if (error instanceof SyntaxError) continue; throw error; }
      }
      throw Error('Main received no attested temporal cursor');
    };
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        const captured: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
        if (req.url === '/api/v1/systemone') {
          decisions.push(captured);
          const operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
          const reply = JSON.stringify({
            requestId: 'unbilled-av-main-' + decisions.length, model: 'local-unbilled-protocol',
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(keys.map(key => [key, Number(key === choice)])) }];
            })),
          });
          captured.reply = reply; res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        const promptPart = Array.isArray(body.messages[1]?.content)
          ? body.messages[1].content.find((p: any) => p.type === 'text') : undefined;
        const prompt = promptPart && JSON.parse(promptPart.text);
        if (prompt?.evidence) {
          perceptions.push(captured);
          const observations = prompt.evidence.flatMap((clip: any) => {
            const common = { evidenceId: clip.id, text: 'Explicit local timing fixture; event identity unknown', confidence: .5 };
            return clip.kind === 'video' ? [{ ...common, timeBasis: 'clip-relative',
              startSeconds: 0, endSeconds: clip.durationSeconds }] : [
              { ...common, startSeconds: clip.seconds, endSeconds: clip.seconds + clip.durationSeconds },
              { ...common, startSeconds: clip.seconds + clip.durationSeconds },
              { ...common, text: 'No returned timestamp' },
            ];
          });
          const reply = JSON.stringify({
            id: 'unbilled-av-perception-' + perceptions.length, model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Local protocol fixture; real bytes retained, semantic fidelity unverified',
              observations, unknowns: ['Full original game, visual/audio event matching, timing accuracy and fidelity remain unverified'],
            }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          });
          captured.reply = reply; res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        requests.push(captured);
        const text = JSON.stringify(body.messages), names = body.tools?.map((t: any) => t.function.name) || [];
        let call: { name: string; args: object } | undefined;
        let content = '原生音画、输入和模型窗口谱系已保留；语义同步、事件精度及完整游戏复刻仍未验证，目标继续。';
        if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) content = JSON.stringify({ summary: content });
        else if (phase !== 'baseline' && names.length === 1 && names[0] === 'update_plan') {
          call = { name: 'update_plan', args: { objective, contractHash, steps: [
            { id: 'native', text: '继续原生音画只读分页与原任务观测回读',
              acceptance: '原AVI/PCM/输入和窗口字节可追溯；完整复刻仍未验证', status: 'in_progress' },
          ] } };
        }
        else if (phase !== 'baseline' && !names.includes('inspect_playtest_capture') && !loadedForPhase) {
          loadedForPhase = true;
          call = { name: 'load_capabilities', args: { groups: ['perception'] } };
        } else if (phase === 'baseline') switch (turn++) {
          case 0: call = { name: 'inspect_godot_integration', args: {} }; break;
          case 1:
            sourceSha = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
            call = { name: 'update_plan', args: { objective, contractHash, steps: [
              { id: 'native', text: '记录真实原生按键音画并回读原件', acceptance: '原AVI/PCM/输入和只读分页', status: 'in_progress' },
            ] } }; break;
          case 2: call = { name: 'run_godot', args: { action: 'run', frames: 2,
            timeoutSeconds: 30, expectedSourceSha256: sourceSha } }; break;
          case 3: call = { name: 'run_godot_playtest', args: { expectedSourceSha256: sourceSha,
            goal: 'Press Space and wait one fixed engine second', visible: true, viewport: { width: 320, height: 240 },
            maxSteps: 3, maxDurationSeconds: 30,
            stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
            assertions: [{ field: 'active', op: 'eq', value: true }],
          } }; break;
          case 4: break;
          default: throw Error('Unexpected Main baseline continuation');
        } else {
          const play = local!.store.list<any>('playtest', owner)[0]; assert(play);
          const av = { playtestId: play.id, captureKind: 'audiovisual', videoClipId: 'native-video' };
          if (phase === 'timeline') switch (turn++) {
            case 0: call = { name: 'inspect_playtest_capture', args: { ...av, timelineView: 'video', offset: 0, limit: 32 } }; break;
            case 1: {
              const page = latestPage(body, 'godot-audiovisual-timeline-page-v1');
              call = { name: 'inspect_playtest_capture', args: { ...av, timelineView: 'video', offset: page.nextOffset, limit: 32 } }; break;
            }
            case 2: call = { name: 'inspect_playtest_capture', args: { ...av, timelineView: 'audio', offset: 0, limit: 32 } }; break;
            case 3: call = { name: 'inspect_playtest_capture', args: { ...av, timelineView: 'audio', offset: 4, limit: 32 } }; break;
            case 4: {
              const page = latestPage(body, 'godot-audiovisual-timeline-page-v1');
              assert.equal(page.rows[0].frameIndex, 4);
              assert.equal(page.rows[0].completedCommands[0].operation, 'PRESS_KEY');
              assert.equal(page.rows[0].completedCommands[0].key, 'SPACE');
              assert.equal(page.rows[0].completedCommands[0].beforeEngineFrame, 1);
              call = { name: 'inspect_playtest_capture', args: { playtestId: play.id, captureKind: 'video',
              videoClipId: 'native-video', videoWindow: { startSeconds: 0, durationSeconds: 1.1, fps: 5 } } }; break;
            }
            case 5: call = { name: 'inspect_playtest_capture', args: { playtestId: play.id, captureKind: 'audio',
              audioClipId: 'audio-0', audioWindow: { startSample: 100, endSample: 25000 } } }; break;
            case 6: break;
            default: throw Error('Unexpected Main timeline continuation');
          } else {
            const video = local!.store.list<any>('video-observation-intent', owner)[0]; assert(video?.jobId);
            const audio = local!.store.list<any>('playtest-audio-observation-intent', owner)[0]; assert(audio?.jobId);
            const mapped = { ...av, timelineView: 'audio', audioClipId: 'audio-0',
              audioObservation: { jobId: audio.jobId, observationIndex: 0 }, limit: 16 };
            switch (turn++) {
              case 0: call = { name: 'get_perception_result', args: { jobId: video.jobId, waitSeconds: 25 } }; break;
              case 1: call = { name: 'inspect_playtest_capture', args: { ...mapped, offset: 0 } }; break;
              case 2: {
                const page = latestPage(body, 'godot-audiovisual-observation-times-v1');
                call = { name: 'inspect_playtest_capture', args: { ...mapped, offset: page.nextOffset } }; break;
              }
              case 3: call = { name: 'inspect_playtest_capture', args: { ...mapped,
                audioObservation: { jobId: audio.jobId, observationIndex: 2 } } }; break;
              case 4: break;
              default: throw Error('Unexpected Main readback continuation');
            }
          }
        }
        if (call) assert(names.includes(call.name), `${call.name}: ${names}`);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'av-main-' + requests.length,
          type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content };
        const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-native-av-main', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        captured.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply);
      } catch (error) { errors.push(String(error)); res.writeHead(500).end('native audiovisual fixture rejected'); }
    });
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-native-av-main',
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
      project = await good('/local/projects', { name: 'Main original audiovisual diagnostic', engine: 'Godot' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await local.engines.prepare(owner, project.id); await local.engines.confirm(owner, project.id, grant.grantId);
      session = (await good('/local/sessions', { projectId: project.id })).id;
      const goal = local.workflows.create(owner, session, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
      contractHash = goal.contractHash!;
      local.workflows.enableSupervision(owner, session);
      local.workflows.plan(owner, session, project.id, { objective, contractHash, steps: [
        { id: 'inspect', text: '检查原生工程入口', acceptance: '当前源码与普通试玩入口', status: 'in_progress' },
      ] });
      const run = async () => {
        const started = await good(`/local/sessions/${session}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && local!.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length)
          await delay(20);
        const ended = local!.store.get<Run>('run', started.id, owner)!;
        runs.push(ended); assert.deepEqual(errors, []); assert.equal(ended.status, 'completed', JSON.stringify(ended));
      };
      const settle = () => {
        const current = local!.workflows.goal(owner, session)!;
        const review = local!.workflows.startReview(owner, session, current.revision).intent;
        reviews.push(review); local!.workflows.recordReview(owner, session, review.id, {
          action: 'continue', summary: '本地协议诊断继续，不能授予完整游戏或音画语义同步验收',
        });
      };
      const continuePhase = async (expectedTurn: number) => {
        await run();
        while (turn < expectedTurn) {
          assert(runs.length < 8, 'bounded protocol fixture failed to finish its phase');
          const before = turn;
          settle(); loadedForPhase = false; await run();
          assert(turn > before, 'supervised phase made no progress after continuation');
        }
      };
      await run();
      const play = local.store.list<any>('playtest', owner)[0];
      assert.equal(play.status, 'passed', JSON.stringify(play)); assert.equal(play.nativeMedia.status, 'available');
      settle(); phase = 'timeline'; turn = 0; loadedForPhase = false; await continuePhase(7);
      assert.equal(turn, 7); assert.equal(perceptions.length, 2);
      settle(); phase = 'readback'; turn = 0; loadedForPhase = false; await continuePhase(5);
      assert.equal(turn, 5); assert.equal(perceptions.length, 2, 'readback must not resubmit either modality');
      assert.equal(decisions.length, 2); assert.equal(cursorReads.length, 3);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(api.store.list('perception-job', owner).length, 2);
      assert.deepEqual(api.store.list('generation', owner), []);
      assert.deepEqual(local.store.list('subagent-task', owner), []);
      assert.notEqual(local.workflows.goal(owner, session)?.status, 'completed');
      for (const s of sources) assert.equal(sha(await readFile(s.path)), s.sha256);
      for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(project.root, path), 'utf8'), text);
      passed = true;
    } finally {
      const evidence = { protocol: 'godot-audiovisual-main-v1', root, owner, session, contractHash, project, files,
        requests, gatewayRequests, decisions, perceptions, cursorReads, runs, reviews, errors, sources,
        sourcesAfter: await Promise.all(sources.map(async s => ({ ...s, sha256: sha(await readFile(s.path)) }))),
        plays: local?.store.list('playtest', owner), goal: local?.workflows.goal(owner, session),
        paidCalls: 0, semanticSynchronization: 'unverified', fullGoalComplete: false, passed };
      await local?.app.close(); await api?.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Native audiovisual Main evidence: ' + join(root, 'evidence.json'));
    }
  });
