import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { encodePng, decodePng } from '../packages/shared/rgba-png.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Project, Run, SessionView } from '../packages/shared/types.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const text = (value: any): string => typeof value === 'string' ? value : Array.isArray(value)
  ? value.filter(part => part.type === 'text').map(part => text(part.text)).join('\n') : '';
const image = encodePng({ width: 32, height: 16, data: Uint8Array.from(
  { length: 32 * 16 * 4 }, (_, index) => index % 4 === 3 ? 255 :
    Math.floor(index / 4) % 32 < 16 ? 255 : 0) });
const index = `<!doctype html><meta charset="utf-8"><title>Unpaid image consumer fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script type="module" src="src/main.js"></script>`;
const main = `import {paint} from './renderer.js';
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),img=new Image();
img.src='art/sheet.png';await img.decode();let presses=0,correctRole=false;
const actor={role:'hero',slot:'enemy'};
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{presses,correctRole},actions:[{id:'draw',label:'Draw actor',key:'SPACE',holdMs:20}]});}
ctx.fillStyle='#101820';ctx.fillRect(0,0,320,240);publish();
addEventListener('keydown',event=>{if(event.code==='Space'&&event.isTrusted&&!event.repeat){
presses++;correctRole=paint(ctx,img,actor)===0;publish();}});
`;
const renderer = `const frames={hero:0,enemy:16};
export function paint(ctx,img,actor){
  const x=frames[actor.slot];
  ctx.drawImage(img,x,0,16,16,80,70,32,32);
  return x;
}
`;
const fixed = renderer.replace('frames[actor.slot]', 'frames[actor.role]');
const monitored = ['apps/agent/playtest-rendering-context.ts', 'apps/agent/playtests.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/server.ts', 'apps/desktop/playtest-observer-preload.cjs',
  'apps/desktop/playtest-worker.cjs', 'packages/shared/system-one.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/draw-consumer-source-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main reads a saved image consumer source, repairs its role selector and repeats the same native input',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_DRAW_CONSUMER_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-draw-consumer-main-'));
    const before = await sources(), wires: any[] = [], errors: string[] = [];
    let passed = false, owner = '', step = 0, oldId = '', newId = '', oldRef = '';
    let oldPage: any, newPage: any, project: Project | undefined, session: SessionView | undefined, run: Run | undefined;
    const message = (body: any, id: string) => {
      const value = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
      assert(value, 'actual next Main request must contain ' + id); return text(value.content);
    };
    const value = (body: any, id: string) => {
      const result = message(body, id), end = result.lastIndexOf('\n详情引用 ');
      return JSON.parse(result.slice(result.indexOf('{'), end < 0 ? undefined : end));
    };
    const play = { goal: 'Verify real image frame selection after one trusted input',
      maxSteps: 3, maxDurationSeconds: 30, audioSampleSeconds: 0,
      actionRules: [{ when: [{ field: 'presses', op: 'eq', value: 0 }], actionId: 'draw' }],
      stopWhen: { all: [{ field: 'presses', op: 'eq', value: 1 }] },
      assertions: [{ field: 'correctRole', op: 'eq', value: true }] };
    const draw = (playtestId: string) => ({ playtestId, captureKind: 'rendering',
      renderingView: 'draws', assetPath: 'art/sheet.png', limit: 8 });
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        const wire: any = { step, body: raw, bytes: Buffer.byteLength(raw), sha256: sha(raw) }; wires.push(wire);
        assert(wires.length < 16); assert.equal(body.stream, true);
        assert.equal(req.url, '/api/v3/chat/completions');
        let calls: [string, string, object][] = [];
        if (step === 0 && ['run_browser_playtest', 'inspect_playtest_capture'].some(name =>
          !body.tools.some((tool: any) => tool.function.name === name)))
          calls = [['load', 'load_capabilities', { groups: ['browser', 'perception'] }]];
        else if (step === 0) { calls = [['before', 'run_browser_playtest', play]]; step++; }
        else if (step === 1) {
          const result = message(body, 'before'); assert(result.includes(' · failed · 版本 '));
          oldId = result.match(/\n([a-f0-9-]{36}) · failed · 版本 /)![1];
          calls = [['old-draw', 'inspect_playtest_capture', draw(oldId)]]; step++;
        } else if (step === 2) {
          oldPage = value(body, 'old-draw'); assert.equal(oldPage.total, 1);
          const row = oldPage.rows[0]; assert.equal(row.source.sha256, sha(image));
          assert.equal(row.sourceRect.x, 16); assert.equal(row.script.path, 'src/renderer.js');
          assert.equal(row.script.sha256, sha(renderer)); assert.equal(row.script.line, 4);
          assert.equal(oldPage.acceptance, false);
          oldRef = message(body, 'old-draw').match(/\n详情引用 ([a-f0-9]{64})/)![1];
          calls = [['read-consumer', 'read_file', { path: row.script.path, offset: 0, limit: 4000 }]]; step++;
        } else if (step === 3) {
          const source = message(body, 'read-consumer');
          assert(source.includes(sha(renderer))); assert(source.includes('frames[actor.slot]'));
          calls = [['repair', 'edit_file', { path: 'src/renderer.js', expectedSha256: sha(renderer),
            oldText: 'frames[actor.slot]', newText: 'frames[actor.role]' }]]; step++;
        } else if (step === 4) {
          assert.equal(value(body, 'repair').writeApplied, true);
          // Saved rendering evidence remains valid for its historical source.
          if (body.messages.some((m: any) => m.role === 'tool' && m.tool_call_id === 'old-draw'))
            assert.deepEqual(value(body, 'old-draw'), oldPage);
          calls = [['historical-page', 'read_tool_result', { ref: oldRef, view: 'result' }]]; step++;
        } else if (step === 5) {
          calls = [['sealed-old', 'inspect_playtest_capture', draw(oldId)]]; step++;
        } else if (step === 6) {
          assert.deepEqual(value(body, 'sealed-old'), oldPage, 'Old playtest still reports its original consumer');
          calls = [['read-current', 'read_file', { path: 'src/renderer.js', offset: 0, limit: 4000 }]]; step++;
        } else if (step === 7) {
          assert(message(body, 'read-current').includes(sha(fixed)));
          assert(message(body, 'read-current').includes('frames[actor.role]'));
          calls = [['after', 'run_browser_playtest', play]]; step++;
        } else if (step === 8) {
          const result = message(body, 'after'); assert(result.includes(' · passed · 版本 '));
          newId = result.match(/\n([a-f0-9-]{36}) · passed · 版本 /)![1];
          calls = [['new-draw', 'inspect_playtest_capture', draw(newId)]]; step++;
        } else {
          assert.equal(step, 9); newPage = value(body, 'new-draw');
          assert.equal(newPage.rows[0].script.sha256, sha(fixed));
          assert.equal(newPage.rows[0].sourceRect.x, 0);
          assert.equal(newPage.rows[0].source.sha256, oldPage.rows[0].source.sha256);
          assert.notEqual(newPage.sourceSha256, oldPage.sourceSha256);
        }
        for (const [, name] of calls) assert(body.tools.some((tool: any) => tool.function.name === name), name);
        const delta = calls.length ? { role: 'assistant', tool_calls: calls.map(([id, name, args], index) => ({
          index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })) } : { role: 'assistant', content: '已按保存的绘制位置修复消费者并以同样真实输入复验；完整游戏未验收。' };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'explicit-unpaid-draw-consumer', choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, calls.length ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.reply = { body: reply, bytes: Buffer.byteLength(reply), sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(error instanceof Error ? error.stack! : String(error));
        if (!res.headersSent) res.writeHead(500); res.end('Unpaid consumer fixture rejected request');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-draw-consumer',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({ dataDir: root, apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
        method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
      })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Unpaid consumer source fixture', engine: 'Web' } })).json<Project>();
      await mkdir(join(project.root, 'src'), { recursive: true }); await mkdir(join(project.root, 'art'), { recursive: true });
      for (const [path, content] of [['index.html', index], ['src/main.js', main], ['src/renderer.js', renderer]])
        await writeFile(join(project.root, path), content);
      await writeFile(join(project.root, 'art/sheet.png'), image);
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json<SessionView>();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act',
          prompt: '试玩现有画布，读取保存的图片绘制位置与消费者源码，修复角色素材选择，再用相同按键复测。' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json<Run>();
      const deadline = Date.now() + 70000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(run.status, 'completed', run.error); assert(oldPage && newPage);
      assert.equal(await readFile(join(project.root, 'src/renderer.js'), 'utf8'), fixed);
      const jobs = local.store.list<any>('playtest', owner); assert.equal(jobs.length, 2);
      for (const job of jobs) {
        assert.equal(job.inputActions, 1); assert.equal(job.lastObservedState.presses, 1);
        assert.equal(job.status, job.id === oldId ? 'failed' : 'passed');
        const shot = decodePng(await readFile(join(root, 'playtests', owner, job.id, 'screenshot.png')));
        const scale = job.runtimeDiagnostics.viewportReceipt.devicePixelRatio;
        const at = (Math.floor(80 * scale) * shot.width + Math.floor(90 * scale)) * 4;
        assert.deepEqual(Array.from(shot.data.slice(at, at + 4)),
          job.id === oldId ? [0, 0, 0, 255] : [255, 255, 255, 255]);
      }
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('perception-job', owner).length, 0); passed = true;
    } finally {
      const playtests = local.store.list('playtest', owner);
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const after = await sources();
      const evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({ protocol: 'native-draw-consumer-source-v1', runtime,
        root, owner, passed, project, sessionId: session?.id, run, wires, gatewayWires, errors, playtests,
        oldId, newId, oldRef, oldPage, newPage, fixtureSources: { index, main, renderer, fixed },
        image: { sha256: sha(image), bytes: image.length }, sourceAtStart: before, sourceAtEnd: after,
        fixtureAuthored: true, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
        evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
      assert.deepEqual(after, before);
    }
  });
