import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const monitored = ['apps/agent/reference-audio-page.ts', 'apps/agent/reference-media.ts',
  'apps/agent/reference-window-contract.ts', 'apps/agent/reference-audio-container.ts',
  'apps/agent/reference-audio-context.ts', 'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'packages/shared/game-development-skills.ts', 'dist/agent/server.js', 'dist/api/server.js',
  'tests/reference-audio-discovery-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('fresh ordinary Main discovers all saved audio rows and native PTS after actual restart', { timeout: 120000 }, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_AUDIO_DISCOVERY_TEST === '1' ? 'dist' : 'source';
  const decoderMode = runtime === 'source' ? 'missing' : 'changed';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-audio-discovery-main-'));
  const sourceAtStart = await sources(), original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], visible: any[] = [], errors: string[] = [];
  const runs: Run[] = [], sessions: string[] = [], discovered: any[] = [], readPhaseExecutions: string[] = [];
  let owner = '', reference: any, project: any, passed = false, last = '', phase = 'seed-load';
  let nativeWindow: any, cursor: number | null = 0, inventorySha256 = '', windowIndex = 0, chosen: any;
  let restartEffectOffset = 0, savedDecoderSha256: string | undefined, currentDecoderSha256: string | undefined;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const prompt = JSON.parse(body.messages[1].content[0].text), clip = prompt.evidence[0];
        assert.equal(clip.id, 'reference-audio'); assert.equal(clip.clock.clock, 'decoded-frame-order');
        assert.equal(clip.seconds, 0);
        const middle = Math.floor(clip.clock.frameCount / 2) / 24000;
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          summary: 'Explicit unpaid audio transport fixture; no fidelity verdict.',
          observations: [
            { evidenceId: clip.id, text: 'Whole authored WAV interval.', confidence: .5,
              startSeconds: 0, startSeconds_legacy: 0, endSeconds: clip.durationSeconds },
            { evidenceId: clip.id, text: 'No event time known.', confidence: .5 },
            { evidenceId: clip.id, text: 'Interior authored sample point.', confidence: .5,
              startSeconds: middle, startSeconds_legacy: middle },
          ],
          unknowns: ['Event identity and timing accuracy unknown.', 'Whole game and audiovisual fidelity unverified.'],
        }) } }] });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 40, 'Bounded fixture uses unchanged Main limits');
      const wire: any = { phase, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last); assert(m, last);
        return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text')
          .map((p: any) => p.text).join('\n');
      };
      const page = () => {
        const source = message();
        const p = source.split('\n').map((line: string) => { try { return JSON.parse(line); } catch {} })
          .find((p: any) => p?.protocol?.startsWith('lightmao-reference-audio-'));
        assert(p, source); assert(p.rows.length > 0); assert.equal(p.offset, cursor);
        assert(JSON.stringify(p).length <= 1580);
        assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
        inventorySha256 ||= p.inventorySha256; assert.equal(p.inventorySha256, inventorySha256);
        visible.push({ sourceWireSha256: wire.sha256, text: source, page: p, toolCallId: last });
        cursor = p.nextOffset; return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'seed-load' || phase === 'discover-load') {
        if (phase === 'discover-load') {
          const context = JSON.stringify(body.messages);
          assert(!context.includes('reference-window:')); assert(!context.includes('seed-native'));
        }
        call = [phase, 'load_capabilities', { groups: ['perception'] }];
        phase = phase === 'seed-load' ? 'seed-selection' : 'index';
      } else if (phase === 'seed-selection') {
        call = [phase, 'list_references', { view: 'audio_timeline', referenceId: reference.id, timelineView: 'segments' }];
        phase = 'seed-native';
      } else if (phase === 'seed-native') {
        const p = JSON.parse(message().split('\n')[1]); assert(p.selections.length > 0);
        nativeWindow = structuredClone(p.selections[0]);
        nativeWindow.native.startPtsSample++; nativeWindow.native.firstSample++;
        nativeWindow.native.endPtsSample = nativeWindow.native.startPtsSample + 958 * 2;
        assert((nativeWindow.native.endPtsSample - nativeWindow.native.startPtsSample) / nativeWindow.native.sampleRate < .1);
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'audio', audioWindow: nativeWindow }];
        phase = 'seed-native-result';
      } else if (phase === 'seed-native-result' || phase === 'seed-normal-result') {
        const jobId = JSON.parse(message().split('\n')[1]).id; assert(jobId, message());
        call = [phase, 'get_perception_result', { jobId, waitSeconds: 25 }];
        phase = phase === 'seed-native-result' ? 'seed-normal' : 'seed-done';
      } else if (phase === 'seed-normal') {
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'audio',
          audioWindow: { startSeconds: .301, durationSeconds: .1 } }]; phase = 'seed-normal-result';
      } else if (phase === 'index') {
        assert(JSON.stringify(body.tools).includes('audio_windows'));
        call = ['index', 'list_references', {}]; phase = 'windows';
      } else if (phase === 'windows') {
        if (last === 'index') {
          assert(message().includes('savedAudioWindows')); assert(message().includes(reference.id));
        } else {
          const p = page(); assert.equal(p.total, 2); discovered.push(...p.rows);
          if (cursor === null) { phase = 'observations'; cursor = 0; inventorySha256 = ''; }
        }
        if (phase === 'windows') call = ['window-' + cursor, 'list_references', {
          view: 'audio_windows', referenceId: reference.id, offset: cursor, limit: 16,
          ...(cursor ? { inventorySha256 } : {}),
        }];
      }
      if (phase === 'observations') {
        if (last.startsWith('observation-')) {
          const p = page(); assert.equal(p.observationCount, 3); assert.equal(p.unknownCount, 2);
          assert.equal(p.normalizationNoteCount, 2); assert.equal(p.nativePtsAvailable, true);
          if (cursor === null) { windowIndex++; cursor = 0; inventorySha256 = ''; }
        }
        if (windowIndex < discovered.length) call = ['observation-' + windowIndex + '-' + cursor,
          'list_references', { ...discovered[windowIndex].read.parameters, offset: cursor, limit: 16,
            ...(cursor ? { inventorySha256 } : {}) }];
        else {
          const native = discovered.find(w => 'native' in w.window); assert(native);
          chosen = visible.flatMap(v => v.page.rows.map((r: any) => ({ jobId: v.page.jobId, ...r })))
            .find(r => r.jobId === native.jobId && r.kind === 'observation' && r.observationIndex === 0);
          assert(chosen); call = ['original-pts', 'list_references', { view: 'audio_timeline', referenceId: reference.id,
            audioObservation: { jobId: chosen.jobId, observationIndex: chosen.observationIndex } }];
          phase = 'times';
        }
      } else if (phase === 'times' && last === 'original-pts') {
        const p = JSON.parse(message().split('\n')[1]);
        assert.equal(p.version, 'reference-audio-observation-times-v1'); assert.equal(p.status, 'mapped');
        assert.equal(p.rows.length, 1); assert.equal(p.nextOffset, null);
        visible.push({ sourceWireSha256: wire.sha256, text: message(), page: p, toolCallId: last }); phase = 'done';
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]), call[1]);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '原音频观测已回读；完整游戏复刻和声音语义仍未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('Authored audio fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-audio-discovery',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/(?:perception|assets|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode, request: req.body,
      response: typeof payload === 'string' ? payload : undefined,
    }); return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  let local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  let savedBefore: any, savedAfter: any, assetsBefore: any, assetsAfter: any;
  const saved = async () => {
    const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
    return { records: ['reference-media', 'reference-window-observation-intent', 'reference-audio-timeline']
      .map(kind => ({ kind, records: local.store.list(kind, owner) })),
    files: await Promise.all(['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
      'audio-container-v2/audio.wav'].map(async name => {
      const path = join(folder, name), b = await readFile(path); return { path, sha256: sha(b), bytes: b.length };
    })) };
  };
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid saved audio discovery', engine: 'Web' } })).json();
    await local.app.listen({ host: '127.0.0.1', port: 0 });
    const form = new FormData(); form.append('file', new Blob([original], { type: 'video/mp4' }), 'original.mp4');
    const uploaded = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
      { method: 'POST', headers, body: form });
    assert.equal(uploaded.status, 202, await uploaded.clone().text());
    reference = await local.references.wait(owner, (await uploaded.json() as any).id);
    assert.equal(reference.status, 'ready');
    const run = async (prompt: string, existingSession?: string) => {
      const sessionId = existingSession ?? (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json().id;
      if (!existingSession) sessions.push(sessionId);
      const response = await local.app.inject({ method: 'POST', url: `/local/sessions/${sessionId}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id], prompt } });
      assert.equal(response.statusCode, 200, response.body); const r: Run = response.json();
      const deadline = Date.now() + 45000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', r.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); const final = local.store.get<Run>('run', r.id, owner)!;
      runs.push(final); return final;
    };
    assert.equal((await run('听取已选原片两个短音频窗口，保留原观测。')).status, 'completed');
    savedBefore = await saved(); assetsBefore = api.store.list('asset', owner);
    restartEffectOffset = effects.length; assert.equal(perceptions.length, 2);
    await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const service = local.references as any; await service.readiness;
    savedDecoderSha256 = service.binary?.sha256; assert(savedDecoderSha256);
    service.binary = runtime === 'source' ? undefined : { path: '/unavailable/audio-discovery', sha256: 'a'.repeat(64) };
    currentDecoderSha256 = service.binary?.sha256;
    const spawnBefore = service.executor.spawn;
    service.executor.spawn = (...args: unknown[]) => {
      readPhaseExecutions.push(JSON.stringify(args)); assert.fail('Saved audio discovery must not spawn media');
    };
    phase = 'discover-load'; last = '';
    let read = await run('找回已选原片保存的音频观测，读完全部未知与记录，并定位原始样本。');
    for (let n = 0; read.status === 'failed' && n < 3; n++) {
      assert.match(read.error!, /单次运行 12 轮上限/);
      read = await run('继续读取剩余原观测，按已显示游标续页。', sessions[1]);
    }
    assert.equal(read.status, 'completed', read.error); assert.equal(phase, 'done');
    savedAfter = await saved(); assert.deepEqual(savedAfter, savedBefore);
    assetsAfter = api.store.list('asset', owner); assert.deepEqual(assetsAfter, assetsBefore);
    assert.notEqual(sessions[0], sessions[1]); assert.equal(perceptions.length, 2);
    assert(effects.slice(restartEffectOffset).every(e => e.method === 'GET'));
    assert.equal(visible.flatMap(v => v.page.rows).filter(r => r.kind === 'observation').length, 6);
    assert.equal(visible.flatMap(v => v.page.rows).filter(r => r.kind === 'unknown').length, 4);
    assert.equal(visible.flatMap(v => v.page.rows).filter(r => r.kind === 'normalization').length, 4);
    assert.equal(api.store.list('generation', owner).length, 0); assert.equal(local.store.list('playtest', owner).length, 0);
    assert.deepEqual(readPhaseExecutions, []); service.executor.spawn = spawnBefore; passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-saved-reference-audio-discovery-v1', runtime, root, owner, project, reference, sessions, runs,
      wires, gatewayWires, perceptions, effects, restartEffectOffset, visible, discovered, chosen,
      savedBefore, savedAfter, assetsBefore, assetsAfter, sourceAtStart, sourceAtEnd, errors, passed,
      decoderMode, savedDecoderSha256, currentDecoderSha256, readPhaseExecutions, readPhaseExecutorMethod: 'spawn',
      fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, pages: visible.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
