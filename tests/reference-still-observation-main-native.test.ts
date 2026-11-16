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
const monitored = ['apps/agent/reference-still-observation-page.ts', 'apps/agent/reference-still-window-page.ts',
  'apps/agent/reference-window-contract.ts', 'apps/agent/reference-media.ts', 'apps/agent/perception-tools.ts',
  'apps/agent/tool-context.ts', 'packages/shared/game-development-skills.ts',
  'packages/shared/model-budget.ts', 'packages/shared/agent-model-routing.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/reference-still-observation-main-native.test.ts'];
const sources = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

test('fresh Main reads all original still records after restart, including oversized archive rows', { timeout: 120000 }, async () => {
  const runtime = process.env.LIGHTMAO_BUILT_STILL_OBSERVATION_TEST === '1' ? 'dist' : 'source';
  const createApi: typeof sourceApi = runtime === 'dist'
    ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
  const createLocalAgent: typeof sourceAgent = runtime === 'dist'
    ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
  const root = await realpath(await mkdtemp('/tmp/lm-still-observation-main-')), sourceAtStart = await sources();
  const original = await readFile('examples/游戏录屏.mp4');
  const wires: any[] = [], perceptions: any[] = [], effects: any[] = [], visible: any[] = [], archives: any[] = [];
  const errors: string[] = [], sessions: string[] = [], runs: Run[] = [], discovered: any[] = [], readPhaseExecutions: any[] = [];
  const recovered: any[] = [];
  let phase = 'seed-load', last = '', owner = '', project: any, reference: any, passed = false;
  let cursor: number | null = 0, inventorySha256 = '', windowIndex = 0, restartEffectOffset = 0;
  let archiveRef = '', archiveCursor = 0, archiveSha256 = '', archiveText = '';
  let savedDecoderSha256: string | undefined, currentDecoderSha256: string | undefined;
  const upstream = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString(), body = JSON.parse(raw);
      if (!body.stream) {
        const prompt = JSON.parse(body.messages.at(-1).content[0].text); assert.equal(prompt.evidence.length, 3);
        const reply = JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
          summary: 'Explicit unpaid still fixture; no game fidelity verdict.',
          observations: prompt.evidence.map((f: any, i: number) => ({
            evidenceId: f.id, text: i === 0 && perceptions.length === 0 ? '界'.repeat(1400) : 'Authored saved picture ' + i,
            confidence: .5, startSeconds: f.seconds, startSeconds_legacy: f.seconds,
          })),
          unknowns: ['Body/VFX attribution unknown.', 'All game stages, sound and synchronization unverified.'],
        }) } }] });
        perceptions.push({ body: raw, sha256: sha(raw), reply, replySha256: sha(reply) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply); return;
      }
      assert(wires.length < 50, 'Use unchanged Main budgets with ordinary continuations');
      const wire: any = { phase, body: raw, sha256: sha(raw) }; wires.push(wire);
      const message = () => {
        const m = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === last); assert(m, last);
        return typeof m.content === 'string' ? m.content : m.content.filter((p: any) => p.type === 'text')
          .map((p: any) => p.text).join('\n');
      };
      const page = () => {
        const source = message(), p = source.split('\n').map((line: string) => { try { return JSON.parse(line); } catch {} })
          .find((v: any) => v?.protocol?.startsWith('lightmao-reference-still-'));
        assert(p, source); assert.equal(p.offset, cursor); assert(JSON.stringify(p).length <= 1580);
        inventorySha256 ||= p.inventorySha256; assert.equal(p.inventorySha256, inventorySha256);
        visible.push({ sourceWireSha256: wire.sha256, text: source, page: p, toolCallId: last });
        return p;
      };
      let call: [string, string, any] | undefined;
      if (phase === 'seed-load' || phase === 'discover-load') {
        if (phase === 'discover-load') {
          assert(!JSON.stringify(body.messages).includes('reference-window:'));
          assert(!JSON.stringify(body.messages).includes('seed-a'));
        }
        call = [phase, 'load_capabilities', { groups: ['perception'] }];
        phase = phase === 'seed-load' ? 'seed-a' : 'index';
      } else if (phase === 'seed-a' || phase === 'seed-b') {
        call = [phase, 'analyze_reference', { referenceId: reference.id, purpose: 'vision',
          window: { startSeconds: phase === 'seed-a' ? 12 : 14.5, durationSeconds: .6, frameCount: 3 } }];
        phase = phase === 'seed-a' ? 'seed-b' : 'seed-result-b';
      } else if (phase === 'seed-result-b') {
        const jobId = /任务 ([a-f0-9-]{36})/u.exec(message())?.[1]; assert(jobId, message());
        call = [phase, 'get_perception_result', { jobId, waitSeconds: 25 }]; phase = 'seed-done';
      } else if (phase === 'index') {
        assert(JSON.stringify(body.tools).includes('still_observations'));
        call = ['index', 'list_references', {}]; phase = 'frames';
      } else if (phase === 'frames') {
        if (last === 'index') assert(message().includes('savedStillFrames'));
        else {
          const p = page(); assert(p.frames.length > 0); assert.equal(p.total, 6);
          discovered.push(...p.frames); cursor = p.nextOffset;
          assert.equal(cursor, p.offset + p.frames.length < p.total ? p.offset + p.frames.length : null);
          if (cursor === null) { cursor = 0; inventorySha256 = ''; phase = 'observations'; }
        }
        if (phase === 'frames') call = ['frame-' + cursor, 'list_references', {
          view: 'still_frames', referenceId: reference.id, offset: cursor,
          ...(cursor ? { inventorySha256 } : {}),
        }];
      } else if (phase === 'archive') {
        const source = message(), metadata = /\n(\{\n[\s\S]*?\n\})\n/u.exec(source);
        assert(metadata, source); const p = JSON.parse(metadata[1]);
        assert.equal(p.ref, archiveRef); assert.equal(p.view, 'result');
        assert.equal(p.offset, archiveCursor); archiveSha256 ||= p.textSha256;
        assert.equal(p.textSha256, archiveSha256);
        const text = source.slice(metadata.index + metadata[0].length);
        assert.equal(p.nextOffset, p.offset + text.length < p.totalChars ? p.offset + text.length : null);
        archives.push({ sourceWireSha256: wire.sha256, text: source, metadata: p, toolCallId: last });
        archiveText += text;
        if (p.nextOffset === null) {
          assert.equal(sha(archiveText), archiveSha256);
          const p = JSON.parse(archiveText); assert.equal(p.inventorySha256, inventorySha256);
          assert.equal(p.jobId, windows()[windowIndex].observationRead.parameters.stillObservation.jobId);
          recovered.push({ archiveRef, page: p, textSha256: archiveSha256 });
          cursor = p.nextOffset; phase = 'observations';
          if (cursor === null) { windowIndex++; cursor = 0; inventorySha256 = ''; }
        } else {
          archiveCursor = p.nextOffset;
          call = ['archive-' + archiveCursor, 'read_tool_result', {
            ref: archiveRef, view: 'result', offset: archiveCursor, limit: 1300,
          }];
        }
      }
      function windows() {
        return [...new Map(discovered.map(f => [f.observationRead.parameters.stillObservation.jobId, f])).values()];
      }
      if (phase === 'observations') {
        if (last.startsWith('observation-')) {
          const p = page(); assert.equal(p.acceptance, false);
          if (!p.rows.length) {
            assert.equal(p.nextOffset, cursor);
            archiveRef = /详情引用 ([a-f0-9]{64})/u.exec(message())?.[1] || '';
            assert(archiveRef, message()); archiveCursor = 0; archiveText = ''; archiveSha256 = '';
            call = ['archive-0', 'read_tool_result', { ref: archiveRef, view: 'result', offset: 0, limit: 1300 }];
            phase = 'archive';
          } else {
            assert.equal(p.observationCount, 3); assert.equal(p.unknownCount, 2);
            assert.equal(p.normalizationNoteCount, 3);
            cursor = p.nextOffset;
            if (cursor === null) { windowIndex++; cursor = 0; inventorySha256 = ''; }
          }
        }
        if (!call) {
          if (windowIndex < windows().length) call = ['observation-' + windowIndex + '-' + cursor,
            windows()[windowIndex].observationRead.tool, {
              ...windows()[windowIndex].observationRead.parameters, offset: cursor,
              ...(cursor ? { inventorySha256 } : {}),
            }];
          else phase = 'done';
        }
      }
      if (call) assert(body.tools.some((t: any) => t.function.name === call![1]), call[1]);
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: call[0], type: 'function',
        function: { name: call[1], arguments: JSON.stringify(call[2]) } }] }
        : { role: 'assistant', content: '保存观察已回读；完整游戏复刻尚未验证。' };
      const frame = (delta: object, finish: string | null) => 'data: ' + JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + '\n\n';
      wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
      wire.replySha256 = sha(wire.reply); if (call) last = call[0];
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
    } catch (e) {
      errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('Unpaid still fixture failed');
    }
  });
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  const api = await createApi({ dataDir: join(root, 'api'), demo: true, arkKey: 'unpaid-still-observations',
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
    const records = ['reference-media', 'reference-window-observation-intent', 'reference-frame-export-intent',
      'reference-derived-asset-grant'].map(kind => ({ kind, records: local.store.list(kind, owner) }));
    const paths = [join(root, 'agent/reference-media', sha(owner), reference.id, 'original'),
      ...local.store.list<any>('reference-window-observation-intent', owner).flatMap(i =>
        [join(root, 'agent/reference-media', sha(owner), reference.id, 'motion-windows', i.id, 'video-sample.json'),
          ...i.sample.frames.map((_: any, n: number) =>
            join(root, 'agent/reference-media', sha(owner), reference.id, 'motion-windows', i.id, 'frame-' + n + '.jpg'))])];
    return { records, files: await Promise.all(paths.map(async path => {
      const b = await readFile(path); return { path, bytes: b.length, sha256: sha(b) };
    })) };
  };
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
    for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
      url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
    await local.app.inject({ url: '/local/bootstrap', headers });
    project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
      payload: { name: 'Unpaid saved still observation read', engine: 'Web' } })).json();
    reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
      (async function* () { yield original; })());
    reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
    const run = async (prompt: string, existingSession?: string) => {
      const sessionId = existingSession ?? (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json().id;
      if (!existingSession) sessions.push(sessionId);
      const r: Run = (await local.app.inject({ method: 'POST', url: `/local/sessions/${sessionId}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id], prompt } })).json();
      const deadline = Date.now() + 45000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', r.id, owner)?.status === 'running')
        await delay(25);
      assert.deepEqual(errors, []); const final = local.store.get<Run>('run', r.id, owner)!; runs.push(final); return final;
    };
    assert.equal((await run('分析已选原片两个静帧窗口，保留原观察。')).status, 'completed');
    savedBefore = await saved(); assetsBefore = api.store.list('asset', owner);
    assert.equal(perceptions.length, 2); restartEffectOffset = effects.length;
    await local.app.close();
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    await local.app.inject({ url: '/local/bootstrap', headers });
    const service = local.references as any; await service.readiness; savedDecoderSha256 = service.binary?.sha256;
    assert(savedDecoderSha256); service.binary = runtime === 'source' ? undefined
      : { path: '/missing/still-decoder', sha256: 'a'.repeat(64) };
    currentDecoderSha256 = service.binary?.sha256;
    const spawn = service.executor.spawn; service.executor.spawn = (...args: unknown[]) => {
      readPhaseExecutions.push(args); assert.fail('Saved still reads cannot spawn a decoder');
    };
    phase = 'discover-load'; last = '';
    let final = await run('找回已选原片的全部保存观察、未知及原帧地址。');
    for (let n = 0; final.status === 'failed' && n < 3; n++) {
      assert.match(final.error!, /单次运行 12 轮上限/);
      final = await run('继续按实际游标读完原观察，超长行回读原归档。', sessions[1]);
    }
    assert.equal(final.status, 'completed', final.error); assert.equal(phase, 'done');
    savedAfter = await saved(); assert.deepEqual(savedAfter, savedBefore);
    assetsAfter = api.store.list('asset', owner); assert.deepEqual(assetsAfter, assetsBefore);
    assert.notEqual(sessions[0], sessions[1]); assert.equal(perceptions.length, 2);
    assert(effects.slice(restartEffectOffset).every(e => e.method === 'GET'));
    const all = [...visible.filter(v => v.page.rows).flatMap(v => v.page.rows), ...recovered.flatMap(p => p.page.rows)];
    assert.equal(all.filter(r => r.kind === 'observation').length, 6);
    assert.equal(all.filter(r => r.kind === 'unknown').length, 4);
    assert.equal(all.filter(r => r.kind === 'normalization').length, 6);
    assert(all.filter(r => r.kind === 'observation').every(r => r.frame.frameSelection && r.frame.sha256));
    assert.equal(all.find(r => r.kind === 'observation' && r.observation.text.length === 1400).observation.text, '界'.repeat(1400));
    assert(recovered.length === 1 && archives.length > 1); assert.deepEqual(readPhaseExecutions, []);
    assert.equal(api.store.list('generation', owner).length, 0); assert.equal(local.store.list('playtest', owner).length, 0);
    service.executor.spawn = spawn; passed = true;
  } finally {
    await local.app.close(); await api.app.close(); upstream.closeAllConnections();
    await new Promise<void>(done => upstream.close(() => done()));
    const sourceAtEnd = await sources(), evidence = join(root, 'evidence.private.json');
    await writeFile(evidence, JSON.stringify({
      protocol: 'native-saved-reference-still-observation-v1', runtime, root, owner, project, reference,
      sessions, runs, wires, gatewayWires, perceptions, effects, restartEffectOffset, visible, archives, recovered, discovered,
      savedBefore, savedAfter, assetsBefore, assetsAfter, sourceAtStart, sourceAtEnd, errors, passed,
      decoderMode: runtime === 'source' ? 'missing' : 'changed', savedDecoderSha256, currentDecoderSha256,
      readPhaseExecutions, readPhaseExecutorMethod: 'spawn', fixtureAuthored: true,
      realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false,
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ evidence, passed, requests: wires.length, pages: visible.length, archives: archives.length, errors }));
    assert.deepEqual(sourceAtEnd, sourceAtStart);
  }
});
