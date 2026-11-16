import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { persistRuntimeSession } from '../apps/agent/session-runtime.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type { AgentPlan, PlanStep, PlaytestJob, Run, Session } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any) => typeof v === 'string' ? v : JSON.stringify(v);
const operations = ['TYPE_TEXT', 'SELECT', 'CLICK', 'PRESS_KEY', 'SCROLL_DOWN', 'SCROLL_UP', 'WAIT'];
const monitored = ['apps/agent/browser-replay-workflow-evidence.ts', 'apps/agent/browser-replay-focus.ts',
  'packages/shared/playtest-replay-evidence.ts', 'apps/agent/structured-plan.ts', 'apps/agent/workflows.ts',
  'apps/agent/server.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/playtests.ts', 'apps/agent/browser-playtest-replay.ts',
  'apps/agent/goal-execution-focus.ts', 'apps/agent/main-request-execution-candidates.ts',
  'apps/agent/main-action-arbitration.ts', 'apps/agent/goal-observer.ts', 'packages/shared/types.ts',
  'packages/shared/long-horizon.ts', 'apps/agent/browser-driver.ts', 'apps/desktop/playtest-worker.cjs',
  'apps/desktop/browser-input-command.cjs', 'packages/shared/browser-input-replay.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/structured-browser-replay-main-native.test.ts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><meta charset="utf-8"><title>Structured browser replay fixture</title>
<style>body{margin:0;height:1800px;background:#eee}header{position:fixed;left:20px;top:20px;background:white;padding:20px}
button{width:100px;height:40px}input{width:140px}select{width:120px}</style>
<header><input aria-label="Name"><select aria-label="Choice"><option value="a">Alpha</option><option value="b">Beta</option></select><button>Start</button></header>
<script type="application/json" data-lightmao-playtest></script><script>
const state={phase:'form',name:'',choice:'a',clicks:0,keys:0,scrollDowns:0,scrollUps:0};
const p=document.querySelector('[data-lightmao-playtest]');
function publish(){p.textContent=JSON.stringify({state,actions:[{id:'advance',label:'Advance',key:'SPACE',holdMs:40}]})}
function report(kind){fetch('report-'+kind+'.png',{cache:'no-store'})}
document.querySelector('input').addEventListener('input',e=>{state.name=e.target.value;state.phase='select';publish();report('type')});
document.querySelector('select').addEventListener('change',e=>{state.choice=e.target.value;state.phase='click';publish();report('select')});
document.querySelector('button').addEventListener('click',()=>{state.clicks++;state.phase='key';publish();report('click')});
addEventListener('keydown',e=>{if(e.isTrusted&&e.key===' '){e.preventDefault();state.keys++;state.phase='scroll';publish();report('key')}});
addEventListener('scroll',()=>{if(state.phase==='scroll'&&scrollY>0){state.scrollDowns++;state.phase='back';publish();report('down')}
else if(state.phase==='back'&&scrollY===0){state.scrollUps++;state.phase='waiting';publish();report('up');setTimeout(()=>{state.phase='done';publish()},500)}});
publish();</script>`;

test('ordinary Main schedules pinned browser commands, refuses ordinary or wrong-recipe completion, then calibrates original receipts',
  { skip: process.platform !== 'darwin', timeout: 180000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_STRUCTURED_BROWSER_REPLAY_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist' ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist' ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-structured-browser-replay-'));
    const sourceAtStart = await pins(), requests: any[] = [], decisions: any[] = [], inputText: any[] = [], errors: string[] = [];
    let api!: Awaited<ReturnType<typeof createApi>>, local!: Awaited<ReturnType<typeof createLocalAgent>>;
    let owner = '', session: any, project: any, baseline: PlaytestJob, ordinary: PlaytestJob;
    let recipe: any, currentSha = '', count = 0, lastCall = '', started: Run | undefined, passed = false;
    let initialPlan: AgentPlan | undefined, rejectedPlan: AgentPlan | undefined, wrongRecipePlan: AgentPlan | undefined;
    let finalPlan: AgentPlan | undefined, step: PlanStep;
    const directChecks: any[] = [], originals: any[] = [];
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        if (req.url === '/api/v1/systemone') {
          assert.equal(started, undefined, 'replay must not request new input decisions');
          const operation = operations[decisions.length % operations.length];
          assert(decisions.length < 14);
          const reply = JSON.stringify({ requestId: 'unpaid-structured-browser-' + decisions.length, model: 'unpaid-local-fixture',
            answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
              const entries = Object.entries(q.criteria) as [string, any][];
              const choice = id === 'operation' ? operation : id === 'select_target'
                ? entries.find(([, c]) => c.value === 'b')![0] : entries[0][0];
              return [id, { type: 'choice', choice, confidence: 1,
                probabilities: Object.fromEntries(entries.map(([k]) => [k, Number(k === choice)])) }];
            })) });
          decisions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert.equal(req.url, '/chat/completions');
        if (!started) {
          const reply = JSON.stringify({ choices: [{ message: { content: '{"text":"LightMao"}' } }] });
          inputText.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        const wire: any = { body: raw, sha256: sha(raw) }; requests.push(wire);
        const report = JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
        const names = body.tools?.map((t: any) => t.function.name) || [];
        const contractHash = local.workflows.goal(owner, session.id)?.contractHash;
        const previous = () => text(body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall)?.content);
        let call: [string, object] | undefined;
        let content = '浏览器命令阶段已校准，完整游戏、视听和事件同步仍需继续。';
        if (report) content = JSON.stringify({ summary: content });
        else switch (++count) {
          case 1: call = ['read_playtest_log', { jobId: baseline.id, view: 'recipe' }]; break;
          case 2:
            assert(previous().includes(recipe.recipeSha256));
            step = { id: 'replay', status: 'in_progress', action: 'playtest', text: '核对修正版本', acceptance: '沿用原输入通过',
              target: { engine: 'browser', sourceVersion: currentSha, replayOf: baseline.id, replayRecipeSha256: recipe.recipeSha256 },
              expectedEvidence: [{ kind: 'playtest' }] };
            call = ['update_plan', { contractHash, steps: [step] }]; break;
          case 3:
            initialPlan = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(names, ['run_browser_playtest']);
            assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'run_browser_playtest' } });
            assert.deepEqual(body.tools[0].function.parameters.properties.replayOf.enum, [baseline.id]);
            assert.deepEqual(body.tools[0].function.parameters.properties.expectedRecipeSha256.enum, [recipe.recipeSha256]);
            call = ['run_browser_playtest', { replayOf: baseline.id, expectedSourceSha256: currentSha, expectedRecipeSha256: recipe.recipeSha256 }];
            break;
          case 4:
            assert(previous().includes('inputReplay'));
            call = ['update_plan', { contractHash, steps: [{ ...step, status: 'completed',
              expectedEvidence: [{ kind: 'playtest', ref: ordinary.id }] }] }];
            break;
          case 5: {
            assert.match(previous(), /结构化目标|原输入/u);
            rejectedPlan = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(rejectedPlan, initialPlan);
            const replayed = local.store.list<PlaytestJob>('playtest', owner).find(j => j.inputReplay)!;
            call = ['update_plan', { contractHash, steps: [{ ...step, status: 'completed',
              target: { ...step.target, replayRecipeSha256: sha('wrong recipe') },
              expectedEvidence: [{ kind: 'playtest', ref: replayed.id }] }] }];
            break;
          }
          case 6: {
            assert.match(previous(), /结构化目标|原输入/u);
            wrongRecipePlan = local.workflows.view(owner, session.id).plan;
            assert.deepEqual(wrongRecipePlan, initialPlan);
            const replayed = local.store.list<PlaytestJob>('playtest', owner).find(j => j.inputReplay)!;
            call = ['update_plan', { contractHash, steps: [{ ...step, text: 'another explanation', status: 'completed',
              expectedEvidence: [{ kind: 'playtest', ref: replayed.id }] }] }];
            break;
          }
          case 7:
            assert(!previous().includes('"error"'), previous());
            finalPlan = local.workflows.view(owner, session.id).plan;
            assert.equal(finalPlan?.steps[0].completion?.evidence[0].replay?.scope, 'same-browser-input-commands');
            assert.equal(finalPlan?.steps[0].completion?.evidence[0].replay?.mediaFidelityVerified, false);
            break;
          default: throw Error('Unexpected extra Main request');
        }
        if (call) assert(names.includes(call[0]), `${call[0]} unavailable: ${names}`);
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: lastCall = 'browser-plan-' + count,
          function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'unpaid-browser-phase-fixture', choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } } : {}),
        }) + '\n\n';
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
      } catch (e) { errors.push(String(e)); if (!res.headersSent) res.writeHead(500); res.end('{}'); }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-browser-phase',
      arkBase: `http://127.0.0.1:${(upstream.address() as any).port}` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      const inject = async (method: 'POST' | 'GET', url: string, payload?: object) => {
        const res = await local.app.inject({ method, url, headers, payload });
        assert.equal(res.statusCode, 200, res.body); return res.json();
      };
      await inject('GET', '/local/bootstrap');
      project = await inject('POST', '/local/projects', { name: 'Structured browser replay fixture', engine: 'Web' });
      await writeFile(join(project.root, 'index.html'), source);
      for (const kind of ['type', 'select', 'click', 'key', 'down', 'up'])
        await writeFile(join(project.root, 'report-' + kind + '.png'),
          encodePng({ width: 1, height: 1, data: Buffer.from([1, 2, 3, 255]) }));
      session = await inject('POST', '/local/sessions', { projectId: project.id });
      const goal = local.workflows.create(owner, session.id, project.id, '基于录屏完成完整游戏，修正后沿用原输入并验收视听。', 'ark', { evidencePolicy: 'playtest' });
      const baselineRun = randomUUID();
      local.store.put('run', owner, { id: baselineRun, projectId: project.id, sessionId: session.id, goalId: goal.id,
        mode: 'ark', workMode: 'goal', status: 'completed', prompt: 'unpaid direct browser baseline', startedAt: new Date().toISOString() } as Run);
      const request = { goal: 'Fill, select, click, press, scroll down/up, then wait',
        maxSteps: 10, maxDurationSeconds: 30, audioSampleSeconds: 0, viewport: { width: 800, height: 600 },
        stopWhen: { after: [{ field: 'choice', op: 'eq', value: 'b' }], all: [{ field: 'phase', op: 'eq', value: 'done' }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'click', timing: 'ever' },
          { field: 'name', op: 'eq', value: 'LightMao' }, { field: 'keys', op: 'eq', value: 1 },
          { field: 'scrollDowns', op: 'eq', value: 1 }, { field: 'scrollUps', op: 'eq', value: 1 }] };
      const play = async (id: string) => local.playtests.wait(owner, (await local.playtests.start(owner, project.id,
        session.id, { ...request, requestId: baselineRun + ':' + id }, login.token, async () => {}, baselineRun)).id);
      baseline = await play('baseline'); assert.equal(baseline.status, 'passed', baseline.error);
      recipe = await local.playtests.browserRecipe(owner, baseline.id); assert(recipe);
      await writeFile(join(project.root, 'index.html'), source + '\n<!-- changed source fixture -->\n');
      ordinary = await play('ordinary-current'); assert.equal(ordinary.status, 'passed', ordinary.error);
      currentSha = ordinary.sourceSha256; assert.notEqual(currentSha, baseline.sourceSha256);
      const chat = local.store.get<Session>('session', session.id, owner)!;
      chat.messages.push({ id: randomUUID(), role: 'assistant', runId: baselineRun,
        text: `免费直接浏览器基线 ${baseline.id}；当前普通对照 ${ordinary.id}；均已执行七条真实命令。`,
        at: new Date().toISOString(), mode: 'ark' });
      persistRuntimeSession(local.store, owner, chat);
      const runner = createPlaytestTools({ service: local.playtests, owner, project: project.id, session: session.id, run: baselineRun,
        token: login.token, runs: new Set([baselineRun]), allowed: ['run_browser_playtest'],
        authorize: async () => {}, authorizeGodot: async () => {} }).find(t => t.name === 'run_browser_playtest')!;
      for (const args of [
        { replayOf: baseline.id, expectedSourceSha256: currentSha, expectedRecipeSha256: sha('wrong') },
        { ...request, expectedRecipeSha256: recipe.recipeSha256 },
      ]) {
        const before = local.store.list('playtest', owner).length, result = await runner.execute('negative-' + directChecks.length, args);
        assert.equal(result.details.failed, true); assert.equal(local.store.list('playtest', owner).length, before);
        directChecks.push({ args, result, before, after: before });
      }
      local.workflows.plan(owner, session.id, project.id, { steps: [{ id: 'inspect', action: 'read', target: { path: 'index.html' },
        status: 'in_progress', text: '了解原配方', acceptance: '获取原证据', expectedEvidence: [{ kind: 'file', ref: 'index.html' }] }] });
      started = await inject('POST', `/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
      const deadline = Date.now() + 60000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', started!.id, owner)?.status === 'running') await delay(20);
      const final = local.store.get<Run>('run', started!.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
      assert.equal(count, 7); assert(finalPlan && rejectedPlan && wrongRecipePlan);
      const plays = local.store.list<PlaytestJob>('playtest', owner), replayed = plays.find(j => j.inputReplay)!;
      assert.equal(plays.length, 3); assert.equal(replayed.status, 'passed', replayed.error);
      assert.equal(replayed.inputActions, 4); assert.equal(replayed.inputReplay?.confirmedCommands, 7);
      assert.equal(replayed.requestIds.length, 0); assert.equal(decisions.length, 14); assert.equal(inputText.length, 2);
      assert.equal(local.workflows.goal(owner, session.id)?.status, 'active');
      assert.equal(api.store.list('perception-job', owner).length, 0); assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(local.store.list('subagent-task', owner).length, 0);
      for (const j of plays) originals.push({ job: j, recipe: await local.playtests.browserRecipe(owner, j.id) });
      passed = true;
    } finally {
      const records = Object.fromEntries(['run', 'playtest', 'browser-playtest-request', 'game-preview',
        'trace-event', 'trace-head', 'trace-payload', 'tool-detail', 'tool-payload', 'agent-plan', 'agent-goal']
        .map(kind => [kind, local.store.list(kind, owner)]));
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await pins(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: 'structured-browser-replay-main-v1', runtime, root, owner, session, project,
        sourceAtStart, sourceAtEnd, requests, decisions, inputText, gatewayWires, errors, count, records,
        initialPlan, rejectedPlan, wrongRecipePlan, finalPlan, directChecks, originals, passed,
        fixtureAuthored: true, paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false }, null, 2),
        { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, runtime, count, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
