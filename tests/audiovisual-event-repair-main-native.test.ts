import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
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
state:{inputs,ready:t-started>600,finished:!!inputs&&t-pressedAt>1600},
actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;
const monitored = ['packages/shared/game-development-skills.ts', 'apps/api/server.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/audiovisual-event-offset.ts', 'apps/agent/playtests.ts', 'apps/desktop/playtest-worker.cjs',
  'dist/runtime/file-worker.cjs', 'tests/audiovisual-event-repair-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
function firstJson(s: string): any {
  for (const line of s.split('\n')) { try { return JSON.parse(line); } catch {} }
}
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m); return text(m.content);
}
type Call = { id: string; name: string; args: any };

// This is an explicit unpaid scripted policy. It measures received pixels and
// PCM; it does not emulate or prove a real model's semantic/timing accuracy.
test('installed player guidance drives original event selection, source repair and real input replay', {
  skip: process.platform !== 'darwin', timeout: 480000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-av-event-repair-')), before = await sources();
  const decoder = await detectFfmpeg(); assert(decoder);
  const decode = (bytes: Buffer, args: string[]) => {
    const r = spawnSync(decoder.path, ['-v', 'error', '-i', 'pipe:0', ...args, 'pipe:1'],
      { input: bytes, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString()); return r.stdout;
  };
  const wires: any[] = [], perceptions: any[] = [], decisions: any[] = [], archives: any[] = [];
  const probes: any[] = [], skillReads: any[] = [], errors: string[] = [], runs: Run[] = [], apiWires: any[] = [];
  let stage = 'skill', round = 0, calls = 0, serial = 0, last: Call | undefined, passed = false, skillId = '';
  let skillBody = '', ref = '', offset: number | null = 0, archive = '', archiveKind = '';
  let played: any, videoJob: any, audioJob: any, report: any, baseline: any, association: any, finalAssociation: any;
  let videoIndex = -1, audioIndex = -1, fileSha = '', previewSha = '', oldText = '', newText = '';
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const prompt = parts.find((p: any) => p.type === 'text' && p.text.includes('"evidence"'));
      if (prompt) {
        const context = JSON.parse(prompt.text), e = context.evidence[0];
        assert.equal(context.evidence.length, 1);
        const wire: any = { body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; perceptions.push(wire);
        const video = parts.find((p: any) => p.type === 'video_url');
        let observation: any, probe: any;
        if (video) {
          const data = Buffer.from(video.video_url.url.split(',')[1], 'base64');
          const decoded = spawnSync(decoder.path, ['-v', 'info', '-i', 'pipe:0', '-vf', 'scale=1:1,showinfo',
            '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
            { input: data, timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
          assert.equal(decoded.status, 0, decoded.stderr.toString());
          const pixels = decoded.stdout;
          const times = [...decoded.stderr.toString().matchAll(/\bn:\s*\d+.*?\bpts_time:([0-9.]+)/gu)].map(m => Number(m[1]));
          const frames = Array.from({ length: pixels.length / 3 }, (_, i) => [...pixels.subarray(i * 3, i * 3 + 3)]);
          assert.equal(times.length, frames.length); assert.equal(frames.length, e.video.frameCount);
          const index = frames.findIndex(p => p[0] > 200 && p[1] < 30 && p[2] < 30);
          assert(index > 0 && frames.slice(0, index).every(p => p[0] < 30), 'Need actual black-to-red delivered pixels');
          const t = times[index];
          observation = { evidenceId: e.id, text: 'Fixture red Space-response display: first delivered red frame.',
            confidence: 1, startSeconds: t, endSeconds: t, timeBasis: 'clip-relative' };
          probe = { kind: 'video', sha256: sha(data), frames, times, firstRedIndex: index, deliveredSeconds: t };
        } else {
          const a = parts.find((p: any) => p.type === 'input_audio'); assert(a);
          const data = Buffer.from(a.input_audio.data, 'base64');
          const pcm = decode(data, ['-ac', '1', '-ar', '24000', '-f', 's16le']);
          const block = 240, amplitudes: number[] = [];
          for (let i = 0; i + block <= pcm.length / 2; i += block) {
            let sin = 0, cos = 0;
            for (let j = 0; j < block; j++) {
              const v = pcm.readInt16LE((i + j) * 2) / 32768, angle = 2 * Math.PI * 880 * j / 24000;
              sin += v * Math.sin(angle); cos += v * Math.cos(angle);
            }
            amplitudes.push(2 * Math.hypot(sin, cos) / block);
          }
          const index = amplitudes.findIndex(a => a > .06); assert(index > 0);
          const at = (index + 1) * block; // a point within the detected tone block, not exact onset
          observation = { evidenceId: e.id, text: 'Fixture 880Hz Space-response sound: point inside first detected tone block.',
            confidence: 1, startSeconds: e.seconds + at / 24000, endSeconds: e.seconds + at / 24000 };
          probe = { kind: 'audio', sha256: sha(data), pcmSha256: sha(pcm), frames: pcm.length / 2,
            blockSamples: block, amplitudes, firstToneBlock: index, modelSample: at };
        }
        probes.push({ ...probe, wireSha256: wire.sha256 });
        const result = { summary: 'Explicit unpaid independent pixel/tone fixture, not semantic model judgment.',
          observations: [observation], unknowns: ['Model timing accuracy, general event identity and full-game synchronization unknown.'] };
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify(result) } }], usage: { total_tokens: 100 } });
        wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(body.stream);
      const wire: any = { stage, round, body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
      const beginArchive = (kind: string, s: string) => {
        ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
        offset = 0; archive = ''; archiveKind = kind; stage = 'archive';
      };
      if (last) {
        const s = toolText(body, last.id), p = firstJson(s);
        if (last.name === 'read_skill_resource') {
          assert.equal(p?.source, 'selected-skill-resource'); assert.equal(p.data.nextOffset, null);
          assert.equal(p.data.sha256, p.version); skillBody = p.data.text; skillReads.push(p); stage = 'capture';
        } else if (last.name === 'run_browser_playtest') beginArchive('capture', s);
        else if (last.name === 'inspect_playtest_capture' && !last.args.eventPair)
          beginArchive(last.args.captureKind, s);
        else if (last.name === 'get_perception_result') beginArchive(stage, s);
        else if (last.name === 'inspect_playtest_capture' && last.args.eventPair) {
          assert.equal(p?.version, 'audiovisual-event-offset-v1', s); assert.equal(p.status, 'bounded');
          assert.equal(p.acceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
          report = p; beginArchive('association', s);
        } else if (last.name === 'read_tool_result') {
          const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m, s);
          const h = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
          assert.equal(h.offset, archive.length); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
          archive += fragment; offset = h.nextOffset;
          if (offset === null) {
            const value = JSON.parse(archive); archives.push({ kind: archiveKind, ref, sha256: sha(archive), value });
            if (archiveKind === 'capture') {
              played = value; assert.equal(played.status, 'passed'); if (!baseline) baseline = played; stage = 'video';
            } else if (archiveKind === 'video') { videoJob = value.job; assert(videoJob.id); stage = 'video-get'; }
            else if (archiveKind === 'audio') { audioJob = value.observation; assert(audioJob.id); stage = 'audio-get'; }
            else if (archiveKind === 'association') {
              assert.equal(value.status, 'bounded'); assert(value.mappingPages.video.length && value.mappingPages.audio.length);
              assert.equal(value.video.observationSha256, report.video.observationSha256);
              assert.equal(value.audio.observationSha256, report.audio.observationSha256);
              assert.match(value.video.observation.text, /red Space-response/);
              assert.match(value.audio.observation.text, /880Hz Space-response/);
              assert.equal(value.audio.hasPtsGap, false); assert.equal(value.audio.hasPtsOverlap, false);
              if (!association) {
                association = value; assert(value.mappedDeltaRangeSeconds[0] > .2); stage = 'read-source';
              } else { finalAssociation = value; stage = 'historical'; }
            } else if (archiveKind === 'historical') {
              assert.equal(value.id, association.audio.jobId);
              assert.equal(sha(JSON.stringify(value.result.observations[audioIndex])), association.audio.observationSha256);
              stage = 'done';
            } else {
              assert.equal(value.status, 'completed'); const isVideo = archiveKind === 'video-get';
              const index = value.result.observations.findIndex((o: any) => o.evidenceId === (isVideo ? 'actual-video' : 'actual-audio'));
              assert(index >= 0);
              if (isVideo) { videoJob = value; videoIndex = index; stage = 'audio'; }
              else { audioJob = value; audioIndex = index;
                assert.match(skillBody, /eventPair/, 'Installed stock has no original event-pair workflow');
                stage = 'associate';
              }
            }
          }
        } else if (last.name === 'read_file') {
          const code = s.split('\n<file_contents untrusted="true">\n')[1]?.split('\n</file_contents>')[0]; assert(code);
          fileSha = p.sha256; assert.equal(sha(code), fileSha);
          assert.equal(association.parent.sourceSha256, baseline.sourceSha256);
          oldText = /const SOUND_DELAY_SECONDS=[^;]+;/u.exec(code)?.[0] || ''; assert(oldText);
          assert(Number(oldText.split('=')[1].slice(0, -1)) > .2);
          newText = 'const SOUND_DELAY_SECONDS=0;'; stage = 'edit';
        } else if (last.name === 'edit_file') { assert(!p?.error); stage = 'preview'; }
        else if (last.name === 'start_game_preview') { assert(p?.sourceSha256); previewSha = p.sourceSha256; stage = 'replay'; }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'wire-av-repair-' + ++serial, name, args }; };
      if (!calls) emit('load_capabilities', { groups: ['game', 'perception', 'project'] });
      else if (calls >= 8 || stage === 'done') {}
      else if (stage === 'skill') {
        const available = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        const discovery = /<available_skills[^>]*>\n([\s\S]*?)\n<\/available_skills>/u.exec(available); assert(discovery);
        skillId = JSON.parse(discovery[1]).find((entry: any[]) => entry[1] === '游戏实际试玩')?.[0] || ''; assert(skillId);
        emit('read_skill_resource', { skillId, path: 'SKILL.md', offset: 0, limit: 4000 });
      } else if (stage === 'capture') emit('run_browser_playtest', {
        goal: 'Capture one Space response for independently measured visual and audio timing',
        maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, videoSample: { seconds: 4, includeAudio: true },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }, { field: 'ready', op: 'eq', value: true }], actionId: 'game:hit' }],
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }], stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
      });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset, limit: 4000 });
      else if (stage === 'video') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'video',
        videoClipId: played.videoCapture.samples[0].id, videoWindow: { startSeconds: 0, durationSeconds: 2, fps: 5 } });
      else if (stage === 'audio') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audio',
        audioClipId: played.audioCapture.samples[0].id, audioWindow: { startSample: 0, endSample: 48000 } });
      else if (stage.endsWith('-get')) emit('get_perception_result', { jobId: stage === 'video-get' ? videoJob.id : audioJob.id, waitSeconds: 25 });
      else if (stage === 'associate') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audiovisual',
        videoClipId: played.videoCapture.samples[0].id, eventPair: {
          video: { jobId: videoJob.id, observationIndex: videoIndex },
          audio: { jobId: audioJob.id, observationIndex: audioIndex }, audioClipId: played.audioCapture.samples[0].id,
        } });
      else if (stage === 'read-source') emit('read_file', { path: 'index.html', limit: 4000 });
      else if (stage === 'edit') emit('edit_file', { path: 'index.html', expectedSha256: fileSha, oldText, newText });
      else if (stage === 'preview') emit('start_game_preview', {});
      else if (stage === 'replay') emit('run_browser_playtest', { replayOf: baseline.id, expectedSourceSha256: previewSha });
      else if (stage === 'historical') emit('get_perception_result', { jobId: association.audio.jobId });
      else assert.fail(stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decisions.push({ stage, call, sourceWireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '原事件关联用于当前源码修复与原输入复验；免费协议不证明真实模型或完整游戏同步。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); res.writeHead(500).end('Explicit unpaid event repair fixture failed'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-event-repair',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({ method: req.method, url: req.url,
      request: req.body, status: reply.statusCode, response: typeof payload === 'string' ? payload : String(payload) });
    return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: root, tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  let owner = '', project: any, session: any;
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'writer', 'playtest', 'perception']) await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    project = await call('/local/projects', { name: 'Unpaid original event scheduling repair', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source); session = await call('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 16);
      const started = await call(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '以游戏实际试玩 skill 检查一次 Space 后画面和音效响应，独立观察原视频与声音；按原描述和源码核实调度，修复后重放原输入，再独立验证声画。只核验免费诊断，不验收完整游戏。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(perceptions.length, 4); assert.equal(local.store.list('playtest', owner).length, 2);
    assert.equal(api.store.list('perception-job', owner).length, 4); assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source.replace(oldText, newText));
    assert.notEqual(association.parent.sourceSha256, finalAssociation.parent.sourceSha256);
    assert(finalAssociation.mappedDeltaRangeSeconds[0] < .12 && finalAssociation.mappedDeltaRangeSeconds[0] > -.25);
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'audiovisual-event-repair-main-native-v1', root, ownerId: owner, project, session,
      passed, stage, wires, gatewayWires, perceptions, decisions, archives, errors, runs, source, skillReads,
      baseline, played, association, finalAssociation, videoJob, audioJob, probes, apiWires, fileSha, previewSha, oldText, newText,
      sourceAtStart: before, sourceAtEnd: await sources(), decoder: { path: decoder.path, sha256: sha(await readFile(decoder.path)) },
      paidCalls: 0, semanticSynchronization: 'unverified', realModelAutonomy: false, fullGoalComplete: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done())); await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Audiovisual event repair Main evidence: ' + join(root, 'evidence.json'));
  }
});
