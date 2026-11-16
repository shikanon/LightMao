import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserDriver } from '../apps/agent/browser-driver.ts';
import { PlaytestService } from '../apps/agent/playtests.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type {
  BrowserRenderingCapture,
  DecisionObservation,
  PlaytestRenderingEvidence,
} from '../packages/shared/system-one.ts';
import type { GenerationJob, PlaytestJob } from '../packages/shared/types.ts';
import type { AgentGoal, ChatMessage, Run } from '../packages/shared/types.ts';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { goalWorkingSet } from '../apps/agent/goal-working-set.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import type { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import {
  RENDERING_PAGE_BYTE_LIMIT,
  preserveRenderingPageText,
  playtestRenderingPage,
  playtestReuseObservation,
} from '../apps/agent/playtest-rendering-context.ts';
const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const png = encodePng({
  width: 16,
  height: 16,
  data: Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => (i % 4 === 3 ? 255 : 80)),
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
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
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
  for (const [name, bytes] of Object.entries(files)) {
    await mkdir(dirname(join(folder, 'project', name)), { recursive: true });
    await writeFile(join(folder, 'project', name), bytes);
  }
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

async function populated() {
  const names = Array.from({ length: 12 }, (_, i) => `asset-${String(i).padStart(2, '0')}.png`),
    f = await fixture({
      'index.html': Buffer.from('<canvas></canvas>'),
      ...Object.fromEntries(names.map((path) => [path, png])),
    });
  if (f.shot.rendering?.status !== 'available') throw Error('fixture');
  const base = f.shot.rendering.sample.drawCalls[0],
    calls = [...names, names[1]].map((path, i) => ({
      ...base,
      sequence: i + 1,
      pageTimeMs: 100 + i,
      source: { kind: 'image' as const, localPath: path },
      destRect: { x: i * 10, y: 20, width: 30 + i, height: 40 },
    }));
  f.shot.rendering.sample.drawCalls = calls;
  f.shot.rendering.sample.totalCalls = 200;
  f.shot.rendering.sample.truncated = true;
  f.shot.rendering.sample.pageTimeMs = 120;
  const canvas = f.shot.rendering.sample.canvases[0];
  f.shot.rendering.sample.canvases = Array.from({ length: 8 }, (_, i) => ({
    ...canvas,
    canvasId: 'canvas-' + (i + 1),
    bbox: { ...canvas.bbox, x: i * 2 },
  }));
  await f.seal();
  let callsToModel = 0;
  function tool(scope: { owner?: string; project?: string; session?: string } = {}) {
    return createPerceptionTools({
      references: new Proxy(
        {},
        {
          get: () => () => {
            callsToModel++;
            throw Error('No model/network allowed');
          },
        },
      ) as ReferenceMediaService,
      playtests: f.service,
      owner: scope.owner || f.owner,
      project: scope.project || f.job.projectId,
      session: scope.session || f.job.sessionId!,
      run: f.job.runId!,
      token: 'private-fixture',
      allowed: ['inspect_playtest_capture'],
      runs: new Set(),
    })[0];
  }
  async function execute(args: Record<string, unknown>, scope?: Parameters<typeof tool>[0]) {
    const r = await tool(scope).execute(
      randomUUID(),
      { playtestId: f.job.id, captureKind: 'rendering', ...args },
      undefined,
      undefined,
    );
    const block = r.content.find((part) => part.type === 'text');
    assert(block && block.type === 'text');
    return {
      text: block.text,
      details: r.details as Record<string, unknown>,
      page: JSON.parse(block.text),
    };
  }
  return { ...f, names, calls, execute, callsToModel: () => callsToModel };
}
async function pages(
  f: Awaited<ReturnType<typeof populated>>,
  renderingView: 'assets' | 'draws' | 'canvases',
  extra: Record<string, unknown> = {},
) {
  const collected: any[] = [];
  let cursor: Record<string, unknown> = { offset: 0 },
    count = 0;
  while (true) {
    const r = await f.execute({ renderingView, limit: 32, ...extra, ...cursor });
    assert.equal(r.details.failed, undefined, r.text);
    assert.equal(r.page.status, 'available', r.text);
    assert(Buffer.byteLength(r.text, 'utf8') <= RENDERING_PAGE_BYTE_LIMIT);
    assert.equal(preserveRenderingPageText(r.text, r.details), r.text);
    assert.equal(r.page.acceptance, false);
    assert.equal(r.page.visibility, 'unknown');
    assert.equal(r.page.evidenceSha256, f.job.renderingCaptures![0].evidenceSha256);
    assert.equal(r.page.sourceSha256, f.job.sourceSha256);
    assert.equal(r.page.pixelsSha256, hash(png));
    collected.push(...r.page.rows);
    count++;
    if (r.page.complete) {
      assert.equal(r.page.nextCursor, null);
      return { rows: collected, count, page: r.page };
    }
    assert(r.page.nextCursor.offset > r.page.offset);
    cursor = r.page.nextCursor;
    assert(count < 130, 'a valid recorded sample must not make a non-advancing pagination loop');
  }
}

test('sealed asset rows identify a stretched crop even after a later normal draw of the same image', async () => {
  const f = await fixture({
    'index.html': Buffer.from('<canvas></canvas>'),
    'scene.png': png,
    'uniform.png': png,
    'sheared.png': png,
  });
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const base = rendering.sample.drawCalls[0];
    const draw = (sequence: number, localPath: string) => ({
      ...base,
      sequence,
      source: { kind: 'image' as const, localPath },
      sourceRect: { x: 0, y: 4, width: 16, height: 8 },
      destRect: { x: 0, y: 0, width: 16, height: 8 },
    });
    rendering.sample.drawCalls = [
      {
        ...draw(1, 'scene.png'),
        destRect: { x: 0, y: 0, width: 16, height: 24 },
        transform: [0, 1, -1, 0, 0, 0],
      },
      { ...draw(2, 'scene.png'), transform: [1, 0, 0, 1, 0, 0] },
      {
        ...draw(3, 'uniform.png'),
        destRect: { x: 0, y: 0, width: 16, height: 16 },
        transform: [2, 0, 0, 1, 0, 0],
      },
      { ...draw(4, 'sheared.png'), transform: [1, 0, 3, 1, 0, 0] },
    ];
    rendering.sample.totalCalls = 4;
    await f.seal();
    const evidence = await f.service.renderingEvidence(f.owner, f.job.id);
    assert(evidence.status === 'available');
    const page = playtestRenderingPage(f.job, evidence, { renderingView: 'assets', limit: 3 });
    assert.equal(preserveRenderingPageText(page.text, page.details), page.text);
    const result = JSON.parse(page.text);
    assert.equal(result.acceptance, false);
    const rows = Object.fromEntries(result.rows.map((row: any) => [row.source.path, row]));
    assert.equal(rows['scene.png'].representative.sequence, 2);
    assert.deepEqual(rows['scene.png'].nonUniformScale, {
      sequence: 1, scaleX: 1, scaleY: 3, axisRatio: 3,
    });
    assert.equal(rows['uniform.png'].nonUniformScale, undefined);
    assert.equal(rows['sheared.png'].nonUniformScale, undefined);
    const draws = playtestRenderingPage(f.job, evidence, { renderingView: 'draws', assetPath: 'scene.png' });
    assert.equal(preserveRenderingPageText(draws.text, draws.details), draws.text);
    const drawRows = JSON.parse(draws.text).rows;
    assert.deepEqual(drawRows[0].nonUniformScale, rows['scene.png'].nonUniformScale);
    assert.equal(drawRows[1].nonUniformScale, undefined);
  } finally {
    await f.close();
  }
});

test('resumed playtest evidence separates byte-matched responses from verified pre-capture drawings', async () => {
  const f = await fixture({
    'index.html': Buffer.from('<canvas></canvas>'),
    'asset name.png': png,
    'late.png': png,
    'stale.png': png,
    'unrequested.png': png,
  });
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const base = rendering.sample.drawCalls[0];
    rendering.sample.drawCalls = [base, {
      ...base,
      sequence: 2,
      pageTimeMs: 101,
      source: { kind: 'image', localPath: 'late.png' },
    }];
    rendering.sample.totalCalls = 2;
    await f.seal('capture-0');
    await f.seal('capture-1');
    await writeFile(join(f.directory, 'capture-1.jpg'), Buffer.from('corrupted image'));
    const assets = ['asset name.png', 'late.png', 'stale.png', 'unrequested.png'].map((path) => ({
      path,
      sha256: hash(png),
    }));
    f.job.resourceLoads = {
      sourceSha256: f.job.sourceSha256,
      coverage: 'observed',
      observedFrom: f.job.startedAt,
      observedUntil: new Date().toISOString(),
      totalRequests: assets.length - 1,
      pendingRequests: 0,
      omittedRequests: 0,
      entries: assets.slice(0, -1).map((asset) => ({
        ...asset,
        httpStatus: 200,
        bytes: png.length,
        requests: 1,
        sha256: asset.path === 'stale.png' ? hash('different bytes') : asset.sha256,
      })),
      mediaWithoutObservedRequest: { count: 0, examples: [] },
    };
    f.save();
    const observation = await playtestReuseObservation(f.job, assets, (captureId) =>
      f.service.renderingEvidence(f.owner, f.job.id, captureId),
    );
    assert.equal(observation?.acceptance, false);
    assert.equal(observation?.sourceSha256, f.job.sourceSha256);
    assert.deepEqual(observation?.drawings?.checked.map((frame) => frame.captureId), ['capture-0']);
    assert.equal(observation?.drawings?.unavailableSamples, 1);
    assert.equal(observation?.drawings?.resourceCoverage, 'observed');
    assert.deepEqual(
      observation?.drawings?.assets.map(({ path, drawCaptures, response }) => [path, drawCaptures, response]),
      [
        ['asset name.png', 1, 'snapshot-byte-match'],
        ['late.png', 0, 'snapshot-byte-match'],
        ['stale.png', 0, 'response-without-byte-match'],
        ['unrequested.png', 0, 'request-not-observed'],
      ],
    );
    assert.equal(observation?.drawings?.assets[0].stretch?.captureId, 'capture-0');
    assert.equal(observation?.drawings?.assets[1].stretch, undefined);
    const partial = await playtestReuseObservation(
      { ...f.job, renderingCaptures: [], resourceLoads: { ...f.job.resourceLoads, coverage: 'partial' } },
      assets,
      () => assert.fail('unrecorded capture should not be read'),
    );
    assert.equal(partial?.drawings?.resourceCoverage, 'partial');
    assert.equal(partial?.drawings?.assets.at(-1)?.response, 'resource-coverage-incomplete');
  } finally {
    await f.close();
  }
});

test('resumed runtime images retain a locally prepared blob identity without claiming an import', async () => {
  const f = await fixture();
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    rendering.sample.drawCalls[0].source = {
      kind: 'image',
      unknownReason: 'blob',
      blobBytes: { protocol: 'observed-png-blob-bytes-v1', sha256: hash(png), bytes: png.length },
    };
    await f.seal('capture-0');
    const evidence = await f.service.renderingEvidence(f.owner, f.job.id, 'capture-0');
    assert(evidence.status === 'available');
    const before = f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all();
    const result = await playtestReuseObservation(f.job, [], (id) =>
      f.service.renderingEvidence(f.owner, f.job.id, id));
    const images = (result as any)?.runtimeImages;
    assert(images, 'verified prepared images must be discoverable without generation import receipts');
    assert.equal(result?.drawings, undefined);
    assert.equal(result?.acceptance, false);
    assert.equal(images.visibility, 'unknown');
    assert.equal(images.omittedSources, 0);
    assert.deepEqual(images.sources, [{
      path: 'asset name.png', sha256: hash(png), bytes: png.length,
      blobBytes: rendering.sample.drawCalls[0].source.blobBytes,
      example: { captureId: 'capture-0', phase: undefined, evidenceRef: evidence.evidenceRef,
        evidenceSha256: evidence.evidenceSha256, sequence: 1 },
    }]);
    assert.deepEqual(f.store.db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id').all(), before);
  } finally {
    await f.close();
  }
});

test('resumed runtime images include the independent final PNG within the original sample limit', async () => {
  const f = await fixture();
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    rendering.sample.drawCalls = [];
    rendering.sample.totalCalls = 0;
    rendering.callsBeforeCapture = 0;
    await f.seal('capture-0');
    rendering.sample.drawCalls = [{
      sequence: 1, pageTimeMs: 99, canvasId: 'canvas-1',
      source: { kind: 'image', localPath: 'asset name.png' },
      intrinsic: { width: 16, height: 16 },
      sourceRect: { x: 0, y: 0, width: 16, height: 16 },
      destRect: { x: 10, y: 20, width: 30, height: 40 },
      transform: [1, 0, 0, 1, 0, 0], globalAlpha: 1,
      composite: 'source-over', contextClip: 'none-observed',
    }];
    rendering.sample.totalCalls = 1;
    rendering.callsBeforeCapture = 1;
    f.job.lastObservedState = { phase: 'battle' };
    await f.seal();
    const reads: string[] = [];
    const read = () => playtestReuseObservation(f.job, [], (id) => {
      reads.push(id); return f.service.renderingEvidence(f.owner, f.job.id, id);
    });
    const images = (await read() as any)?.runtimeImages;
    assert(images?.sources.length, 'final-only draw must survive resumed observation');
    assert.deepEqual(reads, ['final', 'capture-0']);
    assert.equal(images.sources[0].example.captureId, 'final');
    assert.equal(images.sources[0].example.phase, 'battle');
    await writeFile(join(f.directory, 'screenshot.png'), Buffer.from('changed final pixels'));
    reads.length = 0;
    const changed = await read() as any;
    assert.equal(changed?.runtimeImages?.sources.length ?? 0, 0);
  } finally {
    await f.close();
  }
});

test('resumed runtime images count unique eligible identities and exclude unknown, transparent and later draws', async () => {
  const f = await fixture({ 'index.html': Buffer.from('<canvas>'), 'asset name.png': png, 'late.png': png });
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const draw = rendering.sample.drawCalls[0];
    rendering.callsBeforeCapture = 6;
    rendering.sample.totalCalls = 6;
    rendering.sample.drawCalls = [
      draw, { ...draw, sequence: 2 },
      { ...draw, sequence: 3, globalAlpha: 0, source: { kind: 'image', localPath: 'late.png' } },
      { ...draw, sequence: 4, pageTimeMs: 101, source: { kind: 'image', localPath: 'late.png' } },
      { ...draw, sequence: 5, source: { kind: 'image', unknownReason: 'blob' } },
      { ...draw, sequence: 6, source: { kind: 'video', localPath: 'late.png' } },
    ];
    await f.seal('capture-0');
    const result = await playtestReuseObservation(f.job, [], id =>
      f.service.renderingEvidence(f.owner, f.job.id, id));
    assert.equal(result?.runtimeImages?.sources.length, 1);
    assert.equal(result?.runtimeImages?.sources[0].example.sequence, 1);
    assert.equal(result?.runtimeImages?.omittedSources, 0);
    assert.equal(result?.drawings, undefined);
  } finally {
    await f.close();
  }
});

test('resumed runtime image index preserves complete UTF8 identities and exact omissions within the existing byte budget', async () => {
  const names = Array.from({ length: 15 }, (_, n) => `${('龙'.repeat(40) + '/').repeat(5)}图集-${n}.png`);
  const f = await fixture(Object.fromEntries([['index.html', Buffer.from('<canvas>')],
    ...names.map(name => [name, png])]));
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const draw = rendering.sample.drawCalls[0];
    rendering.sample.drawCalls = names.map((name, n) => ({
      ...draw, sequence: n + 1, source: { kind: 'image', localPath: name },
    }));
    rendering.sample.totalCalls = names.length;
    rendering.callsBeforeCapture = names.length;
    f.job.lastObservedState = { phase: '龙'.repeat(9000) };
    await f.seal();
    const result = await playtestReuseObservation(f.job, [], id =>
      f.service.renderingEvidence(f.owner, f.job.id, id));
    const images = result?.runtimeImages; assert(images);
    assert(Buffer.byteLength(JSON.stringify(images), 'utf8') <= RENDERING_PAGE_BYTE_LIMIT);
    assert(images.sources.length > 0 && images.sources.length < 12);
    assert.equal(images.omittedSources, names.length - images.sources.length);
    assert.deepEqual(images.sources.map(s => s.path), names.slice(0, images.sources.length));
    assert.equal(images.checked[0].phase?.length, 80);
  } finally {
    await f.close();
  }
});

test('final rendering reservation stays within eight reads and retains precise named captures first', async () => {
  const f = await fixture();
  try {
    for (let n = 0; n < 12; n++) await f.seal('capture-' + n);
    await f.seal();
    const targets = [2, 8].map((n, index) => {
      const c = f.job.captures!.find(c => c.id === 'capture-' + n)!;
      return { id: 'target-' + n,
        all: Array.from({ length: index + 1 }, () => ({ field: 'phase', op: 'eq' as const, value: 'battle' })),
        evidence: { sourceSha256: f.job.sourceSha256, captureId: c.id,
          captureSha256: c.sha256, observationId: c.observationId },
      };
    });
    f.job.captureTargets = targets as PlaytestJob['captureTargets'];
    const reads: string[] = [];
    const result = await playtestReuseObservation(f.job, [{ path: 'asset name.png', sha256: hash(png) }], id => {
      reads.push(id); return f.service.renderingEvidence(f.owner, f.job.id, id);
    });
    assert.equal(reads.length, 8);
    assert.deepEqual(reads.slice(0, 3), ['final', 'capture-8', 'capture-2']);
    assert.equal(result?.runtimeImages?.sources.length, 1);
    assert.equal(result?.drawings?.assets[0].drawCaptures, 8);
  } finally {
    await f.close();
  }
});

test('resumed playtest points out a full-buffer blend shared by distinct assets in the saved draw window', async () => {
  const f = await fixture({
    'index.html': Buffer.from('<canvas></canvas>'),
    'scene.png': png, 'actor.png': png, 'icon.png': png,
  });
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const base = rendering.sample.drawCalls[0];
    rendering.sample.drawCalls = ['scene.png', 'actor.png', 'icon.png', 'scene.png'].map(
      (localPath, index) => ({
        ...base,
        sequence: index + 1,
        source: { kind: 'image', localPath },
        destRect: localPath === 'scene.png' ? { x: 0, y: 0, width: 400, height: 800 } : base.destRect,
        transform: [1, 0, 0, 1, 0, 0],
        globalAlpha: 1,
        composite: 'screen',
      }),
    );
    rendering.sample.totalCalls = rendering.callsBeforeCapture = 4;
    rendering.sample.compositeOrigins = [{
      canvasId: base.canvasId, mode: 'screen', drawCalls: 4,
      site: { path: 'index.html', line: 1, column: 1 },
    }];
    await f.seal('capture-0');
    const read = (id: string) => f.service.renderingEvidence(f.owner, f.job.id, id);
    const reuse = () => playtestReuseObservation(f.job, [], read);
    const before = await reuse();
    assert.equal(before?.acceptance, false);
    const [{ mode, backdrop, distinctImages, captureId, evidenceSha256, setter }] = before?.wideComposite ?? [];
    assert.equal(captureId, 'capture-0');
    assert.equal(mode, 'screen');
    assert.equal(distinctImages, 3);
    assert.deepEqual(backdrop, { path: 'scene.png', sha256: hash(png), calls: 2 });
    assert.equal(evidenceSha256, f.job.renderingCaptures?.[0].evidenceSha256);
    assert.deepEqual(setter, { path: 'index.html', line: 1, column: 1, sha256: hash('<canvas></canvas>') });
    rendering.sample.drawCalls[0].composite = 'source-over';
    await f.seal('capture-0');
    assert.equal((await reuse())?.wideComposite, undefined);
    rendering.sample.drawCalls[0].composite = 'screen';
    rendering.callsBeforeCapture = 3;
    await f.seal('capture-0');
    assert.equal((await reuse())?.wideComposite, undefined);
    rendering.callsBeforeCapture = 4;
    rendering.sample.compositeOrigins[0].site.line = 999;
    await f.seal('capture-0');
    assert.equal((await reuse())?.wideComposite?.[0].setter, undefined);
  } finally {
    await f.close();
  }
});

test('placement log reports transformed anchors and distinguishes multiple positions from missing evidence', async () => {
  const f = await fixture();
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const first = rendering.sample.drawCalls[0];
    rendering.sample.drawCalls.push(
      { ...first, sequence: 2, pageTimeMs: 99.5, transform: [0, 1, -1, 0, 100, 20] },
      { ...first, sequence: 3, pageTimeMs: 101 },
    );
    rendering.sample.totalCalls = 3;
    rendering.callsBeforeCapture = 2;
    await f.seal('capture-0');
    const options = {
      service: f.service, owner: f.owner, project: f.job.projectId, session: f.job.sessionId!,
      run: f.job.runId!, runs: new Set([f.job.runId!]), token: '', allowed: ['read_playtest_log'],
      authorize: async () => {}, authorizeGodot: async () => {},
    };
    const args = {
      jobId: f.job.id, view: 'asset-placement', assetPath: 'asset name.png',
      captureIds: ['capture-0', 'capture-1'],
    };
    const [tool] = createPlaytestTools(options);
    const output = await tool.execute('placement', args);
    const text = output.content[0];
    assert(text.type === 'text');
    const report = JSON.parse(text.text);
    assert.equal(report.sourceSha256, f.job.sourceSha256);
    assert.equal(report.entityIdentity, 'unverified');
    assert.equal(report.acceptance, false);
    assert.equal(report.samples[0].count, 2);
    assert.equal(report.samples[0].anchorVariants, 2);
    assert.equal(report.samples[0].latest.sequence, 2);
    assert.deepEqual(report.samples[0].latest.anchor, [0.1, 0.05625]);
    assert.deepEqual(report.samples[0].latest.bounds, [0.1, 0.0375, 0.1, 0.0375]);
    assert.equal(report.samples[0].otherAnchors.length, 1);
    assert.equal(report.samples[1].status, 'no-source-bound-capture');
    const [foreign] = createPlaytestTools({ ...options, session: randomUUID() });
    assert.deepEqual((await foreign.execute('placement', args)).details, { failed: true });
  } finally {
    await f.close();
  }
});

test('placement log maps drawn atlas cells to the exact historical manifest and its frame pivots', async () => {
  const rect = (x: number) => ({ x, y: 0, width: 8, height: 16 });
  const manifest = Buffer.from(JSON.stringify({
    version: 1, pipelineVersion: 'game-assets-v1', kind: 'ultimate_video',
    atlases: [{ file: 'atlas.png', sha256: hash(png), width: 16, height: 16 }],
    frames: [0, 8].map((x, index) => ({
      index, name: `phase-${index}`, atlas: 'atlas.png', rect: rect(x), pivot: { x: 4, y: 8 },
    })),
  }));
  const f = await fixture({
    'index.html': Buffer.from('<canvas></canvas>'), 'atlas.png': png, 'manifest.json': manifest,
  });
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const first = rendering.sample.drawCalls[0];
    first.source.localPath = 'atlas.png';
    first.sourceRect = rect(0);
    rendering.sample.drawCalls.push(
      { ...first, sequence: 2, pageTimeMs: 99.5, sourceRect: rect(8) },
      { ...first, sequence: 3, pageTimeMs: 99.9, sourceRect: rect(1) },
      { ...first, sequence: 4, pageTimeMs: 101, sourceRect: rect(8) },
    );
    rendering.sample.totalCalls = 4;
    rendering.callsBeforeCapture = 3;
    await f.seal('capture-0');
    const [tool] = createPlaytestTools({
      service: f.service, owner: f.owner, project: f.job.projectId, session: f.job.sessionId!,
      run: f.job.runId!, runs: new Set([f.job.runId!]), token: '', allowed: ['read_playtest_log'],
      authorize: async () => {}, authorizeGodot: async () => {},
    });
    const args = {
      jobId: f.job.id, view: 'asset-placement', assetPath: 'atlas.png', captureIds: ['capture-0'],
      atlas: { manifestPath: 'manifest.json', manifestSha256: hash(manifest) },
    };
    const output = (await tool.execute('motion', args)).content[0];
    assert(output.type === 'text');
    const report = JSON.parse(output.text);
    assert.equal(report.atlas.assetSha256, hash(png));
    assert.equal(report.acceptance, false);
    assert.equal(report.samples[0].latest.sequence, 2);
    assert.deepEqual(report.samples[0].latest.anchor, [0.135, 0.1075]);
    assert.deepEqual(report.samples[0].atlasSampling, {
      distinctFrames: 2,
      recentFrames: [0, 1].map((index) => ({
        index, name: `phase-${index}`, sequence: index + 1,
        pageTimeMs: 99 + index * 0.5, anchor: [0.135, 0.1075],
      })),
      unmappedDraws: 1,
    });
    const wrong = await tool.execute('wrong', { ...args, atlas: { ...args.atlas, manifestSha256: hash('wrong') } });
    assert.deepEqual(wrong.details, { failed: true });
    await writeFile(join(f.folder, 'project', 'manifest.json'), '{}');
    assert.deepEqual((await tool.execute('tampered', args)).details, { failed: true });
  } finally {
    await f.close();
  }
});

test('layer placement matches authenticated asset bytes to an eligible draw before the saved capture', async () => {
  const f = await fixture();
  try {
    const rendering = f.shot.rendering;
    assert(rendering?.status === 'available');
    const original = rendering.sample.drawCalls[0];
    rendering.sample.totalCalls = 2;
    rendering.sample.drawCalls.push({
      ...original,
      sequence: 2,
      pageTimeMs: 101,
      destRect: { ...original.destRect, x: 300 },
    });
    await f.seal('capture-0');
    const reference = {
      assetId: randomUUID(),
      sha256: hash('reference'),
      referenceId: randomUUID(),
      frameId: 'frame-0',
      seconds: 2,
      crop: null,
      frameSize: { width: 400, height: 800 },
    };
    const at = new Date().toISOString();
    const asset = {
      id: randomUUID(),
      name: 'base.png',
      mime: 'image/png',
      size: 10,
      sha256: hash('base'),
      createdAt: at,
    };
    const job: GenerationJob = {
      id: randomUUID(),
      projectId: f.job.projectId,
      sessionId: f.job.sessionId!,
      requestId: f.job.runId!,
      status: 'completed',
      kind: 'image',
      model: 'fixture',
      name: 'layers',
      createdAt: at,
      updatedAt: at,
      asset,
      sourceReferenceAssetId: reference.assetId,
      sourceReferenceSha256: reference.sha256,
      layers: [
        { zIndex: 0, size: '400x800', asset },
        {
          zIndex: 1,
          size: '16x16',
          boundingBox: { absolute: [10, 20, 40, 60] },
          asset: { ...asset, id: randomUUID(), sha256: hash(png) },
        },
      ],
    };
    const tool = createPerceptionTools({
      references: {} as ReferenceMediaService,
      playtests: f.service,
      owner: f.owner,
      project: f.job.projectId,
      session: f.job.sessionId!,
      run: f.job.runId!,
      token: '',
      runs: new Set([f.job.runId!]),
      allowed: ['inspect_playtest_capture'],
      readReferenceLayerJob: async (id) => {
        assert.equal(id, job.id);
        return { job, reference };
      },
    }).find((t) => t.name === 'inspect_playtest_capture')!;
    const args = {
      playtestId: f.job.id,
      captureKind: 'rendering',
      captureId: 'capture-0',
      referenceLayerJobId: job.id,
    };
    const inspect = async (selection: Record<string, unknown> = args) => {
      const output = await tool.execute('compare', selection);
      const content = output.content[0];
      assert.equal(content.type, 'text');
      return JSON.parse(content.text);
    };
    const result = await inspect();
    assert.equal(result.status, 'available');
    assert.equal(result.captureId, 'capture-0');
    assert.equal(result.sourceSha256, f.job.sourceSha256);
    assert.equal(result.acceptance, false);
    assert.deepEqual(result.matches, [
      {
        zIndex: 1,
        path: 'asset name.png',
        sha256: hash(png),
        canvasId: 'canvas-1',
        sequence: 1,
        expected: [10, 20, 30, 40],
        actual: [24, 46, 60, 80],
        sizeRatio: [2, 2],
        offset: [14, 26],
      },
    ]);
    const recent = [{
      path: 'asset name.png', sha256: hash(png),
      referenceLayer: { job, reference, zIndex: 1 },
    }];
    const loads = {
      sourceSha256: f.job.sourceSha256, coverage: 'observed' as const,
      observedFrom: f.job.startedAt, observedUntil: f.job.startedAt,
      totalRequests: 1, pendingRequests: 0, omittedRequests: 0,
      entries: [{ path: recent[0].path, sha256: recent[0].sha256, bytes: png.length, httpStatus: 200, requests: 1 }],
      mediaWithoutObservedRequest: { count: 0, examples: [] },
    };
    const reuse = (resourceLoads: typeof loads) => playtestReuseObservation(
      { ...f.job, resourceLoads }, recent, (id) => f.service.renderingEvidence(f.owner, f.job.id, id),
    );
    const reused = await reuse(loads);
    assert.deepEqual(reused?.drawings?.assets[0].referencePlacement, {
      captureId: 'capture-0', phase: f.job.captures?.[0].phase,
      referenceId: reference.referenceId, frameId: 'frame-0', seconds: 2,
      expected: [10, 20, 30, 40], actual: [24, 46, 60, 80], sizeRatio: [2, 2], offset: [14, 26],
    });
    assert.equal((await reuse({ ...loads, sourceSha256: hash('other source') }))?.drawings?.assets[0].referencePlacement, undefined);
    const early = f.job.captures![0];
    const earlyRendering = f.job.renderingCaptures![0];
    assert(early.observationId && early.capturedAt);
    const battle = { ...early, id: 'capture-battle', phase: 'battle' };
    const stale = { ...early, id: 'capture-stale', phase: 'victory' };
    const earlyDraw = await f.service.renderingEvidence(f.owner, f.job.id, early.id);
    assert.equal(earlyDraw.status, 'available');
    const stageBound = await playtestReuseObservation({
      ...f.job, resourceLoads: loads, captures: [{ ...early, phase: 'lineup' }, battle, stale],
      renderingCaptures: [earlyRendering, { ...earlyRendering, captureId: battle.id }, { ...earlyRendering, captureId: stale.id }],
    }, [{
      ...recent[0],
      referenceLayer: {
        ...recent[0].referenceLayer,
        stage: { frameId: 'frame-0', stage: 'combat', confidence: 0.95 },
      },
    }], async (id) => ({
      ...earlyDraw,
      captureId: id,
      samplingWindow: id === stale.id ? { ...earlyDraw.samplingWindow, pageTimeBeforeCapture: 220 } : earlyDraw.samplingWindow,
    }));
    assert.equal(stageBound?.drawings?.assets[0].drawCaptures, 3);
    assert.equal(stageBound?.drawings?.assets[0].referencePlacement?.captureId, battle.id);
    assert.equal(stageBound?.drawings?.assets[0].referencePlacement?.referenceStage, 'combat');
    assert.deepEqual(stageBound?.drawings?.assets[0].referenceOrigin, {
      referenceId: reference.referenceId, frameId: 'frame-0', seconds: 2, stage: 'combat',
    });
    assert.deepEqual(stageBound?.drawings?.assets[0].drawnStageSamples, [
      { captureId: early.id, phase: 'lineup', stage: 'lineup', ageMs: 1 },
      { captureId: battle.id, phase: 'battle', stage: 'combat', ageMs: 1 },
    ]);
    const tail = Array.from({ length: 9 }, (_, index) => ({ ...early, id: `capture-${index + 2}` }));
    const earlyEvidence = {
      provenance: 'game-declared-untrusted' as const, observationId: early.observationId,
      observedAt: early.capturedAt, step: 1, sourceSha256: f.job.sourceSha256,
      evidenceRef: 'early-battle.json', evidenceSha256: hash('early'), evidenceBytes: 5,
      captureId: early.id, captureSha256: early.sha256,
    };
    const visited: string[] = [];
    const prioritized = await playtestReuseObservation({
      ...f.job, resourceLoads: loads, captures: [tail[0], early, ...tail.slice(1)],
      renderingCaptures: [earlyRendering, ...tail.map(({ id }) => ({ ...earlyRendering, captureId: id }))],
      captureTargets: [
        { id: 'draft', all: [{ field: 'phase', op: 'eq', value: 'draft' }],
          evidence: { ...earlyEvidence, captureId: tail[0].id } },
        { id: 'early-battle', all: [{ field: 'phase', op: 'eq', value: 'battle' },
          { field: 'wave', op: 'eq', value: 1 }], evidence: earlyEvidence },
      ],
    }, [
      ...Array.from({ length: 4 }, (_, i) => ({ path: `new-${i}.png`, sha256: hash(`new-${i}`) })),
      ...recent,
    ], (id) => {
      visited.push(id);
      return f.service.renderingEvidence(f.owner, f.job.id, id);
    });
    assert.equal(visited[0], early.id);
    assert.equal(prioritized?.drawings?.assets[4].referencePlacement?.captureId, early.id);
    assert.equal((await inspect({ ...args, layerZIndex: 0 })).reason, 'NO_COMPARABLE_LAYER_DRAW');
    assert.equal(
      (await inspect({ ...args, captureId: 'capture-3' })).reason,
      'RENDERING_NOT_RECORDED',
    );
    assert.match((await inspect({ ...args, renderingView: 'assets' })).error, /原片图层位置对照/);
    rendering.callsBeforeCapture = 0;
    await f.seal('capture-1');
    assert.equal(
      (await inspect({ ...args, captureId: 'capture-1' })).reason,
      'PRE_CAPTURE_DRAW_SAMPLE_NOT_RETAINED',
    );
    reference.sha256 = hash('different reference');
    assert.equal((await inspect()).reason, 'NATIVE_REFERENCE_LAYOUT_UNAVAILABLE');
  } finally {
    await f.close();
  }
});

test('real sealed rendering pages expose every asset beyond summary top3 and every draw/canvas, without model calls or evidence mutation', async () => {
  const f = await populated();
  try {
    const before = f.store.db
        .prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id')
        .all(),
      archive = await readFile(join(f.directory, f.job.renderingCaptures![0].evidenceRef));
    const summary = await f.execute({});
    assert.equal(summary.page.renderingView, undefined);
    assert.equal(summary.page.drawCalls, undefined);
    assert.equal(summary.page.canvases, undefined);
    assert.equal(summary.page.summary.assets.length, 3);
    const assets = await pages(f, 'assets');
    assert.equal(assets.rows.length, 12);
    assert(assets.count > 1);
    assert.deepEqual(assets.rows.map((r) => r.source.path).sort(), f.names);
    assert(assets.rows.every((r) => r.source.sha256 === hash(png)));
    const repeated = assets.rows.find((r) => r.source.path === f.names[1]);
    assert.equal(repeated.drawCalls, 2);
    assert.equal(repeated.representative.sequence, 13);
    assert.deepEqual(repeated.representative.destRect, f.calls[12].destRect);
    const draws = await pages(f, 'draws');
    assert.equal(draws.rows.length, 13);
    assert.deepEqual(
      draws.rows.map((r) => r.sequence),
      f.calls.map((r) => r.sequence),
    );
    assert.deepEqual(draws.rows[12].transform, f.calls[12].transform);
    assert.equal(draws.rows[12].globalAlpha, 0.5);
    assert.equal(draws.rows[12].composite, 'source-over');
    const canvases = await pages(f, 'canvases');
    assert.equal(canvases.rows.length, 8);
    assert.equal(canvases.rows.at(-1).canvasId, 'canvas-8');
    assert.equal(canvases.rows[0].cropRatio, 0.5);
    assert.equal(draws.page.samplingWindow.presentedFrameIdentity, 'unknown');
    assert.equal(draws.page.sampleTruncated, true);
    assert.match(draws.page.coverage, /Unobserved is not unused/);
    assert.deepEqual(
      f.store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
      before,
    );
    assert.deepEqual(
      await readFile(join(f.directory, f.job.renderingCaptures![0].evidenceRef)),
      archive,
    );
    assert.equal(f.callsToModel(), 0);
  } finally {
    await f.close();
  }
});

test('bounded draw pages and resumed image context preserve original consumer SHA and source coordinates', async () => {
  const code = '<canvas></canvas>\n/* original frozen consumer source */\n';
  const f = await fixture({ 'index.html': Buffer.from(code), 'asset name.png': png });
  try {
    if (f.shot.rendering?.status !== 'available') throw Error('fixture');
    const sample = f.shot.rendering.sample, first = sample.drawCalls[0];
    sample.drawCalls = Array.from({ length: 128 }, (_, i) => ({
      ...first, sequence: i + 1,
      ...(i >= 112 ? { site: { path: 'index.html', line: 2, column: i - 111 } } : {}),
    }));
    sample.totalCalls = 128; f.shot.rendering.callsBeforeCapture = 128;
    await f.seal();
    const evidence = await f.service.renderingEvidence(f.owner, f.job.id);
    if (evidence.status !== 'available') throw Error('fixture');
    let offset = 0, snapshot: string | undefined, rows: any[] = [];
    do {
      const result = playtestRenderingPage(f.job, evidence, { renderingView: 'draws',
        offset, limit: 32, ...(snapshot ? { renderingSnapshot: snapshot } : {}) });
      assert(Buffer.byteLength(result.text) <= RENDERING_PAGE_BYTE_LIMIT);
      const page = JSON.parse(result.text);
      rows.push(...page.rows);
      if (!page.nextCursor) break;
      offset = page.nextCursor.offset; snapshot = page.nextCursor.renderingSnapshot;
    } while (true);
    assert.equal(rows.length, 128);
    assert(rows.slice(0, 112).every(row => !row.script));
    assert.deepEqual(rows.slice(-16).map(row => row.script), Array.from({ length: 16 }, (_, i) => ({
      path: 'index.html', sha256: hash(code), line: 2, column: i + 1,
    })));
    const assets = JSON.parse(playtestRenderingPage(f.job, evidence, { renderingView: 'assets' }).text);
    assert.deepEqual((assets.rows[0] as any).representative.script, rows[127].script);
    const resumed = await playtestReuseObservation(f.job, [],
      () => f.service.renderingEvidence(f.owner, f.job.id));
    assert.deepEqual(resumed?.runtimeImages?.sources[0].example.script, rows[112].script);
    assert.equal(resumed?.runtimeImages?.sources[0].example.sequence, 113);
    assert(Buffer.byteLength(JSON.stringify(resumed?.runtimeImages)) <= RENDERING_PAGE_BYTE_LIMIT);
    assert.equal(resumed?.acceptance, false);
  } finally { await f.close(); }
});

test('asset filtering, stable cursor, exact terminal/empty pages and immutable source/frame/view bindings are enforced', async () => {
  const f = await populated();
  try {
    const first = await f.execute({ renderingView: 'draws', assetPath: f.names[1], limit: 1 });
    assert.equal(first.page.total, 2);
    assert.equal(first.page.rows[0].sequence, 2);
    const next = await f.execute({
      renderingView: 'draws',
      assetPath: f.names[1],
      limit: 1,
      ...first.page.nextCursor,
    });
    assert.equal(next.page.rows[0].sequence, 13);
    assert.equal(next.page.complete, true);
    assert.equal(next.page.nextCursor, null);
    const end = await f.execute({
      renderingView: 'draws',
      assetPath: f.names[1],
      offset: 2,
      renderingSnapshot: first.page.snapshot,
    });
    assert.equal(end.page.returned, 0);
    assert.equal(end.page.complete, true);
    const empty = await f.execute({
      renderingView: 'assets',
      assetPath: 'not-in-retained-sample.png',
    });
    assert.equal(empty.page.total, 0);
    assert.equal(empty.page.complete, true);
    assert.deepEqual(empty.page.rows, []);
    assert.equal(empty.page.unused, undefined);
    for (const bad of [
      { renderingView: 'draws', offset: 1 },
      { renderingView: 'draws', offset: -1 },
      { renderingView: 'draws', offset: 0.5 },
      { renderingView: 'draws', limit: 0 },
      { renderingView: 'draws', limit: 33 },
      { renderingView: 'draws', offset: 14, renderingSnapshot: first.page.snapshot },
      { renderingView: 'assets', assetPath: '../private' },
      { renderingView: 'canvases', assetPath: f.names[0] },
      { renderingView: 'summary', offset: 0 },
      { captureKind: 'image', renderingView: 'assets' },
      { captureKind: 'audio', offset: 0 },
      { renderingView: 'assets', assetPath: f.names[1], renderingSnapshot: first.page.snapshot },
      { renderingView: 'draws', assetPath: f.names[0], renderingSnapshot: first.page.snapshot },
    ]) {
      const result = await f.execute(bad);
      assert.equal(result.details.failed, true, JSON.stringify(bad));
      assert.equal(preserveRenderingPageText(result.text, result.details), undefined);
    }
    await f.seal('capture-5');
    const crossFrame = await f.execute({
      renderingView: 'draws',
      assetPath: f.names[1],
      captureId: 'capture-5',
      renderingSnapshot: first.page.snapshot,
    });
    assert.equal(crossFrame.details.failed, true);
    assert.equal(preserveRenderingPageText(crossFrame.text, crossFrame.details), undefined);
    assert.equal(f.callsToModel(), 0);
  } finally {
    await f.close();
  }
});

test('encoded UTF8 budget retains complete rows across pages; overlarge indivisible rows are explicit unavailable without a looping cursor', async () => {
  const path = Array.from({ length: 4 }, () => '角'.repeat(45)).join('/') + '/角色.png',
    f = await fixture({ 'index.html': Buffer.from('<canvas></canvas>'), [path]: png });
  try {
    if (f.shot.rendering?.status !== 'available') throw Error('fixture');
    const base = f.shot.rendering.sample.drawCalls[0];
    f.shot.rendering.sample.drawCalls = Array.from({ length: 6 }, (_, i) => ({
      ...base,
      sequence: i + 1,
      pageTimeMs: 100,
      source: { kind: 'image' as const, localPath: path },
    }));
    f.shot.rendering.sample.totalCalls = 6;
    await f.seal();
    const evidence = await f.service.renderingEvidence(f.owner, f.job.id);
    assert.equal(evidence.status, 'available');
    if (evidence.status !== 'available') throw Error('fixture');
    let offset = 0,
      snapshot: string | undefined,
      count = 0;
    while (true) {
      const r = playtestRenderingPage(f.job, evidence, {
          renderingView: 'draws',
          offset,
          limit: 32,
          ...(snapshot ? { renderingSnapshot: snapshot } : {}),
        }),
        p = JSON.parse(r.text);
      assert.equal(p.status, 'available', r.text);
      assert(Buffer.byteLength(r.text) <= RENDERING_PAGE_BYTE_LIMIT);
      assert(p.rows.length > 0);
      assert(p.rows.every((row: any) => row.source.path === path));
      count += p.rows.length;
      if (p.complete) break;
      assert(p.nextCursor.offset > offset);
      offset = p.nextCursor.offset;
      snapshot = p.nextCursor.renderingSnapshot;
    }
    assert.equal(count, 6);
    // This deliberately invalid host projection cannot fit a row. No text is
    // cut into invalid JSON and no cursor can silently skip/stall that row.
    const oversized = structuredClone(evidence);
    oversized.drawCalls[0].composite = 'x'.repeat(10000);
    const rejected = playtestRenderingPage(f.job, oversized, { renderingView: 'draws' }),
      p = JSON.parse(rejected.text);
    assert.equal(p.status, 'unavailable');
    assert.equal(p.reason, 'RENDERING_ROW_EXCEEDS_PAGE_BYTE_BUDGET');
    assert.equal(p.nextCursor, null);
    assert.equal(p.complete, false);
    assert.equal(preserveRenderingPageText(rejected.text, rejected.details), undefined);
  } finally {
    await f.close();
  }
});

for (const mode of [
  'foreign-owner',
  'foreign-project',
  'foreign-session',
  'archive-tampered',
  'pixels-tampered',
  'resource-tampered',
  'job-scope-tampered',
] as const)
  test('new rendering pages retain original service validation for ' + mode, async () => {
    const f = await populated();
    try {
      const scope =
        mode === 'foreign-owner'
          ? { owner: randomUUID() }
          : mode === 'foreign-project'
            ? { project: randomUUID() }
            : mode === 'foreign-session'
              ? { session: randomUUID() }
              : undefined;
      if (mode === 'archive-tampered') {
        const file = join(f.directory, f.job.renderingCaptures![0].evidenceRef);
        await writeFile(file, Buffer.concat([await readFile(file), Buffer.from(' ')]));
      } else if (mode === 'pixels-tampered')
        await writeFile(join(f.directory, 'screenshot.png'), Buffer.from('different pixels'));
      else if (mode === 'resource-tampered')
        await writeFile(join(f.folder, 'project', f.names[7]), Buffer.from('different asset'));
      else if (mode === 'job-scope-tampered') {
        f.job.sourceSha256 = hash('foreign source');
        f.save();
      }
      const result = await f.execute({ renderingView: 'assets' }, scope);
      assert.equal(result.details.failed, true, result.text);
      assert.equal(preserveRenderingPageText(result.text, result.details), undefined);
      assert.equal(f.callsToModel(), 0);
    } finally {
      await f.close();
    }
  });

test('exact context preservation rejects wrong hashes, source snapshots, marker ranges, forged acceptance and unrelated image/audio', async () => {
  const f = await populated();
  try {
    const original = await f.execute({ renderingView: 'assets' });
    assert.equal(preserveRenderingPageText(original.text, original.details), original.text);
    assert.equal(preserveRenderingPageText(original.text + ' ', original.details), undefined);
    assert.equal(
      preserveRenderingPageText(original.text, {
        renderingPage: { ...(original.details.renderingPage as object), end: 128 },
      }),
      undefined,
    );
    for (const patch of [
      { acceptance: true },
      { captureKind: 'image' },
      { renderingView: 'unknown' },
      { coverage: 'unused assets' },
      { snapshot: hash('fake snapshot') },
      { sourceSha256: hash('different source') },
      { returned: 31 },
      { nextCursor: { offset: 0, renderingSnapshot: original.page.snapshot } },
    ]) {
      const p = { ...original.page, ...patch },
        text = JSON.stringify(p),
        details = {
          renderingPage: {
            ...(original.details.renderingPage as object),
            sha256: hash(text),
            bytes: Buffer.byteLength(text),
          },
        };
      assert.equal(preserveRenderingPageText(text, details), undefined, JSON.stringify(patch));
    }
    const summary = await f.execute({});
    assert.equal(preserveRenderingPageText(summary.text, summary.details), undefined);
    f.job.renderingCaptures = [];
    f.save();
    const unavailable = await f.execute({ renderingView: 'draws' });
    assert.equal(unavailable.page.status, 'unavailable');
    assert.equal(unavailable.details.failed, undefined);
    assert.equal(preserveRenderingPageText(unavailable.text, unavailable.details), undefined);
    assert.equal(f.callsToModel(), 0);
  } finally {
    await f.close();
  }
});

function assistant(call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'isolated-fixture',
    model: 'unbilled',
    timestamp: Date.now(),
    content: [call],
    stopReason: 'toolUse',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

test('actual ToolContextArchive preserves complete rendering page bytes and cursors through result/normalize, while forged markers and unrelated tools get no exact-page privilege', async () => {
  const f = await populated();
  try {
    const args = {
        playtestId: f.job.id,
        captureKind: 'rendering',
        renderingView: 'assets',
        limit: 2,
      },
      output = await f.execute(args),
      archive = new ToolContextArchive(f.store),
      scope = {
        ownerId: f.owner,
        projectId: f.job.projectId,
        sessionId: f.job.sessionId!,
        runId: f.job.runId!,
      },
      call: ToolCall = {
        type: 'toolCall',
        id: randomUUID(),
        name: 'inspect_playtest_capture',
        arguments: args,
      },
      result = { content: [{ type: 'text' as const, text: output.text }], details: output.details },
      detail = archive.save(scope, call, result, false, new Date().toISOString());
    assert.equal(detail.exactPage, true);
    assert.equal(detail.summary, output.text);
    const payload = f.store.get<{ text: string }>('tool-payload', detail.id, f.owner)!;
    assert.equal(hash(payload.text), detail.sha256);
    assert.equal(JSON.parse(payload.text).result.content[0].text, output.text);
    const wrapped = archive.result(detail),
      normalized = archive.normalize(
        [
          {
            role: 'user',
            content: 'Inspect only the already attested rendering sample.',
            timestamp: Date.now(),
          },
          assistant(call),
          {
            role: 'toolResult',
            toolCallId: call.id,
            toolName: call.name,
            content: wrapped.content,
            details: wrapped.details,
            isError: false,
            timestamp: Date.now(),
          },
        ],
        scope,
        new Set([scope.runId]),
      );
    const wire = normalized
      .filter((m) => m.role === 'toolResult')
      .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text))
      .join('\n');
    assert(wire.includes(output.text));
    assert(wire.includes(JSON.stringify(output.page.nextCursor)));
    assert.equal(
      f.store.get<{ text: string }>('tool-payload', detail.id, f.owner)?.text,
      payload.text,
    );
    for (const variant of [
      { name: 'inspect_playtest_capture', args, text: output.text + ' ', details: output.details },
      {
        name: 'inspect_playtest_capture',
        args,
        text: output.text,
        details: {
          renderingPage: { ...(output.details.renderingPage as object), sha256: hash('wrong') },
        },
      },
      { name: 'unrelated_read', args, text: output.text, details: output.details },
      {
        name: 'inspect_playtest_capture',
        args: { ...args, captureKind: 'image' },
        text: output.text,
        details: output.details,
      },
      {
        name: 'inspect_playtest_capture',
        args: { ...args, captureKind: 'audio' },
        text: output.text,
        details: output.details,
      },
    ]) {
      const rejected = archive.save(
        scope,
        { id: randomUUID(), name: variant.name, arguments: variant.args },
        { content: [{ type: 'text', text: variant.text }], details: variant.details },
        false,
        new Date().toISOString(),
      );
      assert.notEqual(rejected.exactPage, true, variant.name + '/' + variant.args.captureKind);
    }
    assert.equal(f.callsToModel(), 0);
  } finally {
    await f.close();
  }
});

test('same-source rendering pages survive a real archived Main handoff; foreign jobs, receipt drift, wrong args and stale source are excluded without granting progress or acceptance', async () => {
  const f = await populated();
  try {
    const goalId = randomUUID(),
      currentRunId = randomUUID(),
      previousId = randomUUID(),
      at = new Date().toISOString(),
      scope = {
        ownerId: f.owner,
        projectId: f.job.projectId,
        sessionId: f.job.sessionId!,
        runId: currentRunId,
      },
      goal = {
        id: goalId,
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        currentRunId,
        contractHash: hash('canonical Goal fixture'),
      } as AgentGoal,
      previous: Run = {
        id: previousId,
        goalId,
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        mode: 'ark',
        workMode: 'goal',
        status: 'completed',
        prompt: 'Read existing saved rendering',
        text: 'Original Main source facts only.',
        startedAt: at,
        endedAt: at,
      },
      producing: Run = { ...previous, id: f.job.runId! },
      recentMain: ChatMessage[] = [
        {
          id: randomUUID(),
          role: 'assistant',
          text: previous.text,
          runId: previousId,
          at,
          mode: 'ark',
        },
      ],
      source = f.store.get<{ snapshot: EngineSnapshot }>(
        'game-preview',
        f.job.previewId!,
        f.owner,
      )!.snapshot;
    f.store.put('run', f.owner, previous);
    f.store.put('run', f.owner, producing);
    const archive = new ToolContextArchive(f.store),
      args = { playtestId: f.job.id, captureKind: 'rendering', renderingView: 'assets', limit: 2 },
      first = await f.execute(args),
      secondArgs = { ...args, ...first.page.nextCursor },
      second = await f.execute(secondArgs),
      details = [
        archive.save(
          { ...scope, runId: previousId },
          { id: randomUUID(), name: 'inspect_playtest_capture', arguments: args },
          { content: [{ type: 'text', text: first.text }], details: first.details },
          false,
          at,
        ),
        archive.save(
          { ...scope, runId: previousId },
          { id: randomUUID(), name: 'inspect_playtest_capture', arguments: secondArgs },
          { content: [{ type: 'text', text: second.text }], details: second.details },
          false,
          at,
        ),
      ];
    const read = (current = source) =>
      goalWorkingSet({ store: f.store, scope, goal, source: current, recentMain });
    const carried = read();
    assert.equal(carried.entries.length, 2);
    assert.equal(carried.grantsAcceptance, false);
    assert.equal(carried.grantsProgress, false);
    assert.equal(carried.referenceOnly, true);
    assert.deepEqual(carried.entries.map((e) => (e.page as any).offset).sort(), [0, 2]);
    for (const e of carried.entries) {
      const page = e.page as any;
      assert.equal(page.evidenceSha256, first.page.evidenceSha256);
      assert.equal(e.referenceOnly, true);
      assert.equal(e.grantsProgress, false);
      assert.equal(e.grantsAcceptance, false);
      assert.equal(page.snapshot, first.page.snapshot);
    }
    const files = structuredClone(source.files);
    files[0].sha256 = hash('different current source');
    assert.equal(read({ ...source, files, sha256: hash(JSON.stringify(files)) }).entries.length, 0);
    const originalJob = f.store.get<PlaytestJob>('playtest', f.job.id, f.owner)!;
    f.store.put('run', f.owner, { ...producing, goalId: randomUUID() });
    assert.equal(read().entries.length, 0);
    f.store.put('run', f.owner, producing);
    f.store.put('playtest', f.owner, { ...originalJob, sessionId: randomUUID() });
    assert.equal(read().entries.length, 0);
    f.store.put('playtest', f.owner, originalJob);
    const wrongReceipt = structuredClone(originalJob);
    wrongReceipt.renderingCaptures![0].evidenceSha256 = hash('substituted receipt');
    f.store.put('playtest', f.owner, wrongReceipt);
    assert.equal(read().entries.length, 0);
    f.store.put('playtest', f.owner, originalJob);
    const originals = details.map((d) => ({
      detail: d,
      payload: f.store.get<{ id: string; text: string }>('tool-payload', d.id, f.owner)!,
    }));
    for (const bad of ['view', 'offset', 'cursor', 'missing-cursor', 'captureKind'] as const) {
      for (const { detail, payload } of originals) {
        const value = JSON.parse(payload.text);
        if (bad === 'view') value.arguments.renderingView = 'draws';
        else if (bad === 'offset') value.arguments.offset = 128;
        else if (bad === 'cursor') value.arguments.renderingSnapshot = hash('wrong cursor');
        else if (bad === 'missing-cursor') delete value.arguments.renderingSnapshot;
        else value.arguments.captureKind = 'image';
        const text = JSON.stringify(value);
        f.store.put('tool-payload', f.owner, { ...payload, text });
        f.store.put('tool-detail', f.owner, {
          ...detail,
          sha256: hash(text),
          payloadChars: text.length,
        });
      }
      const expected = bad === 'missing-cursor' ? 1 : 0;
      assert.equal(
        read().entries.length,
        expected,
        bad + ' must not borrow a real page for different arguments',
      );
      for (const { detail, payload } of originals) {
        f.store.put('tool-payload', f.owner, payload);
        f.store.put('tool-detail', f.owner, detail);
      }
    }
    assert.equal(read().entries.length, 2);
    assert.equal(f.callsToModel(), 0);
  } finally {
    await f.close();
  }
});
