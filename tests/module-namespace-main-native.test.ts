import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, realpath, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const index = `<!doctype html><meta charset="utf-8"><title>Unpaid namespace fixture</title>
<canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script>
<script type="module" src="src/main.js"></script>`;
const main = `const ns=await import('./assets.js');
const library=typeof ns.loadAssets==='function'?ns.loadAssets():null;
let presses=0;const ctx=document.querySelector('canvas').getContext('2d');
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,assetReady:!!library},actions:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});
ctx.fillStyle=library?'#209058':'#902038';ctx.fillRect(0,0,320,240);}
addEventListener('keydown',e=>{if(e.code==='Space'&&e.isTrusted&&!e.repeat){presses++;publish();}});publish();
`;
const provider = 'export function createAssetLibrary(){return {ready:true};}\n';
const fixed = main.replaceAll('loadAssets', 'createAssetLibrary');
const monitored = ['apps/agent/module-link-analysis.ts', 'apps/agent/module-namespace-access.ts',
  'apps/agent/module-link-context.ts', 'apps/agent/project-module-links.ts',
  'apps/agent/tool-context.ts', 'apps/agent/playtest-tools.ts', 'apps/agent/playtests.ts',
  'apps/desktop/playtest-worker.cjs', 'packages/shared/model-budget.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/module-namespace-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({
  path, sha256: sha(await readFile(path)),
})));

test('native Main coordinates a guarded missing namespace member then replays actual input', {
  skip: process.platform !== 'darwin', timeout: 100000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_NAMESPACE_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-namespace-main-'));
  const retain = process.env.LIGHTMAO_NAMESPACE_EVIDENCE === '1', before = await sources();
  const wires: any[] = [], errors: string[] = [];
  let passed = false, owner = '', project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  let originalRef = '', originalJob = '', fileSha = '', observedName = '', replacement = '';
  const message = (body: any, id: string) => {
    const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
    assert(m, 'actual next Main request must retain ' + id); return text(m.content);
  };
  const moduleValue = (body: any, id: string) => {
    const t = message(body, id); return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('\n详情引用 ')));
  };
  const play = { goal: 'Exercise actual input and verify asset interface integration',
    maxSteps: 3, maxDurationSeconds: 30, audioSampleSeconds: 0,
    actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }],
    stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
    assertions: [{ field: 'assetReady', op: 'eq', value: true }] };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw), count = wires.length + 1;
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
      assert.equal(req.url, '/api/v3/chat/completions'); assert.equal(body.stream, true);
      let calls: [string, string, object][] = [];
      if (count === 1) calls = [['namespace-before-play', 'run_browser_playtest', play]];
      else if (count === 2) {
        const shown = message(body, 'namespace-before-play');
        assert(shown.includes(' · failed · 版本 '));
        originalJob = shown.match(/\n([a-f0-9-]{36}) · failed · 版本 /)![1];
        calls = [['namespace-inspect', 'inspect_module_links', { path: 'src/main.js' }]];
      } else if (count === 3) {
        const current = moduleValue(body, 'namespace-inspect').moduleLinks;
        assert.equal(current.status, 'unknown'); assert.deepEqual(current.diagnostics, []);
        assert(current.namespaceObservations?.length,
          'actual Main request must contain the absent guarded namespace member');
        const observation = current.namespaceObservations[0];
        assert.equal(observation.requested, 'loadAssets'); observedName = observation.requested;
        assert.equal(observation.executionObserved, false); assert.equal(observation.acceptance, false);
        assert.equal(observation.providerPath, 'src/assets.js');
        assert(observation.publicNames.includes('createAssetLibrary'));
        replacement = observation.publicNames.find((n: string) => n === 'createAssetLibrary');
        originalRef = message(body, 'namespace-inspect').match(/\n详情引用 ([a-f0-9]{64})/)![1];
        calls = [['namespace-read', 'read_file', { path: observation.path, offset: 0, limit: 4000 }]];
      } else if (count === 4) {
        const shown = message(body, 'namespace-read');
        fileSha = shown.match(/SHA ([a-f0-9]{64})/)?.[1] || shown.match(/"sha256":"([a-f0-9]{64})"/)?.[1] || '';
        assert.equal(fileSha, sha(main), 'actual read receipt must expose current file SHA');
        const oldText = main.split('\n')[1], newText = oldText.replaceAll(
          'ns.' + observedName, 'ns.' + replacement);
        calls = [['namespace-repair', 'edit_file', { path: 'src/main.js', expectedSha256: fileSha,
          oldText, newText }]];
      } else if (count === 5) {
        assert.equal(moduleValue(body, 'namespace-repair').writeApplied, true);
        assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'namespace-inspect'));
        calls = [['namespace-historical', 'read_tool_result', { ref: originalRef, view: 'result' }]];
      } else if (count === 6) {
        assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'namespace-historical'));
        calls = [['namespace-current', 'inspect_module_links', { path: 'src/main.js' }]];
      } else if (count === 7) {
        const current = moduleValue(body, 'namespace-current').moduleLinks;
        assert.equal(current.namespaceObservations, undefined);
        assert.equal(current.status, 'unknown');
        // Failed prior rule playtests are not eligible for replayOf; repeat exact actual input.
        calls = [['namespace-after-play', 'run_browser_playtest', play]];
      } else {
        assert.equal(count, 8);
        assert(message(body, 'namespace-after-play').includes(' · passed · 版本 '));
        assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'namespace-before-play'));
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], n) => ({
        index: n, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '本地 namespace 接口已协调并真实复验；完整游戏尚未验收。' };
      const frame = (v: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-namespace', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: v, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500); res.end('Explicit unbilled namespace fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-namespace',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid namespace interface fixture', engine: 'Web' } })).json<Project>();
    await mkdir(join(project.root, 'src'), { recursive: true });
    for (const [path, content] of [['index.html', index], ['src/main.js', main], ['src/assets.js', provider]])
      await writeFile(join(project.root, path), content);
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '试玩现有程序，读取模块接口观察，按原源码修复公开接口，再用同样按键复验。', mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    const deadline = Date.now() + 65000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 8);
    assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), fixed);
    const jobs = local.store.list<any>('playtest', owner);
    assert.equal(jobs.length, 2);
    assert.equal(jobs.find(j => j.id === originalJob).status, 'failed');
    assert.equal(jobs.find(j => j.id !== originalJob).status, 'passed');
    for (const j of jobs) { assert.equal(j.inputActions, 1); assert.equal(j.lastObservedState.presses, 1); }
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0); passed = true;
  } finally {
    const playtests = local.store.list('playtest', owner);
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const after = await sources();
    if (retain) {
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-module-namespace-v1', passed, runtime, root, owner, project,
        sessionId: session?.id, run, wires, gatewayWires, errors, playtests, originalRef, originalJob,
        fixtureSources: { index, main, provider, fixed }, sourceAtStart: before, sourceAtEnd: after,
        fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
        evaluatedCaseWrites: 0, productionBudgetsChanged: false, grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    }
    assert.deepEqual(after, before);
    if (!retain) await rm(root, { recursive: true, force: true });
  }
});
