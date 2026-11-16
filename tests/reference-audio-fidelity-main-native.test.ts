import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import type { Run, PlaytestJob } from '../packages/shared/types.ts';
import type { FastifyRequest, FastifyReply } from 'fastify';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const runtimeRoot = process.env.LIGHTMAO_REFERENCE_AUDIO_RUNTIME_ROOT;
const runtimeSha = process.env.LIGHTMAO_REFERENCE_AUDIO_RUNTIME_SHA256;
const runtime = runtimeRoot ? await authenticateReferenceRuntime(runtimeRoot, runtimeSha) : { mode: 'working-tree' };
const apiModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/api/server.js')).href) : undefined;
const agentModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/agent/server.js')).href) : undefined;
type Call = { name: string; args: any; id?: string };

// Real BrowserDriver/MediaRecorder output, real FFmpeg overlapping reference,
// ordinary public import/Main/API/Pi/SSE. Only the upstream semantic judgments
// are an explicit unpaid protocol fixture. No private tool or acceptance call.
test('ordinary Main compares two real clips and cannot hide an unheard overlapping reference frame',
  { skip: process.platform !== 'darwin', timeout: 180000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lm-reference-audio-fidelity-main-'));
    const inputDir = join(directory, 'input'); await mkdir(inputDir);
    const executor = new IsolatedExecutor(join(directory, 'source-sandbox'));
    try {
      assert.equal((await executor.ready()).available, true);
      const binary = await detectFfmpeg(); assert(binary);
      await runMediaProcess(executor, binary, inputDir, [
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.04:sample_rate=44100',
        '-af', "asetpts='if(eq(N,1024),0,PTS)'", '-c:a', 'pcm_s16le', 'overlap.nut',
      ]);
    } finally { await executor.close(); }
    const originalPath = join(inputDir, 'overlap.nut'), original = await readFile(originalPath);
    const requests: any[] = [], audioRequests: any[] = [], visible: any[] = [], transport: any[] = [];
    const gatewayResponses: any[] = [], errors: string[] = [], runs: any[] = [];
    let local: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', phase = 'capture', step = 0;
    let referenceId = '', playtestId = '', lastCall: Call | undefined, callNumber = 0;
    let selections: any[] = [], selectionsCursor: number | null = 0;
    const observedJobs: string[] = [];
    const loader = (): Call => ({ name: 'load_capabilities', args: { groups: ['game', 'perception'] } });
    const segments = (): Call => ({ name: 'list_references', args: {
      referenceId, view: 'audio_timeline', timelineView: 'segments', offset: selectionsCursor, limit: 16,
    } });
    const coverage = (): Call => ({ name: 'list_references', args: { referenceId, view: 'audio_fidelity', limit: 16 } });
    const review = (index: number): Call => ({ name: 'inspect_playtest_capture', args: {
      playtestId, captureKind: 'audio', audioClipId: 'audio-0', audioReview: 'fidelity',
      audioWindow: { startSample: 100, endSample: 650 },
      referenceAudio: { referenceId, window: selections[index] },
    } });
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
        const parts = body.messages?.[1]?.content;
        if (Array.isArray(parts) && parts.some((p: any) => p.type === 'input_audio')) {
          const n = audioRequests.push({ body: raw, sha256: hash(raw), phase });
          await writeFile(join(directory, `audio-request-${n}.json`), raw, { flag: 'wx', mode: 0o600 });
          const context = JSON.parse(parts[0].text), evidence = context.evidence;
          assert.equal(parts.filter((p: any) => p.type === 'input_audio').length, 2);
          assert.deepEqual(evidence.map((e: any) => e.id), ['actual-audio', 'reference-audio']);
          const protocol = context.audioFidelityReview;
          assert.equal(protocol.version, 'game-audio-fidelity-v2-frame-order');
          assert.equal(protocol.reference.clock.segmentCount, 1);
          assert(evidence[1].durationSeconds < .1);
          assert.match(body.messages[0].content, /原PTS间隙/u);
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            id: 'explicit-unpaid-native-two-clip-protocol', model: body.model, usage: { total_tokens: 20 },
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
              summary: 'Explicit two-clip protocol fixture; no real similarity or synchronization judgment.',
              observations: evidence.map((e: any) => ({ evidenceId: e.id, confidence: .5,
                text: 'Actual supplied clip interval, event identity unverified.',
                startSeconds: e.seconds, endSeconds: e.seconds + e.durationSeconds })),
              unknowns: ['Real model quality, semantic synchronization and whole-game fidelity are unverified.'],
              audioFidelityReview: { version: protocol.version, decision: 'faithful',
                criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
                  criterion, status: 'matched', confidence: .98,
                  ...Object.fromEntries(['actual', 'reference'].map(side => {
                    const clip = protocol[side];
                    return [side, { evidenceId: clip.evidenceId, description: 'Explicit local protocol fixture.',
                      startSeconds: clip.offsetSeconds, endSeconds: clip.offsetSeconds + clip.durationSeconds }];
                  })),
                })), uncertainties: [] },
            }) } }],
          }));
          return;
        }
        const n = requests.push({ body: raw, sha256: hash(raw), phase });
        await writeFile(join(directory, `main-request-${n}.json`), raw, { flag: 'wx', mode: 0o600 });
        if (lastCall) {
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall!.id);
          assert(message, 'Main must receive the actual preceding tool result');
          const text = message.content.split('\n')[1];
          let page: any;
          if (lastCall.name === 'run_browser_playtest') {
            const id = /^([a-f0-9-]{36}) · passed ·/mu.exec(message.content)?.[1];
            assert(id, 'Capture identity must come from actual Main-visible output'); playtestId = id;
          } else if (lastCall.name !== 'load_capabilities' && lastCall.name !== 'get_perception_result') {
            page = JSON.parse(text);
            if (phase === 'changed-parent' && lastCall.name === 'inspect_playtest_capture') {
              assert(page.error); assert.match(page.error, /PCM|哈希|变化/u);
            } else {
              assert(!page.error, text);
              assert(JSON.stringify(page).length <= 1580);
              if (lastCall.args.timelineView === 'segments') {
                assert(page.selections.length); selections.push(...page.selections); selectionsCursor = page.nextOffset;
              } else if (lastCall.name === 'inspect_playtest_capture') {
                assert.equal(page.version, 'playtest-audio-review-context-v1');
                assert.equal(page.observation.status, phase === 'unknown' ? 'unknown' : 'completed');
                const index = phase === 'second' ? 1 : 0;
                if (observedJobs[index]) assert.equal(page.observation.id, observedJobs[index]);
                else observedJobs[index] = page.observation.id;
                assert.equal(page.wholeGameAcceptance, false);
                assert.equal(page.fidelityScope, 'both-complete-submitted-clips-only');
                assert.equal(page.fidelityVerdict?.decision, phase === 'unknown' ? undefined : 'faithful');
              } else {
                assert.equal(page.version, 'audio-fidelity-coverage-context-v1');
                assert.equal(page.wholeGameAcceptance, false);
                if (phase === 'first' || phase === 'unknown') {
                  assert.equal(page.completeRecordedAudio, false); assert(!page.audioAssessmentRef);
                  if (phase === 'first') assert.equal(page.totalMissingIntervals, 0, 'PTS union alone already appears covered');
                  assert.deepEqual(page.frameOrderCoverage.native.missingIntervals, [phase === 'first'
                    ? { startSample: 1024, endSample: 1764 } : { startSample: 0, endSample: 1024 }]);
                  assert(page.frameOrderCoverage.parentPcm.totalMissingIntervals > 0);
                } else {
                  assert.equal(page.completeRecordedAudio, true); assert(page.audioAssessmentRef);
                  assert.equal(page.frameOrderCoverage.native.totalMissingIntervals, 0);
                  assert.equal(page.frameOrderCoverage.parentPcm.totalMissingIntervals, 0);
                }
              }
            }
          }
          visible.push({ request: n, phase, toolCallId: lastCall.id, name: lastCall.name, args: lastCall.args,
            text: message.content, page });
        }
        let call: Call | undefined;
        if (phase === 'capture') {
          const calls: Call[] = [loader(), { name: 'run_browser_playtest', args: {
            goal: 'Capture real native sound and one verified input', videoSample: { seconds: 4, includeAudio: true },
            maxDurationSeconds: 30, viewport: { width: 320, height: 240 },
            actionRules: [{ when: [{ field: 'inputs', op: 'eq', value: 0 }], actionId: 'hit' }],
            stopWhen: { all: [{ field: 'finished', op: 'eq', value: true }] },
            assertions: [{ field: 'inputs', op: 'eq', value: 1 }],
          } }];
          call = step < 2 ? calls[step] : step < 8 && selectionsCursor !== null ? segments() : undefined; step++;
        } else {
          const index = phase === 'second' ? 1 : 0;
          const calls = [loader, () => review(index),
            ...(phase === 'changed-parent' ? [] : [
              (): Call => ({ name: 'get_perception_result', args: { jobId: observedJobs[index], waitSeconds: 25 } }),
              coverage,
            ])];
          call = calls[step++]?.();
        }
        assert(n < 50);
        if (call) assert(body.tools.some((t: any) => t.function.name === call!.name));
        lastCall = call && { ...call, id: 'native-fidelity-main-' + ++callNumber };
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: lastCall!.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: 'assistant', content: '已读取真实双音轨窗口和原帧序缺口；本地协议结果不证明游戏保真或音画同步。' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const final of [false, true]) res.write('data: ' + JSON.stringify({
          id: 'explicit-unpaid-native-fidelity-main', object: 'chat.completion.chunk', created: 1,
          model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
            finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
          ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
        }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
        res.end('{"error":"explicit native fidelity fixture failed"}');
      }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    const api = await (apiModule?.createApi ?? createApi)({
      dataDir: join(directory, 'api'), demo: true, arkKey: 'explicit-unpaid-native-fidelity-key',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    });
    const gateway = captureNativeGatewayBodies(api.app);
    api.app.addHook('onRequest', async (req: FastifyRequest) => {
      if (req.url.startsWith('/api/perception')) transport.push({ method: req.method, url: req.url, phase });
    });
    api.app.addHook('onResponse', async (req: FastifyRequest, reply: FastifyReply) => {
      if (req.url === '/api/v1/chat/completions') gatewayResponses.push({
        requestId: req.id, phase, statusCode: reply.statusCode, bodySha256: hash(JSON.stringify(req.body) ?? ''),
      });
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const makeLocal = async () => {
      const service = await (agentModule?.createLocalAgent ?? createLocalAgent)({
        dataDir: join(directory, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000,
      });
      await service.app.listen({ host: '127.0.0.1', port: 0 }); return service;
    };
    local = await makeLocal();
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'writer', 'playtest', 'perception'])
        assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
          payload: { installed: true, enabled: true } })).statusCode, 200);
      const call = async (url: string, payload?: object) => {
        const result = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
        assert.equal(result.statusCode, 200, result.body); return result.json();
      };
      await call('/local/bootstrap');
      const project = await call('/local/projects', { name: 'Native overlapping audio coverage protocol', engine: 'Three.js' });
      const page = `<!doctype html><style>html,body{margin:0}canvas{display:block}</style>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>let inputs=0,pressedAt;const c=document.querySelector('canvas').getContext('2d');
const ac=new AudioContext(),o=ac.createOscillator(),g=ac.createGain();o.frequency.value=440;g.gain.value=.06;
o.connect(g).connect(ac.destination);o.start();ac.resume();
addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat&&!inputs){inputs++;pressedAt=performance.now()}});
function draw(t){c.fillStyle=inputs?'#f00':'#000';c.fillRect(0,0,320,240);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{inputs,
phase:inputs?'hit':'ready',finished:inputs&&t-pressedAt>1200},actions:inputs?[]:[{id:'hit',label:'Hit',key:'SPACE',holdMs:20}]});
requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>`;
      await writeFile(join(project.root, 'index.html'), page);
      const form = new FormData(); form.append('file', new Blob([new Uint8Array(original)], { type: 'video/quicktime' }), 'overlap.nut');
      const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
        { method: 'POST', headers, body: form });
      assert.equal(uploaded.status, 202, await uploaded.clone().text()); referenceId = (await uploaded.json() as any).id;
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 65000;
        while (!check() && !errors.length && Date.now() < deadline) await new Promise<void>(done => setTimeout(done, 20));
        assert.deepEqual(errors, []); assert(check(), 'Native run did not settle: ' + directory);
      };
      await until(() => ['ready', 'failed', 'interrupted'].includes(local.store.get<any>('reference-media', referenceId, owner)?.status));
      const reference = local.store.get<any>('reference-media', referenceId, owner);
      assert.equal(reference.status, 'ready', reference.error);
      const session = await call('/local/sessions', { projectId: project.id });
      const execute = async () => {
        step = 0; lastCall = undefined;
        const run = await call(`/local/sessions/${session.id}/runs`, {
          prompt: '试玩实际工程，按原连续帧序分别对照参考音轨，核对遗漏样本；重启或未知结果只读原请求。',
          mode: 'ark', workMode: 'act', referenceIds: [referenceId],
        });
        await until(() => local.store.get<Run>('run', run.id, owner)?.status !== 'running');
        const final = local.store.get<Run>('run', run.id, owner)!;
        assert.equal(final.status, 'completed', final.error); runs.push({ phase, id: run.id, final });
      };
      await execute();
      assert.equal(selections.length, 2); assert.equal(selectionsCursor, null);
      assert.notEqual(selections[0].native.firstSample, selections[1].native.firstSample);
      phase = 'first'; await execute();
      assert.equal(audioRequests.length, 1);
      phase = 'second'; await execute();
      assert.equal(audioRequests.length, 2);
      const originalIntents = JSON.stringify(local.store.list('playtest-audio-observation-intent', owner));
      const originalJobs = observedJobs.map(id => api.store.get('perception-job', id, owner) as any);
      await local.app.close(); local = await makeLocal(); await call('/local/bootstrap');
      phase = 'unknown'; api.store.put('perception-job', owner, { ...originalJobs[0], status: 'unknown' });
      await execute();
      phase = 'restored'; api.store.put('perception-job', owner, originalJobs[0]); await execute();
      assert.equal(audioRequests.length, 2);
      assert.equal(JSON.stringify(local.store.list('playtest-audio-observation-intent', owner)), originalIntents);
      const folder = join(directory, 'agent/reference-media', hash(owner), referenceId);
      const pcmPath = join(folder, 'audio-container-v2/audio.wav'), pcm = await readFile(pcmPath);
      const changed = Buffer.from(pcm); changed[changed.length - 1] ^= 1;
      phase = 'changed-parent';
      await writeFile(pcmPath, changed);
      try { await execute(); } finally { await writeFile(pcmPath, pcm); }
      assert.equal(audioRequests.length, 2);
      assert.equal(JSON.stringify(local.store.list('playtest-audio-observation-intent', owner)), originalIntents);
      assert.equal(transport.filter(t => t.method === 'POST' && t.url === '/api/perception').length, 2);
      assert(transport.filter(t => ['unknown', 'restored', 'changed-parent'].includes(t.phase)).every(t => t.method === 'GET'));
      const play = local.store.get<PlaytestJob>('playtest', playtestId, owner)!;
      assert.equal(play.status, 'passed'); assert.equal(play.inputActions, 1);
      assert.equal(play.videoCapture?.samples.length, 1); assert.equal(play.audioCapture?.samples.length, 1);
      assert(!play.audioCapture?.samples[0].silent);
      assert.equal(local.store.list('playtest', owner).length, 1);
      assert.equal(local.store.list('playtest-audio-observation-intent', owner).length, 2);
      assert.equal(local.store.list('audio-fidelity-coverage', owner).length, 1);
      assert.equal(api.store.list('perception-job', owner).length, 2);
      assert.equal(hash(await readFile(originalPath)), hash(original));
      const details = local.store.list<any>('tool-detail', owner).filter(t => runs.some(r => r.id === t.runId));
      assert(details.filter(t => t.isError).every(t => runs.find(r => r.id === t.runId)?.phase === 'changed-parent'));
      if (runtimeRoot) await authenticateReferenceRuntime(runtimeRoot, runtimeSha);
      await writeFile(join(directory, 'receipt.json'), JSON.stringify({
        version: 'reference-audio-fidelity-main-native-v1', directory, runtime, owner,
        projectId: project.id, projectRoot: project.root, sessionId: session.id, referenceId, playtestId,
        sourceSha256: play.sourceSha256, original: { path: originalPath, sha256: hash(original), bytes: original.length },
        selections, observedJobs, originalJobs, originalIntents, runs, requests, audioRequests, gateway,
        gatewayResponses, transport, visible, toolDetailIds: details.map(t => t.id),
        nativeCapture: true, paidCalls: 0, protocolJudgmentsOnly: true,
        semanticSynchronization: 'unverified', gameFidelityAcceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), runtime,
        mainRequests: requests.length, twoClipRequests: audioRequests.length }));
    } catch (error) {
      await writeFile(join(directory, 'failure.json'), JSON.stringify({
        version: 'reference-audio-fidelity-main-native-failure-v1', directory, runtime, phase, error: String(error),
        owner, referenceId, playtestId, runs, requests, audioRequests, visible, transport, gateway, gatewayResponses,
        paidCalls: 0, gameFidelityAcceptance: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
      throw error;
    } finally {
      await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
    }
  });
