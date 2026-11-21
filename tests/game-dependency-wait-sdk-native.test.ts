import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, writeFile, cp, symlink, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { GameCollaborationOrchestrator } from '../apps/agent/game-collaboration-orchestrator.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { gamePlaytestExecutionContext } from '../apps/agent/game-playtest-execution-context.ts';
import { playtestTraceContext } from '../apps/agent/playtest-trace.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { setTimeout as delay } from 'node:timers/promises';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text ?? '').join('\n') : JSON.stringify(v);
const rules = 'export function attack(state){if(state.hp<=0)return null;state.hp-=2;' +
  'return {entityId:"fixture-enemy",hp:state.hp,phase:"hit",timeSeconds:0.125};}\n';
const feedback = 'import{attack}from"../gameplay/rules.js";' +
  'export function feedback(state,canvas){const hit=attack(state);if(!hit)return null;' +
  'canvas.clearRect(0,0,100,20);canvas.fillStyle="#ff2244";canvas.fillRect(0,0,state.hp*10,8);return hit;}' +
  'export async function sound(hit){if(!hit)return null;const ctx=new AudioContext();await ctx.resume();' +
  'const osc=ctx.createOscillator();const gain=ctx.createGain();osc.frequency.value=440;' +
  'gain.gain.setValueAtTime(0.2,ctx.currentTime);gain.gain.linearRampToValueAtTime(0,ctx.currentTime+0.3);' +
  'osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+0.3);return "fixture-hit";}\n';
const runtime = process.env.LIGHTMAO_WAIT_NATIVE_RUNTIME ?? 'source';

test('unbilled native SDK consumes host-released dependency and actual browser input produces pixels and audio',
  { skip: process.platform !== 'darwin', timeout: 180000 }, async t => {
    assert(['source', 'dist'].includes(runtime));
    const workspace = resolve(import.meta.dirname, '..');
    const dir = await realpath(await mkdtemp('/tmp/lm-wait-sdk-native-'));
    const monitored = ['apps/agent/game-dependency-graph.ts', 'apps/agent/game-dependency-wait.ts',
      'apps/agent/game-collaboration-orchestrator.ts', 'apps/agent/collaboration.ts',
      'apps/agent/subagent-dependency-delivery.ts', 'apps/agent/subagent-task-context.ts',
      'apps/agent/game-functional-slices.ts', 'apps/agent/game-functional-slice-contract.ts',
      'apps/agent/game-functional-slice-evidence.ts', 'apps/agent/game-playtest-execution-context.ts',
      'apps/agent/playtest-execution-boundary.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/playtests.ts',
      'apps/agent/playtest-trace.ts',
      'apps/agent/game-contract-format.ts', 'apps/agent/subagent-result-wait.ts',
      'apps/agent/resource-leases.ts', 'dist/runtime/file-worker.cjs',
      'dist/runtime/project-fingerprint-worker.cjs', 'dist/agent/isolation-broker.js',
      'dist/agent/server.js', 'dist/api/server.js', 'apps/desktop/playtest-worker.cjs',
      'apps/desktop/playtest-audio-recorder.cjs', 'apps/desktop/playtest-audio-preload.cjs',
      'apps/desktop/playtest-observer-preload.cjs', 'packages/shared/collaboration.ts',
      'tests/game-dependency-wait-sdk-native.test.ts'];
    const identities = async () => Promise.all(monitored.map(async path => {
      const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
    }));
    const before = await identities();
    let bindings: any = { createLocalAgent, GameCollaborationOrchestrator, ProjectService,
      IsolatedExecutor, createProjectTools, ToolContextArchive, BrowserDriver, createPlaytestTools,
      gamePlaytestExecutionContext, playtestTraceContext };
    if (runtime === 'dist') {
      const original = await readFile(join(workspace, 'dist/agent/server.js'));
      const exports = '\nexport {GameCollaborationOrchestrator,ProjectService,IsolatedExecutor,createProjectTools,ToolContextArchive,BrowserDriver,createPlaytestTools,gamePlaytestExecutionContext,playtestTraceContext};\n';
      const facade = join(dir, 'installation/dist/agent/wait-native.mjs');
      for (const path of ['dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs',
        'dist/agent/isolation-broker.js',
        'dist/agent/engine-worker.js', ...Object.values(BROWSER_RUNTIME_FILES)]) {
        const target = join(dir, 'installation', path);
        await mkdir(dirname(target), { recursive: true }); await cp(join(workspace, path), target);
      }
      await symlink(join(workspace, 'node_modules'), join(dir, 'installation/node_modules'), 'dir');
      const copy = Buffer.concat([original, Buffer.from(exports)]);
      await writeFile(facade, copy, { flag: 'wx', mode: 0o600 });
      await writeFile(join(dir, 'runtime-export-adapter.mjs'), copy, { flag: 'wx', mode: 0o600 });
      bindings = await import(pathToFileURL(facade).href);
    }
    let api: any, local: any, executor: any, driver: any, owner = '';
    const errors: string[] = [], wires: any[] = [], events: any[] = [], pages: any[] = [];
    const states = new Map<string, { field: string; offset: number; stage: number; call?: any }>();
    const provider = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        assert(system.includes('你是 LightMao 的独立子 Agent'), 'No autonomous Main or paid external provider');
        const context = JSON.parse(system.split('<role_task_context data_only="true">')[1].split('</role_task_context>')[0]);
        const original = local.store.get('subagent-task', context.taskId, owner);
        assert(original, 'Actual task context must identify an owner-scoped task');
        const task = local.collaboration.get(owner, original.projectId, context.taskId);
        const state = states.get(task.id) ?? { field: task.role.id === 'framework'
          ? 'dependency-preparation' : task.role.id === 'gameplay' ? 'functional-slices' : '',
          offset: 0, stage: 0 };
        states.set(task.id, state);
        if (state.call) {
          const detail = local.store.list('tool-detail', owner).find((d: any) => d.toolCallId === state.call.id);
          assert(detail && !detail.isError, JSON.stringify(detail));
          if (state.call.name === 'read_subagent_task_context') {
            const payload = JSON.parse(local.store.get('tool-payload', detail.id, owner).text);
            const page = JSON.parse(text(payload.result.content));
            const received = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === state.call.id);
            assert(received && text(received.content).includes(page.text), 'Original page survives SDK/API transport');
            pages.push({ taskId: task.id, detail, page });
            state.offset = page.nextOffset;
            if (page.complete) {
              state.field = state.field === 'dependency-preparation' ? 'consumed-dependencies' :
                state.field === 'consumed-dependencies' ? 'functional-slices' :
                  state.field === 'functional-slices' ? 'functional-slice:attack' : '';
              state.offset = 0;
            }
          }
        }
        const names = body.tools.map((tool: any) => tool.function.name);
        let call: any;
        if (task.role.id === 'assets') call = undefined;
        else if (state.field) call = { name: 'read_subagent_task_context', args: {
          packageRef: task.contextPackage.ref, field: state.field, offset: state.offset } };
        else {
          state.stage++;
          call = state.stage === 1 ? { name: 'read_file', args: { path: task.role.id === 'framework'
            ? 'gameplay/rules.js' : 'docs/game-contract.json' } }
            : state.stage === 2 ? { name: 'write_file', args: { path: task.writePaths[0],
              content: task.role.id === 'gameplay' ? rules : feedback } }
            : { name: 'submit_subagent_source', args: { summary: 'Exact fixture module; source only.',
              remaining: ['Whole game reference pixels, continuous motion and complete synchronized audio remain unverified.'] } };
          assert(state.stage <= 3, 'Source submission must yield');
        }
        if (call) { assert(names.includes(call.name)); call.id = 'wait-sdk-' + wires.length; state.call = call; }
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content: 'No asset production in this unbilled transport fixture; full responsibility remains incomplete.' };
        const frame = (delta: any, finish: any) => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n';
        const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wires.push({ taskId: task.id, roleId: task.role.id, body: raw, sha256: sha(raw), reply, replySha256: sha(reply), call });
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) { errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('{}'); }
    });
    t.after(async () => {
      await writeFile(join(dir, 'attempt.private.json'), JSON.stringify({ runtime, identities: before,
        errors, wires, events, pages,
        tasks: local?.store.list('subagent-task', owner) }, null, 2), { mode: 0o600 });
      t.diagnostic('Attempt capture: ' + dir);
      if (errors.length) {
        t.diagnostic('Fixture transport failures: ' + JSON.stringify(errors));
        await writeFile(join(dir, 'failure.private.json'), JSON.stringify({ runtime, identities: before,
          errors, wires, events, pages }, null, 2), { mode: 0o600 });
      }
      await driver?.close(); await executor?.close(); await local?.app.close(); await api?.app.close();
      provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()));
    });
    await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
    const makeApi: typeof createApi = runtime === 'source' ? createApi :
      (await import(pathToFileURL(join(workspace, 'dist/api/server.js')).href)).createApi;
    api = await makeApi({ dataDir: join(dir, 'api'), demo: true, arkKey: 'unbilled-wait-fixture',
      arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
    const gateway = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await bindings.createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    const invoke = async (url: string, payload?: any) => {
      const result = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
      assert.equal(result.statusCode, 200, result.body); return result.json();
    };
    await invoke('/local/bootstrap');
    const project = await invoke('/local/projects', { name: 'Unbilled dependency slice', engine: 'Web' });
    const session = await invoke('/local/sessions', { projectId: project.id });
    let goal = local.workflows.create(owner, session.id, project.id,
      '复刻参考视频完整游戏；本隔离验证只检查宿主依赖与真实输入反馈，整款验收仍待证据。',
      'ark', { evidencePolicy: 'playtest' });
    const parent = { id: randomUUID(), sessionId: session.id, projectId: project.id, goalId: goal.id,
      status: 'running', workMode: 'goal', mode: 'ark', prompt: goal.objective, text: '',
      startedAt: new Date().toISOString(), referenceIds: [] };
    local.store.put('run', owner, parent);
    local.traces.start({ owner, project: project.id, session: session.id, run: parent.id }, { goalId: goal.id });
    goal = local.store.put('agent-goal', owner, { ...goal, currentRunId: parent.id });
    executor = new bindings.IsolatedExecutor(join(dir, 'agent'));
    assert((await executor.ready()).available);
    const projects = new bindings.ProjectService(local.store, join(dir, 'agent'));
    const declaration = {
      id: 'attack', title: 'Unbilled integrated fixture input feedback', engine: 'web',
      moduleIds: ['rules', 'feedback', 'main'], eventIds: ['hit'], integrationPaths: ['index.html'],
      initialConditions: [{ field: 'hp', op: 'eq', value: 6 }],
      playerInputs: [{ id: 'attack', intent: 'Use the observed Attack fixture button',
        actionId: 'game:attack', operation: 'PRESS_KEY', when: [{ field: 'hp', op: 'eq', value: 6 }] }],
      checks: [
        { id: 'hp', kind: 'behavior', inputIds: ['attack'], expectation: 'Original state reports hp 4',
          assertion: { field: 'hp', op: 'eq', value: 4 }, expectedEvidence: 'original-state-observation' },
        { id: 'pixels', kind: 'render', inputIds: ['attack'], expectation: 'Original rendered canvas changes',
          captureTargetId: 'attack-frame', when: [{ field: 'hp', op: 'eq', value: 4 }],
          expectedEvidence: 'original-rendered-pixels' },
        { id: 'pcm', kind: 'audio', inputIds: ['attack'], expectation: 'Original recorder captures audible samples',
          when: [{ field: 'hp', op: 'eq', value: 4 }], expectedSignal: 'audible', expectedEvidence: 'original-pcm' },
      ],
      unknowns: ['Full game, original character and motion fidelity, event identity and AV synchronization remain unproven.'],
    };
    const contract = JSON.stringify({ observedFacts: ['Fixture input reduces enemy HP by two; no reference observation claimed.'],
      entry: 'index.html', modules: { rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
        feedback: { path: 'runtime/feedback.js', owner: 'framework', dependsOn: ['rules'] },
        main: { path: 'index.html', owner: 'main' } },
      events: { hit: { producer: { path: 'gameplay/rules.js', method: 'attack' },
        consumers: [{ path: 'runtime/feedback.js', method: 'feedback' }],
        payload: { entityId: 'stable fixture entity ID', hp: 'number', phase: 'hit',
          timeSeconds: 'number; seconds' } } }, functionalSlices: [declaration] });
    const writer = bindings.createProjectTools(project.root, ['write_file'], executor)[0];
    const args = { path: 'docs/game-contract.json', content: contract }, call = { id: 'fixture-contract', name: 'write_file', arguments: args };
    const result = await writer.execute(call.id, args, new AbortController().signal);
    new bindings.ToolContextArchive(local.store).save({ ownerId: owner, projectId: project.id,
      sessionId: session.id, runId: parent.id }, call, result, false, new Date().toISOString());
    const options = { store: local.store, dataDir: join(dir, 'agent'), collaboration: local.collaboration,
      projects, executor, report: (_name: any, data: any) => {
        events.push(data); local.traces.event(owner, parent.id, 'host.auto_delegation', data);
      } };
    const orchestrator = new bindings.GameCollaborationOrchestrator(options);
    const input = { owner, token: login.token, project: project.id, session: session.id, parentRun: parent.id,
      goalId: goal.id, mode: 'ark', engine: 'web', objective: goal.objective, referenceIds: [], authorized: true };
    const initial = await orchestrator.ensure(input);
    assert.equal(initial.status, 'started', initial.reason);
    assert.equal(initial.functionalSlices.slices.length, 1);
    assert(initial.functionalSlices.slices[0].checks.every((check: any) => check.status === 'unknown'));
    assert.equal(initial.functionalSlices.grantsAcceptance, false);
    const reserved = initial.dependencyWaiting[0].taskId;
    const producer = local.collaboration.tasks(owner, session.id).find((t: any) => t.role.id === 'gameplay');
    let submitted = await local.collaboration.wait(owner, project.id, producer.id, 25);
    for (let n = 0; n < 3 && ['queued', 'running'].includes(submitted.status) && !errors.length; n++)
      submitted = await local.collaboration.wait(owner, project.id, producer.id, 25);
    assert.equal(submitted.status, 'reported', submitted.summary);
    assert(submitted.sourceSubmission); assert.equal(local.store.get('subagent-task', reserved, owner), undefined);
    await orchestrator.ensure(input); assert(!wires.some(w => w.roleId === 'framework'));
    await local.collaboration.verify(owner, project.id, parent.id, producer.id);
    await local.collaboration.merge(owner, project.id, parent.id, producer.id, new AbortController().signal);
    const restarted = new bindings.GameCollaborationOrchestrator(options);
    await restarted.ensure(input);
    let consumer = await local.collaboration.wait(owner, project.id, reserved, 25);
    // Complete original slice fields add actual SDK request boundaries. Keep
    // the existing 180-second test deadline and bounded native wait API, while
    // allowing the source submission already in flight to settle.
    for (let n = 0; n < 4 && ['queued', 'running'].includes(consumer.status) && !errors.length; n++)
      consumer = await local.collaboration.wait(owner, project.id, reserved, 25);
    assert.equal(consumer.status, 'reported', consumer.summary);
    assert(consumer.sourceSubmission && consumer.dependencyPreparation && consumer.consumedDependencies);
    for (const taskId of [producer.id, reserved]) {
      const indexPages = pages.filter(page => page.taskId === taskId && page.page.field === 'functional-slices');
      assert(indexPages.at(-1)?.page.complete);
      const requirements = JSON.parse(indexPages.map(page => page.page.text).join(''));
      assert.equal(requirements.originalContract.ref, initial.functionalSlices.originalContract.ref);
      assert.equal(requirements.originalContract.sourceSha256, initial.sourceSha256,
        'the original slice source is separate from the new consumer snapshot');
      assert(requirements.slices[0].checks.every((check: any) => check.status === 'unknown'));
      const slicePages = pages.filter(page => page.taskId === taskId && page.page.field === 'functional-slice:attack');
      assert(slicePages.at(-1)?.page.complete);
      const original = JSON.parse(slicePages.map(page => page.page.text).join(''));
      assert.deepEqual(original.declaration, declaration);
      assert.equal(original.sha256, sha(JSON.stringify(declaration)));
      assert.deepEqual(original.modules.map((module: any) => module.owner), ['gameplay', 'framework', 'main']);
      assert.deepEqual(original.events[0].interface, JSON.parse(contract).events.hit);
    }
    for (const field of ['dependency-preparation', 'consumed-dependencies']) {
      const selected = pages.filter(p => p.taskId === reserved && p.page.field === field);
      assert(selected.at(-1)?.page.complete);
      assert.equal(JSON.parse(selected.map(p => p.page.text).join('')).taskId ??
        JSON.parse(selected.map(p => p.page.text).join('')).preparation.taskId, reserved);
    }
    await local.collaboration.verify(owner, project.id, parent.id, reserved);
    await local.collaboration.merge(owner, project.id, parent.id, reserved, new AbortController().signal);
    await executor.file(project.root, true, 'write_file', { path: 'index.html', content: `<!doctype html>
<button>Attack fixture</button><canvas width="100" height="20"></canvas><script data-lightmao-playtest type="application/json"></script>
<script type="module">import{feedback,sound}from"./runtime/feedback.js";const state={hp:6,sound:null};
const publish=()=>document.querySelector("[data-lightmao-playtest]").textContent=JSON.stringify({state,actions:state.hp===6?[{id:"attack",label:"Attack fixture",key:"SPACE",holdMs:20}]:[]});
const attack=async()=>{const hit=feedback(state,document.querySelector("canvas").getContext("2d"));state.sound=await sound(hit);publish();};
document.querySelector("button").onclick=attack;addEventListener("keydown",e=>{if(e.isTrusted&&!e.repeat&&e.key===" "&&state.hp===6)void attack();});publish();</script>` });
    const preview = await local.playtests.createPreview(owner, project.id, 'index.html', async () => {});
    driver = new bindings.BrowserDriver(join(dir, 'browser-profile'));
    await driver.init(preview.url);
    let observation = await driver.observe();
    for (let n = 0; n < 50 && observation.gameState?.hp !== 6; n++) observation = await driver.observe();
    assert.equal(observation.gameState?.hp, 6);
    const shotBefore = await driver.screenshot(observation.id);
    const audioStart = await driver.startAudioCapture({ maxSeconds: 3 });
    assert.equal(audioStart.status, 'started', audioStart.reason);
    const button = observation.actions.find((a: any) => a.label === 'Attack fixture'); assert(button);
    const inputReceipt = await driver.act(observation.id, button.id);
    observation = inputReceipt.observation;
    for (let n = 0; n < 50 && observation.gameState?.sound !== 'fixture-hit'; n++) {
      await delay(20); observation = await driver.observe();
    }
    assert.equal(observation.gameState.hp, 4);
    assert.equal(observation.gameState.sound, 'fixture-hit');
    const shotAfter = await driver.screenshot(observation.id);
    assert.notEqual(sha(Buffer.from(shotBefore.base64, 'base64')), sha(Buffer.from(shotAfter.base64, 'base64')));
    await delay(400); // Collect the fixture's 300 ms envelope before stopping the actual recorder.
    const audioCapture = await driver.finishAudioCapture();
    assert.equal(audioCapture.status, 'captured', audioCapture.reason);
    assert.equal(audioCapture.silent, false); assert(audioCapture.peak > 0.01);
    assert.deepEqual(await driver.diagnostics(), { errors: [] });
    assert.deepEqual(errors, []); assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(local.workflows.goal(owner, session.id).status, 'active');
    await restarted.ensure(input);
    assert.equal(local.collaboration.tasks(owner, session.id).filter((t: any) => t.id === reserved).length, 1);
    assert.deepEqual(await identities(), before, 'Runtime implementation stays fixed throughout capture');
    await writeFile(join(dir, 'before.png'), Buffer.from(shotBefore.base64, 'base64'), { mode: 0o600 });
    await writeFile(join(dir, 'after.png'), Buffer.from(shotAfter.base64, 'base64'), { mode: 0o600 });
    await writeFile(join(dir, 'audio.wav'), Buffer.from(audioCapture.wavBase64, 'base64'), { mode: 0o600 });
    // Actual integrated playtest and check-specific Main tools. The host
    // context reads the real authenticated API bootstrap, original Goal,
    // dispatch and integrated/consumed dependency records. Main organization
    // remains hand driven in this fixture.
    const context = bindings.gamePlaytestExecutionContext({
      store: local.store, owner, projectId: project.id, sessionId: session.id, runId: parent.id, goalId: goal.id,
      backend: api.app.listeningOrigin, hostRuntimeVersion: sha(await readFile(join(workspace,
        runtime === 'dist' ? 'dist/agent/server.js' : 'apps/agent/server.ts'))),
      readProject: () => projects.requireAccess(project.id, owner, false, project.root),
      readBootstrap: async () => {
        const response = await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
        assert.equal(response.statusCode, 200, response.body); return response.json();
      },
      readContract: () => executor.file(project.root, false, 'read_file', { path: 'docs/game-contract.json' }),
    });
    const tools = (selectedSession = session.id) => bindings.createPlaytestTools({
      service: local.playtests, owner, project: project.id, session: selectedSession, run: parent.id,
      token: login.token, allowed: ['run_browser_playtest', 'read_playtest_log'],
      runs: new Set([parent.id]), executionContext: context,
      authorize: async () => {}, authorizeGodot: async () => {},
    });
    const actual = await tools()[0].execute('integrated-slice-native', {
      entry: 'index.html', goal: 'Exercise the actual integrated declared fixture slice',
      maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, audioSampleSeconds: 3,
      actionRules: [{ actionId: 'attack', when: [{ field: 'hp', op: 'eq', value: 6 }] }],
      stopWhen: { all: [{ field: 'hp', op: 'eq', value: 4 }], holdMs: 400 },
      captureTargets: [{ id: 'attack-frame', all: [{ field: 'hp', op: 'eq', value: 4 }] }],
      assertions: [{ field: 'hp', op: 'eq', value: 4 }],
    });
    assert.deepEqual(actual.details, {}, text(actual.content));
    const playtest = local.store.list('playtest', owner).find((job: any) => job.runId === parent.id)!;
    assert.equal(playtest.status, 'passed', playtest.error);
    assert.equal(playtest.inputActions, 1);
    assert.equal(playtest.executionBoundary.status, 'stable', JSON.stringify(playtest.executionBoundary));
    const slicePages: any[] = [], checks: any[] = [];
    const frozen = local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? OR kind=? ORDER BY kind,id')
      .all('playtest-execution-%', 'game-functional-slice-contract-v1');
    for (const checkId of ['hp', 'pixels', 'pcm']) {
      let offset = 0, snapshot: string | undefined, full = '';
      do {
        const result = await tools()[1].execute('slice-check-' + checkId + '-' + offset, {
          jobId: playtest.id, view: 'functional-slice', sliceSelection: { sliceId: 'attack', checkId },
          offset, ...(snapshot ? { snapshot } : {}),
        });
        assert.deepEqual(result.details, {}, text(result.content));
        const page = JSON.parse(text(result.content)); slicePages.push(page);
        assert.equal(page.status, 'unknown'); assert.equal(page.grantsAcceptance, false);
        assert(page.text.length <= 3000);
        assert(bindings.playtestTraceContext(page)?.includes(page.text), 'Exact check page survives Main context');
        assert.equal(page.offset, offset);
        full += page.text; snapshot = page.snapshot;
        if (page.complete) break;
        assert(page.nextOffset > offset); offset = page.nextOffset;
      } while (true);
      const check = JSON.parse(full);
      assert.deepEqual(check.declaration, declaration);
      assert.equal(check.initialConditionsObserved, true);
      assert.equal(check.inputs[0].matchingCommandCount, 1);
      assert.equal(check.inputs[0].firstOriginalOccurrence.command.operation, 'PRESS_KEY');
      assert.equal(check.dependencies.length, 2);
      assert(check.dependencies.some((dependency: any) => dependency.consumption));
      assert.equal(check.wholeGameVerified, false); assert.equal(check.grantsAcceptance, false);
      if (checkId === 'hp') assert.equal(check.evidence.archive.state.hp, 4);
      if (checkId === 'pixels') assert(check.evidence.pixels.bytes > 0);
      if (checkId === 'pcm') {
        assert(check.evidence.candidates.length);
        assert(check.evidence.candidates.some((candidate: any) => candidate.pcm.peak > 0.01));
      }
      checks.push(check);
    }
    const invalid = await tools(randomUUID())[1].execute('foreign-slice', {
      jobId: playtest.id, view: 'functional-slice', sliceSelection: { sliceId: 'attack', checkId: 'hp' },
    });
    assert.equal(invalid.details.failed, true);
    const stale = await tools()[1].execute('stale-slice', {
      jobId: playtest.id, view: 'functional-slice', sliceSelection: { sliceId: 'attack', checkId: 'hp' },
      offset: 1, snapshot: 'f'.repeat(64),
    });
    assert.equal(stale.details.failed, true);
    const originalTrace = join(dir, 'agent/playtests', owner, playtest.id, 'trace.json');
    const retainedTrace = join(dirname(originalTrace), 'retained-trace.json');
    await rename(originalTrace, retainedTrace);
    const missing = await local.playtests.functionalSliceCheck(owner, playtest.id,
      { sliceId: 'attack', checkId: 'hp' }, context);
    assert.equal(missing.status, 'unknown'); assert.equal(missing.reason, 'original-execution-boundary-not-stable');
    await rename(retainedTrace, originalTrace);
    assert.deepEqual(local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? OR kind=? ORDER BY kind,id')
      .all('playtest-execution-%', 'game-functional-slice-contract-v1'), frozen);
    const unbound = await local.playtests.functionalSliceCheck(owner, playtest.id,
      { sliceId: 'attack', checkId: 'hp' });
    assert.equal(unbound.reason, 'authenticated-host-context-unavailable');
    await assert.rejects(() => local.playtests.functionalSliceCheck(owner, playtest.id,
      { sliceId: 'attack', checkId: 'undeclared-check' }, context), /检查ID不属于原切片/u);
    // Change only this newly created free fixture after retaining the original
    // successful pages. Leave it changed; no old execution record is repaired.
    await executor.file(project.root, true, 'write_file', { path: 'new-unverified-note.md',
      content: 'Added after this original execution; current-source slice read must refuse.\n' });
    await assert.rejects(() => local.playtests.functionalSliceCheck(owner, playtest.id,
      { sliceId: 'attack', checkId: 'hp' }, context), /实际完整索引不符/u);
    await writeFile(join(dir, 'evidence.private.json'), JSON.stringify({ runtime, identities: before, initial,
      producer: local.collaboration.get(owner, project.id, producer.id), consumer: local.collaboration.get(owner, project.id, reserved),
      pages, wires, gateway, events, inputReceipt, playtest, slicePages, checks, missing, unbound,
      currentSourceChangedRefused: true,
      audioCapture: { ...audioCapture, wavBase64: undefined, webmBase64: undefined },
      images: { before: sha(Buffer.from(shotBefore.base64, 'base64')), after: sha(Buffer.from(shotAfter.base64, 'base64')) },
      fullGameAcceptance: false, autonomousMainSDK: false, paidGenerations: 0 }, null, 2), { mode: 0o600 });
    t.diagnostic('Native evidence: ' + dir);
  });
