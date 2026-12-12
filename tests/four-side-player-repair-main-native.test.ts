// Ordinary authenticated Main; every model decision is an explicit unpaid
// fixture. Delivered pixels/PCM are measured, not real-model semantic evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const text = (v: any): string => typeof v === 'string' ? v : v.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
function firstJson(s: string) { for (const line of s.split('\n')) { try { return JSON.parse(line); } catch {} } }
const monitored = ['packages/shared/game-development-skills.ts', 'apps/api/server.ts', 'apps/agent/server.ts',
  'apps/agent/paired-event-evidence.ts', 'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts',
  'apps/agent/audiovisual-event-offset.ts', 'apps/agent/playtests.ts', 'apps/agent/playtest-tools.ts',
  'apps/agent/browser-playtest-replay.ts', 'apps/agent/main-request-preparation.ts',
  'apps/agent/main-request-execution-candidates.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/structured-plan.ts', 'apps/desktop/playtest-worker.cjs', 'apps/desktop/browser-input-command.cjs',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/four-side-player-repair-main-native.test.ts'];
const pins = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
const SOUND_DELAY_SECONDS=.65;
let inputs=0,pressedAt=0;const started=performance.now(),c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),bg=ac.createOscillator(),gain=ac.createGain();
gain.gain.value=.01;bg.frequency.value=440;bg.connect(gain).connect(ac.destination);bg.start();ac.resume();
addEventListener('keydown',e=>{if(e.code!=='Space'||e.repeat||inputs)return;inputs++;pressedAt=performance.now();
const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+SOUND_DELAY_SECONDS;o.frequency.value=880;
g.gain.setValueAtTime(0,ac.currentTime);g.gain.setValueAtTime(.2,t);g.gain.setValueAtTime(0,t+.3);
o.connect(g).connect(ac.destination);o.start(t);o.stop(t+.31)});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{inputs,ready:t-started>600,finished:!!inputs&&t-pressedAt>2000},
actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;
type Call = { id: string; name: string; args: any };

for (const runtime of process.env.LIGHTMAO_FOUR_SIDE_REPAIR_RUNTIME
  ? [process.env.LIGHTMAO_FOUR_SIDE_REPAIR_RUNTIME]
  : process.env.LIGHTMAO_TEST_RUNTIME_MATRIX === '1'
    ? ['source', 'built']
    : ['source']) {
test(`ordinary ${runtime} Main calibrates four originals, repairs source, pins original commands and rereads new observations`, {
  skip: process.platform !== 'darwin', timeout: 480000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-four-side-repair-')), sourceAtStart = await pins();
  const createApi: typeof sourceApi = runtime === 'built' ? (await import(resolve('dist/api/server.js'))).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'built' ? (await import(resolve('dist/agent/server.js'))).createLocalAgent : sourceAgent;
  const decoder = await detectFfmpeg(); assert(decoder);
  // A known local contract is used only for this positive diagnostic fixture.
  // The supplied game recording is a separate negative, never this contract.
  const fixtureContract = { visual: 'black-to-red', toneHz: 880, visualSeconds: .8, toneSeconds: .9,
    soundDelaySeconds: .1, authoredFixture: true, generalSemanticCorrespondence: 'unverified' };
  const fixturePath = join(root, 'controlled-reference.mp4');
  const fixtureCommand = ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x240:r=30:d=3',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3',
    '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='gte(t,0.8)'",
    '-af', "volume=enable='not(between(t,0.9,1.2))':volume=0",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', fixturePath];
  const generated = spawnSync(decoder.path, fixtureCommand, { timeout: 20000, maxBuffer: 1024 * 1024 });
  assert.equal(generated.status, 0, generated.stderr.toString());
  const wires: any[] = [], perceptions: any[] = [], decisions: any[] = [], archives: any[] = [], probes: any[] = [];
  const errors: string[] = [], runs: Run[] = [], skillReads: any[] = [], effects: any[] = [], apiWires: any[] = [];
  const packets: any[] = [], associations: any[] = [], history: any[] = [], boundaries: any[] = [];
  let stage = 'skill', mode = 'unrelated', round = 0, calls = 0, serial = 0, last: Call | undefined, passed = false;
  let skillBody = '', ref = '', offset: number | null = 0, archive = '', archiveKind = '', archiveMode = '';
  let owner = '', project: any, session: any, reference: any, suppliedReference: any, baseline: any, played: any;
  let videoJob: any, audioJob: any, packet: any, selection: any, association: any, recipe: any, fileSha = '', previewSha = '';
  let oldText = '', newText = '', historyIndex = 0, currentPacketArgs: any, stock: any;
  const completedJobs: any[] = [], packetRequests: any[] = [];
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const prompt = parts.find((p: any) => p.type === 'text' && p.text.includes('"evidence"'));
      if (prompt) {
        const context = JSON.parse(prompt.text), video = parts.some((p: any) => p.type === 'video_url');
        assert.equal(context.evidence.length, 2);
        assert(video ? !parts.some((p: any) => p.type === 'input_audio') : !parts.some((p: any) => p.type === 'video_url'));
        const wire: any = { mode, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; perceptions.push(wire);
        const observations: any[] = [];
        for (const e of [...context.evidence].reverse()) {
          const actual = e.id.startsWith('actual');
          const unrelated = !actual && mode === 'unrelated';
          const media = video ? parts.filter((p: any) => p.type === 'video_url')
            : parts.filter((p: any) => p.type === 'input_audio');
          const originalIndex = context.evidence.indexOf(e), part = media[originalIndex]; assert(part);
          const bytes = Buffer.from(video ? part.video_url.url.split(',')[1] : part.input_audio.data, 'base64');
          let at = 0, probe: any;
          if (video) {
            const decoded: { status: number | null; stdout: Buffer; stderr: Buffer } = spawnSync(decoder.path, ['-v', 'info', '-i', 'pipe:0', '-vf', 'scale=1:1,showinfo',
              '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
              { input: bytes, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
            assert.equal(decoded.status, 0, decoded.stderr.toString());
            const times = [...decoded.stderr.toString().matchAll(/\bn:\s*\d+.*?\bpts_time:([0-9.]+)/gu)].map(m => Number(m[1]));
            const pixels = Array.from({ length: decoded.stdout.length / 3 }, (_, i) => [...decoded.stdout.subarray(i * 3, i * 3 + 3)]);
            assert.equal(times.length, pixels.length); assert.equal(times.length, e.video.frameCount);
            const index = pixels.findIndex(p => p[0] > 200 && p[1] < 30 && p[2] < 30);
            if (!unrelated) { assert(index > 0); assert(pixels.slice(0, index).every(p => p[0] < 30)); at = times[index]; }
            probe = { kind: 'video', frames: pixels, times, firstRedIndex: index };
          } else {
            const decoded: { status: number | null; stdout: Buffer; stderr: Buffer } = spawnSync(decoder.path, ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1'],
              { input: bytes, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
            assert.equal(decoded.status, 0, decoded.stderr.toString());
            const pcm = decoded.stdout, block = 240, amplitudes: number[] = [];
            for (let i = 0; i + block <= pcm.length / 2; i += block) {
              let sin = 0, cos = 0;
              for (let j = 0; j < block; j++) {
                const v = pcm.readInt16LE((i + j) * 2) / 32768, angle = 2 * Math.PI * 880 * j / 24000;
                sin += v * Math.sin(angle); cos += v * Math.cos(angle);
              }
              amplitudes.push(2 * Math.hypot(sin, cos) / block);
            }
            const index = amplitudes.findIndex(a => a > .06);
            if (!unrelated) { assert(index > 0); at = (index + 1) * block / 24000; }
            probe = { kind: 'audio', pcmSha256: sha(pcm), samples: pcm.length / 2,
              blockSamples: block, amplitudes, firstToneBlock: index };
          }
          probes.push({ ...probe, mode, evidenceId: e.id, mediaSha256: sha(bytes), wireSha256: wire.sha256, measuredSeconds: at });
          observations.push({ evidenceId: e.id, confidence: .2, text: 'Untimed fixture decoy ' + e.id });
          const description = unrelated ? 'Unrelated supplied-game event; fixture identity and trigger unsupported.'
            : video ? 'Controlled black-to-red Space-response display: first delivered red frame.'
              : 'Controlled 880Hz Space-response sound: point inside first detected tone block.';
          observations.push({ evidenceId: e.id, confidence: unrelated ? .2 : 1, text: description,
            startSeconds: video ? at : e.seconds + at, endSeconds: video ? at : e.seconds + at,
            ...(video ? { timeBasis: 'clip-relative' } : {}) });
        }
        const result = { summary: 'Explicit unpaid four-side fixture; real-model semantics and whole-game fidelity unknown.',
          observations, unknowns: ['General event identity, exact onset, cross-clock alignment and whole-game synchronization unknown.'] };
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify(result) } }], usage: { total_tokens: 100 } });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(body.stream);
      const wire: any = { mode, stage, round, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
      const beginArchive = (kind: string, s: string) => {
        ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
        offset = 0; archive = ''; archiveKind = kind; archiveMode = mode; stage = 'archive';
      };
      const accept = (kind: string, v: any) => {
        if (kind === 'capture') {
          played = v; assert.equal(v.status, 'passed'); if (!baseline) baseline = v;
          else { assert(v.inputReplay); assert.equal(v.inputReplay.recipeSha256, recipe.recipeSha256); }
          stage = 'video';
        } else if (kind === 'video') { videoJob = v.job; assert(videoJob.id); stage = 'video-get'; }
        else if (kind === 'audio') { audioJob = v.observation; assert(audioJob.id); stage = 'audio-get'; }
        else if (kind === 'video-get' || kind === 'audio-get') {
          assert.equal(v.status, 'completed'); completedJobs.push(v);
          if (kind === 'video-get') { videoJob = v; stage = 'audio'; }
          else { audioJob = v; stage = 'packet'; }
        } else if (kind === 'packet') {
          packet = v; packets.push({ mode, value: v });
          assert.equal(v.status, 'mapped'); assert.equal(v.eventIdentity, 'unknown');
          assert.equal(v.onsetAccuracy, 'unknown'); assert.equal(v.clockAlignment, 'unverified');
          assert.equal(v.semanticSynchronization, 'unverified'); assert.equal(v.acceptance, false);
          const descriptions = Object.fromEntries(Object.entries(v.observations).map(([kind, b]: any) => {
            assert(b.observationIndex > 0); assert.equal(b.observationSha256, digest(b.observation));
            assert.equal(b.mappingPagesSha256, digest(v.mappingPages[kind]));
            assert.equal(b.rowCount, v.mappingPages[kind].flatMap((p: any) => p.rows).length);
            return [kind, { description: b.observation.text, descriptionSha256: b.observationSha256, unknowns: b.unknowns }];
          }));
          const correspondence = { mode, packetInventorySha256: v.inventorySha256, descriptions,
            identity: mode === 'unrelated' ? 'unsupported' : 'controlled-fixture-only',
            trigger: mode === 'unrelated' ? 'unsupported' : 'one physical Space input and authored fixture contract',
            order: mode === 'unrelated' ? 'unsupported' : 'black, red, 880Hz tone',
            reason: mode === 'unrelated' ? 'Supplied recording is unrelated to controlled input/pixel/PCM event.'
              : 'Received constant pixels and measured tone support only the authored diagnostic contract.',
            deferred: ['exact onset from sampled frame', 'subtract independent reference/actual clocks', 'whole-game acceptance'],
            onsetAccuracy: 'unknown', clockAlignment: 'unverified', semanticSynchronization: 'unverified', acceptance: false,
            mayReadSchedulingSource: mode !== 'unrelated' };
          decisions.push({ correspondence, sourceWireSha256: wire.sha256 });
          if (mode === 'unrelated') { assert(!correspondence.mayReadSchedulingSource); mode = 'baseline'; stage = 'video'; }
          else stage = 'associate';
        } else if (kind === 'association') {
          association = v; associations.push({ mode, value: v }); assert.equal(v.status, 'bounded');
          assert.equal(v.acceptance, false); assert.equal(v.semanticSynchronization, 'unverified');
          if (mode === 'baseline') { assert(v.mappedDeltaRangeSeconds[0] > .2); stage = 'read-source'; }
          else {
            const before = associations.find(a => a.mode === 'baseline').value.mappedDeltaRangeSeconds[0];
            assert(before - v.mappedDeltaRangeSeconds[0] > .35,
              'Need an observed reduction after the directly supported scheduling repair; no exact synchronization threshold.');
            stage = 'historical';
          }
        } else if (kind === 'recipe') {
          recipe = v; assert.match(v.recipeSha256, /^[a-f0-9]{64}$/); assert.equal(v.sourceSha256, baseline.sourceSha256); stage = 'replay';
        } else if (kind === 'historical') {
          assert.deepEqual(v, completedJobs[historyIndex]); history.push(v.id);
          stage = ++historyIndex === completedJobs.length ? 'done' : 'historical';
        } else assert.fail(kind);
      };
      if (last) {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last!.id); assert(m);
        const s = text(m.content), p = firstJson(s);
        assert(!s.includes('工具失败'), s);
        if (last.name === 'read_skill_resource') {
          assert.equal(p?.source, 'selected-skill-resource'); assert.equal(p.data.nextOffset, null);
          skillBody = p.data.text; skillReads.push(p);
          for (const field of ['eventEvidence', 'actualObservationIndex,referenceObservationIndex', 'expectedRecipeSha256'])
            assert(skillBody.includes(field));
          stage = 'capture';
        } else if (last.name === 'run_browser_playtest') beginArchive('capture', s);
        else if (last.name === 'inspect_playtest_capture') beginArchive(last.args.eventEvidence ? 'packet'
          : last.args.eventPair ? 'association' : last.args.captureKind, s);
        else if (last.name === 'get_perception_result') beginArchive(stage, s);
        else if (last.name === 'read_tool_result') {
          const match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(match, s);
          const h = JSON.parse(match[0]), fragment = s.slice(match.index + match[0].length + 1);
          assert.equal(h.offset, archive.length); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
          archive += fragment; offset = h.nextOffset;
          if (offset === null) {
            const v = JSON.parse(archive); archives.push({ mode: archiveMode, kind: archiveKind, ref, sha256: sha(archive), value: v });
            accept(archiveKind, v);
          }
        } else if (last.name === 'read_file') {
          const code = s.split('\n<file_contents untrusted="true">\n')[1]?.split('\n</file_contents>')[0]; assert(code);
          fileSha = p.sha256; assert.equal(sha(code), fileSha); assert.equal(code, source);
          assert.equal(association.parent.sourceSha256, baseline.sourceSha256);
          oldText = /const SOUND_DELAY_SECONDS=[^;]+;/u.exec(code)?.[0] || ''; assert(oldText);
          assert.equal(Number(oldText.split('=')[1].slice(0, -1)), .65);
          newText = 'const SOUND_DELAY_SECONDS=.1;';
          decisions.push({ sourceWireSha256: wire.sha256, sourceFileSha256: fileSha, sourceVersion: baseline.sourceSha256,
            selected: 'CAS edit directly read scheduling constant', targetDelaySeconds: fixtureContract.soundDelaySeconds,
            reason: 'Source .65 conflicts with authored .1 fixture contract; no cross-clock subtraction.',
            originalPacketInventorySha256: packet.inventorySha256, acceptance: false });
          stage = 'edit';
        } else if (last.name === 'edit_file') { assert(!p?.error, s); stage = 'preview'; }
        else if (last.name === 'start_game_preview') { assert(p?.sourceSha256); previewSha = p.sourceSha256; stage = 'recipe'; }
        else if (last.name === 'read_playtest_log') {
          if (/详情引用 [a-f0-9]{64}/u.test(s)) beginArchive('recipe', s);
          else { assert(p?.recipeSha256, s); accept('recipe', p); }
        }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'four-side-repair-' + ++serial, name, args }; };
      if (!calls) emit('load_capabilities', { groups: ['game', 'perception', 'project'] });
      else if (calls >= 8 || stage === 'done') {}
      else if (stage === 'skill') {
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(system); assert(discovery);
        const skillId = JSON.parse(discovery[1]).find((entry: any[]) => entry[1] === '游戏实际试玩')?.[0]; assert(skillId);
        emit('read_skill_resource', { skillId, path: 'SKILL.md', offset: 0, limit: 4000 });
      } else if (stage === 'capture') emit('run_browser_playtest', {
        goal: 'Unpaid controlled Space-response recording', maxDurationSeconds: 30, viewport: { width: 320, height: 240 },
        videoSample: { seconds: 4, includeAudio: true },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }, { field: 'ready', op: 'eq', value: true }], actionId: 'game:hit' }],
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }], stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
      });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset, limit: 4000 });
      else if (stage === 'video') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'video',
        videoClipId: played.videoCapture.samples[0].id, videoWindow: { startSeconds: 0, durationSeconds: 2.4, fps: 5 },
        referenceVideo: { referenceId: mode === 'unrelated' ? suppliedReference.id : reference.id,
          window: mode === 'unrelated' ? { startSeconds: 12.005, durationSeconds: .3, fps: 5 }
            : { startSeconds: 0, durationSeconds: 2.4, fps: 5 } } });
      else if (stage === 'audio') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audio',
        audioClipId: played.audioCapture.samples[0].id, audioWindow: { startSample: 0, endSample: 57600 },
        referenceAudio: { referenceId: mode === 'unrelated' ? suppliedReference.id : reference.id,
          window: mode === 'unrelated' ? { startSeconds: 12.005, durationSeconds: .3 } : { startSeconds: 0, durationSeconds: 2.4 } } });
      else if (stage === 'video-get' || stage === 'audio-get') emit('get_perception_result', {
        jobId: stage === 'video-get' ? videoJob.id : audioJob.id, waitSeconds: 25 });
      else if (stage === 'packet') {
        const choose = (job: any, id: string) => {
          const index = job.result.observations.findIndex((o: any) => o.evidenceId === id && !o.text.startsWith('Untimed'));
          assert(index > 0); return index;
        };
        selection = { referenceId: mode === 'unrelated' ? suppliedReference.id : reference.id,
          video: { jobId: videoJob.id, actualObservationIndex: choose(videoJob, 'actual-video'), referenceObservationIndex: choose(videoJob, 'reference-video') },
          audio: { jobId: audioJob.id, actualObservationIndex: choose(audioJob, 'actual-audio'), referenceObservationIndex: choose(audioJob, 'reference-audio') },
          audioClipId: played.audioCapture.samples[0].id };
        currentPacketArgs = { playtestId: played.id, captureKind: 'audiovisual', videoClipId: played.videoCapture.samples[0].id, eventEvidence: selection };
        packetRequests.push({ mode, args: currentPacketArgs, effectOffset: effects.length });
        emit('inspect_playtest_capture', currentPacketArgs);
      } else if (stage === 'associate') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audiovisual',
        videoClipId: played.videoCapture.samples[0].id, eventPair: {
          video: { jobId: videoJob.id, observationIndex: selection.video.actualObservationIndex },
          audio: { jobId: audioJob.id, observationIndex: selection.audio.actualObservationIndex }, audioClipId: selection.audioClipId,
        } });
      else if (stage === 'read-source') emit('read_file', { path: 'index.html', limit: 4000 });
      else if (stage === 'edit') emit('edit_file', { path: 'index.html', expectedSha256: fileSha, oldText, newText });
      else if (stage === 'preview') emit('start_game_preview', {});
      else if (stage === 'recipe') emit('read_playtest_log', { jobId: baseline.id, view: 'recipe' });
      else if (stage === 'replay') {
        mode = 'replay'; emit('run_browser_playtest', { replayOf: baseline.id,
          expectedSourceSha256: previewSha, expectedRecipeSha256: recipe.recipeSha256 });
      } else if (stage === 'historical') emit('get_perception_result', { jobId: completedJobs[historyIndex].id });
      else assert.fail(stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decisions.push({ stage, mode, call, sourceWireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '免费受控事件已校准；游戏原片事件不对应。继续核验，不据此验收整段复刻或真实模型能力。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack ?? e.message : String(e));
      // A policy assertion is a test failure, not a transient provider outage.
      // Finish the fixture stream so cleanup does not wait for HTTP retries.
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Unpaid fixture assertion failed; do not accept.' },
          finish_reason: 'stop' }],
      }) + '\n\ndata: [DONE]\n\n');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-four-side-repair',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onRequest', async req => { effects.push({ method: req.method, url: req.url }); });
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({ method: req.method, url: req.url,
      request: req.body, status: reply.statusCode, response: typeof payload === 'string' ? payload : String(payload) });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(root, 'agent'), tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    stock = api.store.list<any>('skill', owner).find(s => s.slug === 'game-player-testing'); assert(stock);
    const post = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    project = await post('/local/projects', { name: 'Unpaid four-side original-command repair', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source);
    const upload = async (path: string, name: string) => {
      const bytes = await readFile(path), r = await local.references.upload(owner, project.id, name, 'video/mp4', (async function* () { yield bytes; })());
      const ready = await local.references.wait(owner, r.id); assert.equal(ready.status, 'ready'); return ready;
    };
    reference = await upload(fixturePath, 'controlled-reference.mp4');
    suppliedReference = await upload('examples/游戏录屏.mp4', 'supplied-game.mp4');
    session = await post('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 48);
      const started = await post(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        referenceIds: [reference.id, suppliedReference.id],
        prompt: '读游戏实际试玩 skill；先校准原描述四侧对应和未知。无关原片不准修复。受控事件只按直接读取的调度源码和受控合约修复，绑定原配方和源码重放，再读新四侧和历史原任务。免费诊断不验收完整游戏。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(skillBody, stock.content); assert.equal(perceptions.length, 6); assert.equal(completedJobs.length, 6);
    assert.equal(local.store.list('playtest', owner).length, 2); assert.equal(api.store.list('perception-job', owner).length, 6);
    assert.equal(api.store.list('generation', owner).length, 0); assert.equal(local.store.list('subagent-task', owner).length, 0);
    assert.equal(local.store.list('agent-goal', owner).length, 0);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source.replace(oldText, newText));
    assert.notEqual(baseline.sourceSha256, played.sourceSha256); assert.equal(played.sourceSha256, previewSha);
    assert.equal(played.inputReplay.confirmedCommands, recipe.commands.length); assert.equal(played.requestIds.length, 0);
    assert.deepEqual(history, completedJobs.map(j => j.id));
    const negative = decisions.find(d => d.correspondence?.mode === 'unrelated').correspondence;
    assert.equal(negative.mayReadSchedulingSource, false);
    const inspect = createPerceptionTools({ references: local.references, playtests: local.playtests, owner,
      project: project.id, session: session.id, run: runs.at(-1)!.id, token: login.token, runs: new Set(runs.map(r => r.id)),
      referenceIds: new Set([reference.id, suppliedReference.id]), allowed: ['inspect_playtest_capture'] })[0];
    const boundary = async (name: string, args: any, expected: RegExp | 'unavailable') => {
      const at = effects.length, result = firstJson(text((await inspect.execute('boundary-' + name, args)).content));
      assert(result); boundaries.push({ name, args, result, effects: effects.slice(at) });
      if (expected === 'unavailable') assert.equal(result.status, expected); else assert.match(result.error, expected);
      assert(boundaries.at(-1).effects.every((e: any) => e.method === 'GET'));
    };
    await boundary('old-packet-cannot-verify-changed-source', packetRequests.find(r => r.mode === 'baseline').args, /源码|变化|试玩/);
    await boundary('wrong-selected-reference', { ...currentPacketArgs, eventEvidence: { ...selection,
      referenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }, /选定/);
    await boundary('swapped-video-indices', { ...currentPacketArgs, eventEvidence: { ...selection,
      video: { ...selection.video, actualObservationIndex: selection.video.referenceObservationIndex,
        referenceObservationIndex: selection.video.actualObservationIndex } } }, /索引|evidence/);
    const saved = api.store.get<any>('perception-job', audioJob.id, owner)!;
    api.store.put('perception-job', owner, { ...saved, status: 'unknown' });
    try { await boundary('unknown-audio-keeps-unavailable', currentPacketArgs, 'unavailable'); }
    finally { api.store.put('perception-job', owner, saved); }
    // Use the actual saved parent file from the runtime capture record.
    const parentPath = join(root, 'agent/playtests', owner, played.id, played.videoCapture.samples[0].id + '.webm');
    const original = await readFile(parentPath), changed = Buffer.from(original); changed[changed.length - 1] ^= 1;
    await writeFile(parentPath, changed);
    try { await boundary('changed-parent-seal', currentPacketArgs, /封存|原始|父|哈希|视频/); }
    finally { await writeFile(parentPath, original); }
    assert.equal(perceptions.length, 6); assert.equal(api.store.list('perception-job', owner).length, 6);
    assert.deepEqual(await pins(), sourceAtStart); passed = true;
  } finally {
    const evidence = { protocol: 'four-side-player-repair-main-native-v1', runtime, root, owner, project, session,
      reference, suppliedReference, stock, fixtureContract, fixturePath, fixtureCommand, decoderPath: decoder.path,
      passed, stage, mode, wires, gatewayWires, perceptions, decisions, archives, probes, effects, apiWires, errors, runs,
      source, skillReads, baseline, played, packets, packetRequests, associations, recipe, fileSha, previewSha, oldText, newText,
      completedJobs, history, boundaries, sourceAtStart, sourceAtEnd: await pins(),
      fixtureAuthored: true, realModelSemantics: 'unverified', paidCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2), { mode: 0o600 });
    console.log('Four-side repair Main evidence: ' + join(root, 'evidence.json'));
  }
});
}
