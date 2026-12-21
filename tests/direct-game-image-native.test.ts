import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { Agent, type AgentMessage, type AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ConversationAttachmentService, createConversationAttachmentTools,
  findCompletedConversationAsset } from '../apps/agent/conversation-attachments.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { directImageReadResult, readArchivedDirectImage } from '../apps/agent/direct-image-read.ts';
import { finalModelRequestBudget } from '../apps/agent/model-request-budget.ts';
import { COZE_TURBO_261215, DEFAULT_AGENT_MODEL, DEEPSEEK_FLASH_261214, modelImageInput } from '../packages/shared/model-budget.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { generationImageDimensions } from '../packages/shared/generation-layers.ts';
import type { Asset, GenerationJob, PlaytestJob, Run } from '../packages/shared/types.ts';

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
class MemoryStorage implements ObjectStorage {
  readonly driver = 'oss';
  objects = new Map<string, Buffer>();
  async put(key: string, data: Buffer) { this.objects.set(key, data); }
  async get(key: string) { return this.objects.get(key)!; }
  async stream(key: string) { return Readable.from(await this.get(key)); }
  async remove(key: string) { this.objects.delete(key); }
}
const raster = (seed: number, size = 64) => {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = (i * 37 + seed) % 256;
    data[i + 1] = (i * 13 + seed * 11) % 256;
    data[i + 2] = (i * 7 + seed * 5) % 256;
    data[i + 3] = i % 20 ? 255 : 0;
  }
  return encodePng({ width: size, height: size, data });
};
const noisyRaster = (seed: number) => {
  const size = 1024, data = new Uint8Array(size * size * 4);
  let state = seed + 1;
  for (let i = 0; i < data.length; i++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    data[i] = i % 4 === 3 ? 255 : state & 255;
  }
  return encodePng({ width: size, height: size, data });
};
function reply(res: ServerResponse, body: any, name?: string, args?: object) {
  const delta = name ? {
    role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
      function: { name, arguments: JSON.stringify(args) } }],
  } : { role: 'assistant', content: 'Local image delivery observed; understanding and game acceptance are unverified.' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const frame = (part: unknown, finish_reason: string | null) => 'data: ' +
    JSON.stringify({ id: 'unpaid-direct-image', model: body.model,
      choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n';
  res.end(frame(delta, null) + frame({}, name ? 'tool_calls' : 'stop') +
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120}}\n\ndata: [DONE]\n\n');
}
function wireImages(body: any): Buffer[] {
  return body.messages.flatMap((m: any) => Array.isArray(m.content)
    ? m.content.filter((p: any) => p.type === 'image_url').map((p: any) => {
      assert(p.image_url.url.startsWith('data:image/jpeg;base64,'));
      return Buffer.from(p.image_url.url.split(',')[1], 'base64');
    }) : []);
}
async function fixture(t: TestContext, modelId = 'kimi-k3-1-pro-261024') {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lm-direct-image-native-')));
  const requests: any[] = [], errors: string[] = [], routes: { method: string; url: string }[] = [];
  let dispatch: (body: any, res: ServerResponse) => void = (body, res) => reply(res, body);
  const native = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      requests.push(body); dispatch(body, res);
    } catch (error) { errors.push(String(error)); res.writeHead(500).end('{}'); }
  });
  await new Promise<void>((r) => native.listen(0, '127.0.0.1', r));
  const storage = new MemoryStorage();
  const api = await createApi({ dataDir: join(directory, 'api'), demo: true, objectStorage: storage,
    arkKey: 'unpaid-direct-image-fixture', modelId, permissionMode: 'full',
    arkBase: `http://127.0.0.1:${(native.address() as { port: number }).port}` });
  api.app.addHook('preHandler', async (request) => {
    routes.push({ method: request.method, url: request.url });
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
  const headers = { authorization: 'Bearer ' + auth.token };
  const executor = new IsolatedExecutor(join(directory, 'runtime'));
  assert((await executor.ready()).available, 'fixture requires the real isolated runtime');
  const service = new ConversationAttachmentService({ store: api.store, executor,
    dataDir: join(directory, 'samples'), apiUrl: api.app.listeningOrigin });
  t.after(async () => {
    await service.close(); await executor.close(); await api.app.close();
    native.closeAllConnections(); await new Promise<void>((r) => native.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  });
  const scope = { ownerId: auth.user.id, projectId: randomUUID(), sessionId: randomUUID(),
    runId: randomUUID(), token: auth.token };
  const upload = async (bytes: Buffer, token = auth.token) => {
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'actual.png');
    const response = await fetch(api.app.listeningOrigin + '/api/assets', {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<Asset>;
  };
  let imageCapable = true;
  const assetIds = new Set<string>(), jobs: GenerationJob[] = [];
  const [attachment] = createConversationAttachmentTools({ ...scope, service, assetIds,
    allowed: ['analyze_attachment'], canReadPixels: () => imageCapable,
    authorizeGeneratedAsset: async (id) => findCompletedConversationAsset(
      jobs, scope.projectId, new Set([scope.runId]), id) });
  const archive = new ToolContextArchive(api.store);
  const runAgent = async (name: string, args: object, tools = [attachment]) => {
    const before = requests.length;
    dispatch = (body, res) => requests.length === before + 1
      ? reply(res, body, name, args) : reply(res, body);
    const model = gatewayModel(api.app.listeningOrigin, 1024000, undefined, modelId, 0);
    const agent = new Agent({ initialState: { model, tools, systemPrompt: 'Read the authorized actual image.' },
      identity: { attribution: null }, streamFn: arkStream(auth.token),
      prepareRequest: ({ context }) => ({ context: { ...context,
        messages: archive.normalize(context.messages, scope, new Set([scope.runId]),
          { purpose: 'subagent' }) } }) });
    await agent.prompt('Inspect actual pixels before reporting.');
    assert.deepEqual(errors, []);
    assert.equal(requests.length, before + 2);
    return { agent, wire: requests.at(-1) };
  };
  return { directory, api, storage, scope, auth, headers, executor, service, requests, routes,
    assetIds, jobs, upload, attachment, archive, runAgent,
    dispatch: (fn: typeof dispatch) => { dispatch = fn; },
    textOnly: () => { imageCapable = false; } };
}

for (const modelId of ['kimi-k3-1-pro-261024', 'doubao-seed-evolving', 'coze-2-2-turbo-261215', 'deepseek-v4-1-flash-261214'])
  test('real Pi/archive/FFmpeg/auth gateway preserves actual image bytes for ' + modelId,
    { timeout: 30000 }, async (t) => {
      const f = await fixture(t, modelId), source = raster(23, 512), asset = await f.upload(source);
      f.assetIds.add(asset.id);
      const expected = await f.service.samplePixels(f.scope, source);
      assert(expected.bytes.length <= 48000);
      assert.deepEqual(generationImageDimensions(expected.bytes),
        { width: expected.sample.width, height: expected.sample.height, mime: 'image/jpeg' });
      const args = { assetId: asset.id, view: 'pixels' };
      const { agent, wire } = await f.runAgent('analyze_attachment', args);
      assert.equal(wireImages(wire).length, 1, JSON.stringify(wire.messages));
      assert.equal(sha(wireImages(wire)[0]), sha(expected.bytes));
      assert.equal(wire.model, modelId);
      assert(JSON.stringify(wire.messages).includes(asset.sha256));
      assert(JSON.stringify(wire.messages).includes(expected.sample.sampleSha256));
      assert.equal(f.api.store.list('perception-job').length, 0);
      assert.equal(f.api.store.list('generation-job').length, 0);
      assert.equal(f.api.store.list('attachment-perception-intent').length, 0);
      assert(!f.routes.some((r) => r.method === 'POST' &&
        ['/api/perception', '/api/generations'].includes(r.url)));
      const detail = f.archive.list(f.scope.ownerId, f.scope.projectId)[0];
      assert.equal(detail.state, 'completed');
      assert.equal(f.archive.result(detail).content.filter((p) => p.type === 'image').length, 1);
      // Rehydrate from the sealed tool archive after dropping transcript images.
      const transcript = structuredClone(agent.state.messages);
      for (const message of transcript) if (message.role === 'toolResult')
        message.content = message.content.filter((p) => p.type !== 'image');
      const normalized = f.archive.normalize(transcript, f.scope, new Set([f.scope.runId]),
        { purpose: 'subagent' });
      assert(normalized.some((m) => m.role === 'toolResult' &&
        m.content.some((p) => p.type === 'image' && sha(Buffer.from(p.data, 'base64')) === sha(expected.bytes))));
      const textOnly = 'deepseek-v4-pro-ga-260813';
      // A physical switch to text-only strips image bodies at Pi's HTTP boundary.
      await f.api.app.inject({ method: 'PATCH', url: '/api/admin/model', headers: f.headers,
        payload: { modelId: textOnly, contextWindowTokens: 1024000,
          maxOutputTokens: 128000, revision: 0 } });
      agent.state.model = gatewayModel(f.api.app.listeningOrigin, 1024000, 128000, textOnly, 1);
      await agent.prompt('Report existing evidence with the text model.');
      assert.equal(f.requests.at(-1).model, textOnly);
      assert.equal(wireImages(f.requests.at(-1)).length, 0);
    });

test('direct reads refuse text-only, foreign, mutated and ambiguous inputs before exposing pixels',
  { timeout: 30000 }, async (t) => {
    const f = await fixture(t), asset = await f.upload(raster(31));
    f.assetIds.add(asset.id);
    const invoke = (args: object) => f.attachment.execute(randomUUID(), args);
    const countReads = () => f.routes.filter((r) => /^\/api\/assets\/.+\/(preview|download)$/.test(r.url)).length;
    const before = countReads();
    const foreign = await invoke({ assetId: randomUUID(), view: 'pixels' });
    assert.equal((foreign.details as any).failed, true);
    for (const extra of [{ question: 'read this' }, { offset: 0 }, { referenceAssetId: asset.id },
      { candidateWindow: { startSeconds: 0, durationSeconds: 1 } }, { limit: 1 }])
      assert.equal((await invoke({ assetId: asset.id, view: 'pixels', ...extra })).details.failed, true);
    assert.equal(countReads(), before);
    // Existing completed generation authority also binds its asset SHA.
    f.assetIds.clear();
    f.jobs.push({ id: randomUUID(), projectId: f.scope.projectId, requestId: f.scope.runId + ':call',
      status: 'completed', kind: 'image', asset: { ...asset, sha256: sha('different generation') } } as GenerationJob);
    assert.equal((await invoke({ assetId: asset.id, view: 'pixels' })).details.failed, true);
    assert.equal(f.routes.filter((r) => r.url.endsWith('/download')).length, 0);
    f.jobs[0].asset = asset;
    // Authorized bytes still require actual API owner access.
    const bob = await f.api.auth.createUser('Foreign', 'foreign-pixels@example.test', 'Foreign-pixels-2026', 'member');
    const bobAuth = (await f.api.app.inject({ method: 'POST', url: '/api/auth/login',
      payload: { email: bob.email, password: 'Foreign-pixels-2026' } })).json();
    const foreignAsset = await f.upload(raster(7), bobAuth.token);
    f.assetIds.add(foreignAsset.id);
    assert.equal((await invoke({ assetId: foreignAsset.id, view: 'pixels' })).details.failed, true);
    for (const key of f.storage.objects.keys())
      if (sha(f.storage.objects.get(key)!) === asset.sha256) f.storage.objects.set(key, raster(99));
    assert.equal((await invoke({ assetId: asset.id, view: 'pixels' })).details.failed, true);
    f.textOnly();
    const reads = countReads();
    const refused = await invoke({ assetId: asset.id, view: 'pixels' });
    assert.match(JSON.stringify(refused.content), /未声明图像输入/);
    assert.equal(countReads(), reads);
    assert.equal(f.requests.length, 0);
    assert.equal(f.api.store.list('perception-job').length, 0);
  });

test('production Main and isolated child advertise authorized pixel tools and transmit their actual reads',
  { timeout: 45000 }, async (t) => {
    const f = await fixture(t), source = raster(51), asset = await f.upload(source);
    const local = await createLocalAgent({ dataDir: join(f.directory, 'local'),
      apiUrl: f.api.app.listeningOrigin, tickMs: 3600000 });
    try {
      const call = async (method: 'GET' | 'POST', url: string, payload?: object) => {
        const response = await local.app.inject({ method, url, headers: f.headers, payload });
        assert.equal(response.statusCode, 200, response.body); return response.json();
      };
      await call('GET', '/local/bootstrap');
      // Subagent collaboration in this fixture belongs to the explicitly
      // selected team. Ordinary visual review must not grant delegation.
      const project = await call('POST', '/local/projects', {
        name: 'Unpaid pixel scope fixture', engine: 'Web', expertTeamId: 'game-canvas-2d',
      });
      const session = await call('POST', '/local/sessions', { projectId: project.id });
      let mainRequests = 0, childRequests = 0;
      const seen: { role: string; shas: string[] }[] = [];
      f.dispatch((body, res) => {
        const system = JSON.stringify(body.messages.filter((m: any) => ['system', 'developer'].includes(m.role)));
        const child = system.includes('你是 LightMao 的独立子 Agent，用中文');
        const role = child ? 'child' : 'main';
        seen.push({ role, shas: wireImages(body).map((bytes) => sha(bytes)) });
        if (child) {
          childRequests++;
          assert(body.tools.some((t: any) => t.function.name === 'analyze_attachment'));
          assert(!body.tools.some((t: any) => t.function.name === 'inspect_playtest_capture'),
            'a perception-only art observer keeps the existing screenshot permission boundary');
          if (childRequests === 1) reply(res, body, 'analyze_attachment', { assetId: asset.id, view: 'pixels' });
          else reply(res, body);
          return;
        }
        mainRequests++;
        if (mainRequests === 1) {
          assert(body.tools.some((t: any) => t.function.name === 'analyze_attachment'));
          reply(res, body, 'analyze_attachment', { assetId: asset.id, view: 'pixels' });
        } else if (mainRequests === 2) reply(res, body, 'plan_subagents', {
          objective: 'Read an authorized reference image through independent actual tools.',
          milestones: ['Pixel transport only; no game acceptance'],
          roles: [{ id: 'assets', name: 'Image observer', kind: 'reviewer',
            capabilities: ['perception'], writePaths: [] }],
        });
        else if (mainRequests === 3) reply(res, body, 'delegate_subagent', { roleId: 'assets',
          objective: 'Read the authorized attachment pixels and report remaining uncertainty.',
          acceptance: 'Actual image bytes reach the next model request.', writePaths: [] });
        else if (mainRequests === 4) reply(res, body, 'get_subagent_result', {
          taskId: local.collaboration.tasks(f.scope.ownerId, session.id)[0].id, waitSeconds: 25 });
        else reply(res, body);
      });
      const started = await call('POST', `/local/sessions/${session.id}/runs`, {
        mode: 'ark', assetIds: [asset.id],
        prompt: '只读核对附件图像，然后分派独立美术子Agent读取同一授权图片，等待其结果。用view:pixels读取，不生成素材。' });
      let saved: Run | undefined;
      const deadline = Date.now() + 30000;
      do {
        saved = local.store.get<Run>('run', started.id, f.scope.ownerId);
        if (saved && saved.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 15));
      } while (Date.now() < deadline);
      assert.equal(saved?.status, 'completed', JSON.stringify({ saved, seen }));
      assert.equal(childRequests, 2, JSON.stringify({
        seen, tasks: local.collaboration.tasks(f.scope.ownerId, session.id),
        results: f.requests.flatMap((b) => b.messages.filter((m: any) => m.role === 'tool')),
      }));
      const expected = await f.service.samplePixels(f.scope, source);
      assert.deepEqual(seen[0], {role: 'main', shas: [sha(expected.bytes)]});
      const original = f.requests[0].messages.find((m:any) => m.role === 'user' &&
        Array.isArray(m.content) && m.content.some((p:any) => p.type === 'image_url'));
      assert(original.content.some((p:any) => p.type === 'text' && p.text.includes('只读核对附件图像')));
      assert(seen.every(r => r.shas.length <= 1), JSON.stringify(seen));
      for (const role of ['main', 'child'])
        assert(seen.some((request) => request.role === role && request.shas.includes(sha(expected.bytes))),
          JSON.stringify(seen));
      assert.equal(local.collaboration.tasks(f.scope.ownerId, session.id).length, 1);
      assert.equal(f.api.store.list('perception-job').length, 0);
      assert.equal(f.api.store.list('generation-job').length, 0);
    } finally { await local.app.close(); }
  });

test('immutable final and selected captures deliver only exact authorized bytes with no fallback',
  { timeout: 30000 }, async (t) => {
    const f = await fixture(t);
    const playtests = new PlaytestService(f.api.store, f.directory, f.executor,
      {} as ProjectService, f.api.app.listeningOrigin);
    const id = randomUUID(), final = raster(11);
    const captured = (await f.service.samplePixels(f.scope, raster(44))).bytes;
    const folder = join(f.directory, 'playtests', f.scope.ownerId, id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'screenshot.png'), final);
    await writeFile(join(folder, 'capture-1.jpg'), captured);
    const job = { id, projectId: f.scope.projectId, sessionId: f.scope.sessionId,
      runId: f.scope.runId, status: 'passed', sourceSha256: sha('actual saved project'),
      screenshotSha256: sha(final), captures: [{ id: 'capture-1', phase: 'claimed-victory',
        seconds: 1, bytes: captured.length, sha256: sha(captured) }] } as PlaytestJob;
    f.api.store.put('playtest', f.scope.ownerId, job);
    const attest = async (targetId?: string) => {
      const observationId = 'saved-observation', observedAt = new Date().toISOString();
      const raw = JSON.stringify({ version: 'playtest-observed-state-v1',
        provenance: 'game-declared-untrusted', playtestId: id, projectId: job.projectId,
        sessionId: job.sessionId, runId: job.runId, sourceSha256: job.sourceSha256,
        observationId, observedAt, step: 1, state: { phase: 'battle', wave: 5 } });
      Object.assign(job.captures![0], { sourceSha256: job.sourceSha256, observationId });
      const all = [{ field: 'wave', op: 'eq' as const, value: 5 }];
      const evidence = { provenance: 'game-declared-untrusted' as const, observationId,
        observedAt, step: 1, sourceSha256: job.sourceSha256!,
        evidenceRef: targetId ? `capture-target-${targetId}.json` : 'stop-match.json',
        evidenceBytes: Buffer.byteLength(raw), evidenceSha256: sha(raw),
        captureId: 'capture-1', captureSha256: sha(captured), captureKind: 'sample-jpeg' as const };
      if (targetId) job.captureTargets = [{ id: targetId, all, evidence }];
      else {
        job.stopWhen = { all };
        job.stopEvidence = { match: evidence, satisfied: true, requestedHoldMs: 0,
          holdObservedMs: 0, holdSamples: 1, timing: 'observation-and-capture; sampled-hold',
          lastObservationId: observationId };
      }
      await writeFile(join(folder, evidence.evidenceRef), raw);
      f.api.store.put('playtest', f.scope.ownerId, job);
    };
    let capable = true, samples = 0;
    const [tool] = createPerceptionTools({ owner: f.scope.ownerId, project: f.scope.projectId,
      session: f.scope.sessionId, run: f.scope.runId, token: f.auth.token,
      runs: new Set([f.scope.runId]), allowed: ['inspect_playtest_capture'], playtests,
      references: {} as ReferenceMediaService, canReadPixels: () => capable,
      samplePixels: (bytes, signal) => { samples++; return f.service.samplePixels(f.scope, bytes, signal); } });
    for (const captureId of [undefined, 'final', 'capture-1']) {
      const args = { playtestId: id, captureKind: 'pixels', ...(captureId ? { captureId } : {}) };
      const { wire } = await f.runAgent('inspect_playtest_capture', args, [tool]);
      const pixels = captureId === 'capture-1' ? captured : final;
      const expected = await f.service.samplePixels(f.scope, pixels);
      assert.equal(wireImages(wire).length, 1, JSON.stringify(wire.messages));
      assert.equal(sha(wireImages(wire)[0]), sha(expected.bytes));
      assert(JSON.stringify(wire.messages).includes(sha(pixels)));
      assert(JSON.stringify(wire.messages).includes('game-declared-untrusted'));
    }
    const failed = async (args: object, match?: RegExp) => {
      const result = await tool.execute(randomUUID(), args);
      assert.equal(result.details.failed, true, JSON.stringify(result.content));
      assert(!result.content.some((p) => p.type === 'image'));
      if (match) assert.match(JSON.stringify(result.content), match);
    };
    const before = samples;
    for (const captureId of ['capture-2', 'target:missing', 'stop'])
      await failed({ playtestId: id, captureKind: 'pixels', captureId });
    for (const extra of [{ question: 'why' }, { renderingView: 'summary' }, { referenceAudio: {} }])
      await failed({ playtestId: id, captureKind: 'pixels', ...extra });
    assert.equal(samples, before);
    await attest(); await attest('combat');
    for (const captureId of ['stop', 'target:combat']) {
      const { wire } = await f.runAgent('inspect_playtest_capture',
        { playtestId: id, captureKind: 'pixels', captureId }, [tool]);
      assert.equal(sha(wireImages(wire)[0]), sha((await f.service.samplePixels(f.scope, captured)).bytes));
      assert(JSON.stringify(wire.messages).includes(captureId));
    }
    const after = samples;
    await writeFile(join(folder, 'capture-target-combat.json'), '{}');
    await failed({ playtestId: id, captureKind: 'pixels', captureId: 'target:combat' });
    await writeFile(join(folder, 'capture-1.jpg'), raster(22));
    await failed({ playtestId: id, captureKind: 'pixels', captureId: 'capture-1' }, /哈希/);
    f.api.store.put('playtest', f.scope.ownerId, { ...job, sessionId: randomUUID(), runId: randomUUID() });
    await failed({ playtestId: id, captureKind: 'pixels' }, /当前会话/);
    f.api.store.put('playtest', f.scope.ownerId, job); capable = false;
    await failed({ playtestId: id, captureKind: 'pixels' }, /未声明/);
    assert.equal(samples, after);
    assert.equal(f.api.store.list('perception-job').length, 0);
  });

test('archive integrity, builtin call binding and latest-two retention cannot mint or confuse images',
  { timeout: 30000 }, async (t) => {
    const f = await fixture(t), messages: AgentMessage[] = [], samples: Buffer[] = [];
    for (let index = 0; index < 4; index++) {
      const source = noisyRaster(index), assetId = randomUUID(), sample = await f.service.samplePixels(f.scope, source);
      assert(sample.bytes.length <= 48000 && sample.sample.width < 1024);
      samples.push(sample.bytes);
      const result = directImageReadResult({ kind: 'attachment', assetId, assetSha256: sha(source) },
        sample.sample, sample.bytes);
      const oversized = Buffer.concat([sample.bytes, Buffer.alloc(48001 - sample.bytes.length)]);
      assert.throws(() => directImageReadResult(
        { kind: 'attachment', assetId, assetSha256: sha(source) },
        { ...sample.sample, bytes: oversized.length, sampleSha256: sha(oversized) }, oversized));
      const call = { id: 'call-' + index, name: 'analyze_attachment', arguments: { assetId, view: 'pixels' } };
      const detail = f.archive.save(f.scope, call, result, false, new Date().toISOString());
      messages.push({ role: 'assistant', provider: 'lightmao:kimi-k3-1-pro-261024', model: 'doubao',
        api: 'openai-completions', timestamp: Date.now(), stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [{ type: 'toolCall', ...call }] } as AssistantMessage,
      { role: 'toolResult', toolCallId: call.id, toolName: call.name, content: result.content,
        details: result.details, isError: false, timestamp: Date.now() });
      assert.equal(f.archive.result(detail).content.filter((p) => p.type === 'image').length, 1);
      assert.equal(readArchivedDirectImage('mcp_image', call.arguments, result), undefined);
      assert.equal(readArchivedDirectImage(call.name, { ...call.arguments, question: 'extra' }, result), undefined);
      const bad = structuredClone(result);
      bad.content.find((p) => p.type === 'image')!.data = raster(100).toString('base64');
      assert.equal(readArchivedDirectImage(call.name, call.arguments, bad), undefined);
      const dimensionLie = structuredClone(result);
      dimensionLie.details.directImageRead.sample.width++;
      assert.equal(readArchivedDirectImage(call.name, call.arguments, dimensionLie), undefined);
      const failed = f.archive.save({ ...f.scope, runId: 'failed-run' }, call, result, true, new Date().toISOString());
      assert.equal(f.archive.result(failed).content.filter((p) => p.type === 'image').length, 0);
    }
    messages.push({ role: 'user', content: 'Keep the recent image evidence.', timestamp: Date.now() });
    const projected = f.archive.normalize(messages, f.scope, new Set([f.scope.runId]), { purpose: 'subagent' });
    const rows = projected.filter((m) => m.role === 'toolResult');
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((m) => m.content.filter((p) => p.type === 'image').length), [0, 0, 1, 1]);
    assert(JSON.stringify(rows[0]).includes('省略'));
    const model = gatewayModel(f.api.app.listeningOrigin, 1024000, undefined, 'kimi-k3-1-pro-261024', 0);
    const agent = new Agent({ initialState: { model, tools: [], messages: projected,
      systemPrompt: 'Report remaining uncertainty.' }, identity: { attribution: null },
      streamFn: arkStream(f.auth.token) });
    await agent.prompt('Report the existing image transport evidence.');
    const wire = f.requests.at(-1);
    assert.deepEqual(wireImages(wire).map((bytes) => sha(bytes)), samples.slice(-2).map((bytes) => sha(bytes)));
    const budget = finalModelRequestBudget(wire, model);
    assert(budget.inputTokens >= samples.slice(-2).reduce((sum, bytes) => sum + bytes.toString('base64').length, 0),
      'the final conservative budget must charge serialized image bodies, not only the text summaries');
    const details = f.archive.list(f.scope.ownerId, f.scope.projectId).filter((d) => d.runId === f.scope.runId);
    const spoof = structuredClone(messages);
    const otherCall = spoof.find((m) => m.role === 'assistant') as AssistantMessage;
    const part = otherCall.content.find((p) => p.type === 'toolCall')!;
    if (part.type === 'toolCall') part.name = 'mcp_image';
    const otherResult = spoof.find((m) => m.role === 'toolResult')!;
    if (otherResult.role === 'toolResult') otherResult.details = { archiveRef: details[0].id };
    assert.throws(() => f.archive.normalize(spoof, f.scope), /执行详情/);
    const detail = details[0], payload = f.api.store.get<{ id: string; text: string }>(
      'tool-payload', detail.id, f.scope.ownerId)!;
    const changed = JSON.parse(payload.text);
    changed.result.content.find((p: any) => p.type === 'image').data = raster(200).toString('base64');
    f.api.store.put('tool-payload', f.scope.ownerId, { ...payload, text: JSON.stringify(changed) });
    assert.throws(() => f.archive.result(detail), /执行详情/);
    assert(modelImageInput('kimi-k3-1-pro-261024'));
    assert(modelImageInput('doubao-seed-evolving'));
    assert(modelImageInput(DEFAULT_AGENT_MODEL));
    assert(!modelImageInput('deepseek-v4-pro-ga-260813'));
    assert(!modelImageInput('unknown-vision-role'));
  });
