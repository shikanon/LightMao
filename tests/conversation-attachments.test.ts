import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { createApi } from '../apps/api/server.ts';
import { Store } from '../packages/shared/store.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { perceptionInput, type PerceptionJob } from '../packages/shared/perception.ts';
import type { Asset, GenerationJob } from '../packages/shared/types.ts';
import { generationImageDimensions } from '../packages/shared/generation-layers.ts';
import { attachmentLayerComparison } from '../apps/agent/attachment-layer-comparison.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import {
  ConversationAttachmentService,
  createConversationAttachmentTools,
  findCompletedConversationAsset,
} from '../apps/agent/conversation-attachments.ts';
function crc32(bytes: Buffer) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}
function png(color = [40, 170, 220], alpha?: number) {
  const chunk = (name: string, data: Buffer) => {
    const type = Buffer.from(name),
      length = Buffer.alloc(4),
      crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([length, type, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(64, 0);
  header.writeUInt32BE(48, 4);
  header[8] = 8;
  header[9] = alpha === undefined ? 2 : 6;
  const channels = alpha === undefined ? 3 : 4;
  const stride = 1 + 64 * channels;
  const pixels = Buffer.alloc(48 * stride);
  for (let y = 0; y < 48; y++)
    for (let x = 0; x < 64; x++) {
      const offset = y * stride + 1 + x * channels;
      pixels[offset] = color[0];
      pixels[offset + 1] = color[1];
      pixels[offset + 2] = color[2];
      if (alpha !== undefined) pixels[offset + 3] = alpha;
    }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('scoped generated WAV goes to audio perception with exact bytes and durable receipt', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lm-attachment-audio-'));
  const store = new Store(join(root, 'local.sqlite'));
  const apiUrl = 'http://127.0.0.1:1';
  const service = new ConversationAttachmentService({
    store,
    dataDir: root,
    apiUrl,
    executor: {} as IsolatedExecutor,
  });
  t.after(async () => {
    await service.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const clip = (name: string, value: number) => {
    const data = Buffer.alloc(44 + 4800);
    data.write('RIFF');
    data.writeUInt32LE(data.length - 8, 4);
    data.write('WAVEfmt ', 8);
    data.writeUInt32LE(16, 16);
    data.writeUInt16LE(1, 20);
    data.writeUInt16LE(1, 22);
    data.writeUInt32LE(24000, 24);
    data.writeUInt32LE(48000, 28);
    data.writeUInt16LE(2, 32);
    data.writeUInt16LE(16, 34);
    data.write('data', 36);
    data.writeUInt32LE(data.length - 44, 40);
    data.writeInt16LE(value, 44);
    return {
      data,
      asset: {
        id: randomUUID(), name, mime: 'audio/wav', size: data.length, sha256: digest(data),
        createdAt: new Date().toISOString(),
      },
    };
  };
  const actual = clip('generated.wav', 1000);
  const reference = clip('reference.wav', 2000);
  const foreign = clip('outside.wav', 3000);
  const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'child', runId: 'artist-run' };
  const jobs = [actual, foreign].map(({ asset }, index) => ({
    projectId: scope.projectId,
    requestId: (index ? 'outside-run' : scope.runId) + ':generate_audio',
    status: 'completed',
    kind: 'audio',
    asset,
  })) as GenerationJob[];
  const [tool] = createConversationAttachmentTools({
    service,
    ...scope,
    token: 'test',
    allowed: ['analyze_attachment'],
    assetIds: new Set([reference.asset.id]),
    authorizeGeneratedAsset: async (id) =>
      findCompletedConversationAsset(jobs, scope.projectId, new Set([scope.runId]), id),
  });
  const receipts: PerceptionJob[] = [];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url);
    assert.equal(route.origin, apiUrl);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test');
    requests++;
    if (route.pathname === '/api/perception' && init.method === 'POST') {
      const payload = perceptionInput.parse(JSON.parse(String(init.body)));
      assert.equal(payload.purpose, 'audio');
      assert.doesNotMatch(payload.question, /游戏|试玩/u);
      assert.equal(payload.sourceVersion, actual.asset.sha256);
      assert.equal(payload.referenceVersion, reference.asset.sha256);
      assert.deepEqual(payload.frames, []);
      assert.deepEqual(payload.audios.map((audio) => Buffer.from(audio.data, 'base64')), [
        reference.data, actual.data,
      ]);
      const receipt = {
        ...scope,
        id: randomUUID(),
        requestId: payload.requestId,
        purpose: payload.purpose,
        sourceVersion: payload.sourceVersion,
        referenceVersion: payload.referenceVersion,
        model: 'audio-fixture',
        status: 'queued',
        inputSha256: digest(Buffer.from(String(init.body))),
        createdAt: actual.asset.createdAt,
        updatedAt: actual.asset.createdAt,
        inputManifest: payload.audios.map((audio) => ({
          id: audio.id,
          kind: 'audio' as const,
          sha256: digest(Buffer.from(audio.data, 'base64')),
          bytes: Buffer.from(audio.data, 'base64').length,
          seconds: audio.offsetSeconds,
          durationSeconds: audio.durationSeconds,
        })),
      } satisfies PerceptionJob;
      receipts.push(receipt);
      return Response.json(receipt, { status: 202 });
    }
    if (route.pathname === '/api/perception/' + receipts[0]?.id) return Response.json(receipts[0]);
    for (const { asset, data } of [actual, reference]) {
      if (route.pathname === '/api/assets/' + asset.id + '/preview') return Response.json({ asset });
      if (route.pathname === '/api/assets/' + asset.id + '/download')
        return new Response(new Uint8Array(data));
    }
    throw Error('Unexpected request to ' + route.pathname);
  });
  const invoke = async (assetId: string) => {
    const reply = await tool.execute('fixture', { assetId, referenceAssetId: reference.asset.id });
    const block = reply.content[0];
    assert.equal(block.type, 'text');
    return JSON.parse(block.text);
  };
  assert.match((await invoke(foreign.asset.id)).error, /当前会话/);
  assert.equal(requests, 0);
  const result = await invoke(actual.asset.id);
  assert.equal(result.attachment.pcm.durationSeconds, 0.1);
  assert.equal(result.wholeGameAcceptance, false);
  assert.equal(result.id, receipts[0].id);
  assert.equal(store.list<any>('attachment-perception-intent', scope.ownerId)[0].purpose, 'audio');
  assert.equal((await invoke(actual.asset.id)).id, result.id);
  assert.equal(receipts.length, 1);
  receipts[0].inputManifest[0].durationSeconds = 1;
  assert.match((await invoke(actual.asset.id)).error, /封存输入不符/);
  assert.equal(receipts.length, 1);
});

test('a child can read original attachment reviews without copying IDs or retrying requests', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lm-recent-attachment-reviews-'));
  const store = new Store(join(root, 'local.sqlite'));
  const scope = { ownerId: 'owner', projectId: 'cloud-project', sessionId: 'child', token: 'test' };
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const jobs = new Map<string, PerceptionJob>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    const job = jobs.get(req.url?.split('/').at(-1) || '');
    if (!job || req.method !== 'GET' || req.headers.authorization !== 'Bearer test') {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(job));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const service = new ConversationAttachmentService({
    store,
    dataDir: root,
    apiUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    executor: {} as IsolatedExecutor,
  });
  const seed = (
    second: number,
    status: PerceptionJob['status'],
    changes: {
      ownerId?: string;
      projectId?: string;
      sessionId?: string;
      runId?: string;
      state?: string;
    } = {},
  ) => {
    const assetId = randomUUID(),
      referenceAssetId = randomUUID(),
      jobId = randomUUID(),
      id = digest(assetId);
    const intent = {
      id,
      ownerId: scope.ownerId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      runId: 'original-attempt',
      assetId,
      sourceSha256: digest(assetId),
      referenceAssetId,
      referenceSha256: digest(referenceAssetId),
      requestId: 'attachment:' + id,
      state: 'submitted',
      createdAt: new Date(second * 1000).toISOString(),
      jobId,
      sampledFrames: [
        {
          id: 'reference-attachment-' + referenceAssetId,
          sha256: digest('reference pixels'),
          bytes: 3,
          seconds: 0,
        },
        {
          id: 'actual-attachment-' + assetId,
          sha256: digest('actual pixels'),
          bytes: 4,
          seconds: 0,
        },
      ],
      ...changes,
    };
    store.put('attachment-perception-intent', intent.ownerId, intent);
    const job: PerceptionJob = {
      id: jobId,
      projectId: intent.projectId,
      sessionId: intent.sessionId,
      runId: intent.runId,
      requestId: intent.requestId,
      purpose: 'vision',
      status,
      model: 'fixture-model',
      createdAt: intent.createdAt,
      updatedAt: intent.createdAt,
      inputSha256: digest('input'),
      sourceVersion: intent.sourceSha256,
      referenceVersion: intent.referenceSha256,
      inputManifest: intent.sampledFrames.map((frame) => ({ ...frame, kind: 'image' })),
      ...(status === 'completed'
        ? {
            outputSha256: digest('actual completed output ' + jobId),
            result: {
              summary: '观察到了源素材'.repeat(26) + '，顶部图层混入了伤害数字。',
              observations: [],
              unknowns: [],
            },
          }
        : {}),
    };
    jobs.set(jobId, job);
    return job;
  };
  const makeTools = (
    recentAttachmentReviews?: Parameters<typeof createPerceptionTools>[0]['recentAttachmentReviews'],
  ) =>
    createPerceptionTools({
      references: {} as Parameters<typeof createPerceptionTools>[0]['references'],
      playtests: {} as Parameters<typeof createPerceptionTools>[0]['playtests'],
      owner: scope.ownerId,
      project: 'private-copy',
      referenceProject: scope.projectId,
      session: scope.sessionId,
      run: 'restored-attempt',
      token: scope.token,
      allowed: ['get_perception_result'],
      runs: new Set(['restored-attempt']),
      recentAttachmentReviews,
    });
  try {
    seed(1, 'completed');
    const complete = seed(2, 'completed');
    const mismatched = seed(3, 'completed');
    mismatched.referenceVersion = digest('different reference');
    const failed = seed(4, 'failed');
    const queued = seed(5, 'queued');
    seed(6, 'completed', { ownerId: 'other-owner' });
    seed(7, 'completed', { sessionId: 'sibling' });
    seed(8, 'completed', { projectId: 'different-project' });
    seed(9, 'unknown', { state: 'unknown' });
    const [read] = makeTools((signal) => service.readRecentReviews(scope, signal));
    const args = { recentAttachmentReviews: true };
    assert.deepEqual((await makeTools()[0].execute('no-grant', args)).details, { failed: true });
    assert.deepEqual((await read.execute('mixed', { ...args, jobId: queued.id })).details, {
      failed: true,
    });
    assert.deepEqual((await read.execute('aborted', args, AbortSignal.abort())).details, {
      failed: true,
    });
    assert.deepEqual(requests, []);
    const result = await read.execute('reviews', args);
    const content = result.content[0];
    assert.equal(content.type, 'text');
    if (content.type !== 'text') throw Error('Missing text result');
    const visible = summarizeToolOutput('get_perception_result', content.text, false);
    const value = JSON.parse(visible);
    assert.equal(value.observationsOnly, true);
    assert.deepEqual(
      value.items.map((item: { jobId: string; status: string }) => [item.jobId, item.status]),
      [
        [queued.id, 'queued'],
        [failed.id, 'failed'],
        [mismatched.id, 'unavailable'],
        [complete.id, 'completed'],
      ],
    );
    assert.equal(value.items[2].observationExcerpt, undefined);
    assert.equal(value.items[3].observationExcerpt.length, 80);
    assert.deepEqual(
      requests.sort(),
      [queued, failed, mismatched, complete].map((job) => 'GET /api/perception/' + job.id).sort(),
    );
    await t.test('host gives the child scoped results beyond the four newest without reopening settled jobs', async () => {
      requests.length = 0;
      const sessionId = 'art-child';
      const scoped = { ...scope, sessionId };
      const originals = Array.from({ length: 7 }, (_, i) =>
        seed(10 + i, 'completed', { sessionId }),
      );
      const changed = seed(17, 'completed', { sessionId });
      changed.inputManifest[1].sha256 = digest('different actual image');
      seed(18, 'completed', { sessionId, runId: 'other-attempt' });
      seed(19, 'completed', { sessionId, ownerId: 'other-owner' });
      seed(20, 'completed', { sessionId: 'sibling-child' });
      const observe = service.createChildReviewObserver(scoped, new Set(['original-attempt']));
      const first = await observe();
      assert.equal(first?.checked, 4);
      assert.equal(first.pairedIntentCount, 8);
      assert.equal(first.completedObserved, 3);
      assert(first.items.some((item) => item.jobId === changed.id && item.status === 'unavailable'));
      const next = await observe();
      assert.equal(next?.checked, 4);
      assert.equal(next.completedObserved, 7);
      assert.equal(next.grantsAcceptance, false);
      assert(Buffer.byteLength(JSON.stringify(next)) <= 4600);
      assert(
        next.items.some(
          (item) => item.jobId === originals[0].id && item.observationExcerpt?.includes('伤害数字'),
        ),
      );
      assert.deepEqual(
        requests.sort(),
        [...originals, changed].map((job) => 'GET /api/perception/' + job.id).sort(),
      );
      const cached = await observe();
      assert.equal(cached?.checked, 0);
      assert.equal(cached.completedObserved, 7);
      assert.equal(requests.length, 8);
      await assert.rejects(observe(AbortSignal.abort()), { name: 'AbortError' });
    });
  } finally {
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
test(
  'actual image attachment bytes become a bounded built-in frame without ffmpeg, persist one intent and recover a lost submit response without replay',
  { timeout: 60000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-image-attachment-')),
      store = new Store(join(root, 'local.sqlite')),
      executor = new IsolatedExecutor(join(root, 'runtime'));
    await executor.ready();
    let calls = 0,
      assetId = '',
      wire: any,
      dropSubmit = false;
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      wire = JSON.parse(raw);
      calls++;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Actual attached frame received',
                  observations: [
                    {
                      evidenceId: 'actual-attachment-' + assetId,
                      text: 'Protocol fixture observes actual JPEG bytes',
                      confidence: 1,
                    },
                  ],
                  unknowns: ['No audio supplied'],
                }),
              },
            },
          ],
          usage: { total_tokens: 20 },
        }),
      );
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const api = await createApi({
      dataDir: join(root, 'api'),
      demo: true,
      arkKey: 'attachment-protocol-key',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    api.app.addHook('onSend', async (req, _, payload) => {
      if (dropSubmit && req.url === '/api/perception' && req.method === 'POST') {
        dropSubmit = false;
        req.raw.socket.destroy();
      }
      return payload;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json(),
      bytes = png(),
      service = new ConversationAttachmentService({
        store,
        dataDir: root,
        apiUrl: api.app.listeningOrigin,
        executor,
        ffmpegPath: join(root, 'absent'),
      });
    const scope = {
      ownerId: login.user.id,
      token: login.token,
      projectId: 'project-attachment',
      sessionId: 'session-attachment',
      runId: 'run-attachment',
    };
    async function upload(name: string, mime: string, data: Buffer) {
      const form = new FormData();
      form.append('file', new Blob([data as any], { type: mime }), name);
      const r = await fetch(api.app.listeningOrigin + '/api/assets', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + login.token },
        body: form,
      });
      assert(r.ok);
      return r.json() as Promise<Asset>;
    }
    try {
      const asset = await upload('actual.png', 'image/png', bytes);
      assetId = asset.id;
      const first = (await service.inspect(scope, { assetId })) as any;
      assert(first.id);
      assert.equal(
        first.attachment.sample.sourceSha256,
        createHash('sha256').update(bytes).digest('hex'),
      );
      assert.deepEqual([first.attachment.sample.width, first.attachment.sample.height], [64, 48]);
      const result = await api.app.inject({
        url: '/api/perception/' + first.id + '?wait=5',
        headers: { authorization: 'Bearer ' + login.token },
      });
      assert.equal(result.json().status, 'completed');
      assert.equal(wire.model, 'doubao-seed-evolving');
      assert(
        wire.messages[1].content.some(
          (c: any) =>
            c.type === 'image_url' && c.image_url.url.startsWith('data:image/jpeg;base64,'),
        ),
      );
      assert.equal(((await service.inspect(scope, { assetId })) as any).id, first.id);
      assert.equal(calls, 1);
      const download = await fetch(api.app.listeningOrigin + `/api/assets/${assetId}/download`, {
        headers: { authorization: 'Bearer ' + login.token },
      });
      assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
      dropSubmit = true;
      await assert.rejects(
        service.inspect(scope, { assetId, question: 'A separately requested second inspection' }),
      );
      const lost = api.store.list<any>('perception-job', scope.ownerId).at(-1)!;
      await api.perception.wait(scope.ownerId, lost.id, 5);
      for (let i = 0; i < 82; i++)
        api.store.put('perception-job', scope.ownerId, {
          ...api.perception.get(scope.ownerId, lost.id),
          id: randomUUID(),
          ownerId: scope.ownerId,
          key: 'terminal-padding-' + i,
          requestId: 'terminal-padding-' + i,
          createdAt: '2026-11-01T00:00:00.000Z',
        });
      assert(
        !api.perception.list(scope.ownerId, scope.projectId).some((job) => job.id === lost.id),
      );
      const resumed = (await service.inspect(scope, {
        assetId,
        question: 'A separately requested second inspection',
      })) as any;
      assert(resumed.id);
      await api.app.inject({
        url: '/api/perception/' + resumed.id + '?wait=5',
        headers: { authorization: 'Bearer ' + login.token },
      });
      assert.equal(calls, 2, 'unknown paid submission must be read, not replayed');
      const document = await upload(
        'notes.md',
        'text/markdown',
        Buffer.from('line-one\nline-two\n'),
      );
      const page = (await service.inspect(scope, {
        assetId: document.id,
        offset: 9,
        limit: 8,
      })) as any;
      assert.equal(page.text, 'line-two');
      const tool = createConversationAttachmentTools({
        ...scope,
        service,
        assetIds: new Set([assetId]),
        allowed: ['analyze_attachment'],
      })[0];
      const rejected = await tool.execute('outside', { assetId: document.id }, undefined);
      assert((rejected.details as any).failed);
      assert.equal(calls, 2);
      const reference = await upload('reference.png', 'image/png', png([200, 20, 30]));
      const hidden = await upload('hidden-rgb.png', 'image/png', png([230, 0, 180], 0));
      const comparisonTool = createConversationAttachmentTools({
        ...scope,
        service,
        assetIds: new Set([hidden.id, reference.id]),
        allowed: ['analyze_attachment'],
      })[0];
      const outsideReference = await comparisonTool.execute('outside-reference', {
        assetId: hidden.id,
        referenceAssetId: asset.id,
      });
      assert((outsideReference.details as any).failed);
      assert.equal(calls, 2, 'an unselected reference cannot be read or sent to a model');
      assetId = hidden.id;
      const comparisonInput = {
        assetId: hidden.id,
        referenceAssetId: reference.id,
        question: '比较素材与参考的可见外观',
      };
      const comparison = await comparisonTool.execute('compare', comparisonInput);
      assert(!(comparison.details as any).failed, JSON.stringify(comparison.content));
      const paired = JSON.parse(comparison.content.find((part) => part.type === 'text')!.text);
      const pairedResult = (
        await api.app.inject({
          url: '/api/perception/' + paired.id + '?wait=5',
          headers: { authorization: 'Bearer ' + login.token },
        })
      ).json();
      assert.equal(pairedResult.status, 'completed');
      assert.equal(
        pairedResult.purpose,
        'vision',
        'asset comparison never becomes game acceptance',
      );
      assert.equal(pairedResult.sourceVersion, hidden.sha256);
      assert.equal(pairedResult.referenceVersion, reference.sha256);
      assert.deepEqual(
        pairedResult.inputManifest.map((item: any) => item.id),
        ['reference-attachment-' + reference.id, 'actual-attachment-' + hidden.id],
      );
      const images = wire.messages[1].content.filter((part: any) => part.type === 'image_url');
      assert.equal(
        images.length,
        2,
        'the real reference and actual image share one provider request',
      );
      const actualJpeg = Buffer.from(images[1].image_url.url.split(',')[1], 'base64');
      const decoded = await sharp(actualJpeg).raw().toBuffer();
      assert.equal(decoded.length, 64 * 48 * 3);
      assert(
        decoded.every((channel) => channel >= 245),
        'alpha-zero RGB must be invisible over white, not sent as a bright hidden sprite',
      );
      const duplicate = await comparisonTool.execute('same-comparison', comparisonInput);
      assert.equal(
        JSON.parse(duplicate.content.find((part) => part.type === 'text')!.text).id,
        paired.id,
      );
      assert.equal(calls, 3);
      dropSubmit = true;
      const separateComparison = { ...comparisonInput, question: '独立复查原图与素材的缺失部件' };
      await assert.rejects(service.inspect(scope, separateComparison));
      const lostPair = api.store.list<any>('perception-job', scope.ownerId).at(-1)!;
      await api.perception.wait(scope.ownerId, lostPair.id, 5);
      for (let i = 0; i < 82; i++)
        api.store.put('perception-job', scope.ownerId, {
          ...api.perception.get(scope.ownerId, lostPair.id),
          id: randomUUID(),
          ownerId: scope.ownerId,
          key: 'pair-terminal-padding-' + i,
          requestId: 'pair-terminal-padding-' + i,
          createdAt: '2026-11-01T00:00:00.000Z',
        });
      assert(
        !api.perception.list(scope.ownerId, scope.projectId).some((job) => job.id === lostPair.id),
      );
      const recoveredPair = (await service.inspect(scope, separateComparison)) as any;
      await api.app.inject({
        url: '/api/perception/' + recoveredPair.id + '?wait=5',
        headers: { authorization: 'Bearer ' + login.token },
      });
      assert.equal(calls, 4, 'a lost paired-inspection response reconciles the same paid request');
      const layer = await upload('subject-layer.png', 'image/png', png([70, 24, 100], 160));
      const generation = {
        id: randomUUID(),
        projectId: scope.projectId,
        sessionId: 'artist-session',
        requestId: 'artist-run:decompose',
        status: 'completed',
        kind: 'image',
        asset,
        sourceReferenceAssetId: reference.id,
        sourceReferenceSha256: reference.sha256,
        layers: [
          { zIndex: 0, size: '64x48', asset },
          {
            zIndex: 2,
            name: 'Target subject',
            size: '64x48',
            boundingBox: { absolute: [16, 12, 40, 32] },
            asset: layer,
          },
        ],
      } as GenerationJob;
      const compareLayer = createConversationAttachmentTools({
        ...scope,
        service,
        allowed: ['analyze_attachment'],
        assetIds: new Set([reference.id]),
        authorizeGeneratedAsset: async (id) =>
          findCompletedConversationAsset([generation], scope.projectId, new Set(['artist-run']), id),
      })[0];
      const layerInput = {
        assetId: layer.id,
        referenceAssetId: reference.id,
        question: 'Compare the visible outline and clothing of the target',
      };
      assetId = layer.id;
      const layerResult = await compareLayer.execute('layer', layerInput);
      assert(!(layerResult.details as any).failed, JSON.stringify(layerResult.content));
      const scoped = JSON.parse(layerResult.content.find((part) => part.type === 'text')!.text);
      assert.equal(scoped.assessmentScope, 'reference-layer-diagnostic-only');
      assert.equal(scoped.layerComparison.generationJobId, generation.id);
      assert.deepEqual(scoped.reference.sample.referenceCrop, { x: 13, y: 9, width: 30, height: 26 });
      const scopedResult = await api.perception.wait(scope.ownerId, scoped.id, 5);
      assert.equal(scopedResult.status, 'completed');
      assert.equal(scopedResult.referenceVersion, reference.sha256);
      const scopedParts = wire.messages[1].content;
      const sentReference = Buffer.from(
        scopedParts.filter((part: any) => part.type === 'image_url')[0].image_url.url.split(',')[1],
        'base64',
      );
      assert.deepEqual(generationImageDimensions(sentReference), {
        mime: 'image/jpeg', width: 30, height: 26,
      });
      assert.equal(scopedResult.inputManifest[0].sha256, createHash('sha256').update(sentReference).digest('hex'));
      const prompt = scopedParts.find((part: any) => part.type === 'text').text;
      assert.match(prompt, /只核对已选图层/);
      assert.doesNotMatch(prompt, /按网格位置对应/);
      assert.equal(calls, 5);
      const reread = await compareLayer.execute('same-layer', layerInput);
      assert.equal(JSON.parse(reread.content.find((part) => part.type === 'text')!.text).id, scoped.id);
      assert.equal(calls, 5);

      // A request started on the prior implementation keeps its exact native identity.
      const legacyInput = { ...layerInput, question: 'Resume the comparison started before upgrading' };
      dropSubmit = true;
      await assert.rejects(service.inspect(scope, legacyInput));
      const legacy = api.store.list<any>('perception-job', scope.ownerId).at(-1)!;
      await api.perception.wait(scope.ownerId, legacy.id, 5);
      const upgraded = await compareLayer.execute('continue-legacy', legacyInput);
      assert.equal(JSON.parse(upgraded.content.find((part) => part.type === 'text')!.text).id, legacy.id);
      assert.equal(calls, 6);

      const next = await upload('next-layer.png', 'image/png', png([53, 113, 35], 192));
      const later = await upload('later-layer.png', 'image/png', png([183, 61, 82], 192));
      const batch = {
        ...generation,
        layers: [
          ...generation.layers!,
          { ...generation.layers![1], zIndex: 3, asset: next },
          { ...generation.layers![1], zIndex: 4, asset: later },
        ],
      };
      const pairs = [layer, next, later].map((a) => ({
        assetId: a.id,
        referenceAssetId: reference.id,
        layerComparison: attachmentLayerComparison(batch, a.id, reference.id)!,
      }));
      const scaledBatch = {
        ...batch,
        layers: batch.layers.map((part) => part.zIndex === 0
          ? { ...part, size: '80x60' }
          : part.asset.id === next.id
            ? { ...part, boundingBox: { absolute: [20, 15, 50, 40] as [number, number, number, number] } }
            : part),
      };
      pairs[1].layerComparison = attachmentLayerComparison(scaledBatch, next.id, reference.id)!;
      const resumedLayerScope = { ...scope, runId: 'run-attachment-resumed' };
      const runIds = new Set([scope.runId, resumedLayerScope.runId]);
      const reviews = await service.advanceLayerReviews(resumedLayerScope, pairs, runIds);
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].status, 'completed');
      assert.equal(reviews[0].jobId, scoped.id);
      assert.equal(reviews[0].exactReferenceCrop, true);
      assert.equal(calls, 6);
      const originalIntents = JSON.stringify(store.list('attachment-perception-intent', scope.ownerId));
      const readOnly = await service.readExistingLayerReviews(resumedLayerScope, pairs.slice(0, 2), runIds);
      assert.equal(readOnly[0].status, 'completed');
      assert.equal(readOnly[0].jobId, scoped.id);
      assert.equal(readOnly[1].status, 'unavailable', 'an unsubmitted layer remains absent on a read');
      assert.equal(readOnly[0].sourceSha256, layer.sha256);
      assert.equal(readOnly[0].outputSha256, scopedResult.outputSha256);
      assert.equal(calls, 6, 'reading original native jobs cannot call the vision provider');
      assert.equal(JSON.stringify(store.list('attachment-perception-intent', scope.ownerId)), originalIntents);

      let authorized = 0;
      const authorizeNext = async (pair: typeof pairs[number]) => {
        authorized++;
        assert.equal(pair.assetId, next.id);
      };
      assetId = next.id;
      dropSubmit = true;
      await assert.rejects(service.advanceLayerReviews(resumedLayerScope, pairs, runIds, authorizeNext));
      assert.equal(authorized, 1);
      const lostLayer = api.store.list<any>('perception-job', scope.ownerId).at(-1)!;
      await api.perception.wait(scope.ownerId, lostLayer.id, 5);
      const recovered = await service.advanceLayerReviews(resumedLayerScope, pairs, runIds);
      assert.deepEqual(recovered.map(({ jobId, status }) => [jobId, status]), [
        [scoped.id, 'completed'], [lostLayer.id, 'completed'],
      ]);
      assert.equal(recovered[1].coordinateMapping, 'aspect-matched-scale');
      const layerIntent = store.list<any>('attachment-perception-intent', scope.ownerId)
        .find((intent) => intent.jobId === lostLayer.id);
      assert.equal(layerIntent.purpose, 'vision');
      assert.deepEqual(layerIntent.layerReferenceCrop, { x: 13, y: 9, width: 30, height: 26 });
      const mappedFrame = Buffer.from(
        wire.messages[1].content.find((part: any) => part.type === 'image_url').image_url.url.split(',')[1],
        'base64',
      );
      assert.deepEqual(generationImageDimensions(mappedFrame), { mime: 'image/jpeg', width: 30, height: 26 });
      assert.equal(calls, 7, 'only the original cropped comparison reached the provider');

      const badPair = { ...pairs[2], layerComparison: { ...pairs[2].layerComparison, baseWidth: 60 } };
      await assert.rejects(service.advanceLayerReviews(resumedLayerScope, [badPair], runIds, async () => {
        assert.fail('the original frame dimension check must precede submission');
      }), /原图尺寸与图层回执不一致/);
      assert.equal(calls, 7);
    } finally {
      await service.close();
      await executor.close();
      await api.app.close();
      store.close();
      upstream.closeAllConnections();
      await new Promise<void>((r) => upstream.close(() => r()));
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('local preview decodes accepted formats, bounds dimensions, removes metadata and rejects invalid inputs', async () => {
  const { stillPreview } = await import('../apps/agent/still-image.ts');
  const signal = new AbortController().signal;
  for (const format of ['png', 'jpeg', 'webp', 'gif'] as const) {
    const bytes = await sharp(png()).resize(1800, 900).toFormat(format).toBuffer();
    const sample = await stillPreview(bytes, 48000, signal);
    assert.equal(sample.width, 1024);
    assert.equal(sample.height, 512);
    assert(sample.bytes.length <= 48000);
    const info = await sharp(sample.bytes).metadata();
    assert.equal(info.format, 'jpeg');
    assert.equal(info.exif, undefined);
  }
  const crop = await stillPreview(png(), 48000, signal, { x: 5, y: 4, width: 20, height: 10 });
  assert.deepEqual([crop.width, crop.height], [20, 10]);
  await assert.rejects(stillPreview(Buffer.from('<svg/>'), 48000, signal));
  await assert.rejects(stillPreview(png().subarray(0, 32), 48000, signal));
  await assert.rejects(stillPreview(png(), 48000, AbortSignal.abort()));
});

test('image diagnostics match actual preview bytes, count duplicates and exclude unrelated tool captures', async () => {
  const { attachmentDelivery } = await import('../apps/agent/native-image-context.ts');
  const previews = new Map([['a', 'AAA'], ['b', 'AAA'], ['c', 'CCC']]);
  const body = JSON.stringify({ messages: [{ role: 'user', content: ['AAA', 'ZZZ'].map(data =>
    ({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + data } })) }] });
  assert.deepEqual(attachmentDelivery(body, previews, 3), {
    attachments: 3, included: 2, uniquePreviews: 1, requestImages: 2, reason: '部分预览未进入最终请求',
  });
  const disabled = attachmentDelivery('{"input":[]}', previews, 3, '关闭');
  assert.equal(disabled.included, 0);
  assert.equal(disabled.reason, '关闭');
});
