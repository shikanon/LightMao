import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n') : JSON.stringify(value);
const runtime = process.env.LIGHTMAO_LIFECYCLE_RUNTIME ?? 'source';
const scenario = process.env.LIGHTMAO_LIFECYCLE_SCENARIO ?? 'child-user-stop';
assert(['source', 'dist'].includes(runtime));
assert(['main-user-stop', 'child-user-stop', 'main-host-shutdown', 'child-host-shutdown',
  'main-stable', 'child-stable', 'child-host-resume', 'child-user-stop-resume'].includes(scenario));
const child = scenario.startsWith('child-'), stable = scenario.endsWith('-stable');
const resuming = scenario.endsWith('-resume'), userStop = scenario.includes('user-stop');
const remaining = 'Reference identity, full gameplay, motion, full audio and semantic synchronization remain unverified.';
const contract = '{"entry":"index.html","observedFacts":["Authored free lifecycle fixture; no reference facts or slices."]}';
const html = `<!doctype html><canvas width="320" height="240"></canvas>
<script data-lightmao-playtest type="application/json"></script><script>
let presses=0;const state={presses:0};
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,
actions:presses?[]:[{id:'advance',label:'Advance once',key:'SPACE',holdMs:20}]});
const c=document.querySelector('canvas').getContext('2d');c.fillStyle=presses?'#ee2244':'#2233aa';c.fillRect(0,0,320,240);}
addEventListener('keydown',async e=>{if(!e.isTrusted||e.repeat||e.code!=='Space'||presses)return;
state.presses=++presses;publish();const a=new AudioContext();await a.resume();const o=a.createOscillator(),g=a.createGain();
o.connect(g);g.connect(a.destination);g.gain.value=.15;o.start();o.stop(a.currentTime+${resuming ? '1.5' : '.3'});});publish();
</script>`;

// Responses choose only declared tools. No tool wrapper, fabricated callback,
// direct task/run mutation or hand-driven delegation replaces the native SDK.
test('ordinary SDK retains original execution after ' + scenario, {
  skip: process.platform !== 'darwin', timeout: resuming ? 90000 : 70000,
}, async t => {
  const workspace = resolve(import.meta.dirname, '..');
  const root = await realpath(await mkdtemp('/tmp/lm-playtest-lifecycle-sdk-'));
  const monitored = ['apps/agent/server.ts', 'apps/api/server.ts', 'apps/agent/collaboration.ts',
    'apps/agent/game-playtest-execution-context.ts', 'apps/agent/playtest-execution-boundary.ts',
    'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts', 'packages/shared/game-development-skills.ts',
    'packages/shared/agent-model-routing.ts', 'packages/shared/model-budget.ts',
    'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
    'dist/runtime/project-fingerprint-worker.cjs',
    'dist/runtime/goal-supervisor-worker.cjs', 'tests/playtest-lifecycle-sdk-native.test.ts',
    ...Object.values(BROWSER_RUNTIME_FILES)];
  const identities = () => Promise.all([...new Set(monitored)].map(async path => {
    const bytes = await readFile(join(workspace, path)); return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const before = await identities(), installationFiles: any[] = [];
  let createApi = sourceApi, createLocalAgent = sourceAgent;
  if (runtime === 'dist') {
    for (const path of ['dist/api/server.js', 'dist/agent/server.js', 'dist/runtime/file-worker.cjs',
      'dist/runtime/project-fingerprint-worker.cjs',
      'dist/runtime/goal-supervisor-worker.cjs', 'dist/agent/isolation-broker.js',
      'dist/agent/engine-worker.js', ...Object.values(BROWSER_RUNTIME_FILES)]) {
      const destination = join(root, 'installation', path);
      await mkdir(dirname(destination), { recursive: true }); await cp(join(workspace, path), destination);
      const bytes = await readFile(destination);
      installationFiles.push({ path, bytes: bytes.length, sha256: sha(bytes) });
    }
    await symlink(join(workspace, 'node_modules'), join(root, 'installation/node_modules'), 'dir');
    await writeFile(join(root, 'installation/package.json'), '{"private":true,"type":"module"}\n');
    createApi = (await import(pathToFileURL(join(root, 'installation/dist/api/server.js')).href)).createApi;
    createLocalAgent = (await import(pathToFileURL(join(root, 'installation/dist/agent/server.js')).href)).createLocalAgent;
  }
  let api: any, local: any, owner = '', project: any, session: any, run: any, passed = false;
  let planned = false, delegated = false, played = false;
  const wires: any[] = [], errors: string[] = [], pages: any[] = [], checkpoints: any[] = [];
  let gateway: any[] = [], setupPermissions: any, setupPlugins: any;
  let beforeStop: any, afterRestart: any, savedRecords: any;
  let afterResume: any, continuedRun: any, phase = 'initial', resumedPlayed = false;
  let replayRequested = false, resumeRequested = false;
  let expectedRefusal: any, previousRefusalCall: any;
  const resumedSnapshots: any[] = [];
  const provider = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const system = body.messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      const isChild = system.includes('你是 LightMao 的独立子 Agent');
      const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
      const names = body.tools?.map((tool: any) => tool.function.name) ?? [];
      const wire: any = { body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw),
        role: isChild ? 'child' : report ? 'report' : 'main', phase };
      wires.push(wire);
      if (body.stream === false) {
        assert(resuming && text(body.messages.findLast((message: any) => message.role === 'user').content)
          .startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1'));
        wire.role = 'goal-review';
        wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify({ action: 'continue', summary: remaining, newAttempts: [],
            completionAssessment: { status: 'not_ready', explanation: remaining, missingEvidence: [remaining] } }) } }] });
        wire.replySha256 = sha(wire.reply);
        response.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply); return;
      }
      assert.equal(body.stream, true, 'No perception request is permitted');
      const goal = local.workflows.goal(owner, session.id);
      const task = local.store.list('subagent-task', owner)[0];
      if (phase === 'resumed' && isChild) {
        assert(!userStop, 'A user-stopped Child must never acquire a new request');
        assert.notEqual(task.runtimeAttempt.id, beforeStop.task.runtimeAttempt.id);
        assert.equal(task.runtimeAttempt.previousAttemptId, beforeStop.task.runtimeAttempt.id);
        resumedSnapshots.push({ wireIndex: wires.length - 1, task });
      }
      if (previousRefusalCall && (userStop ? !isChild && !report : isChild)) {
        const delivery = body.messages.find((message: any) => message.role === 'tool' &&
          message.tool_call_id === previousRefusalCall.id);
        assert(delivery, 'The native negative result must reach the next actual SDK request');
        const detail = local.store.list('tool-detail', owner)
          .find((item: any) => item.toolCallId === previousRefusalCall.id);
        assert(detail?.isError);
        const payload = local.store.get('tool-payload', detail.id, owner);
        assert(payload && sha(payload.text) === detail.sha256);
        assert(text(delivery.content).startsWith('[工具失败]'));
        expectedRefusal = { call: previousRefusalCall, detailRef: detail.id,
          received: text(delivery.content), payload: JSON.parse(payload.text), wireIndex: wires.length - 1 };
        previousRefusalCall = undefined;
      }
      const choice = body.tool_choice?.function?.name;
      let call: any;
      if (report) {
        // A worker report has no authority to claim whole-game completion.
      } else if (choice === 'update_plan' || !isChild && !planned) {
        call = { name: 'update_plan', args: { objective: goal.objective, contractHash: goal.contractHash,
          steps: [{ id: 'original-input', text: '核对现有隔离程序的真实输入与原执行记录',
            status: 'in_progress', acceptance: remaining }] } };
        planned = true;
      } else if (!isChild && child && !delegated) {
        if (!task && !local.collaboration.plan(owner, session.id))
          call = { name: 'plan_subagents', args: { objective: goal.objective, milestones: [remaining],
            roles: [{ id: 'lifecycle-player', name: 'Lifecycle player', kind: 'tester',
              writePaths: [], capabilities: ['game'], responsibility: 'Read original input evidence only',
              deliveryContract: remaining }] } };
        else {
          call = { name: 'delegate_subagent', args: { roleId: 'lifecycle-player',
            objective: '试玩现有程序，只执行一次真实SPACE输入；保留原运行、像素与音频，未验证完整参考。',
            acceptance: remaining, writePaths: [] } };
          delegated = true;
        }
      } else if (phase === 'resumed' && !isChild && userStop && !resumeRequested) {
        call = { name: 'resume_subagent', args: { taskId: task.id } };
      } else if (!isChild && child) {
        assert(task);
        if (['running', 'queued'].includes(task.status))
          call = { name: 'get_subagent_result', args: { taskId: task.id, waitSeconds: 25 } };
      } else if (phase === 'resumed' && isChild && !replayRequested) {
        call = { name: 'run_browser_playtest', args: {
          replayOf: afterRestart.job.id, expectedSourceSha256: afterRestart.job.sourceSha256,
        } };
      } else if (phase === 'initial' && !played || phase === 'resumed' && isChild && !resumedPlayed) {
        call = { name: 'run_browser_playtest', args: {
          entry: 'index.html', goal: 'Use one trusted Space input on the original isolated source',
          maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, audioSampleSeconds: 3,
          audioSampleWhen: [{ field: 'presses', op: 'eq', value: 1 }],
          actionRules: [{ actionId: 'advance', when: [{ field: 'presses', op: 'eq', value: 0 }] }],
          captureTargets: [{ id: 'pressed', all: [{ field: 'presses', op: 'eq', value: 1 }] }],
          stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }], holdMs: stable || phase === 'resumed' ? 500 : 5000 },
          assertions: [{ field: 'presses', op: 'eq', value: 1 }],
        } };
        if (phase === 'initial') played = true;
      }
      if (choice) assert.equal(call?.name, choice, 'Honor original focused tool choice');
      if (call) {
        if (!names.includes(call.name)) {
          assert(names.includes('load_capabilities'));
          call = phase === 'resumed' && userStop && names.includes('update_plan')
            ? { name: 'update_plan', args: { objective: goal.objective, contractHash: goal.contractHash,
              steps: [{ id: 'original-input', text: '核对现有隔离程序的真实输入与原执行记录',
                status: 'in_progress', acceptance: remaining }] } }
            : { name: 'load_capabilities', args: { groups: child ? ['collaboration', 'game'] : ['game'] } };
          // Revisit the intended operation after ordinary capability loading.
          if (call.name === 'load_capabilities') {
            if (played && !local.store.list('playtest', owner).length) played = false;
            if (delegated && !task) delegated = false;
          }
        }
        call.id = 'lifecycle-' + (wires.length - 1);
        call.executionRunId = isChild ? task.runtimeAttempt.id : goal.currentRunId;
        if (phase === 'resumed' && call.name === 'resume_subagent') {
          resumeRequested = true; previousRefusalCall = call;
        }
        if (phase === 'resumed' && isChild && call.name === 'run_browser_playtest') {
          if (call.args.replayOf) { replayRequested = true; previousRefusalCall = call; }
          else resumedPlayed = true;
        }
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: report ? JSON.stringify({ summary: remaining }) : remaining };
      const frame = (value: any, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      }) + '\n\n';
      wire.call = call; wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply);
      assert(wires.length < (resuming ? 35 : 20));
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    const evidence = { protocol: resuming ? 'playtest-lifecycle-sdk-native-v2' : 'playtest-lifecycle-sdk-native-v1',
      root, runtime, scenario, passed, owner,
      project, session, run, beforeStop, afterRestart, checkpoints, savedRecords, pages, wires, gateway, errors,
      afterResume, continuedRun, resumedSnapshots, expectedRefusal,
      identities: before, finalIdentities: await identities(), installationFiles,
      tasks: local?.store.list('subagent-task', owner), playtests: local?.store.list('playtest', owner),
      goal: session && local?.workflows.goal(owner, session.id), fixtureSources: { html, contract },
      setupPermissions, setupPlugins, finalPermissions: api?.store.list('permissions', owner),
      finalPlugins: api?.store.list('plugin', owner), paidCalls: 0, fixtureAuthored: true,
      originalSDKExecution: true, realModelDecisions: 'unverified', grantsAcceptance: false, wholeGameVerified: false };
    await local?.app.close(); await api?.app.close();
    provider.closeAllConnections(); await new Promise<void>(done => provider.close(() => done()));
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Native lifecycle SDK evidence: ' + root);
  });
  await new Promise<void>(done => provider.listen(0, '127.0.0.1', done));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-lifecycle',
    arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gateway = captureNativeGatewayBodies(api.app); await api.app.listen({ host: '127.0.0.1', port: 0 });
  const makeAgent = () => createLocalAgent({ dataDir: join(root, 'agent'),
    apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  local = await makeAgent();
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
  const invoke = async (url: string, payload?: object) => {
    const result = await local.app.inject({ url, method: payload ? 'POST' : 'GET', headers, payload });
    assert.equal(result.statusCode, 200, result.body); return result.json();
  };
  await invoke('/local/bootstrap');
  setupPermissions = api.store.list('permissions', owner); setupPlugins = api.store.list('plugin', owner);
  project = await invoke('/local/projects', { name: 'Free original SDK lifecycle', engine: 'Web' });
  // Only authored disposable input source is seeded. Goal, plan, delegation,
  // private source and attempt arise through ordinary authenticated SDK tools.
  await mkdir(join(project.root, 'docs')); await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(project.root, 'index.html'), html);
  session = await invoke('/local/sessions', { projectId: project.id });
  run = await invoke('/local/sessions/' + session.id + '/runs', { mode: 'ark', workMode: 'goal',
    prompt: (child ? '使用独立测试Sub-Agent' : '由主Agent') +
      '试玩现有隔离程序；只按一次SPACE，记录当前源码、实际状态、像素和声音，保留原执行证据。' + remaining });
  const deadline = Date.now() + 50000;
  let job: any;
  while (!errors.length && Date.now() < deadline) {
    job = local.store.list('playtest', owner)[0];
    if (job?.inputActions === 1 && (!stable || job.status !== 'running')) break;
    assert.equal(local.store.get('run', run.id, owner)?.status, 'running');
    await delay(20);
  }
  assert.deepEqual(errors, []); assert(job?.inputActions === 1);
  assert(job.executionBoundary.start, 'Host original execution begins before real input');
  beforeStop = { job, run: local.store.get('run', run.id, owner), task: local.store.list('subagent-task', owner)[0] };
  checkpoints.push({ kind: 'confirmed-original-input', at: new Date().toISOString(), jobId: job.id, inputActions: 1 });
  if (!stable) {
    // Preserve a short part of the actual sound before interrupting its three
    // second recording. This delay is media collection, never provider retry.
    await delay(400);
    assert.equal(local.store.get('playtest', job.id, owner).status, 'running');
    if (userStop)
      await invoke(child ? '/local/projects/' + project.id + '/subagents/' + beforeStop.task.id + '/cancel'
        : '/local/runs/' + run.id + '/stop', {});
    else await local.app.close();
  }
  if (stable || userStop) {
    while (!errors.length && Date.now() < deadline &&
      (local.store.get('playtest', job.id, owner).status === 'running' ||
        local.store.get('run', run.id, owner).status === 'running')) await delay(20);
    await local.app.close();
  }
  local = await makeAgent();
  job = local.store.get('playtest', job.id, owner);
  afterRestart = { job, run: local.store.get('run', run.id, owner), task: local.store.list('subagent-task', owner)[0] };
  assert.equal(job.status, stable ? 'passed' : 'interrupted');
  assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState.presses, 1);
  assert.equal(job.executionBoundary.status, stable ? 'stable' : 'unknown');
  assert(job.executionBoundary.start && job.executionBoundary.finish);
  if (child) {
    assert.equal(job.projectId, beforeStop.task.id); assert.equal(job.sessionId, beforeStop.task.id);
    assert.equal(job.runId, beforeStop.task.runtimeAttempt.id);
    assert.equal(afterRestart.task.status, stable ? 'reported' : userStop ? 'cancelled' : 'interrupted');
    assert.deepEqual(afterRestart.task.runtimeAttempt, beforeStop.task.runtimeAttempt);
  } else {
    assert.equal(job.projectId, project.id); assert.equal(job.sessionId, session.id); assert.equal(job.runId, run.id);
  }
  savedRecords = local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
    .all('playtest-execution-%');
  let offset = 0, snapshot: string | undefined, full = '';
  do {
    const page = await local.playtests.originalExecutionBoundary(owner, job.id, offset, snapshot);
    assert.equal(page.status, stable ? 'stable' : 'unknown');
    assert.equal(page.grantsAcceptance, false); assert.equal(page.offset, offset);
    full += page.text; pages.push(page); snapshot = page.snapshot;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  } while (true);
  const records = JSON.parse(full);
  assert.equal(records.start.capture.context.execution.runId, job.runId);
  assert.equal(records.start.capture.context.sliceCoverage, 'undeclared');
  assert.equal(records.finish.outcome, job.status);
  assert.equal(local.store.list('playtest', owner).length, 1);
  assert.deepEqual(local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
    .all('playtest-execution-%'), savedRecords);
  if (resuming) {
    phase = 'resumed';
    const priorGoal = local.workflows.goal(owner, session.id);
    const continuation = await invoke('/local/sessions/' + session.id + '/goal/control',
      { action: 'resume', revision: priorGoal.revision });
    assert(continuation);
    const resumeDeadline = Date.now() + 50000;
    while (!errors.length && Date.now() < resumeDeadline) {
      const current = local.store.list('subagent-task', owner)[0];
      const fresh = local.store.list('playtest', owner).find((item: any) => item.id !== job.id);
      const currentGoal = local.workflows.goal(owner, session.id);
      continuedRun = currentGoal.currentRunId
        ? local.store.get('run', currentGoal.currentRunId, owner) : undefined;
      if (expectedRefusal && (userStop ? current.status === 'cancelled'
        : current.status === 'reported' && fresh?.status === 'passed')) break;
      await local.tick();
      await delay(20);
    }
    assert.deepEqual(errors, []); assert(expectedRefusal, 'Native refusal was not delivered');
    const current = local.store.list('subagent-task', owner)[0];
    const fresh = local.store.list('playtest', owner).find((item: any) => item.id !== job.id);
    afterResume = { task: current, job: fresh, run: continuedRun,
      goal: local.workflows.goal(owner, session.id) };
    assert.equal(current.id, afterRestart.task.id); assert.equal(current.agentId, afterRestart.task.agentId);
    assert.notEqual(continuedRun.id, run.id);
    assert.deepEqual(local.store.get('playtest', job.id, owner), afterRestart.job);
    assert.deepEqual(local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
      .all('playtest-execution-%').filter((row: any) => savedRecords.some((saved: any) =>
        saved.kind === row.kind && saved.id === row.id)), savedRecords);
    assert.equal(afterResume.goal.completion, undefined);
    if (userStop) {
      assert.equal(current.status, 'cancelled');
      assert.deepEqual(current.runtimeAttempt, afterRestart.task.runtimeAttempt);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(resumedSnapshots.length, 0);
    } else {
      assert.equal(current.status, 'reported');
      assert.equal(current.runtimeAttempt.number, afterRestart.task.runtimeAttempt.number + 1);
      assert.equal(current.runtimeAttempt.previousAttemptId, afterRestart.task.runtimeAttempt.id);
      assert.equal(fresh.projectId, current.id); assert.equal(fresh.sessionId, current.id);
      assert.equal(fresh.runId, current.runtimeAttempt.id);
      assert.notEqual(fresh.runId, job.runId); assert.equal(fresh.sourceSha256, job.sourceSha256);
      assert.equal(fresh.status, 'passed'); assert.equal(fresh.executionBoundary.status, 'stable');
      assert.equal(fresh.inputActions, 1); assert.equal(fresh.lastObservedState.presses, 1);
      assert.equal(fresh.audioCapture.samples.length, 1);
      assert.equal(fresh.audioCapture.samples[0].silent, false);
      assert(resumedSnapshots.length >= 3);
      assert.equal(local.store.list('playtest', owner).length, 2);
    }
  }
  assert.deepEqual(await identities(), before); assert.deepEqual(errors, []);
  assert.deepEqual(api.store.list('permissions', owner), setupPermissions);
  assert.deepEqual(api.store.list('plugin', owner), setupPlugins);
  passed = true;
});
