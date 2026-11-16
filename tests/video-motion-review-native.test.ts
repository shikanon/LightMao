import test from 'node:test';
import assert from 'node:assert/strict';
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
import { videoInboxBinding } from '../apps/agent/video-inbox-binding.ts';
import { matchesVideoObservationReceipt } from '../apps/agent/video-observation.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { motionReply, motionSha } from './video-motion-review-fixture.ts';
import type { User } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
const value = (v: any) => JSON.parse(v.content[0].text);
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
  'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MotionReviewProbe" type="Node2D"]\nscript = ExtResource("1")\n',
  'project.godot': '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
};
const html = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let active=false;const ctx=document.querySelector('canvas').getContext('2d');
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat)active=true});
function draw(){ctx.fillStyle=active?'#f00':'#00f';ctx.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{active},actions:active?[]:[{id:'start',label:'Start',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}draw();
</script>`;

for (const engine of ['Web', 'Godot'] as const) test(`${engine} native dual-video motion review preserves new identity, corrections, uncertainty and GET-only recovery`,
  { skip: !available, timeout: 150000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-motion-review-' + engine.toLowerCase() + '-')));
    const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
    const owner = crypto.randomUUID(), session = crypto.randomUUID(), run = crypto.randomUUID();
    const projects = new ProjectService(store, root), executor = new IsolatedExecutor(root);
    const engines = new EngineService(store, root, executor, projects, godot);
    const modelRequests: any[] = [], apiRequests: any[] = [], decisions: any[] = [], denied: any[] = [], reads: any[] = [];
    const sources = await Promise.all([
      'packages/shared/video-motion-review.ts', 'packages/shared/perception.ts', 'apps/api/perception.ts',
      'apps/agent/video-observation.ts', 'apps/agent/video-observation-summary.ts', 'apps/agent/video-inbox-binding.ts',
      'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts', 'apps/agent/playtests.ts',
      'tests/video-motion-review-native.test.ts', 'dist/agent/engine-worker.js',
    ].map(async path => ({ path: resolve(path), sha256: motionSha(await readFile(path)) })));
    let receiptMode = 'normal', passed = false, failure = '', project: any, reference: any, playtest: any;
    const upstream = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), prompt = JSON.parse(body.messages[1].content[0].text);
      const review = prompt.videoMotionReview ? motionReply(prompt.videoMotionReview) : undefined;
      if (review) {
        review.decision = 'revise'; review.criteria[1].status = 'different';
        review.criteria[1].actual[0].phase = 'release'; review.criteria[1].reference[0].phase = 'release';
        review.criteria[1].reason = 'Protocol-only release pose difference';
        review.criteria[1].correction = 'Fix release pose at fixed body root; keep VFX separate.';
        review.criteria[5].status = 'uncertain'; review.criteria[5].actual[0].visibility = 'not-sampled';
        delete review.criteria[5].actual[0].startSeconds; delete review.criteria[5].actual[0].endSeconds;
        review.criteria[5].reason = 'Impact phase cannot be confirmed at the sampled rate.';
        review.uncertainties = [review.criteria[5].reason];
      }
      const output = { summary: 'Explicit unbilled protocol reply to real video bytes; no real model quality claim.',
        observations: prompt.evidence.map((clip: any) => ({ evidenceId: clip.id, confidence: .5,
          text: 'Protocol-only full clip observation', timeBasis: 'clip-relative', startSeconds: 0, endSeconds: clip.durationSeconds })),
        unknowns: ['Actual game fidelity and event timing remain unverified.'],
        ...(review ? { videoMotionReview: review } : {}) };
      const reply = JSON.stringify({ id: 'unbilled-motion-review', model: body.model,
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      modelRequests.push({ raw, sha256: motionSha(raw), reply, replySha256: motionSha(reply) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = Fastify();
    api.addHook('onRequest', async req => { apiRequests.push({ method: req.method, url: req.url }); });
    api.addHook('onSend', async (req, _reply, payload) => {
      if (req.method !== 'GET' || !req.url.startsWith('/api/perception/') || receiptMode === 'normal') return payload;
      const job = JSON.parse(String(payload));
      if (receiptMode === 'wrong-binding') job.videoMotionReview.contextSha256 = motionSha('foreign context');
      if (receiptMode === 'unknown') { job.status = 'unknown'; delete job.result; }
      return JSON.stringify(job);
    });
    const perception = new PerceptionService(cloud, { arkKey: 'unbilled-motion-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`, authorize: () => {} });
    registerPerceptionRoutes(api, perception, () => ({ id: owner }) as User);
    api.post('/api/v1/systemone', async req => {
      const body = req.body as any, operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
      const reply = { requestId: 'unbilled-motion-input', model: 'local-unbilled-protocol',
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
    const makeReferences = () => new ReferenceMediaService(store, root, projects, executor, backend, new TraceService(store));
    let references = makeReferences();
    try {
      assert((await executor.ready()).available);
      const binary = await detectFfmpeg(); assert(binary);
      project = await projects.create(owner, { name: engine + ' motion protocol probe', engine, description: 'No paid model used.' });
      if (engine === 'Godot') {
        for (const [path, text] of Object.entries(files)) await writeFile(join(project.root, path), text);
        const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
      } else await writeFile(join(project.root, 'index.html'), html);
      await runMediaProcess(executor, binary, root, ['-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=30:duration=2',
        '-an', '-c:v', 'libx264', '-bf', '0', '-pix_fmt', 'yuv420p', '-use_editlist', '0', 'reference.mp4'], undefined, 30000);
      reference = await references.upload(owner, project.id, 'reference.mp4', 'video/mp4', Readable.from(await readFile(join(root, 'reference.mp4'))));
      const readyBy = Date.now() + 30000;
      while (references.get(owner, reference.id).status === 'preparing' && Date.now() < readyBy) await delay(20);
      reference = references.get(owner, reference.id); assert.equal(reference.status, 'ready');
      const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), allowed: [engine === 'Godot' ? 'run_godot_playtest' : 'run_browser_playtest'],
        authorize: async () => {}, authorizeGodot: async () => {},
      }).find(t => t.name === (engine === 'Godot' ? 'run_godot_playtest' : 'run_browser_playtest'))!;
      playtest = value(await runner.execute('record', engine === 'Godot' ? {
        goal: 'Press Space and wait one engine second', visible: true, viewport: { width: 320, height: 240 },
        maxSteps: 3, maxDurationSeconds: 30, stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      } : {
        requestId: crypto.randomUUID(), entry: 'index.html', goal: 'Press Space and retain real pixels',
        maxDurationSeconds: 30, videoSample: { seconds: 3 }, viewport: { width: 320, height: 240 },
        actionRules: [{ when: [{ field: 'active', op: 'eq', value: false }], actionId: 'start' }],
        stopWhen: { all: [{ field: 'active', op: 'eq', value: true }], holdMs: 1100 },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      }));
      assert.equal(playtest.status, 'passed', JSON.stringify(playtest));
      const parent = await playtests.capturedVideoSample(owner, playtest.id);
      const args = { playtestId: playtest.id, captureKind: 'video', videoClipId: parent.metadata.id,
        videoWindow: { startSeconds: 0, durationSeconds: .9, fps: 5 },
        referenceVideo: { referenceId: reference.id, window: { startSeconds: .3, durationSeconds: 1.2, fps: 4 } } };
      const tools = (testSession: string = session) => createPerceptionTools({ references, playtests, owner, project: project.id,
        session: testSession, run, token: 'unbilled-loopback', runs: new Set([run]), referenceIds: new Set([reference.id]),
        allowed: ['inspect_playtest_capture', 'get_perception_result'] });
      const inspect = async (parameters: any, testSession?: string) => {
        const result = value(await tools(testSession).find(t => t.name === 'inspect_playtest_capture')!.execute(crypto.randomUUID(), parameters));
        reads.push({ parameters, result, summary: summarizeToolOutput('inspect_playtest_capture', JSON.stringify(result), !!result.error) });
        return result;
      };
      const ordinary = await inspect(args); assert(ordinary.job);
      await references.perception(owner, project.id, ordinary.job.id, 'unbilled-loopback', 25);
      const motionArgs = { ...args, videoReview: 'motion' };
      const first = await inspect(motionArgs); assert(first.job, JSON.stringify(first));
      const completed = await references.perception(owner, project.id, first.job.id, 'unbilled-loopback', 25);
      assert.equal(completed.status, 'completed', JSON.stringify(completed));
      assert.notEqual(first.job.id, ordinary.job.id); assert.notEqual(first.intent.id, ordinary.intent.id);
      assert.equal(first.intent.videoMotionReview.actual.originalSha256, engine === 'Godot'
        ? (parent.metadata as any).container.sha256 : (parent.metadata as any).webm.sha256);
      assert.equal(first.intent.videoMotionReview.actual.clock, engine === 'Godot' ? 'fixed-engine-time' : 'source-pts');
      assert(matchesVideoObservationReceipt(completed, first.intent));
      assert.equal(completed.result?.videoMotionReview?.decision, 'revise');
      assert.equal(completed.result?.videoMotionReview?.criteria[5].status, 'uncertain');
      assert.equal(completed.result?.videoMotionReview?.criteria[5].actual[0].startSeconds, undefined);
      const rebound = videoInboxBinding({ store, owner, project: project.id, session,
        selectedReferences: [reference.id], raw: first.intent, boundRun: () => true });
      assert(rebound, 'native motion receipt must be discoverable by the ordinary inbox binding');
      assert.equal(modelRequests.length, 2);
      const count = modelRequests.length;
      assert.equal((await inspect(motionArgs)).job.id, completed.id);
      await references.close(); references = makeReferences();
      assert.equal((await inspect(motionArgs)).job.id, completed.id);
      const summary = reads.at(-1).summary;
      assert(summary.includes('动作结论 revise')); assert(summary.includes('correction Fix release pose'));
      assert(summary.includes('timing=uncertain')); assert(summary.includes('sampled-visible-phases-only'));
      receiptMode = 'unknown';
      assert.equal((await inspect(motionArgs)).job.status, 'unknown');
      receiptMode = 'wrong-binding';
      const wrong = await inspect(motionArgs); assert(wrong.error); denied.push({ label: 'wrong-binding', result: wrong });
      receiptMode = 'normal';
      for (const [label, parameters, testSession] of [
        ['missing-reference', { ...motionArgs, referenceVideo: undefined }, undefined],
        ['wrong-session', motionArgs, crypto.randomUUID()],
        ['mixed-audio', { ...motionArgs, audioReview: 'fidelity' }, undefined],
      ] as const) {
        const result = await inspect(parameters, testSession); assert(result.error, label);
        denied.push({ label, result });
      }
      const sourcePath = join(project.root, engine === 'Godot' ? 'main.gd' : 'index.html');
      const before = await readFile(sourcePath);
      try {
        await writeFile(sourcePath, Buffer.concat([before, Buffer.from('\n')]));
        const result = await inspect(motionArgs); assert(result.error); denied.push({ label: 'changed-source', result });
      } finally { await writeFile(sourcePath, before); }
      assert.equal(modelRequests.length, count);
      assert.equal(apiRequests.filter(r => r.method === 'POST' && r.url === '/api/perception').length, 2);
      assert.equal(store.list('playtest', owner).length, 1);
      assert.equal(cloud.list('perception-job', owner).length, 2);
      for (const s of sources) assert.equal(motionSha(await readFile(s.path)), s.sha256);
      passed = true;
    } catch (e) { failure = String(e); throw e; }
    finally {
      await references.close(); await playtests.close(); await engines.close(); await api.close();
      store.close(); cloud.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      await writeFile(join(root, 'evidence.json'), JSON.stringify({
        protocol: 'video-motion-review-native-v1', engine, root, owner, session, run,
        project, reference, playtest, files, html, modelRequests, apiRequests, decisions, reads, denied, sources,
        sourcesAfter: await Promise.all(sources.map(async s => ({ ...s, sha256: motionSha(await readFile(s.path)) }))),
        paidCalls: 0, fullGoalComplete: false, semanticSynchronization: 'unverified', passed, failure,
      }, null, 2));
      console.log('Native motion review evidence: ' + join(root, 'evidence.json'));
    }
  });
