import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const html = `<!doctype html><meta charset="utf-8"><title>Unpaid event-frame fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>const state={phase:'ready',event:0,presses:0};function publish(){
const key=state.presses<3?'SPACE':null;document.querySelector('[data-lightmao-playtest]').textContent=
JSON.stringify({state,actions:key?[{id:'advance',label:'Advance recorded event',key,holdMs:20}]:[]});
const c=document.querySelector('canvas').getContext('2d');
c.fillStyle=['black','red','blue','white'][state.presses];c.fillRect(0,0,320,240);}
addEventListener('keydown',e=>{if(!e.isTrusted||e.repeat||e.code!=='Space'||state.presses>=3)return;
state.presses++;state.event=state.presses;state.phase=state.presses===3?'result':'battle';publish();});publish();</script>`;
const monitored = ['apps/agent/reference-visual-window.ts', 'apps/agent/reference-media.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/assessment-sampling.ts', 'apps/agent/tool-context.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/reference-visual-window-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main compares exact saved window pixels, recovers a lost ACK and distinguishes repeated frame names', {
  skip: process.platform !== 'darwin', timeout: 120000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_REFERENCE_VISUAL_WINDOW_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-visual-window-main-'));
  const sourceAtStart = await sources(), decoder = await detectFfmpeg(); assert(decoder);
  const generator = new IsolatedExecutor(join(root, 'generator'));
  try {
    assert((await generator.ready()).available);
    await runMediaProcess(generator, decoder, root, ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=24:d=3',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'original.mp4'], undefined, 20000);
  } finally { await generator.close(); }
  const original = await readFile(join(root, 'original.mp4'));
  const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], errors: string[] = [];
  const selections: any[] = [], results: any[] = [], refusals: any[] = [];
  let project: any, session: any, run: Run, owner = '', reference: any, passed = false;
  let phase = 'load', jobId = '', windowId = '', actualId = '', scoreId = '', firstScoreId = '';
  let drop = true;
  const message = (body: any, id: string) => {
    const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m, id);
    return text(m.content);
  };
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const prompt = JSON.parse(body.messages.at(-1).content[0].text);
        assert([2, 3].includes(prompt.evidence.length));
        const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          summary: 'Explicit unpaid transport fixture; game fidelity and autonomy unverified.',
          observations: prompt.evidence.map((row: any) => ({
            evidenceId: row.id, text: 'Saved image submitted; no semantic fidelity verdict.', confidence: .5,
          })), unknowns: ['Continuous motion, audio, synchronization and full game remain unverified.'],
        }) }, finish_reason: 'stop' }], usage: { total_tokens: 2 } });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 13, 'Existing ordinary Main run budget');
      const wire: any = { phase, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
      let call: [string, string, any] | undefined;
      if (phase === 'load') { call = ['load', 'load_capabilities', { groups: ['game', 'perception'] }]; phase = 'play'; }
      else if (phase === 'play') {
        assert(JSON.stringify(body.tools.find((t: any) => t.function.name === 'evaluate_game_visuals'))
          .includes('windowIntentId'));
        call = ['play', 'run_browser_playtest', {
          goal: 'Record two short events and result through trusted native input',
          maxDurationSeconds: 30, audioSampleSeconds: 0, viewport: { width: 320, height: 240 },
          actionRules: [{ when: [{ field: 'presses', op: 'lte', value: 2 }], actionId: 'advance' }],
          captureTargets: [1, 2].map(event => ({ id: 'event' + event, all: [{ field: 'event', op: 'eq', value: event }] })),
          stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'result' }] },
          assertions: [{ field: 'presses', op: 'eq', value: 3 }],
        }]; phase = 'window-a';
      } else if (phase === 'window-a' || phase === 'window-b') {
        const first = phase === 'window-a';
        if (first) jobId = message(body, 'play').match(/\n([a-f0-9-]{36}) · passed · 版本 /)![1];
        else assert.equal(message(body, 'reuse').match(/任务 ([a-f0-9-]{36})/)![1], firstScoreId);
        call = [first ? 'window-a' : 'window-b', 'analyze_reference', {
          referenceId: reference.id, purpose: 'vision', window: {
            startSeconds: first ? .2 : 1.2, durationSeconds: .6, frameCount: 3,
            crop: { x: 10, y: 12, width: 80, height: 64 }, focus: 'Inspect this explicit unpaid event window',
          },
        }]; phase = first ? 'compare-a' : 'compare-b';
      } else if (phase === 'compare-a' || phase === 'compare-b') {
        const first = phase === 'compare-a', s = message(body, first ? 'window-a' : 'window-b');
        windowId = /windowIntentId=([a-f0-9]{64})/u.exec(s)![1];
        assert(s.includes('evaluate_game_visuals'));
        const selection = { referenceId: reference.id, playtestId: jobId, windowIntentId: windowId,
          stagePairs: [{ referenceFrameId: 'frame-1', actualWhen: {
            all: [{ field: 'event', op: 'eq', value: first ? 1 : 2 }],
          } }] };
        selections.push(selection); call = [first ? 'compare-a' : 'compare-b', 'evaluate_game_visuals', selection];
        phase = first ? 'recover-a' : 'read-b';
      } else if (phase === 'recover-a') {
        assert(message(body, 'compare-a').includes('错误') || message(body, 'compare-a').includes('失败'));
        call = ['recover-a', 'evaluate_game_visuals', selections[0]]; phase = 'read-a';
      } else if (phase === 'read-a' || phase === 'read-b') {
        const first = phase === 'read-a', s = message(body, first ? 'recover-a' : 'compare-b');
        assert(s.includes('不授予整局验收')); assert(s.includes(windowId));
        assert(s.includes('参考裁片 {"x":10,"y":12,"width":80,"height":64}'));
        scoreId = s.match(/任务 ([a-f0-9-]{36})/)![1];
        actualId = s.match(/actual-(capture-\d+)/)![1];
        results.push({ scoreId, windowId, actualId, summary: s });
        if (first) firstScoreId = scoreId;
        call = [first ? 'read-a' : 'read-b', 'get_perception_result', { jobId: scoreId, waitSeconds: 25 }];
        phase = first ? 'reuse' : 'missing';
      } else if (phase === 'reuse') {
        assert(message(body, 'read-a').includes('completed'));
        call = ['reuse', 'evaluate_game_visuals', { referenceId: reference.id, playtestId: jobId, windowIntentId: windowId,
          pairs: [{ referenceFrameId: 'frame-1', actualCaptureId: actualId }] }]; phase = 'window-b';
      } else if (phase === 'missing') {
        assert(message(body, 'read-b').includes('completed'));
        call = ['missing', 'evaluate_game_visuals', { referenceId: reference.id, playtestId: jobId, windowIntentId: windowId,
          pairs: [{ referenceFrameId: 'frame-9', actualCaptureId: actualId }] }]; phase = 'done';
      } else {
        assert.equal(phase, 'done'); assert(message(body, 'missing').includes('未回退'));
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]), call[1]);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '已核对短时窗口与未知回执复用；完整游戏复刻未验收。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = { body: frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n' };
      wire.reply.sha256 = sha(wire.reply.body);
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply.body);
    } catch (error) {
      errors.push(error instanceof Error ? error.stack! : String(error));
      if (!res.headersSent) res.writeHead(500); res.end('Explicit unpaid window fixture rejected request');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-window-comparison',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (req.url.startsWith('/api/perception')) {
      effects.push({ method: req.method, url: req.url, status: reply.statusCode,
        request: req.body, response: typeof payload === 'string' ? payload : undefined });
      if (req.method === 'POST' && (req.body as any)?.requestId?.startsWith('comparison:') && drop) {
        drop = false; req.raw.socket.destroy();
      }
    }
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
    })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Explicit unpaid short event comparison', engine: 'Web' } })).json();
    await writeFile(join(project.root, 'index.html'), html);
    reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
      (async function* () { yield original; })());
    reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
    session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id } })).json();
    const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id],
        prompt: '试玩当前工程，分析原片短时窗口，用明确的窗口帧对比两个已记录事件；核对回执复用与缺失帧。' } });
    assert.equal(started.statusCode, 200, started.body); run = started.json();
    const deadline = Date.now() + 75000;
    while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', run.id, owner)?.status === 'running')
      await delay(25);
    assert.deepEqual(errors, []); run = local.store.get<Run>('run', run.id, owner)!;
    assert.equal(run.status, 'completed', run.error);
    assert.equal(local.playtests.get(owner, jobId).inputActions, 3);
    assert.equal(api.store.list('perception-job', owner).length, 4);
    assert.equal(api.store.list('generation', owner).length, 0);
    const comparisons: any[] = local.store.list('visual-comparison', owner);
    assert.equal(comparisons.length, 2); assert.equal(local.store.list('visual-assessment', owner).length, 0);
    assert.notEqual(results[0].scoreId, results[1].scoreId);
    assert.notEqual(comparisons[0].referenceWindow.sampleSha256, comparisons[1].referenceWindow.sampleSha256);
    assert.notEqual(comparisons[0].referenceWindow.frames[0].sha256, comparisons[1].referenceWindow.frames[0].sha256);
    assert.equal(effects.filter(e => e.method === 'POST' && e.url === '/api/perception').length, 4);
    assert.equal(effects.filter(e => e.url.startsWith('/api/perception/by-request?')).length, 1);
    assert.equal(perceptions.length, 4);
    const savedPath = join(root, 'agent/reference-media', sha(owner), reference.id);
    const originalWindow: any = local.store.get('reference-window-observation-intent', windowId, owner);
    const selected = { windowIntentId: windowId, pairs: [{ referenceFrameId: 'frame-1', actualCaptureId: actualId }] };
    const attempt = async (name: string) => {
      const before = effects.length;
      let error: any;
      try { await local.references.evaluate(owner, project.id, reference.id, jobId,
        login.token, session.id, run.id, local.playtests, undefined, selected); }
      catch (caught) { error = caught; }
      assert(error, name); assert.equal(effects.length, before, name + ' must fail before any perception HTTP');
      refusals.push({ name, message: error.message, code: error.code, submission: error.submission });
    };
    for (const [name, path] of [
      ['frame-bytes', join(savedPath, 'motion-windows', windowId, 'frame-1.jpg')],
      ['original-bytes', join(savedPath, 'original')],
    ]) {
      const before = await readFile(path), changed = Buffer.concat([before, Buffer.from('tamper')]);
      await writeFile(path, changed);
      try { await attempt(name); } finally { await writeFile(path, before); }
    }
    for (const [name, change] of [
      ['foreign-owner', { ownerId: 'foreign' }],
      ['foreign-project', { projectId: 'foreign' }],
      ['stale-source', { sourceVersion: sha('stale') }],
      ['changed-requested-time', { sample: { ...originalWindow.sample,
        frames: originalWindow.sample.frames.map((f: any, i: number) => i === 1 ? { ...f, requestedSeconds: f.requestedSeconds + .001 } : f) } }],
    ] as const) {
      local.store.put('reference-window-observation-intent', owner, { ...originalWindow, ...change });
      try { await attempt(name); } finally { local.store.put('reference-window-observation-intent', owner, originalWindow); }
    }
    const continuousId = sha('continuous-video-intent');
    await assert.rejects(() => local.references.evaluate(owner, project.id, reference.id, jobId,
      login.token, session.id, run.id, local.playtests, undefined,
      { ...selected, windowIntentId: continuousId }), { code: 'REFERENCE_WINDOW_FRAME_MISSING' });
    assert.equal(effects.filter(e => e.method === 'POST' && e.url === '/api/perception').length, 4);
    assert.equal(perceptions.length, 4);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), html); passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-reference-visual-window-v1', runtime, root, owner, passed, project, sessionId: session?.id,
      run: run!, reference, jobId, wires, gatewayWires, perceptions, effects, selections, results, refusals, errors, html,
      sourceAtStart, sourceAtEnd, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
