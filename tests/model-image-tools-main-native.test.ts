import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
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
import { captureNativeGatewayBodies } from './native-gateway-capture.ts';
import { loadReferenceRuntime, authenticateReferenceRuntime } from '../scripts/reference-game-runtime.mjs';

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
function sse(res: ServerResponse, body: any, call?: [string, object]) {
  const delta = call ? { role: 'assistant', tool_calls: [{
    index: 0, id: randomUUID(), type: 'function',
    function: { name: call[0], arguments: JSON.stringify(call[1]) },
  }] } : { role: 'assistant', content: '已检查实际工具回执；理解质量与游戏验收仍未验证。' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const finish of [false, true]) res.write('data: ' + JSON.stringify({
    id: 'explicit-unpaid-model-image-tool-fixture', model: body.model,
    choices: [{ index: 0, delta: finish ? {} : delta,
      finish_reason: finish ? call ? 'tool_calls' : 'stop' : null }],
    ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}),
  }) + '\n\n');
  res.end('data: [DONE]\n\n');
}
const images = (body: any): Buffer[] => body.messages.flatMap((message: any) =>
  Array.isArray(message.content) ? message.content.filter((p: any) => p.type === 'image_url')
    .map((p: any) => {
      assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
      return Buffer.from(p.image_url.url.split(',')[1], 'base64');
    }) : []);
const declaration = (body: any, name: string) =>
  body.tools.find((tool: any) => tool.function.name === name)?.function;

for (const scenario of ['hot-switch', 'smart-art-child', 'smart-auto-images'] as const)
  test('native Main model image declarations: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
      // Keep originals outside the workspace for independent, read-only audits.
      const dir = await realpath(await mkdtemp('/tmp/lm-model-image-tools-native-'));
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
      let mainRequests = 0, childRequests = 0, downloadsBeforeRejectedCall: number | undefined;
      const upstream = createServer(async (request, response) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString());
          wires.push({ body: raw.toString(), bytes: raw.length, sha256: sha(raw) });
          const child = JSON.stringify(body.messages.filter((m: any) =>
            ['system', 'developer'].includes(m.role)))
            .includes('你是 LightMao 的独立子 Agent，用中文');
          seen.push({ role: child ? 'child' : 'main', model: body.model,
            downloads: storage.downloads, images: images(body).map(sha) });
          let call: [string, object] | undefined;
          if (scenario === 'hot-switch') {
            const count = ++mainRequests;
            if (count === 1 || count === 3) {
              const switched = await api.app.inject({ method: 'PATCH', url: '/api/admin/model',
                headers, payload: { modelId: count === 1 ? KIMI_K3_1_PRO_MODEL_ID : textModel,
                  contextWindowTokens: 258000, maxOutputTokens: 4096, revision: count === 1 ? 0 : 1 } });
              assert.equal(switched.statusCode, 200, switched.body);
            }
            if (count === 1) call = ['inspect_project', {}];
            if (count === 2 || count === 3) call = ['analyze_attachment', { assetId: asset.id, view: 'pixels' }];
            if (count === 3) downloadsBeforeRejectedCall = storage.downloads;
            assert(count <= 4);
          } else if (child) {
            if (++childRequests === 1) call = ['analyze_attachment', { assetId: asset.id, view: 'pixels' }];
            assert(childRequests <= 2);
          } else {
            const count = ++mainRequests;
            if (count === 1) call = ['plan_subagents', {
              objective: 'Read an authorized image through the ordinary independent art role.',
              milestones: ['Actual local image transport; no game acceptance'],
              roles: [{ id: 'assets', name: '只读美术观察', kind: 'reviewer',
                capabilities: ['perception'], writePaths: [] }],
            }];
            if (count === 2) call = ['delegate_subagent', { roleId: 'assets',
              objective: 'Read the authorized attachment pixels and report uncertainty.',
              acceptance: 'Actual JPEG reaches the next art request.', writePaths: [] }];
            if (count === 3) call = ['get_subagent_result', {
              taskId: local.collaboration.tasks(owner, session.id)[0].id, waitSeconds: 25 }];
            assert(count <= 4);
          }
          sse(response, body, call);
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
      const evidence = { protocol: 'lightmao-model-image-tools-native-v1', scenario, owner,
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
      assert.equal(final?.status, 'completed', final?.error);
      assert.equal(mainRequests, 4);
      const main = wires.map(w => JSON.parse(w.body)).filter((_w, i) => seen[i].role === 'main');
      if (scenario === 'hot-switch') {
        assert.equal(declaration(main[0], 'analyze_attachment').parameters.properties.view, undefined);
        const capture = declaration(main[0], 'inspect_playtest_capture');
        assert(capture);
        assert.deepEqual(capture.parameters.properties.captureKind.anyOf.map((v: any) => v.const),
          capture.parameters.properties.timelineView
            ? ['image', 'audio', 'rendering', 'video', 'audiovisual']
            : ['image', 'audio', 'rendering', 'video']);
        assert(!declaration(main[0], 'analyze_attachment').description.includes('view:"pixels"'));
        assert(!capture.description.includes('captureKind:pixels'));
        assert.deepEqual(main.map(w => w.model),
          [textModel, KIMI_K3_1_PRO_MODEL_ID, KIMI_K3_1_PRO_MODEL_ID, textModel]);
        assert.equal(declaration(main[1], 'analyze_attachment').parameters.properties.view.const, 'pixels');
        assert(declaration(main[1], 'inspect_playtest_capture').parameters.properties.captureKind.anyOf
          .some((v: any) => v.const === 'pixels'));
        assert.equal(images(main[0]).length, 0);
        assert.equal(images(main[1]).length, 1);
        assert.equal(images(main[2]).length, 1);
        assert.equal(images(main[3]).length, 0);
        assert.equal(storage.downloads, downloadsBeforeRejectedCall);
        const reads = evidence.details.filter(d => d.name === 'analyze_attachment');
        assert.equal(reads.length, 2);
        assert.deepEqual(reads.map(d => d.isError), [false, true]);
        assert(JSON.stringify(main[3].messages).includes('此次未下载图像或提交感知'));
      } else {
        assert(main.every(w => w.model === DEFAULT_AGENT_MODEL));
        const view = declaration(main[0], 'analyze_attachment').parameters.properties.view;
        // The writable main run can request a local parser input in either mode.
        // A text-only model still cannot request pixels, and the child has no shell.
        if (scenario === 'smart-auto-images')
          assert.deepEqual(view.anyOf.map((v: {const:string})=>v.const), ['pixels','file']);
        else assert.deepEqual(view, {type:'string', const:'file'});
        const child = wires.map(w => JSON.parse(w.body)).filter((_w, i) => seen[i].role === 'child');
        assert.equal(childRequests, 2);
        assert(child.every(w => w.model === KIMI_K3_1_PRO_MODEL_ID));
        assert.equal(declaration(child[0], 'analyze_attachment').parameters.properties.view.const, 'pixels');
        assert.equal(declaration(child[0], 'inspect_playtest_capture'), undefined);
        assert.equal(images(child[1]).length, 1);
        assert.equal(evidence.tasks.length, 1);
        assert.equal(evidence.tasks[0].status, 'reported');
      }
      assert.equal(api.store.list('perception-job', owner).length, 0);
      assert.equal(api.store.list('generation', owner).length, 0);
      assert.equal(api.store.list('generation-job', owner).length, 0);
      assert.equal(api.store.list('attachment-perception-intent', owner).length, 0);
    });
