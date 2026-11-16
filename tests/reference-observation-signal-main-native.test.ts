// Ordinary source/built Main, actual supplied recording and native ffmpeg.
// Model/SSE replies are explicit local unbilled controls, not fidelity claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, realpath, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const monitored = ['apps/agent/reference-audio-observation-signal.ts', 'apps/agent/reference-audio-container.ts',
  'apps/agent/reference-original-audio.ts', 'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/tool-context.ts', 'apps/agent/reference-window-contract.ts', 'apps/agent/reference-audio-page.ts',
  'apps/agent/audiovisual-audio-signal.ts', 'packages/shared/wav.ts',
  'packages/shared/game-development-skills.ts', 'packages/shared/model-budget.ts',
  'packages/shared/agent-model-routing.ts', 'dist/agent/server.js', 'dist/api/server.js',
  'dist/runtime/file-worker.cjs', 'tests/reference-observation-signal-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const value = (v: any) => JSON.parse(v.content[0].text);

test('fresh ordinary Main addresses sealed original signal from saved audio observations after restart',
  { timeout: 180000 }, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_OBSERVATION_SIGNAL_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-observation-signal-main-'));
  const sourceAtStart = await sources(), original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], perceptions: any[] = [], visible: any[] = [], effects: any[] = [], errors: string[] = [];
  const runs: Run[] = [], sessions: string[] = [], pages: any[] = [], signals: any[] = [], negative: any[] = [];
  const readPhaseExecutions: any[] = [];
  let owner = '', reference: any, project: any, nativeWindow: any, parent: any, chosen: any, audioSignal: any;
  let phase = 'seed-load', last = '', passed = false, restartEffectOffset = 0, nativeJobId = '';
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const clip = JSON.parse(body.messages[1].content[0].text).evidence[0];
        assert.equal(clip.id, 'reference-audio'); assert.equal(clip.clock.clock, 'decoded-frame-order');
        const middle = Math.floor(clip.clock.frameCount / 2) / 24000;
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          summary: 'Explicit unpaid observation control.',
          observations: [
            { evidenceId: clip.id, text: 'Authored interval.', confidence: .5,
              startSeconds: 0, startSeconds_legacy: 0, endSeconds: clip.durationSeconds },
            { evidenceId: clip.id, text: 'Authored point.', confidence: .5, startSeconds: middle },
            { evidenceId: clip.id, text: 'Unknown time.', confidence: .5 },
            { evidenceId: clip.id, text: 'Exclusive endpoint.', confidence: .5, startSeconds: clip.durationSeconds },
            { evidenceId: clip.id, text: 'Unknown interval.', confidence: .5 },
            { evidenceId: clip.id, text: 'Long observation stays in the original archive. '.repeat(28),
              confidence: .5, startSeconds: middle },
          ],
          unknowns: ['Event identity unknown.', 'Timing and full-game fidelity unverified.'],
        }) } }] });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 26);
      const wire: any = { phase, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last); assert(m, last);
        return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text')
          .map((p: any) => p.text).join('\n');
      };
      const page = (version?: string) => {
        const text = message(), p = text.split('\n').map((line: string) => {
          try { return JSON.parse(line); } catch {}
        }).find((p: any) => p && (version ? p.version === version : p.protocol?.includes('reference-audio')));
        assert(p, text); assert(JSON.stringify(p).length <= 1580);
        assert.equal(p.acceptance, false);
        visible.push({ wireSha256: wire.sha256, toolCallId: last, text, page: p }); return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'seed-load' || phase === 'read-load') {
        call = [phase, 'load_capabilities', { groups: ['perception'] }];
        phase = phase === 'seed-load' ? 'seed-window' : 'read-windows';
      } else if (phase === 'seed-window') {
        call = [phase, 'list_references', { view: 'audio_timeline', referenceId: reference.id, timelineView: 'segments' }];
        phase = 'seed-native';
      } else if (phase === 'seed-native') {
        const p = JSON.parse(message().split('\n')[1]); nativeWindow = structuredClone(p.selections[0]);
        nativeWindow.native.firstSample++; nativeWindow.native.startPtsSample++;
        nativeWindow.native.endPtsSample = nativeWindow.native.startPtsSample + 1916;
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'audio', audioWindow: nativeWindow }];
        phase = 'seed-native-wait';
      } else if (phase === 'seed-native-wait' || phase === 'seed-normal-wait') {
        const id = JSON.parse(message().split('\n')[1]).id;
        if (phase === 'seed-native-wait') nativeJobId = id;
        call = [phase, 'get_perception_result', { jobId: id, waitSeconds: 25 }];
        phase = phase === 'seed-native-wait' ? 'seed-normal' : 'seed-parent';
      } else if (phase === 'seed-normal') {
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'audio',
          audioWindow: { startSeconds: .201, durationSeconds: 1.001 } }]; phase = 'seed-normal-wait';
      } else if (phase === 'seed-parent') {
        call = [phase, 'list_references', { view: 'audio_signal_parent', referenceId: reference.id }]; phase = 'seed-done';
      } else if (phase === 'seed-done') {
        parent = page('reference-original-audio-parent-page-v1').parent;
      } else if (phase === 'read-windows') {
        assert(JSON.stringify(body.tools).includes('audio_observation_signal'));
        call = [phase, 'list_references', { view: 'audio_windows', referenceId: reference.id }]; phase = 'read-observation';
      } else if (phase === 'read-observation') {
        const p = page(); chosen = p.rows.find((r: any) => r.jobId === nativeJobId); assert(chosen, JSON.stringify(p));
        call = [phase, 'list_references', chosen.read.parameters]; phase = 'read-address';
      } else if (phase === 'read-address') {
        const p = page(), row = p.rows.find((r: any) => r.kind === 'observation' && r.observationIndex === 0); assert(row);
        call = [phase, 'list_references', { view: 'audio_observation_signal', referenceId: reference.id,
          audioObservation: { jobId: p.jobId, observationIndex: row.observationIndex } }]; phase = 'read-signal';
      } else if (phase === 'read-signal') {
        const p = page('reference-audio-observation-signal-v1');
        assert.equal(p.status, 'mapped'); assert.equal(p.rows.length, 1, JSON.stringify(p));
        assert.deepEqual(p.unknowns, ['Event identity unknown.', 'Timing and full-game fidelity unverified.']);
        assert.equal(p.observation.text, 'Authored interval.');
        assert.equal(p.nextOffset, null); assert.equal(p.signalParent.parentReceiptId, parent.id);
        audioSignal = { parentReceiptId: p.signalParent.parentReceiptId,
          parentReceiptSha256: p.signalParent.parentReceiptSha256, ...p.rows[0].audioSignal,
          blockSamples: 128, rmsThreshold: .02 };
        call = [phase, 'list_references', { view: 'audio_signal', referenceId: reference.id, audioSignal }]; phase = 'read-signal-next';
      } else if (phase === 'read-signal-next') {
        const p = page('reference-original-audio-signal-page-v1'); assert(p.rows.length > 0); assert(p.nextOffset > 0);
        assert.equal(p.nextOffset, p.offset + p.rows.length);
        call = [phase, 'list_references', { view: 'audio_signal', referenceId: reference.id,
          audioSignal, offset: p.nextOffset }]; phase = 'read-long';
      } else if (phase === 'read-long') {
        const p = page('reference-original-audio-signal-page-v1'); assert(p.rows.length > 0);
        call = [phase, 'list_references', { view: 'audio_observation_signal', referenceId: reference.id,
          audioObservation: { jobId: nativeJobId, observationIndex: 5 } }]; phase = 'read-done';
      } else if (phase === 'read-done') {
        const p = page('reference-audio-observation-signal-v1');
        assert.equal(p.rows.length, 0); assert.equal(p.observationOmitted, true);
        assert.equal(p.contextOmittedRows, 1); assert.equal(p.nextOffset, 0);
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]));
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '原观察已关联原信号；游戏事件、精确起点、同步和完整复刻仍未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('Unpaid native address control failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-observation-signal',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/(?:perception|assets|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode, request: req.body,
      response: typeof payload === 'string' ? payload : undefined,
    }); return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiUrl = api.app.listeningOrigin;
  let local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl, tickMs: 3600000 });
  let savedBefore: any, savedAfter: any;
  const folder = () => join(root, 'agent/reference-media', sha(owner), reference.id);
  const snapshot = async () => ({
    records: ['reference-media', 'reference-window-observation-intent', 'reference-audio-timeline', 'reference-original-audio']
      .map(kind => ({ kind, records: local.store.list(kind, owner) })),
    jobs: api.store.list('perception-job', owner), assets: api.store.list('asset', owner),
    files: await Promise.all(['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
      'audio-container-v2/audio.wav', 'reference-original-audio-v1/receipt.json',
      'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav'].map(async name => {
      const path = join(folder(), name), b = await readFile(path); return { path, sha256: sha(b), bytes: b.length };
    })),
  });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Explicit native original observation address control', engine: 'Web' } })).json();
    await local.app.listen({ host: '127.0.0.1', port: 0 });
    const form = new FormData(); form.append('file', new Blob([original], { type: 'video/mp4' }), 'original.mp4');
    const upload = await fetch(local.app.listeningOrigin + `/local/projects/${project.id}/references`,
      { method: 'POST', headers, body: form });
    assert.equal(upload.status, 202, await upload.clone().text());
    reference = await local.references.wait(owner, (await upload.json() as any).id);
    assert.equal(reference.status, 'ready'); assert.equal(reference.sha256, sha(original));
    const run = async () => {
      const sessionId = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json().id; sessions.push(sessionId);
      const response = await local.app.inject({ method: 'POST', url: `/local/sessions/${sessionId}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id],
          prompt: phase === 'seed-load' ? '保存所选原片音频窗口与原音轨，保留真实身份及未知。'
            : '找回所选原片音频观察，核对原音轨读取位置，再检查信号；保留未知。' } });
      assert.equal(response.statusCode, 200, response.body); const r: Run = response.json();
      const deadline = Date.now() + 60000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', r.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); const final = local.store.get<Run>('run', r.id, owner)!;
      runs.push(final); assert.equal(final.status, 'completed', final.error);
    };
    await run(); savedBefore = await snapshot(); restartEffectOffset = effects.length;
    assert.equal(perceptions.length, 2); await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const service = local.references as any; await service.readiness;
    service.binary = runtime === 'source' ? undefined : { path: '/unavailable/address-decoder', sha256: 'a'.repeat(64) };
    const spawn = service.executor.spawn;
    service.executor.spawn = (...args: unknown[]) => { readPhaseExecutions.push(args); assert.fail('Read cannot spawn or decode'); };
    phase = 'read-load'; last = ''; await run();
    const tools = (account = owner, selected = new Set([reference.id])) => createPerceptionTools({
      references: local.references, playtests: local.playtests, owner: account, project: project.id,
      session: sessions[1], run: runs[1].id, token: login.token, allowed: ['list_references'],
      referenceIds: selected, runs: new Set(runs.map(r => r.id)),
    }).find(t => t.name === 'list_references')!;
    const args = { view: 'audio_observation_signal', referenceId: reference.id,
      audioObservation: { jobId: nativeJobId, observationIndex: 0 }, offset: 0, limit: 16 };
    const read = async (a: any = args, tool = tools()) => value(await tool.execute('direct-native-control', a));
    for (const intent of local.store.list<any>('reference-window-observation-intent', owner)) {
      for (let i = 0; i < 6; i++) {
        const p = await read({ ...args, audioObservation: { jobId: intent.jobId, observationIndex: i } });
        assert(!p.error, p.error); pages.push(p);
        if ([0, 1, 5].includes(i)) {
          assert.equal(p.status, 'mapped'); assert.equal(p.rows.length, 1); assert(p.rows[0].audioSignal);
          if (i !== 0) assert.equal(p.rows[0].audioSignal.endSample - p.rows[0].audioSignal.startSample, 1);
        } else { assert.equal(p.status, 'unmapped'); assert.equal(p.rows.length, 0); }
      }
    }
    for (let at = 0; ;) {
      const p = await read({ view: 'audio_signal', referenceId: reference.id, audioSignal, offset: at });
      assert(!p.error, p.error); signals.push(p); if (p.nextOffset === null) break; at = p.nextOffset;
    }
    const refuse = async (name: string, a: any = args, tool = tools()) => {
      const p = await read(a, tool); assert(p.error, name); negative.push({ name, result: p });
    };
    await refuse('unselected-reference', args, tools(owner, new Set()));
    await refuse('external-account', args, tools(randomUUID()));
    await refuse('unknown-job', { ...args, audioObservation: { jobId: randomUUID(), observationIndex: 0 } });
    await refuse('missing-observation-index', { ...args, audioObservation: { jobId: nativeJobId } });
    await refuse('offset-outside-page', { ...args, offset: 2 });
    await refuse('limit-over-cap', { ...args, limit: 17 });
    const originalJob = api.store.get<any>('perception-job', nativeJobId, owner);
    // Explicit canonical-response boundary control. The real POST above
    // correctly rejects evidence IDs that are not in its manifest.
    try {
      const result = structuredClone(originalJob.result); result.observations[0].evidenceId = 'different-audio';
      api.store.put('perception-job', owner, { ...originalJob, result, outputSha256: hash(result) });
      const p = await read(); assert.equal(p.status, 'unmapped'); assert.equal(p.rows.length, 0);
      negative.push({ name: 'different-evidence-response-control', result: p });
    } finally { api.store.put('perception-job', owner, originalJob); }
    const originalRead = service.readOriginalForWindow.bind(service);
    let readCount = 0;
    service.readOriginalForWindow = async (...params: any[]) => { readCount++; return originalRead(...params); };
    for (const [name, extra] of [['mixed-signal', { audioSignal }], ['mixed-timeline', { timelineView: 'frames' }],
      ['mixed-inventory', { inventorySha256: 'a'.repeat(64) }], ['mixed-video', { videoObservation: { jobId: randomUUID() } }],
      ['mixed-still', { stillObservation: { jobId: randomUUID() } }]] as const)
      await refuse(name, { ...args, ...extra });
    assert.equal(readCount, 0); service.readOriginalForWindow = originalRead;
    const originalRecord = local.store.get<any>('reference-original-audio', parent.id, owner);
    try {
      local.store.db.prepare('DELETE FROM records WHERE kind=? AND id=? AND owner=?')
        .run('reference-original-audio', parent.id, owner);
      const p = await read(); assert.equal(p.status, 'unmapped'); assert.equal(p.reason, 'original-parent-not-sealed');
      negative.push({ name: 'missing-parent-not-decoded', result: p });
    } finally { local.store.put('reference-original-audio', owner, originalRecord); }
    const receiptPath = join(folder(), 'reference-original-audio-v1/receipt.json'), receiptBytes = await readFile(receiptPath);
    const { manifestSha256: _, ...body } = originalRecord;
    const changedBody = { ...body, decoderSha256: 'b'.repeat(64) }, changed = { ...changedBody, manifestSha256: hash(changedBody) };
    try {
      await writeFile(receiptPath, JSON.stringify(changed)); local.store.put('reference-original-audio', owner, changed);
      const p = await read(); assert.equal(p.status, 'unmapped'); assert.equal(p.reason, 'independent-parent-identity-mismatch');
      negative.push({ name: 'different-sealed-decoder', result: p });
    } finally { await writeFile(receiptPath, receiptBytes); local.store.put('reference-original-audio', owner, originalRecord); }
    for (const name of ['original', 'audio-container-v2/receipt.json', 'audio-container-v2/native-frames.json',
      'audio-container-v2/audio.wav', 'reference-original-audio-v1/receipt.json',
      'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav']) {
      const path = join(folder(), name), bytes = await readFile(path), changed = Buffer.from(bytes); changed[changed.length - 1] ^= 1;
      try { await writeFile(path, changed); await refuse('changed-' + name); }
      finally { await writeFile(path, bytes); }
    }
    // Count a successful read, then mutate at precisely its final original
    // read to exercise the final bundle/record checks, not an earlier read.
    service.readOriginalForWindow = async (...params: any[]) => { readCount++; return originalRead(...params); };
    readCount = 0; assert.equal((await read()).status, 'mapped'); const lastReadCount = readCount;
    service.readOriginalForWindow = originalRead;
    for (const name of ['original', 'audio-container-v2/audio.wav', 'reference-original-audio-v1/audio.wav']) {
      const path = join(folder(), name), bytes = await readFile(path); readCount = 0;
      service.readOriginalForWindow = async (...params: any[]) => {
        const result = await originalRead(...params); readCount++;
        if (readCount === lastReadCount) { const changed = Buffer.from(bytes); changed[changed.length - 1] ^= 1;
          await writeFile(path, changed); }
        return result;
      };
      try { await refuse('changed-at-final-source-read-' + name); }
      finally { service.readOriginalForWindow = originalRead; await writeFile(path, bytes); }
    }
    const intent = local.store.list<any>('reference-window-observation-intent', owner).find(i => i.jobId === nativeJobId);
    readCount = 0;
    service.readOriginalForWindow = async (...params: any[]) => {
      const result = await originalRead(...params); readCount++;
      if (readCount === lastReadCount) local.store.put('reference-window-observation-intent', owner, { ...intent, status: 'failed' });
      return result;
    };
    try { await refuse('intent-changed-at-final-source-read'); }
    finally { service.readOriginalForWindow = originalRead; local.store.put('reference-window-observation-intent', owner, intent); }
    savedAfter = await snapshot(); assert.deepEqual(savedAfter, savedBefore);
    assert.deepEqual(readPhaseExecutions, []); service.executor.spawn = spawn;
    assert.equal(perceptions.length, 2); assert(effects.slice(restartEffectOffset).every(e => e.method === 'GET'));
    assert.equal(local.store.list('playtest', owner).length, 0); assert.equal(api.store.list('generation', owner).length, 0);
    passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-reference-observation-signal-main-v1', runtime, root, apiUrl, owner, project, reference, sessions, runs,
      wires, gatewayWires, perceptions, visible, effects, restartEffectOffset, parent, nativeWindow, nativeJobId, audioSignal,
      pages, signals, negative, savedBefore, savedAfter, sourceAtStart, sourceAtEnd, errors, passed, readPhaseExecutions,
      fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, pages: pages.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
