import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import type { User } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (v: any) => JSON.parse(v.content[0].text);
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const files = {
  'main.gd': `extends Node2D
var active := false
var sound := AudioStreamPlayer.new()
func _ready():
\tvar bytes := PackedByteArray()
\tbytes.resize(24000)
\tfor i in range(12000):
\t\tbytes.encode_s16(i * 2, int(sin(float(i) * TAU * 880.0 / 48000.0) * 6000.0))
\tvar stream := AudioStreamWAV.new()
\tstream.format = AudioStreamWAV.FORMAT_16_BITS
\tstream.mix_rate = 48000
\tstream.data = bytes
\tsound.stream = stream
\tadd_child(sound)
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE and not active:
\t\tactive = true
\t\tsound.play()
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.RED if active else Color.BLUE)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="EventOffsetProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};

test('Godot event association keeps original MovieWriter and fixed-engine time with GET-only replay', {
  skip: !available, timeout: 120000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-av-event-godot-'));
  const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
  const owner = randomUUID(), session = randomUUID(), run = randomUUID(), requests: any[] = [], apiRequests: any[] = [], decisions: any[] = [];
  let passed = false, project: any, played: any, video: any, audio: any, report: any;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
    const parts = body.messages[1].content, context = JSON.parse(parts.find((p: any) => p.type === 'text').text);
    const isVideo = parts.some((p: any) => p.type === 'video_url');
    const result = { summary: 'Explicit unpaid Godot observation fixture.',
      observations: context.evidence.map((e: any) => ({ evidenceId: e.id, confidence: .5,
        text: 'Fixture original ' + e.id + ' interval', startSeconds: isVideo ? 0 : e.seconds,
        endSeconds: (isVideo ? 0 : e.seconds) + Math.min(e.durationSeconds, .2),
        ...(isVideo ? { timeBasis: 'clip-relative' } : {}),
      })), unknowns: ['Event identity and timing accuracy unknown.'] };
    const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(result) } }],
      usage: { total_tokens: 100 } });
    requests.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
    res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = Fastify();
  api.addHook('onRequest', async req => { apiRequests.push({ method: req.method, url: req.url }); });
  registerPerceptionRoutes(api, new PerceptionService(cloud, {
    arkKey: 'explicit-unpaid-godot-event', arkBase: `http://127.0.0.1:${(upstream.address() as any).port}`, authorize: () => {},
  }), () => ({ id: owner }) as User);
  api.post('/api/v1/systemone', async req => {
    const body = req.body as any, operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
    const reply = { requestId: 'unpaid-native-event', model: 'local-unbilled-protocol',
      answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
        const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
        return [id, { type: 'choice', choice, confidence: 1, probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
      })) }; decisions.push({ body, reply }); return reply;
  });
  await api.listen({ host: '127.0.0.1', port: 0 });
  const projects = new ProjectService(store, root), executor = new IsolatedExecutor(root);
  const engines = new EngineService(store, root, executor, projects, godot);
  const playtests = new PlaytestService(store, root, executor, projects, api.listeningOrigin, undefined, engines);
  const references = new ReferenceMediaService(store, root, projects, executor, api.listeningOrigin, new TraceService(store));
  try {
    assert((await executor.ready()).available);
    project = await projects.create(owner, { name: 'Godot event coordinate fixture', engine: 'Godot', description: 'Unpaid native fixture' });
    for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
    const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
    const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run, token: 'unpaid',
      runs: new Set([run]), allowed: ['run_godot_playtest'], authorize: async () => {}, authorizeGodot: async () => {},
    }).find(t => t.name === 'run_godot_playtest')!;
    played = value(await runner.execute('record', { goal: 'Press Space and record one engine second',
      visible: true, viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] }, assertions: [{ field: 'active', op: 'eq', value: true }] }));
    assert.equal(played.status, 'passed', JSON.stringify(played));
    const inspect = createPerceptionTools({ references, playtests, owner, project: project.id, session, run,
      token: 'unpaid', runs: new Set([run]), allowed: ['inspect_playtest_capture'],
    }).find(t => t.name === 'inspect_playtest_capture')!;
    video = value(await inspect.execute('vision', { playtestId: played.id, captureKind: 'video',
      videoClipId: 'native-video', videoWindow: { startSeconds: .1, durationSeconds: .5, fps: 5 } }));
    video = await references.perception(owner, project.id, video.job.id, 'unpaid', 25);
    audio = value(await inspect.execute('audio', { playtestId: played.id, captureKind: 'audio', audioClipId: 'audio-0',
      audioWindow: { startSample: 2400, endSample: 14400 } }));
    audio = await references.perception(owner, project.id, audio.observation.id, 'unpaid', 25);
    const args = { playtestId: played.id, captureKind: 'audiovisual', videoClipId: 'native-video', eventPair: {
      video: { jobId: video.id, observationIndex: 0 }, audio: { jobId: audio.id, observationIndex: 0 }, audioClipId: 'audio-0',
    } };
    const before = apiRequests.length; report = value(await inspect.execute('pair', args));
    assert.equal(report.status, 'bounded', JSON.stringify(report)); assert.equal(report.parent.clock, 'fixed-engine-time');
    assert.equal(report.acceptance, false); assert.equal(report.semanticSynchronization, 'unverified');
    const repeated = value(await inspect.execute('repeat', args)); assert.deepEqual(repeated, report);
    assert(apiRequests.slice(before).every(r => r.method === 'GET')); assert.equal(requests.length, 2);
    const native = await playtests.nativeAudiovisualEvidence(owner, played.id, 'native-video');
    assert(native.movie.metadata.pcm.peak > .05, 'Original engine mix must contain actual PCM');
    assert(native.movie.metadata.pcm.rms > .01);
    assert.equal(report.parent.containerSha256, sha(native.movie.bytes));
    for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(project.root, path), 'utf8'), text);
    passed = true;
  } finally {
    await references.close(); await playtests.close(); await engines.close(); await api.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify({ protocol: 'audiovisual-event-offset-godot-native-v1',
      root, owner, session, run, project, files, played, video, audio, report, requests, apiRequests, decisions,
      paidCalls: 0, passed, semanticSynchronization: 'unverified', fullGoalComplete: false }, null, 2));
    store.close(); cloud.close(); console.log('Godot event evidence: ' + join(root, 'evidence.json'));
  }
});
