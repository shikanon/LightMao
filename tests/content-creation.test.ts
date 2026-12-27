import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentRuntime } from '../apps/agent/agent-runtime.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { generationInput } from '../apps/api/generations.ts';
import { initialPrices, PriceCatalog } from '../apps/api/pricing.ts';
import { createApi } from '../apps/api/server.ts';
import { builtinState, capabilityContext, teamRange, workbenchMembers } from '../apps/web/src/features/capability-state.ts';
import { catalog, defaultSkills } from '../packages/shared/catalog.ts';
import { contentCreationTeam, contentMedia } from '../packages/shared/content-creation.ts';
import { isGameExpertTeam, skillAvailable } from '../packages/shared/expert-teams.ts';
import { quote } from '../packages/shared/pricing.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { Store } from '../packages/shared/store.ts';
import type { CloudBootstrap, Skill, Usage } from '../packages/shared/types.ts';

const profile = contentCreationTeam.id;
const ids = { projectId: randomUUID(), sessionId: randomUUID() };
const input = { ...ids, name: 'test', prompt: '镜头', kind: 'video', requestId: 'test-id' };

test('content workbench restores without changing the project engine, permissions or game scope', () => {
  const project = { id: ids.projectId, engine: 'Godot' };
  const session = { projectId: project.id, expertTeamChoice: profile };
  const ctx = capabilityContext(project, JSON.parse(JSON.stringify(session)));
  assert.equal(ctx.team, profile);
  assert(!isGameExpertTeam(profile));
  assert.equal(capabilityContext(project, { ...session, expertTeamChoice: 'none' }).team, null);
  const plugins = catalog.map((p) => ({ ...p, installed: true, enabled: true }));
  const { skills, tools } = workbenchMembers(profile, defaultSkills, plugins, []);
  assert.deepEqual(
    skills.map((s) => s.id),
    ['code-video', 'cinematic-video', 'video-material-search', 'knowledge-opinion-video'],
  );
  for (const skill of skills) {
    assert(skillAvailable(skill, project.id, profile));
    assert(!skillAvailable(skill, project.id, null));
    assert(!skillAvailable(skill, project.id, 'game-godot'));
    assert(!skillAvailable(skill, project.id, profile, { skills: [skill.id] }));
  }
  assert.equal(tools.length, 4);
  const backend = {
    plugins,
    features: { contentGeneration: { audio: true, video: true, image: true } },
  } as CloudBootstrap;
  const runtime = agentRuntime(profile);
  const material = plugins.find((p) => p.id === 'video-materials')!;
  assert.equal(builtinState(material, ctx, {}).active, true);
  for (const team of [null, 'game-canvas-2d', 'game-godot'] as const)
    assert(!agentRuntime(team).scope(backend, undefined).plugins.some(p => p.id === material.id));
  assert(!runtime.scope(backend, { plugins: [material.id] }).plugins.some(p => p.id === material.id));
  const video = plugins.find((p) => p.id === 'video-generation')!;
  assert.equal(builtinState(video, ctx, backend.features).active, true);
  assert.equal(builtinState(video, capabilityContext(project), backend.features, profile).label, '需选工作台');
  assert.equal(builtinState(video, { ...ctx, team: 'game-godot' }, backend.features, profile).label, '需切换工作台');
  assert.equal(builtinState(video, ctx, {}).label, '后台未就绪');
  assert.equal(builtinState({ ...video, enabled: false }, ctx, {}).label, '已停用');
  assert.equal(teamRange(() => true), '游戏制作工作台 / 内容创作工作台');
  const names = runtime
    .scope(backend, { plugins: ['image-generation'] })
    .plugins.flatMap((p) => p.tools);
  for (const name of [
    ...material.tools,
    'generate_video',
    'generate_audio',
    'get_media_job',
    'browser_open',
    'write_file',
  ])
    assert(names.includes(name), name);
  for (const name of [
    'generate_image',
    'run_godot',
    'decompose_reference_image',
    'prepare_game_asset',
    'inspect_game_asset_pixels',
  ])
    assert(!names.includes(name), name);
  const legacy = runtime.scope({ ...backend, features: { audioGeneration: true } }, undefined);
  assert(!legacy.plugins.some((p) => p.tools.some((t) => t.startsWith('generate_'))));
  assert(
    !agentRuntime(null)
      .scope(backend, undefined)
      .plugins.some((p) => p.tools.includes('generate_video')),
  );
  assert(
    generationInput.safeParse({ ...input, profile, duration: 30, generateAudio: false }).success,
  );
  for (const bad of [
    { duration: 13 },
    { generateAudio: true },
    { profile, duration: 31 },
    { profile: 'other' },
    { profile, model: 'free' },
    { profile, kind: 'audio', generateAudio: false },
  ])
    assert(!generationInput.safeParse({ ...input, ...bad }).success);
});

test('adding new prices preserves old quotes and overrides and only publishes one version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'content-prices-'));
  const store = new Store(join(dir, 'prices.db'));
  try {
    const at = new Date().toISOString();
    const prior = initialPrices(at);
    prior.multiplier = 1.25;
    prior.models = prior.models.filter(
      (m) => ![contentMedia.audio.modelId, contentMedia.image.modelId].some((id) => m.model === id),
    );
    prior.models.find((m) => m.model === contentMedia.video.modelId)!.rates[0].output = 17;
    store.put('billing-price-version', 'system', prior);
    const prices = new PriceCatalog(store, Date.now);
    assert.deepEqual(prices.read(1), JSON.parse(JSON.stringify(prior)));
    assert.equal(prices.read().revision, 2);
    assert.equal(prices.read().multiplier, 1.25);
    assert.equal(
      prices.read().models.find((m) => m.model === contentMedia.video.modelId)?.rates[0].output,
      17,
    );
    assert.equal(new PriceCatalog(store, Date.now).read().revision, 2);
    assert.equal(
      quote(prices.read(), 2, {
        model: contentMedia.image.modelId,
        capability: 'image',
        at,
        referenceCount: 2,
        imagePixels: [2610000, 2610001, 4630001],
      }).charge.costYuan,
      0.98,
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('older accounts receive the two material skills once, retaining edits, switches and deletions', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'content-seed-'));
  const api = await createApi({ dataDir, demo: true });
  try {
    const { user, token } = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: 'Bearer ' + token };
    const boot = async () =>
      (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
    const current = async () => (await boot()).skills.filter((s) => s.category === '内容创作');
    const stock = await current();
    assert.equal(stock.length, 4);
    // Simulate an existing account that removed one original and customized the other.
    api.store.remove('skill-upgrade', user.id + ':content-video-materials-v1', user.id);
    for (const skill of stock.filter(s => s.slug !== 'code-video'))
      api.store.remove('skill', skill.id, user.id);
    const saved = api.store.get<Skill>('skill', stock.find(s => s.slug === 'code-video')!.id, user.id)!;
    api.store.put('skill', user.id, { ...saved, content: 'custom', enabled: false });
    const upgraded = await current();
    assert.deepEqual(upgraded.map(s => s.slug).sort(), ['code-video', 'knowledge-opinion-video', 'video-material-search']);
    assert(!upgraded.find((s) => s.id === saved.id)!.enabled);
    assert.equal(api.store.get<Skill>('skill', saved.id, user.id)?.content, 'custom');
    const other = upgraded.find((s) => s.slug === 'video-material-search')!;
    assert.equal(
      (
        await api.app.inject({
          method: 'PATCH',
          url: '/api/skills/' + other.id,
          headers,
          payload: { scope: { kind: 'global' } },
        })
      ).statusCode,
      400,
    );
    api.store.remove('skill', other.id, user.id);
    assert.equal((await current()).length, 2);
  } finally {
    await api.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

function wavFixture() {
  const wav = Buffer.alloc(44 + 2 * 48000);
  wav.write('RIFF');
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
  wav.writeUInt32LE(wav.length - 44, 40);
  wav.writeInt16LE(1000, 44);
  return wav;
}

test('all three tools use authenticated generation jobs, Ark routes and one metered receipt per job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'content-ark-'));
  const wav = wavFixture();
  const png = encodePng({ width: 320, height: 320, data: new Uint8Array(320 * 320 * 4).fill(255) });
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 24]),
    Buffer.from('ftypisom'),
    Buffer.alloc(32),
  ]);
  const posts: { path: string; auth?: string; body: Record<string, unknown> }[] = [];
  const downloadAuth: (string | undefined)[] = [];
  const firstDownload = new Set(['/asset.wav', '/asset.mp4']);
  const upstream = createServer(async (req, res) => {
    const path = req.url!;
    if (req.method === 'POST') {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      posts.push({ path, auth: req.headers.authorization, body });
      if (body.content?.[0]?.text === 'unknown') return res.writeHead(502).end('{}');
      res.setHeader('content-type', 'application/json');
      if (path === '/api/v3/images/generations')
        return res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
      if (path === '/api/v3/contents/generations')
        return res.end(
          JSON.stringify({
            model: body.model,
            content: { audios: [{ url: base + '/asset.wav' }] },
            usage: { duration_ms: 3000, final_duration_ms: 2000 },
          }),
        );
      if (path === '/api/v3/contents/generations/tasks')
        return res.end(JSON.stringify({ id: 'video-fixture' }));
    }
    if (path === '/api/v3/contents/generations/tasks/video-fixture')
      return res.end(
        JSON.stringify({
          status: 'succeeded',
          id: 'video-fixture',
          content: { video_url: base + '/asset.mp4' },
          usage: { completion_tokens: 10000 },
        }),
      );
    if (path === '/asset.wav' || path === '/asset.mp4') {
      downloadAuth.push(req.headers.authorization);
      if (firstDownload.delete(path)) return res.writeHead(503).end();
      return res.end(path.endsWith('.wav') ? wav : mp4);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
  const api = await createApi({
    dataDir: join(dir, 'api'),
    demo: true,
    arkBase: base + '/api/v3',
    arkKey: 'content-ark-fixture',
    generationPollMs: 5,
  });
  const executor = new IsolatedExecutor(join(dir, 'runtime'));
  try {
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const { token, user } = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const headers = { authorization: 'Bearer ' + token };
    const boot = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
    assert.equal(boot.features?.audioGeneration, false);
    const runtime = agentRuntime(profile).scope(boot, undefined);
    assert.equal(runtime.features?.audioGeneration, true);
    const reference = await api.assets.upload(user.id, 'ref.wav', 'audio/wav', wav);
    const root = await mkdtemp(join(dir, 'project-'));
    const runId = randomUUID();
    const tools = createMediaTools({
      apiUrl: api.app.listeningOrigin,
      token,
      ...ids,
      runId,
      root,
      executor,
      allowed: runtime.plugins.filter((p) => p.enabled && p.installed).flatMap((p) => p.tools),
      contentCreation: true,
      audioGeneration: runtime.features?.audioGeneration,
      videoLastFrame: true,
      generationHistory: true,
      runIds: new Set([runId]),
      assetIds: new Set([reference.id]),
      report: () => {},
    });
    const invoke = async (name: string, id: string, args: unknown) => {
      const result = await tools.find((t) => t.name === name)!.execute(id, args as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const run = async (
      kind: 'video' | 'image' | 'audio',
      args: Record<string, unknown>,
      cost: number,
      bytes: Buffer,
      file: string,
    ) => {
      const payload = { prompt: '示例', name: file, ...args };
      const start = await invoke('generate_' + kind, kind, payload);
      assert.equal(start.model, contentMedia[kind].modelId, JSON.stringify(start));
      let done = await invoke('wait_media_job', 'wait', { jobId: start.jobId, seconds: 5 });
      if (kind !== 'image') {
        assert.equal(done.status, 'unknown');
        const prior = api.store.get<Usage>('usage', start.jobId, 'system')!;
        assert.equal(prior.charge?.costYuan, cost);
        const publicJob = api.generations.get(user.id, start.jobId);
        assert(!('sourceUrl' in publicJob || 'arkAudio' in publicJob));
        done = await invoke('get_media_job', 'recover', { jobId: start.jobId, reconcile: true });
        assert.deepEqual(api.store.get<Usage>('usage', start.jobId, 'system')?.charge, prior.charge);
      }
      assert.equal(done.status, 'completed', JSON.stringify(done));
      const receipt = api.store.get<Usage>('usage', done.jobId, 'system')!;
      assert.equal(receipt.model, start.model);
      assert.equal(receipt.charge?.costYuan, cost);
      const replay = api.generations.create(user.id, {
        ...ids,
        ...payload,
        kind,
        profile,
        requestId: start.requestId,
      });
      assert.equal(replay.id, done.jobId);
      assert.deepEqual(await api.assets.read(api.assets.get(user.id, done.asset.id)), bytes);
      if (process.platform === 'darwin') {
        const imported = await invoke('import_generated_asset', 'save', {
          jobId: done.jobId,
          path: file,
        });
        assert.equal(imported.sha256, done.asset.sha256, JSON.stringify(imported));
        assert.deepEqual(await readFile(join(root, file)), bytes);
      }
      return done;
    };
    const speech = await run(
      'audio',
      { prompt: '用@音频1说“早上好”', referenceAssetId: reference.id },
      0.05,
      wav,
      'speech.wav',
    );
    assert.equal(speech.audioOutput.durationSeconds, 2);
    assert.equal(speech.audioOutput.originalDurationSeconds, 3);
    const ref = await api.assets.upload(user.id, 'ref.png', 'image/png', png);
    const still = await run('image', {}, 0.13, png, 'scene.png');
    await run(
      'video',
      { duration: 16, referenceAssetId: still.asset.id, generateAudio: false },
      0.28,
      mp4,
      'film.mp4',
    );
    assert.deepEqual(
      posts.map((p) => p.body.model),
      [
        'doubao-seed-audio-1-5-261128',
        'doubao-seedream-5-5-261028',
        'doubao-seedance-2-6-flash-261215',
      ],
    );
    assert(posts.every((p) => p.auth === 'Bearer content-ark-fixture'));
    assert.deepEqual(downloadAuth, [undefined, undefined, undefined, undefined]);
    assert.deepEqual(posts[0].body.content, [
      { type: 'text', text: '用@音频1说“早上好”' },
      {
        type: 'audio_url',
        role: 'reference_audio',
        audio_url: { url: 'data:audio/wav;base64,' + wav.toString('base64') },
      },
    ]);
    assert.equal(posts[1].body.image, undefined);
    assert.equal(posts[2].body.duration, 16);
    assert.equal(posts[2].body.generate_audio, false);
    assert.equal(posts[2].body.resolution, '720p');
    assert.equal(posts[2].body.ratio, 'adaptive');
    assert.equal(api.store.list('usage', 'system').length, 3);
    const uncertain = { ...input, profile, prompt: 'unknown', referenceAssetId: ref.id };
    const job = api.generations.create(user.id, uncertain);
    const result = await api.generations.wait(user.id, job.id, 5000);
    assert.equal(result.status, 'unknown');
    assert.equal(api.generations.create(user.id, { ...uncertain, requestId: 'other' }).id, job.id);
    assert.equal(api.generations.create(user.id, { ...uncertain, requestId: 'again', generateAudio: true }).id, job.id);
    assert.equal(posts.length, 4);
    assert.equal(posts[3].body.generate_audio, true);
    await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/video-generation',
      headers,
      payload: { enabled: false },
    });
    assert.throws(
      () => api.generations.create(user.id, { ...input, profile, requestId: 'blocked' }),
      /启用/,
    );
    assert.equal(posts.length, 4);
  } finally {
    await api.app.close();
    await executor.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
