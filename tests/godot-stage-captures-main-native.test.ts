import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { visualCriteria } from '../packages/shared/perception.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import type { Run } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const source = `extends Node2D
var phase := "lineup"
var elapsed := 0.0
var physical_presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and event.keycode == KEY_SPACE:
\t\tphase = "battle"
\t\tphysical_presses += 1
func _process(delta):
\tif phase == "battle":
\t\telapsed += delta
\t\tif elapsed >= 1.2:
\t\t\tphase = "result"
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.RED if phase == "lineup" else (Color.GREEN if phase == "battle" else Color.BLUE))
func lightmao_observe():
\treturn {"phase":phase,"physical_presses":physical_presses}
func lightmao_actions():
\treturn [{"id":"start","key":"SPACE","frames":2}] if phase == "lineup" else []
`;
const files = {
  'project.godot': '[application]\nconfig/name="Main stage diagnostic"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MainStageDiagnostic" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': source,
};

test('ordinary supervised Main reads native stages and submits actual same-stage and default visual inputs',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-stage-main-')));
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    const requests: any[] = [], decisions: any[] = [], perceptions: any[] = [], errors: string[] = [];
    const runs: Run[] = [], reviews: any[] = [];
    const scopeRefusals: any[] = [];
    let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
    let owner = '', session = '', goalId = '', contractHash = '', sourceSha = '', reference: any, referenceFrameId = '';
    let project: any, passed = false, phase = 'baseline', turn = 0;
    const objective = '验证 Godot 原生阶段画面的读取、同阶段对照与视觉评分链路，完整游戏仍须继续验收。';
    const runtime = { mode: 'working-tree', sources: await Promise.all([
      'apps/agent/godot-stage-captures.ts', 'apps/agent/godot-playtest-harness.ts',
      'apps/agent/playtests.ts', 'apps/agent/engines.ts', 'apps/agent/reference-media.ts',
      'apps/agent/perception-tools.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/tool-context.ts',
      'packages/shared/types.ts', 'packages/shared/game-development-skills.ts',
      'tests/godot-stage-captures-main-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(resolve(path))) }))) };
    const upstream = createServer(async (req, res) => {
      try {
        const parts: Buffer[] = []; for await (const part of req) parts.push(Buffer.from(part));
        const raw = Buffer.concat(parts).toString('utf8');
        const body = JSON.parse(raw), captured: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
        if (req.url === '/api/v1/systemone') {
          decisions.push(captured);
          const operation = body.state.game_state.phase === 'battle' ? 'WAIT' : 'PRESS_KEY';
          const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
            const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
            return [id, { type: 'choice', choice, confidence: 1,
              probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
          }));
          const reply = JSON.stringify({ requestId: 'unbilled-stage-main-' + decisions.length,
            model: body.model, answers });
          captured.reply = reply;
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        const promptPart = Array.isArray(body.messages?.[1]?.content)
          ? body.messages[1].content.find((p: any) => p.type === 'text') : undefined;
        const prompt = promptPart ? JSON.parse(promptPart.text) : undefined;
        if (prompt?.evidence) {
          perceptions.push(captured);
          const referenceId = prompt.evidence.find((e: any) => e.id.startsWith('reference-'))?.id;
          const actualId = prompt.evidence.find((e: any) => e.id.startsWith('actual-'))?.id;
          const output = {
            summary: 'Local unbilled protocol fixture; only submitted diagnostic images',
            observations: prompt.evidence.map((e: any) => ({
              evidenceId: e.id, text: 'Diagnostic image only; no original-game fidelity assertion', confidence: 0.9,
            })),
            unknowns: ['Actual model strategy, full game, body animation and audio fidelity remain unverified'],
            ...(phase === 'score' ? { scores: visualCriteria.map(({ id }) => ({
              criterion: id, band: 'recognizable', score: 62,
              evidenceIds: [referenceId, actualId], reason: 'Explicit local protocol score, not original-game acceptance',
            })) } : {}),
          };
          const reply = JSON.stringify({ id: 'unbilled-stage-perception-' + perceptions.length, model: body.model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
          captured.reply = reply;
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        requests.push(captured);
        const text = JSON.stringify(body.messages), names = body.tools?.map((t: any) => t.function.name) || [];
        let call: { name: string; args: object } | undefined;
        let content = '原生阶段证据和评分请求已保留；完整录屏复刻仍待验收。';
        if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) content = JSON.stringify({ summary: content });
        else if (phase === 'baseline') switch (turn++) {
          case 0: call = { name: 'inspect_godot_integration', args: {} }; break;
          case 1:
            sourceSha = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
            call = { name: 'update_plan', args: { objective, contractHash, steps: [
              { id: 'native', text: '运行 Godot 原生试玩', acceptance: '真实阶段截图、输入和断言', status: 'in_progress' },
            ] } }; break;
          case 2: call = { name: 'run_godot', args: { action: 'run', frames: 2,
            timeoutSeconds: 30, expectedSourceSha256: sourceSha } }; break;
          case 3: call = { name: 'run_godot_playtest', args: {
            expectedSourceSha256: sourceSha, goal: 'Start and wait until actual result',
            maxSteps: 4, maxDurationSeconds: 30, visible: true, viewport: { width: 320, height: 240 },
            captureTargets: [{ id: 'settlement', all: [{ field: 'phase', op: 'eq', value: 'result' }] }],
            stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
            assertions: [{ field: 'phase', op: 'eq', value: 'battle', timing: 'ever' },
              { field: 'physical_presses', op: 'eq', value: 1 }],
          } }; break;
          case 4: break;
          default: throw Error('Unexpected baseline continuation');
        } else {
          const play = local!.store.list<any>('playtest', owner)[0];
          if (phase === 'diagnostic') switch (turn++) {
            case 0:
              call = { name: 'inspect_playtest_capture', args: { playtestId: play.id, captureId: 'target:settlement' } }; break;
            case 1:
              call = { name: 'evaluate_game_visuals', args: { referenceId: reference.id, playtestId: play.id,
                stagePairs: [{ referenceFrameId, actualStage: { phase: 'result' } }] } }; break;
            case 2: {
              const marker = local!.store.list<any>('visual-comparison', owner)[0]; assert(marker);
              call = { name: 'get_perception_result', args: { jobId: marker.jobId, waitSeconds: 25 } }; break;
            }
            case 3:
              call = { name: 'evaluate_game_visuals', args: { referenceId: reference.id, playtestId: play.id,
                stagePairs: [{ referenceFrameId, actualStage: { phase: 'draft' } }] } }; break;
            case 4: break;
            default: throw Error('Unexpected diagnostic continuation');
          } else switch (turn++) {
            case 0:
              call = { name: 'evaluate_game_visuals', args: { referenceId: reference.id, playtestId: play.id } }; break;
            case 1: {
              const marker = local!.store.list<any>('visual-assessment', owner)[0]; assert(marker);
              call = { name: 'get_perception_result', args: { jobId: marker.jobId, waitSeconds: 25 } }; break;
            }
            case 2: break;
            default: throw Error('Unexpected score continuation');
          }
        }
        if (call) assert(names.includes(call.name), `${call.name}: ${names.join(',')}`);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'stage-main-' + requests.length,
          type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content };
        const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unbilled-stage-main', object: 'chat.completion.chunk', model: body.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        captured.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(captured.reply);
      } catch (error) { errors.push(String(error)); res.writeHead(500).end('stage fixture rejected'); }
    });
    try {
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-stage-protocol',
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
      project = await good('/local/projects', { name: 'Main native stage diagnostic', engine: 'Godot' });
      for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
      const grant = await local.engines.prepare(owner, project.id); await local.engines.confirm(owner, project.id, grant.grantId);
      session = (await good('/local/sessions', { projectId: project.id })).id;
      const goal = local.workflows.create(owner, session, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
      goalId = goal.id; contractHash = goal.contractHash!;
      local.workflows.enableSupervision(owner, session);
      local.workflows.plan(owner, session, project.id, { objective, contractHash, steps: [
        { id: 'inspect', text: '核对当前工程与原生验证入口', acceptance: '读取源码', status: 'in_progress' },
      ] });
      const run = async (referenceIds?: string[]) => {
        const started = await good(`/local/sessions/${session}/runs`, { mode: 'ark', workMode: 'goal',
          prompt: '继续', ...(referenceIds ? { referenceIds } : {}) });
        const deadline = Date.now() + 60000;
        while (Date.now() < deadline && local!.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length)
          await delay(20);
        const ended = local!.store.get<Run>('run', started.id, owner)!;
        runs.push(ended); assert.deepEqual(errors, []); assert.equal(ended.status, 'completed', JSON.stringify(ended));
      };
      const settle = () => {
        const current = local!.workflows.goal(owner, session)!;
        const review = local!.workflows.startReview(owner, session, current.revision).intent;
        reviews.push(review);
        local!.workflows.recordReview(owner, session, review.id, {
          action: 'continue', summary: '本地无计费协议验证继续读取实际阶段，不授予完整游戏验收',
        });
      };
      await run();
      const play = local.store.list<any>('playtest', owner)[0];
      assert.equal(play.status, 'passed', play.error); assert(play.nativeCaptureReceipt);
      assert.equal(play.captureTargets[0].evidence.captureId, 'capture-3');
      const movie = await local.engines.movie(owner, play.engineJobId);
      // Self-reference is deliberate protocol input, never an original-game
      // fidelity benchmark. The model responses likewise say local fixture.
      const imported = await local.references.upload(owner, project.id, 'diagnostic-reference.avi',
        'video/x-msvideo', (async function* () { yield movie.bytes; })());
      reference = await local.references.wait(owner, imported.id);
      assert.equal(reference.status, 'ready', reference.error);
      referenceFrameId = reference.frames.find((f: any) => f.seconds >= 1.3 && f.seconds <= 2.08)?.id;
      assert(referenceFrameId, JSON.stringify(reference.frames));
      settle(); phase = 'diagnostic'; turn = 0; await run([reference.id]);
      assert.equal(turn, 4); assert.equal(perceptions.length, 2, 'missing stage must not submit another model');
      settle(); phase = 'score'; turn = 0; await run([reference.id]);
      assert.equal(perceptions.length, 3);
      const jobs = api.store.list<any>('perception-job', owner);
      assert.equal(jobs.filter(j => j.purpose === 'score').length, 1);
      assert.equal(jobs.find(j => j.purpose === 'score').visualScore, 62);
      assert.equal(jobs.filter(j => j.purpose === 'vision').length, 2);
      assert.equal(decisions.length, 3);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.notEqual(local.workflows.goal(owner, session)?.status, 'completed');
      assert.deepEqual(api.store.list('generation', owner), []);
      assert.deepEqual(local.store.list('subagent-task', owner), []);
      const foreignSession = createPerceptionTools({
        references: local.references, playtests: local.playtests, owner, project: project.id,
        session: 'a0298d43-0a3d-42a5-af02-0a85a64319e1', run: runs.at(-1)!.id,
        token: login.token, allowed: ['inspect_playtest_capture'], runs: new Set(),
      }).find(t => t.name === 'inspect_playtest_capture')!;
      const before = perceptions.length;
      let scopeError = '';
      try {
        const refused = await foreignSession.execute('foreign-session-capture', {
          playtestId: play.id, captureId: 'target:settlement',
        });
        scopeError = JSON.parse((refused.content[0] as { text: string }).text).error || '';
      } catch (error) { scopeError = String(error); }
      assert.match(scopeError, /会话可追溯范围/);
      assert.equal(perceptions.length, before);
      scopeRefusals.push({ name: 'foreign-session-capture', error: scopeError,
        playtestId: play.id, originalSession: session,
        attemptedSession: 'a0298d43-0a3d-42a5-af02-0a85a64319e1',
        perceptionRequestsBefore: before, perceptionRequestsAfter: perceptions.length });
      passed = true;
    } finally {
      const evidence = { protocol: 'godot-stage-captures-main-v1', root, owner, session, goalId, contractHash,
        project, files, reference, referenceFrameId, requests, decisions, perceptions, gatewayRequests,
        runs, reviews, errors, scopeRefusals, runtime, plays: local?.store.list('playtest', owner),
        goal: local?.workflows.goal(owner, session), paidCalls: 0, fullGoalComplete: false, passed };
      await local?.app.close(); await api?.app.close();
      upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Native stage Main evidence: ' + join(root, 'evidence.json'));
    }
  });
