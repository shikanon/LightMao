// Real supplied recording, ordinary Main transport and native ffmpeg. All
// streamed replies are explicit local unbilled controls, not model judgements.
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
const monitored = ['apps/agent/reference-original-audio.ts', 'apps/agent/audiovisual-audio-signal.ts',
  'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts', 'apps/agent/tool-context.ts',
  'packages/shared/wav.ts', 'packages/shared/game-development-skills.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
  'tests/reference-original-audio-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));
const toolValue = (v: any) => JSON.parse(v.content[0].text);

test('ordinary Main reads original reference PCM signal, then reads without a decoder after restart',
  { timeout: 180000 }, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_ORIGINAL_AUDIO_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-original-audio-main-'));
  const sourceAtStart = await sources(), original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], effects: any[] = [], visible: any[] = [], errors: string[] = [];
  const runs: Run[] = [], sessions: string[] = [], negative: any[] = [], pages: any[] = [];
  let phase = 'load', last = '', round = 'acquire', owner = '', project: any, reference: any;
  let parent: any, selection: any, cursor = 0, identity = '', passed = false;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      assert.equal(body.stream, true, 'No perception or other model request is permitted');
      assert(wires.length < 14);
      const wire: any = { phase, round, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last);
        assert(m, last);
        return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text')
          .map((p: any) => p.text).join('\n');
      };
      const page = () => {
        const text = message(), p = text.split('\n').map((s: string) => {
          try { return JSON.parse(s); } catch {}
        }).find((p: any) => p?.version?.startsWith('reference-original-audio-'));
        assert(p, text); assert(JSON.stringify(p).length <= 1580); assert.equal(p.acceptance, false);
        assert.equal(p.eventIdentity, 'unknown'); assert.equal(p.semanticSynchronization, 'unverified');
        visible.push({ wireSha256: wire.sha256, toolCallId: last, page: p, text }); return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'load') {
        call = [round + '-load', 'load_capabilities', { groups: ['perception'] }]; phase = 'parent';
      } else if (phase === 'parent') {
        assert(JSON.stringify(body.tools).includes('audio_signal_parent'));
        call = [round + '-parent', 'list_references', { view: 'audio_signal_parent', referenceId: reference.id }];
        phase = 'signal';
      } else if (phase === 'signal') {
        const p = page(); assert.equal(p.version, 'reference-original-audio-parent-page-v1');
        if (parent) assert.deepEqual(p.parent, parent); else parent = p.parent;
        assert.equal(p.nextOffset, p.rows.length < p.total ? p.rows.length : null);
        const start = Math.min(parent.frameCount - parent.sampleRate, parent.sampleRate * 61 + 1);
        selection = { parentReceiptId: parent.id, parentReceiptSha256: parent.manifestSha256,
          startSample: start, endSample: start + parent.sampleRate, blockSamples: 480, rmsThreshold: .02 };
        cursor = 0;
        call = [round + '-signal0', 'list_references', { view: 'audio_signal', referenceId: reference.id,
          audioSignal: selection, offset: cursor, limit: 16 }]; phase = 'signal-next';
      } else if (phase === 'signal-next') {
        const p = page(); assert.equal(p.offset, cursor); assert(p.rows.length > 0);
        identity ||= p.pageIdentitySha256; assert.equal(p.pageIdentitySha256, identity);
        assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
        assert.equal(p.contextOmittedRows, 16 - p.rows.length); cursor = p.nextOffset;
        call = [round + '-signal1', 'list_references', { view: 'audio_signal', referenceId: reference.id,
          audioSignal: selection, offset: cursor, limit: 16 }]; phase = 'done';
      } else {
        const p = page(); assert.equal(p.offset, cursor); assert(p.rows.length > 0);
        assert.equal(p.pageIdentitySha256, identity);
        assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]), call[1]);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] } :
        { role: 'assistant', content: '原音轨信号已读取；事件同一、精确起点及全游戏保真尚未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack! : String(e));
      res.writeHead(500).end('Explicit local original audio fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-original-audio',
    arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
  const gatewayWires = captureNativeGatewayBodies(api.app);
  api.app.addHook('onSend', async (req, reply, payload) => {
    if (/^\/api\/(?:perception|assets|generations)(?:\/|$)/u.test(req.url)) effects.push({
      method: req.method, url: req.url, status: reply.statusCode,
      response: typeof payload === 'string' ? payload : undefined,
    }); return payload;
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  let local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
  let savedBefore: any, savedAfter: any, assetsBefore: any, assetsAfter: any;
  const readPhaseExecutions: any[] = [], originalReadCounts: any[] = [];
  const saved = async () => {
    const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
    return { records: ['reference-media', 'reference-original-audio', 'reference-audio-timeline',
      'reference-window-observation-intent'].map(kind => ({ kind, records: local.store.list(kind, owner) })),
    files: await Promise.all(['original', 'reference-original-audio-v1/receipt.json',
      'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav'].map(async name => {
      const path = join(folder, name), bytes = await readFile(path); return { path, sha256: sha(bytes), bytes: bytes.length };
    })) };
  };
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Original supplied recording signal control', engine: 'Web' } })).json();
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
          prompt: '读取已选录屏的原始音轨信号，保留真实采样时钟、来源与未知。' } });
      assert.equal(response.statusCode, 200, response.body); const r: Run = response.json();
      const deadline = Date.now() + 60000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', r.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); const final = local.store.get<Run>('run', r.id, owner)!;
      runs.push(final); assert.equal(final.status, 'completed', final.error);
    };
    await run(); savedBefore = await saved(); assetsBefore = api.store.list('asset', owner);
    assert.equal(local.store.list('reference-original-audio', owner).length, 1);
    assert.equal(local.store.list('reference-audio-timeline', owner).length, 0);
    await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const service = local.references as any; await service.readiness; service.binary = undefined;
    const spawn = service.executor.spawn;
    service.executor.spawn = (...args: unknown[]) => {
      readPhaseExecutions.push(args); assert.fail('An existing original seal must never decode or spawn');
    };
    round = 'read-after-restart'; phase = 'load'; last = ''; await run();
    const tools = (account = owner, selected = new Set([reference.id])) => createPerceptionTools({
      references: local.references, playtests: local.playtests, owner: account, project: project.id,
      session: sessions[1], run: runs[1].id, token: login.token, allowed: ['list_references'], runs: new Set(runs.map(r => r.id)),
      referenceIds: selected,
    }).find(t => t.name === 'list_references')!;
    const args = { view: 'audio_signal', referenceId: reference.id, audioSignal: selection, offset: 0, limit: 16 };
    const read = async (a: any = args, tool = tools()) => toolValue(await tool.execute('local-control', a));
    for (let at = 0; ;) {
      const p = await read({ ...args, offset: at }); assert(!p.error, p.error); pages.push(p);
      if (p.nextOffset === null) break; at = p.nextOffset;
    }
    assert(pages.length >= 4); assert.equal(pages[0].pageIdentitySha256, identity);
    const refuse = async (name: string, a: any = args, tool = tools()) => {
      const p = await read(a, tool); assert(p.error, name); negative.push({ name, result: p });
    };
    await refuse('unselected-reference', args, tools(owner, new Set()));
    await refuse('external-account', args, tools(randomUUID()));
    await refuse('wrong-parent-id', { ...args, audioSignal: { ...selection, parentReceiptId: 'a'.repeat(64) } });
    await refuse('wrong-parent-sha', { ...args, audioSignal: { ...selection, parentReceiptSha256: 'a'.repeat(64) } });
    await refuse('empty-window', { ...args, audioSignal: { ...selection, endSample: selection.startSample } });
    await refuse('outside-parent', { ...args, audioSignal: { ...selection, endSample: parent.frameCount + 1 } });
    await refuse('window-longer-than-12s', { ...args,
      audioSignal: { ...selection, startSample: 0, endSample: parent.sampleRate * 13 } });
    await refuse('zero-threshold', { ...args, audioSignal: { ...selection, rmsThreshold: 0 } });
    await refuse('noninteger-sample', { ...args, audioSignal: { ...selection, startSample: .5 } });
    await refuse('too-many-rows', { ...args, audioSignal: { ...selection, blockSamples: 1 } });
    await refuse('wrong-offset', { ...args, offset: pages[0].total + 1 });
    const originalRead = service.readOriginalForWindow.bind(service);
    service.readOriginalForWindow = async (...params: any[]) => {
      originalReadCounts.push(params[1].id); return originalRead(...params);
    };
    const readCount = originalReadCounts.length;
    await refuse('mixed-observation', { ...args, audioObservation: { jobId: randomUUID() } });
    await refuse('mixed-timeline', { ...args, timelineView: 'frames' });
    await refuse('signal-on-parent-view', { ...args, view: 'audio_signal_parent' });
    await refuse('missing-signal-selection', { view: 'audio_signal', referenceId: reference.id });
    assert.equal(originalReadCounts.length, readCount, 'Mixed branches refuse before original reads');
    service.readOriginalForWindow = originalRead;
    const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
    for (const name of ['original', 'reference-original-audio-v1/receipt.json',
      'reference-original-audio-v1/frames.json', 'reference-original-audio-v1/audio.wav']) {
      const path = join(folder, name), bytes = await readFile(path), changed = Buffer.from(bytes);
      changed[changed.length - 1] ^= 1;
      try { await writeFile(path, changed); await refuse('changed-' + name); }
      finally { await writeFile(path, bytes); }
    }
    const receiptRecord = local.store.get<any>('reference-original-audio', parent.id, owner);
    try {
      local.store.db.prepare('DELETE FROM records WHERE kind=? AND id=? AND owner=?')
        .run('reference-original-audio', parent.id, owner);
      await refuse('missing-seal-does-not-decode');
    } finally { local.store.put('reference-original-audio', owner, receiptRecord); }
    const pcmPath = join(folder, 'reference-original-audio-v1/audio.wav'), pcmBytes = await readFile(pcmPath);
    let sourceReads = 0;
    service.readOriginalForWindow = async (...params: any[]) => {
      const bytes = await originalRead(...params); sourceReads++;
      if (sourceReads === 2) {
        const changed = Buffer.from(pcmBytes); changed[changed.length - 1] ^= 1;
        await writeFile(pcmPath, changed);
      }
      return bytes;
    };
    // A change made at the final source check must be checked again before
    // returning the signal. This control targets the whole read transaction.
    try { await refuse('pcm-changed-during-final-source-check'); }
    finally { service.readOriginalForWindow = originalRead; await writeFile(pcmPath, pcmBytes); }
    const sourcePath = join(folder, 'original'), sourceBytes = await readFile(sourcePath);
    sourceReads = 0;
    service.readOriginalForWindow = async (...params: any[]) => {
      const bytes = await originalRead(...params); sourceReads++;
      if (sourceReads === 2) {
        const changed = Buffer.from(sourceBytes); changed[changed.length - 1] ^= 1;
        await writeFile(sourcePath, changed);
      }
      return bytes;
    };
    try { await refuse('original-changed-during-final-source-check'); }
    finally { service.readOriginalForWindow = originalRead; await writeFile(sourcePath, sourceBytes); }
    const referenceRecord = local.store.get<any>('reference-media', reference.id, owner);
    sourceReads = 0;
    service.readOriginalForWindow = async (...params: any[]) => {
      const bytes = await originalRead(...params); sourceReads++;
      if (sourceReads === 2) local.store.put('reference-media', owner, { ...referenceRecord, status: 'interrupted' });
      return bytes;
    };
    try { await refuse('reference-record-changed-during-final-source-check'); }
    finally { service.readOriginalForWindow = originalRead; local.store.put('reference-media', owner, referenceRecord); }
    savedAfter = await saved(); assetsAfter = api.store.list('asset', owner);
    assert.deepEqual(savedAfter, savedBefore); assert.deepEqual(assetsAfter, assetsBefore);
    assert.deepEqual(readPhaseExecutions, []); service.executor.spawn = spawn;
    assert.equal(local.store.list('playtest', owner).length, 0);
    assert.equal(api.store.list('generation', owner).length, 0);
    assert(effects.every(e => e.method === 'GET'), JSON.stringify(effects));
    passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-reference-original-audio-signal-v1', runtime, root, owner, project, reference, sessions, runs,
      parent, selection, pages, visible, wires, gatewayWires, effects, negative, savedBefore, savedAfter,
      assetsBefore, assetsAfter, sourceAtStart, sourceAtEnd, errors, passed, readPhaseExecutions,
      originalReadCounts, fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, pages: pages.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
