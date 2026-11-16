import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { AgentGoal, EngineJob, Run, ToolDetail } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const runtimePaths = [
  'apps/agent/server.ts', 'apps/agent/first-playtest-focus.ts', 'apps/agent/goal-execution-focus.ts',
  'apps/agent/main-preflight-focus.ts', 'apps/agent/goal-observer.ts', 'apps/agent/long-horizon.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-request-preparation.ts',
  'apps/agent/main-request-playtest-observation.ts', 'apps/agent/playtest-rendering-context.ts',
  'apps/agent/playtest-audio-recipe.ts', 'apps/agent/playtest-motion-wiring.ts',
  'scripts/audit-main-playtest-observation.mts',
  'apps/agent/execution-observation.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/engines.ts',
  'tests/godot-first-playtest-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
];
const files = {
  'project.godot': '[application]\nconfig/name="First native test fixture"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="FirstNativeTest" type="Node2D"]\nscript = ExtResource("1")\n',
  'main.gd': `extends Node2D
var presses := 0
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo:
\t\tpresses += 1
func lightmao_observe():
\treturn {"presses": presses}
func lightmao_actions():
\treturn [] if presses else [{"id":"start","label":"Start","key":"SPACE","frames":2}]
`,
};
type Http = { body: string; sha256: string; bytes: number;
  reply?: { body: string; sha256: string; bytes: number } };

for (const outcome of ['passed', 'failed-assertion', 'source-drift'] as const) {
  test(`supervised Main first Godot playtest after a current run (${outcome})`,
    { skip: !available, timeout: 90000 }, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-first-playtest-')));
      const requests: Http[] = [], decisions: Http[] = [], errors: string[] = [];
      let api: Awaited<ReturnType<typeof createApi>> | undefined;
      let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
      let owner = '', sessionId = '', sourceSha256 = '', contractHash = '', goalId = '';
      let turn = 0, focused = 0, normalAfter = false, passed = false;
      let project: any, final: Run | undefined, resumed: Run | undefined, runCheckpoint: any, reviewIntent: any;
      let phase: 'initial' | 'after-review' = 'initial', afterReviewRequests = 0;
      let gatewayRequests: ReturnType<typeof captureNativeGatewayBodies> = [];
      const runtime = { mode: 'working-tree', sources: await Promise.all(runtimePaths.map(async path => ({
        path: resolve(path), sha256: sha(await readFile(resolve(path))),
      }))) };
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
          const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
          const captured: Http = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
          if (req.url === '/api/v1/systemone') {
            decisions.push(captured);
            const answers = Object.fromEntries(Object.entries(body.questions).map(([id, raw]) => {
              const keys = Object.keys((raw as { criteria: object }).criteria);
              const choice = id === 'operation' ? 'PRESS_KEY' : keys[0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
            }));
            const reply = JSON.stringify({
              requestId: 'unbilled-first-native-decision-' + decisions.length,
              model: 'local-protocol-fixture', answers,
            });
            captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
            res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
            return;
          }
          assert.equal(req.url, '/chat/completions');
          requests.push(captured);
          const names = body.tools?.map((t: any) => t.function.name) ?? [];
          const text = JSON.stringify(body.messages);
          let call: { name: string; args: object } | undefined;
          let content = '首次输入已核对，完整游戏玩法和视听尚未验收。';
          if (text.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
            if (focused) {
              normalAfter = true;
              assert(!text.includes('"firstGodotPlaytest":'));
            }
            content = JSON.stringify({ summary: content });
          } else if (phase === 'after-review') {
            assert(!text.includes('"firstGodotPlaytest":'));
            assert(names.length > 1 && names.includes('read_playtest_log') && names.includes('run_godot_playtest'));
            assert.equal(body.tool_choice?.function?.name, undefined);
            const play = local!.store.list<any>('playtest', owner)[0];
            if (afterReviewRequests++ === 0)
              call = { name: 'read_playtest_log', args: { jobId: play.id, view: 'raw' } };
            else {
              assert.equal(afterReviewRequests, 2);
              assert.match(text, /\\"presses\\"\s*:\s*1/u);
              normalAfter = true;
            }
          } else switch (turn++) {
            case 0:
              call = { name: 'inspect_godot_integration', args: {} };
              break;
            case 1:
              sourceSha256 = text.match(/\\"sourceSnapshotSha256\\"\s*:\s*\\"([a-f0-9]{64})\\"/u)![1];
              call = { name: 'update_plan', args: {
                objective: '验证已有 Godot 游戏的首次玩家输入，依据实际日志修复并继续完整验收。',
                contractHash, steps: [{
                  id: 'first-native-input', text: '运行一次 Godot 原生试玩',
                  acceptance: '实际按键输入、当前源码和真实断言均可回读；继续完整验收', status: 'in_progress',
                }],
              } };
              break;
            case 2:
              call = { name: 'run_godot', args: {
                action: 'run', frames: 2, timeoutSeconds: 30, expectedSourceSha256: sourceSha256,
              } };
              break;
            case 3: {
              const current = local!.workflows.goal(owner, sessionId)!;
              runCheckpoint = local!.store.get('goal-checkpoint', current.runtime!.checkpointId, owner);
              assert.equal(current.runtime?.noProgressCheckpoints, 0);
              assert.equal(local!.playtests.goalPlaytests(owner, current).length, 0);
              assert.deepEqual(names, ['run_godot_playtest'], 'missing supervised first-native-playtest focus');
              assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_godot_playtest' } });
              assert(text.includes('firstGodotPlaytest'));
              const props = body.tools[0].function.parameters.properties;
              assert.deepEqual(props.expectedSourceSha256.enum, [sourceSha256]);
              assert.deepEqual(body.tools[0].function.parameters.required,
                ['expectedSourceSha256', 'goal', 'assertions']);
              focused++;
              if (outcome === 'source-drift')
                await writeFile(join(project.root, 'external.txt'), 'external source changed after declaration');
              call = { name: 'run_godot_playtest', args: {
                expectedSourceSha256: sourceSha256,
                goal: 'Exercise one real Space input based on the declared current game actions',
                maxDurationSeconds: 30, maxSteps: 2,
                stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
                assertions: [{ field: 'presses', op: 'eq', value: outcome === 'failed-assertion' ? 2 : 1 }],
              } };
              break;
            }
            case 4:
              normalAfter = true;
              assert(names.includes('read_playtest_log'));
              assert(!text.includes('"firstGodotPlaytest":'));
              assert.match(text, /\\"presses\\"\s*:\s*1/u);
              if (outcome === 'failed-assertion') assert.match(text, /failed|未通过/);
              break;
            default: throw Error('Unexpected extra Main request');
          }
          if (call) assert(names.includes(call.name));
          const delta = call ? { role: 'assistant', tool_calls: [{
            index: 0, id: 'native-first-' + requests.length, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }] } : { role: 'assistant', content };
          const frame = (delta: unknown, stop: string | null) => 'data: ' + JSON.stringify({
            id: 'unbilled-first-native-fixture', object: 'chat.completion.chunk', model: 'local-fixture',
            choices: [{ index: 0, delta, finish_reason: stop }],
            ...(stop ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
          }) + '\n\n';
          const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
          captured.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
        } catch (error) {
          errors.push(String(error)); res.writeHead(500).end('first native fixture failed');
        }
      });
      try {
        await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
        api = await createApi({ dataDir: join(root, 'api'), demo: true,
          arkKey: 'unbilled-loopback-first-native',
          arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
        gatewayRequests = captureNativeGatewayBodies(api.app);
        await api.app.listen({ host: '127.0.0.1', port: 0 });
        local = await createLocalAgent({ dataDir: join(root, 'agent'),
          apiUrl: api.app.listeningOrigin, godotPath: godot, tickMs: 3600000 });
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        owner = login.user.id;
        const headers = { authorization: 'Bearer ' + login.token };
        async function good(url: string, payload?: object) {
          const response = await local!.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
          assert.equal(response.statusCode, 200, response.body); return response.json();
        }
        await good('/local/bootstrap');
        project = await good('/local/projects', { name: 'Supervised first native test', engine: 'Godot' });
        for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
        const grant = await local.engines.prepare(owner, project.id);
        await local.engines.confirm(owner, project.id, grant.grantId);
        const session = await good('/local/sessions', { projectId: project.id }); sessionId = session.id;
        const objective = '验证已有 Godot 游戏的首次玩家输入，依据实际日志修复并继续完整验收。';
        const goal = local.workflows.create(owner, sessionId, project.id, objective, 'ark', { evidencePolicy: 'playtest' });
        goalId = goal.id; contractHash = goal.contractHash!;
        local.workflows.enableSupervision(owner, sessionId);
        local.workflows.plan(owner, sessionId, project.id, {
          objective, contractHash, steps: [{
            id: 'inspect', text: '核对已有工程入口', acceptance: '读取完整源码 SHA 并决定首次验证步骤', status: 'in_progress',
          }],
        });
        const started = await good(`/local/sessions/${sessionId}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
        const deadline = Date.now() + 65000;
        while (Date.now() < deadline && local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length)
          await delay(20);
        final = local.store.get<Run>('run', started.id, owner)!;
        assert.deepEqual(errors, []);
        assert.equal(final.status, 'completed', JSON.stringify(final));
        assert.equal(focused, 1);
        const claims = local.store.list<any>('goal-execution-focus', owner).filter(c => c.firstGodotPlaytest);
        assert.equal(claims.length, 1); assert.equal(claims[0].dispatched, true);
        const nativeTools = local.store.list<ToolDetail>('tool-detail', owner).filter(t => t.name === 'run_godot_playtest');
        assert.equal(nativeTools.length, 1);
        const jobs = local.playtests.goalPlaytests(owner, goal);
        if (outcome === 'source-drift') {
          assert.equal(jobs.length, 0); assert(nativeTools[0].isError);
          assert.match(nativeTools[0].summary, /已变化|SOURCE_CHANGED/);
          assert.equal(local.workflows.goal(owner, sessionId)?.runtime?.action, 'rebase');
          assert.equal(decisions.length, 0);
        } else {
            assert.equal(jobs.length, 1);
          assert.equal(jobs[0].status, outcome === 'passed' ? 'passed' : 'failed', jobs[0].error);
          assert.equal(jobs[0].sourceSha256, sourceSha256);
          assert.equal(jobs[0].expectedSourceSha256, sourceSha256);
          assert.equal(jobs[0].inputActions, 1);
          assert.equal(jobs[0].assertions[0].observed, 1);
          assert.equal(jobs[0].assertions[0].passed, outcome === 'passed');
          assert.equal(decisions.length, 1);
          const current = local.workflows.goal(owner, sessionId)!;
          const { intent } = local.workflows.startReview(owner, sessionId, current.revision);
          reviewIntent = intent;
          local.workflows.recordReview(owner, sessionId, intent.id, {
            action: 'continue',
            summary: '首次真实输入已有日志，完整玩法与视听还需验证。继续读取原日志。',
          });
          phase = 'after-review';
          const next = await good(`/local/sessions/${sessionId}/runs`, {
            mode: 'ark', workMode: 'goal', prompt: '继续',
          });
          const resumeDeadline = Date.now() + 15000;
          while (Date.now() < resumeDeadline && local.store.get<Run>('run', next.id, owner)?.status === 'running' && !errors.length)
            await delay(20);
          resumed = local.store.get<Run>('run', next.id, owner)!;
          assert.deepEqual(errors, []); assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
          assert.equal(afterReviewRequests, 2); assert(normalAfter);
          assert.equal(local.playtests.goalPlaytests(owner, goal).length, 1);
          assert.equal(local.store.list<any>('goal-execution-focus', owner).filter(c => c.firstGodotPlaytest).length, 1);
        }
        assert.notEqual(local.workflows.goal(owner, sessionId)?.status, 'completed');
        for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(project.root, path), 'utf8'), text);
        assert.deepEqual(api.store.list('generation', owner), []);
        assert.deepEqual(api.store.list('perception-job', owner), []);
        assert.equal(local.store.list<AgentGoal>('agent-goal', owner).length, 1);
        passed = true;
      } finally {
        const evidence = {
          protocol: 'godot-first-playtest-main-fixture-v1', outcome, root, passed,
          ownerId: owner, sessionId, goalId, contractHash, project, final, resumed, sourceSha256, reviewIntent,
          requests, decisions, gatewayRequests, errors, runtime, files, runCheckpoint,
          focused, normalAfter, afterReviewRequests, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false,
          goal: local?.workflows.goal(owner, sessionId),
          jobs: local?.store.list<EngineJob>('engine-job', owner),
          playtests: local?.store.list('playtest', owner),
          tools: local?.store.list<ToolDetail>('tool-detail', owner),
        };
        await local?.app.close(); await api?.app.close();
        upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
        await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
        console.log('Godot first playtest evidence: ' + join(root, 'evidence.json'));
      }
    });
}
