// Free native Main SDK + actual browser input, file workers and closed SQLite.
// Source and protocol/model answers are explicit fixtures, never game fidelity.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { captureNativeGatewayBodies } from '../tests/native-gateway-capture.ts';
import { persistRuntimeSession } from '../apps/agent/session-runtime.ts';

const [runtime = 'source', scenario = 'ready'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['ready', 'blocked-dependency'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..'), root = await realpath(await newVerificationRun('game-validation-debt'));
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const load = (path: string) => import(pathToFileURL(join(workspace, runtime === 'source'
  ? path.replace(/\.js$/u, '.ts') : 'dist/' + path.replace(/^apps\//u, ''))).href);
const monitored = ['scripts/verify-game-validation-debt-native.mts', 'apps/agent/server.ts',
  'apps/agent/workflows.ts', 'apps/agent/long-horizon.ts', 'apps/agent/game-stage-state.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/main-preflight-focus.ts', 'apps/agent/structured-plan.ts', 'apps/agent/plan-dependency-calibration.ts',
  'apps/agent/browser-replay-focus.ts', 'apps/agent/browser-replay-workflow-evidence.ts',
  'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/browser-driver.ts',
  'apps/desktop/playtest-worker.cjs', 'dist/agent/server.js', 'dist/api/server.js'];
const identities = () => Promise.all(monitored.map(async path => {
  const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
}));
const sourceAtStart = await identities(), wires: any[] = [], errors: string[] = [],
  transitions: any[] = [], calls: any[] = [], originals: any[] = [], http: any[] = [];
let api: any, local: any, gatewayWires: any[], owner = '', token = '', project: any, session: any,
  goal: any, run: any, baseline: any, recipe: any, replayed: any, step: any, proposed: any,
  finalPlan: any, sourceBeforePlay: string, sourceAfterEdit: string, failure: string | undefined;
let turn = 0, lastCall = '';
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.map(p => text(p.text)).join('\n') : '';
const source = `<!doctype html><meta charset="utf-8"><title>Free validation debt fixture</title>
<canvas width="160" height="96"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>const state={presses:0,phase:'ready'};function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,
actions:state.presses?[ ]:[{id:'advance',label:'Advance diagnostic state',key:'SPACE',holdMs:40}]});
const c=document.querySelector('canvas').getContext('2d');c.fillStyle=state.presses?'green':'red';c.fillRect(0,0,160,96);}
addEventListener('keydown',e=>{if(e.isTrusted&&!e.repeat&&e.code==='Space'){state.presses++;state.phase='done';publish();}});
publish();</script>`;
const currentGoal = () => local.workflows.goal(owner, session.id);
const currentPlan = () => local.store.get('agent-plan', session.id, owner);
const snapshot = (stage: string) => transitions.push({ stage, goal: structuredClone(currentGoal()),
  plan: structuredClone(currentPlan()), plays: local.store.list('playtest', owner) });
const provider = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw),
      wire: any = { path: req.url, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) };
    assert.equal(req.url, '/chat/completions'); assert.equal(body.stream, true);
    wires.push(wire);
    const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n'),
      report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'),
      names = body.tools?.map((t: any) => t.function.name) || [],
      previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
    let call: [string, any] | undefined, content = '隔离验证完成；实际整款游戏、连续动作、音频与同步仍未验收。';
    wire.kind = report ? 'report' : 'main';
    if (!report) {
      turn++;
      snapshot('before-native-turn-' + turn);
      if (turn === 1) call = ['load_capabilities', { groups: ['project', 'game'] }];
      else if (turn >= 2 && turn <= 5) call = ['write_file', {
        path: 'native-progress.js', content: 'export const fixtureRevision = ' + (turn - 1) + ';\n' }];
      else if (turn === 6) {
        assert.equal(currentGoal().runtime.validationDebt, 4);
        assert.equal(currentGoal().runtime.activity.sourceChanges, 4);
        assert(currentGoal().runtime.activity.checkpointsWithoutPlaytestValidation >= 4);
        sourceBeforePlay = currentGoal().runtime.sourceVersion;
        step = { id: 'verify-current', action: 'playtest', status: 'in_progress',
          text: '核对当前版本的原输入', acceptance: '相同原命令引发断言通过；未知游戏要求继续保留',
          target: { engine: 'browser', sourceVersion: sourceBeforePlay,
            replayOf: baseline.id, replayRecipeSha256: recipe.recipeSha256 },
          expectedEvidence: [{ kind: 'playtest' }],
          ...(scenario === 'blocked-dependency' ? { dependsOn: ['required-original'] } : {}) };
        call = ['update_plan', { contractHash: goal.contractHash, steps: [
          ...(scenario === 'blocked-dependency' ? [{ id: 'required-original', action: 'read', status: 'pending',
            text: '必须先核对指定原文件', acceptance: '当前源码原文件经回读',
            target: { path: 'index.html' }, expectedEvidence: [{ kind: 'file', ref: 'index.html' }] }] : []), step] }];
      } else if (turn === 7) {
        proposed = structuredClone(currentPlan());
        if (scenario === 'ready') {
          assert(!previous().includes('"error"'), previous());
          assert.deepEqual(names, ['run_browser_playtest']);
          assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
          call = ['run_browser_playtest', { replayOf: baseline.id, expectedSourceSha256: sourceBeforePlay,
            expectedRecipeSha256: recipe.recipeSha256 }];
        } else {
          assert(previous().includes('前置阶段尚未完成'), previous());
          assert.equal(proposed.steps[0].id, 'prepare-fixture', 'Invalid phase submission must leave the original plan unchanged');
          assert.notDeepEqual(names, ['run_browser_playtest']);
          assert.equal(local.store.list('playtest', owner).length, 1);
        }
      } else if (turn === 8 && scenario === 'ready') {
        assert(previous().includes('inputReplay'), previous());
        replayed = local.store.list('playtest', owner).find((j: any) => j.inputReplay);
        assert.equal(replayed?.status, 'passed');
        assert.equal(currentGoal().runtime.validationDebt, 0);
        snapshot('current-input-receipt');
        call = ['update_plan', { contractHash: goal.contractHash,
          steps: [{ ...step, status: 'completed', expectedEvidence: [{ kind: 'playtest', ref: replayed.id }] }] }];
      } else if (turn === 9 && scenario === 'ready') {
        assert(!previous().includes('"error"'), previous()); finalPlan = structuredClone(currentPlan());
        assert(finalPlan.steps[0].completion);
        call = ['write_file', { path: 'native-progress.js', content: 'export const fixtureRevision = 5;\n' }];
      } else if (turn === 10 && scenario === 'ready') {
        assert(!previous().includes('"error"'), previous()); sourceAfterEdit = currentGoal().runtime.sourceVersion;
        assert.notEqual(sourceAfterEdit, sourceBeforePlay); assert.equal(currentGoal().runtime.validationDebt, 1);
        assert(!currentGoal().runtime.verifiedEvidence.some((e: any) => e.kind === 'playtest' && e.sourceVersion === sourceAfterEdit));
        snapshot('input-receipt-invalidated-by-edit');
      } else throw Error('Unexpected extra native Main turn ' + turn);
    }
    if (call) {
      assert(names.includes(call[0]), JSON.stringify({ turn, names, call }));
      lastCall = 'validation-debt-' + turn;
      calls.push({ id: lastCall, name: call[0], args: call[1], wireIndex: wires.length - 1 });
    }
    const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: lastCall, type: 'function',
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content };
    const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) + '\n\n';
    wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
    wire.replySha256 = sha(wire.reply); res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
  } catch (e) { errors.push(e instanceof Error ? e.stack || e.message : String(e)); if (!res.headersSent) res.writeHead(500); res.end('{}'); }
});
try {
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await (await load('apps/api/server.js')).createApi({ dataDir: join(root, 'api'), demo: true,
    arkKey: 'explicit-free-debt-fixture', arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req: any, reply: any, payload: any) => {
    if (/^\/api\/(?:perception|generations|assets)(?:\/|$)/u.test(req.url))
      http.push({ method: req.method, url: req.url, status: reply.statusCode });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id; token = login.token;
  const invoke = async (url: string, payload?: object) => {
    const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url,
      headers: { authorization: 'Bearer ' + token }, payload });
    assert.equal(r.statusCode, 200, r.body); return r.json();
  };
  await invoke('/local/bootstrap');
  project = await invoke('/local/projects', { name: 'Isolated playable verification debt', engine: 'Web' });
  await writeFile(join(project.root, 'index.html'), source);
  session = await invoke('/local/sessions', { projectId: project.id });
  goal = local.workflows.create(owner, session.id, project.id,
    '开发完整游戏；当前只是免费验证环境。须保留全部实际规则、输入、视觉身份、连续动作与音频同步验收。',
    'ark', { evidencePolicy: 'playtest' });
  const baselineRun = { id: randomUUID(), projectId: project.id, sessionId: session.id, goalId: goal.id,
    mode: 'ark', workMode: 'goal', status: 'completed', prompt: 'Declared direct unbilled baseline',
    startedAt: new Date().toISOString() };
  local.store.put('run', owner, baselineRun);
  baseline = await local.playtests.wait(owner, (await local.playtests.start(owner, project.id, session.id, {
    goal: 'One trusted input changes the diagnostic canvas and asserted state',
    maxDurationSeconds: 30, maxSteps: 2, audioSampleSeconds: 0, viewport: { width: 320, height: 240 },
    actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'advance' }],
    stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'done' }] },
    assertions: [{ field: 'presses', op: 'eq', value: 1 }], requestId: baselineRun.id + ':fixture-baseline',
  }, token, async () => {}, baselineRun.id)).id);
  assert.equal(baseline.status, 'passed', baseline.error); assert.equal(baseline.inputActions, 1);
  recipe = await local.playtests.browserRecipe(owner, baseline.id); assert(recipe);
  const chat = local.store.get('session', session.id, owner);
  chat.messages.push({ id: randomUUID(), role: 'assistant', runId: baselineRun.id, mode: 'ark',
    text: 'Declared free input baseline ' + baseline.id + '; full game remains unverified.',
    at: new Date().toISOString() });
  persistRuntimeSession(local.store, owner, chat);
  local.workflows.plan(owner, session.id, project.id, { steps: [{ id: 'prepare-fixture',
    text: '准备隔离验证环境', acceptance: '之后用原输入校准当前源码', status: 'in_progress' }] });
  run = await invoke('/local/sessions/' + session.id + '/runs', { mode: 'ark', workMode: 'goal', prompt: '继续' });
  const end = Date.now() + 90000;
  while (Date.now() < end && !errors.length && local.store.get('run', run.id, owner)?.status === 'running') await delay(10);
  run = local.store.get('run', run.id, owner); assert.deepEqual(errors, []); assert.equal(run.status, 'completed', run.error);
  assert.equal(turn, scenario === 'ready' ? 10 : 7);
  for (const j of local.store.list('playtest', owner))
    originals.push({ job: j, recipe: await local.playtests.browserRecipe(owner, j.id) });
  assert.equal(currentGoal().status, 'active'); assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
  assert.equal(local.store.list('subagent-task', owner).length, 0);
  assert(http.every(r => r.method === 'GET' && r.status === 200 &&
    r.url === '/api/generations/history?projectId=' + project.id + '&limit=100'));
  assert.equal(api.store.list('perception-job', owner).length, 0);
  assert.equal(api.store.list('generation', owner).length, 0);
} catch (e) { failure = e instanceof Error ? e.stack || e.message : String(e); }
finally {
  const rows = local?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    apiRows = api?.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  await local?.app.close(); await api?.app.close(); provider.closeAllConnections();
  if (provider.listening) await new Promise<void>(done => provider.close(() => done()));
  const sourceAtEnd = await identities();
  if (JSON.stringify(sourceAtStart) !== JSON.stringify(sourceAtEnd)) failure ||= 'Implementation bytes changed during native capture';
  const evidence = join(root, 'evidence.private.json');
  await writeFile(evidence, JSON.stringify({ protocol: 'game-validation-debt-native-v1', runtime, scenario, root, owner,
    project, session, goal, run, baseline, recipe, replayed, step, proposed, finalPlan,
    sourceBeforePlay: sourceBeforePlay!, sourceAfterEdit: sourceAfterEdit!, wires, calls,
    gatewayWires: gatewayWires!, errors, http, transitions, originals, rows, apiRows, sourceAtStart, sourceAtEnd,
    turn, failure, passed: !failure, fixtureAuthoredModelAndSource: true, directFixtureBaseline: true,
    actualMainSdk: true, actualBrowserInput: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
    wholeGameAcceptance: false }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence, runtime, scenario, passed: !failure, main: turn, failure }));
}
if (failure) process.exitCode = 1;
