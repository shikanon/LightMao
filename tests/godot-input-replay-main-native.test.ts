import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const source = `extends Node2D
var phase := "lineup"
var physical_presses := 0
var elapsed := 0.0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tphysical_presses += 1
\t\tphase = "versus"
func _process(delta):
\tif phase == "versus":
\t\telapsed += delta
\t\tif elapsed >= 1.2:
\t\t\tphase = "result"
func lightmao_observe():
\treturn {"phase":phase,"physical_presses":physical_presses}
func lightmao_actions():
\treturn [{"id":"start","label":"Start","key":"SPACE","frames":2}] if phase == "lineup" else []
`;
const files = {
  'project.godot': '[application]\nconfig/name="Main native replay"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MainReplay" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': source,
};
type Http = { body: string; sha256: string; bytes: number; reply?: { body: string; sha256: string; bytes: number } };

for (const outcome of ['passed', 'assertion-regression'] as const) {
  test(`ordinary supervised Main reads a native recipe, edits and replays (${outcome})`,
    { skip: !available, timeout: 120000 }, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-replay-main-')));
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      let api: Awaited<ReturnType<typeof createApi>> | undefined;
      const requests: Http[] = [], decisions: Http[] = [], errors: string[] = [];
      let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
      let owner = '', sessionId = '', goalId = '', contractHash = '', currentSha = '';
      let project: any, final: Run | undefined, resumed: Run | undefined, replayed: Run | undefined;
      let reviewIntent: any, intermediateReview: any;
      let phase: 'baseline' | 'replay' = 'baseline', turn = 0, replayTurn = 0, passed = false;
      const edit = outcome === 'passed'
        ? { oldText: 'var elapsed := 0.0', newText: 'var elapsed := 0.0 # local render preparation' }
        : { oldText: 'physical_presses += 1', newText: 'physical_presses += 2' };
      const changedSource = source.replace(edit.oldText, edit.newText);
      const runtime = { mode: 'working-tree', sources: await Promise.all([
        'apps/agent/godot-playtest-replay.ts', 'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts',
        'apps/agent/engines.ts', 'apps/agent/server.ts', 'apps/agent/goal-execution-focus.ts',
        'apps/agent/tool-context.ts',
        'packages/shared/types.ts', 'packages/shared/game-development-skills.ts',
        'tests/godot-input-replay-main-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
      ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(resolve(path))) }))) };
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
          const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
          const captured: Http = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
          if (req.url === '/api/v1/systemone') {
            assert.equal(phase, 'baseline', 'replay must not request a new decision');
            decisions.push(captured);
            const op = body.state.game_state.phase === 'versus' ? 'WAIT' : 'PRESS_KEY';
            const answers = Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const keys = Object.keys(q.criteria), choice = id === 'operation' ? op : keys[0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
            }));
            const reply = JSON.stringify({ requestId: 'unbilled-replay-main-decision-' + decisions.length,
              model: 'local-protocol-fixture', answers });
            captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
            res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
          }
          assert.equal(req.url, '/chat/completions'); requests.push(captured);
          const names = body.tools?.map((t: any) => t.function.name) ?? [], text = JSON.stringify(body.messages);
          let call: { name: string; args: object } | undefined;
          let content = '原生输入复验已记录，完整玩法、像素及音轨保真仍待验收。';
          if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            content = JSON.stringify({ summary: content });
          } else if (phase === 'baseline') switch (turn++) {
            case 0: call = { name: 'inspect_godot_integration', args: {} }; break;
            case 1:
              currentSha = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
              call = { name: 'update_plan', args: {
                objective: '验证当前 Godot 真实输入，修改后按相同动作复验并继续完整玩法和视听验收。',
                contractHash, steps: [{
                  id: 'native', text: '运行一次 Godot 原生试玩',
                  acceptance: '真实输入、停点及断言', status: 'in_progress',
                }],
              } }; break;
            case 2:
              call = { name: 'run_godot', args: { action: 'run', frames: 2, timeoutSeconds: 30,
                expectedSourceSha256: currentSha } }; break;
            case 3:
              assert.deepEqual(names, ['run_godot_playtest']);
              assert.equal(Object.hasOwn(body.tools[0].function.parameters.properties, 'replayOf'), false);
              call = { name: 'run_godot_playtest', args: { expectedSourceSha256: currentSha,
                goal: 'Start and wait for the actual result', maxSteps: 4, maxDurationSeconds: 30,
                ...(outcome === 'passed' ? { visible: true, viewport: { width: 320, height: 240 } } : {}),
                stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
                assertions: [{ field: 'phase', op: 'eq', value: 'versus', timing: 'ever' },
                  { field: 'physical_presses', op: 'eq', value: 1 }] } }; break;
            case 4:
              assert(names.includes('read_playtest_log'));
              assert(!text.includes('"firstGodotPlaytest":'));
              assert.match(text, /nativeInputRecipe/u); break;
            default: throw Error('Unexpected extra baseline Main request');
          } else {
            assert(!text.includes('"firstGodotPlaytest":'));
            const baseline = local!.store.list<any>('playtest', owner).find(p => !p.nativeReplay)!;
            switch (replayTurn++) {
              case 0:
                assert(names.length > 1 && names.includes('run_godot_playtest'));
                call = { name: 'read_playtest_log', args: { jobId: baseline.id, view: 'recipe' } }; break;
              case 1:
                assert.match(text, /godot-input-recipe-v1|recipeSha256/u);
                call = { name: 'read_file', args: { path: 'main.gd' } }; break;
              case 2:
                assert(text.includes('physical_presses'));
                call = { name: 'edit_file', args: { path: 'main.gd', expectedSha256: sha(source), ...edit } }; break;
              case 3:
                call = { name: 'inspect_godot_integration', args: {} }; break;
              case 4: {
                const pages = body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content).join('\n');
                const matches = [...pages.matchAll(/"sourceSnapshotSha256"\s*:\s*"([a-f0-9]{64})"/gu)];
                currentSha = matches.at(-1)![1];
                assert.notEqual(currentSha, baseline.sourceSha256);
                assert(names.includes('run_godot_playtest'));
                assert(Object.hasOwn(body.tools.find((t: any) => t.function.name === 'run_godot_playtest')
                  .function.parameters.properties, 'replayOf'));
                call = { name: 'run_godot_playtest', args: { replayOf: baseline.id, expectedSourceSha256: currentSha } };
                break;
              }
              case 5:
                assert.match(text, /nativeReplay/u);
                assert(!text.includes('"firstGodotPlaytest":'));
                break;
              default: throw Error('Unexpected extra replay Main request');
            }
          }
          if (call) assert(names.includes(call.name), `${call.name}: ${names.join(',')}`);
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'replay-main-' + requests.length,
            type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
            : { role: 'assistant', content };
          const frame = (delta: unknown, finish: string | null) => 'data: ' + JSON.stringify({
            id: 'unbilled-replay-main-fixture', object: 'chat.completion.chunk', model: 'local-fixture',
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
          }) + '\n\n';
          const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
          captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
        } catch (error) { errors.push(String(error)); res.writeHead(500).end('native replay fixture failed'); }
      });
      try {
        await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
        api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unbilled-native-replay',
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
        project = await good('/local/projects', { name: 'Ordinary Main native replay', engine: 'Godot' });
        for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
        const grant = await local.engines.prepare(owner, project.id);
        await local.engines.confirm(owner, project.id, grant.grantId);
        sessionId = (await good('/local/sessions', { projectId: project.id })).id;
        const objective = '验证当前 Godot 真实输入，修改后按相同动作复验并继续完整玩法和视听验收。';
        const goal = local.workflows.create(owner, sessionId, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
        goalId = goal.id; contractHash = goal.contractHash!;
        local.workflows.enableSupervision(owner, sessionId);
        local.workflows.plan(owner, sessionId, project.id, { objective, contractHash, steps: [
          { id: 'inspect', text: '核对已有工程入口', acceptance: '读取当前源码及决定验证步骤', status: 'in_progress' },
        ] });
        const waitRun = async (id: string) => {
          const deadline = Date.now() + 65000;
          while (Date.now() < deadline && local!.store.get<Run>('run', id, owner)?.status === 'running' && !errors.length)
            await delay(20);
          const result = local!.store.get<Run>('run', id, owner)!;
          assert.deepEqual(errors, []); assert.equal(result.status, 'completed', JSON.stringify(result));
          return result;
        };
        final = await waitRun((await good(`/local/sessions/${sessionId}/runs`,
          { mode: 'ark', workMode: 'goal', prompt: '继续' })).id);
        const baseline = local.store.list<any>('playtest', owner)[0];
        assert.equal(baseline.status, 'passed', baseline.error); assert(baseline.nativeInputRecipe);
        const current = local.workflows.goal(owner, sessionId)!;
        reviewIntent = local.workflows.startReview(owner, sessionId, current.revision).intent;
        local.workflows.recordReview(owner, sessionId, reviewIntent.id, {
          action: 'continue', summary: '本地协议验证继续回读、编辑与复验；不授予完整游戏验收',
        });
        phase = 'replay';
        resumed = await waitRun((await good(`/local/sessions/${sessionId}/runs`,
          { mode: 'ark', workMode: 'goal', prompt: '继续' })).id);
        // Four normal tools reach the existing supervision interval. Settle
        // that review through the original service before the fifth tool.
        assert.equal(replayTurn, 4);
        const beforeReplay = local.workflows.goal(owner, sessionId)!;
        intermediateReview = local.workflows.startReview(owner, sessionId, beforeReplay.revision).intent;
        local.workflows.recordReview(owner, sessionId, intermediateReview.id, {
          action: 'continue', summary: '当前源码已修改并读取SHA，继续用原生输入配方实际复验；完整游戏尚未验收',
        });
        replayed = await waitRun((await good(`/local/sessions/${sessionId}/runs`,
          { mode: 'ark', workMode: 'goal', prompt: '继续' })).id);
        assert([5, 6].includes(replayTurn));
        const plays = local.store.list<any>('playtest', owner);
        assert.equal(plays.length, 2);
        const replay = plays.find(p => p.nativeReplay)!;
        assert.equal(replay.status, outcome === 'passed' ? 'passed' : 'failed', replay.error);
        assert.equal(replay.nativeReplay.confirmedCommands, 3); assert.equal(replay.inputActions, 1);
        assert.equal(replay.sourceSha256, currentSha); assert.equal(replay.requestIds.length, 0);
        assert.equal(replay.assertions[1].observed, outcome === 'passed' ? 1 : 2);
        if (outcome === 'passed') {
          assert.equal(baseline.nativeMedia?.status, 'available');
          assert.equal(replay.nativeMedia?.status, 'available');
          assert.deepEqual(replay.nativeMedia.movie.viewport, { width: 320, height: 240 });
          assert.equal(replay.nativeMedia.movie.video.frameCount, baseline.nativeMedia.movie.video.frameCount);
        }
        assert.equal(decisions.length, 3);
        assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'), changedSource);
        assert.notEqual(local.workflows.goal(owner, sessionId)?.status, 'completed');
        assert.deepEqual(api.store.list('generation', owner), []); assert.deepEqual(api.store.list('perception-job', owner), []);
        assert.deepEqual(local.store.list('subagent-task', owner), []);
        passed = true;
      } finally {
        const evidence = { protocol: 'godot-input-replay-main-fixture-v1', outcome, root, passed,
          owner, sessionId, goalId, contractHash, project, final, resumed, replayed, reviewIntent, intermediateReview, files, changedSource,
          currentSha, requests, decisions, gatewayRequests, errors, runtime, paidCalls: 0, fullGoalComplete: false,
          goal: local?.workflows.goal(owner, sessionId), plays: local?.store.list('playtest', owner) };
        await local?.app.close(); await api?.app.close();
        upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
        await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
        console.log('Native replay Main evidence: ' + join(root, 'evidence.json'));
      }
    });
}
