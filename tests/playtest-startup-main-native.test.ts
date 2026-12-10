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
const index = `<!doctype html><meta charset="utf-8"><title>Unpaid startup diagnostic fixture</title>
<canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script>
<script type="application/json" data-lightmao-diagnostics></script>
<script type="module" src="src/main.js"></script>`;
const main = `let presses=0,bootReady=false,bootError='';
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
function publish(){
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,bootReady},actions:presses?[]:[{id:'start',label:'Start once',key:'SPACE',holdMs:20}]});
document.querySelector('[data-lightmao-diagnostics]').textContent=JSON.stringify({bootError,passed:true});
ctx.fillStyle=bootReady?'#209058':'#902038';ctx.fillRect(0,0,320,240);
}
addEventListener('keydown',event=>{if(event.code==='Space'&&event.isTrusted&&!event.repeat){presses++;publish();}});
try{const renderer=await import('./renderer.js');renderer.initialize();bootReady=true;}
catch(error){bootError=String(error.message);}
publish();
`;
const renderer = 'export function initialize() { return "authored unpaid startup fixture"; }\n';
const monitored = ['apps/agent/tool-context.ts', 'apps/agent/playtests.ts',
  'apps/agent/playtest-diagnostic-source.ts', 'apps/agent/playtest-startup-context.ts',
  'apps/agent/playtest-tools.ts', 'apps/agent/playtest-resources.ts',
  'apps/desktop/playtest-worker.cjs', 'packages/shared/model-budget.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/playtest-startup-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({
  path, sha256: await readFile(path).then(sha).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }),
})));

// Authored responses validate native delivery and repair, never model reasoning.
test('native Main receives exact startup evidence, repairs the delivered path and retires obsolete clues', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_STARTUP_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-playtest-startup-'));
  const retain = process.env.LIGHTMAO_STARTUP_EVIDENCE === '1', before = await sources();
  const wires: any[] = [], errors: string[] = [];
  let passed = false, owner = '', project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
  let initialId = '', initialRef = '', repairPath = '';
  const message = (body: any, id: string) => {
    const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
    assert(m, 'actual next Main request must retain ' + id);
    return text(m.content);
  };
  const play = { goal: 'Exercise one actual Space input and verify initialization',
    maxSteps: 3, maxDurationSeconds: 30, audioSampleSeconds: 0,
    actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'start' }],
    stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
    assertions: [{ field: 'bootReady', op: 'eq', value: true }] };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw), count = wires.length + 1;
      assert.equal(req.url, '/api/v3/chat/completions');
      const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) };
      wires.push(wire);
      assert.equal(body.stream, true);
      let calls: [string, string, object][] = [];
      if (count === 1) calls = [['startup-failed', 'run_browser_playtest', play]];
      else if (count === 2) {
        const shown = message(body, 'startup-failed');
        const row = shown.split('\n').find(line => line.startsWith('资源失败 '));
        assert(row, 'actual next Main request must contain the exact failed resource row');
        const failure = JSON.parse(row.slice('资源失败 '.length));
        assert.equal(failure.path, 'src/renderer.js'); assert.equal(failure.httpStatus, 404);
        assert.equal(failure.requests, 1); repairPath = failure.path;
        const clue = shown.split('\n').find(line => line.startsWith('启动自报 '));
        assert(clue, 'actual next Main request must retain the original untrusted bootError');
        const boot = JSON.parse(clue.slice('启动自报 '.length));
        assert.equal(boot.provenance, 'game-declared-untrusted'); assert.equal(boot.acceptance, false);
        assert(boot.bootError.endsWith('/src/renderer.js'));
        initialId = shown.match(/\n([a-f0-9-]{36}) · failed · 版本 [a-f0-9]{64}/)![1];
        initialRef = shown.match(/\n详情引用 ([a-f0-9]{64})/)![1];
        calls = [['startup-archive-before', 'read_tool_result',
          { ref: initialRef, view: 'result', query: 'renderer.js', offset: 0, limit: 4000 }]];
      } else if (count === 3) {
        const archive = message(body, 'startup-archive-before');
        assert(archive.includes('bootError') && archive.includes('src/renderer.js'));
        calls = [['startup-repair', 'write_file', { path: repairPath, content: renderer }]];
      } else if (count === 4) {
        for (const id of ['startup-failed', 'startup-archive-before'])
          assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === id),
            'source creation must retire the original failed receipt and archive page');
        calls = [['startup-archive-after', 'read_tool_result',
          { ref: initialRef, view: 'result', query: 'renderer.js', offset: 0, limit: 4000 }],
        ['startup-log-after', 'read_playtest_log', { jobId: initialId, view: 'raw', offset: 0 }]];
      } else if (count === 5) {
        for (const id of ['startup-archive-after', 'startup-log-after'])
          assert(!body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === id),
            'archive and log reads must not renew old startup observations');
        calls = [['startup-current', 'run_browser_playtest', play]];
      } else {
        assert.equal(count, 6);
        const current = message(body, 'startup-current');
        assert(current.includes(' · passed · 版本 '));
        assert(!current.includes('资源失败 ') && !current.includes('启动自报 '));
        assert(current.includes('bootReady'));
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], n) => ({
        index: n, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '本地启动路径和原生输入已复验；完整游戏复刻仍未验收。' };
      const frame = (v: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unbilled-startup', object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: v, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end('Explicit unbilled startup fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unbilled-startup',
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
      payload: { name: 'Unpaid startup observation fixture', engine: 'Web', expertTeamId: 'game-canvas-2d' } })).json<Project>();
    await mkdir(join(project.root, 'src'), { recursive: true });
    await writeFile(join(project.root, 'index.html'), index);
    await writeFile(join(project.root, 'src/main.js'), main);
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json<SessionView>();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '用浏览器试玩现有程序，检查启动错误和实际按键输入，按回执修复缺失文件，再以同样输入复验。', mode: 'ark', workMode: 'act' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
    assert.equal(run.expertTeamId, 'game-canvas-2d');
    const deadline = Date.now() + 65000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error); assert.equal(wires.length, 6);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), index);
    assert.equal(await readFile(join(project.root, 'src/main.js'), 'utf8'), main);
    assert.equal(await readFile(join(project.root, repairPath), 'utf8'), renderer);
    const jobs = local.store.list<any>('playtest', owner);
    assert.equal(jobs.length, 2);
    const bad = jobs.find(j => j.id === initialId), good = jobs.find(j => j.id !== initialId);
    assert.equal(bad.status, 'failed'); assert.equal(good.status, 'passed');
    for (const j of jobs) {
      assert.equal(j.inputActions, 1); assert.equal(j.lastObservedState.presses, 1);
      assert.equal(j.runtimeDiagnostics.gameDeclared.data.passed, true);
    }
    assert.notEqual(bad.sourceSha256, good.sourceSha256);
    assert.equal(bad.assertions[0].observed, false); assert.equal(good.assertions[0].observed, true);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    passed = true;
  } finally {
    const playtests = local.store.list('playtest', owner);
    await local.app.close(); await api.app.close();
    upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
    const after = await sources();
    if (retain) {
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-playtest-startup-v1', passed, runtime, root, owner, project,
        sessionId: session?.id, run, wires, gatewayWires, errors, playtests,
        initialId, initialRef, repairPath, fixtureSources: { index, main, renderer },
        sourceAtStart: before, sourceAtEnd: after, fixtureAuthored: true, realProviderCalls: 0,
        generationSubmissions: 0, perceptionSubmissions: 0, evaluatedCaseWrites: 0,
        productionBudgetsChanged: false, grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    }
    assert.deepEqual(after, before);
    if (!retain) await rm(root, { recursive: true, force: true });
  }
});
