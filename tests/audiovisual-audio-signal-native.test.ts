// Actual engine input, MovieWriter stereo PCM and the public capture tool.
// Local SystemOne replies are explicit unbilled controls, not model judgement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { originalAudioSignalPage, audioSignalContext } from '../apps/agent/audiovisual-audio-signal.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { PlaytestJob, Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (v: any) => JSON.parse(v.content[0].text);
const sourcePaths = [
  'apps/agent/audiovisual-audio-signal.ts', 'apps/agent/playtest-video-audio.ts',
  'apps/agent/playtests.ts', 'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts',
  'apps/agent/godot-audiovisual-timeline.ts', 'packages/shared/wav.ts',
  'dist/agent/server.js', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
];
const sourcePins = async () => Promise.all(sourcePaths.map(async path => ({
  path: resolve(path), sha256: sha(await readFile(path)),
})));
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const files = {
  'main.gd': `extends Node2D
var active := false
var sound := AudioStreamPlayer.new()
func _ready():
\tvar bytes := PackedByteArray()
\tbytes.resize(48000)
\tfor i in range(12000):
\t\tvar sample := int(sin(float(i) * TAU * 880.0 / 48000.0) * 6000.0)
\t\tbytes.encode_s16(i * 4, sample)
\t\tbytes.encode_s16(i * 4 + 2, -sample)
\tvar stream := AudioStreamWAV.new()
\tstream.format = AudioStreamWAV.FORMAT_16_BITS
\tstream.mix_rate = 48000
\tstream.stereo = true
\tstream.data = bytes
\tsound.stream = stream
\tadd_child(sound)
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE and not active:
\t\tactive = true
\t\tawait get_tree().create_timer(0.15).timeout
\t\tsound.play()
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="AudioSignalProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};

test('original stereo audio signal pages retain actual PCM and current-source ownership', {
  skip: !available, timeout: 120000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-audio-signal-native-'));
  const sources = await sourcePins();
  const store = new Store(join(root, 'local.sqlite'));
  const owner = randomUUID(), session = randomUUID(), run = randomUUID(), decisions: any[] = [], network: any[] = [];
  const api = Fastify();
  api.addHook('onRequest', async req => { network.push({ method: req.method, url: req.url }); });
  api.post('/api/v1/systemone', async req => {
    const body = req.body as any, operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
    const reply = { requestId: 'explicit-unbilled-signal-input', model: 'local-unbilled-protocol',
      answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
        const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
        return [id, { type: 'choice', choice, confidence: 1,
          probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
      })) };
    decisions.push({ body, reply }); return reply;
  });
  await api.listen({ host: '127.0.0.1', port: 0 });
  const projects = new ProjectService(store, root), executor = new IsolatedExecutor(root);
  const engines = new EngineService(store, root, executor, projects, godot);
  const playtests = new PlaytestService(store, root, executor, projects, api.listeningOrigin, undefined, engines);
  const references = new ReferenceMediaService(store, root, projects, executor, api.listeningOrigin, new TraceService(store));
  let project: any, played: any, native: any, passed = false, failure = '';
  const pages: any[] = [], refusals: string[] = [], toolOutputs: any[] = [];
  try {
    assert((await executor.ready()).available);
    project = await projects.create(owner, { name: 'Original stereo signal diagnostic', engine: 'Godot', description: 'Unbilled input fixture' });
    for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
    const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
    const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run, token: 'unpaid',
      runs: new Set([run]), allowed: ['run_godot_playtest'], authorize: async () => {}, authorizeGodot: async () => {},
    }).find(t => t.name === 'run_godot_playtest')!;
    played = value(await runner.execute('record', { goal: 'Press Space and record one engine second',
      visible: true, viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
      assertions: [{ field: 'active', op: 'eq', value: true }] }));
    assert.equal(played.status, 'passed', JSON.stringify(played));
    const toolFor = (actor: string) => createPerceptionTools({ references, playtests, owner: actor,
      project: project.id, session, run, token: 'unpaid', runs: new Set([run]),
      allowed: ['inspect_playtest_capture'],
    }).find(t => t.name === 'inspect_playtest_capture')!;
    const inspect = toolFor(owner);
    native = await playtests.nativeAudiovisualEvidence(owner, played.id, 'native-video');
    const selection = { startSample: 0, endSample: native.movie.metadata.pcm.sampleRate,
      blockSamples: 480, rmsThreshold: .02 };
    const args = { playtestId: played.id, captureKind: 'audiovisual',
      videoClipId: 'native-video', audioSignal: selection };
    const networkBefore = network.length;
    let offset = 0;
    do {
      const parameters = { ...args, offset, limit: 32 };
      const output = await inspect.execute('signal-' + offset, parameters);
      toolOutputs.push({ parameters, output });
      const page = value(output);
      assert.equal(page.version, 'original-audio-signal-page-v1');
      assert.equal(page.parent.containerSha256, sha(native.movie.bytes));
      assert.equal(page.parent.rawPcmSha256, sha(native.movie.pcm));
      assert.equal(page.parent.clock, 'fixed-engine-time');
      assert.equal(page.acceptance, false); assert.equal(page.eventIdentity, 'unknown');
      assert.equal(page.semanticSynchronization, 'unverified');
      assert.equal(page.offset, offset); assert(page.rows.length > 0 && page.rows.length <= 32);
      if (pages.length) assert.equal(page.pageIdentitySha256, pages[0].pageIdentitySha256);
      pages.push(page); offset = page.nextOffset;
    } while (offset !== null);
    const repeated = value(await inspect.execute('repeat', { ...args, offset: 0, limit: 32 }));
    assert.deepEqual(repeated, pages[0]);
    assert.equal(network.length, networkBefore, 'Signal pages never send model or perception requests');
    // Independent WAV chunk walk and sample math; no production PCM parser,
    // block mapper or signal module determines the expected values.
    const wav: Buffer = native.movie.pcm;
    let pcmAt = -1, channels = 0, sampleRate = 0;
    for (let p = 12; p + 8 <= wav.length;) {
      const bytes = wav.readUInt32LE(p + 4), start = p + 8;
      if (wav.toString('ascii', p, p + 4) === 'fmt ') {
        assert.equal(wav.readUInt16LE(start), 1);
        channels = wav.readUInt16LE(start + 2); sampleRate = wav.readUInt32LE(start + 4);
      }
      if (wav.toString('ascii', p, p + 4) === 'data') pcmAt = start;
      p = start + bytes + bytes % 2;
    }
    assert(pcmAt > 0); assert.equal(channels, 2); assert.equal(sampleRate, 48000);
    const rows = pages.flatMap(p => p.rows);
    assert.equal(rows.length, pages[0].total);
    assert.equal(sha(JSON.stringify(rows)), pages[0].rowsSha256);
    let cursor = 0;
    for (const [index, row] of rows.entries()) {
      assert.equal(row.index, index); assert.equal(row.startSample, cursor);
      assert.equal(row.ptsStartSample, row.startSample); assert.equal(row.ptsEndSample, row.endSample);
      const squares = [0, 0], peaks = [0, 0];
      for (let i = row.startSample; i < row.endSample; i++) for (let c = 0; c < 2; c++) {
        const x = wav.readInt16LE(pcmAt + i * 4 + c * 2) / 32768;
        squares[c] += x * x; peaks[c] = Math.max(peaks[c], Math.abs(x));
      }
      const count = row.endSample - row.startSample;
      assert(Math.abs(row.rms - Math.sqrt((squares[0] + squares[1]) / (2 * count))) < 1e-12);
      for (let c = 0; c < 2; c++) {
        assert(Math.abs(row.channels[c].rms - Math.sqrt(squares[c] / count)) < 1e-12);
        assert.equal(row.channels[c].peak, peaks[c]);
      }
      assert.equal(row.aboveThreshold, row.rms >= selection.rmsThreshold);
      if (!index) assert.equal(row.transition, row.aboveThreshold ? 'already-above' : 'initial');
      if (index) assert.equal(row.transition, rows[index - 1].aboveThreshold === row.aboveThreshold
        ? 'none' : row.aboveThreshold ? 'rising' : 'falling');
      cursor = row.endSample;
    }
    assert.equal(cursor, selection.endSample);
    assert(rows.some(r => r.transition === 'rising') && rows.some(r => r.transition === 'falling'));
    assert(rows.some(r => r.channels.every((c: any) => c.rms > .05)), 'Both original channels contain the signal');
    const reject = async (label: string, parameters: any, tool = inspect) => {
      const output = await tool.execute(label, parameters);
      toolOutputs.push({ parameters, output });
      assert.equal((output.details as any)?.failed, true, label); refusals.push(label);
    };
    await reject('foreign-owner', args, toolFor(randomUUID()));
    await reject('wrong-parent', { ...args, videoClipId: 'video-0' });
    await reject('empty-window', { ...args, audioSignal: { ...selection, endSample: 0 } });
    await reject('outside-window', { ...args, audioSignal: { ...selection, endSample: 60 * 48000 } });
    await reject('too-many-rows', { ...args, audioSignal: { ...selection, blockSamples: 1 } });
    await reject('mixed-observation', { ...args, timelineView: 'audio' });
    await writeFile(join(project.root, 'main.gd'), files['main.gd'] + '\n# changed current source\n');
    await reject('source-changed', args);
    assert.equal(store.list('playtest', owner).length, 1);
    assert.equal(store.list('video-observation-intent', owner).length, 0);
    assert.equal(store.list('playtest-audio-observation-intent', owner).length, 0);
    assert.equal(network.length, networkBefore);
    assert.deepEqual(await sourcePins(), sources);
    passed = true;
  } catch (e) {
    failure = e instanceof Error ? e.stack ?? e.message : String(e); throw e;
  } finally {
    await references.close(); await playtests.close(); await engines.close(); await api.close();
    await writeFile(join(root, 'evidence.json'), JSON.stringify({
      protocol: 'original-audio-signal-native-v1', root, owner, session, run, project, files,
      played, pages, refusals, toolOutputs, decisions, network, sources, passed, failure, paidCalls: 0,
      movie: native && { metadata: native.movie.metadata, pcmSha256: sha(native.movie.pcm) },
      semanticSynchronization: 'unverified', fullGoalComplete: false,
    }, null, 2));
    store.close(); console.log('Original signal evidence: ' + join(root, 'evidence.json'));
  }
});

const browserFixture = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0,pressedAt=0;
const ctx=document.querySelector('canvas').getContext('2d'),ac=new AudioContext();
addEventListener('keydown',e=>{
 if(e.key!==' '||e.repeat||inputs)return;inputs++;pressedAt=performance.now();ac.resume();
 const o=ac.createOscillator(),g=ac.createGain();o.frequency.value=880;
 const t=ac.currentTime+.15;g.gain.setValueAtTime(0,ac.currentTime);
 g.gain.setValueAtTime(.2,t);g.gain.setValueAtTime(0,t+.25);
 o.connect(g).connect(ac.destination);o.start(t);o.stop(t+.26);
});
function draw(t){ctx.fillStyle=inputs?'#f00':'#000';ctx.fillRect(0,0,320,240);
 document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
 state:{inputs,finished:inputs&&t-pressedAt>1200},
 actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}
requestAnimationFrame(draw);</script>`;

test('ordinary Main consumes original browser audio signal pages with attested PCM and bounded context',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const root = await realpath(await mkdtemp('/tmp/lm-audio-signal-main-')), sources = await sourcePins();
    let api: Awaited<ReturnType<typeof createApi>> | undefined;
    let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
    let owner = '', project: any, session: any, run: any, played: PlaytestJob | undefined;
    let passed = false, failure = '';
    const requests: any[] = [], errors: string[] = [], visiblePages: any[] = [], pages: any[] = [];
    const refusals: any[] = [], timelineControls: any[] = [];
    let gateway: ReturnType<typeof captureNativeGatewayBodies> = [], rawSha256 = '', rawTimelineSha256 = '';
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const n = requests.push({ body: raw, sha256: sha(raw) });
        await writeFile(join(root, 'request-' + n + '.json'), raw);
        played = n >= 3 ? local!.store.list<PlaytestJob>('playtest', owner)[0] : undefined;
        if (n >= 5) {
          const tool = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'signal-main-' + (n - 1));
          assert(tool, 'Actual previous tool result must be delivered to Main');
          const p = JSON.parse(tool.content.split('\n')[1]);
          assert.equal(p.version, 'original-audio-signal-page-v1');
          assert(p.rows.length > 0 && p.contextOmittedRows > 0, 'Context must preserve complete rows and report omissions');
          assert.equal(p.nextOffset, p.offset + p.rows.length);
          assert.equal(p.parent.containerSha256, played!.videoCapture!.samples[0].webm.sha256);
          assert.equal(p.parent.rawPcmSha256, played!.videoCapture!.samples[0].audio!.rawPcm.sha256);
          assert.equal(p.parent.clock, 'original-container-pts');
          assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.acceptance, false);
          if (visiblePages.length) {
            assert.equal(p.offset, visiblePages.at(-1).nextOffset);
            assert.equal(p.pageIdentitySha256, visiblePages[0].pageIdentitySha256);
          }
          visiblePages.push(p);
        }
        const audio = played?.videoCapture?.samples[0].audio;
        const selection = audio && { startSample: 0, endSample: audio.rawPcm.sampleRate,
          blockSamples: 480, rmsThreshold: .02 };
        const calls: [string, object][] = [
          ['load_capabilities', { groups: ['game', 'perception'] }],
          ['run_browser_playtest', { goal: 'Capture actual input pixels and audio in one original recording',
            videoSample: { seconds: 4, includeAudio: true }, maxDurationSeconds: 30,
            viewport: { width: 320, height: 240 },
            actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
            stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
            assertions: [{ field: 'inputs', op: 'eq', value: 1 }] }],
          ['inspect_playtest_capture', { playtestId: played?.id, captureKind: 'audiovisual',
            timelineView: 'audio', limit: 4 }],
          ['inspect_playtest_capture', { playtestId: played?.id, captureKind: 'audiovisual',
            audioSignal: selection, limit: 32 }],
          ['inspect_playtest_capture', { playtestId: played?.id, captureKind: 'audiovisual',
            audioSignal: selection, offset: visiblePages.at(-1)?.nextOffset, limit: 32 }],
        ];
        assert(n <= 6); const call = calls[n - 1];
        if (call) assert(body.tools.some((t: any) => t.function.name === call[0]));
        if (n === 2) {
          assert(raw.includes('audioSignal')); assert(raw.includes('already-above'));
          assert(raw.includes('raw parent rate')); assert(raw.includes('No decoding/network/model/input'));
        }
        if (played) { assert.equal(played.status, 'passed'); assert.equal(played.inputActions, 1); }
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'signal-main-' + n,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已读取真实原PCM信号页；事件起点、语义和同步仍未验证。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'explicit-unbilled-signal-main', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (e) {
        errors.push(String(e)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"original signal protocol failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    try {
      api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-fixture',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
      gateway = captureNativeGatewayBodies(api.app);
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Original browser signal', engine: 'Three.js', description: 'Unbilled native fixture' } })).json();
      await writeFile(join(project.root, 'index.html'), browserFixture);
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { prompt: '试玩当前工程，记录同一次输入的音画，并读取原PCM的分块信号。',
          mode: 'ark', workMode: 'act' } });
      assert.equal(started.statusCode, 200, started.body); run = started.json();
      const deadline = Date.now() + 60000;
      while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await delay(25);
      assert.deepEqual(errors, []);
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      assert.equal(requests.length, 6); assert.equal(gateway.length, 6); assert.equal(visiblePages.length, 2);
      assert.equal(local.store.list('playtest', owner).length, 1);
      const details = local.store.list<any>('tool-detail', owner).filter(t => t.runId === run.id);
      assert.equal(details.length, 5); assert(details.every(t => !t.isError && t.state === 'completed'));
      const inspectFor = (actor: string) => createPerceptionTools({
        playtests: local!.playtests, references: local!.references, owner: actor, project: project.id,
        session: session.id, run: run.id, token: 'unpaid', runs: new Set([run.id]),
        allowed: ['inspect_playtest_capture'],
      }).find(t => t.name === 'inspect_playtest_capture')!;
      const inspect = inspectFor(owner), video = played!.videoCapture!.samples[0], audio = video.audio!;
      const selection = { startSample: 0, endSample: audio.rawPcm.sampleRate, blockSamples: 480, rmsThreshold: .02 };
      const args = { playtestId: played!.id, captureKind: 'audiovisual', videoClipId: video.id, audioSignal: selection };
      let offset = 0;
      do {
        const p = value(await inspect.execute('full-' + offset, { ...args, offset, limit: 32 }));
        assert.equal(p.version, 'original-audio-signal-page-v1');
        assert.equal(p.pageIdentitySha256, visiblePages[0].pageIdentitySha256);
        pages.push(p); offset = p.nextOffset;
      } while (offset !== null);
      const folder = join(root, 'agent', 'playtests', owner, played!.id);
      const raw = await readFile(join(folder, video.id + '.audio-source.wav'));
      rawSha256 = sha(raw); rawTimelineSha256 = sha(JSON.stringify(audio.frames));
      assert.equal(rawSha256, pages[0].parent.rawPcmSha256);
      assert.equal(rawTimelineSha256, pages[0].parent.rawTimelineSha256);
      // Walk original RIFF chunks and calculate every row independently.
      let pcmAt = -1, channels = 0, rate = 0;
      for (let p = 12; p + 8 <= raw.length;) {
        const size = raw.readUInt32LE(p + 4), start = p + 8, tag = raw.toString('ascii', p, p + 4);
        if (tag === 'fmt ') { assert.equal(raw.readUInt16LE(start), 1);
          channels = raw.readUInt16LE(start + 2); rate = raw.readUInt32LE(start + 4); }
        if (tag === 'data') pcmAt = start; p = start + size + size % 2;
      }
      assert(pcmAt > 0); assert.equal(rate, audio.rawPcm.sampleRate);
      const rows = pages.flatMap(p => p.rows); assert.equal(rows.length, pages[0].total);
      assert.equal(sha(JSON.stringify(rows)), pages[0].rowsSha256);
      for (const [i, row] of rows.entries()) {
        const frame = audio.frames[row.frameIndex]; assert(frame);
        assert.equal(row.index, i);
        assert.equal(row.ptsStartSample, frame.ptsSamples + row.startSample - frame.firstSample);
        assert(row.endSample <= frame.firstSample + frame.frameCount);
        const square = Array(channels).fill(0), peak = Array(channels).fill(0);
        for (let j = row.startSample; j < row.endSample; j++) for (let c = 0; c < channels; c++) {
          const x = raw.readInt16LE(pcmAt + (j * channels + c) * 2) / 32768;
          square[c] += x * x; peak[c] = Math.max(peak[c], Math.abs(x));
        }
        const count = row.endSample - row.startSample;
        assert(Math.abs(row.rms - Math.sqrt(square.reduce((n, s) => n + s, 0) / (count * channels))) < 1e-12);
        for (let c = 0; c < channels; c++) {
          assert(Math.abs(row.channels[c].rms - Math.sqrt(square[c] / count)) < 1e-12);
          assert.equal(row.channels[c].peak, peak[c]);
        }
      }
      assert(rows.some(r => r.rms > .05));
      // Explicit in-memory timeline controls over original PCM, not claims
      // that the host recording itself has these synthetic discontinuities.
      const counts = [480, 480, audio.rawPcm.frameCount - 960];
      for (const [label, pts] of [['gap', [0, 960, 1440]], ['overlap', [0, 240, 720]]] as const) {
        const frames: { ptsSamples: number; firstSample: number; frameCount: number }[] = counts.map((frameCount, i) => ({
          ptsSamples: pts[i], firstSample: i * 480, frameCount,
        }));
        // Split the final frame to the existing per-frame 48000-sample cap.
        const last = frames.pop()!;
        for (let at = 0; at < last.frameCount; at += 48000) frames.push({
          firstSample: last.firstSample + at, ptsSamples: last.ptsSamples + at,
          frameCount: Math.min(48000, last.frameCount - at),
        });
        const p = originalAudioSignalPage({ bytes: raw, frames,
          parent: { ...pages[0].parent, rawTimelineSha256: sha(JSON.stringify(frames)) },
          selection: { ...selection, endSample: 1440 }, offset: 0, limit: 32 });
        assert.equal(p.rows[1].previous, label); assert.equal(p.rows[1].transition, 'discontinuous');
        assert.equal(p.rows[2].previous, 'contiguous'); timelineControls.push({ label, frames, page: p });
      }
      const already = rows.find(r => r.aboveThreshold)!;
      const open = value(await inspect.execute('open-active', { ...args, audioSignal: {
        ...selection, startSample: already.startSample, endSample: already.endSample,
      } }));
      assert.equal(open.rows[0].transition, 'already-above'); assert.equal(open.rows[0].previous, 'unobserved');
      for (const budget of [1580, 1800, 4000]) {
        const summary = audioSignalContext('inspect_playtest_capture', pages[0], budget)!;
        assert(summary && summary.length <= budget); const p = JSON.parse(summary);
        assert(p.rows.length > 0); assert.equal(p.nextOffset, p.offset + p.rows.length);
      }
      const reject = async (label: string, parameters: any, tool = inspect) => {
        const output = await tool.execute(label, parameters);
        assert.equal((output.details as any)?.failed, true, label);
        refusals.push({ label, parameters, output });
      };
      await reject('foreign-owner', args, inspectFor(randomUUID()));
      await reject('mixed-event', { ...args, eventPair: {} });
      await reject('wrong-threshold', { ...args, audioSignal: { ...selection, rmsThreshold: 0 } });
      await reject('fractional-sample', { ...args, audioSignal: { ...selection, startSample: .5 } });
      for (const suffix of ['.webm', '.audio-source.wav']) {
        const path = join(folder, video.id + suffix), original = await readFile(path), changed = Buffer.from(original);
        changed[100] ^= 1; await writeFile(path, changed);
        await reject('changed-parent' + suffix, args); await writeFile(path, original);
      }
      const forged = structuredClone(played!); delete forged.videoCapture!.samples[0].audio;
      local.store.put('playtest', owner, { ...forged, ownerId: owner });
      await reject('no-joint-parent', args);
      local.store.put('playtest', owner, { ...played!, ownerId: owner });
      const originalReader = local.playtests.capturedVideoSample;
      let reads = 0;
      local.playtests.capturedVideoSample = async (...params) => {
        const answer = await originalReader.apply(local!.playtests, params);
        if (++reads === 2) await writeFile(join(project.root, 'index.html'), browserFixture + '\n<!-- changed during read -->');
        return answer;
      };
      try { await reject('source-changed-during-read', args); }
      finally {
        local.playtests.capturedVideoSample = originalReader;
        await writeFile(join(project.root, 'index.html'), browserFixture);
      }
      await writeFile(join(project.root, 'index.html'), browserFixture + '\n<!-- current source changed -->');
      await reject('source-changed', args);
      assert.equal(requests.length, 6); assert.equal(gateway.length, 6);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(local.store.list('video-observation-intent', owner).length, 0);
      assert.equal(local.store.list('playtest-audio-observation-intent', owner).length, 0);
      assert.deepEqual(await sourcePins(), sources); passed = true;
    } catch (e) {
      failure = e instanceof Error ? e.stack ?? e.message : String(e); throw e;
    } finally {
      await local?.app.close(); await api?.app.close();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify({
        protocol: 'original-audio-signal-main-v1', root, owner, project, session, run, played,
        sources, requests, gateway, visiblePages, pages, refusals, timelineControls,
        rawSha256, rawTimelineSha256, errors, passed, failure, paidCalls: 0,
        semanticSynchronization: 'unverified', fullGoalComplete: false,
      }, null, 2));
      console.log('Main original signal evidence: ' + join(root, 'evidence.json'));
    }
  });
