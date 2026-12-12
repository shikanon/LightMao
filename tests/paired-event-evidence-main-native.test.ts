// Real local browser input/recording plus the supplied original video.
// All model choices/descriptions are explicit unpaid protocol fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import { arbitrateMainActions } from '../apps/agent/main-action-arbitration.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => p.text).join('\n') : '';
const value = (v: any) => JSON.parse(v.content[0].text);
const monitored = [
  'apps/agent/paired-event-evidence.ts', 'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts',
  'apps/agent/tool-context.ts', 'apps/agent/video-observation-times.ts', 'apps/agent/video-evidence.ts',
  'apps/agent/playtest-audio-observation-times.ts', 'apps/agent/reference-audio-container.ts',
  'apps/agent/reference-window-contract.ts', 'apps/agent/playtests.ts',
  'apps/agent/main-request-preparation.ts', 'apps/agent/main-request-execution-candidates.ts',
  'apps/agent/structured-plan.ts', 'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'apps/agent/event-plan-observation.ts', 'apps/agent/event-result-read-focus.ts', 'packages/shared/event-plan.ts',
  'apps/agent/server.ts', 'apps/agent/workflows.ts', 'apps/agent/main-action-arbitration.ts',
  'apps/agent/goal-execution-focus.ts', 'packages/shared/types.ts', 'packages/shared/long-horizon.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/paired-event-evidence-main-native.test.ts',
];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const source = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
let inputs=0,pressedAt=0;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),bg=ac.createOscillator(),gain=ac.createGain();
gain.gain.value=.03;bg.frequency.value=440;bg.connect(gain).connect(ac.destination);bg.start();ac.resume();
addEventListener('keydown',e=>{if(e.code!=='Space'||e.repeat||inputs)return;inputs++;pressedAt=performance.now();
const o=ac.createOscillator(),g=ac.createGain(),t=ac.currentTime+.1;o.frequency.value=880;
g.gain.setValueAtTime(0,ac.currentTime);g.gain.setValueAtTime(.2,t);g.gain.setValueAtTime(0,t+.3);
o.connect(g).connect(ac.destination);o.start(t);o.stop(t+.31)});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{inputs,finished:!!inputs&&t-pressedAt>700},actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;
type Call = { id: string; name: string; args: any };
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id); assert(m, id);
  return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
}
function firstJson(s: string) { for (const line of s.split('\n')) { try { return JSON.parse(line); } catch {} } }
async function filePins(folders: string[]) {
  const pins: { path: string; sha256: string; bytes: number }[] = [];
  const visit = async (folder: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) { const bytes = await readFile(path); pins.push({ path, sha256: sha(bytes), bytes: bytes.length }); }
    }
  };
  for (const folder of folders) await visit(folder);
  return pins.sort((a, b) => a.path.localeCompare(b.path));
}

for (const runtime of process.env.LIGHTMAO_PAIRED_EVENT_RUNTIME
  ? [process.env.LIGHTMAO_PAIRED_EVENT_RUNTIME]
  : process.env.LIGHTMAO_TEST_RUNTIME_MATRIX === '1'
    ? ['source', 'built']
    : ['source']) {
const structured = process.env.LIGHTMAO_STRUCTURED_EVENT_TEST === '1';
test(`ordinary ${runtime} Main reads a four-side saved event snapshot; no decode or resubmission on calibration`, {
  skip: process.platform !== 'darwin', timeout: 240000,
}, async () => {
  const root = await realpath(await mkdtemp('/tmp/lm-paired-event-main-')), before = await sources();
  const createApi: typeof sourceApi = runtime === 'built' ? (await import(resolve('dist/api/server.js'))).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'built' ? (await import(resolve('dist/agent/server.js'))).createLocalAgent : sourceAgent;
  const wires: any[] = [], perceptions: any[] = [], decisions: any[] = [], archives: any[] = [], effects: any[] = [];
  const boundaries: any[] = [], errors: string[] = [], runs: Run[] = [], readExecutions: unknown[] = [], sourceReadExecutions: any[] = [];
  let stage = 'capture', round = 0, calls = 0, serial = 0, last: Call | undefined, passed = false;
  let ref = '', offset: number | null = 0, archive = '', archiveKind = '';
  let played: any, reference: any, videoJob: any, audioJob: any, packet: any, selection: any, requestArgs: any;
  let owner = '', project: any, session: any, savedBefore: any, savedAfter: any, readOffset = 0;
  let duringGet: ((url: string) => Promise<void>) | undefined;
  let eventAddress: any, eventFocus: any, observationPlan: any, observationReceipt: any, missingPages: any;
  let scheduledRead = false;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const b of req) chunks.push(Buffer.from(b));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
      const prompt = parts.find((p: any) => p.type === 'text' && p.text.includes('"evidence"'));
      if (prompt) {
        const context = JSON.parse(prompt.text), wire: any = { body: raw, sha256: sha(raw) }; perceptions.push(wire);
        const video = parts.some((p: any) => p.type === 'video_url');
        const observations = [...context.evidence].reverse().flatMap((e: any) => [
          { evidenceId: e.id, confidence: .5, text: 'Unpaid decoy without time' },
          { evidenceId: e.id, confidence: .5, text: 'Unpaid selected ' + e.id,
            startSeconds: video ? 0 : e.seconds, endSeconds: (video ? 0 : e.seconds) + e.durationSeconds,
            ...(video ? { timeBasis: 'clip-relative' } : {}) },
        ]);
        const result = { summary: 'Unpaid coordinate fixture; event matching and full-game fidelity unknown.',
          observations, unknowns: ['Event identity, clock alignment and onset accuracy unknown.'] };
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
          content: JSON.stringify(result) } }], usage: { total_tokens: 100 } });
        wire.reply = { body: reply, sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(body.stream); const wire: any = { stage, round, body: raw, sha256: sha(raw) }; wires.push(wire);
      if (structured && JSON.stringify(body.messages).includes('LIGHTMAO_MAIN_PROGRESS_REPORT_V1')) {
        const reply = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant',
          content: JSON.stringify({ summary: '局部原页交付待宿主核对，完整游戏仍未验收。' }) }, finish_reason: 'stop' }] }) +
          '\n\ndata: [DONE]\n\n';
        wire.reply = { body: reply, sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply); return;
      }
      if (last) {
        const s = toolText(body, last.id), p = firstJson(s);
        if (last.name === 'run_browser_playtest' ||
          last.name === 'inspect_playtest_capture' && ['video', 'audio'].includes(last.args.captureKind) ||
          last.name === 'get_perception_result' ||
          last.name === 'inspect_playtest_capture' && last.args.eventEvidence) {
          assert(!s.includes('工具失败'), s);
          ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
          if (last.args.eventEvidence) {
            assert.equal(p?.version, 'paired-event-evidence-v1', s);
            assert.equal(p.acceptance, false); assert.equal(p.clockAlignment, 'unverified');
            assert.equal(p.observationsInArchive, true);
            decisions.push({ snapshotConsumed: p, sourceWireSha256: wire.sha256 });
            if (structured && !eventAddress) {
              eventAddress = p.eventPlanAddress; assert(eventAddress, s);
              assert.equal(eventAddress.action, 'observe'); assert.equal(eventAddress.target.scope, 'local-event');
            }
          }
          offset = 0; archive = ''; archiveKind = last.name === 'run_browser_playtest' ? 'capture'
            : last.name === 'get_perception_result' ? stage
              : last.args.eventEvidence ? 'snapshot' : last.args.captureKind;
          stage = structured && last.args.eventEvidence ? scheduledRead ? 'observe-incomplete' : 'observe-plan' : 'archive';
        } else if (last.name === 'update_plan') {
          if (stage === 'observe-plan') {
            assert(!p.error, s); observationPlan = local.workflows.view(owner, session.id).plan;
            stage = 'observe-bound-read';
          } else if (stage === 'observe-incomplete') {
            assert.match(p.error, /尚未完整回读/); missingPages = { message: s, requestSha256: wire.sha256 };
            assert.deepEqual(local.workflows.view(owner, session.id).plan, observationPlan); stage = 'archive';
          } else if (stage === 'observe-complete') {
            assert(!s.includes('工具失败'), s);
            ref = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(ref, s);
            offset = 0; archive = ''; archiveKind = 'completed-plan'; stage = 'archive';
          }
        } else if (last.name === 'read_tool_result') {
          const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m, s);
          const h = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
          assert.equal(h.offset, archive.length); assert.equal(fragment.length, (h.nextOffset ?? h.totalChars) - h.offset);
          archive += fragment; offset = h.nextOffset;
          if (offset === null) {
            const result = JSON.parse(archive); archives.push({ kind: archiveKind, ref, sha256: sha(archive), value: result });
            if (archiveKind === 'capture') { played = result; assert.equal(played.status, 'passed'); stage = 'video'; }
            else if (archiveKind === 'completed-plan') {
              observationReceipt = result;
              assert(observationReceipt);
              const currentPlan = local.workflows.view(owner, session.id).plan; assert(currentPlan);
              assert.deepEqual(observationReceipt, currentPlan);
              const completed = observationReceipt.steps.find((s: any) => s.id === 'event');
              assert(completed?.completion?.evidence[0]?.eventObservation);
              assert.equal(completed.completion.evidence[0].eventObservation.acceptance, false);
              assert.equal(completed.completion.evidence[0].eventObservation.eventIdentity, 'unknown');
              assert.equal(planStepDefinitionHash(observationPlan.steps.find((s: any) => s.id === 'event')), planStepDefinitionHash(completed));
              stage = 'done';
            }
            else if (archiveKind === 'video') { videoJob = result.job; assert(videoJob.id); stage = 'video-get'; }
            else if (archiveKind === 'audio') { audioJob = result.observation; assert(audioJob.id); stage = 'audio-get'; }
            else if (archiveKind === 'snapshot') {
              packet = result; assert.equal(packet.status, 'mapped');
              assert.equal(packet.eventIdentity, 'unknown'); assert.equal(packet.clockAlignment, 'unverified');
              assert.equal(packet.semanticSynchronization, 'unverified'); assert.equal(packet.acceptance, false);
              for (const kind of ['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio']) {
                const binding = packet.observations[kind];
                assert(binding.observationIndex > 0); assert.equal(binding.mappingPagesSha256, sha(JSON.stringify(packet.mappingPages[kind])));
                assert.equal(binding.rowCount, packet.mappingPages[kind].flatMap((p: any) => p.rows).length);
                assert.deepEqual(binding.unknowns, ['Event identity, clock alignment and onset accuracy unknown.']);
              }
              decisions.push({ fullSnapshotConsumed: ref, sha256: sha(archive), sourceWireSha256: wire.sha256 });
              stage = structured ? 'observe-complete' : 'done';
            } else {
              assert.equal(result.status, 'completed');
              if (archiveKind === 'video-get') { videoJob = result; stage = 'audio'; }
              else { audioJob = result; stage = 'snapshot'; }
            }
          }
        }
      }
      if (structured && stage === 'observe-incomplete' && !body.tools.some((t: any) => t.function.name === 'update_plan')) {
        missingPages = { declarationUnavailable: true, requestSha256: wire.sha256,
          declaredTools: body.tools.map((t: any) => t.function.name),
          reason: 'Incomplete original pages cannot reopen the phase calibration tool' };
        assert.deepEqual(local.workflows.view(owner, session.id).plan, observationPlan);
        stage = 'archive';
      }
      let call: Call | undefined;
      const emit = (name: string, args: any) => {
        if (structured && name === 'update_plan') {
          const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
          const contractHash = local.workflows.goal(owner, session.id)!.contractHash;
          assert(system.includes(`"contractHash":"${contractHash}"`), 'Current contract must be delivered to Main');
          args = { ...args, contractHash };
          decisions.push({ contractConsumed: contractHash, systemSha256: sha(system), sourceWireSha256: wire.sha256 });
        }
        call = { id: 'paired-event-wire-' + ++serial, name, args };
      };
      const step = (completed = false) => ({ id: 'event', status: completed ? 'completed' : 'in_progress',
        text: completed ? 'Read all original evidence pages' : '核对原四侧观察',
        acceptance: completed ? 'Full original delivery; correspondence remains unknown' : '完整原页交付，不推定事件对应',
        ...eventAddress });
      const observationSteps = (completed = false) => [
        ...(local.workflows.view(owner, session.id).plan?.steps.filter((s: any) => s.id !== 'event') || []),
        step(completed),
      ];
      if (structured && stage === 'observe-bound-read') {
        const system = body.messages.filter((m: any) => m.role === 'system').map((m: any) => text(m.content)).join('\n');
        eventFocus = system.split('\n').flatMap((line: string) => {
          try { const v = JSON.parse(line); return v.protocol === 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1' && v.eventRead ? [v] : []; }
          catch { return []; }
        })[0];
        assert(eventFocus, system); assert.deepEqual(eventFocus.target, eventAddress.target);
        assert.deepEqual(eventFocus.next.parameters, requestArgs);
        assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'inspect_playtest_capture' } });
        assert.equal(body.tools.length, 1);
        assert.equal(body.tools[0].function.parameters.properties.eventEvidence.type, 'object');
        decisions.push({ eventFocusConsumed: eventFocus, sourceWireSha256: wire.sha256 });
        scheduledRead = true; emit(eventFocus.next.tool, eventFocus.next.parameters);
      } else if (structured && body.tools.length === 1 && body.tools[0].function.name === 'update_plan' &&
        !stage.startsWith('observe-'))
        emit('update_plan', { steps: local.workflows.view(owner, session.id).plan?.steps ||
          [{ id: 'whole-game', text: '完整游戏继续核对', acceptance: '玩法、画面、动作和声音仍需独立验收', status: 'pending' }] });
      else if (!calls) emit('load_capabilities', { groups: ['game', 'perception'] });
      else if (calls >= 7 || stage === 'done') {}
      else if (stage === 'capture') emit('run_browser_playtest', { goal: 'Unpaid one-input recording fixture',
        maxDurationSeconds: 30, viewport: { width: 320, height: 240 }, videoSample: { seconds: 2, includeAudio: true },
        actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'game:hit' }],
        assertions: [{ field: 'inputs', op: 'eq', value: 1 }], stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] } });
      else if (stage === 'archive') emit('read_tool_result', { ref, view: 'result', offset, limit: 4000 });
      else if (stage === 'observe-plan') emit('update_plan', { steps: observationSteps() });
      else if (stage === 'observe-incomplete' || stage === 'observe-complete') emit('update_plan', { steps: observationSteps(true) });
      else if (stage === 'video') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'video',
        videoClipId: played.videoCapture.samples[0].id, videoWindow: { startSeconds: .1, durationSeconds: .1, fps: 5 },
        referenceVideo: { referenceId: reference.id, window: { startSeconds: 12.005, durationSeconds: .1, fps: 2 } } });
      else if (stage === 'audio') emit('inspect_playtest_capture', { playtestId: played.id, captureKind: 'audio',
        audioClipId: played.audioCapture.samples[0].id, audioWindow: { startSample: 2400, endSample: 4800 },
        referenceAudio: { referenceId: reference.id, window: { startSeconds: 12.005, durationSeconds: .1 } } });
      else if (stage.endsWith('-get')) emit('get_perception_result', { jobId: stage === 'video-get' ? videoJob.id : audioJob.id, waitSeconds: 25 });
      else if (stage === 'snapshot') {
        const choose = (job: any, evidenceId: string) => {
          const i = job.result.observations.findIndex((o: any) => o.evidenceId === evidenceId && o.text === 'Unpaid selected ' + evidenceId);
          assert(i > 0); return i;
        };
        selection = { referenceId: reference.id,
          video: { jobId: videoJob.id, actualObservationIndex: choose(videoJob, 'actual-video'), referenceObservationIndex: choose(videoJob, 'reference-video') },
          audio: { jobId: audioJob.id, actualObservationIndex: choose(audioJob, 'actual-audio'), referenceObservationIndex: choose(audioJob, 'reference-audio') },
          audioClipId: played.audioCapture.samples[0].id };
        requestArgs = { playtestId: played.id, captureKind: 'audiovisual', videoClipId: played.videoCapture.samples[0].id, eventEvidence: selection };
        savedBefore = await snapshot(); readOffset = effects.length;
        const service = local.references as any;
        const originalSpawn = service.executor.spawn.bind(service.executor), decoderPath = service.binary.path;
        service.executor.spawn = (...args: any[]) => {
          if (args[0] === decoderPath) {
            readExecutions.push({ binary: args[0], args: args[1] }); throw Error('Calibration cannot decode');
          }
          sourceReadExecutions.push({ binary: args[0], args: args[1],
            programSha256: typeof args[3]?.source === 'string' ? sha(args[3].source) : undefined });
          return originalSpawn(...args);
        };
        emit('inspect_playtest_capture', requestArgs);
      } else assert.fail(stage);
      if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name), call.name); calls++; }
      decisions.push({ stage, call, sourceWireSha256: wire.sha256 }); last = call;
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
        : { role: 'assistant', content: '继续核对原证据。免费协议夹具不证明整款游戏复刻或事件同步。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { total_tokens: 100 } } : {}),
      }) + '\n\n';
      const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.reply = { body: reply, sha256: sha(reply) };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
    } catch (e) { errors.push(e instanceof Error ? e.stack ?? e.message : String(e)); res.writeHead(500).end('Unpaid paired evidence fixture failed'); }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-paired-event',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onRequest', async req => {
    effects.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && duringGet) await duringGet(req.url);
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({ dataDir: join(root, 'agent'), tickMs: 3600000, apiUrl: api.app.listeningOrigin });
  const snapshot = async () => ({
    records: ['reference-media', 'video-observation-intent', 'playtest-audio-observation-intent', 'reference-audio-container',
      'playtest'].map(kind => ({ kind, records: local.store.list<any>(kind, owner) })),
    files: await filePins([join(root, 'agent/reference-media', sha(owner), reference.id),
      join(root, 'agent/video-observations', owner), join(root, 'agent/playtests', owner, played.id)]),
  });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'playtest', 'perception']) assert.equal((await api.app.inject({
      method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    const call = async (url: string, payload: object) => {
      const r = await local.app.inject({ method: 'POST', url, headers, payload }); assert.equal(r.statusCode, 200, r.body); return r.json();
    };
    project = await call('/local/projects', { name: 'Unpaid four-side evidence fixture', engine: 'Web' });
    await writeFile(join(project.root, 'index.html'), source);
    const original = await readFile('examples/游戏录屏.mp4');
    reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4', (async function* () { yield original; })());
    reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
    session = await call('/local/sessions', { projectId: project.id });
    if (structured) local.workflows.create(owner, session.id, project.id,
      '持续核对完整游戏；局部原页交付不代表复刻完成', 'ark', { evidencePolicy: 'artifact' });
    while (stage !== 'done') {
      calls = 0; last = undefined; assert(++round <= 15);
      const started = await call(`/local/sessions/${session.id}/runs`, { mode: 'ark', workMode: structured ? 'goal' : 'act', referenceIds: [reference.id],
        prompt: structured ? '继续' : '只读校准夹具：记录一次输入，分别保存与原片配对的音视频观察，从原描述选择四个索引，读完四侧快照并保留未知。' });
      const deadline = Date.now() + 65000;
      while (local.store.get<Run>('run', started.id, owner)?.status === 'running' && !errors.length && Date.now() < deadline) await delay(20);
      assert.deepEqual(errors, []); const run = local.store.get<Run>('run', started.id, owner)!; runs.push(run);
      assert.equal(run.status, 'completed', run.error);
    }
    savedAfter = await snapshot(); assert.deepEqual(savedAfter, savedBefore);
    assert.deepEqual(readExecutions, []); assert.equal(perceptions.length, 2);
    const reads = effects.slice(readOffset).filter(e => e.url.startsWith('/api/perception/'));
    assert.deepEqual(reads, (structured
      // Initial packet, bound read, the Goal's original pending-job refresh,
      // then phase calibration. Refresh is GET only, never resubmission.
      ? [videoJob.id, audioJob.id, videoJob.id, audioJob.id, audioJob.id, videoJob.id, videoJob.id, audioJob.id]
      : [videoJob.id, audioJob.id]).map(id => ({ method: 'GET', url: '/api/perception/' + id })));
    if (structured) {
      assert(missingPages); assert(eventFocus); assert(observationReceipt);
      const claim = local.store.get<any>('goal-execution-focus', eventFocus.key, owner);
      assert(claim.dispatched); assert.deepEqual(claim.eventRead, eventFocus.eventRead);
      assert.equal(local.workflows.goal(owner, session.id)!.status, 'active');
      assert(local.workflows.goal(owner, session.id)!.runtime!.verifiedEvidence.every(e =>
        e.kind === 'playtest' && e.ref === played.id && e.sha256 === played.sourceSha256));
      assert.equal(local.store.list('goal-completion-candidate', owner).length, 0);
      let arbitrationCount = 0;
      for (const event of local.store.list<any>('trace-event', owner).filter(e => e.kind === 'goal.action.arbitrated')) {
        const payload = local.store.get<any>('trace-payload', event.payloadRef, owner);
        if (payload?.text) {
          const { executesTool, grantsAcceptance, progressGranted, ...v } = JSON.parse(payload.text);
          if (v.snapshot) { assert.deepEqual(arbitrateMainActions(v.snapshot), v); arbitrationCount++; }
        }
      }
      assert(arbitrationCount > 0);
    }
    const inspect = createPerceptionTools({ references: local.references, playtests: local.playtests, owner,
      project: project.id, session: session.id, run: runs.at(-1)!.id, token: login.token, runs: new Set(runs.map(r => r.id)),
      referenceIds: new Set([reference.id]), allowed: ['inspect_playtest_capture'] })[0];
    const boundary = async (name: string, args = requestArgs, expected?: RegExp | 'unavailable') => {
      const from = effects.length, result = value(await inspect.execute('boundary-' + name, args));
      boundaries.push({ name, args, result, effects: effects.slice(from) });
      if (expected === 'unavailable') assert.equal(result.status, 'unavailable', JSON.stringify(result));
      else if (expected) assert.match(result.error, expected, JSON.stringify(result));
      else assert.equal(result.status, 'mapped', JSON.stringify(result));
      return result;
    };
    await boundary('same-original-repeat');
    assert.deepEqual(boundaries.at(-1).result, packet);
    await boundary('wrong-reference', { ...requestArgs, eventEvidence: { ...selection, referenceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } }, /选定/);
    await boundary('wrong-explicit-index', { ...requestArgs, eventEvidence: { ...selection,
      video: { ...selection.video, actualObservationIndex: selection.video.referenceObservationIndex,
        referenceObservationIndex: selection.video.actualObservationIndex } } }, /索引|evidence/);
    const originalJob = api.store.get<any>('perception-job', audioJob.id, owner)!;
    api.store.put('perception-job', owner, { ...originalJob, status: 'unknown' });
    try {
      const unknown = await boundary('unknown-audio', requestArgs, 'unavailable');
      assert.equal(unknown.observations.actualVideo.status, 'mapped');
      for (const kind of ['actualAudio', 'referenceAudio']) {
        assert.equal(unknown.observations[kind].observation, undefined);
        assert.deepEqual(unknown.observations[kind].unknowns, []);
        assert.equal(unknown.observations[kind].rowCount, 0);
      }
    } finally { api.store.put('perception-job', owner, originalJob); }
    const videoIntent = local.store.list<any>('video-observation-intent', owner).find(i => i.jobId === videoJob.id);
    assert(videoIntent);
    const videoFolder = join(root, 'agent/video-observations', owner);
    // Select the actual window by its real saved manifest, never its filename.
    let actualSeal = '';
    for (const entry of await readdir(videoFolder)) if (entry.endsWith('.json')) {
      const path = join(videoFolder, entry), saved = JSON.parse(await readFile(path, 'utf8'));
      if (saved.manifestSha256 === videoIntent.windowManifestSha256) actualSeal = join(videoFolder, saved.id + '.mp4');
    }
    assert(actualSeal); const sealedVideo = await readFile(actualSeal), changedVideo = Buffer.from(sealedVideo);
    changedVideo[changedVideo.length - 1] ^= 1;
    duringGet = async url => { if (url === '/api/perception/' + audioJob.id) await writeFile(actualSeal, changedVideo); };
    try { await boundary('first-video-seal-changed-during-audio-get', requestArgs, /视频窗口|封存/); }
    finally { duringGet = undefined; await writeFile(actualSeal, sealedVideo); }
    await writeFile(actualSeal, changedVideo);
    try { await boundary('video-seal-changed-before-get', requestArgs, /视频窗口|封存/); }
    finally { await writeFile(actualSeal, sealedVideo); }
    const path = join(project.root, 'index.html');
    await writeFile(path, source + '\n<!-- changed fixture source -->');
    try { await boundary('current-source-changed', requestArgs, /源码|变化|试玩/); }
    finally { await writeFile(path, source); }
    assert.deepEqual(readExecutions, []); assert.equal(perceptions.length, 2);
    assert(boundaries.every(b => b.effects.every((e: any) => e.method === 'GET')));
    assert.deepEqual(await snapshot(), savedBefore);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert.equal(local.store.list('playtest', owner).length, 1);
    assert.equal(await readFile(join(project.root, 'index.html'), 'utf8'), source);
    assert.deepEqual(await sources(), before); passed = true;
  } finally {
    const records = structured ? Object.fromEntries(['agent-plan', 'agent-goal', 'trace-event', 'trace-head', 'trace-payload',
      'tool-detail', 'tool-payload', 'video-observation-intent', 'playtest-audio-observation-intent', 'playtest',
      'reference-media', 'goal-execution-focus', 'run'].map(kind => [kind, local.store.list(kind, owner)])) : undefined;
    const evidence = { protocol: structured ? 'structured-event-observation-main-native-v1' : 'paired-event-evidence-main-native-v1',
      runtime, root, owner, project, session, reference,
      passed, stage, wires, gatewayWires, perceptions, effects, readOffset, decisions, archives, boundaries, errors, runs, source,
      played, videoJob, audioJob, packet, selection, requestArgs, savedBefore, savedAfter, readExecutions, sourceReadExecutions,
      sourceAtStart: before, sourceAtEnd: await sources(), paidCalls: 0, fullGoalComplete: false };
    Object.assign(evidence, { structured, eventAddress, eventFocus, observationPlan, observationReceipt, missingPages, records });
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log('Paired event Main evidence: ' + join(root, 'evidence.json'));
  }
});
}
