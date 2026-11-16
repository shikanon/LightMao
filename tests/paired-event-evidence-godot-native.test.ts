// Direct native tool test; semantic replies are explicit unpaid fixtures.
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
let available = process.platform === 'darwin'; try { await access(godot); } catch { available = false; }
const files = {
  'main.gd': `extends Node2D
var active := false
func _input(event):
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
\t\tactive = true
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.RED if active else Color.BLUE)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`,
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="PairedEvidenceProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};
test('Godot four-side tool reads original AVI block mappings and independent reference PTS with two GETs', {
  skip: !available, timeout: 120000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-paired-event-godot-'));
  const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
  const owner = randomUUID(), session = randomUUID(), run = randomUUID(), requests: any[] = [], effects: any[] = [], decisions: any[] = [];
  let passed = false, project: any, reference: any, played: any, video: any, audio: any, packet: any, args: any, native: any;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
    const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw), parts = body.messages[1].content;
    const context = JSON.parse(parts.find((p: any) => p.type === 'text').text), video = parts.some((p: any) => p.type === 'video_url');
    const observations = [...context.evidence].reverse().flatMap((e: any) => [
      { evidenceId: e.id, confidence: .5, text: 'Unpaid decoy without time' },
      { evidenceId: e.id, confidence: .5, text: 'Unpaid selected ' + e.id, startSeconds: video ? 0 : e.seconds,
        endSeconds: (video ? 0 : e.seconds) + e.durationSeconds, ...(video ? { timeBasis: 'clip-relative' } : {}) },
    ]);
    const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
      summary: 'Unpaid native coordinate test; silent actual sound, event semantics unknown.',
      observations, unknowns: ['No event correspondence, onset or full-game synchronization claim.'],
    }) } }], usage: { total_tokens: 100 } });
    requests.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
    res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = Fastify(); api.addHook('onRequest', async req => { effects.push({ method: req.method, url: req.url }); });
  registerPerceptionRoutes(api, new PerceptionService(cloud, {
    arkKey: 'unpaid-native-paired-evidence', arkBase: `http://127.0.0.1:${(upstream.address() as any).port}`, authorize: () => {},
  }), () => ({ id: owner }) as User);
  api.post('/api/v1/systemone', async req => {
    const body = req.body as any, operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
    const reply = { requestId: 'unpaid-paired-native', model: 'local-unbilled-protocol',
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
    project = await projects.create(owner, { name: 'Native four-side coordinate test', engine: 'Godot', description: 'Unpaid isolated fixture' });
    for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
    const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
    const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run, token: 'unpaid',
      runs: new Set([run]), allowed: ['run_godot_playtest'], authorize: async () => {}, authorizeGodot: async () => {},
    }).find(t => t.name === 'run_godot_playtest')!;
    played = value(await runner.execute('record', { goal: 'Record one real native key and an engine second',
      visible: true, viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] }, assertions: [{ field: 'active', op: 'eq', value: true }] }));
    assert.equal(played.status, 'passed', JSON.stringify(played));
    reference = await references.upload(owner, project.id, 'original.mp4', 'video/mp4',
      (async function* () { yield await readFile('examples/游戏录屏.mp4'); })());
    reference = await references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
    const inspect = createPerceptionTools({ references, playtests, owner, project: project.id, session, run,
      token: 'unpaid', runs: new Set([run]), referenceIds: new Set([reference.id]), allowed: ['inspect_playtest_capture'],
    })[0];
    video = value(await inspect.execute('video', { playtestId: played.id, captureKind: 'video', videoClipId: 'native-video',
      videoWindow: { startSeconds: .1, durationSeconds: .1, fps: 5 },
      referenceVideo: { referenceId: reference.id, window: { startSeconds: 12.005, durationSeconds: .1, fps: 2 } } }));
    video = await references.perception(owner, project.id, video.job.id, 'unpaid', 25);
    audio = value(await inspect.execute('audio', { playtestId: played.id, captureKind: 'audio', audioClipId: 'audio-0',
      audioWindow: { startSample: 2400, endSample: 4800 }, referenceAudio: { referenceId: reference.id,
        window: { startSeconds: 12.005, durationSeconds: .1 } } }));
    audio = await references.perception(owner, project.id, audio.observation.id, 'unpaid', 25);
    const select = (job: any, evidence: string) => job.result.observations.findIndex((o: any) => o.text === 'Unpaid selected ' + evidence);
    args = { playtestId: played.id, captureKind: 'audiovisual', videoClipId: 'native-video', eventEvidence: {
      referenceId: reference.id, audioClipId: 'audio-0',
      video: { jobId: video.id, actualObservationIndex: select(video, 'actual-video'), referenceObservationIndex: select(video, 'reference-video') },
      audio: { jobId: audio.id, actualObservationIndex: select(audio, 'actual-audio'), referenceObservationIndex: select(audio, 'reference-audio') },
    } };
    const from = effects.length; packet = value(await inspect.execute('snapshot', args));
    assert.equal(packet.status, 'mapped', JSON.stringify(packet));
    assert.deepEqual(effects.slice(from), [
      { method: 'GET', url: '/api/perception/' + video.id }, { method: 'GET', url: '/api/perception/' + audio.id },
    ]);
    assert.equal(packet.parent.clock, 'fixed-engine-time');
    assert.equal(packet.observations.referenceAudio.clock, 'original-container-pts');
    assert.equal(packet.acceptance, false); assert.equal(packet.semanticSynchronization, 'unverified');
    const vr = packet.mappingPages.actualVideo.flatMap((p: any) => p.rows), ar = packet.mappingPages.actualAudio.flatMap((p: any) => p.rows);
    assert(vr.length && vr.every((r: any) => r.nativeFrame?.sha256));
    assert(ar.length && ar.every((r: any) => r.originalAudioBlockSha256 && r.sampleBytes > 0));
    native = await playtests.nativeAudiovisualEvidence(owner, played.id, 'native-video');
    for (const r of vr) assert.equal(sha(native.movie.bytes.subarray(r.nativeFrame.dataOffset, r.nativeFrame.dataOffset + r.nativeFrame.bytes)), r.nativeFrame.sha256);
    assert.equal(requests.length, 2); assert.deepEqual(store.list('agent-goal', owner), []);
    for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(project.root, path), 'utf8'), text);
    passed = true;
  } finally {
    await references.close(); await playtests.close(); await engines.close(); await api.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify({ protocol: 'paired-event-evidence-godot-native-v1',
      root, owner, session, run, project, reference, files, played, video, audio, packet, args,
      native: native ? { playtest: native.playtest, video: native.video.metadata,
        audio: native.audio.map((a: any) => a.metadata), movie: native.movie.metadata, inputs: native.inputs } : undefined,
      requests, effects, decisions,
      paidCalls: 0, passed, fullGoalComplete: false, semanticSynchronization: 'unverified' }, null, 2));
    store.close(); cloud.close(); console.log('Native paired event evidence: ' + join(root, 'evidence.json'));
  }
});
