import test from 'node:test';
import assert from 'node:assert/strict';
import { access, link, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { engineRunSchema, captureProcess } from '../apps/agent/engine-runner.ts';
import { inspectGodotMovieContainer, readBoundedGodotFile, sealGodotMovie } from '../apps/agent/godot-movie.ts';
import { godotMovieLimits, godotMovieReceiptSchema } from '../packages/shared/godot-movie.ts';
import { readBoundAudioFidelityReview } from '../apps/agent/audio-fidelity-acceptance.ts';
import { observeAudioFidelityCoverage, verifyAudioFidelityCoverage } from '../apps/agent/audio-fidelity-coverage.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import type { User } from '../packages/shared/types.ts';
import type { DecisionRequest } from '../packages/shared/system-one.ts';
import type { NativePlaytestAudioSample } from '../packages/shared/types.ts';

const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
const toolBody = (result: { content: unknown[] }): any =>
  JSON.parse((result.content[0] as { text: string }).text);
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
// Independent authored flash/tone probe, never supplied to the replication Agent.
const scene = `extends Node2D
var active := false
var player: AudioStreamPlayer
func _ready():
\tplayer = AudioStreamPlayer.new()
\tvar tone = AudioStreamWAV.new()
\ttone.format = AudioStreamWAV.FORMAT_16_BITS
\ttone.mix_rate = 48000
\tvar data = PackedByteArray()
\tdata.resize(48000 * 2)
\tfor i in range(48000):
\t\tdata.encode_s16(i * 2, int(sin(float(i) * TAU * 1000.0 / 48000.0) * 12000.0))
\ttone.data = data
\tplayer.stream = tone
\tadd_child(player)
func _input(event):
\tif event is InputEventKey and event.pressed and event.keycode == KEY_SPACE:
\t\tactive = true
\t\tplayer.play()
func _process(_delta):
\tqueue_redraw()
func _draw():
\tdraw_rect(Rect2(0,0,320,240), Color.WHITE if active else Color.BLACK)
func lightmao_observe():
\treturn {"active":active}
func lightmao_actions():
\treturn [] if active else [{"id":"start","key":"SPACE","frames":2}]
`;

test('movie capture requires visible fixed driver and bounded actual pixel size', () => {
  const base = { action: 'playtest', requestId: 'test', visible: true, movieCapture: { width: 320, height: 240 } };
  assert(engineRunSchema.safeParse(base).success);
  for (const v of [{ ...base, visible: false }, { ...base, action: 'run' },
    { ...base, movieCapture: { width: 1920, height: 1920 } },
    { ...base, movieCapture: { width: 320, height: 240, path: '/tmp/arbitrary' } }])
    assert(!engineRunSchema.safeParse(v).success);
  const truncated = Buffer.alloc(20);
  truncated.write('RIFF', 0); truncated.writeUInt32LE(100, 4); truncated.write('AVI ', 8);
  assert.throws(() => inspectGodotMovieContainer(truncated), /完整/);
});

test('bounded native files retain exact bytes and reject aliases and oversize files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lm-native-file-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'original');
  await writeFile(file, 'exact');
  assert.equal((await readBoundedGodotFile(file, 5)).toString(), 'exact');
  await assert.rejects(readBoundedGodotFile(file, 4), /预算/);
  await symlink(file, join(root, 'symbolic'));
  await assert.rejects(readBoundedGodotFile(join(root, 'symbolic'), 5));
  await link(file, join(root, 'hard'));
  await assert.rejects(readBoundedGodotFile(file, 5), /类型/);
  await assert.rejects(readBoundedGodotFile(root, 1024), /类型/);
  const large = join(root, 'large'), handle = await open(large, 'wx');
  try { await handle.truncate(godotMovieLimits.bytes + 1); } finally { await handle.close(); }
  await assert.rejects(readBoundedGodotFile(large, godotMovieLimits.bytes), /预算/);
});

test('real native movie retains original mixed container, every frame and unchanged stereo PCM; corrupt or foreign evidence fails',
  { skip: !available, timeout: 60000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lm-godot-movie-'));
    const store = new Store(join(root, 'test.sqlite'));
    const executor = new IsolatedExecutor(root);
    const projects = new ProjectService(store, root);
    const engines = new EngineService(store, root, executor, projects, godot);
    t.after(async () => {
      await engines.close(); await executor.close(); store.close();
      await rm(root, { recursive: true, force: true });
    });
    assert((await executor.ready()).available);
    const binary = await detectFfmpeg();
    assert(binary);
    const owner = randomUUID();
    const project = await projects.create(owner, { name: 'Movie evidence diagnostic', engine: 'Godot', description: 'Unbilled diagnostic' });
    const files = {
      'main.gd': scene,
      'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="MovieDiagnostic" type="Node2D"]\nscript = ExtResource("1")\n',
      'project.godot': '[application]\nconfig/name="Movie diagnostic"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=320\nwindow/size/viewport_height=240\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    };
    for (const [name, value] of Object.entries(files)) await writeFile(join(project.root, name), value);
    const grant = await engines.prepare(owner, project.id);
    await engines.confirm(owner, project.id, grant.grantId);
    const initial = await engines.start(owner, project.id, {
      action: 'playtest', requestId: randomUUID(), frames: 120, timeoutSeconds: 40, visible: true,
      movieCapture: { width: 320, height: 240 },
    }, async () => {});
    let observed = await engines.godotObservation(owner, initial.id);
    await engines.godotInput(owner, initial.id, observed.id, 'start');
    observed = await engines.godotObservation(owner, initial.id, observed.id);
    await engines.godotWait(owner, initial.id, observed.id);
    observed = await engines.godotObservation(owner, initial.id, observed.id);
    await engines.godotInput(owner, initial.id, observed.id, undefined, true);
    const job = await engines.wait(owner, initial.id);
    assert.equal(job.status, 'completed', job.error);
    assert.equal(job.nativeMovie?.status, 'available', JSON.stringify(job.nativeMovie));
    const movie = await engines.movie(owner, job.id);
    const receipt = movie.metadata;
    assert.equal(observed.engineFrame, 64);
    assert.equal(observed.renderedFrame, 64);
    assert.equal(receipt.video.frameCount, 67);
    assert.equal(receipt.pcm.channels, 2);
    assert.equal(receipt.pcm.sampleRate, 48000);
    assert.equal(receipt.pcm.frameCount, 53600);
    assert.equal(receipt.video.durationSeconds, 67 / 60);
    assert.equal(receipt.pcm.conversion, 'pcm-stream-copy');
    assert.equal(receipt.clock, 'fixed-engine-time');
    assert.equal(receipt.semanticSynchronization, 'unverified');
    assert.equal(receipt.acceptance, false);
    // Independent pixel decode of the original, not driver/game declarations.
    await writeFile(join(root, 'probe.avi'), movie.bytes, { flag: 'wx' });
    await runMediaProcess(executor, binary, root, [
      '-xerror', '-i', 'probe.avi', '-map', '0:v:0', '-vf', 'scale=1:1', '-vsync', '0',
      '-an', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
    ]);
    const pixels = await readFile(join(root, 'pixels.rgb'));
    assert.equal(pixels.length, 67 * 3);
    const flashFrame = [...Array(67).keys()].find(i => pixels[i * 3] > 200)!;
    let toneFrame = -1;
    const dataOffset = movie.pcm.indexOf(Buffer.from('data'));
    assert(dataOffset >= 0);
    const audio = movie.pcm.subarray(dataOffset + 8);
    for (let i = 0; i < receipt.pcm.frameCount; i++)
      if (Math.abs(audio.readInt16LE(i * 4)) > 500) { toneFrame = i; break; }
    assert.equal(flashFrame, 2);
    assert(toneFrame > 0);
    assert(Math.abs(toneFrame / 48000 - flashFrame / 60) < 0.03);
    t.diagnostic(`actual flash=${flashFrame / 60}s tone=${toneFrame / 48000}s; original=${receipt.container.bytes}B`);
    // These mutate the original diagnostic movie, never an evaluated game.
    const seal = async (name: string, bytes: Buffer, viewport = receipt.viewport, signal?: AbortSignal) => {
      const sourcePath = join(root, name + '.avi');
      await writeFile(sourcePath, bytes, { flag: 'wx' });
      return sealGodotMovie({
        sourcePath, directory: join(root, name), job,
        driverSha256: receipt.driverSha256, observationsSha256: receipt.observationsSha256,
        commands: [], viewport, completed: true, executor, binary, signal,
      });
    };
    await t.test('actual frame sizes and native timebase reject incorrect capture declarations', async () => {
      const wrongSize = await seal('wrong-viewport', movie.bytes, { width: 640, height: 240 });
      assert.equal(wrongSize.status, 'partial');
      assert('reason' in wrongSize && /逐帧尺寸/.test(wrongSize.reason), JSON.stringify(wrongSize));
      const slow = Buffer.from(movie.bytes);
      const videoHeader = slow.indexOf(Buffer.from('strh'));
      assert(videoHeader >= 0 && slow.toString('ascii', videoHeader + 8, videoHeader + 12) === 'vids');
      slow.writeUInt32LE(30, videoHeader + 8 + 24);
      const wrongClock = await seal('wrong-clock', slow);
      assert.equal(wrongClock.status, 'partial');
      assert('reason' in wrongClock && /时间/.test(wrongClock.reason), JSON.stringify(wrongClock));
    });
    await t.test('valid chunk lengths cannot conceal undecodable JPEG or a forged terminal index', async () => {
      const broken = Buffer.from(movie.bytes);
      let movieList = -1;
      for (let p = 12; p + 12 <= broken.length;) {
        if (broken.toString('ascii', p, p + 4) === 'LIST' &&
          broken.toString('ascii', p + 8, p + 12) === 'movi') { movieList = p; break; }
        const size = broken.readUInt32LE(p + 4); p += 8 + size + size % 2;
      }
      assert(movieList >= 0);
      const end = movieList + 8 + broken.readUInt32LE(movieList + 4);
      for (let p = movieList + 12; p < end;) {
        const size = broken.readUInt32LE(p + 4);
        if (broken.toString('ascii', p, p + 4) === '00db') broken.fill(0, p + 8, p + 8 + size);
        p += 8 + size + size % 2;
      }
      inspectGodotMovieContainer(broken); // structural completeness alone is insufficient
      const undecodable = await seal('invalid-jpeg', broken);
      assert.equal(undecodable.status, 'partial', JSON.stringify(undecodable));
      assert.equal(undecodable.acceptance, false);
      const forged = Buffer.from(movie.bytes), index = end + (broken.readUInt32LE(movieList + 4) % 2);
      assert.equal(forged.toString('ascii', index, index + 4), 'idx1');
      forged.writeUInt32LE(0, index + 8 + 8);
      assert.throws(() => inspectGodotMovieContainer(forged), /索引/);
      assert.throws(() => inspectGodotMovieContainer(movie.bytes.subarray(0, -1)), /截断|完整/);
    });
    await t.test('actual JPEG dimensions exceeding the pixel budget cannot be sealed', async () => {
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'color=white:s=2048x1200', '-frames:v', '1',
        '-c:v', 'mjpeg', '-threads', '1', 'oversized.jpg',
      ]);
      const jpeg = await readFile(join(root, 'oversized.jpg')), seen: string[] = [];
      await runMediaProcess(executor, binary, root, [
        '-i', 'oversized.jpg', '-vf', 'showinfo', '-frames:v', '1', '-f', 'null', '-',
      ], undefined, 5000, { maxOutputBytes: 256000,
        stderrLine: line => { if (/\bn:\s*0\s+pts:/.test(line)) seen.push(line); } });
      assert.equal(seen.length, 1);
      assert(seen[0].includes('s:2048x1200'), 'control actually decodes the valid oversized JPEG');
      let start = 12;
      while (!(movie.bytes.toString('ascii', start, start + 4) === 'LIST' &&
        movie.bytes.toString('ascii', start + 8, start + 12) === 'movi')) {
        const size = movie.bytes.readUInt32LE(start + 4); start += 8 + size + size % 2;
        assert(start + 12 <= movie.bytes.length);
      }
      const end = start + 8 + movie.bytes.readUInt32LE(start + 4);
      const chunks: Buffer[] = [], offsets: { tag: string; offset: number; padded: number }[] = [];
      let offset = 4, replaced = false;
      for (let p = start + 12; p < end;) {
        const size = movie.bytes.readUInt32LE(p + 4), tag = movie.bytes.toString('ascii', p, p + 4);
        const data = tag === '00db' && !replaced ? jpeg : movie.bytes.subarray(p + 8, p + 8 + size);
        if (tag === '00db') replaced = true;
        const chunk = Buffer.alloc(8 + data.length + data.length % 2);
        chunk.write(tag); chunk.writeUInt32LE(data.length, 4); data.copy(chunk, 8);
        chunks.push(chunk); offsets.push({ tag, offset, padded: data.length + data.length % 2 });
        offset += chunk.length; p += 8 + size + size % 2;
      }
      const list = Buffer.alloc(12); list.write('LIST'); list.writeUInt32LE(offset, 4); list.write('movi', 8);
      const index = Buffer.alloc(8 + offsets.length * 16); index.write('idx1');
      index.writeUInt32LE(offsets.length * 16, 4);
      offsets.forEach((entry, i) => {
        const p = 8 + i * 16; index.write(entry.tag, p); index.writeUInt32LE(0x10, p + 4);
        index.writeUInt32LE(entry.offset, p + 8); index.writeUInt32LE(entry.padded, p + 12);
      });
      const enlarged = Buffer.concat([movie.bytes.subarray(0, start), list, ...chunks, index]);
      enlarged.writeUInt32LE(enlarged.length - 8, 4);
      inspectGodotMovieContainer(enlarged);
      await writeFile(join(root, 'oversized-control.avi'), enlarged, { flag: 'wx' });
      const aviFrames: string[] = [];
      await runMediaProcess(executor, binary, root, [
        '-xerror', '-i', 'oversized-control.avi', '-vf', 'showinfo', '-frames:v', '1',
        '-an', '-f', 'null', '-',
      ], undefined, 5000, { maxOutputBytes: 256000, stderrLine: line => {
        if (/\bn:\s*0\s+pts:/.test(line)) aviFrames.push(line);
      } });
      assert(aviFrames.some(line => line.includes('s:2048x1200')),
        'the reconstructed AVI actually decodes the oversized frame without the pixel ceiling');
      const oversized = await seal('excess-pixels', enlarged);
      assert.equal(oversized.status, 'partial', JSON.stringify(oversized));
      assert('reason' in oversized && /packet.*decoder|pixels|image size/i.test(oversized.reason),
        JSON.stringify(oversized));
      await assert.rejects(access(join(root, 'excess-pixels', 'receipt.json')));
      const tooMany = structuredClone(receipt);
      tooMany.video.frameCount = godotMovieLimits.frames + 1;
      tooMany.video.frameSeconds = Array.from({ length: godotMovieLimits.frames + 1 }, (_, i) => i / 60);
      tooMany.video.durationSeconds = (godotMovieLimits.frames + 1) / 60;
      assert(!godotMovieReceiptSchema.safeParse(tooMany).success);
    });
    await t.test('independent decoder failure and cancellation preserve originals without a receipt', async () => {
      const stopped = await seal('aborted-decode', movie.bytes, receipt.viewport, AbortSignal.abort());
      assert.equal(stopped.status, 'partial', JSON.stringify(stopped));
      assert.equal(stopped.acceptance, false);
      await assert.rejects(access(join(root, 'aborted-decode', 'receipt.json')));
      assert.deepEqual(await readFile(join(root, 'aborted-decode', 'original.avi')), movie.bytes);
      await assert.rejects(runMediaProcess(executor, binary, root, [
        '-re', '-i', 'probe.avi', '-map', '0:v:0', '-an', '-f', 'null', '-',
      ], undefined, 150), /超时|timeout/i);
    });
    await assert.rejects(engines.movie(randomUUID(), job.id));
    const recordAgain = async (cancel: boolean) => {
      await writeFile(join(project.root, 'main.gd'), scene.replace('player.play()', 'pass'));
      const start = await engines.start(owner, project.id, {
        action: 'playtest', requestId: randomUUID(), frames: 120, timeoutSeconds: 30, visible: true,
        movieCapture: { width: 320, height: 240 },
      }, async () => {});
      let next = await engines.godotObservation(owner, start.id);
      await engines.godotInput(owner, start.id, next.id, 'start');
      next = await engines.godotObservation(owner, start.id, next.id);
      await engines.godotWait(owner, start.id, next.id);
      next = await engines.godotObservation(owner, start.id, next.id);
      if (cancel) engines.stop(owner, start.id);
      else await engines.godotInput(owner, start.id, next.id, undefined, true);
      return engines.wait(owner, start.id);
    };
    const silent = await recordAgain(false);
    const quiet = await engines.movie(owner, silent.id);
    assert.equal(quiet.metadata.pcm.silent, true);
    assert.equal(quiet.metadata.pcm.peak, 0);
    assert.equal(quiet.metadata.pcm.frameCount, 53600);
    const cancelled = await recordAgain(true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.nativeMovie?.status, 'partial');
    await assert.rejects(engines.movie(owner, cancelled.id), /没有完整/);
    await writeFile(join(project.root, 'main.gd'), 'extends Node2D\nfunc _ready(:\n');
    const invalid = await engines.start(owner, project.id, {
      action: 'playtest', requestId: randomUUID(), frames: 120, timeoutSeconds: 20, visible: true,
      movieCapture: { width: 320, height: 240 },
    }, async () => {});
    const failed = await engines.wait(owner, invalid.id);
    assert.equal(failed.status, 'failed', JSON.stringify(failed));
    assert(['partial', 'unavailable'].includes(failed.nativeMovie?.status || ''));
    assert.equal(failed.nativeMovie?.acceptance, false);
    await assert.rejects(engines.movie(owner, failed.id), /没有完整/);
    await writeFile(join(project.root, 'main.gd'), scene);
    const changed = structuredClone(receipt);
    changed.video.frameSeconds[3] = 0.3;
    assert(!godotMovieReceiptSchema.safeParse(changed).success);
    const stored = store.get<{ id: string; snapshot: { sha256: string } }>('engine-job', job.id, owner)!;
    store.put('engine-job', owner, { ...stored, snapshot: { ...stored.snapshot, sha256: 'f'.repeat(64) } });
    await assert.rejects(engines.movie(owner, job.id), /身份/);
    store.put('engine-job', owner, stored);
    const directory = join(root, 'engine-jobs');
    // Locate only this test's private archive through its known owner hash.
    const archive = join(directory, createHash('sha256').update(owner).digest('hex'), job.id, 'movie', 'original.avi');
    await writeFile(archive, movie.bytes.subarray(0, -10));
    await assert.rejects(engines.movie(owner, job.id), /字节变化/);
    for (const [name, value] of Object.entries(files)) assert.equal(await readFile(join(project.root, name), 'utf8'), value);
  });

test('native output byte budget refuses an otherwise zero-exit process', { timeout: 20000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-movie-byte-budget-')));
  const executor = new IsolatedExecutor(root);
  t.after(async () => { await executor.close(); await rm(root, { recursive: true, force: true }); });
  assert((await executor.ready()).available);
  const path = join(root, 'large-output.bin');
  const result = await captureProcess(executor, executor.executable, [
    '-e', 'require("node:fs").writeFileSync(process.argv[1],Buffer.alloc(8192))', path,
  ], { root, writable: true, timeoutMs: 5000 }, undefined, undefined, undefined,
  { path, bytes: 1024 });
  assert.equal(result.reason, 'artifact_limit', JSON.stringify(result));
  assert.equal((await readFile(path)).length, 8192);
});

test('visible native playtest exposes original video and PCM to durable perception, reuses requests and rejects stale source',
  { skip: !available, timeout: 90000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'lm-godot-media-flow-'));
    const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
    const executor = new IsolatedExecutor(root), projects = new ProjectService(store, root);
    const engines = new EngineService(store, root, executor, projects, godot);
    const owner = randomUUID(), session = randomUUID(), run = randomUUID();
    let modelCalls = 0;
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const prompt = JSON.parse(body.messages[1].content.find((part: any) => part.type === 'text').text);
      modelCalls++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'unpaid-native-media-' + modelCalls, model: body.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          summary: 'Protocol fixture observes only submitted bytes',
          observations: prompt.evidence.map((clip: any) => ({
            evidenceId: clip.id, text: clip.kind === 'video' ? 'Visible flash' : 'Audible tone',
            confidence: 0.9, startSeconds: clip.seconds,
            endSeconds: clip.seconds + clip.durationSeconds,
            ...(clip.kind === 'video' ? { timeBasis: 'source-absolute' } : {}),
          })),
          unknowns: ['Local protocol fixture cannot certify fidelity or synchronization'],
          ...(prompt.audioFidelityReview ? {
            audioFidelityReview: {
              version: prompt.audioFidelityReview.version, decision: 'faithful',
              criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
                criterion, status: 'matched', confidence: 0.98,
                ...Object.fromEntries(['actual', 'reference'].map(side => {
                  const clip = prompt.audioFidelityReview[side];
                  return [side, { evidenceId: clip.evidenceId, description: 'Unpaid self-comparison protocol fixture',
                    startSeconds: clip.offsetSeconds, endSeconds: clip.offsetSeconds + clip.durationSeconds }];
                })),
              })), uncertainties: [],
            },
          } : {}),
        }) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = Fastify();
    const perception = new PerceptionService(cloud, {
      arkKey: 'unpaid-native-media-fixture', arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      authorize: () => {},
    });
    registerPerceptionRoutes(api, perception, () => ({ id: owner }) as User);
    api.post('/api/v1/systemone', async req => {
      const request = req.body as DecisionRequest;
      const state = request.state as { game_state: { active: boolean } };
      return { requestId: 'unpaid-native-decision-' + randomUUID(), model: 'local-protocol-stub',
        answers: Object.fromEntries(Object.entries(request.questions).map(([id, question]) => {
          assert.equal(question.type, 'choice');
          const keys = Object.keys(question.criteria);
          const choice = id === 'operation' ? state.game_state.active ? 'WAIT' : 'PRESS_KEY' : keys[0];
          return [id, { type: 'choice', choice, confidence: 1,
            probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) }];
        })) };
    });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const backend = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
    const service = new PlaytestService(store, root, executor, projects, backend, undefined, engines);
    let references = new ReferenceMediaService(store, root, projects, executor, backend, new TraceService(store));
    t.after(async () => {
      await service.close(); await references.close(); await engines.close(); await executor.close();
      await perception.close(); await api.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      store.close(); cloud.close(); await rm(root, { recursive: true, force: true });
    });
    assert((await executor.ready()).available);
    const project = await projects.create(owner, { name: 'Native durable output', engine: 'Godot', description: 'Unpaid fixture' });
    await writeFile(join(project.root, 'main.gd'), scene);
    await writeFile(join(project.root, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="NativeOutput" type="Node2D"]\nscript = ExtResource("1")\n');
    await writeFile(join(project.root, 'project.godot'),
      '[application]\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=160\nwindow/size/viewport_height=120\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
    const grant = await engines.prepare(owner, project.id);
    await engines.confirm(owner, project.id, grant.grantId);
    const input = { requestId: randomUUID(), goal: 'Press Space and wait one second', visible: true,
      viewport: { width: 320, height: 240 }, maxSteps: 3, maxDurationSeconds: 30,
      assertions: [{ field: 'active', op: 'eq' as const, value: true }],
      stopWhen: { all: [{ field: 'driver_waits', op: 'eq' as const, value: 1 }] } };
    const started = await service.startGodot(owner, project.id, session, input, 'local-fixture', async () => {}, run);
    const job = await service.wait(owner, started.id);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.nativeMedia?.status, 'available', JSON.stringify(job.nativeMedia));
    assert.deepEqual(job.nativeMedia.movie?.viewport, { width: 320, height: 240 });
    assert.equal(job.inputActions, 1);
    assert.equal((await service.startGodot(owner, project.id, session, input, 'local-fixture', async () => {}, run)).id, job.id);
    await assert.rejects(service.startGodot(owner, project.id, session,
      { ...input, viewport: { width: 640, height: 360 } }, 'local-fixture', async () => {}, run), /同一原生/);
    const referenceIds = new Set<string>();
    const makeTools = () => createPerceptionTools({
      references, playtests: service, owner, project: project.id, session, run,
      token: 'local-fixture', runs: new Set([run]), referenceIds, allowed: ['inspect_playtest_capture'],
    });
    const videoArgs = { playtestId: job.id, captureKind: 'video', videoClipId: 'native-video',
      videoWindow: { startSeconds: 0, durationSeconds: 1.1, fps: 5 } };
    const audioArgs = { playtestId: job.id, captureKind: 'audio', audioClipId: 'audio-0',
      audioWindow: { startSample: 0, endSample: 24000 } };
    const tool = makeTools().find(t => t.name === 'inspect_playtest_capture')!;
    const video = await tool.execute('native-video-1', videoArgs);
    const videoResult = toolBody(video);
    assert.equal(videoResult.error, undefined, JSON.stringify(videoResult));
    assert.equal(videoResult.intent.clipId, 'native-video');
    assert.equal(videoResult.intent.parentProvenance, 'godot-movie-writer');
    assert.equal(videoResult.intent.parentClock, 'fixed-engine-time');
    const completedVideo = await references.perception(owner, project.id, videoResult.job.id, 'local-fixture', 25);
    assert.equal(completedVideo.status, 'completed', JSON.stringify(completedVideo));
    const audioResult = toolBody(await tool.execute('native-audio-1', audioArgs));
    assert.equal(audioResult.error, undefined, JSON.stringify(audioResult));
    assert.equal(audioResult.audioWindow.version, 'godot-playtest-pcm-window-v1');
    assert.equal(audioResult.audioWindow.parent.movie.engineJobId, job.engineJobId);
    assert.equal(audioResult.audioWindow.actual.frameCount, 24000);
    assert.equal(audioResult.observation.status, 'completed', JSON.stringify(audioResult));
    assert.equal('sourceWebContentsId' in audioResult.audio, false);
    assert.equal('webm' in audioResult.audio, false);
    assert.equal(audioResult.audio.parent.exactPcm.channels, 2);
    assert.equal(modelCalls, 2);
    await references.close();
    references = new ReferenceMediaService(store, root, projects, executor, backend, new TraceService(store));
    const reopened = makeTools().find(t => t.name === 'inspect_playtest_capture')!;
    const reusedVideo = toolBody(await reopened.execute('native-video-2', videoArgs));
    const reusedAudio = toolBody(await reopened.execute('native-audio-2', audioArgs));
    assert.equal(reusedVideo.job.id, videoResult.job.id);
    assert.equal(reusedAudio.observation.id, audioResult.observation.id);
    assert.equal(modelCalls, 2, 'Reopening must not resubmit either modality');
    // Dedicated fidelity flow uses actual Godot PCM plus an independently
    // ingested copy as the reference. Stub verdicts test protocol authority
    // only; this is not a paid model judgment or original-game fidelity.
    const captured = await service.capturedAudioSample(owner, job.id, 'audio-0');
    const imported = await references.upload(owner, project.id, 'tone-reference.wav', 'audio/wav',
      (async function* () { yield captured.bytes; })());
    const reference = await references.wait(owner, imported.id);
    assert.equal(reference.status, 'ready', reference.error);
    referenceIds.add(reference.id);
    const fullFrameCount = captured.metadata.frameCount;
    const segmentPage = await references.audioTimelinePage(owner, project.id, reference.id, 0, 16, undefined, 'segments');
    assert('selections' in segmentPage);
    assert.equal(segmentPage.selections.length, 1);
    const referenceWindow = segmentPage.selections[0];
    assert.equal(referenceWindow.native.endPtsSample - referenceWindow.native.startPtsSample, fullFrameCount);
    const fidelityArgs = { ...audioArgs, audioWindow: { startSample: 0, endSample: fullFrameCount },
      referenceAudio: { referenceId: reference.id, window: referenceWindow },
      audioReview: 'fidelity' };
    assert.equal(readBoundAudioFidelityReview(store, { ownerId: owner, projectId: project.id,
      sessionId: session }, audioResult.observation), undefined);
    const reviewed = toolBody(await reopened.execute('native-fidelity-1', fidelityArgs));
    assert.equal(reviewed.error, undefined, JSON.stringify(reviewed));
    assert.equal(reviewed.observation.status, 'completed', JSON.stringify(reviewed));
    assert.notEqual(reviewed.observation.id, audioResult.observation.id);
    const bound = readBoundAudioFidelityReview(store, {
      ownerId: owner, projectId: project.id, sessionId: session,
    }, reviewed.observation);
    assert(bound, 'dedicated native verdict must join the actual engine movie, PCM and durable intent');
    assert.equal(bound.sample.provenance, 'godot-movie-writer-audio');
    assert.equal(bound.verdict.decision, 'faithful');
    assert.equal(modelCalls, 3);
    const coverageHost = { store, references, playtests: service, ownerId: owner, projectId: project.id,
      sessionId: session, root: project.root, sourceVersion: job.sourceSha256!, token: 'local-fixture' };
    const coverage = await observeAudioFidelityCoverage(coverageHost, reference.id);
    assert.equal(coverage.completeRecordedAudio, true, JSON.stringify(coverage));
    assert.deepEqual(coverage.coveredIntervals, [{ startSample: 0, endSample: fullFrameCount }]);
    assert.equal(coverage.wholeGameAcceptance, false);
    const nativeParent = coverage.outputContinuity.parents[0];
    assert('nativeMovie' in nativeParent);
    assert.equal(nativeParent.nativeMovie?.engineJobId, job.engineJobId);
    assert.equal(coverage.outputContinuity.parents[0].referenceToActualOrderCompatible, true);
    assert(coverage.aggregate);
    await verifyAudioFidelityCoverage(coverageHost, coverage.aggregate.id);
    const reusedFidelity = toolBody(await reopened.execute('native-fidelity-2', fidelityArgs));
    assert.equal(reusedFidelity.observation.id, reviewed.observation.id);
    assert.equal(modelCalls, 3);
    const engineOriginal = store.get<any>('engine-job', job.engineJobId!, owner);
    store.put('engine-job', owner, { ...engineOriginal, status: 'failed' });
    assert.equal(readBoundAudioFidelityReview(store, {
      ownerId: owner, projectId: project.id, sessionId: session,
    }, reviewed.observation), undefined);
    const lostParent = await observeAudioFidelityCoverage(coverageHost, reference.id);
    assert.equal(lostParent.completeRecordedAudio, false);
    assert.deepEqual(lostParent.missingIntervals, [{ startSample: 0, endSample: fullFrameCount }]);
    await assert.rejects(verifyAudioFidelityCoverage(coverageHost, coverage.aggregate.id), /尚缺/);
    store.put('engine-job', owner, engineOriginal);
    const archive = join(root, 'engine-jobs', createHash('sha256').update(owner).digest('hex'),
      job.engineJobId!, 'movie', 'mix.wav');
    const originalPcm = await readFile(archive), changedPcm = Buffer.from(originalPcm);
    changedPcm[changedPcm.length - 2] ^= 1;
    await writeFile(archive, changedPcm);
    const corruptCoverage = await observeAudioFidelityCoverage(coverageHost, reference.id);
    assert.equal(corruptCoverage.completeRecordedAudio, false);
    assert.match(corruptCoverage.blockingReviews[0].reason!, /字节变化/);
    await writeFile(archive, originalPcm);
    await verifyAudioFidelityCoverage(coverageHost, coverage.aggregate.id);
    const sample = job.nativeMedia.audioSamples[0];
    const mutated: NativePlaytestAudioSample = { ...sample, parent: { ...sample.parent, engineJobId: randomUUID() } };
    await assert.rejects(references.understandPlaytestAudio(owner, project.id, mutated,
      (await service.capturedAudioSample(owner, job.id, 'audio-0')).bytes, 'local-fixture', session, run), /真实封存/);
    const saved = store.get<any>('playtest', job.id, owner);
    store.put('playtest', owner, { ...saved, sourceSha256: 'f'.repeat(64) });
    assert.match(toolBody(await reopened.execute('native-stale-video', videoArgs)).error, /归属/);
    assert.match(toolBody(await reopened.execute('native-stale-audio', audioArgs)).error, /归属/);
    assert.equal(modelCalls, 3);
  });
