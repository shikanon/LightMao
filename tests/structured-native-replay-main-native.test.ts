import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { persistRuntimeSession } from '../apps/agent/session-runtime.ts';
import type { AgentPlan, PlanStep, PlaytestJob, Run, Session } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any) => typeof v === 'string' ? v : JSON.stringify(v);
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin'; try { await access(godot); } catch { available = false; }
const monitored = ['apps/agent/native-replay-workflow-evidence.ts', 'apps/agent/native-replay-focus.ts',
  'packages/shared/playtest-replay-evidence.ts', 'apps/agent/structured-plan.ts', 'apps/agent/workflows.ts',
  'apps/agent/server.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/playtests.ts', 'apps/agent/godot-playtest-replay.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/main-request-execution-candidates.ts',
  'apps/agent/main-action-arbitration.ts', 'apps/agent/goal-observer.ts', 'packages/shared/types.ts',
  'packages/shared/long-horizon.ts', 'dist/agent/server.js', 'dist/api/server.js', 'dist/agent/engine-worker.js',
  'dist/runtime/file-worker.cjs', 'tests/structured-native-replay-main-native.test.ts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const files = {
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Replay" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': `extends Node2D
var presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tpresses += 1
func lightmao_observe():
\treturn {"presses":presses}
func lightmao_actions():
\treturn [{"id":"start","key":"SPACE","frames":2}] if presses == 0 else []
`,
};
test('ordinary Main schedules pinned native inputs and calibrates the original commands, rejecting an ordinary current pass',
  { skip: !available, timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_NATIVE_REPLAY_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist' ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist' ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-structured-native-replay-'));
    const sourceAtStart = await pins(), requests: any[] = [], decisions: any[] = [], errors: string[] = [];
    let api!: Awaited<ReturnType<typeof createApi>>, local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '', session: any, project: any, baseline: PlaytestJob, ordinary: PlaytestJob;
    let recipe: any, currentSha = '', count = 0, lastCall = '', started: Run | undefined, passed = false;
    let initialPlan: AgentPlan | undefined, rejectedPlan: AgentPlan | undefined, finalPlan: AgentPlan | undefined, step: PlanStep;
    let directChecks: any[] = [], originals: any[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (req.url === '/api/v1/systemone') {
          assert.equal(started, undefined, 'replay must not ask a new input model');
          const operation = body.state.game_state.presses ? 'WAIT' : 'PRESS_KEY';
          const reply = JSON.stringify({ requestId: 'unpaid-structured-native-' + decisions.length, model: 'unpaid-local-fixture',
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
              return [id, { type: 'choice', choice, confidence: 1, probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
            })) });
          decisions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        const wire: any = { body: raw, sha256: sha(raw) }; requests.push(wire);
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        const names = body.tools?.map((t: any) => t.function.name) || [];
        const contractHash = local.workflows.goal(owner, session.id)?.contractHash;
        const previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
        let call: [string, object] | undefined;
        let content = '原生输入阶段已校准，完整游戏和视听仍需继续。';
        if (report) content = JSON.stringify({ summary: content });
        else switch (++count) {
          case 1: call = ['read_playtest_log', { jobId: baseline.id, view: 'recipe' }]; break;
          case 2:
            assert(previous().includes(recipe.recipeSha256));
            step = { id: 'replay', status: 'in_progress', action: 'playtest', text: '核对修正版本', acceptance: '沿用原输入通过',
              target: { engine: 'godot', sourceVersion: currentSha, replayOf: baseline.id, replayRecipeSha256: recipe.recipeSha256 },
              expectedEvidence: [{ kind: 'playtest' }] };
            assert(JSON.stringify(body.messages).includes(currentSha));
            call = ['update_plan', { contractHash, steps: [step] }]; break;
          case 3:
            initialPlan = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(names, ['run_godot_playtest']);
            assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
            assert.deepEqual(body.tools[0].function.parameters.properties.replayOf.enum, [baseline.id]);
            assert.deepEqual(body.tools[0].function.parameters.properties.expectedRecipeSha256.enum, [recipe.recipeSha256]);
            call = ['run_godot_playtest', { replayOf: baseline.id, expectedSourceSha256: currentSha, expectedRecipeSha256: recipe.recipeSha256 }];
            break;
          case 4:
            assert(previous().includes('nativeReplay'));
            call = ['update_plan', { contractHash, steps: [{ ...step, status: 'completed', expectedEvidence: [{ kind: 'playtest', ref: ordinary.id }] }] }];
            break;
          case 5: {
            assert.match(previous(), /结构化目标|原输入/u);
            rejectedPlan = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(rejectedPlan, initialPlan);
            const replayed = local.store.list<PlaytestJob>('playtest', owner).find(j => j.nativeReplay)!;
            call = ['update_plan', { contractHash, steps: [{ ...step, text: 'another explanation', status: 'completed',
              expectedEvidence: [{ kind: 'playtest', ref: replayed.id }] }] }];
            break;
          }
          case 6:
            assert(!previous().includes('"error"'), previous());
            finalPlan = local.workflows.view(owner, session.id).plan;
            assert.equal(finalPlan?.steps[0].completion?.evidence[0].replay?.scope, 'same-native-input-commands');
            assert.equal(finalPlan?.steps[0].completion?.evidence[0].replay?.mediaFidelityVerified, false);
            break;
          default: throw Error('Unexpected extra Main request');
        }
        if (call) assert(names.includes(call[0]), `${call[0]} unavailable: ${names}`);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: lastCall = 'native-plan-' + count,
          function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unpaid-native-phase-fixture', choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
        }) + '\n\n';
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
      } catch (e) { errors.push(String(e)); if (!res.headersSent) res.writeHead(500); res.end('{}'); }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-native-phase',
      arkBase: `http://127.0.0.1:${(upstream.address() as any).port}` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, godotPath: godot, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      const inject = async (method: 'POST' | 'GET', url: string, payload?: object) => {
        const res = await local.app.inject({ method, url, headers, payload });
        assert.equal(res.statusCode, 200, res.body); return res.json();
      };
      await inject('GET', '/local/bootstrap');
      project = await inject('POST', '/local/projects', { name: 'Structured native replay fixture', engine: 'Godot' });
      for (const [path, contents] of Object.entries(files)) await writeFile(join(project.root, path), contents);
      const grant = await local.engines.prepare(owner, project.id); await local.engines.confirm(owner, project.id, grant.grantId);
      session = await inject('POST', '/local/sessions', { projectId: project.id });
      const goal = local.workflows.create(owner, session.id, project.id, '基于录屏完成完整游戏，修正后沿用原输入并验收视听。', 'ark', { evidencePolicy: 'playtest' });
      const baselineRun = randomUUID();
      local.store.put('run', owner, { id: baselineRun, projectId: project.id, sessionId: session.id, goalId: goal.id,
        mode: 'ark', workMode: 'goal', status: 'completed', prompt: 'unpaid direct native baseline', startedAt: new Date().toISOString() } as Run);
      const request = { goal: 'Space and a fixed wait', maxSteps: 3, maxDurationSeconds: 30,
        stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] }, assertions: [{ field: 'presses', op: 'eq', value: 1 }] };
      const play = async (id: string) => local.playtests.wait(owner, (await local.playtests.startGodot(owner, project.id,
        session.id, { ...request, requestId: baselineRun + ':' + id }, login.token, async () => {}, baselineRun)).id);
      baseline = await play('baseline'); assert.equal(baseline.status, 'passed', baseline.error);
      recipe = await local.playtests.nativeRecipe(owner, baseline.id); assert(recipe);
      await writeFile(join(project.root, 'main.gd'), files['main.gd'] + '# changed source fixture\n');
      ordinary = await play('ordinary-current'); assert.equal(ordinary.status, 'passed', ordinary.error);
      currentSha = ordinary.sourceSha256; assert.notEqual(currentSha, baseline.sourceSha256);
      const chat = local.store.get<Session>('session', session.id, owner)!;
      chat.messages.push({ id: randomUUID(), role: 'assistant', runId: baselineRun,
        text: `免费直接原生基线 ${baseline.id}；当前普通对照 ${ordinary.id}；均已执行真实 Space 与固定等待。`,
        at: new Date().toISOString(), mode: 'ark' });
      persistRuntimeSession(local.store, owner, chat);
      const runner = createPlaytestTools({ service: local.playtests, owner, project: project.id, session: session.id, run: baselineRun,
        token: login.token, runs: new Set([baselineRun]), allowed: ['run_godot_playtest'],
        authorize: async () => {}, authorizeGodot: async () => {} }).find(t => t.name === 'run_godot_playtest')!;
      for (const args of [
        { replayOf: baseline.id, expectedSourceSha256: currentSha, expectedRecipeSha256: sha('wrong') },
        { ...request, expectedRecipeSha256: recipe.recipeSha256 },
      ]) {
        const before = local.store.list('playtest', owner).length, result = await runner.execute('negative-' + directChecks.length, args);
        assert.equal(result.details.failed, true);
        assert.equal(local.store.list('playtest', owner).length, before);
        directChecks.push({ args, result, before, after: before });
      }
      local.workflows.plan(owner, session.id, project.id, { steps: [{ id: 'inspect', action: 'read', target: { path: 'main.gd' },
        status: 'in_progress', text: '了解原配方', acceptance: '获取原证据', expectedEvidence: [{ kind: 'file', ref: 'main.gd' }] }] });
      started = await inject('POST', `/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
      const deadline = Date.now() + 60000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', started!.id, owner)?.status === 'running') await delay(20);
      const final = local.store.get<Run>('run', started!.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
      assert.equal(count, 6); assert(finalPlan && rejectedPlan);
      const plays = local.store.list<PlaytestJob>('playtest', owner), replayed = plays.find(j => j.nativeReplay)!;
      assert.equal(plays.length, 3); assert.equal(replayed.status, 'passed', replayed.error);
      assert.equal(replayed.inputActions, 1); assert.equal(replayed.nativeReplay?.confirmedCommands, 2);
      assert.equal(replayed.requestIds.length, 0); assert.equal(decisions.length, 4);
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'active');
      assert.equal(api.store.list('perception-job', owner).length, 0); assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(local.store.list('subagent-task', owner).length, 0);
      for (const j of plays) originals.push({ job: j, recipe: await local.playtests.nativeRecipe(owner, j.id) });
      passed = true;
    } finally {
      const records = Object.fromEntries(['run', 'playtest', 'godot-playtest-request', 'engine-job', 'engine-input',
        'engine-driver', 'godot-playtest-input', 'godot-playtest-observation',
        'trace-event', 'trace-head', 'trace-payload', 'tool-detail', 'tool-payload', 'agent-plan', 'agent-goal']
        .map(kind => [kind, local.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await pins(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: 'structured-native-replay-main-v1', runtime, root, owner, session, project,
        sourceAtStart, sourceAtEnd, requests, decisions, gatewayWires, errors, count, records, initialPlan, rejectedPlan, finalPlan,
        directChecks, originals, passed, fixtureAuthored: true, paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2),
        { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, runtime, count, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
