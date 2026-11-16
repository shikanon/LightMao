import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import type { Run } from '../packages/shared/types.ts';
import type { FastifyRequest, FastifyReply } from 'fastify';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const runtimeRoot = process.env.LIGHTMAO_REFERENCE_AUDIO_RUNTIME_ROOT;
const runtimeSha = process.env.LIGHTMAO_REFERENCE_AUDIO_RUNTIME_SHA256;
const exactMode = process.env.LIGHTMAO_REFERENCE_AUDIO_EXACT_MAIN === '1';
const built = process.env.LIGHTMAO_BUILT_REFERENCE_AUDIO_TEST === '1';
const savedReadMode = process.env.LIGHTMAO_SAVED_AUDIO_READ_TEST;
assert(savedReadMode === undefined || ['missing', 'changed'].includes(savedReadMode));
const runtime = runtimeRoot ? await authenticateReferenceRuntime(runtimeRoot, runtimeSha)
  : { mode: built ? 'dist' : 'working-tree' };
const apiModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/api/server.js')).href)
  : built ? await import(new URL('../dist/api/server.js', import.meta.url).href) : undefined;
const agentModule = runtimeRoot
  ? await import(pathToFileURL(join(resolve(runtimeRoot), 'dist/agent/server.js')).href)
  : built ? await import(new URL('../dist/agent/server.js', import.meta.url).href) : undefined;
const sourceFiles = ['apps/agent/reference-media.ts', 'apps/agent/reference-audio-container.ts',
  'apps/agent/reference-window-contract.ts', 'apps/agent/reference-audio-context.ts', 'apps/agent/media-runtime.ts',
  'apps/agent/isolation.ts', 'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/reference-audio-main-native.test.ts'];
const sources = () => Promise.all(sourceFiles.map(async path => ({ path, sha256: hash(await readFile(path)) })));
type Call = { name: string; args: object };

// Loopback protocol only: all real source containers are imported through the
// public local route. Main consumes host tools over Pi/API/SSE. No paid model,
// fixture game editing, private task invocation or pre-populated evidence.
for (const kind of ['joint-same-time', 'joint-delayed', 'nonzero', 'user-mp4'] as const) {
  const originalRoot = kind === 'joint-same-time' ? process.env.LIGHTMAO_REFERENCE_AUDIO_SAME_MAIN
    : kind === 'joint-delayed' ? process.env.LIGHTMAO_REFERENCE_AUDIO_DELAY_MAIN : undefined;
  test(`ordinary Main imports original reference audio, hears its WAV and resumes original PTS pages (${kind})`,
    { timeout: 120000, skip: kind.startsWith('joint-') && !originalRoot }, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'lm-reference-audio-main-'));
      const sourceAtStart = savedReadMode ? await sources() : undefined;
      let savedAudioRead: any;
      const sourceFolder = join(directory, 'input'); await mkdir(sourceFolder);
      let originalPath: string, source: Buffer, originalReceipt: any;
      if (originalRoot) {
        originalReceipt = JSON.parse(await readFile(join(originalRoot, 'receipt.json'), 'utf8'));
        originalPath = join(originalRoot, 'agent/playtests', originalReceipt.owner, originalReceipt.playtestId, 'video-0.webm');
        source = await readFile(originalPath);
      } else if (kind === 'nonzero') {
        const executor = new IsolatedExecutor(join(directory, 'source-sandbox'));
        try {
          assert.equal((await executor.ready()).available, true);
          const binary = await detectFfmpeg(); assert(binary);
          await runMediaProcess(executor, binary, sourceFolder, [
            '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=25:d=2',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5:sample_rate=44100',
            '-vf', 'setpts=PTS+5/TB', '-af', 'asetpts=PTS+5.4/TB',
            '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', 'original.nut',
          ]);
        } finally { await executor.close(); }
        originalPath = join(sourceFolder, 'original.nut'); source = await readFile(originalPath);
      } else {
        originalPath = resolve(import.meta.dirname, '../examples/游戏录屏.mp4');
        source = await readFile(originalPath);
      }
      let window: any = kind === 'nonzero' ? { startSeconds: 5.6, durationSeconds: .5 }
        : kind === 'user-mp4' ? { startSeconds: .301, durationSeconds: 1.203 }
        : { startSeconds: 0, durationSeconds: 1 };
      const requests: any[] = [], audioRequests: any[] = [], visible: any[] = [], transport: any[] = [], errors: string[] = [];
      const gatewayResponses: any[] = [];
      let local: Awaited<ReturnType<typeof createLocalAgent>>, owner = '', referenceId = '', phase = 'initial';
      let step = 0, callNumber = 0, pageCursor: number | null = null, lastCall: (Call & { id: string }) | undefined;
      let originalJob: any;
      const intent = () => local.store.list<any>('reference-window-observation-intent', owner)[0];
      const list = (args: object): Call => ({ name: 'list_references', args: {
        referenceId, view: 'audio_timeline', ...args,
      } });
      const analyze = (): Call => ({ name: 'analyze_reference', args: { referenceId, purpose: 'audio', audioWindow: window } });
      const map = (observationIndex: number, offset = 0): Call => list({
        audioObservation: { jobId: intent()?.jobId, observationIndex }, offset, limit: 16,
      });
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
          const content = body.messages?.[1]?.content;
          if (Array.isArray(content) && content.some((p: any) => p.type === 'input_audio')) {
            const n = audioRequests.push({ body: raw, sha256: hash(raw), phase });
            await writeFile(join(directory, `audio-request-${n}.json`), raw, { flag: 'wx', mode: 0o600 });
            const evidence = JSON.parse(content[0].text).evidence[0];
            assert.equal(evidence.id, 'reference-audio'); assert.equal(evidence.kind, 'audio');
            assert.equal(evidence.seconds, 0); assert.equal(evidence.clock.clock, 'decoded-frame-order');
            assert.match(body.messages[0].content, /原PTS间隙/u);
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              id: 'explicit-unpaid-reference-clock', model: body.model, usage: { total_tokens: 20 },
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
                summary: 'Explicit local WAV protocol fixture. No event recognition or game fidelity verdict.',
                observations: [
                  { evidenceId: evidence.id, text: 'Whole submitted WAV interval.', confidence: .5,
                    startSeconds: 0, endSeconds: evidence.durationSeconds },
                  { evidenceId: evidence.id, text: 'Unidentified event with no time.', confidence: .5 },
                  { evidenceId: evidence.id, text: 'Exclusive WAV end point.', confidence: .5,
                    startSeconds: evidence.durationSeconds },
                  { evidenceId: evidence.id, text: 'Interior WAV sample point.', confidence: .5,
                    startSeconds: Math.min(500, Math.floor(evidence.clock.frameCount / 2)) / 24000 },
                ],
                unknowns: ['Real model accuracy, original PTS gaps, event timing and whole-game fidelity remain unverified.'],
              }) } }],
            }));
            return;
          }
          const n = requests.push({ body: raw, sha256: hash(raw), phase });
          await writeFile(join(directory, `main-request-${n}.json`), raw, { flag: 'wx', mode: 0o600 });
          let page: any;
          if (lastCall) {
            const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === lastCall!.id);
            assert(message, 'Main must receive its preceding actual tool output');
            // The archive citation prefix is part of the real Main transport.
            const text = message.content.split('\n')[1];
            page = lastCall.name === 'list_references' || text.startsWith('{') ? JSON.parse(text) : undefined;
            assert(!page?.error, text);
            visible.push({ request: n, phase, toolCallId: lastCall.id, name: lastCall.name, page, text: message.content });
            if (lastCall.name === 'list_references') {
              assert(JSON.stringify(page).length <= 1580);
              if (page.version === 'reference-audio-observation-times-v1') {
                if (phase.startsWith('initial') && page.observationIndex === 0) pageCursor = page.nextOffset;
                assert.equal(page.jobId, intent().jobId); assert.equal(page.acceptance, false);
                assert.equal(page.modelTimingAccuracy, 'unknown');
                if (phase === 'unknown') {
                  assert.equal(page.status, 'unmapped'); assert.equal(page.rows.length, 0);
                } else if ([1, 2].includes(page.observationIndex)) {
                  assert.equal(page.status, 'unmapped'); assert.equal(page.rows.length, 0);
                } else {
                  assert.equal(page.status, 'mapped'); assert(page.rows.length > 0);
                  assert.equal(page.nextOffset, page.offset + page.rows.length < page.total
                    ? page.offset + page.rows.length : null);
                }
              } else {
                assert.equal(page.pipelineVersion, 'reference-audio-container-v2');
                assert.equal(page.sourceSha256, hash(source));
                if (page.view === 'frames') assert(page.frames.length > 0);
                if (page.view === 'segments') {
                  assert(page.selections.length > 0);
                  window = structuredClone(page.selections[0]);
                  window.native.endPtsSample = Math.min(window.native.endPtsSample,
                    window.native.startPtsSample + Math.floor(window.native.sampleRate * .04));
                  if (!kind.startsWith('joint-')) {
                    window.native.startPtsSample++; window.native.firstSample++; window.native.endPtsSample--;
                  } else assert((window.native.endPtsSample - window.native.startPtsSample) / window.native.sampleRate < .1);
                }
              }
            }
          }
          let call: Call | undefined;
          if (phase === 'initial') {
            const calls = [
                (): Call => ({ name: 'load_capabilities', args: { groups: ['perception'] } }),
                () => list({ limit: 16 }),
                () => list({ timelineView: 'frames', limit: 16 }),
                () => list({ timelineView: 'frames', offset: visible.find(v => v.page.view === 'frames')?.page.nextOffset, limit: 16 }),
                ...(exactMode ? [() => list({ timelineView: 'segments', limit: 16 })] : []),
                analyze,
                (): Call => ({ name: 'get_perception_result', args: { jobId: intent()?.jobId, waitSeconds: 25 } }),
                () => map(0),
              ];
            call = calls[step++]?.();
          } else if (phase.startsWith('initial-page-')) {
            // Continue from only the cursor Main actually received. Each
            // ordinary run stays within its unchanged twelve-round limit.
            call = step === 0 ? { name: 'load_capabilities', args: { groups: ['perception'] } }
              : step < 8 && pageCursor !== null ? map(0, pageCursor) : undefined;
            step++;
          } else if (phase === 'saved-read') {
            const calls = [
              (): Call => ({ name: 'load_capabilities', args: { groups: ['perception'] } }),
              () => map(0), () => map(3),
            ];
            call = calls[step++]?.();
          } else if (phase === 'edge') {
            const calls = [
              (): Call => ({ name: 'load_capabilities', args: { groups: ['perception'] } }),
              () => map(1), () => map(2), () => map(3),
            ];
            call = calls[step++]?.();
          } else {
            const calls = [
              (): Call => ({ name: 'load_capabilities', args: { groups: ['perception'] } }),
              analyze,
              () => map(0),
            ];
            call = calls[step++]?.();
          }
          assert(n < 80, 'A bounded paging fixture cannot loop indefinitely');
          if (call) assert(body.tools.some((t: any) => t.function.name === call!.name), call.name);
          lastCall = call && { ...call, id: 'reference-main-' + ++callNumber };
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: lastCall!.id, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
            : { role: 'assistant', content: '已读取原参考音轨和原观测PTS；未识别事件、间隙及完整游戏保真保持未知。' };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const final of [false, true]) res.write('data: ' + JSON.stringify({
            id: 'explicit-unpaid-reference-main', object: 'chat.completion.chunk', created: 1,
            model: 'explicit-local-unpaid-fixture', choices: [{ index: 0, delta: final ? {} : delta,
              finish_reason: final ? call ? 'tool_calls' : 'stop' : null }],
            ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
          }) + '\n\n');
          res.end('data: [DONE]\n\n');
        } catch (error) {
          errors.push(String(error));
          if (!res.headersSent) res.writeHead(500);
          res.end('{"error":"explicit local reference audio fixture failed"}');
        }
      });
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      const api = await (apiModule?.createApi ?? createApi)({
        dataDir: join(directory, 'api'), demo: true, arkKey: 'explicit-unpaid-reference-fixture',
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
        await service.app.listen({ host: '127.0.0.1', port: 0 });
        return service;
      };
      local = await makeLocal();
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 65000;
        while (!check() && !errors.length && Date.now() < deadline)
          await new Promise<void>(done => setTimeout(done, 20));
        assert.deepEqual(errors, []);
        assert(check(), 'Native run did not settle: ' + directory);
      };
      try {
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
        for (const id of ['workspace', 'writer', 'perception'])
          assert.equal((await api.app.inject({ method: 'PATCH', url: '/api/plugins/' + id, headers,
            payload: { installed: true, enabled: true } })).statusCode, 200);
        const call = async (url: string, payload?: object) => {
          const result = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
          assert.equal(result.statusCode, 200, result.body); return result.json();
        };
        await call('/local/bootstrap');
        const project = await call('/local/projects', { name: 'Original reference audio clock ' + kind, engine: 'Three.js' });
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(source)], {
          type: kind.startsWith('joint-') ? 'video/webm' : kind === 'nonzero' ? 'video/quicktime' : 'video/mp4',
        }), kind.startsWith('joint-') ? 'original.webm' : kind === 'nonzero' ? 'original.nut' : '游戏录屏.mp4');
        const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
          { method: 'POST', headers, body: form });
        assert.equal(uploaded.status, 202, await uploaded.clone().text());
        referenceId = (await uploaded.json() as any).id;
        await until(() => ['ready', 'failed', 'interrupted'].includes(
          local.store.get<any>('reference-media', referenceId, owner)?.status));
        const reference = local.store.get<any>('reference-media', referenceId, owner);
        assert.equal(reference.status, 'ready', reference.error);
        const session = await call('/local/sessions', { projectId: project.id });
        const runs: any[] = [];
        const execute = async () => {
          step = 0; lastCall = undefined;
          const run = await call(`/local/sessions/${session.id}/runs`, {
            prompt: '读取所选原录屏音轨，听取真实窗口并核对原观察时间；所有未验证事项保持未知。',
            mode: 'ark', workMode: 'act', referenceIds: [referenceId],
          });
          await until(() => local.store.get<Run>('run', run.id, owner)?.status !== 'running');
          const final = local.store.get<Run>('run', run.id, owner)!;
          assert.equal(final.status, 'completed', final.error);
          runs.push({ phase, id: run.id, final });
        };
        await execute();
        let continuation = 0;
        while (pageCursor !== null) {
          assert(continuation < 12, 'Reference mapping continuation is bounded');
          phase = 'initial-page-' + ++continuation;
          await execute();
        }
        phase = 'edge'; await execute();
        assert.equal(audioRequests.length, 1);
        originalJob = api.store.get('perception-job', intent().jobId, owner);
        assert.equal(originalJob.status, 'completed', originalJob.error);
        const originalIntent = JSON.stringify(intent());
        await local.app.close(); local = await makeLocal();
        await call('/local/bootstrap');
        if (savedReadMode) {
          const references = local.references as any; await references.readiness;
          const originalBinary = references.binary, spawnBefore = references.executor.spawn;
          const executions: string[] = [];
          const snapshot = async () => {
            const folder = join(directory, 'agent/reference-media', hash(owner), referenceId);
            return Promise.all(['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
              'audio-container-v2/audio.wav'].map(async name => {
              const path = join(folder, name), bytes = await readFile(path);
              return { path, bytes: bytes.length, sha256: hash(bytes) };
            }));
          };
          const before = await snapshot(), effectOffset = transport.length, originalSavedIntent = JSON.stringify(intent());
          references.binary = savedReadMode === 'missing' ? undefined
            : { path: '/unavailable/saved-audio-test', sha256: 'a'.repeat(64) };
          references.executor.spawn = (...args: unknown[]) => {
            executions.push(JSON.stringify(args)); assert.fail('Saved audio read must not spawn media');
          };
          try {
            phase = 'saved-read'; await execute();
            const after = await snapshot(); assert.deepEqual(after, before);
            assert.equal(JSON.stringify(intent()), originalSavedIntent);
            assert.deepEqual(executions, []); assert(transport.slice(effectOffset).every(t => t.method === 'GET'));
            savedAudioRead = { mode: savedReadMode, before, after, effectOffset,
              savedDecoderSha256: originalBinary.sha256, currentDecoderSha256: references.binary?.sha256,
              executorMethod: 'spawn', executions, originalIntent: originalSavedIntent };
          } finally { references.executor.spawn = spawnBefore; references.binary = originalBinary; }
        }
        phase = 'unknown';
        api.store.put('perception-job', owner, { ...originalJob, status: 'unknown' });
        await execute();
        assert.equal(audioRequests.length, 1); assert.equal(JSON.stringify(intent()), originalIntent);
        phase = 'restored';
        api.store.put('perception-job', owner, originalJob);
        await execute();
        assert.equal(audioRequests.length, 1); assert.equal(JSON.stringify(intent()), originalIntent);
        assert.equal(transport.filter(t => t.method === 'POST' && t.url === '/api/perception').length, 1);
        assert(transport.filter(t => t.phase !== 'initial').every(t => t.method === 'GET'));
        assert.equal(api.store.list('perception-job', owner).length, 1);
        assert.equal(local.store.list('reference-window-observation-intent', owner).length, 1);
        assert.equal(local.store.list('reference-audio-timeline', owner).length, 1);
        assert.equal(local.store.list('playtest', owner).length, 0);
        const details = local.store.list<any>('tool-detail', owner).filter(t => runs.some(r => r.id === t.runId));
        assert(details.every(t => t.state === 'completed' && !t.isError));
        // The ordinary API may throttle an unstarted Main transport. Keep
        // those original bodies and HTTP responses; do not change its limits
        // or count rejected loopback attempts as model invocations.
        assert.equal(gatewayResponses.length, gateway.length);
        assert.equal(gatewayResponses.filter(r => r.statusCode === 200).length, requests.length);
        assert(gatewayResponses.every(r => [200, 429].includes(r.statusCode)));
        assert.equal(hash(await readFile(originalPath)), hash(source));
        if (runtimeRoot) await authenticateReferenceRuntime(runtimeRoot, runtimeSha);
        const sourceAtEnd = savedReadMode ? await sources() : undefined;
        if (savedReadMode) assert.deepEqual(sourceAtEnd, sourceAtStart);
        await writeFile(join(directory, 'receipt.json'), JSON.stringify({
          version: 'reference-audio-main-native-v1', directory, runtime, kind, exactMode,
          original: { path: originalPath, sha256: hash(source), bytes: source.length,
            ...(originalReceipt ? { captureRoot: originalRoot, delaySeconds: originalReceipt.observationDelay,
              playtestId: originalReceipt.playtestId, owner: originalReceipt.owner } : {}) },
          owner, projectId: project.id, projectRoot: project.root, sessionId: session.id, referenceId, window,
          runs, requests, audioRequests, gateway, gatewayResponses, transport, visible,
          intentId: intent().id, jobId: originalJob.id, originalJob, originalIntent,
          toolDetailIds: details.map(t => t.id), paidCalls: 0, modelTimingAccuracy: 'unknown',
          semanticSynchronization: 'unverified', gameFidelityAcceptance: false,
          savedAudioRead, sourceAtStart, sourceAtEnd, fixtureAuthored: true,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        console.log(JSON.stringify({ receipt: join(directory, 'receipt.json'), kind, mainRequests: requests.length,
          audioRequests: audioRequests.length, runtime }));
      } catch (error) {
        await writeFile(join(directory, 'failure.json'), JSON.stringify({
          version: 'reference-audio-main-native-failure-v1', kind, runtime,
          error: String(error), original: { path: originalPath, sha256: hash(source), bytes: source.length },
          owner, referenceId, requests, audioRequests, visible, transport, gateway, gatewayResponses, paidCalls: 0,
        }, null, 2), { flag: 'wx', mode: 0o600 });
        throw error;
      } finally {
        await local.app.close(); await api.app.close(); upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
      }
    });
}
