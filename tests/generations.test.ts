import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { GenerationJob, Usage } from '../packages/shared/types.ts';
import { decodePng, encodePng } from '../packages/shared/rgba-png.ts';
import {
  prepareVideoAlphaAnchor,
  videoAlphaAnchorVersion,
} from '../packages/shared/video-alpha-anchor.ts';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPmcAAAAASUVORK5CYII=',
  'base64',
);
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
async function until(fn: () => Promise<GenerationJob>, status: string) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const job = await fn();
    if (job.status === status) return job;
    await delay(20);
  }
  throw Error('Expected generation state ' + status);
}

test(
  'video first and last frames are sent once and each retains its verified asset hash',
  { timeout: 20000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-video-anchor-pair-'));
    const packets: {
      content: { role?: string; image_url?: { url: string }; text?: string }[];
      ratio: string;
    }[] = [];
    const taskId = 'paired-video-fixture';
    const upstream = createServer(async (req, res) => {
      const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
      if (req.url === '/video.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4' }).end(mp4);
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        let body = '';
        for await (const c of req) body += c;
        const packet = JSON.parse(body);
        packets.push(packet);
        if (packet.content[0].text === 'Ambiguous pair') {
          res.writeHead(502).end('{"error":"unconfirmed upstream response"}');
          return;
        }
        res.end(JSON.stringify({ id: taskId }));
      } else
        res.end(
          JSON.stringify({
            id: taskId,
            status: 'succeeded',
            content: { video_url: base + '/video.mp4' },
          }),
        );
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      arkKey: 'anchor-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 10,
    });
    const pixels = (value: number) =>
      encodePng({
        width: 320,
        height: 320,
        data: new Uint8Array(320 * 320 * 4).fill(value),
      });
    try {
      const login = (
        await api.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            name: 'Video anchors',
            email: 'video-anchors@example.test',
            password: 'disposable-test-password',
          },
        })
      ).json();
      const owner = login.user.id;
      const first = await api.assets.upload(owner, 'first.png', 'image/png', pixels(255));
      const last = await api.assets.upload(owner, 'last.png', 'image/png', pixels(175));
      const small = await api.assets.upload(owner, 'too-small.png', 'image/png', png);
      const foreign = await api.assets.upload(
        randomUUID(),
        'foreign.png',
        'image/png',
        pixels(220),
      );
      const input = {
        kind: 'video',
        projectId: randomUUID(),
        sessionId: randomUUID(),
        requestId: randomUUID(),
        name: 'Video pair',
        prompt: 'Follow the two frame anchors',
        referenceAssetId: first.id,
        lastFrameAssetId: last.id,
        duration: 4,
      };
      assert.throws(() => api.generations.create(owner, { ...input, referenceAssetId: undefined }));
      assert.throws(() => api.generations.create(owner, { ...input, kind: 'image' }));
      assert.throws(() =>
        api.generations.create(owner, { ...input, lastFrameAssetId: foreign.id }),
      );
      const bad = api.generations.create(owner, {
        ...input,
        lastFrameAssetId: small.id,
        requestId: randomUUID(),
      });
      await until(async () => api.generations.get(owner, bad.id), 'failed');
      assert.equal(packets.length, 0);
      const start = api.generations.create(owner, input);
      const job = await until(async () => api.generations.get(owner, start.id), 'completed');
      assert.equal(packets.length, 1);
      assert.equal(packets[0].ratio, 'adaptive');
      const roles = packets[0].content.slice(1);
      assert.deepEqual(
        roles.map((ref) => ref.role),
        ['first_frame', 'last_frame'],
      );
      const receivedHashes = roles.map((ref) =>
        createHash('sha256')
          .update(Buffer.from(ref.image_url!.url.split(',')[1], 'base64'))
          .digest('hex'),
      );
      assert.deepEqual(receivedHashes, [first.sha256, last.sha256]);
      assert.equal(job.sourceReferenceAssetId, first.id);
      assert.equal(job.sourceReferenceSha256, first.sha256);
      assert.equal(job.lastFrameAssetId, last.id);
      assert.equal(job.lastFrameSha256, last.sha256);
      assert.equal(api.generations.create(owner, input).id, job.id);
      assert.throws(
        () => api.generations.create(owner, { ...input, lastFrameAssetId: first.id }),
        /内容已变化/,
      );
      const ambiguous = { ...input, prompt: 'Ambiguous pair', requestId: randomUUID() };
      const pending = api.generations.create(owner, ambiguous);
      await until(async () => api.generations.get(owner, pending.id), 'unknown');
      assert.equal(
        api.generations.create(owner, { ...ambiguous, requestId: randomUUID() }).id,
        pending.id,
      );
      assert.equal((await api.generations.reconcile(owner, pending.id)).status, 'unknown');
      assert.equal(packets.length, 2);
      const rgba = new Uint8Array(320 * 320 * 4);
      for (let y = 80; y < 240; y++)
        for (let x = 80; x < 240; x++)
          rgba.set([210, 130, 20, 255], (y * 320 + x) * 4);
      const alpha = encodePng({ width: 320, height: 320, data: rgba });
      const uploaded = await api.assets.upload(owner, 'alpha.png', 'image/png', alpha);
      const { sourceWidth, sourceHeight, sourceSha256, conditioningPixelSha256 } =
        prepareVideoAlphaAnchor(alpha, '16:9', 26).proof;
      const frame = { assetId: uploaded.id, sourceWidth, sourceHeight, sourceSha256, conditioningPixelSha256 };
      const normalized = {
        ...input, requestId: randomUUID(), referenceAssetId: uploaded.id, lastFrameAssetId: undefined,
        videoAlphaAnchors: { version: videoAlphaAnchorVersion, ratio: '16:9', paddingPercent: 26, frames: [frame] },
      };
      const wrong = api.generations.create(owner, {
        ...normalized, requestId: randomUUID(),
        videoAlphaAnchors: { ...normalized.videoAlphaAnchors, frames: [{ ...frame, conditioningPixelSha256: 'a'.repeat(64) }] },
      });
      await until(async () => api.generations.get(owner, wrong.id), 'failed');
      assert.equal(packets.length, 2);
      const composed = api.generations.create(owner, normalized);
      const outcome = await until(async () => api.generations.get(owner, composed.id), 'completed');
      assert.equal(packets.length, 3);
      const conditioning = decodePng(Buffer.from(packets[2].content[1].image_url!.url.split(',')[1], 'base64'));
      assert.deepEqual([conditioning.width, conditioning.height], [1152, 648]);
      assert.equal(createHash('sha256').update(conditioning.data).digest('hex'), conditioningPixelSha256);
      assert.deepEqual(outcome.videoAlphaAnchors, normalized.videoAlphaAnchors);
      assert.equal(outcome.sourceReferenceSha256, uploaded.sha256);
      // Removing the first reference while loading the last frame must stop the POST.
      const read = api.assets.read.bind(api.assets);
      api.assets.read = async (asset) => {
        const data = await read(asset);
        if (asset.id === last.id)
          api.store.put('asset', owner, { ...api.assets.get(owner, first.id), deletedAt: new Date().toISOString() });
        return data;
      };
      const stale = api.generations.create(owner, {
        ...input,
        prompt: 'Deleted during reference read',
        requestId: randomUUID(),
      });
      const stopped = await until(async () => api.generations.get(owner, stale.id), 'failed');
      assert.match(stopped.error!, /参考附件已移除/);
      assert.equal(packets.length, 3);
    } finally {
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'reviewed image references reach Ark as one ordered array with exact byte bindings and one submission',
  { timeout: 20000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-multiple-image-inputs-'));
    const packets: { image: string[]; prompt: string; sequential_image_generation?: string }[] = [];
    const upstream = createServer(async (req, res) => {
      assert.equal(req.url, '/images/generations');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const packet = JSON.parse(raw);
      packets.push(packet);
      res.setHeader('content-type', 'application/json');
      if (packet.prompt === 'Ambiguous multi-image request') res.writeHead(502).end('{}');
      else res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const api = await createApi({
      dataDir: dir,
      arkKey: 'unbilled-multiple-image-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      generationPollMs: 10,
    });
    try {
      const apiUrl = await api.app.listen({ port: 0, host: '127.0.0.1' });
      const login = (
        await api.app.inject({
          method: 'POST',
          url: '/api/auth/register',
          payload: {
            name: 'Image anchors',
            email: 'image-anchors@example.test',
            password: 'disposable-test-password',
          },
        })
      ).json();
      const owner = login.user.id;
      const upload = (name: string, value: number, actor = owner) =>
        api.assets.upload(
          actor,
          name,
          'image/png',
          encodePng({
            width: 32,
            height: 32,
            data: new Uint8Array(32 * 32 * 4).fill(value),
          }),
        );
      const main = await upload('main.png', 255);
      const detail = await upload('detail.png', 150);
      const alternate = await upload('alternate.png', 205);
      const duplicate = await upload('duplicate.png', 255);
      const foreign = await upload('foreign.png', 192, randomUUID());
      const small = await api.assets.upload(owner, 'small.png', 'image/png', png);
      const referenceImageHashes = [main.sha256, detail.sha256, alternate.sha256];
      const args = {
        name: 'Combine synthetic references',
        prompt: 'Combine visible parts of the same synthetic object',
        background: 'opaque' as const,
        referenceAssetId: main.id,
        additionalReferenceAssetIds: [detail.id, alternate.id],
      };
      const runId = randomUUID();
      const input = {
        ...args,
        projectId: randomUUID(),
        sessionId: randomUUID(),
        kind: 'image',
        requestId: runId + ':first',
        referenceImageHashes,
      };
      for (const patch of [
        { background: 'transparent' },
        { background: undefined, layerDecomposition: true },
        { kind: 'video', background: undefined },
        { referenceAssetId: undefined },
        { additionalReferenceAssetIds: [main.id] },
        { additionalReferenceAssetIds: [duplicate.id], referenceImageHashes: undefined },
        { additionalReferenceAssetIds: [foreign.id], referenceImageHashes: undefined },
        { referenceImageHashes: [main.sha256, alternate.sha256, detail.sha256] },
      ])
        assert.throws(() => api.generations.create(owner, { ...input, ...patch }));
      const rejected = api.generations.create(owner, {
        ...input,
        requestId: randomUUID(),
        additionalReferenceAssetIds: [small.id],
        referenceImageHashes: undefined,
      });
      await until(async () => api.generations.get(owner, rejected.id), 'failed');
      assert.equal(packets.length, 0);
      const proofAnchor = (asset: typeof main) => {
        const original = { sha256: asset.sha256, bytes: asset.size, mime: 'image/png' as const };
        return {
          assetId: asset.id,
          transport: {
            version: 'perception-image-transport-v1' as const,
            original,
            encoded: original,
            method: 'original' as const,
            alpha: 'unchanged' as const,
          },
        };
      };
      let authorized = false;
      let includeAllProof = false;
      const options: Parameters<typeof createMediaTools>[0] = {
        apiUrl,
        token: login.token,
        projectId: input.projectId,
        sessionId: input.sessionId,
        runId,
        allowed: ['generate_image', 'wait_media_job'],
        runIds: new Set([runId]),
        imageMultipleReferences: api.generations.supportsMultipleImageReferences(),
        requireReferenceAsset: true,
        assetIds: new Set([main.id, detail.id, alternate.id]),
        report: () => {},
        root: '/unused',
        executor: {} as IsolatedExecutor,
        reviewPrompt: async (refs) => {
          assert.deepEqual(refs.additionalReferenceAssetIds, args.additionalReferenceAssetIds);
          return {
            decision: 'aligned',
            proof: {
              intentId: 'fixture',
              intentSha256: main.sha256,
              inputSha256: main.sha256,
              contextSha256: main.sha256,
              referenceVersion: main.sha256,
              anchor: proofAnchor(main),
              additionalAnchors: (includeAllProof ? [detail, alternate] : [detail]).map(
                proofAnchor,
              ),
            },
          };
        },
        beforeSubmit: async (refs) => {
          assert.deepEqual(refs.additionalReferenceAssetIds, args.additionalReferenceAssetIds);
          authorized = true;
        },
      };
      const tools = createMediaTools(options);
      const invoke = async (tool: string, callId: string, raw: Record<string, unknown>) => {
        const output = await tools.find((value) => value.name === tool)!.execute(callId, raw);
        return JSON.parse((output.content[0] as { text: string }).text);
      };
      assert.equal(
        (await invoke('generate_image', 'missing-proof', args)).outcome,
        'not_submitted',
      );
      assert.equal(authorized, false);
      includeAllProof = true;
      const started = await invoke('generate_image', 'first', args);
      assert.ok(started.jobId, JSON.stringify(started));
      assert.equal(authorized, true);
      const job = await invoke('wait_media_job', 'wait', { jobId: started.jobId, seconds: 5 });
      assert.equal(job.status, 'completed', JSON.stringify(job));
      assert.equal(packets.length, 1);
      assert.equal(packets[0].sequential_image_generation, undefined);
      assert.deepEqual(
        packets[0].image.map((data) =>
          createHash('sha256')
            .update(Buffer.from(data.split(',')[1], 'base64'))
            .digest('hex'),
        ),
        referenceImageHashes,
      );
      assert.equal(job.sourceReferenceSha256, main.sha256);
      assert.deepEqual(
        job.additionalReferences,
        [detail, alternate].map(({ id, sha256 }) => ({ assetId: id, sha256 })),
      );
      assert.equal(api.generations.create(owner, input).id, started.jobId);
      assert.throws(
        () =>
          api.generations.create(owner, {
            ...input,
            additionalReferenceAssetIds: [alternate.id, detail.id],
          }),
        /内容已变化/,
      );
      const ambiguous = {
        ...input,
        prompt: 'Ambiguous multi-image request',
        requestId: randomUUID(),
      };
      const pending = api.generations.create(owner, ambiguous);
      await until(async () => api.generations.get(owner, pending.id), 'unknown');
      assert.equal(
        api.generations.create(owner, { ...ambiguous, requestId: randomUUID() }).id,
        pending.id,
      );
      assert.equal(packets.length, 2);
    } finally {
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'Seed-Audio preserves one billable request receipt through authenticated history and verified import',
  { timeout: 25000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-seed-audio-'));
    const frames = 2400;
    const wav = Buffer.alloc(44 + frames * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(24000, 24);
    wav.writeUInt32LE(48000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(frames * 2, 40);
    for (let frame = 0; frame < frames; frame++)
      wav.writeInt16LE(Math.round(6000 * Math.sin(frame / 9)), 44 + frame * 2);
    const wavHash = createHash('sha256').update(wav).digest('hex');
    const requests: {
      id: string | string[] | undefined;
      key: string | string[] | undefined;
      payload: any;
    }[] = [];
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      requests.push({
        id: req.headers['x-api-request-id'],
        key: req.headers['x-api-key'],
        payload,
      });
      res.setHeader('content-type', 'application/json');
      if (payload.text_prompt === 'Unknown original request') {
        res.writeHead(502).end('{"error":"fixture transport ambiguity"}');
        return;
      }
      res.setHeader('x-tt-logid', 'voice-fixture-log');
      res.end(
        JSON.stringify({ audio: wav.toString('base64'), duration: 0.1, original_duration: 0.2 }),
      );
    });
    await new Promise<void>((ready) => upstream.listen(0, '127.0.0.1', ready));
    const api = await createApi({
      dataDir: join(dir, 'api'),
      voiceKey: 'voice-protocol-fixture',
      voiceEndpoint: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3/tts/create`,
    });
    const executor = new IsolatedExecutor(join(dir, 'runtime'));
    try {
      await api.app.listen({ host: '127.0.0.1', port: 0 });
      const signup = await api.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Sound fixture',
          email: 'audio-fixture@example.test',
          password: 'disposable-test-password',
        },
      });
      assert.equal(signup.statusCode, 200);
      const { token, user } = signup.json();
      const headers = { authorization: 'Bearer ' + token };
      const boot = (await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers })).json();
      assert.equal(boot.features.audioGeneration, true);
      const reference = await api.assets.upload(user.id, 'reference.wav', 'audio/wav', wav);
      const root = await mkdtemp(join(dir, 'project-'));
      const options = {
        apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
        token,
        projectId: randomUUID(),
        sessionId: randomUUID(),
        runId: randomUUID(),
        allowed: ['generate_audio', 'get_media_job', 'wait_media_job', 'import_generated_asset'],
        audioGeneration: boot.features.audioGeneration,
        generationHistory: true,
        runIds: new Set<string>(),
        assetIds: new Set([reference.id]),
        report: () => {},
        root,
        executor,
      };
      assert.ok(
        !createMediaTools({ ...options, audioGeneration: false }).some(
          (t) => t.name === 'generate_audio',
        ),
      );
      const tools = createMediaTools(options);
      const invoke = async (name: string, callId: string, args: unknown) => {
        const out = await tools.find((t) => t.name === name)!.execute(callId, args as never);
        return JSON.parse((out.content[0] as { text: string }).text);
      };
      const args = {
        name: 'Cue',
        prompt: '以@音频1的节奏生成短提示音',
        referenceAssetId: reference.id,
      };
      const start = await invoke('generate_audio', 'make-cue', args);
      assert.ok(start.jobId, JSON.stringify(start));
      const job = await invoke('wait_media_job', 'wait', { jobId: start.jobId, seconds: 5 });
      assert.equal(job.status, 'completed', JSON.stringify(job));
      assert.equal(job.kind, 'audio');
      assert.equal(job.asset.sha256, wavHash);
      assert.equal(job.audioOutput.originalDurationSeconds, 0.2);
      assert.equal(job.audioOutput.durationSeconds, 0.1);
      assert.equal(api.store.get<any>('usage', job.jobId).charge.food, 1 / 15);
      assert.ok(job.audioOutput.rms > 0);
      assert.equal(job.audioOutput.providerLogId, 'voice-fixture-log');
      assert.equal(job.sourceReferenceSha256, wavHash);
      const imported = await invoke('import_generated_asset', 'import', {
        jobId: job.jobId,
        path: 'assets/cue.wav',
      });
      assert.equal(imported.sha256, wavHash, JSON.stringify(imported));
      assert.deepEqual(await readFile(join(root, 'assets/cue.wav')), wav);
      const history = await invoke('get_media_job', 'history', { kind: 'audio' });
      assert.deepEqual(
        history.jobs.map((r: { jobId: string }) => r.jobId),
        [job.jobId],
      );
      const usage = api.store.get<Usage>('usage', job.jobId, 'system');
      assert.equal(usage?.capability, 'audio-generation');
      assert.equal(usage?.audioSeconds, 0.2);
      assert.equal(usage?.status, 'completed');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].id, job.jobId);
      assert.equal(requests[0].key, 'voice-protocol-fixture');
      assert.deepEqual(requests[0].payload.references, [{ audio_data: wav.toString('base64') }]);
      assert.equal(requests[0].payload.model, 'seed-audio-1.0');
      const reused = api.generations.create(user.id, {
        ...args,
        kind: 'audio',
        projectId: options.projectId,
        sessionId: options.sessionId,
        requestId: options.runId + ':make-cue',
      });
      assert.equal(reused.id, job.jobId);
      const uncertain = await invoke('generate_audio', 'unknown', {
        name: 'Ambiguous',
        prompt: 'Unknown original request',
      });
      await until(async () => api.generations.get(user.id, uncertain.jobId), 'unknown');
      const reconciled = await invoke('get_media_job', 'reconcile', {
        jobId: uncertain.jobId,
        reconcile: true,
      });
      assert.equal(reconciled.status, 'unknown');
      assert.equal(reconciled.jobId, uncertain.jobId);
      assert.equal(requests.length, 2);
    } finally {
      await api.app.close();
      await executor.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'cached output blocked by storage quota resumes the original upload after restart without another provider request',
  { timeout: 20000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-media-capacity-'));
    let posts = 0;
    const upstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* drain request */
      }
      posts++;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          data: [{ b64_json: png.toString('base64') }],
          usage: { total_tokens: 12 },
        }),
      );
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const options = {
      dataDir: dir,
      demo: true,
      arkKey: 'capacity-fixture',
      generationPollMs: 20,
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
    };
    let api = await createApi(options);
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      assert(
        login.user?.id && login.token,
        'Fixture login must succeed before constraining storage',
      );
      const baselineAssetCount = api.store.list('asset', login.user.id).length;
      const baselineUsed = api.assets.info(login.user.id).usedBytes!;
      await api.app.close();
      api = await createApi({ ...options, assetQuotaBytes: baselineUsed + 1 });
      const created = await api.app.inject({
        method: 'POST',
        url: '/api/generations',
        headers,
        payload: {
          requestId: randomUUID(),
          projectId: randomUUID(),
          sessionId: randomUUID(),
          kind: 'image',
          name: '角色',
          prompt: 'one character',
        },
      });
      assert.equal(created.statusCode, 202);
      const job = await until(
        async () => api.generations.get(login.user.id, created.json().id),
        'unknown',
      );
      assert.equal(job.delivery?.code, 'ASSET_QUOTA_EXCEEDED');
      assert.equal(job.delivery?.requiredBytes, png.length);
      assert.equal(job.delivery?.availableBytes, 1);
      assert.match(job.error!, /上传尚未开始/);
      const original = api.store.get<any>('generation', job.id, login.user.id)!;
      assert.deepEqual(await readFile(original.resultPath), png);
      assert.equal(api.store.get('asset-transfer', original.assetId), undefined);
      const stillFull = await api.generations.reconcile(login.user.id, job.id);
      assert.equal(stillFull.status, 'unknown');
      assert.equal(stillFull.delivery?.code, 'ASSET_QUOTA_EXCEEDED');
      assert.equal(posts, 1);
      await api.app.close();
      api = await createApi({ ...options, assetQuotaBytes: 1024 * 1024 });
      // Corrupt bytes cannot turn a known provider response into a different asset.
      await writeFile(original.resultPath, Buffer.concat([png, Buffer.from([1])]));
      assert.equal((await api.generations.reconcile(login.user.id, job.id)).status, 'unknown');
      assert.equal(api.store.get('asset', original.assetId), undefined);
      await writeFile(original.resultPath, png);
      // An unresolved object-store PUT is not permission to upload again.
      api.store.put('asset-transfer', login.user.id, {
        id: original.assetId,
        ownerId: login.user.id,
        status: 'unknown',
        asset: {
          id: original.assetId,
          name: '角色.png',
          mime: 'image/png',
          size: png.length,
          sha256: original.resultSha256,
          createdAt: new Date().toISOString(),
          object: { driver: 'local', key: 'missing-fixture' },
        },
      });
      assert.equal((await api.generations.reconcile(login.user.id, job.id)).status, 'unknown');
      assert.equal(api.store.get('asset', original.assetId), undefined);
      // A matching failed PUT can retry the same cached output without a new generation.
      const transfer = api.store.get<any>('asset-transfer', original.assetId, login.user.id)!;
      api.store.put('asset-transfer', login.user.id, {
        ...transfer,
        status: 'unknown',
        asset: {
          ...transfer.asset,
          object: { driver: 'local', key: login.user.id + '/' + original.assetId },
        },
      });
      const restored = await Promise.all(
        [1, 2].map(() =>
          api.app.inject({
            method: 'POST',
            url: '/api/generations/' + job.id + '/reconcile',
            headers,
            payload: {},
          }),
        ),
      );
      assert(restored.every((r) => r.statusCode === 200 && r.json().status === 'completed'));
      const complete = api.generations.get(login.user.id, job.id);
      assert.equal(complete.asset?.id, original.assetId);
      assert.equal(complete.asset?.sha256, original.resultSha256);
      assert.equal(complete.delivery, undefined);
      assert.equal(complete.error, undefined);
      assert.deepEqual(await api.assets.read(api.assets.get(login.user.id, original.assetId)), png);
      assert.equal(posts, 1, 'Same cached artifact recovered with zero new provider calls');
      assert.equal(api.store.list('asset', login.user.id).length, baselineAssetCount + 1);
      assert.equal((await api.generations.reconcile(login.user.id, job.id)).status, 'completed');
      assert.equal(posts, 1);
    } finally {
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
test(
  'image/video tasks use one durable submit, native phases, exact bytes, owner isolation and stable idempotency through restart',
  { timeout: 20000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-media-'));
    const calls: { method: string; path: string; body?: any }[] = [];
    let reads = 0;
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      calls.push({ method: req.method!, path: req.url!, body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/v3/images/generations') {
        res.end(
          JSON.stringify({
            data: [{ b64_json: png.toString('base64') }],
            usage: { total_tokens: 12 },
          }),
        );
        return;
      }
      if (req.method === 'POST') {
        res.end(JSON.stringify({ id: 'video-task-1' }));
        return;
      }
      if (req.url === '/video.mp4') {
        res.setHeader('content-type', 'video/mp4');
        res.end(mp4);
        return;
      }
      reads++;
      res.end(
        JSON.stringify(
          reads < 2
            ? { id: 'video-task-1', status: 'running' }
            : {
                id: 'video-task-1',
                status: 'succeeded',
                content: {
                  video_url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/video.mp4`,
                },
                usage: { total_tokens: 27 },
              },
        ),
      );
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const options = {
      permissionMode: 'custom' as const, // Negative permission case; normal startup is full.
      dataDir: dir,
      demo: true,
      arkKey: 'media-protocol-fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 20,
    };
    let api = await createApi(options);
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      const send = async (body: unknown) => {
        const r = await api.app.inject({
          method: 'POST',
          url: '/api/generations',
          headers,
          payload: body as any,
        });
        assert.equal(r.statusCode, 202, r.body);
        return r.json<GenerationJob>();
      };
      const input = {
        requestId: randomUUID(),
        kind: 'image',
        name: '游戏角色',
        projectId: randomUUID(),
        sessionId: randomUUID(),
        prompt: 'one character',
      };
      const denied = await api.app.inject({
        method: 'POST',
        url: '/api/generations',
        headers,
        payload: input,
      });
      assert.equal(denied.statusCode, 403);
      for (const id of ['image-generation', 'video-generation'])
        assert.equal(
          (
            await api.app.inject({
              method: 'PATCH',
              url: '/api/plugins/' + id,
              headers,
              payload: { installed: true, enabled: true },
            })
          ).statusCode,
          200,
        );
      const first = await send(input);
      assert.equal(first.status, 'created');
      const image = await until(
        async () => api.generations.get(login.user.id, first.id),
        'completed',
      );
      assert.equal((await send(input)).id, first.id);
      assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
      const bytes = await api.assets.read(api.assets.get(login.user.id, image.asset!.id));
      assert.deepEqual(bytes, png);
      const changed = await api.app.inject({
        method: 'POST',
        url: '/api/generations',
        headers,
        payload: { ...input, prompt: 'different' },
      });
      assert.equal(changed.statusCode, 409);
      assert.throws(() => api.generations.get('other-user', first.id));
      const videoInput = {
        ...input,
        requestId: randomUUID(),
        kind: 'video',
        name: '角色大招',
        referenceAssetId: image.asset!.id,
        duration: 4,
      };
      const videoStart = await send(videoInput);
      const video = await until(
        async () => api.generations.get(login.user.id, videoStart.id),
        'completed',
      );
      assert.deepEqual(await api.assets.read(api.assets.get(login.user.id, video.asset!.id)), mp4);
      const videoSubmit = calls.find((c) => c.method === 'POST' && c.path.includes('/tasks'))!;
      assert.equal(videoSubmit.body.model, 'doubao-seedance-2-5-260628');
      assert.equal(videoSubmit.body.ratio, 'adaptive');
      assert(videoSubmit.body.content[1].image_url.url.startsWith('data:image/png;base64,'));
      assert.equal(calls.filter((c) => c.method === 'POST' && c.path.includes('/tasks')).length, 1);
      const publicText = JSON.stringify(video);
      assert(!publicText.includes('sourceUrl'));
      assert(!publicText.includes('base64'));
      assert(!publicText.includes('media-protocol-fixture'));
      await api.app.close();
      api = await createApi(options);
      assert.equal(api.generations.get(login.user.id, first.id).status, 'completed');
      await delay(50);
      assert.equal(
        calls.filter((c) => c.method === 'POST').length,
        2,
        'Restart never resubmits completed work',
      );
      assert.deepEqual(
        api.store
          .list<{ status: string; totalTokens: number; charge: { food: number } }>('usage')
          .map((v) => [v.status, v.totalTokens, v.charge.food]),
        [
          ['completed', 12, 6],
          ['completed', 27, 0.0378],
        ],
      );
    } finally {
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
test(
  'unknown generation submissions survive restart and new model call IDs without another paid POST',
  { timeout: 10000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-media-unknown-'));
    let posts = 0;
    const upstream = createServer((req) => {
      posts++;
      req.socket.destroy();
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const options = {
      dataDir: dir,
      demo: true,
      arkKey: 'fixture',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 20,
    };
    let api = await createApi(options);
    try {
      const login = (
        await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
      ).json();
      const headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/image-generation',
        headers,
        payload: { installed: true, enabled: true },
      });
      const input = {
        requestId: randomUUID(),
        kind: 'image',
        name: '角色',
        projectId: randomUUID(),
        sessionId: randomUUID(),
        prompt: 'one character',
      };
      const job = (
        await api.app.inject({ method: 'POST', url: '/api/generations', headers, payload: input })
      ).json<GenerationJob>();
      await until(async () => api.generations.get(login.user.id, job.id), 'unknown');
      assert.equal(posts, 1);
      await api.app.close();
      api = await createApi(options);
      assert.equal(
        api.generations.create(login.user.id, { ...input, requestId: randomUUID() }).id,
        job.id,
      );
      await delay(80);
      assert.equal(posts, 1);
      assert.equal(api.generations.get(login.user.id, job.id).status, 'unknown');
    } finally {
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  'a known video task resumes queries after backend restart without another generation POST',
  { timeout: 12000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-video-resume-'));
    let posts = 0,
      queries = 0,
      ready = false;
    const upstream = createServer(async (req, res) => {
      for await (const _ of req) {
      }
      if (req.url === '/video.mp4') {
        res.setHeader('content-type', 'video/mp4');
        res.end(mp4);
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST') {
        posts++;
        res.end(JSON.stringify({ id: 'known-resumable-video' }));
        return;
      }
      queries++;
      res.end(
        JSON.stringify(
          ready
            ? {
                id: 'known-resumable-video',
                status: 'succeeded',
                content: {
                  video_url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/video.mp4`,
                },
              }
            : { id: 'known-resumable-video', status: 'running' },
        ),
      );
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const options = {
      dataDir: dir,
      demo: true,
      arkKey: 'fixture-video',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/v3`,
      generationPollMs: 40,
    };
    let api = await createApi(options);
    try {
      const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json(),
        headers = { authorization: 'Bearer ' + login.token };
      await api.app.inject({
        method: 'PATCH',
        url: '/api/plugins/video-generation',
        headers,
        payload: { installed: true, enabled: true },
      });
      const initial = api.generations.create(login.user.id, {
        requestId: randomUUID(),
        projectId: randomUUID(),
        sessionId: randomUUID(),
        kind: 'video',
        prompt: 'shield animation',
        name: 'shield',
        duration: 4,
      });
      for (let n = 0; n < 100 && queries < 1; n++) await delay(20);
      assert.equal(posts, 1);
      assert(queries >= 1);
      await api.app.close();
      ready = true;
      api = await createApi(options);
      const final = await until(
        async () => api.generations.get(login.user.id, initial.id),
        'completed',
      );
      assert.equal(final.upstreamTaskId, 'known-resumable-video');
      assert.equal(posts, 1);
      assert(queries >= 2);
      assert.deepEqual(await api.assets.read(api.assets.get(login.user.id, final.asset!.id)), mp4);
    } finally {
      await api.app.close();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
