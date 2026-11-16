import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const monitored = ['apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts',
  'apps/agent/tool-context.ts', 'apps/agent/playtests.ts', 'apps/agent/video-observation-times.ts',
  'apps/agent/playtest-audio-observation-times.ts', 'dist/runtime/file-worker.cjs',
  'tests/audiovisual-event-offset-main-native.test.ts', 'apps/agent/audiovisual-event-offset.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0,pressedAt=0;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),bg=ac.createOscillator(),gain=ac.createGain();
gain.gain.value=.03;bg.frequency.value=440;bg.connect(gain).connect(ac.destination);bg.start();ac.resume();
addEventListener('keydown',e=>{if(e.code!=='Space'||e.repeat||inputs)return;inputs++;pressedAt=performance.now();
const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+.35;o.frequency.value=880;
g.gain.setValueAtTime(0,ac.currentTime);g.gain.setValueAtTime(.2,t);g.gain.setValueAtTime(0,t+.3);
o.connect(g).connect(ac.destination);o.start(t);o.stop(t+.31)});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{inputs,finished:!!inputs&&t-pressedAt>1200},actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;
type Call = { id: string; name: string; args: any };
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m);
  return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
}
function firstJson(s: string) {
  for (const line of s.split('\n')) { try { return JSON.parse(line); } catch {} }
}

// Scripted loopback Main chooses only from original HTTP replies. Native
// recording and input are real; perception times are explicit unpaid fixtures.
test('ordinary Main associates original audiovisual observation times without another model submission', {
  skip: process.platform !== 'darwin', timeout: 240000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-av-event-main-')), before = await sources();
  const wires: any[] = [], perceptions: any[] = [], decisions: any[] = [], archives: any[] = [], errors: string[] = [], runs: Run[] = [];
  let stage = 'capture', round = 0, calls = 0, serial = 0, last: Call | undefined, passed = false;
  let ref = '', offset: number | null = 0, archive = '', archiveKind = '', played: any, videoJob: any, audioJob: any, report: any;
  let videoIndex = -1, audioIndex = -1;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const prompt = parts.find((p: any) => p.type === 'text' && p.text.includes('"evidence"'));
      if (prompt) {
        const context = JSON.parse(prompt.text), wire: any = { body: raw, sha256: sha(raw) }; perceptions.push(wire);
        const video = parts.some((p: any) => p.type === 'video_url');
        const result = { summary: 'Explicit unpaid timing fixture; no semantic event correspondence.',
          observations: context.evidence.map((e: any) => ({ evidenceId: e.id, confidence: .5,
            text: video ? 'Fixture visible interval' : 'Fixture heard interval',
            startSeconds: video ? 0 : e.seconds + .1,
            endSeconds: video ? Math.min(.2, e.durationSeconds) : e.seconds + Math.min(.3, e.durationSeconds),
            ...(video ? { timeBasis: 'clip-relative' } : {}),
          })), unknowns: ['Event identity, model timing accuracy and full-game fidelity unknown.'] };
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify(result) } }], usage: { total_tokens: 100 } });
        wire.reply = { body: reply, sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(body.stream); const wire: any = { stage, round, body: raw, sha256: sha(raw) }; wires.push(wire);
      if (last) {
        const s = toolText(body, last.id), p = firstJson(s);
        if (last.name === 'run_browser_playtest' || last.name === 'inspect_playtest_capture' && ['video', 'audio'].includes(last.args.captureKind) ||
          last.name === 'get_perception_result') {
          ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
          offset = 0; archive = ''; archiveKind = last.name === 'run_browser_playtest' ? 'capture'
            : last.name === 'get_perception_result' ? stage : last.args.captureKind;
          stage = 'archive';
        } else if (last.name === 'read_tool_result') {
          const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m, s);
          const h = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
          assert.equal(h.offset, archive.length); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
          archive += fragment; offset = h.nextOffset;
          if (offset === null) {
            const value = JSON.parse(archive); archives.push({ kind: archiveKind, ref, sha256: sha(archive), value });
            if (archiveKind === 'capture') { played = value; assert.equal(played.status, 'passed'); stage = 'video'; }
            else if (archiveKind === 'video') { videoJob = value.job; assert(videoJob.id); stage = 'video-get'; }
            else if (archiveKind === 'audio') { audioJob = value.observation; assert(audioJob.id); stage = 'audio-get'; }
            else if (archiveKind === 'association') {
              assert.equal(value.status, 'bounded'); assert(value.mappingPages.video.length && value.mappingPages.audio.length);
              assert.equal(value.video.observationSha256, report.video.observationSha256);
              assert.equal(value.audio.observationSha256, report.audio.observationSha256); stage = 'done';
            } else {
              assert.equal(value.status, 'completed'); const isVideo = archiveKind === 'video-get';
              const index = value.result.observations.findIndex((o: any) => o.evidenceId === (isVideo ? 'actual-video' : 'actual-audio'));
              assert(index >= 0);
              if (isVideo) { videoJob = value; videoIndex = index; stage = 'audio'; }
              else { audioJob = value; audioIndex = index; stage = 'associate'; }
            }
          }
        } else if (last.name === 'inspect_playtest_capture' && last.args.eventPair) {
          assert(!s.includes('工具失败'), 'Direct event association rejected: ' + s);
          report = p; assert.equal(report?.version, 'audiovisual-event-offset-v1', s);
          assert.equal(report.status, 'bounded'); assert.equal(report.acceptance, false);
          assert.equal(report.semanticSynchronization, 'unverified'); assert(report.mappedDeltaRangeSeconds);
          decisions.push({ associationConsumed: report, sourceWireSha256: wire.sha256 });
          ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
          offset = 0; archive = ''; archiveKind = 'association'; stage = 'archive';
        }
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => { call = { id: 'wire-av-event-' + ++serial, name, args }; };
      if (!calls) emit('load_capabilities', { groups: ['game', 'perception'] });
      else if (calls >= 7 || stage === 'done') {}
      else if (stage === 'capture') emit('run_browser_playtest', { goal: 'Record one actual input and joint audiovisual parent',
        maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, videoSample: { seconds: 4, includeAudio: true },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'game:hit' }],
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }], stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] } });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset, limit: 4000 });
      else if (stage === 'video') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'video',
        videoClipId: played.videoCapture.samples[0].id, videoWindow: { startSeconds: .1, durationSeconds: .5, fps: 5 } });
      else if (stage === 'audio') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audio',
        audioClipId: played.audioCapture.samples[0].id, audioWindow: { startSample: 0, endSample: 12000 } });
      else if (stage.endsWith('-get')) emit('get_perception_result', { jobId: stage === 'video-get' ? videoJob.id : audioJob.id, waitSeconds: 25 });
      else if (stage === 'associate') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audiovisual',
        videoClipId: played.videoCapture.samples[0].id, eventPair: {
          video: { jobId: videoJob.id, observationIndex: videoIndex },
          audio: { jobId: audioJob.id, observationIndex: audioIndex }, audioClipId: played.audioCapture.samples[0].id,
        } });
      else assert.fail(stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decisions.push({ stage, call, sourceWireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '继续核对原始音画时间。免费协议夹具不证明完整游戏复刻。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); res.writeHead(500).end('Explicit unpaid event fixture failed'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: root, demo: true, arkKey: 'explicit-unpaid-event-main',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app); await api.app.listen({ host: '127.0.0.1', port: 0 });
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
    project = await call('/local/projects', { name: 'Unpaid audiovisual event diagnostic', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source); session = await call('/local/sessions', { projectId: project.id });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 12);
      const started = await call(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: 'act',
        prompt: '记录当前工程一次真实输入，独立观察同一父录制的画面与声音，回读原job并关联原始事件时间；只核验诊断夹具。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    assert.equal(perceptions.length, 2); assert.equal(local.store.list('playtest', owner).length, 1);
    assert.equal(api.store.list('perception-job', owner).length, 2); assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source); assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const evidence = { protocol: 'audiovisual-event-offset-main-native-v1', root, ownerId: owner, project, session,
      passed, stage, wires, gatewayWires, perceptions, decisions, archives, errors, runs, source,
      played, videoJob, audioJob, videoIndex, audioIndex, report, sourceAtStart: before, sourceAtEnd: await sources(),
      paidCalls: 0, semanticSynchronization: 'unverified', fullGoalComplete: false };
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done())); await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Audiovisual event Main evidence: ' + join(root, 'evidence.json'));
  }
});
