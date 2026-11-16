import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
const monitored = ['apps/agent/server.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/reference-media.ts', 'apps/agent/reference-audio-context.ts', 'apps/agent/tool-context.ts',
  'apps/agent/saved-audio-observation-context.ts',
  'dist/runtime/file-worker.cjs', 'tests/main-audio-observation-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
type Call = { id: string; name: string; args: any };

// Selectors below receive actual Main HTTP messages only. Store, API traffic,
// fixture WAV replies and imported reference IDs cannot select tool arguments.
function toolText(body: any, id: string) {
  const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
  assert(m, 'Required actual Main result missing: ' + id); return text(m.content);
}
function wireJson(s: string): any {
  for (const line of s.split('\n')) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch {}
  }
}
function archivePage(s: string) {
  const match = /\{\n  "ref": "[a-f0-9]{64}",[\s\S]*?\n\}/u.exec(s); assert(match);
  const header = JSON.parse(match[0]), fragment = s.slice(match.index + match[0].length + 1);
  assert.equal(fragment.length, (header.nextOffset ?? header.totalChars) - header.offset);
  return { header, fragment };
}
function pcm(bytes: Buffer) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  let data: Buffer | undefined, rate = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4), name = bytes.toString('ascii', at, at + 4);
    assert(at + 8 + length <= bytes.length);
    if (name === 'fmt ') { assert.equal(bytes.readUInt16LE(at + 10), 1); rate = bytes.readUInt32LE(at + 12); }
    if (name === 'data') data = bytes.subarray(at + 8, at + 8 + length);
    at += 8 + length + length % 2;
  }
  assert(data); assert.equal(rate, 24000);
  let peak = -1, index = 0;
  for (let i = 0; i < data.length / 2; i++) {
    const value = Math.abs(data.readInt16LE(i * 2));
    if (value > peak) { peak = value; index = i; }
  }
  return { frameCount: data.length / 2, peak, peakSample: index, dataSha256: sha(data) };
}

for (const kind of ['user-mp4', 'nonzero-gap-overlap'] as const) {
  test(`ordinary Main advances original audio from wire-derived windows, jobs and times (${kind})`,
    { timeout: 300000 }, async () => {
      const root = await realpath(await mkdtemp('/tmp/lm-main-audio-observation-'));
      const sourceAtStart = await sources(), decoder = await detectFfmpeg(); assert(decoder);
      let originalPath = resolve('examples/游戏录屏.mp4');
      if (kind === 'nonzero-gap-overlap') {
        const input = join(root, 'input'); await mkdir(input);
        const executor = new IsolatedExecutor(join(root, 'source-sandbox'));
        try {
          assert.equal((await executor.ready()).available, true);
          await runMediaProcess(executor, decoder, input, [
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.01:sample_rate=44100',
            '-af', "asetpts='PTS+5.4/TB+if(gte(N,32768),0.25/TB,if(gte(N,16384),0.5/TB,0))'",
            '-c:a', 'pcm_s16le', 'original.nut',
          ]);
        } finally { await executor.close(); }
        originalPath = join(input, 'original.nut');
      }
      const original = await readFile(originalPath);
      const wires: any[] = [], decisions: any[] = [], apiWires: any[] = [], errors: string[] = [], runs: Run[] = [];
      const selections: any[] = [], records: any[] = [];
      let referenceId = '', owner = '', passed = false, round = 0, callsInRound = 0, serial = 0;
      let stage = 'references', mode = 'initial', lastCall: Call | undefined;
      let cursor: number | null = 0, selectedIndex = 0, selected: any, currentJob = '', resultRef = '';
      let archiveText = '', archiveOffset = 0, observed: any, mappingIndex = 0, jobFrom: any;
      let local: Awaited<ReturnType<typeof createLocalAgent>>;
      const upstream = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
          const parts = body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []);
          const audio = parts.filter((p: any) => p.type === 'input_audio');
          const wire: any = { kind: audio.length ? 'audio' : 'main', round, mode,
            body: raw, sha256: sha(raw), bytes: Buffer.byteLength(raw) }; wires.push(wire);
          if (audio.length) {
            assert.equal(audio.length, 1);
            const context = JSON.parse(parts.find((p: any) => p.type === 'text').text);
            const evidence = context.evidence[0];
            assert.equal(evidence.id, 'reference-audio');
            assert.equal(evidence.seconds, 0); assert.equal(evidence.clock.clock, 'decoded-frame-order');
            const bytes = Buffer.from(audio[0].input_audio.data, 'base64'), probe = pcm(bytes);
            assert.equal(probe.frameCount, evidence.clock.frameCount);
            wire.probe = { ...probe, wavSha256: sha(bytes) };
            const output = {
              summary: 'Explicit unbilled PCM measurement fixture, no semantic event recognition. '.repeat(16),
              observations: [
                { evidenceId: evidence.id, text: 'fixture-pcm-peak-point', confidence: 1,
                  startSeconds: probe.peakSample / 24000 },
                { evidenceId: evidence.id, text: 'fixture-entire-submitted-wave', confidence: 1,
                  startSeconds: 0, endSeconds: probe.frameCount / 24000 },
                { evidenceId: evidence.id, text: 'fixture-untimed-event', confidence: .5 },
                { evidenceId: evidence.id, text: 'fixture-exclusive-end', confidence: 1,
                  startSeconds: probe.frameCount / 24000 },
              ],
              unknowns: ['Semantic events, original PTS gaps and continuous audiovisual synchronization are unverified.'],
            };
            const reply = JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(output) },
              finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
            wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
            res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
          }
          assert.equal(body.stream, true);
          const decision: any = { wireSha256: wire.sha256, round, mode, stage, inputs: [] };
          if (lastCall) {
            const s = toolText(body, lastCall.id), page = wireJson(s);
            decision.inputs.push({ callId: lastCall.id, textSha256: sha(s) });
            if (lastCall.name === 'list_references' && !lastCall.args.view) {
              const ids = [...new Set([...s.matchAll(/"id":\s*"([a-f0-9-]{36})"/gu)].map(m => m[1]))];
              assert.equal(ids.length, 1, 'Use only the actual reference index');
              referenceId = ids[0]; stage = 'segments';
              decision.inputs[0].referenceId = referenceId;
            } else if (lastCall.args.timelineView === 'segments') {
              assert(page?.selections.length); assert.equal(page.referenceId, referenceId);
              selections.push(...page.selections.map((window: any) => ({
                window, callId: lastCall!.id, wireSha256: wire.sha256,
              })));
              cursor = page.nextOffset; stage = 'analyze';
            } else if (lastCall.name === 'analyze_reference') {
              currentJob = page?.jobId || page?.id ||
                /任务 ([a-f0-9-]{36}) ·/u.exec(s)?.[1] || '';
              assert(currentJob); stage = 'get';
              decision.inputs[0].jobId = currentJob;
              jobFrom = { jobId: currentJob, callId: lastCall.id, wireSha256: wire.sha256 };
              if (mode !== 'initial') assert.equal(currentJob, records[0].jobId);
            } else if (lastCall.name === 'get_perception_result') {
              resultRef = /详情引用 ([a-f0-9]{64})/u.exec(s)?.[1] || ''; assert(resultRef);
              const candidate = page?.observations ? page : page?.result;
              if (mode === 'unknown') {
                assert.equal(page?.status, 'unknown'); assert.equal(page.result, undefined);
                assert(!s.includes('fixture-pcm-peak-point')); stage = 'unknown-map';
              } else if (mode !== 'archive-audit' && candidate?.observations?.some((o: any) => o.text === 'fixture-pcm-peak-point' &&
                  Number.isFinite(o.startSeconds))) {
                observed = candidate; stage = 'map';
                records.push({ jobId: currentJob, selection: selected, observations: observed,
                  resultCallId: lastCall.id, wireSha256: wire.sha256, archiveReads: 0, mode });
              } else { stage = 'archive'; archiveText = ''; archiveOffset = 0; }
              mappingIndex = 0;
            } else if (lastCall.name === 'read_tool_result') {
              const p = archivePage(s); assert.equal(p.header.ref, resultRef);
              assert.equal(p.header.offset, archiveText.length);
              archiveText += p.fragment; archiveOffset = p.header.nextOffset;
              if (p.header.nextOffset === null) {
                const job = JSON.parse(archiveText); assert.equal(job.id, currentJob);
                assert.equal(job.status, 'completed'); observed = job.result;
                assert(Number.isFinite(observed.observations[0].startSeconds));
                records.push({ jobId: currentJob, selection: selected, observations: observed,
                  resultCallId: lastCall.id, wireSha256: wire.sha256,
                  archiveReads: Math.ceil(archiveText.length / (mode === 'archive-audit' ? 600 : 4000)), mode }); stage = 'map';
              }
            } else if (lastCall.name === 'list_references' && lastCall.args.audioObservation) {
              assert.equal(page?.version, 'reference-audio-observation-times-v1');
              assert.equal(page.jobId, currentJob); assert.equal(page.acceptance, false);
              assert.equal(page.modelTimingAccuracy, 'unknown');
              if (mode === 'unknown') {
                assert.equal(page.status, 'unmapped'); assert.equal(page.rows.length, 0); stage = 'done';
              } else {
                assert.equal(page.status, 'mapped'); assert(page.rows.length); assert.equal(page.nextOffset, null);
                records.at(-1).mappings ??= []; records.at(-1).mappings.push(page);
                if (++mappingIndex === 2) {
                  selectedIndex++; stage = mode !== 'initial' ? 'done' : selectedIndex < selections.length ? 'analyze'
                    : cursor !== null ? 'segments' : 'done';
                }
              }
            }
          }
          let call: Call | undefined;
          const emit = (name: string, args: any) => { call = { name, args, id: 'wire-audio-' + ++serial }; };
          if (callsInRound === 0) emit('load_capabilities', { groups: ['perception'] });
          else if (callsInRound >= 8 || stage === 'done') {}
          else if (stage === 'references') emit('list_references', {});
          else if (stage === 'segments') emit('list_references', {
            referenceId, view: 'audio_timeline', timelineView: 'segments', offset: cursor, limit: 16,
          });
          else if (stage === 'analyze') {
            selected = selections[selectedIndex];
            assert(selected?.window); decision.inputs.push(selected);
            emit('analyze_reference', { referenceId, purpose: 'audio', audioWindow: selected.window });
          } else if (stage === 'get') {
            decision.inputs.push(jobFrom);
            emit('get_perception_result', { jobId: currentJob, waitSeconds: 25 });
          }
          else if (stage === 'archive') emit('read_tool_result', {
            ref: resultRef, view: 'result', offset: archiveOffset, limit: mode === 'archive-audit' ? 600 : 4000,
          });
          else if (stage === 'unknown-map') {
            const record = records[0], observation = record.observations.observations[0];
            decision.inputs.push({ jobId: currentJob, observationIndex: 0, observation,
              resultCallId: record.resultCallId, wireSha256: record.wireSha256, historicalOnly: true });
            emit('list_references', { referenceId, view: 'audio_timeline',
              audioObservation: { jobId: currentJob, observationIndex: 0 }, offset: 0, limit: 16 });
          }
          else if (stage === 'map') {
            const index = observed.observations.findIndex((o: any) => o.text ===
              (mappingIndex === 0 ? 'fixture-pcm-peak-point' : 'fixture-entire-submitted-wave'));
            assert(index >= 0);
            decision.inputs.push({ jobId: currentJob, observationIndex: index, observation: observed.observations[index] });
            emit('list_references', { referenceId, view: 'audio_timeline',
              audioObservation: { jobId: currentJob, observationIndex: index }, offset: 0, limit: 16 });
          } else assert.fail(stage);
          if (call) { assert(body.tools.some((t: any) => t.function.name === call!.name)); callsInRound++; }
          decision.call = call; decisions.push(decision); lastCall = call;
          const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call.id, type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
            : { role: 'assistant', content: '继续原音轨逐窗回读；协议测量不证明完整游戏声音或音画同步。' };
          const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
            id: 'explicit-unbilled-wire-audio', choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 } } : {}),
          }) + '\n\n';
          const reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
          wire.reply = { body: reply, sha256: sha(reply), bytes: Buffer.byteLength(reply) };
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(reply);
        } catch (error) {
          errors.push(String(error)); if (!res.headersSent) res.writeHead(500);
          res.end('Explicit unbilled wire audio fixture rejected request');
        }
      });
      await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
      const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unbilled-audio',
        arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
      const gatewayWires = captureNativeGatewayBodies(api.app);
      api.app.addHook('onSend', async (req, reply, payload) => {
        if (/^\/api\/perception(?:\/|$)/u.test(req.url)) apiWires.push({
          method: req.method, url: req.url, request: req.body, status: reply.statusCode,
          response: typeof payload === 'string' ? payload : String(payload), mode,
        }); return payload;
      });
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const makeLocal = async () => {
        const service = await createLocalAgent({ dataDir: join(root, 'agent'), tickMs: 3600000,
          apiUrl: api.app.listeningOrigin });
        await service.app.listen({ host: '127.0.0.1', port: 0 }); return service;
      };
      local = await makeLocal();
      let project: any, session: any, importedId = '';
      const until = async (check: () => boolean) => {
        const deadline = Date.now() + 65000;
        while (!check() && !errors.length && Date.now() < deadline) await delay(20);
        assert.deepEqual(errors, []); assert(check(), 'Native audio boundary did not settle: ' + root);
      };
      try {
        const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
        owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
        for (const id of ['workspace', 'writer', 'perception']) assert.equal((await api.app.inject({
          method: 'PATCH', url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true },
        })).statusCode, 200);
        const call = async (url: string, payload?: object) => {
          const result = await local.app.inject({ method: payload ? 'POST' : 'GET', url, headers, payload });
          assert.equal(result.statusCode, 200, result.body); return result.json();
        };
        await call('/local/bootstrap');
        project = await call('/local/projects', { name: '普通Main原音轨逐窗回读 ' + kind, engine: 'Web' });
        const form = new FormData(); form.append('file', new Blob([new Uint8Array(original)],
          { type: kind === 'user-mp4' ? 'video/mp4' : 'video/quicktime' }), kind === 'user-mp4' ? '游戏录屏.mp4' : 'original.nut');
        const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
          { method: 'POST', headers, body: form });
        assert.equal(uploaded.status, 202, await uploaded.clone().text()); importedId = (await uploaded.json() as any).id;
        await until(() => local.store.get<any>('reference-media', importedId, owner)?.status === 'ready');
        session = await call('/local/sessions', { projectId: project.id });
        const execute = async () => {
          round++; callsInRound = 0; lastCall = undefined; assert(round <= 16);
          const run = await call(`/local/sessions/${session.id}/runs`, {
            prompt: '按所选原音轨连续选段听取，回读实际观察时间，再定位原PTS。继续剩余窗口；未验证的事件和同步保持未知。',
            mode: 'ark', workMode: 'act', referenceIds: [importedId],
          });
          await until(() => local.store.get<Run>('run', run.id, owner)?.status !== 'running');
          const final = local.store.get<Run>('run', run.id, owner)!;
          assert.equal(final.status, 'completed', final.error); runs.push(final);
        };
        do { await execute(); } while (stage !== 'done');
        assert.equal(referenceId, importedId); assert.equal(records.length, selections.length);
        const initialAudio = wires.filter(w => w.kind === 'audio').length;
        assert.equal(initialAudio, selections.length);
        const firstJob = JSON.stringify(api.store.get('perception-job', records[0].jobId, owner));
        const originalIntents = JSON.stringify(local.store.list('reference-window-observation-intent', owner));
        await local.app.close(); local = await makeLocal(); await call('/local/bootstrap');
        mode = 'restart'; stage = 'analyze'; selectedIndex = 0; await execute();
        assert.equal(stage, 'done'); assert.equal(records.at(-1).jobId, records[0].jobId);
        assert.equal(wires.filter(w => w.kind === 'audio').length, initialAudio);
        assert.equal(JSON.stringify(api.store.get('perception-job', records[0].jobId, owner)), firstJob);
        assert.equal(JSON.stringify(local.store.list('reference-window-observation-intent', owner)), originalIntents);
        const enhanced = records.filter(r => r.mode === 'initial').every(r => r.archiveReads === 0);
        if (enhanced) {
          api.store.put('perception-job', owner, { ...JSON.parse(firstJob), status: 'unknown' });
          mode = 'unknown'; stage = 'analyze'; selectedIndex = 0; await execute(); assert.equal(stage, 'done');
          api.store.put('perception-job', owner, JSON.parse(firstJob));
          mode = 'archive-audit'; stage = 'analyze'; selectedIndex = 0;
          do { await execute(); } while (stage !== 'done');
          assert(records.at(-1).archiveReads >= 2, 'Actual archive pagination must remain usable');
          assert.equal(JSON.stringify(api.store.get('perception-job', records[0].jobId, owner)), firstJob);
          assert.equal(JSON.stringify(local.store.list('reference-window-observation-intent', owner)), originalIntents);
        }
        assert.equal(wires.filter(w => w.kind === 'audio').length, initialAudio);
        assert(apiWires.filter(w => w.mode !== 'initial').every(w => w.method === 'GET'));
        assert.equal(api.store.list('generation', owner).length, 0);
        assert.equal(local.store.list('playtest', owner).length, 0);
        assert.equal(sha(await readFile(originalPath)), sha(original));
        assert.deepEqual(await sources(), sourceAtStart); passed = true;
      } finally {
        const evidence = { protocol: 'main-audio-observation-native-v1', root, kind, ownerId: owner, passed,
          originalPath, originalSha256: sha(original), project, session, importedId, referenceId,
          selections, records, runs, decisions, wires, gatewayWires, apiWires, decoder, errors,
          sourceAtStart, sourceAtEnd: await sources(), jobs: api.store.list('perception-job', owner),
          intents: local.store.list('reference-window-observation-intent', owner),
          paidCalls: 0, fullGoalComplete: false, grantsAcceptance: false };
        await local.app.close(); await api.app.close(); upstream.closeAllConnections();
        await new Promise<void>(done => upstream.close(() => done()));
        await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
        console.log('Main wire audio observation evidence: ' + join(root, 'evidence.json'));
      }
    });
}
