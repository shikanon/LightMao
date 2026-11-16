import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { Store } from '../packages/shared/store.ts';
import { perceptionInput } from '../packages/shared/perception.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { PerceptionService, registerPerceptionRoutes, validatePerceptionOutput } from '../apps/api/perception.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { prepareVideoWindow } from '../apps/agent/video-evidence.ts';
import { readPlaytestVideo } from '../apps/agent/playtest-video.ts';
import { readPlaytestAudio } from '../apps/agent/playtest-audio.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';
import type { User } from '../packages/shared/types.ts';
import { PerceptionIntentReconciler } from '../apps/agent/perception-intent-reconciliation.ts';
import { GameContractReviewService } from '../apps/agent/game-contract-review.ts';
import { gameContractReferenceAnalysisIds } from '../apps/agent/reference-window-contract.ts';
import type { AgentGoal } from '../packages/shared/types.ts';

const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const text = (output: { content: { type: string; text?: string }[] }) => {
  assert.equal(output.content[0].type, 'text'); assert(output.content[0].text);
  return JSON.parse(output.content[0].text);
};
const game = `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0}canvas{display:block}</style><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0,last=-1000;const ctx=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),osc=ac.createOscillator(),gain=ac.createGain();
osc.frequency.value=440;gain.gain.value=.03;osc.connect(gain).connect(ac.destination);osc.start();ac.resume();
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat&&performance.now()-last>450&&inputs<3){inputs++;last=performance.now()}});
function draw(t){let phase=['lineup','red','green','won'][inputs];ctx.fillStyle=['#777','#f00','#0f0','#00f'][inputs];ctx.fillRect(0,0,320,240);
ctx.fillStyle='#fff';ctx.fillRect(t/4%250,100,30,30);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase,inputs,ready:t-last>450},
actions:inputs<3?[{id:'advance',label:'Advance',key:'SPACE',holdMs:20}]:[]});requestAnimationFrame(draw)}requestAnimationFrame(draw);
</script>`;

test('normal native playtest retains concurrent PCM, continuous pixels and durable video lineage',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-continuous-video-native-'));
    const directory = join(root, 'local'); await mkdir(directory);
    const store = new Store(join(directory, 'local.sqlite'));
    const cloud = new Store(join(root, 'api.sqlite'));
    const owner = randomUUID(), session = randomUUID(), run = randomUUID();
    const executor = new IsolatedExecutor(join(root, 'sandbox'));
    assert.equal((await executor.ready()).available, true);
    const calls: any[] = [];
    const upstream = createServer(async (request, response) => {
      let raw = ''; for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw); calls.push(body);
      const evidence = JSON.parse(body.messages[1].content[0].text).evidence;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        id: 'unpaid-protocol-fixture', model: body.model, usage: { total_tokens: 20 },
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          summary: 'Synthetic response to real saved video bytes; no fidelity finding.',
          observations: evidence.map((e: any) => ({ evidenceId: e.id,
            text: 'Protocol fixture does not judge visible content.', confidence: 0.5,
            timeBasis: 'source-absolute',
            startSeconds: e.seconds, endSeconds: e.seconds + e.durationSeconds })),
          unknowns: ['Not a real model response; sound and full fidelity remain unproved.'],
        }) } }],
      }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = Fastify();
    api.setErrorHandler((error, _request, reply) => reply.code(
      error instanceof ZodError ? 400 : (error as { statusCode?: number }).statusCode || 500,
    ).send({ error: error instanceof Error ? error.message : 'Fixture request failed' }));
    const perception = new PerceptionService(cloud, {
      arkKey: 'unpaid-fixture-key', arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      authorize: () => {},
    });
    registerPerceptionRoutes(api, perception, () => ({ id: owner }) as User);
    await api.listen({ host: '127.0.0.1', port: 0 });
    const backend = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
    const projects = new ProjectService(store, directory);
    const project = await projects.create(owner, { name: 'Continuous video fixture', engine: 'Web', description: 'Unpaid native test' });
    await writeFile(join(project.root, 'index.html'), game);
    const playtests = new PlaytestService(store, directory, executor, projects, backend);
    const admissions: { purpose: string; media: string }[] = [];
    const makeReferenceService = () => new ReferenceMediaService(store, directory, projects, executor, backend,
      new TraceService(store), undefined, (_owner, input) => {
        assert.equal(input.purpose, 'vision'); assert.equal(input.videos?.length! > 0, true);
        admissions.push({ purpose: input.purpose, media: 'video' });
      });
    let references = makeReferenceService();
    try {
      const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run,
        token: 'fixture-token', allowed: ['run_browser_playtest'], runs: new Set([run]),
        authorize: async () => {}, authorizeGodot: async () => {} }).find((t) => t.name === 'run_browser_playtest')!;
      const played = await runner.execute(randomUUID(), {
        requestId: randomUUID(), entry: 'index.html', goal: 'Actually render three colored phases',
        maxDurationSeconds: 30, audioSampleSeconds: 8, videoSample: { seconds: 8 },
        viewport: { width: 320, height: 240 }, waitForStageRule: true,
        actionRules: [{ when: [{ field: 'ready', op: 'eq', value: true }], actionId: 'advance' }],
        stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'won' }], holdMs: 600 },
        assertions: [{ field: 'inputs', op: 'eq', value: 3 }],
      });
      const body = JSON.parse((played.content[0] as { text: string }).text);
      const job = playtests.get(owner, body.id || body.playtest?.id || body.playtestId);
      assert.equal(job.status, 'passed', JSON.stringify(job));
      assert.equal(job.inputActions, 3); assert.equal(calls.length, 0);
      assert.equal(job.videoCapture?.status, 'available');
      assert.deepEqual(playtests.ruleRecipe(owner, job.id)?.request.videoSample, { seconds: 8 });
      const replayed = text(await runner.execute(randomUUID(), {
        replayOf: job.id, expectedSourceSha256: job.sourceSha256,
      }));
      const replayJob = playtests.get(owner, replayed.id || replayed.playtest?.id || replayed.playtestId);
      assert.equal(replayJob.status, 'passed', JSON.stringify(replayJob));
      assert.equal(replayJob.sourceSha256, job.sourceSha256);
      assert.equal(replayJob.inputActions, 3);
      assert.deepEqual(replayJob.videoSample, job.videoSample);
      assert.equal(replayJob.videoCapture?.status, 'available');
      assert.equal(replayJob.replay?.baselinePlaytestId, job.id);
      assert.equal(calls.length, 0);
      const captured = await playtests.videoSample(owner, job.id);
      assert(captured.metadata.timeline.frameCount > 20);
      assert(captured.metadata.timeline.maximumObservedGapSeconds < .15);
      const videoDirectory = join(directory, 'playtests', owner, job.id);
      assert.deepEqual((await readPlaytestVideo(videoDirectory, job)).metadata, captured.metadata);
      assert.equal(job.audioCapture?.status, 'available');
      assert(job.audioCapture.samples.length > 0);
      const audio = await readPlaytestAudio(videoDirectory, job, job.audioCapture.samples[0].id);
      assert.equal(audio.metadata.silent, false);
      assert(audio.metadata.rms > .005);
      assert.equal(audio.metadata.sourceWebContentsId, captured.metadata.source.sourceWebContentsId);
      assert.equal(audio.metadata.sourceURL, captured.metadata.source.sourceURL);
      const duration = Math.floor(Math.min(12, captured.metadata.timeline.lastSeconds) * 1000) / 1000;
      assert(duration > 0.5);
      const binary = (await detectFfmpeg())!;
      await runMediaProcess(executor, binary, videoDirectory, [
        '-i', captured.metadata.id + '.webm', '-map', '0:v:0', '-an',
        '-vf', 'scale=1:1:flags=area', '-vsync', '0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'observed.rgb',
      ], undefined, 30000);
      const rgb = await readFile(join(videoDirectory, 'observed.rgb'));
      assert.equal(rgb.length, captured.metadata.timeline.frameCount * 3);
      const colors = Array.from({ length: rgb.length / 3 }, (_, i) => {
        const pixel = [...rgb.subarray(i * 3, i * 3 + 3)];
        return Math.max(...pixel) - Math.min(...pixel) > 100 ? pixel.indexOf(Math.max(...pixel)) : -1;
      });
      const firstColors = [0, 1, 2].map((color) => colors.indexOf(color));
      assert(firstColors.every((i) => i >= 0) && firstColors[0] < firstColors[1] && firstColors[1] < firstColors[2],
        'Saved final pixels must actually retain the red→green→blue input sequence');
      const original = await prepareVideoWindow({ executor, binary, source: captured.bytes,
        window: { startSeconds: 0, durationSeconds: duration, fps: 5 }, folder: join(root, 'reference-window') });
      const ref = await references.upload(owner, project.id, 'captured-fixture.mp4', 'video/mp4', Readable.from([original.bytes]));
      await references.wait(owner, ref.id);
      const tools = () => createPerceptionTools({ references, playtests, owner, project: project.id, session, run,
        token: 'fixture-token', allowed: ['analyze_reference', 'inspect_playtest_capture', 'get_perception_result'],
        runs: new Set([run]), referenceIds: new Set([ref.id]) });
      const inspect = () => tools().find((t) => t.name === 'inspect_playtest_capture')!;
      const args = { playtestId: job.id, captureKind: 'video', videoWindow: { startSeconds: 0, durationSeconds: duration },
        referenceVideo: { referenceId: ref.id, window: { startSeconds: 0,
          durationSeconds: Math.floor((original.sample.mp4.durationSeconds - 0.01) * 1000) / 1000 } } };
      const first = text(await inspect().execute(randomUUID(), args));
      assert(first.job, JSON.stringify(first));
      const completed = await references.perception(owner, project.id, first.job.id, 'fixture-token', 25);
      assert.equal(completed.status, 'completed', JSON.stringify(completed));
      assert.equal(calls.length, 1);
      const parts = calls[0].messages[1].content;
      assert.equal(parts.filter((part: any) => part.type === 'video_url').length, 2);
      assert.equal(parts.filter((part: any) => part.type === 'input_audio').length, 0);
      for (const part of parts.filter((part: any) => part.type === 'video_url')) {
        assert.equal(part.video_url.fps, 5);
        assert.match(part.video_url.url, /^data:video\/mp4;base64,/);
        assert(inspectEvidenceMp4(Buffer.from(part.video_url.url.split(',')[1], 'base64')).frameCount > 20);
      }
      assert.equal(first.intent.parentManifestSha256, captured.metadata.manifestSha256);
      assert.equal(completed.inputSha256, first.intent.inputSha256);
      const again = text(await inspect().execute(randomUUID(), args));
      assert.equal(again.job.id, completed.id); assert.equal(calls.length, 1); assert.equal(admissions.length, 1);
      await references.close(); references = makeReferenceService();
      const reopened = text(await inspect().execute(randomUUID(), args));
      assert.equal(reopened.job.id, completed.id); assert.equal(calls.length, 1);
      const reconciler = new PerceptionIntentReconciler({ store, owner, backend });
      const goalId = randomUUID(), contractHash = hash('fixture-contract');
      store.put('agent-goal', owner, { id: goalId, contractHash, projectId: project.id, sessionId: session });
      const recovery = await reconciler.reconcile({ goalId, contractHash,
        projectId: project.id, sessionId: session, sessionsInGoal: new Set([session]), runIds: new Set([run]),
        recentJobs: [completed], get: async (path) => (await api.inject({ method: 'GET', url: path })).json() });
      assert.equal(recovery.pending.length, 0, JSON.stringify(recovery));
      assert.equal(recovery.receipts.find((r) => r.source === 'video-observation-intent')?.jobId, completed.id);
      const invalid = structuredClone(completed.result!);
      invalid.observations[0].endSeconds = 9999;
      assert.throws(() => validatePerceptionOutput(completed, JSON.stringify(invalid)), /视频时间/);
      invalid.observations[0].endSeconds = invalid.observations[0].startSeconds! - 1;
      assert.throws(() => validatePerceptionOutput(completed, JSON.stringify(invalid)));
      invalid.observations[0].endSeconds = completed.result!.observations[0].endSeconds;
      invalid.observations[0].transcript = 'invented audio';
      assert.throws(() => validatePerceptionOutput(completed, JSON.stringify(invalid)), /转写/);
      assert(text(await inspect().execute(randomUUID(), { ...args, audioClipId: 'audio-0' })).error);
      const rawInput = cloud.get<{ input: any }>('perception-input', completed.id, owner)!.input;
      const legacy = perceptionInput.parse({ requestId: 'legacy', projectId: project.id, purpose: 'vision', question: 'legacy',
        frames: [{ id: 'actual-frame', seconds: 0, mime: 'image/png',
          data: 'iVBORw0KGgo=' }] });
      assert.equal(Object.hasOwn(legacy, 'videos'), false);
      const wrongDuration = structuredClone(rawInput); wrongDuration.requestId += '-wrong';
      wrongDuration.videos[0].durationSeconds += 1;
      const refusal = await api.inject({ method: 'POST', url: '/api/perception', payload: wrongDuration });
      assert.equal(refusal.statusCode, 400); assert.equal(calls.length, 1);
      const oversized = structuredClone(rawInput); oversized.requestId += '-large';
      oversized.videos[0].data = Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64');
      assert.equal((await api.inject({ method: 'POST', url: '/api/perception', payload: oversized })).statusCode, 400);
      const savedWebm = join(videoDirectory, captured.metadata.id + '.webm');
      await writeFile(savedWebm, Buffer.from('changed'));
      assert.match(text(await inspect().execute(randomUUID(), args)).error, /视频实际字节变化/);
      await writeFile(savedWebm, captured.bytes);
      // The same normal reference tool, real decoded MP4 and backend receipt
      // must reach contract QA even when no sparse overview was requested.
      const observed = text(await tools().find((t) => t.name === 'analyze_reference')!.execute(
        randomUUID(), { referenceId: ref.id, purpose: 'vision',
          videoWindow: args.referenceVideo.window }));
      const videoJob = await references.perception(owner, project.id, observed.job.id, 'fixture-token', 25);
      assert.equal(videoJob.status, 'completed', JSON.stringify(videoJob));
      const media = references.get(owner, ref.id);
      assert.equal((media.analyses || []).length, 0);
      assert(gameContractReferenceAnalysisIds(store, owner, media).includes(videoJob.id));
      const now = new Date().toISOString();
      const canonicalGoal: AgentGoal = {
        id: randomUUID(), projectId: project.id, sessionId: session,
        objective: '复刻上传的完整游戏录屏，保存可见动作和阶段，未知部分单独核对',
        provider: 'ark', status: 'active', evidencePolicy: 'playtest',
        contractHash: hash('native video contract goal'), maxRounds: 12, rounds: 0, noProgressRounds: 0,
        revision: 1, evidence: [], createdAt: now, updatedAt: now,
      };
      const contractText = JSON.stringify({ observedFacts: ['Source video observation retained'],
        unknowns: ['Unpaid provider response does not judge actual appearance'],
        modules: { main: { path: 'index.html', owner: 'main' } }, entry: 'index.html' });
      let qaCalls = 0;
      const qa = new GameContractReviewService({ store, invoke: async (request) => {
        qaCalls++;
        const snapshot = JSON.parse(request.messages[1].content);
        assert.deepEqual(snapshot.missing, []);
        assert.equal(snapshot.references[0].analyses.length, 0);
        const video = snapshot.references[0].videoAnalyses[0];
        assert.equal(video.sourceRef.id, videoJob.id);
        assert.equal(video.clip.sourceRef.sha256, videoJob.inputManifest[0].sha256);
        assert.deepEqual(video.clip.video, videoJob.inputManifest[0].video);
        assert.equal(video.window.manifestSha256, observed.intent.windowManifestSha256);
        assert.equal(video.grantsAcceptance, false);
        const normative = snapshot.availableSources.filter((s: any) => s.kind === 'goal');
        return { httpStatus: 200, responseText: JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
            decision: 'approve', summary: 'Unpaid native evidence projection fixture',
            contradictions: [], unknowns: [],
            understanding: [
              ...normative.map((s: any) => ({ fact: 'Preserve the user requirement',
                classification: 'constraint', critical: true, sourceRefs: [s] })),
              { fact: video.result.observations[0].text, classification: 'observed',
                critical: true, sourceRefs: [video.sourceRef, video.clip.sourceRef] },
            ], sourceRefs: snapshot.availableSources,
          }) } }],
        }) };
      } });
      const qaInput = { owner, token: 'fixture-token', projectId: project.id, sessionId: session,
        parentRunId: run, engine: 'web' as const, goal: canonicalGoal,
        contract: { path: 'docs/game-contract.json' as const, text: contractText,
          sha256: hash(contractText), writeRunId: run },
        selectedReferenceIds: [ref.id], references: [{ ownerId: owner, media }],
        perceptions: [{ ownerId: owner, job: videoJob }],
      };
      const qaResult = await qa.review(qaInput);
      assert.equal(qaResult.status, 'approved', qaResult.reason);
      assert.equal((await qa.review(qaInput)).reviewId, qaResult.reviewId);
      assert.equal(qaCalls, 1);
      assert.equal(calls.length, 2);
      await writeFile(join(root, 'receipt.json'), JSON.stringify({
        protocol: 'continuous-video-normal-tools-native-v1', syntheticFixture: true, providerCalls: 0,
        root, playtestId: job.id, inputActions: job.inputActions, capture: captured.metadata,
        actualReplay: { playtestId: replayJob.id, inputActions: replayJob.inputActions,
          sourceSha256: replayJob.sourceSha256, videoCapture: replayJob.videoCapture },
        intent: first.intent, perception: completed, mockedUpstreamCalls: calls.length,
        contractVideoProjection: { reviewId: qaResult.reviewId, qaCalls, observationJobId: videoJob.id },
        firstColorFrameIndices: firstColors,
        retainedEvidence: true, acceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(root, 'receipt.json'), frames: captured.metadata.timeline.frameCount,
        modelCalls: 0, mockedCalls: calls.length, inputActions: 3, verified: true }));
    } finally {
      await references.close(); await playtests.close(); await perception.close(); await api.close();
      upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await executor.close(); store.close(); cloud.close();
    }
  });
