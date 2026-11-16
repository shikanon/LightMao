import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { Store } from '../packages/shared/store.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { PerceptionService, registerPerceptionRoutes } from '../apps/api/perception.ts';
import { nativeAudiovisualBlocks, nativeAudioObservationPage } from '../apps/agent/godot-audiovisual-timeline.ts';
import { pcm16WavLayout } from '../packages/shared/wav.ts';
import { nativeAudiovisualContext } from '../apps/agent/godot-audiovisual-context.ts';
import { referenceAudioContext } from '../apps/agent/reference-audio-context.ts';
import type { User } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const value = (r: any) => JSON.parse(r.content[0].text);
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let available = process.platform === 'darwin';
try { await access(godot); } catch { available = false; }
// Independent input/flash/tone diagnostic, never an evaluated game.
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
\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:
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

test('ordinary native audiovisual read maps original media blocks and completed input without recapture',
  { skip: !available, timeout: 180000 }, async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-godot-av-timeline-')));
    const store = new Store(join(root, 'local.sqlite')), cloud = new Store(join(root, 'cloud.sqlite'));
    const projects = new ProjectService(store, root);
    const executor = new IsolatedExecutor(root), engines = new EngineService(store, root, executor, projects, godot);
    const owner = randomUUID(), session = randomUUID(), run = randomUUID(), requests: any[] = [], pages: any[] = [];
    const modelRequests: any[] = [], apiRequests: any[] = [], boundaryCases: any[] = [], rejected: any[] = [];
    const sources = await Promise.all([
      'apps/agent/godot-movie.ts', 'apps/agent/godot-playtest-media.ts', 'apps/agent/playtests.ts', 'apps/agent/engines.ts',
      'apps/agent/perception-tools.ts', 'apps/agent/godot-playtest-replay.ts',
      'apps/agent/godot-audiovisual-timeline.ts', 'apps/agent/playtest-audio-observation-times.ts',
      'apps/agent/reference-media.ts', 'apps/agent/reference-audio-container.ts',
      'apps/agent/reference-audio-context.ts', 'packages/shared/wav.ts',
      'apps/agent/godot-audiovisual-context.ts', 'apps/agent/tool-context.ts',
      'tests/godot-audiovisual-timeline-native.test.ts', 'dist/agent/engine-worker.js', 'dist/runtime/file-worker.cjs',
    ].map(async path => ({ path: resolve(path), sha256: sha(await readFile(path)) })));
    let project: any, playtest: any, longPlaytest: any, pixels: any, failure = '', passed = false;
    let duringAudioGet: (() => Promise<void>) | undefined;
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(raw);
      const prompt = JSON.parse(body.messages[1].content.find((p: any) => p.type === 'text').text);
      const clip = prompt.evidence[0], start = clip.seconds, end = start + clip.durationSeconds;
      const observation = (text: string, a?: number, b?: number) => ({
        evidenceId: clip.id, text, confidence: .5,
        ...(a === undefined ? {} : { startSeconds: a }), ...(b === undefined ? {} : { endSeconds: b }),
      });
      const reply = JSON.stringify({
        id: 'unbilled-native-av-' + modelRequests.length, model: body.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          summary: 'Local protocol fixture for exact returned timestamps; no semantic verdict',
          observations: [observation('Full selected interval', start, end),
            observation('Point at start', start), observation('Exclusive end has no sample', end),
            observation('No returned time'), observation('Point rounding to excluded end', end - .25 / 24000),
            ...prompt.evidence.slice(1).map((other: any) => ({
              evidenceId: other.id, text: 'Independent reference interval; correspondence unverified',
              confidence: .5, startSeconds: other.seconds, endSeconds: other.seconds + other.durationSeconds,
            }))],
          unknowns: ['Unbilled protocol timestamps do not prove event timing, identity or game fidelity'],
        }) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      modelRequests.push({ url: req.url, raw, sha256: sha(raw), reply, replySha256: sha(reply) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = Fastify();
    api.addHook('onRequest', async request => {
      apiRequests.push({ method: request.method, url: request.url });
      if (duringAudioGet && request.method === 'GET' && request.url.startsWith('/api/perception/')) {
        const mutate = duringAudioGet; duringAudioGet = undefined; await mutate();
      }
    });
    const perception = new PerceptionService(cloud, {
      arkKey: 'unbilled-native-av-loopback', arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      authorize: () => {},
    });
    registerPerceptionRoutes(api, perception, () => ({ id: owner }) as User);
    api.post('/api/v1/systemone', async req => {
      const body = req.body as any, raw = JSON.stringify(body);
      const operation = body.state.game_state.active ? 'WAIT' : 'PRESS_KEY';
      const reply = JSON.stringify({ requestId: 'unbilled-av-' + requests.length, model: 'local-unbilled-protocol',
        answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]: any) => {
          const keys = Object.keys(q.criteria), choice = id === 'operation' ? operation : keys[0];
          return [id, { type: 'choice', choice, confidence: 1,
            probabilities: Object.fromEntries(keys.map(key => [key, Number(key === choice)])) }];
        })) });
      requests.push({ url: req.url, raw, encoding: 'parsed-request-json', sha256: sha(raw), reply, replySha256: sha(reply) });
      return JSON.parse(reply);
    });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const url = `http://127.0.0.1:${(api.server.address() as { port: number }).port}`;
    const playtests = new PlaytestService(store, root, executor, projects, url, undefined, engines);
    const references = new ReferenceMediaService(store, root, projects, executor, url, new TraceService(store));
    try {
      assert((await executor.ready()).available);
      project = await projects.create(owner, { name: 'Native audio visual timeline', engine: 'Godot', description: 'Unbilled diagnostic' });
      await writeFile(join(project.root, 'main.gd'), scene);
      await writeFile(join(project.root, 'main.tscn'), '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="AVDiagnostic" type="Node2D"]\nscript = ExtResource("1")\n');
      await writeFile(join(project.root, 'project.godot'), '[application]\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n');
      const grant = await engines.prepare(owner, project.id); await engines.confirm(owner, project.id, grant.grantId);
      const runner = createPlaytestTools({ service: playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), allowed: ['run_godot_playtest'],
        authorize: async () => {}, authorizeGodot: async () => {},
      }).find(t => t.name === 'run_godot_playtest')!;
      playtest = value(await runner.execute('av-play', {
        goal: 'Press Space then wait one engine second', visible: true, viewport: { width: 320, height: 240 },
        maxSteps: 3, maxDurationSeconds: 30,
        stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 1 }] },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      }));
      assert.equal(playtest.status, 'passed', JSON.stringify(playtest));
      assert.equal(playtest.nativeMedia.status, 'available');
      const movie = await engines.movie(owner, playtest.engineJobId), binary = await detectFfmpeg(); assert(binary);
      await writeFile(join(root, 'pixel-probe.avi'), movie.bytes);
      await runMediaProcess(executor, binary, root, [
        '-xerror', '-i', 'pixel-probe.avi', '-vf', 'scale=1:1', '-vsync', '0',
        '-an', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pixels.rgb',
      ]);
      const rgb = await readFile(join(root, 'pixels.rgb'));
      const flashFrame = [...Array(movie.metadata.video.frameCount).keys()].find(i => rgb[i * 3] > 200)!;
      const pcmStart = movie.pcm.indexOf(Buffer.from('data')) + 8;
      let firstToneSample = -1;
      for (let i = 0; i < movie.metadata.pcm.frameCount; i++)
        if (Math.abs(movie.pcm.readInt16LE(pcmStart + i * 4)) > 500) { firstToneSample = i; break; }
      pixels = { flashFrame, firstToneSample, rgbSha256: sha(rgb), original: movie.metadata };
      assert.equal(flashFrame, 2); assert(firstToneSample > 0);
      const makeInspect = (overrides: Record<string, unknown> = {}) => createPerceptionTools({
        references, playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]), allowed: ['inspect_playtest_capture'],
        ...overrides,
      }).find(t => t.name === 'inspect_playtest_capture')!;
      const inspect = makeInspect();
      const read = async (view: 'video' | 'audio', offset: number, limit = 32) => {
        const args = { playtestId: playtest.id, captureKind: 'audiovisual', videoClipId: 'native-video',
          timelineView: view, offset, limit };
        try { const page = value(await inspect.execute('av-read-' + pages.length, args));
          pages.push({ args, page }); return page;
        } catch (error) { pages.push({ args, error: String(error) }); throw error; }
      };
      const first = await read('video', 0);
      assert.equal(first.error, undefined, JSON.stringify(first));
      assert.equal(first.version, 'godot-audiovisual-timeline-page-v1');
      assert.equal(first.clock, 'fixed-engine-time');
      assert.equal(first.total, movie.metadata.video.frameCount);
      assert.equal(first.rows.length, 32); assert.equal(first.nextOffset, 32);
      for (const budget of [1700, 2200, 3000]) {
        const context = nativeAudiovisualContext('inspect_playtest_capture', first, budget); assert(context);
        assert(context.length <= budget);
        const compact = JSON.parse(context);
        assert.equal(compact.nextOffset, compact.offset + (compact.rows?.length ?? 0));
        assert.equal((compact.rows?.length ?? 0) + compact.contextOmittedRows, first.rows.length);
        boundaryCases.push({ name: 'video context continuation', budget, page: compact });
      }
      const audio = await read('audio', 0);
      assert.equal(audio.rawSampleRate, 48000); assert.equal(audio.rawChannels, 2);
      assert.equal(audio.rows[0].firstSample, 0); assert.equal(audio.rows[0].frameCount, 800);
      assert.equal(audio.rows[0].modelStartSample, 0); assert.equal(audio.rows[0].modelEndSample, 400);
      const blocks = nativeAudiovisualBlocks(movie), pcm = pcm16WavLayout(movie.pcm, 12_000_000, 60);
      const allRows: Record<string, any[]> = { video: [], audio: [] };
      for (const view of ['video', 'audio'] as const) {
        let page = view === 'video' ? first : audio;
        allRows[view].push(...page.rows);
        while (page.nextOffset !== null) { page = await read(view, page.nextOffset); allRows[view].push(...page.rows); }
        assert.equal(page.offset + page.rows.length, page.total);
      }
      for (const row of allRows.audio) {
        assert(movie.bytes.subarray(row.dataOffset, row.dataOffset + row.bytes)
          .equals(pcm.data.subarray(row.firstSample * 4, (row.firstSample + row.frameCount) * 4)));
        assert.equal(row.sha256, blocks.frames[row.frameIndex].audio.sha256);
      }
      assert.equal(allRows.video.flatMap(row => row.completedCommands).length, 2);
      assert.deepEqual(allRows.video.filter(row => row.renderedObservations.length).map(row => row.frameIndex), [1, 4, 64]);
      for (const view of ['video', 'audio'] as const) {
        for (let offset = 0; offset < allRows[view].length; offset++) {
          const rows = allRows[view].slice(offset, offset + 32);
          const page = { ...(view === 'video' ? first : audio), offset, rows,
            nextOffset: offset + rows.length < first.total ? offset + rows.length : null };
          const context = nativeAudiovisualContext('inspect_playtest_capture', page, 1580); assert(context);
          const compact = JSON.parse(context);
          assert(compact.rows?.length > 0, `${view} input/draw row at ${offset} must fit ordinary context`);
          assert.equal(compact.nextOffset, offset + compact.rows.length < page.total ? offset + compact.rows.length : null);
          if (allRows[view][offset].completedCommands.length) {
            assert.equal(compact.rows[0].completedCommands.length, 1);
            assert.equal(compact.rows[0].completedCommands[0].beforeEngineFrame,
              allRows[view][offset].completedCommands[0].beforeEngineFrame);
          }
          boundaryCases.push({ name: 'all original frame context continuation', budget: 1580, page: compact });
        }
      }
      assert.equal(requests.length, 2, 'read-only timeline must not send any decision or perception');
      assert.equal(store.list('engine-job', owner).length, 1);
      assert.equal(store.list('playtest-audio-observation-intent', owner).length, 0);
      const audioArgs = { playtestId: playtest.id, captureKind: 'audio', audioClipId: 'audio-0',
        audioWindow: { startSample: 100, endSample: 25000 } };
      const submitted = value(await inspect.execute('original-audio-window', audioArgs));
      pages.push({ args: audioArgs, page: submitted });
      assert.equal(submitted.error, undefined, JSON.stringify(submitted));
      assert.equal(submitted.observation.status, 'completed', JSON.stringify(submitted));
      assert.equal(modelRequests.length, 1);
      const uploaded = JSON.parse(modelRequests[0].raw).messages[1].content.find((p: any) => p.type === 'input_audio');
      assert.equal(sha(Buffer.from(uploaded.input_audio.data, 'base64')), submitted.audioWindow.actual.sha256);
      const observationArgs = { playtestId: playtest.id, captureKind: 'audiovisual', videoClipId: 'native-video',
        timelineView: 'audio', audioClipId: 'audio-0',
        audioObservation: { jobId: submitted.observation.id, observationIndex: 0 }, limit: 7 };
      const observations = async (index: number, offset = 0) => {
        const args = { ...observationArgs, audioObservation: { ...observationArgs.audioObservation, observationIndex: index }, offset };
        const page = value(await inspect.execute('saved-audio-time-' + pages.length, args));
        pages.push({ args, page }); return page;
      };
      let mapped = await observations(0);
      assert.equal(mapped.status, 'mapped', JSON.stringify(mapped));
      assert.equal(mapped.total, 63); assert.equal(mapped.nextOffset, 7);
      const mappedContext = nativeAudiovisualContext('inspect_playtest_capture', mapped, 1580); assert(mappedContext);
      const compactMapped = JSON.parse(mappedContext); assert(compactMapped.rows.length > 0);
      assert.equal(compactMapped.nextOffset, compactMapped.offset + compactMapped.rows.length);
      assert.equal(compactMapped.observationSha256, mapped.observationSha256);
      boundaryCases.push({ name: 'observation context continuation', page: compactMapped });
      const mappedRows = [...mapped.rows];
      while (mapped.nextOffset !== null) {
        mapped = await observations(0, mapped.nextOffset); mappedRows.push(...mapped.rows);
        const context = nativeAudiovisualContext('inspect_playtest_capture', mapped, 1580); assert(context);
        const page = JSON.parse(context);
        assert(page.rows.length > 0, `floating-point continuation at ${mapped.offset} must retain a row`);
        assert.equal(page.nextOffset, page.offset + page.rows.length < page.total ? page.offset + page.rows.length : null);
        boundaryCases.push({ name: 'observation context continuation', budget: 1580, page });
      }
      assert.equal(mappedRows[0].ptsStartSample, 200);
      assert.equal(mappedRows.at(-1).ptsEndSample, 50000);
      for (const row of mappedRows) {
        assert(movie.bytes.subarray(row.containerDataOffset, row.containerDataOffset + row.sampleBytes)
          .equals(movie.pcm.subarray(row.pcmDataOffset, row.pcmDataOffset + row.sampleBytes)));
      }
      assert.equal((await observations(1)).rows[0].ptsStartSample, 200);
      for (const [index, reason] of [[2, 'point-at-exclusive-window-end'],
        [3, 'observation-without-time'], [4, 'point-rounds-to-exclusive-window-end']] as const) {
        const page = await observations(index); assert.equal(page.status, 'unmapped'); assert.equal(page.reason, reason);
      }
      const nativeEvidence = await playtests.nativeAudiovisualEvidence(owner, playtest.id, 'native-video');
      const rawCase = (name: string, mutate: (job: any) => void, reason?: string) => {
        const job = structuredClone(submitted.observation); mutate(job);
        const page = nativeAudioObservationPage(nativeEvidence, nativeEvidence.audio[0].metadata, job,
          { ...audioArgs.audioWindow, offsetSeconds: submitted.audioWindow.actual.offsetSeconds }, 0, 0, 32);
        boundaryCases.push({ name, protocolOnly: true, page });
        if (reason) { assert(page.status === 'unmapped'); assert.equal(page.reason, reason); }
        return page;
      };
      rawCase('other evidence', j => { j.result.observations[0].evidenceId = 'reference-audio'; }, 'different-evidence');
      rawCase('unknown durable receipt', j => { j.status = 'unknown'; }, 'job-not-completed');
      rawCase('time before selected sample', j => { j.result.observations[0].startSeconds = 0; }, 'observation-outside-model-window');
      const boundaryPoint = rawCase('shared audio block boundary', j => {
        j.result.observations[0] = { evidenceId: 'actual-audio', text: 'Explicit sample boundary fixture',
          confidence: .5, startSeconds: 400 / 24000 };
      });
      assert.equal(boundaryPoint.rows.length, 1); assert.equal(boundaryPoint.rows[0].frameIndex, 1);
      const postCount = apiRequests.filter(r => r.method === 'POST').length;
      const denied = async (name: string, action: () => Promise<any>, pattern?: RegExp) => {
        let error = '';
        try { const result = await action(); error = result?.error ?? ''; } catch (e) { error = String(e); }
        rejected.push({ name, error }); assert(error, name); if (pattern) assert.match(error, pattern);
      };
      const inspectArgs = { playtestId: playtest.id, captureKind: 'audiovisual', videoClipId: 'native-video', timelineView: 'audio' };
      await denied('foreign owner', () => playtests.audiovisualTimeline(randomUUID(), playtest.id, 'native-video', 'audio', 0, 16));
      await denied('foreign project', () => makeInspect({ project: randomUUID() }).execute('foreign', inspectArgs).then(value));
      await denied('foreign session', () => makeInspect({ session: randomUUID(), runs: new Set() }).execute('foreign', inspectArgs).then(value));
      await denied('old observation from foreign session', () =>
        makeInspect({ session: randomUUID() }).execute('foreign-job', observationArgs).then(value), /会话运行范围/);
      await denied('missing original task', () => inspect.execute('missing-job',
        { ...observationArgs, audioObservation: { jobId: randomUUID(), observationIndex: 0 } }).then(value), /未提交或重发/);
      await denied('wrong audio parent', () => inspect.execute('wrong-audio',
        { ...observationArgs, audioClipId: 'audio-1' }).then(value));
      await denied('wrong video identity', () => inspect.execute('wrong-video',
        { ...inspectArgs, videoClipId: 'video-0' }).then(value), /不存在/);
      await denied('timeline page beyond native budget', () => inspect.execute('too-many',
        { ...inspectArgs, offset: 3601 }).then(value));
      const ownerArchive = join(root, 'engine-jobs', sha(owner), playtest.engineJobId);
      for (const [name, path] of [
        ['original AVI mutation', join(ownerArchive, 'movie', 'original.avi')],
        ['original PCM mutation', join(ownerArchive, 'movie', 'mix.wav')],
        ['original commands mutation', join(ownerArchive, 'movie', 'commands.json')],
        ['model parent mutation', join(root, 'playtests', owner, playtest.id, 'native-audio-0.wav')],
        ['native manifest mutation', join(root, 'playtests', owner, playtest.id, 'native-media.json')],
      ]) {
        const saved = await readFile(path), changed = Buffer.from(saved); changed[changed.length - 1] ^= 1;
        try { await writeFile(path, changed); await denied(name, () => read('audio', 0)); }
        finally { await writeFile(path, saved); }
      }
      const savedObservation = store.list<any>('godot-playtest-observation', owner)[1];
      try { store.put('godot-playtest-observation', owner, { ...savedObservation, renderedFrame: 5 });
        await denied('forged drawn frame', () => read('audio', 0), /回执不符/);
      } finally { store.put('godot-playtest-observation', owner, savedObservation); }
      const savedCommand = store.list<any>('godot-playtest-input', owner)[0];
      try { store.put('godot-playtest-input', owner, { ...savedCommand, state: 'submitted' });
        await denied('uncompleted input', () => read('audio', 0));
      } finally { store.put('godot-playtest-input', owner, savedCommand); }
      const intent = store.list<any>('playtest-audio-observation-intent', owner)[0];
      try { store.put('playtest-audio-observation-intent', owner, { ...intent, sha256: 'e'.repeat(64) });
        await denied('changed original submission intent', () => observations(0), /意图/);
      } finally { store.put('playtest-audio-observation-intent', owner, intent); }
      const savedPlaytest = store.get<any>('playtest', playtest.id, owner)!;
      try { store.put('playtest', owner, { ...savedPlaytest, nativeMedia: { ...savedPlaytest.nativeMedia, status: 'partial' } });
        await denied('partial capture', () => read('audio', 0), /完整/);
      } finally { store.put('playtest', owner, savedPlaytest); }
      const savedEngine = store.get<any>('engine-job', playtest.engineJobId, owner)!;
      try { store.put('engine-job', owner, { ...savedEngine, nativeMovie: { ...savedEngine.nativeMovie, status: 'partial' } });
        await denied('missing complete parent movie', () => read('audio', 0), /完整/);
      } finally { store.put('engine-job', owner, savedEngine); }
      try { await writeFile(join(project.root, 'main.gd'), scene + '\n# changed source\n');
        await denied('changed current source', () => read('audio', 0), /当前源码/);
      } finally { await writeFile(join(project.root, 'main.gd'), scene); }
      const changedPcm = Buffer.from(movie.pcm); changedPcm[changedPcm.length - 2] ^= 1;
      assert.throws(() => nativeAudiovisualBlocks({ ...movie, pcm: changedPcm }), /逐字|PCM采样/);
      assert.equal(apiRequests.filter(r => r.method === 'POST').length, postCount);
      assert.equal(modelRequests.length, 1, 'GET-only mapping and every refusal must not submit');
      const lastPoint = rawCase('final valid model sample', j => {
        j.result.observations[0] = { evidenceId: 'actual-audio', text: 'Final valid sample fixture',
          confidence: .5, startSeconds: 24999 / 24000 };
      });
      assert.equal(lastPoint.rows[0].ptsStartSample, 49998);
      const wholeArgs = { playtestId: playtest.id, captureKind: 'audio', audioClipId: 'audio-0' };
      const whole = value(await inspect.execute('whole-native-parent', wholeArgs));
      pages.push({ args: wholeArgs, page: whole });
      assert.equal(whole.observation.status, 'completed', JSON.stringify(whole));
      const wholeObservationArgs = { ...observationArgs,
        audioObservation: { jobId: whole.observation.id, observationIndex: 0 }, limit: 32 };
      const wholeMapped = value(await inspect.execute('whole-native-map', wholeObservationArgs));
      pages.push({ args: wholeObservationArgs, page: wholeMapped });
      assert.equal(wholeMapped.modelWindow.endSample, 26800);
      assert.equal(wholeMapped.total, 67);
      // A second real original crosses the existing 30s derivative boundary.
      longPlaytest = value(await runner.execute('long-native-av', {
        goal: 'Press Space then wait31 fixed engine seconds', visible: true, viewport: { width: 320, height: 240 },
        maxSteps: 33, maxDurationSeconds: 90,
        stopWhen: { all: [{ field: 'driver_waits', op: 'eq', value: 31 }] },
        assertions: [{ field: 'active', op: 'eq', value: true }],
      }));
      assert.equal(longPlaytest.status, 'passed', JSON.stringify(longPlaytest));
      const longArgs = { ...inspectArgs, playtestId: longPlaytest.id, offset: 1799, limit: 3 };
      const longPage = value(await inspect.execute('cross30s', longArgs)); pages.push({ args: longArgs, page: longPage });
      assert.equal(longPage.error, undefined, JSON.stringify(longPage));
      assert.equal(longPage.audioClips.length, 2); assert.equal(longPage.total, 1867);
      assert.deepEqual(longPage.rows.map((r: any) => r.modelRanges[0]), [
        { audioClipId: 'audio-0', startSample: 719600, endSample: 720000 },
        { audioClipId: 'audio-1', startSample: 0, endSample: 400 },
        { audioClipId: 'audio-1', startSample: 400, endSample: 800 },
      ]);
      const lastInputArgs = { ...longArgs, offset: 1864 };
      const lastInput = value(await inspect.execute('last-long-native-input', lastInputArgs));
      pages.push({ args: lastInputArgs, page: lastInput });
      const lastInputContext = nativeAudiovisualContext('inspect_playtest_capture', lastInput, 1580); assert(lastInputContext);
      const lastInputCompact = JSON.parse(lastInputContext);
      assert(lastInputCompact.rows?.length > 0); assert.equal(lastInputCompact.rows[0].completedCommands.length, 1);
      assert.equal(lastInputCompact.rows[0].completedCommands[0].operation, 'WAIT');
      boundaryCases.push({ name: 'long final input context continuation', budget: 1580, page: lastInputCompact });
      const longAudioArgs = { playtestId: longPlaytest.id, captureKind: 'audio', audioClipId: 'audio-1',
        audioWindow: { startSample: 100, endSample: 500 } };
      const longSubmitted = value(await inspect.execute('second-audio-parent', longAudioArgs));
      pages.push({ args: longAudioArgs, page: longSubmitted });
      assert.equal(longSubmitted.observation.status, 'completed', JSON.stringify(longSubmitted));
      const longObservationArgs = { ...observationArgs, playtestId: longPlaytest.id, audioClipId: 'audio-1',
        audioObservation: { jobId: longSubmitted.observation.id, observationIndex: 0 }, offset: 0 };
      const longMapped = value(await inspect.execute('second-parent-time', longObservationArgs));
      pages.push({ args: longObservationArgs, page: longMapped });
      assert.equal(longMapped.status, 'mapped', JSON.stringify(longMapped));
      assert.equal(longMapped.modelParentFirstSample, 720000);
      const longContext = nativeAudiovisualContext('inspect_playtest_capture', longMapped, 1580); assert(longContext);
      const longCompact = JSON.parse(longContext);
      assert(longCompact.rows.length > 0, 'second parent and longer timestamps must retain a temporal row');
      assert.equal(longCompact.nextOffset, longCompact.offset + longCompact.rows.length < longCompact.total
        ? longCompact.offset + longCompact.rows.length : null);
      boundaryCases.push({ name: 'second parent observation context continuation', budget: 1580, page: longCompact });
      assert.deepEqual(longMapped.rows.map((r: any) => [r.frameIndex, r.ptsStartSample, r.ptsEndSample]), [
        [1800, 1440200, 1440800], [1801, 1440800, 1441000],
      ]);
      const postedAfterLong = apiRequests.filter(r => r.method === 'POST').length;
      await denied('second job with wrong first parent', () =>
        inspect.execute('wrong-second-parent', { ...longObservationArgs, audioClipId: 'audio-0' }).then(value));
      assert.equal(apiRequests.filter(r => r.method === 'POST').length, postedAfterLong);
      assert.equal(modelRequests.length, 3);
      assert.equal(await readFile(join(project.root, 'main.gd'), 'utf8'), scene);
      // Submit one new, explicitly unpaid paired fixture. Both original clocks
      // remain distinct; the reference starts at 5s container PTS, while the
      // actual retains fixed engine time and its selected PCM parent.
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2:sample_rate=44100',
        '-af', 'asetpts=PTS+5/TB', '-c:a', 'pcm_s16le', 'separate-reference.nut',
      ]);
      const originalReference = await readFile(join(root, 'separate-reference.nut'));
      const uploadedReference = await references.upload(owner, project.id, 'separate-reference.nut',
        'video/quicktime', (async function* () { yield originalReference; })());
      const readyDeadline = Date.now() + 10000;
      while (references.get(owner, uploadedReference.id).status === 'preparing' && Date.now() < readyDeadline)
        await new Promise<void>(done => setTimeout(done, 20));
      assert.equal(references.get(owner, uploadedReference.id).status, 'ready');
      const pairedTools = createPerceptionTools({
        references, playtests, owner, project: project.id, session, run,
        token: 'unbilled-loopback', runs: new Set([run]),
        referenceIds: new Set([uploadedReference.id]), allowed: ['list_references', 'inspect_playtest_capture'],
      });
      const pairedInspect = pairedTools.find(t => t.name === 'inspect_playtest_capture')!;
      const segments = value(await pairedTools.find(t => t.name === 'list_references')!.execute('paired-segments', {
        referenceId: uploadedReference.id, view: 'audio_timeline', timelineView: 'segments', offset: 0, limit: 16,
      }));
      assert(segments.selections.length > 0);
      const pairedArgs = { ...audioArgs,
        referenceAudio: { referenceId: uploadedReference.id, window: segments.selections[0] } };
      const paired = value(await pairedInspect.execute('paired-native-audio', pairedArgs));
      pages.push({ args: pairedArgs, page: paired }); assert.equal(paired.observation?.status, 'completed', JSON.stringify(paired));
      const referenceIndex = paired.observation.result.observations.findIndex((o: any) => o.evidenceId === 'reference-audio');
      assert(referenceIndex >= 0);
      const pairedMapArgs = { ...observationArgs, offset: 0,
        audioObservation: { jobId: paired.observation.id, observationIndex: referenceIndex } };
      const mapPaired = async () => {
        const page = value(await pairedInspect.execute('paired-native-map-' + pages.length, pairedMapArgs));
        pages.push({ args: pairedMapArgs, page }); return page;
      };
      const referenceMapped = await mapPaired();
      assert.equal(referenceMapped.status, 'mapped', JSON.stringify(referenceMapped));
      assert.equal(referenceMapped.version, 'reference-audio-observation-times-v1');
      assert.equal(referenceMapped.referenceId, uploadedReference.id);
      assert.equal(referenceMapped.sourceSha256, sha(originalReference));
      assert.deepEqual(referenceMapped.playtest, { id: playtest.id, audioClipId: 'audio-0',
        sourceSha256: playtest.sourceSha256, clock: 'fixed-engine-time' });
      assert.equal(referenceMapped.rows[0].seconds, 5);
      assert.equal(referenceMapped.clock, 'original-container-pts');
      assert.equal(referenceMapped.inputClock, 'decoded-frame-order');
      assert.equal(referenceMapped.semanticSynchronization, 'unverified'); assert.equal(referenceMapped.acceptance, false);
      const pairedContext = referenceAudioContext('inspect_playtest_capture', referenceMapped, 1580); assert(pairedContext);
      const compactReference = JSON.parse(pairedContext); assert(compactReference.rows.length > 0);
      assert.deepEqual(compactReference.playtest, referenceMapped.playtest);
      boundaryCases.push({ name: 'native paired reference independent clock', budget: 1580, page: compactReference });
      const actualPairedArgs = { ...pairedMapArgs, audioObservation: { jobId: paired.observation.id, observationIndex: 0 } };
      const actualPaired = value(await pairedInspect.execute('paired-native-actual-map', actualPairedArgs));
      pages.push({ args: actualPairedArgs, page: actualPaired });
      assert.equal(actualPaired.status, 'mapped'); assert.equal(actualPaired.clock, 'fixed-engine-time');
      const savedPairedJob = cloud.get<any>('perception-job', paired.observation.id, owner)!;
      const savedPairedIntents = JSON.stringify(store.list('playtest-audio-observation-intent', owner));
      cloud.put('perception-job', owner, { ...savedPairedJob, status: 'unknown' });
      try {
        const unknown = await mapPaired();
        assert.equal(unknown.status, 'unmapped'); assert.equal(unknown.observation, undefined);
        assert.deepEqual(unknown.rows, []); assert.deepEqual(unknown.unknowns, []);
      } finally { cloud.put('perception-job', owner, savedPairedJob); }
      let beforeRead = apiRequests.length;
      await denied('paired reference deselected', () => inspect.execute('deselected-reference', pairedMapArgs).then(value), /选定/);
      assert.equal(apiRequests.length, beforeRead, 'deselection must reject before any GET');
      const referenceFolder = join(root, 'reference-media', sha(owner), uploadedReference.id);
      for (const [name, path] of [
        ['paired original reference changed', join(referenceFolder, 'original')],
        ['paired reference PCM changed', join(referenceFolder, 'audio-container-v2/audio.wav')],
      ]) {
        const saved = await readFile(path), changed = Buffer.from(saved); changed[changed.length - 1] ^= 1;
        beforeRead = apiRequests.length;
        try { await writeFile(path, changed); await denied(name, mapPaired); }
        finally { await writeFile(path, saved); }
        assert.equal(apiRequests.length, beforeRead, 'changed reference must reject before any GET');
      }
      const pairedPcmPath = join(referenceFolder, 'audio-container-v2/audio.wav'), pairedPcm = await readFile(pairedPcmPath);
      const changedPairedPcm = Buffer.from(pairedPcm); changedPairedPcm[changedPairedPcm.length - 1] ^= 1;
      beforeRead = apiRequests.length;
      duringAudioGet = () => writeFile(pairedPcmPath, changedPairedPcm);
      try { await denied('paired reference PCM changed during original GET', mapPaired, /PCM|哈希/); }
      finally { duringAudioGet = undefined; await writeFile(pairedPcmPath, pairedPcm); }
      assert.equal(apiRequests.length, beforeRead + 1); assert.equal(apiRequests.at(-1).method, 'GET');
      assert.equal((await mapPaired()).status, 'mapped');
      assert.equal(JSON.stringify(store.list('playtest-audio-observation-intent', owner)), savedPairedIntents);
      assert.equal(modelRequests.length, 4); assert.equal(apiRequests.filter(r => r.method === 'POST').length, postedAfterLong + 1);
      assert.equal(sha(await readFile(join(referenceFolder, 'original'))), sha(originalReference));
      passed = true;
    } catch (error) { failure = String(error); throw error; }
    finally {
      const sourcesAfter = await Promise.all(sources.map(async s => ({ ...s, sha256: sha(await readFile(s.path)) })));
      assert.deepEqual(sourcesAfter, sources, 'working source changed during evidence collection');
      const evidence = { version: 'native-av-timeline-diagnostic-v1', root, owner, session, run,
        project, playtest, longPlaytest, requests, modelRequests, apiRequests, pages, pixels,
        sources, sourcesAfter,
        boundaryCases, rejected, passed, failure,
        audioIntents: store.list('playtest-audio-observation-intent', owner), perception: cloud.list('perception-job', owner),
        commands: store.list('godot-playtest-input', owner),
        observations: store.list('godot-playtest-observation', owner),
        semanticSynchronization: 'unverified', wholeGameAcceptance: false,
      };
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
      console.log('Native audiovisual timeline evidence: ' + join(root, 'evidence.json'));
      await playtests.close(); await references.close(); await engines.close(); await executor.close();
      await perception.close(); await api.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      store.close(); cloud.close();
    }
  });
