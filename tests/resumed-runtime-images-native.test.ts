import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView, ToolDetail } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const atlasPath = 'prepared tiles/atlas-000.png';
const png = encodePng({ width: 16, height: 16, data: new Uint8Array(16 * 16 * 4).fill(255) });
const manifest = JSON.stringify({
  version: 1, pipelineVersion: 'game-assets-v1', kind: 'sprite_sheet', config: { usage: 'tiles' },
  atlases: [{ file: 'atlas-000.png', sha256: sha(png), width: 16, height: 16 }],
  frames: [{ index: 0, name: 'hero', atlas: 'atlas-000.png',
    rect: { x: 0, y: 0, width: 16, height: 16 }, pivot: { x: 8, y: 8 } }],
}, null, 2) + '\n';
const index = `<!doctype html><meta charset="utf-8"><title>Unpaid resumed runtime source fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script type="module">
import {loadCanvasTiles} from './runtime/tiles/canvas-tiles.mjs';
const atlas=await loadCanvasTiles();const ctx=document.querySelector('canvas').getContext('2d');let presses=0;
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,phase:presses?'done':'ready'},actions:presses?[]:[{id:'show',label:'Draw',key:'SPACE',holdMs:20}]});}
addEventListener('keydown',e=>{if(e.code==='Space'&&e.isTrusted&&!e.repeat){
presses++;atlas.draw(ctx,'hero',{x:80,y:80,width:32,height:32});publish();}});publish();
</script>`;
const monitored = ['apps/agent/playtest-rendering-context.ts', 'apps/agent/server.ts',
  'apps/agent/playtests.ts', 'apps/agent/game-media-inventory.ts', 'apps/desktop/playtest-observer-preload.cjs',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/resumed-runtime-images-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Goal Main resumes a prepared blob atlas identity and reads its original final drawing page', {
  skip: process.platform !== 'darwin', timeout: 120000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_RUNTIME_IMAGES_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-resumed-runtime-images-'));
  const before = await sources(), wires: any[] = [], errors: string[] = [], runs: Run[] = [];
  let phase = 1, step = 0, passed = false, owner = '', playtestId = '';
  let project: Project | undefined, session: SessionView | undefined;
  let local: Awaited<ReturnType<typeof createLocalAgent>>;
  let carried: any, page: any;
  const detail = (id: string) => local.store.list<ToolDetail>('tool-detail', owner).find(d => d.toolCallId === id)!;
  const value = (id: string) => {
    const d = detail(id); assert(d && !d.isError, id);
    return JSON.parse(text(JSON.parse(local.store.get<any>('tool-payload', d.id, owner)!.text).result.content));
  };
  const reuse = (body: any) => {
    for (const m of body.messages.filter((m: any) => m.role === 'system'))
      for (const line of text(m.content).split('\n')) {
        try {
          const parsed = JSON.parse(line);
          if (parsed.latestRuntimeObservation?.reuse) return parsed.latestRuntimeObservation.reuse;
        } catch { /* Other system sections are ordinary prose. */ }
      }
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const report = body.messages?.some((m: any) => text(m.content).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1'));
      const wire: any = { phase, report, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) };
      wires.push(wire);
      assert(wires.length < 18);
      if (body.stream === false) {
        const reply = JSON.stringify({ choices: [{ message: { role: 'assistant',
          content: JSON.stringify({ action: 'continue', summary: '继续核对现有来源；完整游戏未验收。',
            newAttempts: [{ hypothesis: '来源可恢复', steps: ['回读封存绘制页'], successSignal: '原身份仍可核对' }],
            completionAssessment: { status: 'not_ready', explanation: '完整游戏未验收。', missingEvidence: ['完整游戏'] } }),
        }, finish_reason: 'stop' }] });
        wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      let calls: [string, string, object][] = [];
      if (!report) {
        if (phase === 1 && step === 0) {
          if (['prepare_game_asset', 'run_browser_playtest', 'inspect_playtest_capture'].some(name =>
            !body.tools.some((t: any) => t.function.name === name)))
            calls = [['load', 'load_capabilities', { groups: ['image', 'browser', 'perception'] }]];
          else {
            calls = [['prepare', 'prepare_game_asset', { mode: 'canvas-tiles-runtime',
              sourcePath: 'prepared tiles/manifest.json', expectedSourceSha256: sha(manifest), outputDir: 'runtime/tiles' }]];
            step = 1;
          }
        } else if (phase === 1 && step === 1) {
          assert.equal(value('prepare').protocol, 'lightmao-canvas-tiles-v1');
          calls = [['play', 'run_browser_playtest', {
            goal: 'Draw after one trusted Space input', maxSteps: 3, maxDurationSeconds: 30, audioSampleSeconds: 0,
            actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'show' }],
            stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
            assertions: [{ field: 'presses', op: 'eq', value: 1 }],
          }]]; step = 2;
        } else if (phase === 1 && step === 2) {
          const job = value('play'); assert.equal(job.status, 'passed'); playtestId = job.id;
          assert.equal(job.inputActions, 1);
        } else if (phase === 2 && step === 0) {
          carried = reuse(body);
          assert(carried?.runtimeImages, 'actual resumed Main request must include prepared runtime images');
          assert.equal(carried.playtestId, playtestId);
          assert.equal(carried.drawings, undefined, 'runtime images must not manufacture import records');
          assert.equal(carried.acceptance, false);
          const image = carried.runtimeImages.sources.find((s: any) => s.path === atlasPath); assert(image);
          assert.equal(image.sha256, sha(png)); assert.equal(image.bytes, png.length);
          assert.equal(image.example.captureId, 'final');
          assert.equal(image.example.script?.path, 'runtime/tiles/canvas-tiles.mjs');
          assert.equal(image.example.script.sha256,
            sha(await readFile(join(project!.root, image.example.script.path))));
          assert.deepEqual(image.blobBytes, { protocol: 'observed-png-blob-bytes-v1', sha256: sha(png), bytes: png.length });
          assert(text(body.messages.find((m: any) => m.role === 'system').content).includes('加工后图集'));
          if (!body.tools.some((t: any) => t.function.name === 'inspect_playtest_capture'))
            calls = [['reload', 'load_capabilities', { groups: ['perception'] }]];
          else {
            calls = [['draw-page', 'inspect_playtest_capture', { playtestId,
              captureKind: 'rendering', renderingView: 'draws', assetPath: atlasPath, limit: 8 }]];
            step = 1;
          }
        } else if (phase === 2 && step === 1) {
          page = value('draw-page');
          assert.equal(page.captureId, 'final'); assert.equal(page.total, 1);
          const image = carried.runtimeImages.sources[0];
          assert.equal(page.evidenceSha256, image.example.evidenceSha256);
          assert.equal(page.evidenceRef, image.example.evidenceRef);
          assert.equal(page.rows[0].sequence, image.example.sequence);
          assert.equal(page.rows[0].source.sha256, image.sha256);
          assert.deepEqual(page.rows[0].script, image.example.script);
          assert.deepEqual(page.rows[0].source.blobBytes, image.blobBytes);
          assert.equal(page.acceptance, false);
        }
      }
      for (const [, name] of calls) assert(body.tools.some((t: any) => t.function.name === name), name);
      const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], n) => ({
        index: n, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) } : { role: 'assistant', content: '已核对封存来源；实际像素、完整玩法、动作和声音尚未验收。' };
      const frame = (d: object, finish: string | null) => 'data: ' + JSON.stringify({
        id: 'explicit-unpaid-runtime-image-fixture', choices: [{ index: 0, delta: d, finish_reason: finish }],
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack! : String(error));
      if (!res.headersSent) res.writeHead(500); res.end('Explicit unpaid fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-runtime-image-fixture',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({ dataDir: root, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'image-generation', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    const until = async (condition: () => boolean) => {
      const deadline = Date.now() + 45000;
      while (!condition() && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); assert(condition(), 'ordinary Goal did not reach the requested boundary');
    };
    project = await call('/local/projects', { name: 'Unpaid resumed runtime image fixture', engine: 'Web' });
    await mkdir(join(project!.root, 'prepared tiles'), { recursive: true });
    await writeFile(join(project!.root, 'index.html'), index);
    await writeFile(join(project!.root, 'prepared tiles/manifest.json'), manifest);
    await writeFile(join(project!.root, atlasPath), png);
    session = await call('/local/sessions', { projectId: project!.id });
    const first = await call(`/local/sessions/${session!.id}/runs`, { mode: 'ark', workMode: 'goal',
      prompt: '检查现有 Canvas 页面的加工图集来源，安装本地静态加载模块，按一次Space绘制，再在下一轮回读封存来源。',
      goalOptions: { evidencePolicy: 'playtest' } });
    await until(() => local.store.get<Run>('run', first.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', first.id, owner)!);
    assert.equal(runs[0].status, 'completed', runs[0].error); assert(playtestId);
    await local.tick();
    await until(() => local.workflows.goal(owner, session!.id)?.status === 'active');
    phase = 2; step = 0;
    const second = await call(`/local/sessions/${session!.id}/runs`, { mode: 'ark', workMode: 'goal', prompt: '继续' });
    assert.equal(second.goalId, first.goalId);
    await until(() => local.store.get<Run>('run', second.id, owner)?.status !== 'running');
    runs.push(local.store.get<Run>('run', second.id, owner)!);
    assert.equal(runs[1].status, 'completed', runs[1].error); assert(page);
    assert.equal(local.store.list('playtest', owner).length, 1);
    assert.equal(local.store.list<ToolDetail>('tool-detail', owner).filter(d => d.name === 'import_generated_asset').length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(api.store.list('perception-job', owner).length, 0);
    assert.notEqual(local.workflows.goal(owner, session!.id)?.status, 'completed');
    assert.equal(await readFile(join(project!.root, 'index.html'), 'utf8'), index);
    passed = true;
  } finally {
    const playtests = local.store.list('playtest', owner), tools = local.store.list('tool-detail', owner);
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const after = await sources();
    const evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({ protocol: 'resumed-runtime-images-native-v1', runtime, root, owner,
      passed, project, sessionId: session?.id, runs, wires, gatewayWires, errors, playtests, tools, carried, page,
      fixtureSources: { index, manifest }, png: { sha256: sha(png), bytes: png.length },
      sourceAtStart: before, sourceAtEnd: after, fixtureAuthored: true, realProviderCalls: 0,
      generationSubmissions: 0, perceptionSubmissions: 0, evaluatedCaseWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    assert.deepEqual(after, before);
  }
});
