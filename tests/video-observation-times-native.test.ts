import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { User } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (v: any) => JSON.parse(v.content[0].text);
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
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
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="VideoPTSProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};
const html = `<!doctype html><meta charset="utf-8"><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let active=false;const ctx=document.querySelector('canvas').getContext('2d'),ac=new AudioContext(),osc=ac.createOscillator(),gain=ac.createGain();
osc.frequency.value=440;gain.gain.value=.03;osc.connect(gain).connect(ac.destination);osc.start();
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat){active=true;ac.resume()}});
function draw(){ctx.fillStyle=active?'#f00':'#00f';ctx.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{active},actions:active?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}draw();
</script>`;

for (const engine of ['Web', 'Godot'] as const) test(`${engine} saved video observations map real reference and parent PTS with GET-only pagination`,
  { skip: !available, timeout: 120000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-video-times-' + engine.toLowerCase() + '-')));
    const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
    const owner = randomUUID(), session = randomUUID(), run = randomUUID();
    const projects = new ProjectService(store, root), executor = new IsolatedExecutor(root);
    const engines = new EngineService(store, root, executor, projects, godot);
    const modelRequests: any[] = [], apiRequests: any[] = [], decisions: any[] = [], pages: any[] = [], denied: any[] = [];
    let duringGet: (() => Promise<void>) | undefined;
    let project: any, reference: any, playtest: any, failure = '', passed = false;
    const sources = await Promise.all([
      'apps/agent/video-observation-times.ts', 'apps/agent/video-evidence.ts', 'apps/agent/video-observation.ts',
      'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts', 'apps/agent/playtests.ts',
      'apps/agent/tool-context.ts', 'apps/agent/godot-audiovisual-timeline.ts',
      'tests/video-observation-times-native.test.ts', 'dist/agent/engine-worker.js',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(path)) })));
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const clips = JSON.parse(body.messages[1].content.find((p: any) => p.type === 'text').text).evidence;
      const reply = JSON.stringify({ id: 'unbilled-video-pts', model: body.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          summary: 'Explicit protocol fixture, motion quality and synchronization unverified',
          observations: clips.flatMap((clip: any) => {
            const common = { evidenceId: clip.id, confidence: .5, timeBasis: 'clip-relative' };
            return [
              { ...common, text: 'Full selected interval', startSeconds: 0, endSeconds: clip.durationSeconds },
              { ...common, text: 'Point at actual first frame', startSeconds: 0 },
              { ...common, text: 'Excluded window endpoint', endSeconds: clip.durationSeconds },
              { ...common, text: 'No time' },
              { ...common, text: 'Point between actual frames', startSeconds: .001 },
            ];
          }), unknowns: ['Local protocol reply cannot prove any real game fidelity or model timing accuracy'],
        }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      modelRequests.push({ raw, sha256: sha(raw), reply, replySha256: sha(reply) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = Fastify();
    api.addHook('onRequest', async req => {
      apiRequests.push({ method: req.method, url: req.url });
      if (req.method === 'GET' && req.url.startsWith('/api/perception/') && duringGet) {
        const action = duringGet; duringGet = undefined; await action();
      }
    });
    const perception = new PerceptionService(cloud, {
      arkKey: 'unbilled-video-time-fixture', arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      authorize: () => {},
    });
    registerPerceptionRoutes(api, perception, () => ({ id: owner }) as User);
    api.post('/api/v1/systemone', async req => {
      const body = req.body as any;
      const operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
      const reply = { requestId: 'unbilled-native-pts', model: 'local-unbilled-protocol',
        answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
          const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
          return [id, { type: 'choice', choice, confidence: 1,
            probabilities: Object.fromEntries(keys.map(k => [k, Number(k === choice)])) }];
        })) };
      decisions.push({ body, reply }); return reply;
    });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const backend = api.listeningOrigin;
    const playtests = new PlaytestService(store, root, executor, projects, backend, undefined, engines);
    const references = new ReferenceMediaService(store, root, projects, executor, backend, new TraceService(store));
    try {
      assert((await executor.ready()).available);
      const binary = await detectFfmpeg(); assert(binary);
      project = await projects.create(owner, { name: engine + ' real PTS diagnostic', engine, description: 'Unbilled protocol' });
      if (engine === 'Godot') {
        for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
        const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
      } else await writeFile(join(project.root, 'index.html'), html);
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=30:duration=2', '-an', '-c:v', 'libx264',
        '-bf', '0', '-pix_fmt', 'yuv420p', '-use_editlist', '0', 'reference.mp4',
      ], undefined, 30000);
      reference = await references.upload(owner, project.id, 'reference.mp4', 'video/mp4',
        Readable.from(await readFile(join(root, 'reference.mp4'))));
      const preparedBy = Date.now() + 30000;
      while (references.get(owner, reference.id).status === 'preparing' && Date.now() < preparedBy) await delay(20);
      reference = references.get(owner, reference.id);
      assert.equal(reference.status, 'ready', JSON.stringify(reference));
      const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), allowed: [engine === 'Godot' ? 'run_godot_playtest' : 'run_browser_playtest'],
        authorize: async () => {}, authorizeGodot: async () => {},
      }).find(t => t.name === (engine === 'Godot' ? 'run_godot_playtest' : 'run_browser_playtest'))!;
      // The file is a diagnostic. Ordinary tools still own native recording/input.
      playtest = value(await runner.execute('record', engine === 'Godot' ? {
        goal: 'Press Space then wait one engine second', visible: true, viewport: { width: 320, height: 240 },
        maxSteps: 3, maxDurationSeconds: 30, stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      } : {
        requestId: randomUUID(), entry: 'index.html', goal: 'Press Space and retain pixels with sound',
        maxDurationSeconds: 30, videoSample: { seconds: 3, includeAudio: true }, viewport: { width: 320, height: 240 },
        actionRules: [{ when: [{ field: 'active', op: 'eq', value: false }], actionId: 'start' }],
        stopWhen: { all: [{ field: 'active', op: 'eq', value: true }], holdMs: 1100 },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      }));
      assert.equal(playtest.status, 'passed', JSON.stringify(playtest));
      const tools = createPerceptionTools({ references, playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), referenceIds: new Set([reference.id]),
        allowed: ['list_references', 'analyze_reference', 'inspect_playtest_capture'],
      });
      const invoke = async (name: string, args: object) => {
        const result = value(await tools.find(t => t.name === name)!.execute(randomUUID(), args));
        if (result.version === 'video-observation-times-v1') pages.push({ name, args, result,
          summary: summarizeToolOutput(name, JSON.stringify(result), false) });
        return result;
      };
      const original = await invoke('analyze_reference', { referenceId: reference.id, purpose: 'vision',
        videoWindow: { startSeconds: .3, durationSeconds: 1.2, fps: 4 } });
      await references.perception(owner, project.id, original.job.id, 'unbilled-loopback', 25);
      const parent = await playtests.capturedVideoSample(owner, playtest.id);
      const actualWindow = { startSeconds: 0, durationSeconds: .9, fps: 5 };
      const paired = await invoke('inspect_playtest_capture', { playtestId: playtest.id, captureKind: 'video',
        videoClipId: parent.metadata.id, videoWindow: actualWindow,
        referenceVideo: { referenceId: reference.id, window: { startSeconds: .3, durationSeconds: 1.2, fps: 4 } },
      });
      await references.perception(owner, project.id, paired.job.id, 'unbilled-loopback', 25);
      assert.equal(modelRequests.length, 2);
      const refArgs = { view: 'video_observation', referenceId: reference.id,
        videoObservation: { jobId: original.job.id, observationIndex: 0 }, offset: 0, limit: 16 };
      const actualArgs = { playtestId: playtest.id, captureKind: 'audiovisual',
        videoClipId: parent.metadata.id, timelineView: 'video',
        videoObservation: { jobId: paired.job.id, observationIndex: 0 }, offset: 0, limit: 16 };
      for (const [name, args] of [['list_references', refArgs], ['inspect_playtest_capture', actualArgs]] as const) {
        let offset = 0, last = -1, rows = 0, total = -1;
        do {
          const page = await invoke(name, { ...args, offset });
          assert.equal(page.status, 'mapped', JSON.stringify(page)); total = page.total;
          const summary = JSON.parse(summarizeToolOutput(name, JSON.stringify(page), false));
          assert(summary.rows.length > 0); assert.equal(summary.nextOffset, offset + summary.rows.length < total
            ? offset + summary.rows.length : null);
          for (const row of summary.rows) {
            assert.equal(row.index, rows++); assert(row.deliveredFrameIndex > last); last = row.deliveredFrameIndex;
            if (name === 'inspect_playtest_capture') {
              assert.equal(parent.metadata.timeline.frameSeconds[row.sourceFrameIndex], row.sourceSeconds);
              if (engine === 'Godot') {
                const jpeg = parent.bytes.subarray(row.nativeFrame.dataOffset, row.nativeFrame.dataOffset + row.nativeFrame.bytes);
                assert.equal(sha(jpeg), row.nativeFrame.sha256);
              }
            }
          }
          if (summary.nextOffset === null) break; offset = summary.nextOffset;
        } while (rows < 1800);
        assert.equal(rows, total);
        for (const [observationIndex, status, reason] of [
          [1, 'mapped', undefined], [2, 'unmapped', 'point-at-exclusive-window-end'],
          [3, 'unmapped', 'observation-without-time'], [4, 'unmapped', 'no-frame-pts-at-point'],
        ] as const) {
          const page = await invoke(name, { ...args, videoObservation: { ...args.videoObservation, observationIndex }, offset: 0 });
          assert.equal(page.status, status); if (reason) assert.equal(page.reason, reason);
          if (status === 'mapped') assert.equal(page.rows.length, 1);
        }
      }
      const mappedReference = await invoke('inspect_playtest_capture', { ...actualArgs,
        videoObservation: { jobId: paired.job.id, observationIndex: 5 } });
      assert.equal(mappedReference.evidenceId, 'reference-video'); assert.equal(mappedReference.clock, 'source-pts');
      assert(mappedReference.rows.every((r: any) => !r.nativeFrame && r.sourceFrameIndex === undefined));
      const deny = async (label: string, action: () => Promise<any>, expectedGets = 0, mutation?: object) => {
        const before = apiRequests.length;
        let error = ''; try { const result = await action(); error = result?.error ?? ''; }
        catch (e) { error = String(e); }
        const newApiRequests = apiRequests.slice(before);
        denied.push({ label, error, newApiRequests, mutation });
        assert(error, label); assert.equal(newApiRequests.length, expectedGets, label);
        assert(newApiRequests.every(r => r.method === 'GET'), label);
      };
      await deny('unarchived job', () => invoke('inspect_playtest_capture', {
        ...actualArgs, videoObservation: { jobId: randomUUID(), observationIndex: 0 },
      }));
      const historicalReference = await references.referenceVideoObservationTimes(owner, project.id, reference.id,
        'unbilled-loopback', randomUUID(), new Set(), refArgs.videoObservation, 0, 16);
      assert.equal(historicalReference.status, 'mapped', 'Selected original reference is project evidence across sessions');
      await deny('foreign actual session', () => references.playtestVideoObservationTimes(owner, project.id, parent,
        'unbilled-loopback', randomUUID(), new Set([run]), new Set([reference.id]), actualArgs.videoObservation, 0, 16));
      const deselected = createPerceptionTools({ references, playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), referenceIds: new Set(), allowed: ['inspect_playtest_capture'] })[0];
      await deny('paired original deselected', () => deselected.execute('deny', actualArgs).then(value));
      await deny('mixed modalities', () => invoke('inspect_playtest_capture', { ...actualArgs,
        audioObservation: { jobId: paired.job.id, observationIndex: 0 } }));
      const readRef = () => invoke('list_references', refArgs);
      const readActual = () => invoke('inspect_playtest_capture', actualArgs);
      const originalPath = join(root, 'reference-media', sha(owner), reference.id, 'original');
      const window = pages[0].result.windowManifestSha256;
      const windowRow = store.list<any>('video-observation-intent', owner).find(i => i.jobId === original.job.id)!;
      const windowFiles = await import('node:fs/promises').then(fs => fs.readdir(join(root, 'video-observations', owner)));
      let receiptPath = '';
      for (const name of windowFiles.filter(f => f.endsWith('.json'))) {
        const path = join(root, 'video-observations', owner, name);
        if (JSON.parse(await readFile(path, 'utf8')).manifestSha256 === window) receiptPath = path;
      }
      assert(receiptPath); assert.equal(windowRow.windowManifestSha256, window);
      const parentPath = engine === 'Godot'
        ? join(root, 'engine-jobs', sha(owner), playtest.engineJobId, 'movie', 'original.avi')
        : join(root, 'playtests', owner, playtest.id, parent.metadata.id + '.webm');
      const mutateFile = async (label: string, path: string, action: () => Promise<any>, inGet = false) => {
        const before = await readFile(path), changed = Buffer.from(before);
        changed[Math.floor(changed.length / 2)] ^= 1;
        const retained = join(root, `mutation-${denied.length}.bin`);
        await writeFile(retained, changed, { flag: 'wx' });
        try {
          if (inGet) duringGet = async () => { await writeFile(path, changed); };
          else await writeFile(path, changed);
          await deny(label, action, inGet ? 1 : 0, {
            path, originalSha256: sha(before), changedSha256: sha(changed), retained,
          });
        } finally {
          duringGet = undefined; await writeFile(path, before);
          assert.equal(sha(await readFile(path)), sha(before));
        }
      };
      await mutateFile('original bytes before GET', originalPath, readRef);
      await mutateFile('sealed window receipt before GET', receiptPath, readRef);
      await mutateFile('sealed MP4 before GET', receiptPath.replace(/\.json$/, '.mp4'), readRef);
      await mutateFile('parent media before GET', parentPath, readActual);
      await mutateFile('original bytes during GET', originalPath, readRef, true);
      await mutateFile('sealed window during GET', receiptPath, readRef, true);
      await mutateFile('parent media during GET', parentPath, readActual, true);
      await mutateFile('current project source during GET', join(project.root, engine === 'Godot' ? 'main.gd' : 'index.html'),
        readActual, true);
      const rawJob = (cloud.db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
        .get('perception-job', original.job.id, owner) as { data: string }).data;
      const badJob = { ...JSON.parse(rawJob), inputSha256: '0'.repeat(64) };
      try {
        cloud.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
          .run(JSON.stringify(badJob), 'perception-job', original.job.id, owner);
        await deny('wrong original job receipt after GET', readRef, 1,
          { kind: 'perception-job', id: original.job.id, original: JSON.parse(rawJob), changed: badJob });
      } finally {
        cloud.db.prepare('UPDATE records SET data=? WHERE kind=? AND id=? AND owner=?')
          .run(rawJob, 'perception-job', original.job.id, owner);
      }
      assert.equal((await readRef()).status, 'mapped', 'Restored original evidence remains readable');
      assert.equal((await readActual()).status, 'mapped', 'Restored parent remains readable');
      assert.equal(modelRequests.length, 2, 'No video observation readback may resubmit');
      assert.equal(apiRequests.filter(r => r.method === 'POST' && r.url === '/api/perception').length, 2);
      assert.equal(store.list('playtest', owner).length, 1);
      for (const s of sources) assert.equal(sha(await readFile(s.path)), s.sha256);
      passed = true;
    } catch (e) { failure = String(e); throw e; }
    finally {
      await references.close(); await playtests.close(); await engines.close(); store.close(); cloud.close();
      await api.close(); upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify({
        protocol: 'video-observation-times-native-v1', engine, root, owner, session, run, project, reference, playtest,
        modelRequests, apiRequests, decisions, pages, denied, sources,
        sourcesAfter: await Promise.all(sources.map(async s => ({ ...s, sha256: sha(await readFile(s.path)) }))),
        paidCalls: 0, acceptance: false, passed, failure,
      }, null, 2));
      console.log('Video observation PTS evidence: ' + join(root, 'evidence.json'));
    }
  });
