import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { decodedVideoFrames } from '../apps/agent/video-evidence.ts';
import { inspectPcm16Wav } from '../packages/shared/wav.ts';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { Store } from '../packages/shared/store.ts';
import type { User, PlaytestJob, Run } from '../packages/shared/types.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { selectPlaytestAudioWindow } from '../apps/agent/playtest-audio-window.ts';
import { inspectEvidenceMp4 } from '../packages/shared/video-evidence.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';

const runtimeRoot = process.env.LIGHTMAO_AV_RUNTIME_ROOT;
const runtime = runtimeRoot ? await authenticateReferenceRuntime(runtimeRoot,
  process.env.LIGHTMAO_AV_RUNTIME_SHA256) : { mode: 'working-tree' };
const apiModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/api/server.js')).href) : undefined;
const agentModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/agent/server.js')).href) : undefined;

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
export function audiovisualFixture(delaySeconds: number) {
  return `<!doctype html><style>html,body{margin:0}canvas{display:block}</style>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
let inputs=0,pressedAt;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),bgm=ac.createOscillator(),bg=ac.createGain();
bgm.frequency.value=440;bg.gain.value=.03;bgm.connect(bg).connect(ac.destination);bgm.start();ac.resume();
addEventListener('keydown',e=>{if(e.key!==' '||e.repeat||inputs)return;inputs++;pressedAt=performance.now();
const o=ac.createOscillator(),g=ac.createGain();o.frequency.value=880;
const t=ac.currentTime+${delaySeconds};g.gain.setValueAtTime(0,ac.currentTime);
g.gain.setValueAtTime(.2,t);g.gain.setValueAtTime(0,t+.3);o.connect(g).connect(ac.destination);
o.start(t);o.stop(t+.31);});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{inputs,phase:inputs?'hit':'ready',finished:inputs&&t-pressedAt>1200},
actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}
requestAnimationFrame(draw);</script>`;
}

test('ordinary native tools expose one audiovisual parent and preserve separate durable model requests',
  { skip: process.platform !== 'darwin', timeout: 120000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-browser-audiovisual-tools-'));
    const directory = join(root, 'local'); await mkdir(directory);
    const store = new Store(join(directory, 'local.sqlite')), cloud = new Store(join(root, 'api.sqlite'));
    const owner = randomUUID(), session = randomUUID(), run = randomUUID();
    const executor = new IsolatedExecutor(join(root, 'sandbox'));
    const calls: any[] = [];
    const upstream = createServer(async (request, response) => {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw); calls.push(body);
      await writeFile(join(root, 'perception-request-' + calls.length + '.json'), raw,
        { flag: 'wx', mode: 0o600 });
      const evidence = JSON.parse(body.messages[1].content[0].text).evidence;
      const video = body.messages[1].content.some((p: any) => p.type === 'video_url');
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'unpaid-audiovisual-protocol', model: body.model, usage: { total_tokens: 20 },
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          summary: 'Unpaid protocol fixture only, no semantic synchronization verdict.',
          observations: evidence.map((e: any) => ({ evidenceId: e.id, confidence: .5,
            text: 'Fixture acknowledges actual submitted bytes.',
            startSeconds: e.seconds, endSeconds: e.seconds + e.durationSeconds,
            ...(video ? { timeBasis: 'source-absolute' } : {}),
          })),
          unknowns: ['No real model or full-game fidelity evidence.'],
          ...(!video ? { transcript: '' } : {}),
        }) } }],
      }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const api = Fastify();
    api.setErrorHandler((error, _q, reply) => reply.code(error instanceof ZodError
      ? 400 : (error as { statusCode?: number }).statusCode || 500).send({
      error: error instanceof Error ? error.message : 'Protocol fixture failed',
    }));
    registerPerceptionRoutes(api, new PerceptionService(cloud, {
      arkKey: 'unpaid-local-protocol-key',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      authorize: () => {},
    }), () => ({ id: owner }) as User);
    await api.listen({ host: '127.0.0.1', port: 0 });
    const backend = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
    const projects = new ProjectService(store, directory);
    const project = await projects.create(owner, { name: 'Owned audiovisual protocol',
      engine: 'Web', description: 'Unpaid native fixture' });
    await writeFile(join(project.root, 'index.html'), audiovisualFixture(.35));
    const playtests = new PlaytestService(store, directory, executor, projects, backend);
    const newReferences = () => new ReferenceMediaService(store, directory, projects, executor, backend,
      new TraceService(store));
    let references = newReferences();
    const body = (output: { content: { type: string; text?: string }[] }) => {
      assert(output.content[0].text); return JSON.parse(output.content[0].text);
    };
    const inspect = () => createPerceptionTools({
      playtests, references, owner, project: project.id, session, run, token: 'local-protocol-token',
      allowed: ['inspect_playtest_capture'], runs: new Set([run]),
    }).find(t => t.name === 'inspect_playtest_capture')!;
    try {
      assert.equal((await executor.ready()).available, true);
      const runner = createPlaytestTools({
        service: playtests, owner, project: project.id, session, run, token: 'local-protocol-token',
        allowed: ['run_browser_playtest'], runs: new Set([run]),
        authorize: async () => {}, authorizeGodot: async () => {},
      }).find(t => t.name === 'run_browser_playtest')!;
      const request = {
        requestId: randomUUID(), goal: 'Capture one real event through a joint native recorder',
        maxDurationSeconds: 30, videoSample: { seconds: 4, includeAudio: true },
        viewport: { width: 320, height: 240 },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
        stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
      };
      const invalid = body(await runner.execute(randomUUID(), { ...request, audioSampleSeconds: 0 }));
      assert(invalid.error);
      assert.equal(store.list('playtest', owner).length, 0, 'Conflicting capture parameters must not run inputs');
      const playCallId = randomUUID();
      const played = body(await runner.execute(playCallId, request));
      const job = playtests.get(owner, played.id || played.playtest?.id || played.playtestId);
      assert.equal(job.status, 'passed', JSON.stringify(job));
      assert.equal(job.inputActions, 1);
      assert.equal(calls.length, 0);
      assert.equal(job.videoCapture?.samples.length, 1);
      assert.equal(job.audioCapture?.samples.length, 1);
      // The host binds requests to run + native tool-call ID.
      const sameRequest = body(await runner.execute(playCallId, request));
      assert.equal(sameRequest.id || sameRequest.playtest?.id || sameRequest.playtestId, job.id);
      assert.equal(store.list('playtest', owner).length, 1);
      assert.equal(calls.length, 0, 'Repeating a known request must not recapture or replay input');
      const video = await playtests.capturedVideoSample(owner, job.id);
      const audio = await playtests.capturedAudioSample(owner, job.id);
      assert(video.metadata.provenance === 'host-webcontents-video-capture');
      assert(audio.metadata.provenance === 'host-webcontents-audio-capture');
      assert.equal(video.metadata.audioCaptured, true);
      assert.equal(audio.metadata.audiovisualParent?.containerSha256, hash(video.bytes));
      assert.equal(audio.metadata.captureSessionId, video.metadata.source.captureId);
      assert.equal(audio.metadata.audiovisualParent?.videoManifestSha256, video.metadata.manifestSha256);
      assert(video.metadata.audio);
      assert.equal(audio.metadata.frameCount, video.metadata.audio.modelWav.frameCount);
      assert(video.metadata.audio.frames.length > 10);
      assert.equal(audio.metadata.sampleRate, 24000);
      assert.equal(audio.metadata.channels, 1);
      assert(audio.metadata.rms > .005 && !audio.metadata.silent);
      const selection = { startSample: 100, endSample: 20000 };
      const selected = selectPlaytestAudioWindow(audio.metadata, audio.bytes, selection);
      assert('audiovisualParent' in selected.binding.parent);
      assert.deepEqual(selected.binding.parent.audiovisualParent, audio.metadata.audiovisualParent);
      const timelineArgs = { playtestId: job.id, captureKind: 'audiovisual',
        videoClipId: video.metadata.id, timelineView: 'audio', limit: 8 };
      const timeline = body(await inspect().execute(randomUUID(), timelineArgs));
      assert.equal(timeline.rows.length, 8); assert.equal(timeline.nextOffset, 8);
      assert.equal(timeline.acceptance, false); assert.equal(timeline.semanticSynchronization, 'unverified');
      assert.equal(timeline.rows[0].ptsSamples, video.metadata.audio.frames[0].ptsSamples);
      const next = body(await inspect().execute(randomUUID(), { ...timelineArgs, offset: 8 }));
      assert.equal(next.rows[0].index, 8); assert.equal(calls.length, 0);
      const audioArgs = { playtestId: job.id, captureKind: 'audio', audioClipId: audio.metadata.id, audioWindow: selection };
      const observed = body(await inspect().execute(randomUUID(), audioArgs));
      assert.equal(observed.observation.status, 'completed', JSON.stringify(observed));
      assert.deepEqual(observed.audioWindow, selected.binding); assert.equal(calls.length, 1);
      const observationTimesArgs = { ...timelineArgs, limit: 8,
        audioObservation: { jobId: observed.observation.id, observationIndex: 0 } };
      const observationTimes = body(await inspect().execute(randomUUID(), observationTimesArgs));
      assert.equal(observationTimes.status, 'mapped', JSON.stringify(observationTimes));
      assert.deepEqual(observationTimes.modelWindow, { ...selection, offsetSeconds: selected.binding.actual.offsetSeconds });
      assert.equal(observationTimes.rows[0].modelStartSample, selection.startSample);
      assert.equal(observationTimes.rows.at(-1).index, 7);
      assert.equal(observationTimes.nextOffset, 8);
      const observationTimesNext = body(await inspect().execute(randomUUID(), { ...observationTimesArgs, offset: 8 }));
      assert.equal(observationTimesNext.rows[0].index, 8);
      assert.equal(observationTimesNext.rows.at(-1).modelEndSample, selection.endSample);
      const cloudJob = cloud.get<any>('perception-job', observed.observation.id, owner);
      assert(cloudJob);
      cloud.put('perception-job', owner, { ...cloudJob, status: 'unknown' });
      const unknownTimes = body(await inspect().execute(randomUUID(), observationTimesArgs));
      assert.equal(unknownTimes.status, 'unmapped'); assert.equal(unknownTimes.reason, 'job-not-completed');
      assert.equal(unknownTimes.rows.length, 0); assert(!unknownTimes.observation);
      cloud.put('perception-job', owner, cloudJob);
      assert.equal(calls.length, 1, 'Mapping or unknown reads must never submit another model request');
      const audioPart = calls[0].messages[1].content.find((p: any) => p.type === 'input_audio');
      assert(audioPart);
      assert.equal(hash(Buffer.from(audioPart.input_audio.data, 'base64')), hash(selected.bytes));
      const window = { startSeconds: 0, durationSeconds: 1, fps: 5 };
      const videoArgs = { playtestId: job.id, captureKind: 'video', videoClipId: video.metadata.id, videoWindow: window };
      const vision = body(await inspect().execute(randomUUID(), videoArgs));
      const completed = await references.perception(owner, project.id, vision.job.id, 'local-protocol-token', 25);
      assert.equal(completed.status, 'completed', JSON.stringify(completed));
      assert.equal(calls.length, 2);
      const videoParts = calls[1].messages[1].content;
      assert.equal(videoParts.filter((p: any) => p.type === 'input_audio').length, 0);
      const mp4 = Buffer.from(videoParts.find((p: any) => p.type === 'video_url').video_url.url.split(',')[1], 'base64');
      const measured = inspectEvidenceMp4(mp4);
      assert.equal(measured.audioCaptured, false);
      assert(measured.frameCount > 15);
      assert.equal(vision.intent.originalSha256, hash(video.bytes));
      assert.equal(vision.intent.parentManifestSha256, video.metadata.manifestSha256);
      assert.equal(vision.audioAnalyzed, false);
      await references.close(); references = newReferences();
      assert.deepEqual(body(await inspect().execute(randomUUID(), observationTimesArgs)), observationTimes);
      assert.equal(body(await inspect().execute(randomUUID(), audioArgs)).observation.id, observed.observation.id);
      assert.equal(body(await inspect().execute(randomUUID(), videoArgs)).job.id, completed.id);
      assert.equal(calls.length, 2, 'Both modalities reuse their original durable requests');
      const replay = body(await runner.execute(randomUUID(), {
        replayOf: job.id, expectedSourceSha256: job.sourceSha256,
      }));
      const replayJob = playtests.get(owner, replay.id || replay.playtest?.id || replay.playtestId);
      assert.equal(replayJob.status, 'passed', JSON.stringify(replayJob));
      assert.equal(replayJob.inputActions, 1);
      assert.deepEqual(replayJob.videoSample, job.videoSample);
      assert.equal(replayJob.videoCapture?.samples.length, 1); assert.equal(replayJob.audioCapture?.samples.length, 1);
      assert.notEqual(replayJob.audioCapture?.samples[0].captureSessionId, audio.metadata.captureSessionId);
      assert.equal(calls.length, 2);
      const mediaDirectory = join(directory, 'playtests', owner, job.id);
      for (const suffix of ['.webm', '.audio-source.wav']) {
        const path = join(mediaDirectory, video.metadata.id + suffix);
        const original = await readFile(path), changed = Buffer.from(original); changed[100] ^= 1;
        await writeFile(path, changed);
        await assert.rejects(playtests.capturedAudioSample(owner, job.id), /联合父/);
        await assert.rejects(playtests.capturedVideoSample(owner, job.id), /字节|联合父/);
        assert(body(await inspect().execute(randomUUID(), timelineArgs)).error);
        assert(body(await inspect().execute(randomUUID(), observationTimesArgs)).error);
        await writeFile(path, original);
      }
      const forged: PlaytestJob = structuredClone(job);
      delete forged.audioCapture!.samples[0].audiovisualParent;
      const { manifestSha256: _, ...withoutParent } = forged.audioCapture!.samples[0];
      forged.audioCapture!.samples[0].manifestSha256 = hash(JSON.stringify(withoutParent));
      const audioManifestPath = join(mediaDirectory, audio.metadata.id + '.json');
      const originalManifest = await readFile(audioManifestPath);
      await writeFile(audioManifestPath, JSON.stringify(forged.audioCapture!.samples[0]));
      store.put('playtest', owner, { ...forged, ownerId: owner });
      await assert.rejects(playtests.capturedAudioSample(owner, job.id), /联合音画父/);
      await writeFile(audioManifestPath, originalManifest);
      store.put('playtest', owner, { ...job, ownerId: owner });
      assert.equal(calls.length, 2);
      await writeFile(join(root, 'receipt.json'), JSON.stringify({
        version: 'browser-native-audiovisual-tools-v1', syntheticFixture: true, playtestId: job.id,
        replayId: replayJob.id, sourceSha256: job.sourceSha256, timeline, next,
        observationTimes, observationTimesNext, unknownTimes,
        runtime: { mode: 'working-tree-service-and-desktop' },
        audioWindow: selected.binding, videoIntent: vision.intent, audioJobId: observed.observation.id,
        videoJobId: completed.id, protocolCalls: calls.length, paidProviderCalls: 0,
        originalContainerSha256: hash(video.bytes), semanticAcceptance: false,
      }), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(root, 'receipt.json'), jointCaptures: 1, protocolCalls: calls.length }));
    } finally {
      await references.close(); await playtests.close(); await executor.close(); await api.close();
      upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
      store.db.close(); cloud.db.close();
    }
  });

for (const delaySeconds of [0, .35]) {
  test(`one owned native container preserves flash and tone timing (${delaySeconds}s delay)`,
    { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'lm-browser-audiovisual-native-'));
      const desktopRuntimeDirectory = process.env.LIGHTMAO_CAPTURE_TEST_RUNTIME_DIRECTORY ||
        (runtimeRoot ? join(resolve(runtimeRoot), 'dist/agent') : undefined);
      const driver = new BrowserDriver(join(directory, 'profile'), undefined,
        desktopRuntimeDirectory);
      const executor = new IsolatedExecutor(join(directory, 'sandbox'));
      const server = createServer((_q, r) => r.writeHead(200,
        { 'content-type': 'text/html' }).end(audiovisualFixture(delaySeconds)));
      try {
        assert.equal((await executor.ready()).available, true);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/${randomBytes(24).toString('hex')}/index.html`;
        await driver.init(url, false, { width: 320, height: 240 });
        const started = await driver.startVideoCapture({ maxSeconds: 4, includeAudio: true });
        assert.equal(started.status, 'started', JSON.stringify(started));
        const observation = await driver.observe();
        const acted = await driver.act(observation.id, observation.actions[0].id);
        assert.equal(acted.observation.gameState?.inputs, 1);
        await new Promise(resolve => setTimeout(resolve, 1500));
        const result = await driver.finishVideoCapture();
        assert.equal(result.status, 'captured', JSON.stringify(result).slice(0, 1000));
        assert(result.status === 'captured');
        const { webmBase64, ...metadata } = result;
        await writeFile(join(directory, 'capture.json'), JSON.stringify({ started, result: metadata }),
          { flag: 'wx', mode: 0o600 });
        const bytes = Buffer.from(webmBase64, 'base64');
        await writeFile(join(directory, 'captured.webm'), bytes, { flag: 'wx', mode: 0o600 });
        assert.equal(result.audioCaptured, true, 'A joint capture must contain the owned game audio');
        assert.equal(hash(bytes), result.webmSha256);
        const binary = (await detectFfmpeg())!;
        assert(binary);
        const logs: string[] = [];
        await runMediaProcess(executor, binary, directory, [
          '-copyts', '-i', 'captured.webm', '-map', '0:v:0', '-an',
          '-vf', 'showinfo,scale=1:1:flags=area', '-vsync', '0', '-pix_fmt', 'rgb24',
          '-f', 'rawvideo', 'pixels.rgb', '-map', '0:a:0', '-vn',
          '-af', 'asettb=1/sr,ashowinfo', '-c:a', 'pcm_s16le', 'pcm.wav',
        ], undefined, 30000, { maxOutputBytes: 1024 * 1024, stderrLine: line => logs.push(line) });
        await writeFile(join(directory, 'decode.log'), logs.join('\n'), { flag: 'wx', mode: 0o600 });
        const video = decodedVideoFrames(logs.join('\n'), 2);
        const pixels = await readFile(join(directory, 'pixels.rgb'));
        assert.equal(pixels.length, video.length * 3);
        const flashIndex = video.findIndex((_frame, index) => pixels[index * 3] > 180);
        assert(flashIndex > 0, 'Must see both the dark preroll and actual red flash');
        const flashSeconds = video[flashIndex].seconds;
        const wav = await readFile(join(directory, 'pcm.wav'));
        const pcm = inspectPcm16Wav(wav, 6_000_000, 4.5);
        const audioStart = logs.join('\n').match(/ashowinfo.*?\bn:0\s+pts:(-?\d+).*?\brate:(\d+)/);
        assert(audioStart, 'Must retain decoded audio PTS in sample time base');
        assert.equal(Number(audioStart[2]), pcm.sampleRate);
        const audioOffset = Number(audioStart[1]) / pcm.sampleRate;
        let decodedSamples = 0;
        const audioFrames = [...logs.join('\n').matchAll(/ashowinfo[^\n]*?\bn:(\d+)\s+pts:(-?\d+)[^\n]*?\bnb_samples:(\d+)/g)]
          .map(r => {
            const frame = { firstSample: decodedSamples, ptsSamples: Number(r[2]), frameCount: Number(r[3]) };
            decodedSamples += frame.frameCount; return frame;
          });
        assert.equal(decodedSamples, pcm.frameCount);
        // FFmpeg WAV contains metadata chunks; locate the actual PCM data.
        let data = Buffer.alloc(0);
        for (let at = 12; at + 8 <= wav.length;) {
          const size = wav.readUInt32LE(at + 4);
          if (wav.toString('ascii', at, at + 4) === 'data') data = wav.subarray(at + 8, at + 8 + size);
          at += 8 + size + size % 2;
        }
        const count = Math.round(pcm.sampleRate * .01);
        const tones: { seconds: number; amplitude: number }[] = [];
        for (let frame = 0; frame + count < pcm.frameCount; frame += count) {
          let real = 0, imag = 0;
          for (let i = 0; i < count; i++) {
            const sample = data.readInt16LE((frame + i) * pcm.channels * 2) / 32768;
            const angle = 2 * Math.PI * 880 * i / pcm.sampleRate;
            real += sample * Math.cos(angle); imag += sample * Math.sin(angle);
          }
          const parentFrame = audioFrames.find(r => frame >= r.firstSample && frame < r.firstSample + r.frameCount)!;
          assert(parentFrame);
          tones.push({ seconds: (parentFrame.ptsSamples + frame - parentFrame.firstSample) / pcm.sampleRate,
            amplitude: 2 * Math.hypot(real, imag) / count });
        }
        const tone = tones.find(row => row.amplitude > .06);
        assert(tone, 'The actual PCM must contain the event tone');
        const delta = tone.seconds - flashSeconds;
        assert(Math.abs(delta - delaySeconds) < .09,
          `Same-container measured event offset ${delta}s must retain ${delaySeconds}s delay`);
        const again = await driver.finishVideoCapture();
        assert(again.status === 'captured');
        assert.equal(again.webmSha256, result.webmSha256);
        await writeFile(join(directory, 'receipt.json'), JSON.stringify({
          version: 'browser-native-audiovisual-event-v1', syntheticFixture: true,
          runtime, desktopRuntimeDirectory: desktopRuntimeDirectory || 'working-tree',
          driverWrapper: 'working-tree BrowserDriver; actual desktop recorder selected above',
          original: { ...metadata, bytes: bytes.length, sha256: hash(bytes) },
          video, pcm, audioFrames, audioOffset, flashIndex, flashSeconds, tone, measuredDelta: delta,
          fixtureDelaySeconds: delaySeconds, providerCalls: 0, semanticAcceptance: false,
        }), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), delaySeconds, delta }));
      } finally {
        await driver.close(); await executor.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
}

test('ordinary Main API Pi SSE consumes joint capture guidance and reads actual same-parent timelines',
  { skip: process.platform !== 'darwin', timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-browser-audiovisual-main-'));
    const requests: { body: string; sha256: string }[] = [], errors: string[] = [];
    const visiblePages: any[] = [];
    let local: Awaited<ReturnType<typeof createLocalAgent>>, owner: string;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = JSON.parse(raw), n = requests.push({ body: raw, sha256: hash(raw) });
        await writeFile(join(directory, 'request-' + n + '.json'), raw, { flag: 'wx', mode: 0o600 });
        if (n >= 5) {
          const message = body.messages.find((m: any) => m.role === 'tool' &&
            m.tool_call_id === 'joint-main-' + (n - 1));
          assert(message, 'Main must receive the preceding actual tool result');
          const page = JSON.parse(message.content.split('\n')[1]);
          assert.equal(page.view, 'audio');
          assert(page.rows.length > 0 && page.contextOmittedRows > 0);
          assert.equal(page.nextOffset, page.offset + page.rows.length);
          assert.equal(page.parent.containerSha256, playtestParent(local, owner));
          if (visiblePages.length) assert.equal(page.offset, visiblePages.at(-1).nextOffset);
          visiblePages.push(page);
        }
        const play = n >= 3 ? local.store.list('playtest', owner)[0] as PlaytestJob : undefined;
        const calls: [string, object][] = [
          ['load_capabilities', { groups: ['game', 'perception'] }],
          ['run_browser_playtest', {
            goal: 'Record the actual flash and audible feedback in one container',
            videoSample: { seconds: 4, includeAudio: true }, maxDurationSeconds: 30,
            viewport: { width: 320, height: 240 },
            actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
            stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
            assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
          }],
          ['inspect_playtest_capture', { playtestId: play?.id, captureKind: 'audiovisual', timelineView: 'video', limit: 8 }],
          ['inspect_playtest_capture', { playtestId: play?.id, captureKind: 'audiovisual', timelineView: 'audio', limit: 32 }],
          ['inspect_playtest_capture', { playtestId: play?.id, captureKind: 'audiovisual', timelineView: 'audio',
            offset: visiblePages.at(-1)?.nextOffset, limit: 32 }],
        ];
        const call = calls[n - 1];
        assert(n <= 6);
        if (call) assert(body.tools.some((t: any) => t.function.name === call[0]));
        if (n === 2) { assert(raw.includes('includeAudio')); assert(raw.includes('captureKind:audiovisual')); }
        if (n >= 3) { assert(play); assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1); assert(raw.includes(play.id)); }
        if (n >= 4) assert(raw.includes('browser-audiovisual-timeline-page-v1'));
        if (n >= 5) { assert(raw.includes('ptsSamples')); assert(raw.includes('modelStartSample')); }
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'joint-main-' + n,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已录下同一容器的实际音画，并读取原PTS及PCM映射；事件语义同步仍需独立视听对照。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'explicit-unpaid-joint-main-fixture', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"native joint fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await (apiModule?.createApi ?? createApi)({
      dataDir: join(directory, 'api'), demo: true, arkKey: 'explicit-unpaid-joint-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    });
    const gateway = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await (agentModule?.createLocalAgent ?? createLocalAgent)({
      dataDir: join(directory, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000,
    });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id;
      const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Joint timeline utility', engine: 'Three.js', description: '' } })).json();
      await writeFile(join(project.root, 'index.html'), audiovisualFixture(.35));
      const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { prompt: '试玩当前工程，记录同一次操作的画面和声音，并核对实际原生音画时间轴。',
          mode: 'ark', workMode: 'act' } });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json(), deadline = Date.now() + 45000;
      while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await new Promise<void>(done => setTimeout(done, 25));
      assert.deepEqual(errors, []);
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      assert.equal(requests.length, 6); assert.equal(gateway.length, 6);
      assert.equal(visiblePages.length, 2);
      const plays = local.store.list('playtest', owner) as PlaytestJob[];
      assert.equal(plays.length, 1);
      const play = plays[0];
      assert.equal(play.videoCapture?.samples.length, 1); assert.equal(play.audioCapture?.samples.length, 1);
      assert.equal(play.inputActions, 1);
      const details = local.store.list('tool-detail', owner).filter((t: any) => t.runId === run.id);
      assert.deepEqual(details.map((t: any) => t.name), [
        'load_capabilities', 'run_browser_playtest', 'inspect_playtest_capture', 'inspect_playtest_capture',
        'inspect_playtest_capture',
      ]);
      assert(details.every((t: any) => !t.isError && t.state === 'completed'));
      if (runtimeRoot) await authenticateReferenceRuntime(runtimeRoot,
        process.env.LIGHTMAO_AV_RUNTIME_SHA256);
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        version: 'browser-native-audiovisual-main-v1', directory, runtime, owner,
        projectId: project.id, projectRoot: project.root, sessionId: session.id, runId: run.id,
        playtestId: play.id, requests, gateway, toolDetailIds: details.map((t: any) => t.id),
        sourceSha256: play.sourceSha256, final, visiblePages, modelFixtureRequests: 6, paidCalls: 0,
        semanticSynchronization: 'unverified', gameFidelityAcceptance: false,
      }), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), runtime, modelFixtureRequests: 6 }));
    } finally {
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
    }
  });

function playtestParent(local: Awaited<ReturnType<typeof createLocalAgent>>, owner: string) {
  const play = local.store.list('playtest', owner)[0] as PlaytestJob;
  return play.videoCapture!.samples[0].webm.sha256;
}

for (const observationDelay of [0, .35]) {
test(`ordinary Main reads original audio observations in container PTS with bounded continuation (${observationDelay}s delay)`,
  { skip: process.platform !== 'darwin', timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-audiovisual-observation-main-'));
    const mainRequests: any[] = [], perceptionRequests: any[] = [], visiblePages: any[] = [], errors: string[] = [];
    let local: Awaited<ReturnType<typeof createLocalAgent>>, owner: string;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
        const isAudio = body.messages?.some((m: any) => Array.isArray(m.content) &&
          m.content.some((p: any) => p.type === 'input_audio'));
        if (isAudio) {
          perceptionRequests.push({ body: raw, sha256: hash(raw) });
          await writeFile(join(directory, 'audio-request-' + perceptionRequests.length + '.json'), raw, { flag: 'wx', mode: 0o600 });
          const evidence = JSON.parse(body.messages[1].content[0].text).evidence[0];
          assert.equal(evidence.kind, 'audio'); assert.equal(evidence.id, 'actual-audio');
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            id: 'explicit-unpaid-observation-times', model: body.model, usage: { total_tokens: 20 },
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Explicit local timing fixture only.',
              observations: [
                { evidenceId: evidence.id, text: 'Explicit whole selected-window interval.', confidence: .5,
                  startSeconds: evidence.seconds, endSeconds: evidence.seconds + evidence.durationSeconds },
                { evidenceId: evidence.id, text: 'No identified event time.', confidence: .5 },
                { evidenceId: evidence.id, text: 'Exclusive window-end point.', confidence: .5,
                  startSeconds: evidence.seconds + evidence.durationSeconds },
                { evidenceId: evidence.id, text: 'Explicit interior point.', confidence: .5,
                  startSeconds: evidence.seconds + 500 / 24000 },
              ],
              unknowns: ['No semantic event recognition, timing precision, real model or game fidelity validation.'],
            }) } }],
          }));
          return;
        }
        const n = mainRequests.push({ body: raw, sha256: hash(raw) });
        await writeFile(join(directory, 'main-request-' + n + '.json'), raw, { flag: 'wx', mode: 0o600 });
        if (n >= 5) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'observation-main-' + (n - 1));
          assert(message, 'Main must consume actual preceding mapped/unmapped tool output');
          const page = JSON.parse(message.content.split('\n')[1]);
          assert.equal(page.version, 'browser-audiovisual-observation-times-v1');
          assert.equal(page.modelTimingAccuracy, 'unknown'); assert.equal(page.acceptance, false);
          if (n <= 6) {
            assert.equal(page.status, 'mapped'); assert(page.rows.length > 0 && page.contextOmittedRows > 0);
            assert.equal(page.nextOffset, page.offset + page.rows.length);
            assert.equal(page.parent.containerSha256, playtestParent(local, owner));
            if (n === 6) assert.equal(page.offset, visiblePages.at(-1).nextOffset);
          } else if (n === 7) {
            assert.equal(page.status, 'unmapped'); assert.equal(page.reason, 'observation-without-time');
            assert.equal(page.rows.length, 0);
          } else if (n === 8) {
            assert.equal(page.status, 'unmapped'); assert.equal(page.reason, 'point-at-exclusive-window-end');
          } else if (n === 9) {
            assert.equal(page.status, 'mapped'); assert.equal(page.timing.kind, 'point'); assert.equal(page.rows.length, 1);
          }
          visiblePages.push(page);
        }
        const play = n >= 3 ? local.store.list('playtest', owner)[0] as PlaytestJob : undefined;
        const intent = n >= 4 ? local.store.list('playtest-audio-observation-intent', owner)[0] as any : undefined;
        const map = (observationIndex: number, offset = 0) => ({
          playtestId: play?.id, captureKind: 'audiovisual', timelineView: 'audio', offset, limit: 32,
          audioObservation: { jobId: intent?.jobId, observationIndex },
        });
        const calls: [string, object][] = [
          ['load_capabilities', { groups: ['game', 'perception'] }],
          ['run_browser_playtest', {
            goal: 'Record actual joint flash/tone output', videoSample: { seconds: 4, includeAudio: true },
            maxDurationSeconds: 30, viewport: { width: 320, height: 240 },
            actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
            stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
            assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
          }],
          ['inspect_playtest_capture', { playtestId: play?.id, captureKind: 'audio',
            audioWindow: { startSample: 100, endSample: 20000 } }],
          ['inspect_playtest_capture', map(0)],
          ['inspect_playtest_capture', map(0, visiblePages.at(-1)?.nextOffset)],
          ['inspect_playtest_capture', map(1)],
          ['inspect_playtest_capture', map(2)],
          ['inspect_playtest_capture', map(3)],
        ];
        assert(n <= 9);
        if (n === 2) assert(raw.includes('audioObservation'));
        if (n >= 4) { assert(intent?.jobId); assert.equal(perceptionRequests.length, 1); }
        const call = calls[n - 1];
        if (call) assert(body.tools.some((t: any) => t.function.name === call[0]));
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'observation-main-' + n,
          type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已读取原听觉观测的采样映射，保留原PTS间隙和重叠；无时间与末端点保持未映射。事件精度和音画语义同步未知。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'explicit-unpaid-observation-main', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"unpaid observation timing fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await (apiModule?.createApi ?? createApi)({
      dataDir: join(directory, 'api'), demo: true, arkKey: 'explicit-unpaid-observation-key',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    });
    const gateway = captureNativeGatewayBodies(api.app);
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await (agentModule?.createLocalAgent ?? createLocalAgent)({
      dataDir: join(directory, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000,
    });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      const project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Original audio observation times', engine: 'Three.js', description: '' } })).json();
      await writeFile(join(project.root, 'index.html'), audiovisualFixture(observationDelay));
      const session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const started = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { prompt: '录下当前工程同一次操作的音画，读取原音频观察，核对原件时间和未确认的时间。',
          mode: 'ark', workMode: 'act' } });
      assert.equal(started.statusCode, 200, started.body);
      const run = started.json(), deadline = Date.now() + 45000;
      while (local.store.get<Run>('run', run.id, owner)?.status === 'running' && Date.now() < deadline && !errors.length)
        await new Promise<void>(done => setTimeout(done, 25));
      assert.deepEqual(errors, []);
      const final = local.store.get<Run>('run', run.id, owner)!;
      assert.equal(final.status, 'completed', final.error);
      assert.equal(mainRequests.length, 9); assert.equal(gateway.length, 9);
      assert.equal(perceptionRequests.length, 1); assert.equal(visiblePages.length, 5);
      const play = local.store.list('playtest', owner)[0] as PlaytestJob;
      assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
      assert.equal(local.store.list('playtest', owner).length, 1);
      const details = local.store.list('tool-detail', owner).filter((t: any) => t.runId === run.id) as any[];
      assert.equal(details.length, 8); assert(details.every(t => !t.isError && t.state === 'completed'));
      if (runtimeRoot) await authenticateReferenceRuntime(runtimeRoot, process.env.LIGHTMAO_AV_RUNTIME_SHA256);
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        version: 'browser-native-observation-times-main-v1', directory, runtime, owner, observationDelay,
        projectId: project.id, projectRoot: project.root, sessionId: session.id, runId: run.id, playtestId: play.id,
        mainRequests, perceptionRequests, gateway, visiblePages, toolDetailIds: details.map(t => t.id),
        sourceSha256: play.sourceSha256, final, paidCalls: 0,
        modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', gameFidelityAcceptance: false,
      }), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), runtime, mainFixtureRequests: 9, audioFixtureRequests: 1 }));
    } finally {
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
    }
  });
}
