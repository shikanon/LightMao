import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preparedMotionReplayBaseline } from '../apps/agent/playtest-motion.ts';
import { inspectMotionClockWiring } from '../apps/agent/playtest-motion-wiring.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  readdir,
  access,
  unlink,
  symlink,
  lstat,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { PlaytestService, playtestRuntimeSummary } from '../apps/agent/playtests.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { Store } from '../packages/shared/store.ts';
import { encodePng, decodePng } from '../packages/shared/rgba-png.ts';
import {
  browserRenderingCaptureSchema,
  jevQuestions,
  type BrowserRenderingCapture,
  type DecisionObservation,
} from '../packages/shared/system-one.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import type { Project, SessionView } from '../packages/shared/types.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { inspectFrameAlpha } from '../apps/agent/game-asset-pixels.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { ReferenceMediaService } from '../apps/agent/reference-media.ts';

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

test('motion clock diagnostic reports a missing clock argument at the same lexical binding only', async () => {
  const script = [
    'function drawSprite(dt) {',
    '  sprite.age += dt;',
    '  ctx.drawImage(sprite.img, 0, 0);',
    '}',
    'function drawDefault(dt = 0) { sprite.age += dt; ctx.drawImage(sprite.img, 0, 0); }',
    'function paint(dt) {',
    '  drawSprite();',
    '  drawSprite(dt);',
    '  drawDefault();',
    '}',
    'function unrelated(drawSprite) { drawSprite(); }',
  ].join('\n');
  assert.deepEqual(await inspectMotionClockWiring('src/paint.js', hash(script), script), [{
    path: 'src/paint.js', fileSha256: hash(script), callee: 'drawSprite', parameter: 'dt',
    parameterPosition: 1, suppliedArguments: 0, declarationLine: 1, clockUpdateLine: 2,
    callLine: 7, callColumn: 3, caller: 'paint',
  }]);
  const wired = script.replace('  drawSprite();', '  drawSprite(dt);');
  assert.deepEqual(await inspectMotionClockWiring('src/paint.js', hash(wired), wired), []);
});

test('motion clock diagnostic follows an immutable time delta through one rendering wrapper', async () => {
  const script = [
    'function drawSprite(dt) {',
    '  sprite.age += dt;',
    '  ctx.drawImage(sprite.img, 0, 0);',
    '}',
    'function paint(dt) {',
    '  const step = Number.isFinite(dt) && dt > 0 ? dt : 0;',
    '  drawSprite(step);',
    '}',
    'function frame(deltaTime) { paint(); }',
    'function unrelated(paint) { paint(); }',
  ].join('\n');
  assert.deepEqual(await inspectMotionClockWiring('src/paint.js', hash(script), script), [{
    path: 'src/paint.js', fileSha256: hash(script), callee: 'paint', parameter: 'dt',
    parameterPosition: 1, suppliedArguments: 0, declarationLine: 5, clockUpdateLine: 2,
    callLine: 9, callColumn: 29, caller: 'frame', forwardedTo: { callee: 'drawSprite', line: 7 },
  }]);
  const wired = script.replace('{ paint(); }', '{ paint(deltaTime); }');
  assert.deepEqual(await inspectMotionClockWiring('src/paint.js', hash(wired), wired), []);
});

const png = encodePng({
  width: 16,
  height: 16,
  data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) =>
    i % 4 === 3 ? 255 : i % 4 === 0 ? 220 : i % 4 === 1 ? 30 : 20,
  ),
});
type Shot = Awaited<ReturnType<BrowserDriver['screenshot']>>;
type Seal = {
  recordRendering(
    owner: string,
    job: PlaytestJob,
    id: string,
    shot: Shot,
    observation: DecisionObservation,
  ): Promise<void>;
};

async function fixture(
  files: Record<string, Buffer> = {
    'index.html': Buffer.from('<canvas></canvas>'),
    'asset name.png': png,
  },
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-rendering-')),
    owner = randomUUID(),
    store = new Store(join(root, 'local.sqlite'));
  const projects = new ProjectService(store, root),
    service = new PlaytestService(
      store,
      root,
      {} as IsolatedExecutor,
      projects,
      'http://unreachable.invalid',
    );
  const entries = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: hash(bytes) }));
  const sourceSha256 = hash(JSON.stringify(entries)),
    previewId = randomUUID(),
    id = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID(),
    runId = randomUUID(),
    observationId = randomUUID();
  const folder = join(root, 'playtests', owner, previewId),
    directory = join(root, 'playtests', owner, id);
  await mkdir(join(folder, 'project'), { recursive: true });
  await mkdir(directory, { recursive: true });
  for (const [name, bytes] of Object.entries(files))
    await writeFile(join(folder, 'project', name), bytes);
  store.put('game-preview', owner, {
    id: previewId,
    ownerId: owner,
    projectId,
    sessionId,
    runId,
    folder,
    sourceSha256,
    snapshot: {
      files: entries,
      totalBytes: entries.reduce((n, f) => n + f.bytes, 0),
      sha256: sourceSha256,
      excluded: [],
      excludedCount: 0,
    },
    entry: 'index.html',
    url: 'http://127.0.0.1:1/not-live',
    active: false,
    expiresAt: new Date().toISOString(),
  });
  const job: PlaytestJob = {
    id,
    projectId,
    sessionId,
    runId,
    requestId: randomUUID(),
    status: 'passed',
    goal: 'Synthetic seal scope only',
    startedAt: new Date(Date.now() - 10000).toISOString(),
    previewId,
    sourceSha256,
    steps: 7,
    inputActions: 1,
    requestIds: [],
    rendering: 'browser-window',
    audio: 'muted',
    assertions: [{ field: 'phase', op: 'eq', value: 'battle', passed: true }],
    lastObservation: {
      id: observationId,
      observedAt: new Date().toISOString(),
      sourceSha256,
      provenance: 'game-declared-untrusted',
    },
  };
  const observation: DecisionObservation = {
    id: observationId,
    url: 'http://127.0.0.1/fixture',
    title: 'fixture',
    text: '',
    actions: [],
    gameState: { phase: 'battle' },
  };
  const at = new Date().toISOString();
  const rendering: BrowserRenderingCapture = {
    status: 'available',
    hostCaptureStartedAt: at,
    hostCaptureEndedAt: at,
    pngSha256: hash(png),
    thumbnailSha256: hash(png),
    observationId,
    sourceWebContentsId: 2,
    pageTimeBeforeCapture: 100,
    callsBeforeCapture: 1,
    sample: {
      version: 'canvas2d-draw-observation-v1',
      documentId: randomUUID(),
      pageTimeMs: 101,
      windowFromPageTimeMs: 99,
      totalCalls: 1,
      truncated: false,
      canvases: [
        {
          canvasId: 'canvas-1',
          contextKind: '2d',
          buffer: { width: 400, height: 800 },
          bbox: { x: 0, y: -200, width: 400, height: 800 },
          viewportIntersection: { x: 0, y: 0, width: 400, height: 400 },
          cropRatio: 0.5,
          clipAssessment: 'axis-aligned-css-boxes-only',
          complexCssClip: false,
        },
      ],
      drawCalls: [
        {
          sequence: 1,
          pageTimeMs: 99,
          canvasId: 'canvas-1',
          source: { kind: 'image', localPath: 'asset name.png' },
          intrinsic: { width: 16, height: 16 },
          sourceRect: { x: 0, y: 0, width: 16, height: 16 },
          destRect: { x: 10, y: 20, width: 30, height: 40 },
          transform: [2, 0, 0, 2, 4, 6],
          globalAlpha: 0.5,
          composite: 'source-over',
          contextClip: 'none-observed',
        },
      ],
    },
  };
  const shot: Shot = {
    base64: png.toString('base64'),
    thumbnail: png.toString('base64'),
    errors: [],
    rendering,
  };
  const save = () => store.put('playtest', owner, { ...job, ownerId: owner });
  const seal = async (captureId = 'final', value = shot, observed = observation) => {
    job.lastObservation!.id = observed.id;
    if (captureId === 'final') {
      const bytes = Buffer.from(value.base64, 'base64');
      await writeFile(join(directory, 'screenshot.png'), bytes);
      job.screenshotSha256 = hash(bytes);
    } else {
      const bytes = Buffer.from(value.thumbnail || value.base64, 'base64');
      await writeFile(join(directory, captureId + '.jpg'), bytes);
      job.captures = [
        ...(job.captures || []).filter((c) => c.id !== captureId),
        {
          id: captureId,
          seconds: 1,
          sha256: hash(bytes),
          bytes: bytes.length,
          sourceSha256,
          observationId: observed.id,
          capturedAt: new Date().toISOString(),
        },
      ];
    }
    await (service as unknown as Seal).recordRendering(owner, job, captureId, value, observed);
    save();
  };
  save();
  return {
    root,
    owner,
    store,
    service,
    job,
    observation,
    shot,
    directory,
    folder,
    files,
    save,
    seal,
    close: async () => {
      await service.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
function renderingTool(
  service: PlaytestService,
  owner: string,
  job: PlaytestJob,
  scope: { project?: string; session?: string } = {},
) {
  let modelCalls = 0;
  const references = new Proxy(
    {},
    {
      get: () => () => {
        modelCalls++;
        throw Error('No model request allowed');
      },
    },
  ) as ReferenceMediaService;
  const tool = createPerceptionTools({
    playtests: service,
    references,
    owner,
    project: scope.project || job.projectId,
    session: scope.session || job.sessionId,
    run: job.runId!,
    token: 'isolated-tool-fixture',
    allowed: ['inspect_playtest_capture'],
    runs: new Set(),
  })[0];
  return {
    calls: () => modelCalls,
    execute: async (captureId?: string) => {
      const output = await tool.execute(
        randomUUID(),
        { playtestId: job.id, captureKind: 'rendering', ...(captureId ? { captureId } : {}) },
        undefined,
        undefined,
      );
      const item = output.content.find((c) => c.type === 'text');
      assert(item && item.type === 'text');
      return {
        ...JSON.parse(item.text),
        toolFailed: (output.details as { failed?: boolean })?.failed === true,
      };
    },
  };
}
async function captureFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  step: number,
  sampling: { markers: Map<string, string> },
) {
  const observation = {
    ...f.observation,
    id: randomUUID(),
    gameState: { phase: 'fixture-stage-' + step },
  };
  const rendering = structuredClone(f.shot.rendering!);
  if (rendering.status !== 'available') throw Error('fixture');
  rendering.observationId = observation.id;
  rendering.hostCaptureStartedAt = rendering.hostCaptureEndedAt = new Date().toISOString();
  const shot = { ...f.shot, rendering };
  f.job.steps = step;
  f.job.lastObservation!.id = observation.id;
  const collect = f.service as unknown as {
    captureObservation(
      owner: string,
      job: PlaytestJob,
      driver: BrowserDriver,
      observation: DecisionObservation,
      sampling: { markers: Map<string, string> },
      force: boolean,
      shot: Shot,
    ): Promise<void>;
  };
  await collect.captureObservation(
    f.owner,
    f.job,
    {} as BrowserDriver,
    observation,
    sampling,
    true,
    shot,
  );
  f.save();
}

test('retired capture details stay within the retained window while final, pinned stop and other originals survive', async () => {
  const f = await fixture();
  try {
    await f.seal('final');
    await f.seal('capture-99');
    const final = f.job.renderingCaptures!.find((r) => r.captureId === 'final')!,
      pinned = f.job.renderingCaptures!.find((r) => r.captureId === 'capture-99')!;
    f.job.stopWhen = { all: [{ field: 'phase', op: 'eq', value: 'battle' }] };
    const stop = Buffer.from(
      JSON.stringify({
        version: 'playtest-observed-state-v1',
        playtestId: f.job.id,
        projectId: f.job.projectId,
        sessionId: f.job.sessionId,
        runId: f.job.runId,
        sourceSha256: f.job.sourceSha256,
        provenance: 'game-declared-untrusted',
        observationId: f.observation.id,
        observedAt: f.job.lastObservation!.observedAt,
        step: f.job.steps,
        state: f.observation.gameState,
      }),
    );
    await writeFile(join(f.directory, 'stop-match.json'), stop, { flag: 'wx' });
    f.job.stopEvidence = {
      match: {
        provenance: 'game-declared-untrusted',
        observationId: f.observation.id,
        observedAt: f.job.lastObservation!.observedAt,
        step: f.job.steps,
        sourceSha256: f.job.sourceSha256,
        evidenceRef: 'stop-match.json',
        evidenceSha256: hash(stop),
        evidenceBytes: stop.length,
        captureId: 'capture-99',
        captureSha256: hash(png),
        captureKind: 'sample-jpeg',
      },
      satisfied: true,
      requestedHoldMs: 0,
      holdObservedMs: 0,
      holdSamples: 1,
      timing: 'observation-and-capture; sampled-hold',
      lastObservationId: f.observation.id,
    };
    const otherDir = join(f.root, 'playtests', f.owner, randomUUID());
    await mkdir(otherDir);
    const other = join(otherDir, final.evidenceRef);
    await writeFile(other, 'another job original', { flag: 'wx' });
    const sampling = { markers: new Map<string, string>() },
      created = new Map<string, string>();
    for (let step = 0; step < 24; step++) {
      await captureFixture(f, step, sampling);
      const receipt = f.job.renderingCaptures!.find((r) => r.captureId === 'capture-' + step);
      assert(receipt);
      created.set(receipt.captureId, receipt.evidenceRef);
    }
    assert(f.job.captures!.length <= 16);
    assert(f.job.renderingCaptures!.length <= 17);
    const retained = new Set(f.job.renderingCaptures!.map((r) => r.captureId));
    assert(retained.has('final'));
    assert(retained.has('capture-99'));
    for (const [id, ref] of created)
      if (!retained.has(id))
        await assert.rejects(access(join(f.directory, ref)), { code: 'ENOENT' });
    const records = (await readdir(f.directory)).filter((n) => /^rendering-.*\.json$/.test(n));
    assert.equal(records.length, f.job.renderingCaptures!.length);
    assert.equal(hash(await readFile(join(f.directory, final.evidenceRef))), final.evidenceSha256);
    assert.equal(
      hash(await readFile(join(f.directory, pinned.evidenceRef))),
      pinned.evidenceSha256,
    );
    assert.deepEqual(await readFile(join(f.directory, 'stop-match.json')), stop);
    assert.equal((await readFile(other)).toString(), 'another job original');
    assert.equal(f.job.status, 'passed');
  } finally {
    await f.close();
  }
});

test('retired rendering cleanup skips symlinks and preserves the unrelated target without failing the run', async () => {
  const f = await fixture();
  try {
    const sampling = { markers: new Map<string, string>() };
    for (let step = 0; step < 16; step++) await captureFixture(f, step, sampling);
    const old = [...f.job.renderingCaptures!],
      target = join(f.root, 'unrelated-original.json');
    await writeFile(target, 'do not alter', { flag: 'wx' });
    for (const receipt of old) {
      const p = join(f.directory, receipt.evidenceRef);
      await unlink(p);
      await symlink(target, p);
    }
    await captureFixture(f, 16, sampling);
    const retired = old.filter(
      (r) => !f.job.renderingCaptures!.some((kept) => kept.captureId === r.captureId),
    );
    assert(retired.length > 0);
    for (const r of retired)
      assert((await lstat(join(f.directory, r.evidenceRef))).isSymbolicLink());
    assert.equal((await readFile(target)).toString(), 'do not alter');
    assert.equal(f.job.status, 'passed');
  } finally {
    await f.close();
  }
});

test('rendering seal binds actual bytes, scope and local manifest; compact decisions exclude draw bodies', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const result = await f.service.renderingEvidence(f.owner, f.job.id);
    assert.equal(result.status, 'available');
    if (result.status !== 'available') return;
    assert.equal(result.sourceSha256, f.job.sourceSha256);
    assert.equal(result.pixelsSha256, hash(png));
    assert.equal(result.visibility, 'unknown');
    assert.equal(result.acceptance, false);
    assert.equal(result.canvases[0].cropRatio, 0.5);
    assert.deepEqual(result.drawCalls[0].transform, [2, 0, 0, 2, 4, 6]);
    assert.deepEqual(result.drawCalls[0].asset, {
      status: 'snapshot-bound',
      path: 'asset name.png',
      sha256: hash(png),
      bytes: png.length,
    });
    const raw = await readFile(join(f.directory, result.evidenceRef));
    assert.equal(hash(raw), result.evidenceSha256);
    assert(raw.length <= 128 * 1024);
    assert(!raw.includes(Buffer.from('http://')));
    const wire = JSON.stringify(jevQuestions(f.observation, 'Inspect only'));
    assert(wire.includes('rendering_evidence'));
    assert(wire.includes(hash(png)));
    assert(!wire.includes('"drawCalls":['));
    assert.equal(f.observation.renderingSummary!.representativeDraws.length, 1);
    assert.deepEqual(f.observation.renderingSummary!.representativeDraws[0].destRect, {
      x: 10,
      y: 20,
      width: 30,
      height: 40,
    });
    assert(!/"drawCalls"\s*:\s*\[/.test(JSON.stringify(playtestRuntimeSummary(f.job))));
    assert.deepEqual(await f.service.renderingEvidence(f.owner, f.job.id), result);
  } finally {
    await f.close();
  }
});

test('draw consumer positions are optional source associations validated against frozen script coordinates', async () => {
  const code = '/* consumer */\nctx.drawImage(image, 10, 20);\n';
  for (const site of [
    { path: 'consumer.js', line: 2, column: 1 },
    { path: 'consumer.js', line: 999, column: 1 },
    { path: 'consumer.js', line: 2, column: 999 },
    { path: '../consumer.js', line: 2, column: 1 },
    { path: 'missing.js', line: 1, column: 1 },
    { path: 'asset name.png', line: 1, column: 1 },
    { path: 'consumer.js?private=query', line: 2, column: 1 },
    { path: 'invalid.js', line: 1, column: 1 },
  ]) {
    const f = await fixture({ 'index.html': Buffer.from('<canvas></canvas>'),
      'asset name.png': png, 'consumer.js': Buffer.from(code), 'invalid.js': Buffer.from([255]) });
    try {
      if (f.shot.rendering?.status !== 'available') throw Error('fixture');
      f.shot.rendering.sample.drawCalls[0].site = site;
      await f.seal();
      const value = await f.service.renderingEvidence(f.owner, f.job.id);
      assert.equal(value.status, 'available');
      if (value.status !== 'available') throw Error('fixture');
      const expected = site.path === 'consumer.js' && site.line === 2 && site.column === 1
        ? { ...site, sha256: hash(code) } : undefined;
      assert.deepEqual(value.drawCalls[0].script, expected);
      assert(!Object.hasOwn(value.drawCalls[0], 'site'));
      assert.deepEqual(value.drawCalls[0].destRect, { x: 10, y: 20, width: 30, height: 40 });
      assert.equal(value.acceptance, false);
      if (expected) {
        const receipt = f.job.renderingCaptures![0], archive = join(f.directory, receipt.evidenceRef);
        const original = await readFile(archive);
        for (const mutate of [
          (v: any) => { v.sample.drawCalls[0].script.sha256 = hash('substituted script'); },
          (v: any) => { v.sample.drawCalls[0].script.line = 999; },
          (v: any) => { v.sample.drawCalls[0].script.column = 999; },
          (v: any) => { v.sample.drawCalls[0].site = site; },
        ]) {
          const changed = JSON.parse(original.toString()); mutate(changed);
          const bytes = Buffer.from(JSON.stringify(changed));
          await writeFile(archive, bytes);
          receipt.evidenceSha256 = hash(bytes); receipt.evidenceBytes = bytes.length; f.save();
          await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
        }
        await writeFile(archive, original);
        receipt.evidenceSha256 = hash(original); receipt.evidenceBytes = original.length; f.save();
        await writeFile(join(f.folder, 'project', 'consumer.js'), 'same path, changed bytes');
        await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
      }
    } finally { await f.close(); }
  }
});

test('draw caller sealing keeps at most sixteen original positions within the existing evidence limit', async () => {
  const f = await fixture();
  try {
    if (f.shot.rendering?.status !== 'available') throw Error('fixture');
    const sample = f.shot.rendering.sample, first = sample.drawCalls[0];
    sample.drawCalls = Array.from({ length: 128 }, (_, index) => ({
      ...first, sequence: index + 1, site: { path: 'index.html', line: 1, column: 1 },
    }));
    sample.totalCalls = 128; f.shot.rendering.callsBeforeCapture = 128;
    await f.seal();
    const value = await f.service.renderingEvidence(f.owner, f.job.id);
    if (value.status !== 'available') throw Error('fixture');
    assert.equal(value.drawCalls.length, 128);
    assert.equal(value.drawCalls.filter(call => call.script).length, 16);
    assert(value.drawCalls.slice(0, 112).every(call => !call.script));
    assert(value.drawCalls.slice(-16).every(call => call.script?.sha256 === hash('<canvas></canvas>')));
    assert(value.evidenceBytes <= 128 * 1024);
  } finally { await f.close(); }
});

test('rendering rejects foreign owners, substituted scope, JSON, pixels and frozen resource bytes', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const receipt = f.job.renderingCaptures![0];
    await assert.rejects(f.service.renderingEvidence(randomUUID(), f.job.id));
    const sealed = await readFile(join(f.directory, receipt.evidenceRef));
    await writeFile(
      join(f.directory, receipt.evidenceRef),
      Buffer.concat([sealed, Buffer.from(' ')]),
    );
    await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
    await writeFile(join(f.directory, receipt.evidenceRef), sealed);
    await writeFile(join(f.directory, 'screenshot.png'), Buffer.from('changed pixels'));
    await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
    await writeFile(join(f.directory, 'screenshot.png'), png);
    await writeFile(join(f.folder, 'project', 'asset name.png'), Buffer.from('changed source'));
    await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
    await writeFile(join(f.folder, 'project', 'asset name.png'), png);
    f.job.sessionId = randomUUID();
    f.save();
    await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id));
  } finally {
    await f.close();
  }
});

test('rendering keeps unknown resources unknown and never changes technical status on observer failure', async () => {
  const f = await fixture();
  try {
    const raw = f.shot.rendering!;
    assert.equal(raw.status, 'available');
    if (raw.status !== 'available') return;
    raw.sample.drawCalls[0].source = { kind: 'image', localPath: 'not-in-manifest-secret.png' };
    await f.seal();
    const value = await f.service.renderingEvidence(f.owner, f.job.id);
    assert.equal(value.status, 'available');
    if (value.status !== 'available') return;
    assert.equal(value.drawCalls[0].asset.status, 'unknown');
    assert(!JSON.stringify(value).includes('not-in-manifest-secret'));
    f.shot.rendering = undefined;
    await f.seal('capture-8');
    assert.equal(f.service.get(f.owner, f.job.id).status, 'passed');
    assert.equal(
      (await f.service.renderingEvidence(f.owner, f.job.id, 'capture-8')).status,
      'unavailable',
    );
  } finally {
    await f.close();
  }
});

test('rendering old captures and Godot stay unavailable; invalid source windows never become evidence', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.service.renderingEvidence(f.owner, f.job.id)).status, 'unavailable');
    const original = JSON.stringify(f.service.get(f.owner, f.job.id));
    await f.service.renderingEvidence(f.owner, f.job.id);
    assert.equal(JSON.stringify(f.service.get(f.owner, f.job.id)), original);
    const raw = f.shot.rendering!;
    if (raw.status !== 'available') throw Error('fixture');
    raw.sample.drawCalls[0].sequence = 999;
    await f.seal();
    assert.equal((await f.service.renderingEvidence(f.owner, f.job.id)).status, 'unavailable');
    f.job.rendering = 'native-window';
    f.save();
    const result = await f.service.renderingEvidence(f.owner, f.job.id);
    assert.equal(result.status, 'unavailable');
    if (result.status === 'unavailable')
      assert.equal(result.reason, 'RENDERING_PLATFORM_UNSUPPORTED');
  } finally {
    await f.close();
  }
});

test('rendering wx preserves conflicting old archive, and restart reads the sealed original', async () => {
  const f = await fixture();
  try {
    await f.seal();
    const receipt = f.job.renderingCaptures![0],
      p = join(f.directory, receipt.evidenceRef),
      original = await readFile(p);
    await writeFile(p, 'old conflicting bytes');
    // Removing only fixture metadata forces another wx write of the exact same body/path.
    f.job.renderingCaptures = [];
    await f.seal();
    assert.equal((await readFile(p)).toString(), 'old conflicting bytes');
    assert.equal((await f.service.renderingEvidence(f.owner, f.job.id)).status, 'unavailable');
    await writeFile(p, original);
    f.job.renderingCaptures = [receipt];
    f.save();
    const reopened = new PlaytestService(
      f.store,
      f.root,
      {} as IsolatedExecutor,
      new ProjectService(f.store, f.root),
      'http://unreachable.invalid',
    );
    assert.equal((await reopened.renderingEvidence(f.owner, f.job.id)).status, 'available');
    await reopened.close();
  } finally {
    await f.close();
  }
});

test('rendering stop alias returns the same sealed stage pixels and never falls back to final', async () => {
  const f = await fixture();
  try {
    await f.seal('capture-7');
    const observedAt = new Date().toISOString();
    f.job.stopWhen = { all: [{ field: 'phase', op: 'eq', value: 'battle' }] };
    const body = Buffer.from(
      JSON.stringify({
        version: 'playtest-observed-state-v1',
        playtestId: f.job.id,
        projectId: f.job.projectId,
        sessionId: f.job.sessionId,
        runId: f.job.runId,
        sourceSha256: f.job.sourceSha256,
        provenance: 'game-declared-untrusted',
        observationId: f.observation.id,
        observedAt,
        step: 7,
        state: { phase: 'battle' },
      }),
    );
    await writeFile(join(f.directory, 'stop-match.json'), body, { flag: 'wx' });
    f.job.stopEvidence = {
      match: {
        provenance: 'game-declared-untrusted',
        observationId: f.observation.id,
        observedAt,
        step: 7,
        sourceSha256: f.job.sourceSha256,
        evidenceRef: 'stop-match.json',
        evidenceSha256: hash(body),
        evidenceBytes: body.length,
        captureId: 'capture-7',
        captureSha256: hash(png),
        captureKind: 'sample-jpeg',
      },
      satisfied: true,
      requestedHoldMs: 0,
      holdObservedMs: 0,
      holdSamples: 1,
      timing: 'observation-and-capture; sampled-hold',
      lastObservationId: f.observation.id,
    };
    f.save();
    const tool = renderingTool(f.service, f.owner, f.job),
      before = JSON.stringify(f.service.get(f.owner, f.job.id));
    let newStarts = 0;
    f.service.start = async () => {
      newStarts++;
      throw Error('No new playtest allowed');
    };
    const routed = await tool.execute('stop');
    assert.equal(routed.status, 'available');
    assert.equal(routed.captureId, 'capture-7');
    assert.equal(routed.pixelsSha256, hash(png));
    assert.equal(routed.drawCalls, undefined);
    assert.equal(routed.canvases, undefined);
    assert.equal(routed.summary.representativeDraws.length, 1);
    assert.equal(tool.calls(), 0);
    assert.equal(
      JSON.stringify(f.service.get(f.owner, f.job.id)),
      before,
      'Read tool never starts a new run or rewrites old records',
    );
    for (const scope of [{ project: randomUUID() }, { session: randomUUID() }]) {
      const foreign = renderingTool(f.service, f.owner, f.job, scope),
        denied = await foreign.execute('stop');
      assert.equal(denied.toolFailed, true);
      assert.match(denied.error, /可追溯范围/);
      assert.notEqual(denied.status, 'available');
      assert.equal(foreign.calls(), 0);
    }
    const receipt = f.job.renderingCaptures![0],
      archivePath = join(f.directory, receipt.evidenceRef),
      original = await readFile(archivePath);
    await writeFile(archivePath, Buffer.concat([original, Buffer.from('changed')]));
    const tampered = await tool.execute('stop');
    assert.equal(tampered.toolFailed, true);
    assert.notEqual(tampered.status, 'available');
    await writeFile(archivePath, original);
    assert.deepEqual(
      await f.service.renderingEvidence(f.owner, f.job.id, 'stop'),
      await f.service.renderingEvidence(f.owner, f.job.id, 'capture-7'),
    );
    f.job.renderingCaptures = [];
    f.save();
    assert.equal(
      (await f.service.renderingEvidence(f.owner, f.job.id, 'stop')).status,
      'unavailable',
    );
    const old = await tool.execute('stop');
    assert.equal(old.status, 'unavailable');
    assert.equal(tool.calls(), 0);
    f.job.stopEvidence.match.captureSha256 = 'f'.repeat(64);
    f.save();
    await assert.rejects(f.service.renderingEvidence(f.owner, f.job.id, 'stop'));
    assert.equal((await tool.execute('stop')).toolFailed, true);
    assert.equal(tool.calls(), 0);
    assert.equal(newStarts, 0);
  } finally {
    await f.close();
  }
});

const nativeHtml = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;overflow:hidden;background:#fff}#scene{position:fixed;left:0;top:-200px;width:400px;height:800px}
button{position:fixed;left:700px;top:10px}#unused,#gl{position:fixed;left:900px;top:0;width:20px;height:20px}
</style><canvas id="scene" width="400" height="800"></canvas><canvas id="unused"></canvas><canvas id="gl"></canvas>
<button id="flood">Flood unchanged drawing</button><script type="application/json" data-lightmao-playtest></script><script>
const c=document.querySelector('#scene'),x=c.getContext('2d'),img=new Image();let ready=false,floodCount=0,coercions=0,dimensionReads=0;
document.querySelector('#gl').getContext('webgl');
function cover(){x.fillStyle='#000';x.fillRect(65,270,120,90)}
function repaintCover(){cover();requestAnimationFrame(repaintCover)}
function paint(){x.fillStyle='#fff';x.fillRect(0,0,400,800);x.save();x.setTransform(2,0,0,2,10,220);x.globalAlpha=.5;
x.drawImage(img,0,0,16,16,20,20,40,40);x.restore();
cover();
x.save();x.globalCompositeOperation='screen';
x.save();x.globalCompositeOperation='lighter';x.restore();
x.beginPath();x.rect(0,350,100,100);x.clip();x.drawImage(img,20,360,40,40);x.restore();}
img.onload=async()=>{Object.defineProperty(img,'naturalWidth',{get(){dimensionReads++;return 16}});paint();requestAnimationFrame(repaintCover);
x.drawImage(img,{valueOf(){coercions++;return 300}},350,30,30);
const bitmap=await createImageBitmap(img);x.drawImage(bitmap,200,350,30,30);
const data=new Image();data.onload=()=>{x.drawImage(data,250,350,30,30);ready=true;publish()};data.src=c.toDataURL();};
img.src='asset%20name.png?do_not_leak_token=private';
function publish(){document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase:'battle',ready,floodCount,coercions,dimensionReads},actions:[{id:'flood',label:'Repeat same native drawing',key:'SPACE',holdMs:20}]})}publish();
function paintFlood(){for(let i=0;i<200;i++)x.drawImage(img,0,0,16,16,20,360,40,40);requestAnimationFrame(paintFlood)}
function flood(){floodCount++;if(floodCount===1)paintFlood();publish()}
document.querySelector('#flood').onclick=flood;addEventListener('keydown',e=>{if(e.key===' '&&!e.repeat)flood()});
</script>`;

test('blob byte identity binds only a unique same-sized PNG and actual decoded dimensions', async () => {
  const identity = {protocol:'observed-png-blob-bytes-v1' as const,sha256:hash(png),bytes:png.length};
  const cases: {name:string;files:Record<string,Buffer>;
    source:Extract<BrowserRenderingCapture,{status:'available'}>['sample']['drawCalls'][number]['source'];
    bound?:boolean;reason?:string;width?:number}[] = [
    {name:'unique',files:{'asset name.png':png},source:{kind:'image',unknownReason:'blob',blobBytes:identity},bound:true},
    {name:'copies',files:{'asset name.png':png,'copy.png':png},source:{kind:'image',unknownReason:'blob',blobBytes:identity},reason:'BLOB_BYTE_IDENTITY_AMBIGUOUS'},
    {name:'absent',files:{'other.png':Buffer.from('other')},source:{kind:'image',unknownReason:'blob',blobBytes:identity},reason:'BLOB_BYTES_NOT_IN_SNAPSHOT'},
    {name:'size',files:{'asset name.png':png},source:{kind:'image',unknownReason:'blob',blobBytes:{...identity,bytes:png.length+1}},reason:'BLOB_BYTES_NOT_IN_SNAPSHOT'},
    {name:'dimensions',files:{'asset name.png':png},source:{kind:'image',unknownReason:'blob',blobBytes:identity},width:17,reason:'BLOB_PNG_DIMENSIONS_MISMATCH'},
    {name:'path-label',files:{'asset name.png':png},source:{kind:'image',unknownReason:'blob',localPath:'asset name.png',blobBytes:identity},reason:'BLOB_BYTE_IDENTITY_INVALID'},
    {name:'data',files:{'asset name.png':png},source:{kind:'image',unknownReason:'data',blobBytes:identity},reason:'BLOB_BYTE_IDENTITY_INVALID'},
    {name:'bitmap',files:{'asset name.png':png},source:{kind:'imagebitmap',unknownReason:'blob',blobBytes:identity},reason:'BLOB_BYTE_IDENTITY_INVALID'},
  ];
  for (const c of cases) {
    const f = await fixture({'index.html':Buffer.from('<canvas></canvas>'),...c.files});
    try {
      const raw = f.shot.rendering!;
      assert.equal(raw.status,'available');if(raw.status!=='available')throw Error('fixture');
      raw.sample.drawCalls[0].source=c.source;
      if(c.width)raw.sample.drawCalls[0].intrinsic.width=c.width;
      await f.seal();
      const value=await f.service.renderingEvidence(f.owner,f.job.id);
      assert.equal(value.status,'available',c.name);if(value.status!=='available')throw Error(c.name);
      const call=value.drawCalls[0];
      if(c.bound){
        assert.deepEqual(call.asset,{status:'snapshot-bound',path:'asset name.png',...{sha256:hash(png),bytes:png.length}});
        assert.deepEqual(call.source,{kind:'image',localPath:'asset name.png',blobBytes:identity});
        // Rehashing a changed archive is insufficient: the PNG byte identity
        // and its actual source dimensions must still match the frozen file.
        const receipt=f.job.renderingCaptures![0],path=join(f.directory,receipt.evidenceRef);
        const original=await readFile(path),record=JSON.parse(original.toString());
        for(const mutate of [
          (r:any)=>r.sample.drawCalls[0].source.blobBytes.sha256='f'.repeat(64),
          (r:any)=>r.sample.drawCalls[0].intrinsic.height=17,
          (r:any)=>r.sample.drawCalls[0].source.kind='video',
        ]){
          const changed=structuredClone(record);mutate(changed);
          const bytes=Buffer.from(JSON.stringify(changed));await writeFile(path,bytes);
          receipt.evidenceSha256=hash(bytes);receipt.evidenceBytes=bytes.length;f.save();
          await assert.rejects(f.service.renderingEvidence(f.owner,f.job.id));
        }
      }else{
        assert.deepEqual(call.asset,{status:'unknown',reason:c.reason},c.name);
        assert.equal(call.source.localPath,undefined,c.name);
      }
      assert.equal(value.acceptance,false);
    }finally{await f.close();}
  }
});

const blobNativeHtml=`<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:#102038;overflow:hidden}canvas{display:block}
</style><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script type="module">
const ctx=document.querySelector('canvas').getContext('2d');let ready=false,reads=0,sizeReads=0,digestReads=0,invalid=false;
ctx.fillStyle='#102038';ctx.fillRect(0,0,320,240);
const bytes=await (await fetch('asset%20name.png?private_blob_fixture=query_secret')).arrayBuffer();
const changed=await (await fetch('changed.png')).arrayBuffer();
Blob.prototype.arrayBuffer=function(){reads++;return Promise.resolve(new ArrayBuffer(8));};
crypto.subtle.digest=function(){digestReads++;return Promise.resolve(new Uint8Array(32).buffer);};
try{URL.createObjectURL({size:bytes.byteLength,type:'image/png'});}catch(error){invalid=error instanceof TypeError;}
async function image(data,x){
 const blob=new Blob([data],{type:'image/png'});
 Object.defineProperty(blob,'size',{get(){sizeReads++;return 1}});
 Object.defineProperty(blob,'type',{get(){sizeReads++;return 'image/png'}});
 const url=URL.createObjectURL(blob),img=new Image();img.src=url;await img.decode();URL.revokeObjectURL(url);
 ctx.drawImage(img,0,0,16,16,x,30,48,48);
 return img;
}
const img=await image(bytes,20);ctx.drawImage(img,0,0,16,16,20,100,48,48);
await image(changed,100);
const bitmap=await createImageBitmap(img);ctx.drawImage(bitmap,180,30,48,48);
const oldest=URL.createObjectURL(new Blob([bytes],{type:'image/png'}));
const unused=[];for(let i=0;i<128;i++)unused.push(URL.createObjectURL(new Blob([bytes],{type:'image/png'})));
const evicted=new Image();evicted.src=oldest;await evicted.decode();URL.revokeObjectURL(oldest);
ctx.drawImage(evicted,20,170,48,48);unused.forEach(url=>URL.revokeObjectURL(url));
ready=true;document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
state:{ready,reads,sizeReads,digestReads,invalid}});
</script>`;

test('real Electron keeps separate module draw callers and skips page stack formatters and failed native draws',
  { skip: process.platform !== 'darwin', timeout: 45000 }, async () => {
    const entry = `<!doctype html><canvas width="320" height="240"></canvas>
<script type="application/json" data-lightmao-playtest></script><script type="module">
import {paint} from './paint.js?private_draw_token=hidden';
import {relay} from './relay.js#private_fragment';
const ctx=document.querySelector('canvas').getContext('2d'),img=new Image();
img.src='asset%20name.png';await img.decode();let formatCalls=0,errors=0;
paint(ctx,img);relay(ctx,img);
Error.prepareStackTrace=()=>{formatCalls++;return 'private stack text';};
paint(ctx,img);delete Error.prepareStackTrace;
try{ctx.drawImage(null,0,0);}catch(error){errors++;}
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{ready:true,formatCalls,errors}});
</script>`;
    const paint = `export function paint(ctx,img){\nctx.drawImage(img,20,20,40,40);\n}`;
    const relay = `export function relay(ctx,img){\nctx.drawImage(img,100,20,40,40);\n}`;
    const files = { 'index.html': Buffer.from(entry), 'paint.js': Buffer.from(paint),
      'relay.js': Buffer.from(relay), 'asset name.png': png };
    const f = await fixture(files), prefix = '/' + randomBytes(24).toString('hex') + '/';
    const server = createServer((req, res) => {
      const name = decodeURIComponent(new URL(req.url!, 'http://fixture').pathname.slice(prefix.length));
      const bytes = files[name as keyof typeof files];
      if (!bytes) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript' :
        name.endsWith('.png') ? 'image/png' : 'text/html' }).end(bytes);
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const driver = new BrowserDriver(join(f.root, 'native-profile'));
    try {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`;
      let observation = (await driver.init(url, false, { width: 320, height: 240 })).observation;
      observation = (await driver.act(observation.id, 'wait')).observation;
      assert.deepEqual(observation.gameState, { ready: true, formatCalls: 0, errors: 1 });
      const shot = await driver.screenshot(observation.id);
      const raw = browserRenderingCaptureSchema.parse(shot.rendering);
      if (raw.status !== 'available') throw Error('native rendering unavailable');
      assert.equal(raw.sample.totalCalls, 3); assert.equal(raw.sample.drawCalls.length, 3);
      assert.deepEqual(raw.sample.drawCalls.map(call => call.site?.path), ['paint.js', 'relay.js', undefined]);
      assert(raw.sample.drawCalls.slice(0, 2).every(call => call.site?.line === 2));
      for (const secret of [prefix, 'private_draw_token', 'hidden', 'private_fragment', 'private stack text'])
        assert(!JSON.stringify(raw).includes(secret));
      await f.seal('final', shot, observation);
      const sealed = await f.service.renderingEvidence(f.owner, f.job.id);
      if (sealed.status !== 'available') throw Error('sealed rendering unavailable');
      assert.deepEqual(sealed.drawCalls.map(call => call.script?.sha256), [hash(paint), hash(relay), undefined]);
      assert(sealed.drawCalls.every(call => call.asset.status === 'snapshot-bound' &&
        call.asset.sha256 === hash(png)));
    } finally {
      await driver.close(); server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done())); await f.close();
    }
  });

test('real Electron observes revoked PNG blob bytes without page methods, URL leaks or pixel changes',
  {skip:process.platform!=='darwin',timeout:45000},async()=>{
    const sourcePaths=['apps/desktop/playtest-observer-preload.cjs','apps/desktop/playtest-worker.cjs',
      'apps/agent/playtest-blob-source.ts','apps/agent/playtests.ts','packages/shared/system-one.ts',
      'tests/playtest-rendering.test.ts'];
    const sources=()=>Promise.all(sourcePaths.map(async path=>({path,sha256:hash(await readFile(path))})));
    const beforeSources=await sources();
    const changed=encodePng({width:16,height:16,data:Uint8Array.from({length:16*16*4},(_,i)=>
      i%4===3?255:i%4===1?230:20)});
    const files={'index.html':Buffer.from(blobNativeHtml),'asset name.png':png};
    const f=await fixture(files),prefix='/'+randomBytes(24).toString('hex')+'/',requests:string[]=[];
    const server=createServer((req,res)=>{
      const name=decodeURIComponent(new URL(req.url!,'http://fixture').pathname.slice(prefix.length));requests.push(name);
      const bytes=name==='changed.png'?changed:files[name as keyof typeof files];
      if(!bytes){res.writeHead(404).end();return;}
      res.writeHead(200,{'content-type':name.endsWith('.png')?'image/png':'text/html'}).end(bytes);
    });
    await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));
    const url=`http://127.0.0.1:${(server.address()as {port:number}).port}${prefix}index.html`;
    const driver=new BrowserDriver(join(f.root,'native-profile')),control=new BrowserDriver(join(f.root,'control-profile'));
    try{
      let observation=(await driver.init(url,false,{width:320,height:240})).observation;
      observation=(await driver.act(observation.id,'wait')).observation;
      assert.deepEqual(observation.gameState,{ready:true,reads:0,sizeReads:0,digestReads:0,invalid:true});
      const shot=await driver.screenshot(observation.id),raw=browserRenderingCaptureSchema.parse(shot.rendering);
      assert.equal(raw.status,'available');if(raw.status!=='available')throw Error('native sample unavailable');
      const draws=raw.sample.drawCalls;
      assert.equal(draws.length,5);
      for(const draw of draws.slice(0,2))assert.deepEqual(draw.source,{
        kind:'image',unknownReason:'blob',
        blobBytes:{protocol:'observed-png-blob-bytes-v1',sha256:hash(png),bytes:png.length},
      });
      assert.equal(draws[2].source.blobBytes?.sha256,hash(changed));
      assert.deepEqual(draws[3].source,{kind:'imagebitmap',unknownReason:'non-file-source'});
      assert.deepEqual(draws[4].source,{kind:'image',unknownReason:'blob'},'Evicted URL provenance remains unknown');
      const wire=JSON.stringify(raw);
      for(const secret of [prefix,'blob:http','private_blob_fixture','query_secret'])assert(!wire.includes(secret));
      assert.equal(requests.filter(name=>name==='asset name.png').length,1);
      assert.equal(requests.filter(name=>name==='changed.png').length,1);
      assert.deepEqual(shot.errors,[]);
      await f.seal('final',shot,observation);
      const evidence=await f.service.renderingEvidence(f.owner,f.job.id);
      assert.equal(evidence.status,'available');if(evidence.status!=='available')throw Error('archive unavailable');
      for(const draw of evidence.drawCalls.slice(0,2)){
        assert.deepEqual(draw.asset,{status:'snapshot-bound',path:'asset name.png',sha256:hash(png),bytes:png.length});
        assert.equal(draw.source.blobBytes?.sha256,hash(png));
      }
      assert.deepEqual(evidence.drawCalls[2].asset,{status:'unknown',reason:'BLOB_BYTES_NOT_IN_SNAPSHOT'});
      assert.deepEqual(evidence.drawCalls[3].asset,{status:'unknown',reason:'non-file-source'});
      assert.deepEqual(evidence.drawCalls[4].asset,{status:'unknown',reason:'blob'});
      await control.initMonitor(url);
      const controlShot=await control.monitorScreenshot();
      const observed=decodePng(Buffer.from(shot.base64,'base64'));
      const baseline=decodePng(Buffer.from(controlShot.base64,'base64'));
      assert.equal(shot.viewportReceipt!.devicePixelRatio,controlShot.viewportReceipt!.devicePixelRatio);
      const dpr=shot.viewportReceipt!.devicePixelRatio;
      for(let y=0;y<240*dpr;y++)assert.deepEqual(
        observed.data.subarray(y*observed.width*4,(y*observed.width+320*dpr)*4),
        baseline.data.subarray(y*baseline.width*4,(y*baseline.width+320*dpr)*4));
      if(process.env.LIGHTMAO_QA_ARTIFACT_DIR){
        const dir=process.env.LIGHTMAO_QA_ARTIFACT_DIR;await mkdir(dir,{recursive:true});
        const afterSources=await sources();assert.deepEqual(afterSources,beforeSources);
        await writeFile(join(dir,'blob-provenance-native.json'),JSON.stringify({
          native:true,fixtureAuthored:true,observed:raw,evidence,
          observedViewport:shot.viewportReceipt,controlViewport:controlShot.viewportReceipt,
          sourceAtStart:beforeSources,sourceAtEnd:afterSources,
          pngSha256:hash(Buffer.from(shot.base64,'base64')),controlPngSha256:hash(Buffer.from(controlShot.base64,'base64')),
          targetPixelComparison:'320x240 CSS region equal RGBA',requests,gameState:observation.gameState,
          grantsAcceptance:false,fullGoalComplete:false,
        },null,2)+'\n',{flag:'wx',mode:0o600});
        await writeFile(join(dir,'blob-provenance-native.png'),Buffer.from(shot.base64,'base64'),{flag:'wx',mode:0o600});
        await writeFile(join(dir,'blob-provenance-control.png'),Buffer.from(controlShot.base64,'base64'),{flag:'wx',mode:0o600});
      }
    }finally{
      await driver.close();await control.close();server.closeAllConnections();
      await new Promise<void>(done=>server.close(()=>done()));await f.close();
    }
});

test(
  'real Electron observes native draw source/rect/transform/crop without changing pixels or choosing unknown contexts',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const prefix = '/' + randomBytes(24).toString('hex') + '/',
      files = { 'index.html': Buffer.from(nativeHtml), 'asset name.png': png };
    const f = await fixture(files),
      server = createServer((req, res) => {
        const name = decodeURIComponent(
          new URL(req.url!, 'http://fixture').pathname.slice(prefix.length),
        );
        const bytes = files[name as keyof typeof files];
        if (!bytes) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200, { 'content-type': name.endsWith('.png') ? 'image/png' : 'text/html' })
          .end(bytes);
      });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}${prefix}index.html`,
      driver = new BrowserDriver(join(f.root, 'native-profile')),
      control = new BrowserDriver(join(f.root, 'control-profile'));
    try {
      let observation = (await driver.init(url, false, { width: 400, height: 400 })).observation;
      observation = (await driver.act(observation.id, 'wait')).observation;
      assert.equal(observation.gameState?.ready, true);
      assert.equal(
        observation.gameState?.coercions,
        1,
        'Native coordinate coercion runs only once',
      );
      assert.equal(
        observation.gameState?.dimensionReads,
        0,
        'Observer never invokes page-defined source getters',
      );
      const shot = await driver.screenshot(observation.id),
        parsed = browserRenderingCaptureSchema.parse(shot.rendering);
      assert.equal(parsed.status, 'available');
      if (parsed.status !== 'available') return;
      const sample = parsed.sample,
        local = sample.drawCalls.find((c) => c.source.localPath === 'asset name.png')!;
      assert(local);
      assert.deepEqual(local.sourceRect, { x: 0, y: 0, width: 16, height: 16 });
      assert.deepEqual(local.destRect, { x: 20, y: 20, width: 40, height: 40 });
      assert.deepEqual(local.transform, [2, 0, 0, 2, 10, 220]);
      const drawLine = nativeHtml.split('\n').findIndex((line) =>
        line.includes('x.drawImage(img,0,0,16,16,20,20,40,40)')) + 1;
      const site = local.site;
      assert.equal(site?.path, 'index.html', 'Native image draws retain their sanitized consumer source');
      assert.equal(site?.line, drawLine);
      const coverLine = nativeHtml.split('\n').findIndex((line) => line.includes('x.fillRect(65,270,120,90)')) + 1;
      const screenLine = nativeHtml.split('\n').findIndex((line) => line.includes("x.globalCompositeOperation='screen'")) + 1;
      const [blend] = sample.compositeOrigins ?? [];
      assert.equal(blend?.mode, 'screen');
      assert.equal(blend?.canvasId, local.canvasId);
      assert.equal(blend?.drawCalls, 1);
      assert.equal(blend?.site.path, 'index.html');
      assert.equal(blend?.site.line, screenLine);
      assert.equal(sample.drawCalls.at(-1)?.composite, 'source-over');
      assert(sample.partialFills?.some((fill) =>
        fill.site?.path === 'index.html' && fill.site.line === coverLine &&
        fill.destRect.width === 120 && fill.destRect.height === 90,
      ));
      assert.equal(local.globalAlpha, 0.5);
      assert.equal(local.composite, 'source-over');
      assert(sample.drawCalls.some((c) => c.contextClip === 'unknown'));
      assert(
        sample.drawCalls.some(
          (c) => c.source.kind === 'imagebitmap' && c.source.unknownReason === 'non-file-source',
        ),
      );
      assert(sample.drawCalls.some((c) => c.source.unknownReason === 'data'));
      assert(sample.drawCalls.filter((c) => c.site).length <= 16);
      assert.equal(sample.canvases.find((c) => c.canvasId === local.canvasId)!.cropRatio, 0.5);
      assert(sample.canvases.some((c) => c.contextKind === 'unknown'));
      assert(!JSON.stringify(parsed).includes('do_not_leak_token'));
      assert(!JSON.stringify(parsed).includes(prefix));
      assert.deepEqual(shot.errors, []);
      await assert.rejects(driver.screenshot('wrong-observation'));
      await control.initMonitor(url);
      await new Promise((done) => setTimeout(done, 250));
      const controlShot = await control.monitorScreenshot(),
        original = decodePng(Buffer.from(shot.base64, 'base64')),
        baseline = decodePng(Buffer.from(controlShot.base64, 'base64'));
      const dpr = shot.viewportReceipt!.devicePixelRatio,
        controlDpr = controlShot.viewportReceipt!.devicePixelRatio;
      assert.equal(dpr, controlDpr);
      const covered = (Math.floor(90 * dpr) * original.width + Math.floor(80 * dpr)) * 4;
      assert(
        Array.from(original.data.subarray(covered, covered + 3)).every((n) => n < 20),
        'A later opaque fill covers a genuine drawImage call; an API receipt does not prove visibility',
      );
      for (let y = 0; y < 400 * dpr; y++)
        assert.deepEqual(
          original.data.subarray(y * original.width * 4, (y * original.width + 400 * dpr) * 4),
          baseline.data.subarray(y * baseline.width * 4, (y * baseline.width + 400 * dpr) * 4),
          'Observer leaves native target pixels unchanged',
        );
      f.job.lastObservation!.id = observation.id;
      await f.seal('final', shot, observation);
      const sealed = await f.service.renderingEvidence(f.owner, f.job.id);
      assert.equal(sealed.status, 'available');
      if (sealed.status === 'available') {
        const bound = sealed.drawCalls.find((c) => c.sequence === local.sequence)!;
        assert.deepEqual(bound.script, { ...site, sha256: hash(nativeHtml) });
        assert(!Object.hasOwn(bound, 'site'), 'Unbound stack text never enters the archive');
        assert(
          sealed.drawCalls.some(
            (c) => c.asset.status === 'snapshot-bound' && c.asset.sha256 === hash(png),
          ),
        );
        const [cover] = sealed.largeFillRegions ?? [];
        assert.deepEqual(cover?.bounds, { x: 65, y: 270, width: 120, height: 90 });
        assert.equal(cover.script?.sha256, hash(nativeHtml));
        assert.equal(cover.script?.line, coverLine);
        assert.deepEqual(sealed.compositeOrigins, [{
          canvasId: local.canvasId, mode: 'screen', drawCalls: 1,
          script: { ...blend.site, sha256: hash(nativeHtml) },
        }]);
      }
      const [inspect] = createPerceptionTools({
        owner: f.owner, project: f.job.projectId, session: f.job.sessionId, run: f.job.runId!,
        token: 'fixture', allowed: ['inspect_playtest_capture'], runs: new Set([f.job.runId!]),
        playtests: f.service,
        references: { understandImage: async () => ({
          id: 'fixture-only-vision', status: 'completed',
          result: { summary: 'Canvas coverage. '.repeat(120) },
        }) } as unknown as ReferenceMediaService,
      });
      const response = await inspect.execute('capture-final', { playtestId: f.job.id });
      const output = (response.content[0] as { text: string }).text;
      assert.equal(JSON.parse(output).largeFillRegions[0].script.sha256, hash(nativeHtml));
      const summary = summarizeToolOutput(inspect.name, output, false);
      assert(summary.includes('index.html:' + coverLine + ':'));
      assert(summary.includes(f.job.sourceSha256));
      assert(observation.renderingSummary!.representativeDraws.length <= 3);
      assert(
        !/"drawCalls"\s*:\s*\[/.test(
          JSON.stringify(jevQuestions(observation, 'Inspect native clip')),
        ),
      );
      observation = (await driver.act(observation.id, 'game:flood')).observation;
      const flooded = browserRenderingCaptureSchema.parse(
        (await driver.screenshot(observation.id)).rendering,
      );
      assert.equal(flooded.status, 'available');
      if (flooded.status === 'available') {
        assert.equal(flooded.sample.drawCalls.length, 128);
        assert.equal(flooded.sample.truncated, true);
        assert(flooded.sample.totalCalls >= 204);
        assert.equal(flooded.sample.totalCalls, flooded.callsBeforeCapture);
        assert.equal(flooded.sample.pageTimeMs, flooded.pageTimeBeforeCapture);
        assert(
          flooded.sample.drawCalls.every((c, i, a) => i === 0 || a[i - 1].sequence < c.sequence),
        );
      }
      if (process.env.LIGHTMAO_QA_ARTIFACT_DIR) {
        const dir = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'rendering-native.png'), Buffer.from(shot.base64, 'base64'), {
          flag: 'wx',
          mode: 0o600,
        });
        await writeFile(
          join(dir, 'rendering-native.json'),
          JSON.stringify(
            {
              native: true,
              baselineMode: 'independent renderer without game observer preload',
              targetPixelComparison: '400x400 CSS region equal RGBA',
              pngSha256: hash(Buffer.from(shot.base64, 'base64')),
              sealed,
            },
            null,
            2,
          ),
          { flag: 'wx', mode: 0o600 },
        );
      }
    } finally {
      await driver.close();
      await control.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await f.close();
    }
  },
);

test(
  'a same-source rules replay retains verified atlas and frame-file motion after the general draw ring has overwritten it',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-native-motion-'));
    const api = await createApi({ dataDir: root, demo: true });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: root,
      apiUrl: 'http://127.0.0.1:' + (api.app.server.address() as { port: number }).port,
    });
    try {
      const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
      const headers = { authorization: 'Bearer ' + login.token };
      const project = (await local.app.inject({
        method: 'POST', url: '/local/projects', headers,
        payload: { name: 'Short atlas motion', engine: 'Web', description: '' },
      })).json<Project>();
      const session = (await local.app.inject({
        method: 'POST', url: '/local/sessions', headers, payload: { projectId: project.id },
      })).json<SessionView>();
      const sprite = (color: number) => encodePng({
        width: 16, height: 16, data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => {
          const x = Math.floor(i / 4) % 16;
          const y = Math.floor(i / 64);
          const visible = color === 2 || (color === 0 && x >= 4 && x < 10 && y >= 5 && y < 12);
          return i % 4 === 3 ? (visible ? 255 : 0) : i % 4 === color ? 230 : 20;
        }),
      });
      const pages = [sprite(0), sprite(1)];
      const manifest = JSON.stringify({
        version: 1, pipelineVersion: 'game-assets-v1', kind: 'ultimate_video',
        atlases: pages.map((bytes, index) => ({
          file: 'atlas-' + index + '.png', sha256: hash(bytes), width: 16, height: 16,
        })),
        frames: pages.map((bytes, index) => ({
          index, name: 'motion-' + index, atlas: 'atlas-' + index + '.png',
          file: 'frame-' + index + '.png', sha256: hash(bytes),
          rect: { x: 0, y: 0, width: 16, height: 16 }, pivot: { x: 8, y: 16 },
        })),
        qa: { frames: pages.map((bytes, index) => ({
          index, name: 'motion-' + index, visibleBounds: inspectFrameAlpha(decodePng(bytes)).visibleBounds,
        })) },
      });
      const html = `<!doctype html><canvas width="400" height="400"></canvas>
<script type="application/json" data-lightmao-playtest></script><script>
const canvas = document.querySelector('canvas');
const ctx = canvas.getContext('2d');
const state = document.querySelector('[data-lightmao-playtest]');
const publish = (phase) => state.textContent = JSON.stringify({state:{phase},actions:
  phase === 'ready' ? [{id:'cast',label:'Cast once',key:'SPACE',holdMs:20}] : []});
const imgs = ['frame-0.png','atlas-1.png','background.png'].map((path) => {
  const img = new Image(); img.src = path; return img;
});
let armed = false;
publish('loading');
Promise.all(imgs.map((img) => img.decode())).then(() => { armed = true; publish('ready'); });
function draw(index) {
  ctx.clearRect(0, 0, 400, 400);
  for (let i = 0; i < 10; i++) ctx.drawImage(imgs[index], 0, 0, 16, 16, 40 + 40 * index, 80, 32, 48);
}
addEventListener('keydown', (event) => {
  if (!armed || event.code !== 'Space') return;
  armed = false; publish('casting'); draw(0);
  setTimeout(() => {
    draw(1);
    setTimeout(() => {
      ctx.clearRect(0, 0, 400, 400);
      for (let i = 0; i < 180; i++) ctx.drawImage(imgs[2], 0, 0, 400, 400);
      publish('done');
    }, 120);
  }, 110);
});
</script>`;
      await Promise.all([
        writeFile(join(project.root, 'index.html'), html),
        writeFile(join(project.root, 'manifest.json'), manifest),
        writeFile(join(project.root, 'background.png'), sprite(2)),
        writeFile(join(project.root, 'frame-0.png'), pages[0]),
        writeFile(join(project.root, 'frame-1.png'), sprite(2)),
        ...pages.map((bytes, index) => writeFile(join(project.root, 'atlas-' + index + '.png'), bytes)),
      ]);
      const run = randomUUID();
      const [play, log] = createPlaytestTools({
        service: local.playtests, owner: login.user.id, project: project.id, session: session.id,
        run, token: login.token, allowed: ['run_browser_playtest', 'read_playtest_log'], runs: new Set([run]),
        authorize: async () => {}, authorizeGodot: async () => {},
      });
      const value = (result: Awaited<ReturnType<typeof play.execute>>) =>
        JSON.parse((result.content[0] as { text: string }).text);
      const baseline = value(await play.execute('baseline', {
        goal: 'Use one real keyboard input, then observe the end of the effect.',
        viewport: { width: 400, height: 440 }, audioSampleSeconds: 0, waitForInitialRule: true,
        waitForStageRule: true,
        actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'ready' }], actionId: 'cast' }],
        stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'done' }] },
        assertions: [{ field: 'phase', op: 'eq', value: 'done' }],
      }));
      assert.equal(baseline.status, 'passed', baseline.error);
      const motionProbe = { manifestPath: 'manifest.json', manifestSha256: hash(manifest) };
      const replay = { replayOf: baseline.id, expectedSourceSha256: baseline.sourceSha256, motionProbe };
      const rejected = value(await play.execute('bad-probe', {
        ...replay, motionProbe: { ...motionProbe, manifestSha256: hash('other version') },
      }));
      assert.equal(rejected.code, 'MOTION_PROBE_NOT_BOUND', JSON.stringify(rejected));
      const job = value(await play.execute('replay-with-motion', replay));
      assert.equal(job.status, 'passed', job.error);
      assert.equal(job.inputActions, 1);
      assert.equal(job.sourceSha256, baseline.sourceSha256);
      assert.equal(job.motionTimeline?.observedCalls, 20);
      const legacy = { ...job, motionTimeline: { ...job.motionTimeline, bindingProtocol: undefined, observedCalls: 0 } };
      const step = { id: 'motion-check', status: 'in_progress' as const,
        text: '核对试玩 ' + job.id.slice(0, 8) + ' 的动画', acceptance: '核对实际帧' };
      assert.equal(preparedMotionReplayBaseline(step, motionProbe, [legacy], job.sourceSha256)?.id, job.id);
      assert.equal(preparedMotionReplayBaseline(step, motionProbe, [job, legacy], job.sourceSha256), undefined);
      assert.equal(preparedMotionReplayBaseline(step, motionProbe, [legacy], hash('another source')), undefined);
      assert.equal(preparedMotionReplayBaseline({ ...step, editTarget: { path: 'game.js' } },
        motionProbe, [legacy], job.sourceSha256), undefined);
      const final = await local.playtests.renderingEvidence(login.user.id, job.id);
      assert.equal(final.status, 'available');
      if (final.status === 'available') {
        assert.equal(final.drawCalls.length, 128);
        assert(final.drawCalls.every((item) => item.source.localPath === 'background.png'));
      }
      const first = value(await log.execute('motion-first', { jobId: job.id, view: 'asset-motion' }));
      assert.equal(first.status, 'observed', JSON.stringify(first));
      assert.equal(first.protocol, 'playtest-prepared-motion-v2');
      assert.deepEqual(first.sourceCoverage.frameFiles, { declared: 2, tracked: 1, byteMatched: 1 });
      assert.equal(first.distinctFrames, 2);
      assert.equal(first.omittedCalls, 0);
      assert(first.window.spanMs >= 100);
      assert.equal(first.acceptance, false);
      assert.deepEqual(first.entries[0].anchor, [0.14, 0.32]);
      assert.equal(first.entries[0].sourceKind, 'frame-file');
      assert.equal(first.entries[0].framePath, 'frame-0.png');
      assert.deepEqual(first.entries[0].bounds, [0.1, 0.2, 0.08, 0.12]);
      assert.equal(first.alphaBoundsProvenance, 'manifest-frame-qa');
      assert.deepEqual(first.entries[0].alphaBounds, [0.12, 0.2375, 0.03, 0.0525]);
      const next = value(await log.execute('motion-next', {
        jobId: job.id, view: 'asset-motion', offset: first.nextOffset, snapshot: first.evidenceSha256,
      }));
      const fade = next.entries.find((item: any) => item.frameIndex === 1 && item.atlasPath === 'atlas-1.png');
      assert(fade);
      assert.equal(fade.sourceKind, 'atlas');
      assert.equal(fade.alphaBounds, null);
      assert([...first.entries, ...next.entries].every((item: any) => item.response === 'byte-matched'));
      const unobserved = value(await log.execute('no-probe', { jobId: baseline.id, view: 'asset-motion' }));
      assert.equal(unobserved.status, 'unavailable');
      const stale = await log.execute('motion-stale', {
        jobId: job.id, view: 'asset-motion', offset: first.nextOffset, snapshot: hash('different receipt'),
      });
      assert.equal(stale.details?.failed, true);
      if (process.env.LIGHTMAO_MOTION_QA_DIR) {
        await writeFile(join(process.env.LIGHTMAO_MOTION_QA_DIR, 'native-short-motion.json'),
          JSON.stringify({ baseline: baseline.id, job: job.id, first, next, finalRingPaths: ['background.png'] }, null, 2),
          { flag: 'wx', mode: 0o600 });
      }
    } finally {
      await local.app.close();
      await api.app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'normal native PlaytestService seals source-bound rendering and exact stop alias with a local decision stub',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-rendering-service-'));
    let requests = 0;
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests++;
      assert(!/"drawCalls"\s*:\s*\[/.test(JSON.stringify(body)));
      const answers = Object.fromEntries(
        Object.entries(body.questions).map(([id, q]: [string, any]) => {
          const keys = Object.keys(q.criteria),
            selected =
              id === 'operation'
                ? 'PRESS_KEY'
                : keys.find((k) => q.criteria[k].label === 'Repeat same native drawing') || keys[0];
          return [
            id,
            {
              type: 'choice',
              choice: selected,
              confidence: 1,
              probabilities: Object.fromEntries(keys.map((k) => [k, k === selected ? 1 : 0])),
            },
          ];
        }),
      );
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ model: 'local-rendering-fixture', answers }));
    });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    const api = await createApi({
      dataDir: root,
      demo: true,
      arkKey: 'local-rendering-inference-stub-only',
      arkBase: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const local = await createLocalAgent({
      dataDir: root,
      apiUrl: `http://127.0.0.1:${(api.app.server.address() as { port: number }).port}`,
    });
    try {
      const login = (
          await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
        ).json(),
        headers = { authorization: 'Bearer ' + login.token };
      const project = (
        await local.app.inject({
          method: 'POST',
          url: '/local/projects',
          headers,
          payload: { name: 'Native rendering delivery fixture', engine: 'Web', description: '' },
        })
      ).json<Project>();
      const session = (
        await local.app.inject({
          method: 'POST',
          url: '/local/sessions',
          headers,
          payload: { projectId: project.id },
        })
      ).json<SessionView>();
      await writeFile(join(project.root, 'index.html'), nativeHtml);
      await writeFile(join(project.root, 'asset name.png'), png);
      const initial = await local.playtests.start(
        login.user.id,
        project.id,
        session.id,
        {
          requestId: randomUUID(),
          goal: 'Stop after one actual native input',
          maxSteps: 3,
          audioSampleSeconds: 0,
          viewport: { width: 400, height: 400 },
          stopWhen: { all: [{ field: 'floodCount', op: 'gte', value: 1 }] },
          assertions: [{ field: 'floodCount', op: 'gte', value: 1 }],
        },
        login.token,
        async () => {},
      );
      const job = await local.playtests.wait(login.user.id, initial.id);
      assert.equal(job.status, 'passed', job.error);
      assert.equal(job.completionReason, 'stop-when');
      assert.equal(requests, 1);
      const final = await local.playtests.renderingEvidence(login.user.id, job.id);
      assert.equal(final.status, 'available');
      if (final.status !== 'available') return;
      assert.equal(final.sourceSha256, job.sourceSha256);
      assert.equal(final.pixelsSha256, job.screenshotSha256);
      assert.equal(final.summary.truncated, true);
      assert.equal(final.drawCalls.length, 128);
      assert(
        final.drawCalls.some(
          (c) => c.asset.status === 'snapshot-bound' && c.asset.sha256 === hash(png),
        ),
      );
      const stop = await local.playtests.renderingEvidence(login.user.id, job.id, 'stop'),
        stage = await local.playtests.stageCapture(login.user.id, job.id);
      assert.equal(stop.status, 'available');
      if (stop.status === 'available') {
        assert.equal(stop.captureId, stage.captureId);
        assert.equal(stop.pixelsSha256, hash(stage.bytes));
        assert.equal(stop.observationId, job.stopEvidence!.match.observationId);
      }
      let newStarts = 0;
      local.playtests.start = async () => {
        newStarts++;
        throw Error('No new playtest allowed');
      };
      const tool = renderingTool(local.playtests, login.user.id, job),
        routed = await tool.execute('stop');
      assert.equal(routed.status, 'available');
      assert.equal(routed.captureId, stage.captureId);
      assert.equal(routed.pixelsSha256, hash(stage.bytes));
      assert.equal(routed.drawCalls, undefined);
      assert.equal(routed.canvases, undefined);
      assert(routed.summary.representativeDraws.length <= 3);
      assert.equal(tool.calls(), 0);
      assert.equal(newStarts, 0);
      assert.equal(requests, 1, 'Read rendering tool cannot issue a new decision or model call');
      const archived = await readFile(
        join(root, 'playtests', login.user.id, job.id, 'trace.json'),
        'utf8',
      );
      assert(!/"drawCalls"\s*:\s*\[/.test(archived));
      assert(!archived.includes('do_not_leak_token'));
      if (process.env.LIGHTMAO_QA_ARTIFACT_DIR) {
        const dir = process.env.LIGHTMAO_QA_ARTIFACT_DIR;
        await mkdir(dir, { recursive: true });
        const pixels = await local.playtests.screenshot(login.user.id, job.id);
        await writeFile(join(dir, 'rendering-native-service.png'), pixels, {
          flag: 'wx',
          mode: 0o600,
        });
        await writeFile(
          join(dir, 'rendering-native-service.json'),
          JSON.stringify(
            {
              native: true,
              localDecisionStubOnly: true,
              decisionRequests: requests,
              technicalStatus: job.status,
              completionReason: job.completionReason,
              sourceSha256: job.sourceSha256,
              final,
              stop,
              exactStopPixelsSha256: hash(stage.bytes),
              acceptance: false,
            },
            null,
            2,
          ),
          { flag: 'wx', mode: 0o600 },
        );
      }
    } finally {
      await local.app.close();
      await api.app.close();
      upstream.closeAllConnections();
      await new Promise<void>((done) => upstream.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
