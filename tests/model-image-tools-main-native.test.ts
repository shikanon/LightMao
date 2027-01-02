import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { DEFAULT_AGENT_MODEL } from '../packages/shared/model-budget.ts';
import { KIMI_K3_1_PRO_MODEL_ID } from '../packages/shared/model-protocol.ts';
import type { Asset, Run } from '../packages/shared/types.ts';
import { type Call, sse } from './helpers/tool-reply.ts';
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';
import { newVerificationRun } from '../scripts/verification-output.mjs';

const textModel = 'fixture-text-only';
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
class MemoryStorage implements ObjectStorage {
  readonly driver = 'oss';
  readonly objects = new Map<string, Buffer>();
  downloads = 0;
  async put(key: string, data: Buffer) { this.objects.set(key, data); }
  async get(key: string) { this.downloads++; return this.objects.get(key)!; }
  async stream(key: string) { return Readable.from(await this.get(key)); }
  async remove(key: string) { this.objects.delete(key); }
}
function raster() {
  const size = 96, data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = (i * 37 + 31) % 256;
    data[i + 1] = (i * 13 + 67) % 256;
    data[i + 2] = (i * 7 + 91) % 256;
    data[i + 3] = i % 20 ? 255 : 0;
  }
  return encodePng({ width: size, height: size, data });
}
const images = (body: any): Buffer[] => body.messages.flatMap((message: any) =>
  Array.isArray(message.content) ? message.content.filter((p: any) => p.type === 'image_url')
    .map((p: any) => {
      assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
      return Buffer.from(p.image_url.url.split(',')[1], 'base64');
    }) : []);
const invoke = (tool: string, args: object): Call => ['invoke_capability', { tool, arguments: args }];

function receipt(body: any) {
  const text = body.messages.findLast((m: any) => m.role === 'tool')?.content;
  const value = typeof text === 'string' && text.split('\n').find(line => line.startsWith('{'));
  assert(value, JSON.stringify(text)?.slice(0, 400));
  return JSON.parse(value);
}

// Follow only IDs, page cursors and declarations visible on the model wire.
function* schema(tool: string, available = true): Generator<Call, any, any> {
  const search = receipt(yield ['search_capabilities', { scope: 'tools', query: tool }]);
  assert.equal(search.metadataOnly, true);
  const hit = search.matches.find((item: any) => item.tool === tool);
  if (!available) {
    assert.equal(hit, undefined);
    return;
  }
  assert(hit?.skillId, JSON.stringify(search));
  assert.equal(hit.parameters, undefined);
  let offset = 0, text = '';
  for (;;) {
    const page = receipt(yield ['read_skill_resource', { skillId: hit.skillId, tool, offset }]);
    assert.equal(page.skillId, hit.skillId);
    assert.equal(page.data.offset, offset);
    text += page.data.text;
    if (page.data.nextOffset === null) break;
    assert(page.data.nextOffset > offset && page.data.nextOffset <= 100_000);
    offset = page.data.nextOffset;
  }
  const detail = JSON.parse(text);
  assert.equal(detail.tool, tool);
  return detail;
}

for (const scenario of ['hot-switch', 'smart-art-child', 'smart-auto-images'] as const)
  test('native Main model image declarations: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      // Keep originals outside the workspace for independent, read-only audits.
      const dir = await realpath(await newVerificationRun('lm-model-image-tools-native'));
      const frozenRoot = process.env.LIGHTMAO_MODEL_IMAGE_NATIVE_RUNTIME_ROOT;
      const frozenSha = process.env.LIGHTMAO_MODEL_IMAGE_NATIVE_RUNTIME_SHA256;
      assert.equal(!!frozenRoot, !!frozenSha, 'frozen image fixture requires its exact runtime SHA');
      const runtime = await loadReferenceRuntime(frozenRoot, frozenSha);
      const source = raster();
      await writeFile(join(dir, 'authorized-source.png'), source, { flag: 'wx' });
      const storage = new MemoryStorage(), wires: any[] = [], errors: string[] = [], seen: any[] = [];
      let api!: Awaited<ReturnType<typeof createApi>>;
      let local!: Awaited<ReturnType<typeof createLocalAgent>>;
      let headers!: { authorization: string }, asset!: Asset, owner!: string, session!: any;
      let downloadsBeforeRejectedCall: number | undefined;
      const learned: Record<string, any> = {};
      async function switchModel(modelId: string, revision: number) {
        const result = await api.app.inject({ method: 'PATCH', url: '/api/admin/model', headers,
          payload: { modelId, contextWindowTokens: 258000, maxOutputTokens: 4096, revision } });
        assert.equal(result.statusCode, 200, result.body);
      }
      async function* ordinary(): AsyncGenerator<Call, void, any> {
        learned.attachment = yield* schema('analyze_attachment');
        if (scenario === 'hot-switch') {
          learned.capture = yield* schema('inspect_playtest_capture');
          await switchModel(KIMI_K3_1_PRO_MODEL_ID, 0);
          learned.imageAttachment = yield* schema('analyze_attachment');
          learned.imageCapture = yield* schema('inspect_playtest_capture');
          const read = yield invoke('analyze_attachment', { assetId: asset.id, view: 'pixels' });
          assert.equal(images(read).length, 1);
          await switchModel(textModel, 1);
          downloadsBeforeRejectedCall = storage.downloads;
          // A stale call from an image-capable request is checked against the live model.
          const rejected = yield invoke('analyze_attachment', { assetId: asset.id, view: 'pixels' });
          assert.match(JSON.stringify(rejected.messages), /此次未下载图像或提交感知/);
          learned.back = yield* schema('analyze_attachment');
          return;
        }
        yield invoke('plan_subagents', {
          objective: 'Read an authorized image through the ordinary independent art role.',
          milestones: ['Actual local image transport; no game acceptance'],
          roles: [{ id: 'assets', name: '只读美术观察', kind: 'reviewer',
            capabilities: ['perception'], writePaths: [] }],
        });
        const assigned = yield invoke('delegate_subagent', { roleId: 'assets',
          objective: 'Read the authorized attachment pixels and report uncertainty.',
          acceptance: 'Actual JPEG reaches the next art request.', writePaths: [] });
        yield invoke('get_subagent_result', { taskId: receipt(assigned).id, waitSeconds: 25 });
      }
      function* reviewer(): Generator<Call, void, any> {
        learned.child = yield* schema('analyze_attachment');
        yield* schema('inspect_playtest_capture', false);
        yield invoke('analyze_attachment', { assetId: asset.id, view: 'pixels' });
      }
      const mainSteps = ordinary(), childSteps = reviewer();
      const upstream = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
          wires.push({ body: raw.toString(), bytes: raw.length, sha256: sha(raw) });
          if (body.response_format?.type === 'json_object' && JSON.stringify(body.messages).includes('sendImages')) {
            seen.push({ role: 'policy', model: body.model, images: images(body).map(sha) });
            return sse(response, body, undefined, JSON.stringify({ sendImages: 'unspecified' }));
          }
          const child = JSON.stringify(body.messages.filter((m: any) =>
            ['system', 'developer'].includes(m.role)))
            .includes('你是 LightMao 的独立子 Agent，用中文');
          seen.push({ role: child ? 'child' : 'main', model: body.model,
            downloads: storage.downloads, images: images(body).map(sha) });
          const names = body.tools.map((tool: any) => tool.function.name);
          assert(!names.includes('analyze_attachment') && !names.includes('inspect_playtest_capture'));
          assert(names.includes('invoke_capability'));
          const step = child ? childSteps.next(body) : await mainSteps.next(body);
          if (!step.done) assert(names.includes(step.value[0]), step.value[0]);
          sse(response, body, step.done ? undefined : step.value);
        } catch (error) {
          errors.push(error instanceof Error ? error.stack ?? error.message : String(error));
          if (!response.headersSent) response.writeHead(500);
          response.end('{}');
        }
      });
      await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
      api = await (runtime.createApi as typeof createApi)({ dataDir: join(dir, 'api'), objectStorage: storage,
        arkKey: 'explicit-unpaid-model-image-tools-fixture',
        arkBase: 'http://127.0.0.1:' + (upstream.address() as { port: number }).port,
        modelId: scenario === 'hot-switch' ? textModel : DEFAULT_AGENT_MODEL, contextWindowTokens: 258000, permissionMode: 'full',
        adminEmail: 'model-image-fixture@example.test', adminPassword: 'Unpaid-image-fixture-2026' });
      const gatewayWires = captureNativeGatewayBodies(api.app);
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      local = await (runtime.createLocalAgent as typeof createLocalAgent)({ dataDir: join(dir, 'agent'),
        apiUrl: api.app.listeningOrigin, tickMs: 3600000 });
      t.after(async () => {
        await local.app.close(); await api.app.close();
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
      });
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/login',
        payload: { email: 'model-image-fixture@example.test', password: 'Unpaid-image-fixture-2026' } })).json();
      owner = login.user.id;
      headers = { authorization: 'Bearer ' + login.token };
      const disabled = await api.app.inject({ method: 'PATCH', url: '/api/model-selection', headers,
        payload: { mode: 'image-input', modelId: DEFAULT_AGENT_MODEL, imageInput: scenario === 'smart-auto-images' ? 'auto' : 'off', revision: 0 } });
      assert.equal(disabled.statusCode, 200, disabled.body);
      if (scenario !== 'hot-switch') {
        const selected = await api.app.inject({ method: 'PATCH', url: '/api/model-selection', headers,
          payload: { mode: 'smart', revision: 1 } });
        assert.equal(selected.statusCode, 200, selected.body);
      }
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(source)], { type: 'image/png' }), 'authorized.png');
      const uploaded = await fetch(api.app.listeningOrigin + '/api/assets',
        { method: 'POST', headers, body: form });
      assert.equal(uploaded.status, 200, await uploaded.clone().text());
      asset = await uploaded.json() as Asset;
      const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        const response = await local.app.inject({ method, url, headers, payload });
        assert.equal(response.statusCode, 200, response.body);
        return response.json();
      };
      await call('GET', '/local/bootstrap');
      const project = await call('POST', '/local/projects', { name: '普通模型本地读图验证', engine: 'Web', expertTeamId: 'game-canvas-2d' });
      session = await call('POST', '/local/sessions', { projectId: project.id });
      const started = await call('POST', `/local/sessions/${session.id}/runs`, {
        mode: 'ark', workMode: 'act', assetIds: [asset.id],
        prompt: scenario === 'hot-switch'
          ? '只读检查当前项目和这张授权图片，汇报实际工具执行结果，不生成素材。'
          : '分派只读美术子Agent用view:pixels读取授权图片，等待结果，不生成素材。',
      });
      const deadline = Date.now() + 40000;
      let final: Run | undefined;
      do {
        final = local.store.get<Run>('run', started.id, owner);
        if (final && !['running', 'queued'].includes(final.status)) break;
        await delay(20);
      } while (Date.now() < deadline && !errors.length);
      // v2 retains discovery, paged schemas and image-policy calls on the wire.
      const evidence = { protocol: 'lightmao-model-image-tools-native-v2', scenario, owner,
        evaluatedRuntime: runtime.identity,
        exitAuthentication: frozenRoot ? await authenticateReferenceRuntime(frozenRoot, frozenSha) : null,
        project, sessionId: session.id, final, asset, sourceFile: join(dir, 'authorized-source.png'),
        wires, gatewayWires, seen, errors, downloadsBeforeRejectedCall, downloads: storage.downloads,
        traces: local.store.list('trace-event', owner), traceHeads: local.store.list('trace-head', owner),
        tracePayloads: local.store.list('trace-payload', owner),
        details: local.store.list<any>('tool-detail', owner),
        toolPayloads: local.store.list<any>('tool-payload', owner),
        tasks: local.collaboration.tasks(owner, session.id),
        paidCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false, fullGoalComplete: false };
      const path = join(dir, 'evidence.private.json');
      await writeFile(path, JSON.stringify(evidence, null, 2), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ evidence: path, scenario, requests: wires.length }));
      assert.deepEqual(errors, []);
      assert.equal(gatewayWires.length, wires.length);
      assert(gatewayWires.every(w => w.responseStatus === 200));
      const read = evidence.details.find(d => d.name === 'analyze_attachment' && !d.isError);
      const output = JSON.parse(evidence.toolPayloads.find(p => p.id === read.id).text);
      const proof = output.result.details.directImageRead;
      assert.equal(proof.source.assetSha256, sha(source));
      assert.equal(proof.perceptionSubmitted, false);
      assert.deepEqual(new Set(seen.flatMap(s => s.images)), new Set([proof.sample.sampleSha256]));
      const main = wires.map(w => JSON.parse(w.body)).filter((_w, i) => seen[i].role === 'main');
      const fileView = { type: 'string', const: 'file' };
      const views = (detail: any) => detail.parameters.properties.view;
      if (scenario === 'hot-switch') {
        // The deliberate stale pixel read is the only unresolved action.
        assert.equal(final?.status, 'failed', final?.error);
        assert.match(final?.error ?? '', /analyze_attachment/);
        assert.deepEqual(evidence.details.filter(d => d.isError).map(d => d.name), ['analyze_attachment']);
        assert.deepEqual(views(learned.attachment), fileView);
        assert.deepEqual(views(learned.back), fileView);
        const capture = learned.capture;
        assert.deepEqual(capture.parameters.properties.captureKind.anyOf.map((v: any) => v.const),
          capture.parameters.properties.timelineView
            ? ['image', 'audio', 'rendering', 'video', 'audiovisual']
            : ['image', 'audio', 'rendering', 'video']);
        assert(!learned.attachment.description.includes('view:"pixels"'));
        assert(!capture.description.includes('captureKind:pixels'));
        assert.deepEqual(main.map(w => w.model).filter((m, i) => !i || main[i - 1].model !== m),
          [textModel, KIMI_K3_1_PRO_MODEL_ID, textModel]);
        assert.deepEqual(views(learned.imageAttachment).anyOf.map((v: any) => v.const), ['pixels', 'file']);
        assert(learned.imageCapture.parameters.properties.captureKind.anyOf.some((v: any) => v.const === 'pixels'));
        for (const wire of main) assert.equal(images(wire).length, wire.model === textModel ? 0 : 1);
        assert.equal(storage.downloads, downloadsBeforeRejectedCall);
        const reads = evidence.details.filter(d => d.name === 'analyze_attachment');
        assert.deepEqual(reads.map(d => d.isError), [false, true]);
      } else {
        assert.equal(final?.status, 'completed', final?.error);
        assert(main.every(w => w.model === DEFAULT_AGENT_MODEL));
        if (scenario === 'smart-auto-images')
          assert.deepEqual(views(learned.attachment).anyOf.map((v: any) => v.const), ['pixels', 'file']);
        else assert.deepEqual(views(learned.attachment), fileView);
        const child = wires.map(w => JSON.parse(w.body)).filter((_w, i) => seen[i].role === 'child');
        assert(child.length >= 5);
        assert(child.every(w => w.model === KIMI_K3_1_PRO_MODEL_ID));
        assert.deepEqual(views(learned.child), { type: 'string', const: 'pixels' });
        assert.deepEqual(evidence.details.filter(d => d.name === 'analyze_attachment').map(d => d.isError), [false]);
        assert(child.slice(0, -1).every(w => !images(w).length));
        assert.equal(images(child.at(-1)).length, 1);
        assert.equal(evidence.tasks.length, 1);
        assert.equal(evidence.tasks[0].status, 'reported');
      }
      assert.equal(api.store.list('perception-job', owner).length, 0);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('generation-job', owner).length, 0);
      assert.equal(api.store.list('attachment-perception-intent', owner).length, 0);
    });
