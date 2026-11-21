import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, symlink, writeFile } from 'node:fs/promises';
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
const runtime = process.env.LIGHTMAO_EVIDENCE_RUNTIME ?? 'source';
const scenario = process.env.LIGHTMAO_EVIDENCE_SCENARIO ?? 'missing-input';
assert(['source', 'dist'].includes(runtime));
assert(['stable', 'silent', 'unavailable-audio', 'missing-input', 'missing-pixels', 'missing-audio'].includes(scenario));
const fault = scenario.startsWith('missing-') || scenario === 'unavailable-audio';
const remaining = 'Full reference identity, gameplay, motion, full audio and semantic synchronization remain unverified.';
const contract = '{"entry":"index.html","observedFacts":["Authored free evidence fixture; no reference facts or slices."]}';
const html = `<!doctype html><canvas width="320" height="240"></canvas>
<script data-lightmao-playtest type="application/json"></script><script>
const state={presses:0};function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state,actions:state.presses?[]:[{id:'advance',label:'Advance once',key:'SPACE',holdMs:20}]});
const c=document.querySelector('canvas').getContext('2d');c.fillStyle=state.presses?'#ee2244':'#2233aa';c.fillRect(0,0,320,240);}
addEventListener('keydown',async e=>{if(!e.isTrusted||e.repeat||e.code!=='Space'||state.presses)return;
state.presses=1;publish();${scenario === 'silent' ? '' : `const a=new AudioContext();await a.resume();
const o=a.createOscillator(),g=a.createGain();o.connect(g);g.connect(a.destination);g.gain.value=.15;
o.start();o.stop(a.currentTime+.3);`}});publish();</script>`;
type Call = { id?: string; name: string; args: any; mainRunId?: string };

// Provider responses choose only native SDK tools. No tool wrapper, supplied
// tool result, manufactured task/Run or direct playtest-service call is used.
test('ordinary Main SDK transports original evidence for ' + scenario, {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async t => {
  const workspace = resolve(import.meta.dirname, '..');
  const root = await realpath(await mkdtemp('/tmp/lm-playtest-evidence-sdk-'));
  const monitored = ['apps/agent/server.ts', 'apps/api/server.ts', 'apps/agent/playtests.ts',
    'apps/agent/game-playtest-execution-context.ts', 'apps/agent/playtest-execution-boundary.ts',
    'apps/agent/perception-tools.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/tool-context.ts',
    'packages/shared/game-development-skills.ts', 'packages/shared/agent-model-routing.ts',
    'packages/shared/model-budget.ts', 'dist/agent/server.js', 'dist/api/server.js',
    'dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs',
    'dist/runtime/goal-supervisor-worker.cjs',
    'tests/playtest-evidence-faults-sdk-native.test.ts', 'tests/native-gateway-capture.ts',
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
    await writeFile(join(root, 'installation/package.json'), '{"type":"module","private":true}\n');
    createApi = (await import(pathToFileURL(join(root, 'installation/dist/api/server.js')).href)).createApi;
    createLocalAgent = (await import(pathToFileURL(join(root, 'installation/dist/agent/server.js')).href)).createLocalAgent;
  }
  let api: any, local: any, owner = '', project: any, session: any, run: any, passed = false;
  let planned = false, played = false, inspected = false, done = false;
  let previous: Call | undefined, archiveRef = '', archiveOffset = 0, archiveFull = '';
  let archiveTotal: number | undefined, observedJob: any, refusal: any, savedRecords: any;
  const wires: any[] = [], pages: any[] = [], errors: string[] = [], withheld: any[] = [];
  let gateway: any[] = [], setupPermissions: any, setupPlugins: any;
  const consume = (call: Call, body: any) => {
    const detail = local.store.list('tool-detail', owner).find((item: any) => item.toolCallId === call.id);
    assert(detail);
    const payload = local.store.get('tool-payload', detail.id, owner);
    assert(payload && sha(payload.text) === detail.sha256);
    const original = JSON.parse(payload.text);
    const delivery = body.messages.find((message: any) => message.role === 'tool' && message.tool_call_id === call.id);
    assert(delivery, 'Actual next Main SDK request retains original tool receipt');
    assert.deepEqual(original.arguments, call.args);
    return { detail, original, received: text(delivery.content), value: text(original.result.content) };
  };
  const provider = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const system = body.messages.filter((message: any) => message.role === 'system')
        .map((message: any) => text(message.content)).join('\n');
      assert(!system.includes('你是 LightMao 的独立子 Agent'));
      const report = system.includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1');
      const wire: any = { body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw), role: report ? 'report' : 'main' };
      wires.push(wire);
      if (body.stream === false) {
        assert(text(body.messages.findLast((message: any) => message.role === 'user').content)
          .startsWith('LIGHTMAO_GOAL_SUPERVISOR_V1'), 'Only ordinary free Goal review is permitted');
        wire.role = 'goal-review';
        wire.reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify({ action: 'continue', summary: remaining, newAttempts: [],
            completionAssessment: { status: 'not_ready', explanation: remaining, missingEvidence: [remaining] } }) } }] });
        wire.replySha256 = sha(wire.reply);
        response.writeHead(200, { 'content-type': 'application/json' }).end(wire.reply); return;
      }
      assert.equal(body.stream, true);
      if (system.startsWith('LIGHTMAO_SUMMARY_V1')) {
        const input = JSON.parse(text(body.messages.findLast((message: any) => message.role === 'user').content));
        const user = input.sourceParts.find((part: any) => part.authority === 'user');
        const prior = input.previous.find((item: any) => item.kind === 'goal');
        const ref = user?.sourceRef ?? input.citationCatalog.find((entry: any) =>
          entry.sources.some((source: any) => source.authority === 'user'))?.ref;
        assert(ref && (user?.text || prior?.text));
        const content = JSON.stringify({ items: [{ kind: 'goal', text: user?.text ?? prior.text, sourceRefs: [ref] }] });
        const frame = (delta: any, finish: any) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        wire.role = 'summary'; wire.reply = frame({ role: 'assistant', content }, null) + frame({}, 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        response.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply); return;
      }
      let call: Call | undefined;
      if (!report) {
        const currentRunId = local.workflows.goal(owner, session.id).currentRunId;
        // The native report may close a round before delivering the last
        // archive read. Re-request its unchanged original cursor next round.
        if (previous && previous.mainRunId === currentRunId) {
          const prior = consume(previous, body);
          if (previous.name === 'run_browser_playtest') {
            assert.equal(prior.detail.isError, false);
            const match = prior.received.match(/详情引用 ([a-f0-9]{64})/u);
            assert(match, 'Archive ref is discovered only from authentic SDK delivery');
            archiveRef = match[1]; assert.equal(archiveRef, prior.detail.id);
          } else if (previous.name === 'read_tool_result') {
            assert.equal(prior.detail.isError, false);
            assert(prior.received.includes(prior.value));
            const inspection = prior.original.result.details.inspection;
            assert.equal(inspection.origin, 'tool-archive'); assert.equal(inspection.archiveRef, archiveRef);
            assert.equal(inspection.offset, archiveOffset);
            const length = inspection.end - inspection.offset;
            assert(length > 0 && length <= 4000);
            const chunk = prior.value.slice(-length);
            archiveFull += chunk; archiveOffset = inspection.end; archiveTotal = inspection.totalChars;
            pages.push({ toolCallId: previous.id, detailRef: prior.detail.id, ...inspection, text: chunk });
            if (archiveOffset === archiveTotal) {
              assert.equal(sha(archiveFull), inspection.fileSha256);
              observedJob = JSON.parse(archiveFull);
              assert.equal(observedJob.status, 'passed'); assert.equal(observedJob.inputActions, 1);
              assert.equal(observedJob.lastObservedState.presses, 1);
              assert.equal(observedJob.executionBoundary.status, 'stable');
              savedRecords = local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
                .all('playtest-execution-%');
              if (scenario.startsWith('missing-')) {
                const directory = join(root, 'agent/playtests', owner, observedJob.id);
                const selected = scenario === 'missing-input' ? 'browser-inputs.json'
                  : scenario === 'missing-audio' ? 'audio-0.wav'
                    : observedJob.captureTargets.find((target: any) => target.id === 'pressed').evidence.captureId + '.jpg';
                const path = join(directory, selected), bytes = await readFile(path);
                await rename(path, path + '.withheld');
                withheld.push({ path, retainedPath: path + '.withheld', bytes: bytes.length, sha256: sha(bytes),
                  afterCompleteOriginalRead: true, restored: false });
              }
              if (!fault) done = true;
            }
          } else if (previous.name === 'read_playtest_log' || previous.name === 'inspect_playtest_capture') {
            assert.equal(prior.detail.isError, true, 'Missing original evidence cannot become a successful observation');
            assert(prior.received.startsWith('[工具失败]'));
            refusal = { toolCallId: previous.id, detailRef: prior.detail.id, value: prior.value,
              received: prior.received, arguments: previous.args };
            done = true;
          } else assert.equal(prior.detail.isError, false);
        }
        const names = body.tools?.map((tool: any) => tool.function.name) ?? [];
        const choice = body.tool_choice?.function?.name;
        if (choice === 'update_plan' || !planned) {
          const goal = local.workflows.goal(owner, session.id);
          call = { name: 'update_plan', args: { objective: goal.objective, contractHash: goal.contractHash,
            steps: [{ id: 'original-evidence', text: '检查原生输入及完整原结果，缺证保持失败或未知',
              status: 'in_progress', acceptance: remaining }] } };
        } else if (!played) {
          call = { name: 'run_browser_playtest', args: {
            entry: 'index.html', goal: 'Use one trusted Space input on the authored isolated fixture',
            maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, audioSampleSeconds: 3,
            ...(scenario === 'unavailable-audio' ? { audioSampleWhen: [{ field: 'presses', op: 'eq', value: 2 }] } : {}),
            actionRules: [{ actionId: 'advance', when: [{ field: 'presses', op: 'eq', value: 0 }] }],
            captureTargets: [{ id: 'pressed', all: [{ field: 'presses', op: 'eq', value: 1 }] }],
            stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }], holdMs: 500 },
            assertions: [{ field: 'presses', op: 'eq', value: 1 }],
          } };
        } else if (!observedJob) {
          assert(archiveRef);
          call = { name: 'read_tool_result', args: { ref: archiveRef, view: 'result', offset: archiveOffset, limit: 4000 } };
        } else if (fault && !inspected) {
          call = scenario === 'missing-input'
            ? { name: 'read_playtest_log', args: { jobId: observedJob.id, view: 'state', stateSelection: { kind: 'stop' } } }
            : { name: 'inspect_playtest_capture', args: { playtestId: observedJob.id,
              captureKind: scenario === 'missing-pixels' ? 'image' : 'audio',
              ...(scenario === 'missing-pixels' ? { captureId: 'target:pressed' } : {}) } };
        }
        if (choice) assert.equal(call?.name, choice, 'Honor original host focused tool choice');
        if (call && !names.includes(call.name)) {
          assert(names.includes('load_capabilities'));
          call = { name: 'load_capabilities', args: { groups: ['game', 'perception'] } };
        }
        if (call) {
          if (call.name === 'update_plan') planned = true;
          if (call.name === 'run_browser_playtest') played = true;
          if (['read_playtest_log', 'inspect_playtest_capture'].includes(call.name)) inspected = true;
          call.id = 'evidence-sdk-' + (wires.length - 1);
          call.mainRunId = currentRunId;
        }
        previous = call;
      }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: report ? JSON.stringify({ summary: remaining }) : remaining };
      const frame = (value: any, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      }) + '\n\n';
      wire.call = call; wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply);
      assert(wires.length < 35);
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end('{}');
    }
  });
  t.after(async () => {
    const evidence = { protocol: 'playtest-evidence-sdk-native-v1', root, runtime, scenario, passed, owner,
      project, session, run, observedJob, archiveRef, archiveFull, pages, refusal, withheld, savedRecords,
      wires, gateway, errors, identities: before, finalIdentities: await identities(), installationFiles,
      playtests: local?.store.list('playtest', owner), mainRuns: local?.store.list('run', owner),
      goal: session && local?.workflows.goal(owner, session.id),
      fixtureSources: { html, contract }, setupPermissions, setupPlugins,
      finalPermissions: api?.store.list('permissions', owner), finalPlugins: api?.store.list('plugin', owner),
      paidCalls: 0, originalSDKExecution: true, fixtureAuthored: true, realModelDecisions: 'unverified',
      grantsAcceptance: false, wholeGameVerified: false };
    await local?.app.close(); await api?.app.close();
    provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()));
    await writeFile(join(root, 'evidence.private.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
    t.diagnostic('Native evidence SDK capture: ' + root);
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-evidence',
    arkBase: 'http://127.0.0.1:' + (provider.address() as any).port });
  gateway = captureNativeGatewayBodies(api.app); await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
  const invoke = async (url: string, payload?: object) => {
    const response = await local.app.inject({ url, method: payload ? 'POST' : 'GET', headers, payload });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  await invoke('/local/bootstrap');
  setupPermissions = api.store.list('permissions', owner); setupPlugins = api.store.list('plugin', owner);
  project = await invoke('/local/projects', { name: 'Free native original evidence faults', engine: 'Web' });
  await mkdir(join(project.root, 'docs')); await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(project.root, 'index.html'), html);
  session = await invoke('/local/sessions', { projectId: project.id });
  run = await invoke('/local/sessions/' + session.id + '/runs', { mode: 'ark', workMode: 'goal',
    prompt: '主Agent试玩现有隔离程序；只按一次SPACE，完整回读真实试玩结果，再核对原输入或原媒体；缺证失败或未知。' + remaining });
  const deadline = Date.now() + 75000;
  while (!errors.length && Date.now() < deadline &&
    (!done || local.store.list('run', owner).some((item: any) => item.status === 'running'))) {
    if (!done) await local.tick();
    await delay(20);
  }
  assert.deepEqual(errors, []); assert(done && observedJob);
  assert.equal(local.store.get('run', run.id, owner).status, 'completed');
  const samples = observedJob.audioCapture.samples;
  if (scenario === 'unavailable-audio') {
    assert.equal(observedJob.audioCapture.status, 'unavailable'); assert.equal(samples.length, 0);
  } else {
    assert(samples.length > 0);
    assert.equal(samples[0].silent, scenario === 'silent');
    assert(scenario === 'silent' ? samples[0].peak === 0 : samples[0].peak > .01);
  }
  assert.equal(!!refusal, fault); assert.equal(withheld.length, scenario.startsWith('missing-') ? 1 : 0);
  assert.equal(local.store.list('playtest', owner).length, 1);
  assert.equal(api.store.list('perception-job', owner).length, 0);
  assert.equal(api.store.list('generation', owner).length, 0);
  assert.deepEqual(local.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
    .all('playtest-execution-%'), savedRecords);
  assert.deepEqual(api.store.list('permissions', owner), setupPermissions);
  assert.deepEqual(api.store.list('plugin', owner), setupPlugins);
  assert.deepEqual(await identities(), before);
  passed = true;
});
