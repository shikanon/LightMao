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
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const monitored = ['apps/agent/reference-video-page.ts', 'apps/agent/reference-media.ts',
  'apps/agent/saved-reference-video-window.ts', 'apps/agent/video-evidence.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/video-observation-times.ts', 'apps/agent/tool-context.ts',
  'apps/agent/video-observation-investigation.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'packages/shared/game-development-skills.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/reference-video-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('ordinary Main discovers and reads all original video observations after actual restart without old IDs', {
  timeout: 120000,
}, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_VIDEO_DISCOVERY_TEST === '1' ? 'dist' : 'source';
  const decoderMode = process.env.LIGHTMAO_SAVED_VIDEO_DECODER_TEST ?? 'original';
  assert(['original', 'missing', 'changed'].includes(decoderMode));
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-reference-video-main-'));
  const sourceAtStart = await sources(), original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], errors: string[] = [], visible: any[] = [];
  const runs: Run[] = [], sessions: string[] = [];
  let owner = '', passed = false, phase = 'seed-load', last = '', reference: any, project: any;
  let cursor: number | null = 0, inventorySha256 = '', windowIndex = 0, chosen: any;
  const discovered: any[] = []; let restartEffectOffset = 0;
  let savedDecoderSha256: string | undefined, currentDecoderSha256: string | undefined;
  const readPhaseExecutions: string[] = [];
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const prompt = JSON.parse(body.messages.at(-1).content.find((p: any) => p.type === 'text').text);
        assert.equal(prompt.evidence.length, 1); const clip = prompt.evidence[0];
        const reply = JSON.stringify({ choices: [{ message: { content: JSON.stringify({
          summary: 'Authored unpaid video transport fixture; no fidelity verdict.',
          observations: Array.from({ length: 3 }, (_, index) => ({ evidenceId: clip.id, confidence: .5,
            text: 'Original fixture observation ' + index,
            timeBasis: 'clip-relative', startSeconds: index / 10, endSeconds: (index + 1) / 10 })),
          unknowns: ['Full game, motion and synchronization are unverified.'],
        }) }, finish_reason: 'stop' }] });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 20, 'Use existing Main budget');
      const wire: any = { phase, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last); assert(m, last);
        return text(m.content);
      };
      const page = () => {
        const source = message();
        const p = source.split('\n').map(line => { try { return JSON.parse(line); } catch {} })
          .find(p => p?.protocol?.startsWith('lightmao-reference-video-'));
        assert(p, source); assert(p.rows.length > 0); assert.equal(p.offset, cursor);
        assert.equal(p.nextOffset, p.offset + p.rows.length < p.total ? p.offset + p.rows.length : null);
        visible.push({ sourceWireSha256: wire.sha256, text: source, page: p, toolCallId: last });
        inventorySha256 ||= p.inventorySha256; assert.equal(p.inventorySha256, inventorySha256);
        cursor = p.nextOffset; return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'seed-load' || phase === 'discover-load') {
        if (phase === 'discover-load') {
          const context = JSON.stringify(body.messages);
          assert(!context.includes('video-observation:')); assert(!context.includes('windowIntentId='));
          assert(!context.includes('seed-a')); assert(!context.includes('seed-b'));
        }
        call = [phase, 'load_capabilities', { groups: ['perception'] }];
        phase = phase === 'seed-load' ? 'seed-a' : 'index';
      } else if (phase === 'seed-a' || phase === 'seed-b') {
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'vision',
          videoWindow: { startSeconds: phase === 'seed-a' ? 12 : 14.5, durationSeconds: .4, fps: 2 } }];
        phase = phase === 'seed-a' ? 'seed-b' : 'seed-done';
      } else if (phase === 'seed-done') {
        assert(message().includes('windowIntentId='));
      } else if (phase === 'index') {
        assert(JSON.stringify(body.tools).includes('video_windows'));
        call = ['index', 'list_references', {}]; phase = 'windows';
      } else if (phase === 'windows') {
        if (last === 'index') {
          assert(message().includes(reference.id)); assert(message().includes('savedVideoWindows'));
        } else {
          const p = page(); assert.equal(p.total, 2); discovered.push(...p.rows);
          if (cursor === null) { phase = 'observations'; cursor = 0; inventorySha256 = ''; }
        }
        if (phase === 'windows') call = ['window-' + cursor, 'list_references', {
          view: 'video_windows', referenceId: reference.id, offset: cursor, limit: 16,
          ...(cursor ? { inventorySha256 } : {}),
        }];
      }
      if (phase === 'observations') {
        if (last.startsWith('observation-')) {
          const p = page(); assert.equal(p.observationCount, 3); assert.equal(p.unknownCount, 1);
          if (cursor === null) { windowIndex++; cursor = 0; inventorySha256 = ''; }
        }
        if (windowIndex < discovered.length) call = ['observation-' + windowIndex + '-' + cursor,
          'list_references', { ...discovered[windowIndex].read.parameters, offset: cursor, limit: 16,
            ...(cursor ? { inventorySha256 } : {}) }];
        else {
          const original = visible.flatMap(v => v.page.rows.map((r: any) => ({ jobId: v.page.jobId, ...r })));
          chosen = original.find(r => r.kind === 'observation' && r.observationIndex === 2 &&
            r.observation.startSeconds > 14.5); assert(chosen);
          cursor = 0;
          call = ['original-pts-0', 'list_references', { view: 'video_observation', referenceId: reference.id,
            videoObservation: { jobId: chosen.jobId, observationIndex: chosen.observationIndex }, offset: cursor, limit: 16 }];
          phase = 'times';
        }
      } else if (phase === 'times' && last.startsWith('original-pts-')) {
        const p = JSON.parse(message().slice(message().indexOf('{'), message().lastIndexOf('}') + 1));
        assert.equal(p.version, 'video-observation-times-v1'); assert.equal(p.status, 'mapped');
        assert.equal(p.observationIndex, 2); assert(p.rows.length > 0); assert.equal(p.offset, cursor);
        visible.push({ sourceWireSha256: wire.sha256, text: message(), page: p, toolCallId: last });
        cursor = p.nextOffset;
        if (cursor !== null) call = ['original-pts-' + cursor, 'list_references', {
          view: 'video_observation', referenceId: reference.id,
          videoObservation: { jobId: chosen.jobId, observationIndex: chosen.observationIndex }, offset: cursor, limit: 16 }];
        else phase = 'done';
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]), call[1]);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '已回读原片的保存观测；完整游戏复刻尚未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('Authored fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'explicit-unpaid-video-discovery',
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
  const saved = () => ['reference-media', 'video-observation-intent', 'reference-frame-export-intent',
    'reference-derived-asset-grant'].map(kind => ({ kind, records: local.store.list(kind, owner) }));
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid saved video discovery', engine: 'Web' } })).json();
    reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
      (async function* () { yield original; })());
    reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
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
    assert.equal((await run('分析已选原片两个短时连续视频窗口，保留原观察。')).status, 'completed');
    savedBefore = saved(); assetsBefore = api.store.list('asset', owner);
    restartEffectOffset = effects.length; assert.equal(perceptions.length, 2);
    await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const referenceService = local.references as any;
    await referenceService.readiness;
    savedDecoderSha256 = referenceService.binary?.sha256; assert(savedDecoderSha256);
    if (decoderMode === 'missing') referenceService.binary = undefined;
    if (decoderMode === 'changed') referenceService.binary = { path: '/unavailable/saved-video-test', sha256: 'a'.repeat(64) };
    currentDecoderSha256 = referenceService.binary?.sha256;
    if (decoderMode !== 'original') assert.notEqual(currentDecoderSha256, savedDecoderSha256);
    const spawnBefore = referenceService.executor.spawn;
    referenceService.executor.spawn = (...args: unknown[]) => {
      readPhaseExecutions.push(JSON.stringify(args)); assert.fail('Saved reference read must not execute media');
    };
    phase = 'discover-load'; last = '';
    const discovery = await run('找回已选原片保存的连续视频观测，并定位其中一条观测的原始帧，不重新分析。');
    assert.equal(discovery.status, 'failed'); assert.match(discovery.error!, /单次运行 12 轮上限/);
    const continued = await run('继续回读上一轮已保存的剩余帧页，保留原失败和未知，不重新分析。', sessions[1]);
    assert.equal(continued.status, 'completed', continued.error);
    savedAfter = saved(); assert.deepEqual(savedAfter, savedBefore); assert.notEqual(sessions[0], sessions[1]);
    assert.equal(perceptions.length, 2); assert.equal(api.store.list('generation', owner).length, 0);
    assetsAfter = api.store.list('asset', owner); assert.deepEqual(assetsAfter, assetsBefore);
    assert(effects.slice(restartEffectOffset).every(e => e.method === 'GET'));
    assert.equal(visible.flatMap(v => v.page.rows).filter(r => r.kind === 'observation').length, 6);
    assert.equal(visible.flatMap(v => v.page.rows).filter(r => r.kind === 'unknown').length, 2);
    assert.equal(visible.filter(v => v.page.version).flatMap(v => v.page.rows).length, 3);
    assert.equal(visible.at(-1).page.nextOffset, null);
    assert(visible.some(v => v.page.contextOmittedRows > 0)); assert.deepEqual(readPhaseExecutions, []);
    referenceService.executor.spawn = spawnBefore;
    passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-saved-reference-video-discovery-v1', runtime, root, owner, project, reference, sessions, runs,
      wires, gatewayWires, perceptions, effects, restartEffectOffset, visible, discovered, chosen,
      savedBefore, savedAfter, assetsBefore, assetsAfter, sourceAtStart, sourceAtEnd, errors, passed,
      decoderMode, savedDecoderSha256, currentDecoderSha256, readPhaseExecutions, readPhaseExecutorMethod: 'spawn',
      fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
      grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, pages: visible.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
