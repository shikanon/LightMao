import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const sourcePaths = ['apps/agent/tool-context.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-media.ts', 'apps/agent/playtests.ts',
  'apps/agent/saved-playtest-audio-context.ts', 'apps/agent/reference-audio-context.ts',
  'apps/agent/reference-audio-container.ts', 'apps/agent/playtest-audio-observation-times.ts',
  'dist/runtime/file-worker.cjs',
  'tests/main-playtest-audio-native.test.ts'];
const sources = () => Promise.all(sourcePaths.map(async path => {
  try { return { path, sha256: sha(await readFile(path)) }; }
  catch (e: any) { if (e.code === 'ENOENT') return { path, absent: true }; throw e; }
}));
type Call = { id: string; name: string; args: any };
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Actual Main result required: ' + id); return text(m.content);
}
function wireJson(s: string): any {
  for (const line of s.split('\n')) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {}
  }
}
function archivePage(s: string) {
  const m = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(m);
  const header = JSON.parse(m[0]), fragment = s.slice(m.index + m[0].length + 1);
  assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
  return { header, fragment };
}

// All tool selectors in the loopback Main receive only real HTTP messages.
// Store access below is solely final evidence or explicit lifecycle injection.
// BrowserDriver/MediaRecorder/FFmpeg are real; model observations and judgments
// are explicit unpaid fixtures, never claims of acoustic similarity.
test('Main selects and continues paired playtest audio using only actual wire receipts',
  { skip: process.platform !== 'darwin', timeout: 480000 }, async () => {
    const root = await realpath(await mkdtemp('/tmp/lm-main-playtest-audio-'));
    const sourceAtStart = await sources(), input = join(root, 'input'); await mkdir(input);
    const decoder = await detectFfmpeg(); assert(decoder);
    const executor = new IsolatedExecutor(join(root, 'source-sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      await runMediaProcess(executor, decoder, input, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.04:sample_rate=44100',
        '-af', "asetpts='if(eq(N,1024),0,PTS)'", '-c:a', 'pcm_s16le', 'original.nut',
      ]);
    } finally { await executor.close(); }
    const originalPath = join(input, 'original.nut'), original = await readFile(originalPath);
    const wires: any[] = [], decisions: any[] = [], apiWires: any[] = [], errors: string[] = [];
    const runs: Run[] = [], selections: any[] = [], observed: any[] = [], unknownResults: any[] = [];
    let local: Awaited<ReturnType<typeof createLocalAgent>>, owner = '';
    let stage = 'references', mode = 'initial', round = 0, serial = 0, calls = 0, lastCall: Call | undefined;
    let referenceId = '', playtestId = '', parent: any, parentFrom: any, currentJob = '', jobFrom: any;
    let selectedIndex = 0, review = false, cursor: number | null = 0, resultRef = '';
    let archive = '', archiveOffset: number | null = 0, archiveKind = '', current: any, mapOffset: number | null = 0;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
        const audio = parts.filter((p: any) => p.type === 'input_audio');
        const wire: any = { kind: audio.length ? 'audio' : 'main', mode, round,
          body: raw, sha256: sha(raw) }; wires.push(wire);
        if (audio.length) {
          assert.equal(audio.length, 2);
          const context = JSON.parse(parts.find((p: any) => p.type === 'text').text);
          assert.deepEqual(context.evidence.map((e: any) => e.id), ['actual-audio', 'reference-audio']);
          const protocol = context.audioFidelityReview;
          const output = {
            summary: 'Explicit unpaid two-WAV observation fixture; event correspondence unverified. '.repeat(18),
            observations: context.evidence.map((e: any) => ({
              evidenceId: e.id, text: 'fixture-complete-' + e.id, confidence: .5,
              startSeconds: e.seconds, endSeconds: e.seconds + e.durationSeconds,
            })),
            unknowns: ['These distinct submitted clocks do not establish semantic synchronization.'],
            ...(protocol ? { audioFidelityReview: {
              version: protocol.version, decision: 'faithful',
              criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
                criterion, status: 'matched', confidence: .98,
                ...Object.fromEntries(['actual', 'reference'].map(side => {
                  const c = protocol[side];
                  return [side, { evidenceId: c.evidenceId, description: 'Explicit unpaid protocol judgment.',
                    startSeconds: c.offsetSeconds, endSeconds: c.offsetSeconds + c.durationSeconds }];
                })),
              })), uncertainties: [],
            } } : {}),
          };
          const reply = JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(output) },
            finish_reason: 'stop' }], usage: { total_tokens: 100 } });
          wire.reply = { body: reply, sha256: sha(reply) };
          res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
        }
        assert.equal(body.stream, true);
        const d: any = { wireSha256: wire.sha256, stage, mode, round, inputs: [] };
        if (lastCall) {
          const s = toolText(body, lastCall.id), p = wireJson(s);
          d.inputs.push({ callId: lastCall.id, textSha256: sha(s) });
          if (lastCall.name === 'list_references' && !lastCall.args.view) {
            const ids = [...new Set([...s.matchAll(/"id":\s*"([a-f0-9-]{36})"/gu)].map(m => m[1]))];
            assert.equal(ids.length, 1); referenceId = ids[0]; stage = 'capture';
          } else if (lastCall.name === 'run_browser_playtest') {
            playtestId = /^([a-f0-9-]{36}) · passed ·/mu.exec(s)?.[1] || ''; assert(playtestId);
            resultRef = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(resultRef);
            archiveKind = 'capture'; archive = ''; archiveOffset = 0; stage = 'archive';
          } else if (lastCall.args.timelineView === 'segments') {
            assert(p?.selections.length);
            selections.push(...p.selections.map((window: any) => ({
              window, callId: lastCall!.id, wireSha256: wire.sha256,
            })));
            cursor = p.nextOffset; stage = cursor !== null ? 'segments' : 'inspect';
          } else if (lastCall.name === 'inspect_playtest_capture' && lastCall.args.captureKind === 'audio') {
            currentJob = p?.observation?.id || p?.jobId || p?.id || '';
            if (currentJob) {
              jobFrom = { jobId: currentJob, callId: lastCall.id, wireSha256: wire.sha256 };
              if (mode !== 'initial') assert.equal(currentJob, observed[0].jobId);
              stage = 'get';
            } else {
              resultRef = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(resultRef);
              archiveKind = 'inspect'; archive = ''; archiveOffset = 0; stage = 'archive';
            }
          } else if (lastCall.name === 'get_perception_result') {
            resultRef = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(resultRef);
            const facts = p?.result || p?.observation?.result;
            if (mode === 'unknown') {
              const status = p?.status ?? p?.observation?.status ?? /任务 [a-f0-9-]{36} · (\w+) ·/u.exec(s)?.[1];
              assert.equal(status, 'unknown');
              const staleFactsVisible = s.includes('fixture-complete-');
              if (p?.version === 'playtest-audio-observation-context-v1') assert.equal(staleFactsVisible, false);
              unknownResults.push({ callId: lastCall.id, wireSha256: wire.sha256, status, staleFactsVisible });
              stage = 'unknown-map';
            } else if (mode !== 'archive-audit' && facts?.observations?.length === 2 &&
                facts.observations.every((o: any) => Number.isFinite(o.startSeconds) && Number.isFinite(o.endSeconds))) {
              current = { jobId: currentJob, index: selectedIndex, review, mode, facts,
                referenceVersion: p.referenceVersion ?? p.observation?.referenceVersion,
                resultCallId: lastCall.id, wireSha256: wire.sha256, archiveReads: 0, mappings: [] };
              observed.push(current); stage = review ? 'coverage' : 'map';
            } else { archiveKind = 'job'; archive = ''; archiveOffset = 0; stage = 'archive'; }
          } else if (lastCall.name === 'read_tool_result') {
            const page = archivePage(s); assert.equal(page.header.ref, resultRef);
            assert.equal(page.header.offset, archive.length);
            archive += page.fragment; archiveOffset = page.header.nextOffset;
            if (archiveOffset === null) {
              const value = JSON.parse(archive);
              if (archiveKind === 'capture') {
                assert.equal(value.id, playtestId);
                const samples = value.runtimeSummary?.audioCapture?.samples ?? value.audioCapture?.samples;
                assert.equal(samples.length, 1);
                parent = samples[0]; assert(Number.isSafeInteger(parent.frameCount) && parent.frameCount > 1);
                assert(parent.audiovisualParent?.videoClipId);
                parentFrom = { callId: lastCall.id, wireSha256: wire.sha256,
                  archiveRef: resultRef, parent };
                stage = 'segments';
              } else if (archiveKind === 'inspect') {
                assert.equal(value.playtestId, playtestId);
                currentJob = value.observation.id; assert(currentJob);
                jobFrom = { jobId: currentJob, callId: lastCall.id, wireSha256: wire.sha256,
                  archiveRef: resultRef };
                if (mode !== 'initial') assert.equal(currentJob, observed[0].jobId);
                stage = 'get';
              } else {
                assert.equal(value.id, currentJob); assert.equal(value.status, 'completed');
                current = { jobId: currentJob, index: selectedIndex, review, mode, facts: value.result,
                  referenceVersion: value.referenceVersion,
                  resultCallId: lastCall.id, wireSha256: wire.sha256,
                  archiveReads: Math.ceil(archive.length / (mode === 'archive-audit' ? 600 : 4000)), mappings: [] };
                observed.push(current); stage = review ? 'coverage' : 'map';
              }
            }
          } else if (lastCall.name === 'inspect_playtest_capture' && lastCall.args.audioObservation) {
            assert.equal(p.jobId, currentJob); assert.equal(p.acceptance, false);
            assert.equal(p.semanticSynchronization, 'unverified');
            if (stage === 'reference-map') {
              assert.equal(p?.version, 'reference-audio-observation-times-v1');
              assert.equal(p.referenceId, referenceId); assert.equal(p.sourceSha256, current.referenceVersion);
              assert.deepEqual(p.playtest, { id: playtestId, audioClipId: parent.id, sourceSha256: parent.sourceSha256 });
              assert.equal(p.status, 'mapped'); assert(p.rows.length);
              (current.referenceMappings ??= []).push(p);
              (current.referenceMappingSources ??= []).push({ callId: lastCall.id, wireSha256: wire.sha256 });
              mapOffset = p.nextOffset;
              if (mapOffset === null) {
                selectedIndex++; stage = mode === 'initial' && selectedIndex < selections.length ? 'inspect'
                  : mode === 'initial' && !review ? 'start-review' : 'done';
              }
            } else if (mode === 'unknown') {
              assert.equal(p?.version, 'browser-audiovisual-observation-times-v1');
              assert.equal(p.status, 'unmapped'); assert.equal(p.rows.length, 0); stage = 'done';
            } else {
              assert.equal(p?.version, 'browser-audiovisual-observation-times-v1');
              assert.equal(p.status, 'mapped'); assert(p.rows.length);
              current.mappings.push(p); mapOffset = p.nextOffset;
              if (mapOffset === null) {
                // Pick the other observation only from the same actual Main
                // result, with its own clock. No second audio submission.
                assert(/^[a-f0-9]{64}$/u.test(current.referenceVersion));
                mapOffset = 0; stage = 'reference-map';
              }
            }
          } else if (lastCall.name === 'list_references' && lastCall.args.view === 'audio_fidelity') {
            assert.equal(p.version, 'audio-fidelity-coverage-context-v1');
            assert.equal(p.wholeGameAcceptance, false);
            assert.equal(p.completeRecordedAudio, selectedIndex === selections.length - 1);
            current.coverage = p; selectedIndex++;
            stage = selectedIndex < selections.length ? 'inspect' : 'done';
          }
        }
        let call: Call | undefined;
        const emit = (name: string, args: any) => { call = { name, args, id: 'wire-playtest-audio-' + ++serial }; };
        if (stage === 'start-review') { review = true; selectedIndex = 0; stage = 'inspect'; }
        if (calls === 0) emit('load_capabilities', { groups: ['game', 'perception'] });
        else if (calls >= 8 || stage === 'done') {}
        else if (stage === 'references') emit('list_references', {});
        else if (stage === 'capture') emit('run_browser_playtest', {
          goal: 'Record actual browser sound and one verified input',
          videoSample: { seconds: 4, includeAudio: true }, maxDurationSeconds: 30,
          viewport: { width: 320, height: 240 },
          actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
          stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
          assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
        });
        else if (stage === 'archive') emit('read_tool_result', {
          ref: resultRef, view: 'result', offset: archiveOffset, limit: mode === 'archive-audit' ? 600 : 4000,
        });
        else if (stage === 'segments') emit('list_references', {
          referenceId, view: 'audio_timeline', timelineView: 'segments', offset: cursor, limit: 16,
        });
        else if (stage === 'inspect') {
          const selected = selections[selectedIndex]; assert(selected);
          const midpoint = Math.floor(parent.frameCount / selections.length);
          const window = { startSample: selectedIndex * midpoint,
            endSample: selectedIndex === selections.length - 1 ? parent.frameCount : (selectedIndex + 1) * midpoint };
          d.inputs.push(parentFrom, selected);
          emit('inspect_playtest_capture', {
            playtestId, captureKind: 'audio', audioClipId: parent.id, audioWindow: window,
            referenceAudio: { referenceId, window: selected.window },
            ...(review ? { audioReview: 'fidelity' } : {}),
          });
        } else if (stage === 'get') {
          d.inputs.push(jobFrom); emit('get_perception_result', { jobId: currentJob, waitSeconds: 25 });
        } else if (stage === 'map' || stage === 'unknown-map' || stage === 'reference-map') {
          const row = mode === 'unknown' ? observed[0] : current;
          const side = stage === 'reference-map' ? 'reference-audio' : 'actual-audio';
          const index = row.facts.observations.findIndex((o: any) => o.evidenceId === side);
          assert(index >= 0);
          d.inputs.push({ resultCallId: row.resultCallId, wireSha256: row.wireSha256,
            observation: row.facts.observations[index], observationIndex: index,
            ...(mode === 'unknown' ? { historicalOnly: true } : {}) });
          emit('inspect_playtest_capture', {
            playtestId, captureKind: 'audiovisual', videoClipId: parent.audiovisualParent.videoClipId,
            timelineView: 'audio', audioClipId: parent.id,
            audioObservation: { jobId: currentJob, observationIndex: index }, offset: mapOffset ?? 0,
            limit: stage === 'reference-map' ? 16 : 32,
          });
        } else if (stage === 'coverage') emit('list_references', { referenceId, view: 'audio_fidelity', limit: 16 });
        else assert.fail(stage);
        if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name)); calls++; }
        d.call = call; decisions.push(d); lastCall = call;
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content: '继续原双音轨回读；本地协议夹具不证明游戏保真或音画同步。' };
        const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
          id: 'explicit-unpaid-playtest-audio', choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
        }) + '\n\n';
        const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.reply = { body: reply, sha256: sha(reply) };
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"explicit unpaid playtest audio fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'explicit-unpaid-playtest-audio-key',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gateway = captureNativeGatewayBodies(api.app);
    api.app.addHook('onRequest', async req => {
      if (req.url.startsWith('/api/perception')) apiWires.push({ method: req.method, url: req.url, mode, round });
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const makeLocal = async () => {
      const service = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      await service.app.listen({ host: '127.0.0.1', port: 0 }); return service;
    };
    local = await makeLocal();
    let project: any, session: any, uploadedId = '';
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      const call = async (url: string, payload?: object) => {
        const r = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(r.statusCode, 200, r.body); return r.json();
      };
      await call('/local/bootstrap');
      project = await call('/local/projects', { name: 'Wire-only paired audio protocol', engine: 'Three.js' });
      await writeFile(join(project.root, 'index.html'), `<!doctype html><style>html,body{margin:0}canvas{display:block}</style>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>let inputs=0,pressedAt;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.06;
o.connect(g).connect(ac.destination);o.start();ac.resume();
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat&&!inputs){inputs++;pressedAt=performance.now()}});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{inputs,
phase:inputs?'hit':'ready',finished:inputs&&t-pressedAt>1200},actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(original)], { type: 'video/quicktime' }), 'original.nut');
      const upload = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
        { method: 'POST', headers, body: form });
      assert.equal(upload.status, 202); uploadedId = (await upload.json() as any).id;
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 90000;
        while (!check() && !errors.length && Date.now() < deadline) await delay(20);
        assert.deepEqual(errors, []); assert(check(), 'Native run did not settle: ' + root);
      };
      await until(() => ['ready', 'failed', 'interrupted'].includes(local.store.get<any>('reference-media', uploadedId, owner)?.status));
      assert.equal(local.store.get<any>('reference-media', uploadedId, owner)?.status, 'ready');
      session = await call('/local/sessions', { projectId: project.id });
      const execute = async () => {
        calls = 0; lastCall = undefined; round++;
        const run = await call(`/local/sessions/${session.id}/runs`, {
          prompt: '按实际试玩回执选声音片段、父采样窗口和原片段，逐段听取并独立核对；未知和重启只回读原请求。',
          mode: 'ark', workMode: 'act', referenceIds: [uploadedId],
        });
        await until(() => local.store.get<Run>('run', run.id, owner)?.status !== 'running');
        const final = local.store.get<Run>('run', run.id, owner)!;
        assert.equal(final.status, 'completed', final.error); runs.push(final);
      };
      for (let n = 0; stage !== 'done' && n < 16; n++) await execute();
      assert.equal(stage, 'done'); assert.equal(referenceId, uploadedId);
      assert.equal(selections.length, 2); assert.equal(observed.length, 4);
      assert(observed.filter(o => !o.review).every(o => !o.facts.audioFidelityReview));
      const originalIntents = JSON.stringify(local.store.list('playtest-audio-observation-intent', owner));
      const firstJob = api.store.get<any>('perception-job', observed[0].jobId, owner); assert(firstJob);
      await local.app.close(); local = await makeLocal(); await call('/local/bootstrap');
      selectedIndex = 0; review = false; mapOffset = 0; mode = 'unknown'; stage = 'inspect';
      api.store.put('perception-job', owner, { ...firstJob, status: 'unknown' });
      for (let n = 0; stage !== 'done' && n < 4; n++) await execute();
      assert.equal(stage, 'done');
      api.store.put('perception-job', owner, firstJob);
      for (const next of ['restored', 'archive-audit']) {
        mode = next; stage = 'inspect'; selectedIndex = 0; mapOffset = 0;
        for (let n = 0; stage !== 'done' && n < 8; n++) await execute();
        assert.equal(stage, 'done');
      }
      assert.equal(wires.filter(w => w.kind === 'audio').length, 4);
      assert.equal(apiWires.filter(w => w.method === 'POST' && w.url === '/api/perception').length, 4);
      assert(apiWires.filter(w => w.mode !== 'initial').every(w => w.method === 'GET'));
      assert.equal(JSON.stringify(local.store.list('playtest-audio-observation-intent', owner)), originalIntents);
      const play = local.store.get<any>('playtest', playtestId, owner);
      assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(sha(await readFile(originalPath)), sha(original));
      const sourceAtEnd = await sources(); assert.deepEqual(sourceAtEnd, sourceAtStart);
      const evidence = { version: 'main-playtest-audio-native-v1', root, owner, project, session, runs,
        referenceId, playtestId, parent, parentFrom, selections, observed, unknownResults, originalIntents,
        original: { path: originalPath, sha256: sha(original), bytes: original.length },
        wires, gateway, apiWires, decisions, sources: sourceAtStart,
        paidCalls: 0, protocolOnly: true, gameFidelityAcceptance: false, semanticSynchronization: 'unverified' };
      await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence: join(root, 'evidence.json'), requests: wires.length,
        observed: observed.map(o => ({ mode: o.mode, review: o.review, archiveReads: o.archiveReads })) }));
    } catch (error) {
      await writeFile(join(root, 'failure.json'), JSON.stringify({
        root, owner, project, session, referenceId, playtestId, stage, mode, error: String(error),
        wires, decisions, apiWires, runs, observed, paidCalls: 0, gameFidelityAcceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 }); throw error;
    } finally {
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
    }
  });
