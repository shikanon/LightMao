import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi as sourceApi } from '../apps/api/server.ts';
import { createLocalAgent as sourceAgent } from '../apps/agent/server.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { sampleAttachmentVideo, videoObservationWindowSchema } from '../apps/agent/attachment-video.ts';
import { referenceWindowIntentSchema } from '../apps/agent/reference-window-contract.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import { KIMI_K3_1_PRO_MODEL_ID } from '../packages/shared/model-protocol.ts';
import type { Run } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const text = (v: any): string => typeof v === 'string' ? v : Array.isArray(v)
  ? v.filter(p => p.type === 'text').map(p => text(p.text)).join('\n') : '';
const images = (body: any): Buffer[] => body.messages.flatMap((m: any) => Array.isArray(m.content)
  ? m.content.filter((p: any) => p.type === 'image_url').map((p: any) => {
    assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
    return Buffer.from(p.image_url.url.split(',')[1], 'base64');
  }) : []);
const monitored = ['apps/agent/reference-frame-pixels.ts', 'apps/agent/direct-image-read.ts',
  'apps/agent/perception-tools.ts', 'apps/agent/reference-media.ts', 'apps/agent/model-image-tools.ts',
  'apps/agent/tool-context.ts', 'apps/agent/collaboration-policy.ts', 'apps/agent/capability-loader.ts',
  'packages/shared/catalog.ts', 'packages/shared/game-development-skills.ts',
  'packages/shared/agent-model-routing.ts', 'packages/shared/model-budget.ts',
  'dist/agent/server.js', 'dist/api/server.js', 'tests/reference-frame-pixels-main-native.test.ts'];
const fingerprints = () => Promise.all(monitored.map(async path => ({ path, sha256: sha(await readFile(path)) })));

for (const scenario of ['image-main', 'smart-art-child'] as const)
  test('native saved reference frame pixels: ' + scenario, { timeout: 120000 }, async () => {
    const runtime = process.env.LIGHTMAO_BUILT_REFERENCE_PIXELS_TEST === '1' ? 'dist' : 'source';
    const createApi: typeof sourceApi = runtime === 'dist'
      ? (await import(new URL('../dist/api/server.js', import.meta.url).href)).createApi : sourceApi;
    const createLocalAgent: typeof sourceAgent = runtime === 'dist'
      ? (await import(new URL('../dist/agent/server.js', import.meta.url).href)).createLocalAgent : sourceAgent;
    const root = await realpath(await mkdtemp('/tmp/lm-reference-pixels-main-'));
    const sourceAtStart = await fingerprints(), original = await readFile('examples/游戏录屏.mp4');
    const wires: any[] = [], effects: any[] = [], errors: string[] = [], visible: any[] = [];
    let local!: Awaited<ReturnType<typeof createLocalAgent>>, reference: any, project: any, session: any;
    let owner = '', mainRequests = 0, childRequests = 0, mainLast = '', childLast = '', passed = false;
    let mainSelection: any, childSelection: any, childPage: any, frameReads = 0, rejectedReadCount = 0;
    const upstream = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
        assert.equal(body.stream, true, 'No independent perception or generation request is expected');
        const child = JSON.stringify(body.messages.filter((m: any) => ['system', 'developer'].includes(m.role)))
          .includes('你是 LightMao 的独立子 Agent，用中文');
        const count = child ? ++childRequests : ++mainRequests;
        const wire: any = { role: child ? 'child' : 'main', count, body: raw.toString(),
          sha256: sha(raw), bytes: raw.length, savedFrameReads: frameReads }; wires.push(wire);
        const toolMessage = () => {
          const id = child ? childLast : mainLast;
          const message = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === id);
          assert(message, id); return text(message.content);
        };
        const page = () => {
          const content = toolMessage();
          const p = content.split('\n').map(line => { try { return JSON.parse(line); } catch {} })
            .find(p => p?.protocol === 'lightmao-reference-still-frame-page-v1');
          assert(p, content); assert(p.frames.length > 0);
          visible.push({ wireSha256: wire.sha256, role: wire.role, text: content, page: p }); return p;
        };
        const declaration = body.tools.find((t: any) => t.function.name === 'inspect_reference_frame');
        const imageRole = child || scenario === 'image-main';
        assert.equal(!!declaration, imageRole);
        assert.equal(body.model, imageRole ? KIMI_K3_1_PRO_MODEL_ID : DEFAULT_AGENT_MODEL);
        let call: [string, any] | undefined;
        if (child) {
          assert(count <= 6);
          if (count === 1) call = ['list_references', {}];
          if (count === 2) {
            assert(toolMessage().includes(reference.id));
            call = ['list_references', { view: 'still_frames', referenceId: reference.id }];
          }
          if (count === 3) {
            childPage = page(); childSelection = childPage.frames[0].frameSelection;
            call = ['inspect_reference_frame', childSelection];
          }
          if (count === 4) {
            assert.equal(images(body).length, 1);
            assert(toolMessage().includes('direct-image-read-v1')); assert(childPage.nextOffset !== null);
            call = ['list_references', { view: 'still_frames', referenceId: reference.id,
              offset: childPage.nextOffset, inventorySha256: childPage.inventorySha256 }];
          }
          if (count === 5) {
            childPage = page(); childSelection = childPage.frames[0].frameSelection;
            call = ['inspect_reference_frame', childSelection];
          }
          if (count === 6) assert.equal(images(body).length, 2);
        } else {
          assert(count <= (scenario === 'image-main' ? 6 : 8));
          if (count === 1) call = ['load_capabilities', { groups: ['perception', 'collaboration'] }];
          if (count === 2) call = ['list_references', {}];
          if (count === 3) {
            assert(toolMessage().includes(reference.id)); assert(toolMessage().includes('still_frames'));
            call = ['list_references', { view: 'still_frames', referenceId: reference.id }];
          }
          if (count === 4) {
            const p = page(); mainSelection = p.frames[0].frameSelection;
            rejectedReadCount = frameReads;
            // A stale SDK call on the text Main must fail before saved-file reads,
            // while the declaration remains absent from its actual request.
            call = ['inspect_reference_frame', mainSelection];
          }
          if (scenario === 'image-main') {
            if (count === 5) { assert.equal(images(body).length, 1); call = ['inspect_reference_frame', mainSelection]; }
            if (count === 6) assert.equal(images(body).length, 2);
          } else {
            assert.equal(images(body).length, 0);
            if (count === 5) {
              assert(toolMessage().includes('未声明图像输入')); assert.equal(frameReads, rejectedReadCount);
              call = ['plan_subagents', { objective: 'Read selected saved original pixels through the ordinary art role.',
                milestones: ['Actual JPEG transport, no full-game acceptance'],
                roles: [{ id: 'assets', name: '只读美术观察', kind: 'reviewer', capabilities: ['perception'], writePaths: [] }] }];
            }
            if (count === 6) call = ['delegate_subagent', { roleId: 'assets',
              objective: 'Find the selected original saved still frames, view two exact frameSelection pixels, and report unknowns.',
              acceptance: 'Actual saved JPEGs reach the next image model request; no gameplay acceptance.', writePaths: [] }];
            if (count === 7) call = ['get_subagent_result', {
              taskId: local.collaboration.tasks(owner, session.id)[0].id, waitSeconds: 25 }];
            if (count === 8) assert.equal(local.collaboration.tasks(owner, session.id)[0].status, 'reported');
          }
        }
        if (call && !(scenario === 'smart-art-child' && !child && count === 4))
          assert(body.tools.some((t: any) => t.function.name === call![0]), call[0]);
        const id = `${wire.role}-${count}`;
        const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
          function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
          : { role: 'assistant', content: '已核对实际保存像素传输；完整游戏、动作、声音和同步仍未验证。' };
        const frame = (d: object, finish: string | null) => 'data: ' + JSON.stringify({
          choices: [{ index: 0, delta: d, finish_reason: finish }],
        }) + '\n\n';
        wire.reply = frame(delta, null) + frame({}, call ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
        wire.replySha256 = sha(wire.reply);
        if (call) { if (child) childLast = id; else mainLast = id; }
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(wire.reply);
      } catch (e) { errors.push(e instanceof Error ? e.stack! : String(e)); res.writeHead(500).end('{}'); }
    });
    await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
    // Initial fixture configuration only; production model routing/caps/budgets
    // are neither edited nor switched during these reads.
    const api = await createApi({ dataDir: join(root, 'api'), demo: true,
      arkKey: 'explicit-unpaid-reference-pixels',
      modelId: scenario === 'image-main' ? KIMI_K3_1_PRO_MODEL_ID : DEFAULT_AGENT_MODEL,
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3` });
    const gatewayWires = captureNativeGatewayBodies(api.app);
    api.app.addHook('onSend', async (req, reply, payload) => {
      if (/^\/api\/(?:perception|assets|generations)(?:\/|$)/u.test(req.url)) effects.push({
        method: req.method, url: req.url, status: reply.statusCode,
        response: typeof payload === 'string' ? payload : undefined,
      }); return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
    const sampling = new IsolatedExecutor(join(root, 'seed-runtime'));
    let snapshotBefore: any, snapshotAfter: any, final: Run | undefined, seed: any, assetsBefore: any, assetsAfter: any;
    let files: { path: string; sha256: string; bytes: number }[] = [];
    const saved = () => ['reference-media', 'reference-window-observation-intent', 'reference-frame-export-intent',
      'reference-derived-asset-grant'].map(kind => ({ kind, records: local.store.list(kind, owner) }));
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      owner = login.user.id; const headers = { authorization: 'Bearer ' + login.token };
      for (const id of ['workspace', 'perception']) assert.equal((await api.app.inject({ method: 'PATCH',
        url: '/api/plugins/' + id, headers, payload: { installed: true, enabled: true } })).statusCode, 200);
      if (scenario === 'smart-art-child') assert.equal((await api.app.inject({
        method: 'PATCH', url: '/api/model-selection', headers, payload: { mode: 'smart', revision: 0 },
      })).statusCode, 200);
      await local.app.inject({ url: '/local/bootstrap', headers });
      project = (await local.app.inject({ method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Unpaid exact saved frame transport', engine: 'Web' } })).json();
      reference = await local.references.upload(owner, project.id, 'original.mp4', 'video/mp4',
        (async function* () { yield original; })());
      reference = await local.references.wait(owner, reference.id); assert.equal(reference.status, 'ready');
      const seedSession = randomUUID(), window = videoObservationWindowSchema.parse({
        startSeconds: 12, durationSeconds: .6, frameCount: 3,
        crop: { x: 0, y: 0, width: Math.floor(reference.width * .8), height: Math.floor(reference.height * .6) } });
      const id = sha(JSON.stringify([owner, api.app.listeningOrigin, project.id,
        seedSession, reference.id, reference.sha256, window]));
      const folder = join(root, 'agent/reference-media', sha(owner), reference.id);
      assert((await sampling.ready()).available, 'Authored seed sampling requires the real isolated runtime');
      const prepared = await sampleAttachmentVideo({ executor: sampling, binary: (await detectFfmpeg())!,
        source: original, folder: join(folder, 'motion-windows', id), window, signal: new AbortController().signal });
      seed = referenceWindowIntentSchema.parse({ id, ownerId: owner, projectId: project.id,
        sessionId: seedSession, runId: randomUUID(), referenceId: reference.id,
        sourceVersion: reference.sha256, requestId: 'reference-window:' + id, purpose: 'vision', sample: prepared.sample });
      local.store.put('reference-window-observation-intent', owner, seed);
      assert.equal(seed.jobId, undefined);
      for (const path of [join(folder, 'original'), join(folder, 'motion-windows', id, 'video-sample.json'),
        ...seed.sample.frames.map((_f: any, i: number) => join(folder, 'motion-windows', id, `frame-${i}.jpg`))]) {
        const b = await readFile(path); files.push({ path, bytes: b.length, sha256: sha(b) });
      }
      await sampling.close();
      snapshotBefore = saved(); assetsBefore = api.store.list('asset', owner);
      await local.app.close();
      local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      const read = local.references.framePixels.bind(local.references);
      local.references.framePixels = (...args) => { frameReads++; return read(...args); };
      await local.app.inject({ url: '/local/bootstrap', headers });
      session = (await local.app.inject({ method: 'POST', url: '/local/sessions', headers,
        payload: { projectId: project.id } })).json();
      const response = await local.app.inject({ method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
        payload: { mode: 'ark', workMode: 'act', referenceIds: [reference.id],
          prompt: '只读找回已选游戏录屏的保存静帧，查看实际像素；需要时分派只读美术Agent，不生成素材。' } });
      assert.equal(response.statusCode, 200, response.body); const started: Run = response.json();
      const deadline = Date.now() + 50000;
      while (!errors.length && Date.now() < deadline && local.store.get<Run>('run', started.id, owner)?.status === 'running')
        await delay(25);
      final = local.store.get<Run>('run', started.id, owner)!;
      assert.deepEqual(errors, []); assert.equal(final.status, 'completed', final.error);
      assert.equal(mainRequests, scenario === 'image-main' ? 6 : 8);
      assert.equal(childRequests, scenario === 'image-main' ? 0 : 6);
      assert.equal(frameReads, 4);
      snapshotAfter = saved(); assetsAfter = api.store.list('asset', owner);
      assert.deepEqual(snapshotAfter, snapshotBefore); assert.deepEqual(assetsAfter, assetsBefore);
      assert.equal(effects.length, 0); assert.equal(api.store.list('perception-job', owner).length, 0);
      assert.equal(api.store.list('generation', owner).length, 0);
      for (const file of files) assert.equal(sha(await readFile(file.path)), file.sha256);
      passed = true;
    } finally {
      const nativeRecords = Object.fromEntries(['trace-event', 'trace-head', 'trace-payload',
        'trace-blob', 'tool-detail', 'tool-payload', 'subagent-task', 'subagent-execution-attempt']
        .map(kind => [kind, local.store.list(kind, owner)]));
      await sampling.close(); await local.app.close(); await api.app.close(); upstream.closeAllConnections();
      await new Promise<void>(done => upstream.close(() => done()));
      const sourceAtEnd = await fingerprints(), evidence = join(root, 'evidence.private.json');
      await writeFile(evidence, JSON.stringify({
        protocol: 'native-reference-frame-pixels-v1', runtime, scenario, root, owner, project, reference, session, seed,
        final, wires, gatewayWires, effects, errors, visible, frameReads, nativeRecords,
        snapshotBefore, snapshotAfter, assetsBefore, assetsAfter, files, sourceAtStart, sourceAtEnd,
        fixtureAuthored: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
        grantsAcceptance: false, fullGoalComplete: false, passed,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence, runtime, scenario, passed, requests: wires.length, errors }));
      assert.deepEqual(sourceAtEnd, sourceAtStart);
    }
  });
