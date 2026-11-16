import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Asset, GenerationJob, Run, Session } from '../packages/shared/types.ts';
import type { ReferenceMedia, PerceptionJob } from '../packages/shared/perception.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GameAssetSlots, createGameAssetSlotTools } from '../apps/agent/game-asset-slots.ts';
import { ConversationAttachmentService } from '../apps/agent/conversation-attachments.ts';
import { attachmentLayerComparison, attachmentLayerReferenceCrop } from '../apps/agent/attachment-layer-comparison.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { readCurrentGameLayerCandidates } from '../apps/agent/game-asset-fidelity.ts';
import { prepareGameLayerInvestigationWork } from '../apps/agent/game-layer-work.ts';
import { gameLayerReviewPageContext, readGameLayerReviewPage, type GameLayerReviewPage,
  type GameLayerReviewPageQuery } from '../apps/agent/game-layer-review-page.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { SUBAGENT_ATTEMPT_KIND, recoveryDigest } from '../apps/agent/subagent-recovery.ts';
import { readReferenceFrameOrigin, type ReferenceDerivedAssetGrant } from '../apps/agent/reference-frame-tools.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => sha(JSON.stringify(value));
const at = '2026-11-11T04:20:00.000Z';
async function fixture(t: TestContext, count = 12) {
  const directory = await mkdtemp(join(tmpdir(), 'lm-layer-review-page-'));
  const store = new Store(join(directory, 'test.sqlite'));
  const executor = new IsolatedExecutor(directory);
  t.after(async () => { await executor.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  assert((await executor.ready()).available, 'test must use the real isolated file worker');
  const ownerId = randomUUID(), sessionId = randomUUID(), runId = randomUUID(), goalId = randomUUID();
  const projects = new ProjectService(store, directory);
  const project = await projects.create(ownerId, { name: 'Synthetic layer discovery', engine: 'Web', description: '' });
  const reference: ReferenceMedia = {
    id: randomUUID(), projectId: project.id, name: 'Synthetic original', kind: 'video', mime: 'video/mp4',
    sha256: sha('synthetic original recording'), bytes: 1000, status: 'ready', createdAt: at, audios: [],
    frames: [{ id: 'frame-1', sha256: sha('original frame'), seconds: 1, bytes: 100 }],
  } as ReferenceMedia;
  const grantManifest = {
    version: 'reference-frame-png-v1', referenceId: reference.id, sourceSha256: reference.sha256,
    frameId: 'frame-1', frameSha256: reference.frames[0].sha256, seconds: 1,
    sourceFrameDimensions: { width: 64, height: 64 }, crop: null,
    outputSha256: sha('original exported frame'), outputBytes: 100, width: 64, height: 64,
    ffmpegSha256: sha('fixture decoder'),
  };
  const referenceAssetId = randomUUID();
  store.put('reference-media', ownerId, reference);
  store.put('reference-derived-asset-grant', ownerId, {
    id: referenceAssetId, ownerId, projectId: project.id, sessionId, runId, scope: 'model-reference-only',
    manifest: grantManifest, manifestSha256: digest(grantManifest), createdAt: at,
  });
  const session = store.put<Session>('session', ownerId, {
    id: sessionId, projectId: project.id, title: 'Unpaid fixture', status: 'running', activeRunId: runId,
    messages: [], transcript: [], createdAt: at, updatedAt: at,
  });
  const goal = store.put<AgentGoal>('agent-goal', ownerId, {
    id: goalId, projectId: project.id, sessionId, contractHash: sha('synthetic goal contract'),
    currentRunId: runId, objective: 'Inspect all original layer observations; no game acceptance',
    provider: 'ark', evidencePolicy: 'playtest', status: 'active', revision: 1, maxRounds: 0,
    rounds: 1, noProgressRounds: 0, createdAt: at, updatedAt: at, evidence: [],
  });
  const run = store.put<Run>('run', ownerId, {
    id: runId, projectId: project.id, sessionId, goalId, mode: 'ark', status: 'running',
    prompt: goal.objective, text: '', startedAt: at, referenceIds: [reference.id],
  });
  await mkdir(join(project.root, 'assets'));
  const assets: Asset[] = [];
  for (let index = 0; index < count; index++) {
    const png = encodePng({ width: 2, height: 2,
      data: new Uint8Array([index + 1, 40, 50, 255, 0, 0, 0, 0, 40, 90, 70, 255, 20, 20, 150, 255]) });
    const asset = { id: randomUUID(), mime: 'image/png', name: 'fixture-' + index,
      size: png.length, sha256: sha(png), createdAt: at };
    assets.push(asset);
    await writeFile(join(project.root, 'assets/' + index + '.png'), png);
    if (index === 0) await writeFile(join(project.root, 'assets/consumer-alias.png'), png);
  }
  const base = { ...assets[0], id: randomUUID(), sha256: sha('unimported base') };
  const prompt = 'Decompose the synthetic source into independent observed layers.';
  const callId = randomUUID();
  const job: GenerationJob = {
    id: randomUUID(), projectId: project.id, sessionId, requestId: runId + ':' + callId,
    kind: 'image', status: 'completed', name: 'Unpaid synthetic layer fixture', model: 'no-real-provider',
    createdAt: at, updatedAt: at, promptSha256: sha(prompt), asset: base,
    sourceReferenceAssetId: referenceAssetId, sourceReferenceSha256: grantManifest.outputSha256,
    layers: [{ zIndex: 0, size: '64x64', asset: base }, ...assets.map((asset, index) => ({
      zIndex: index + 1, size: '2x2', boundingBox: { absolute: [10, 10, 20, 20] as [number, number, number, number] },
      asset,
    }))],
  };
  const archive = new ToolContextArchive(store);
  const producer = archive.save({ ownerId, projectId: project.id, sessionId, runId },
    { id: callId, name: 'decompose_reference_image', arguments: { prompt } },
    { content: [{ type: 'text', text: JSON.stringify({ jobId: job.id, status: 'created' }) }], details: {} }, false, at);
  const native = new Map<string, PerceptionJob>();
  const intents: any[] = [];
  for (const asset of assets) {
    const layerComparison = attachmentLayerComparison(job, asset.id, referenceAssetId)!;
    assert(layerComparison);
    const sampledFrames = [
      { id: 'reference-attachment-' + referenceAssetId, sha256: sha('crop sample'), bytes: 100, seconds: 0 },
      { id: 'actual-attachment-' + asset.id, sha256: sha('actual sample ' + asset.id), bytes: 50, seconds: 0 },
    ];
    const intent = {
      id: sha('fixture intent ' + asset.id), ownerId, projectId: project.id, sessionId, runId,
      purpose: 'vision', assetId: asset.id, sourceSha256: asset.sha256, referenceAssetId,
      referenceSha256: grantManifest.outputSha256, layerComparison,
      layerReferenceCrop: attachmentLayerReferenceCrop(layerComparison, grantManifest),
      layerReferenceMapping: 'aspect-matched-scale', question: 'Original independent observation',
      state: 'submitted', createdAt: at, jobId: randomUUID(), sampledFrames,
      requestId: '',
    };
    intent.requestId = 'attachment:' + intent.id;
    store.put('attachment-perception-intent', ownerId, intent);
    intents.push(intent);
    native.set(intent.jobId, {
      id: intent.jobId, projectId: project.id, sessionId, runId, requestId: intent.requestId,
      purpose: 'vision', model: 'local-unpaid-fixture-only', status: 'completed',
      sourceVersion: asset.sha256, referenceVersion: grantManifest.outputSha256,
      inputManifest: sampledFrames.map((sample) => ({ ...sample, kind: 'image' })),
      outputSha256: sha('original output ' + asset.id), result: { summary: 'Visible observed shape. Occluded body remains unknown.' },
      createdAt: at, updatedAt: at,
    } as PerceptionJob);
  }
  const requests: { method: string; path: string }[] = [];
  let onGet: (() => void) | undefined;
  const api = createServer((request, response) => {
    requests.push({ method: request.method!, path: request.url! });
    const value = native.get(request.url!.replace('/api/perception/', ''));
    onGet?.();
    if (request.method !== 'GET' || !value) response.writeHead(409).end('Fixture forbids submission/recovery');
    else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(async () => { api.closeAllConnections(); await new Promise<void>((resolve) => api.close(() => resolve())); });
  const service = new ConversationAttachmentService({ store, dataDir: directory, executor,
    apiUrl: `http://127.0.0.1:${(api.address() as { port: number }).port}` });
  const jobs = [job], runIds = new Set([runId]);
  const context = async () => ({
    store, ownerId, projectId: project.id, sessionId, runId, goalId, contractHash: goal.contractHash!,
    jobs, runIds, referenceSources: [{ id: reference.id, sha256: reference.sha256 }],
    source: await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {}),
    contractText: await executor.file<string>(project.root, false, 'read_file',
      { path: 'docs/game-contract.json' }).catch(() => undefined),
  });
  const setContract = async (slots: unknown, alias = false) => {
    await mkdir(join(project.root, 'docs'), { recursive: true });
    await writeFile(join(project.root, 'docs/game-contract.json'),
      JSON.stringify(alias ? { assetSlots: slots } : { assets: { slots } }));
  };
  const read = (query: GameLayerReviewPageQuery = {}) =>
    readGameLayerReviewPage({ currentContext: context, service, token: 'local-unpaid-fixture-only', query });
  const records = () => JSON.stringify(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all());
  return { directory, store, executor, projects, project, ownerId, session, goal, run, reference, referenceAssetId,
    assets, job, jobs, producer, archive, native, intents, service, requests, runIds, context, read, records,
    setContract, onGet: (work: () => void) => { onGet = work; },
  };
}

test('consumer alias reads retain exact original frame and current declarations without guessing identity', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 2);
  await f.setContract([
    { slot: 'body.idle', path: 'assets/0.png', use: 'Full standing body in lineup', required: true },
    { slot: 'portrait.card', path: 'assets/card.png', runtimePaths: ['assets/consumer-alias.png'],
      use: 'Portrait card in combat', required: false },
    { slot: 'similar_name', path: 'assets/consumer-alias-other.png', use: 'Wrong path' },
  ], true);
  const before = f.records(), source = (await f.context()).source.sha256;
  const page = await f.read({ assetPath: 'assets/consumer-alias.png' });
  assert.equal(page.declarations?.status, 'observed');
  assert.equal(page.declarations?.contract?.sha256,
    (await f.context()).source.files.find((file) => file.path === 'docs/game-contract.json')?.sha256);
  const [item] = page.items;
  assert.deepEqual(item.origin, readReferenceFrameOrigin(f.store, f.ownerId, f.project.id,
    new Set([f.reference.id]), f.referenceAssetId));
  assert.equal(item.origin?.sourceSha256, f.reference.sha256);
  assert.equal(item.origin?.frameSha256, f.reference.frames[0].sha256);
  assert.equal(item.origin?.sampledSeconds, 1);
  assert.equal(item.origin?.resolution, 'sample');
  assert.equal(item.origin?.decodedSeconds, undefined);
  assert.deepEqual(item.origin?.frameSelection, { referenceId: f.reference.id, frameId: 'frame-1' });
  assert.deepEqual(item.declaredSlots, [{
    slot: 'portrait.card', path: 'assets/card.png', matchedPath: 'assets/consumer-alias.png',
    mapping: 'explicit-runtime-path', useExcerpt: 'Portrait card in combat',
    requirement: 'optional', fit: 'not-verified',
  }]);
  assert.equal(item.intendedGameUse, 'not-verified');
  assert.equal(item.origin?.stageFit, 'not-verified');
  assert.equal(item.runtimeDisplayed, 'unknown');
  const body = await f.read({ assetPath: 'assets/0.png' });
  assert.equal(body.items[0].declaredSlots[0].slot, 'body.idle');
  assert.equal(body.items[0].declaredSlots[0].mapping, 'declared-path');
  const other = await f.read({ assetPath: 'assets/1.png' });
  assert.deepEqual(other.items[0].declaredSlots, []);
  assert.equal(f.records(), before);
  assert.equal((await f.context()).source.sha256, source);
  assert(f.requests.every((request) => request.method === 'GET'));
});

test('native decoded time and crop lineage changes invalidate continuation and in-flight original observations', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 3);
  const grant = f.store.get<ReferenceDerivedAssetGrant>('reference-derived-asset-grant',
    f.referenceAssetId, f.ownerId)!;
  const manifest = {
    ...grant.manifest, version: 'reference-frame-png-v2' as const, resolution: 'native' as const,
    encoding: 'native-video-frame-rgba-png' as const,
    sampleFrameDimensions: { width: 64, height: 64 },
    nativeFrame: { requestedSeconds: 1, observedSeconds: 1.025, width: 64, height: 64,
      decodedPngSha256: sha('synthetic decoded frame'), sourceVideoSha256: f.reference.sha256 },
  };
  const replace = (observedSeconds: number, crop: typeof manifest.crop = null) => {
    const current = { ...manifest, crop, nativeFrame: { ...manifest.nativeFrame, observedSeconds } };
    f.store.put('reference-derived-asset-grant', f.ownerId,
      { ...grant, manifest: current, manifestSha256: digest(current) });
  };
  replace(1.025);
  const first = await f.read();
  assert.equal(first.items[0].origin?.decodedSeconds, 1.025);
  const originalSnapshot = first.snapshot;
  replace(1.05);
  const { view: _view, ...next } = first.next!.parameters;
  assert.equal((await f.read(next)).reason, 'layer_snapshot_changed');
  assert.equal(f.requests.length, 1);
  const fresh = await f.read();
  assert.notEqual(fresh.snapshot, originalSnapshot);
  assert.equal(fresh.items[0].origin?.decodedSeconds, 1.05);
  f.onGet(() => replace(1.075, { x: 1, y: 1, width: 60, height: 60 }));
  const raced = await f.read();
  assert.equal(raced.status, 'unavailable');
  assert.equal(raced.reason, 'layer_snapshot_changed_during_read');
  assert.deepEqual(raced.items, []);
  assert(f.requests.every((request) => request.method === 'GET'));
});

test('unavailable or forged contract bytes do not become declarations; many exact mappings retain omissions', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 1);
  assert.equal((await f.read()).declarations?.reason, 'contract_missing');
  await f.setContract(Array.from({ length: 5 }, (_, n) => ({
    slot: 'target_' + n, path: 'assets/0.png', use: 'Observed declaration ' + n,
  })));
  const page = await f.read({ assetPath: 'assets/0.png' });
  assert.equal(page.items[0].declaredSlots.length, 2);
  assert.equal(page.items[0].omittedDeclaredSlots, 3);
  assert(page.items[0].declaredSlots.every((slot) => slot.fit === 'not-verified'));
  const forged = await readGameLayerReviewPage({
    currentContext: async () => ({ ...await f.context(), contractText: '{"assets":{"slots":[]}}' }),
    service: f.service, token: 'local-unpaid-fixture-only', query: { assetPath: 'assets/0.png' },
  });
  assert.equal(forged.declarations?.status, 'unavailable');
  assert.equal(forged.declarations?.reason, 'contract_bytes_unavailable');
  assert.deepEqual(forged.items[0].declaredSlots, []);
  await f.setContract([{ slot: 'secret', path: '../hidden.png' }]);
  assert.equal((await f.read()).declarations?.reason, 'asset_declarations_not_supported');
  assert(f.requests.every((request) => request.method === 'GET'));
});

test('malformed stored origin geometry is not published as authenticated provenance', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 1);
  const grant = f.store.get<ReferenceDerivedAssetGrant>('reference-derived-asset-grant',
    f.referenceAssetId, f.ownerId)!;
  const changed = { ...grant.manifest, sourceFrameDimensions: { width: Infinity, height: 64 } };
  f.store.put('reference-derived-asset-grant', f.ownerId,
    { ...grant, manifest: changed, manifestSha256: digest(changed) });
  assert.equal(readReferenceFrameOrigin(f.store, f.ownerId, f.project.id, [f.reference.id],
    f.referenceAssetId), undefined);
  const page = await f.read();
  assert.equal(page.items[0].origin, undefined);
  assert.equal(page.items[0].review.status, 'unavailable');
  assert.equal(f.requests.length, 0);
});

test('a contract edit during the native GET drops old declared uses even if generated bytes are unchanged', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 1);
  await f.setContract([{ slot: 'body', path: 'assets/0.png', use: 'Old declaration' }]);
  let changed = false;
  const page = await readGameLayerReviewPage({
    currentContext: async () => {
      if (changed) await f.setContract([{ slot: 'portrait', path: 'assets/0.png', use: 'New declaration' }]);
      return f.context();
    },
    service: f.service, token: 'local-unpaid-fixture-only', query: {},
  });
  assert.equal(page.items[0].declaredSlots[0].slot, 'body');
  f.onGet(() => { changed = true; });
  const raced = await readGameLayerReviewPage({
    currentContext: async () => {
      if (changed) await f.setContract([{ slot: 'portrait', path: 'assets/0.png', use: 'New declaration' }]);
      return f.context();
    },
    service: f.service, token: 'local-unpaid-fixture-only', query: {},
  });
  assert.equal(raced.reason, 'layer_snapshot_changed_during_read');
  assert.deepEqual(raced.items, []);
});

test('all omitted layers and a current consumer alias are reachable by original GET pages after cold reads', { timeout: 30000 }, async (t) => {
  const f = await fixture(t);
  const current = readCurrentGameLayerCandidates(await f.context());
  assert.equal(current.candidates.length, 12);
  const work = prepareGameLayerInvestigationWork({
    ownerId: f.ownerId, goalId: f.goal.id, contractHash: f.goal.contractHash!,
    sourceVersion: current.sourceSha256, referenceSources: [{ id: f.reference.id, sha256: f.reference.sha256 }],
    layers: current.candidates.map((candidate) => {
      const intent = f.intents.find((row) => row.assetId === candidate.assetId);
      const native = f.native.get(intent.jobId)!;
      return { ...candidate, path: candidate.paths[0],
        review: { referenceAssetId: f.referenceAssetId, jobId: intent.jobId, status: 'completed',
          purpose: 'vision', sourceSha256: candidate.assetSha256, referenceSha256: native.referenceVersion,
          outputSha256: native.outputSha256, terminalUpdatedAt: native.updatedAt,
          exactReferenceCrop: true, coordinateMapping: 'aspect-matched-scale',
          observationExcerpt: 'Visible body and uncertainty. '.repeat(20) } };
    }),
  })!;
  assert(work);
  assert(work.omittedCandidates > 0);
  assert.deepEqual(work.continue, { tool: 'list_game_asset_slots', parameters: { view: 'layer_reviews' } });
  const before = f.records();
  let page = await f.read({ limit: 2 });
  const items = [...page.items];
  while (page.next) {
    const { view: _view, ...query } = page.next.parameters;
    page = await f.read(query);
    assert.equal(page.status, 'observed');
    items.push(...page.items);
  }
  assert.equal(items.length, 12);
  assert.deepEqual(new Set(items.map((item) => item.assetId)), new Set(f.assets.map((asset) => asset.id)));
  assert(items.every((item) => item.review.status === 'completed' && item.runtimeDisplayed === 'unknown' &&
    item.readReview?.parameters.jobId === item.review.jobId && item.review.outputSha256));
  assert(f.assets.filter((asset) => !work.candidates.some((candidate) => candidate.assetId === asset.id))
    .every((asset) => items.some((item) => item.assetId === asset.id)));
  const alias = await f.read({ assetPath: 'assets/consumer-alias.png' });
  assert.equal(alias.candidateCount, 1);
  assert.equal(alias.items[0].assetId, f.assets[0].id);
  assert.equal(alias.items[0].path, 'assets/consumer-alias.png');
  assert.equal(f.records(), before, 'original read path must not write intents, receipts or claims');
  assert.equal((await f.context()).source.sha256, current.sourceSha256);
  assert(f.requests.every((request) => request.method === 'GET' && request.path.startsWith('/api/perception/')));
  assert.equal(f.requests.length, 13);
});

test('unknown intent and pending/failed native jobs retain original identities without recovery or resubmission', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 3);
  f.store.put('attachment-perception-intent', f.ownerId, { ...f.intents[0], state: 'unknown' });
  f.native.set(f.intents[1].jobId, { ...f.native.get(f.intents[1].jobId)!, status: 'running' });
  f.native.set(f.intents[2].jobId, { ...f.native.get(f.intents[2].jobId)!, status: 'failed' });
  const before = f.records();
  for (let n = 0; n < 3; n++) {
    const page = await f.read({ assetPath: 'assets/' + n + '.png' });
    assert.equal(page.items[0].review.status, ['unknown', 'running', 'failed'][n]);
    assert.equal(page.items[0].review.jobId, f.intents[n].jobId);
    assert.equal(page.grantsAcceptance, false);
  }
  assert.equal(f.requests.length, 2);
  assert.equal(f.records(), before);
});

for (const sealed of [false, true]) {
  test(`an original ${sealed ? 'sealed attempt' : 'legacy child'} review is found only through its current Goal binding`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, 1);
    const taskId = randomUUID(), childRunId = sealed ? randomUUID() : taskId;
    const task = {
      id: taskId, ownerId: f.ownerId, agentId: taskId, projectId: f.project.id,
      sessionId: f.session.id, parentRunId: f.run.id,
      goalBinding: { goalId: f.goal.id, contractHash: f.goal.contractHash },
      status: 'cancelled', changes: [],
    };
    f.store.put('subagent-task', f.ownerId, task);
    if (sealed) {
      const body = {
        id: childRunId, ownerId: f.ownerId, agentId: taskId, taskId,
        projectId: f.project.id, sessionId: f.session.id, goalBinding: task.goalBinding,
        attempt: { id: childRunId, number: 2, parentRunId: f.run.id, startedAt: at },
        sourceSha256: sha('original private child baseline'),
      };
      f.store.put(SUBAGENT_ATTEMPT_KIND, f.ownerId, { ...body, sha256: recoveryDigest(body) });
    }
    f.runIds.add(childRunId);
    const intent = { ...f.intents[0], sessionId: taskId, runId: childRunId };
    f.store.put('attachment-perception-intent', f.ownerId, intent);
    f.native.set(intent.jobId, { ...f.native.get(intent.jobId)!, sessionId: taskId, runId: childRunId });
    const before = f.records();
    const found = await f.read();
    assert.equal(found.items[0].review.status, 'completed');
    assert.equal(found.items[0].readReview?.parameters.jobId, intent.jobId);
    assert.equal(f.requests.length, 1);
    assert.equal(f.records(), before);
    f.store.put('subagent-task', f.ownerId, {
      ...task, goalBinding: { ...task.goalBinding, goalId: randomUUID() },
    });
    const foreign = await f.read();
    assert.equal(foreign.items[0].review.status, 'unavailable');
    assert.equal(foreign.items[0].readReview, undefined);
    assert.equal(f.requests.length, 1);
    assert.equal(foreign.grantsAcceptance, false);
  });
}

for (const mutation of ['source', 'goal', 'run', 'run-scope', 'producer', 'grant', 'intent', 'native-input'] as const) {
  test(`asynchronous ${mutation} changes cannot publish an old original layer observation`, { timeout: 30000 }, async (t) => {
    const f = await fixture(t, 1);
    f.onGet(() => {
      if (mutation === 'source') void 0;
      else if (mutation === 'goal') f.store.put('agent-goal', f.ownerId, { ...f.goal, contractHash: sha('different') });
      else if (mutation === 'run') f.store.put('run', f.ownerId, { ...f.run, goalId: randomUUID() });
      else if (mutation === 'run-scope') f.runIds.clear();
      else if (mutation === 'producer') f.store.put('tool-payload', f.ownerId, { id: f.producer.id, text: 'changed bytes' });
      else if (mutation === 'grant') f.store.put('reference-derived-asset-grant', f.ownerId, { id: f.referenceAssetId });
      else if (mutation === 'intent') f.store.put('attachment-perception-intent', f.ownerId, { ...f.intents[0], state: 'unknown' });
      else if (mutation === 'native-input') f.native.get(f.intents[0].jobId)!.inputManifest![0].sha256 = sha('wrong sample');
    });
    const original = f.context;
    let collected = 0;
    const currentContext = async () => {
      const context = await original();
      if (mutation === 'source' && ++collected > 1)
        await writeFile(join(f.project.root, 'changed.js'), '// synthetic source change');
      return mutation === 'source' && collected > 1 ? original() : context;
    };
    const page = await readGameLayerReviewPage({
      currentContext, service: f.service, token: 'local-unpaid-fixture-only', query: {},
    });
    if (mutation === 'intent' || mutation === 'native-input') {
      assert.equal(page.items[0].review.status, 'unavailable');
      assert.equal(page.items[0].review.outputSha256, undefined);
      if (mutation === 'intent') assert.equal(page.items[0].readReview, undefined);
      else assert.equal(page.items[0].readReview?.parameters.jobId, f.intents[0].jobId);
    } else {
      assert.equal(page.status, 'unavailable');
      assert.deepEqual(page.items, []);
    }
    assert.equal(f.requests.length, 1);
    assert.equal(page.grantsAcceptance, false);
  });
}

test('fresh membership and source invalidate continuation; missing proof never buys a lookup', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 3);
  const first = await f.read();
  const { view: _view, ...next } = first.next!.parameters;
  await writeFile(join(f.project.root, 'renderer.js'), '// changed current source');
  const changed = await f.read(next);
  assert.equal(changed.status, 'unavailable');
  assert.equal(changed.reason, 'layer_snapshot_changed');
  assert.equal(f.requests.length, 1);
  const fresh = await f.read();
  const { view: _newView, ...newNext } = fresh.next!.parameters;
  f.jobs[0] = { ...f.job, status: 'failed' };
  assert.equal((await f.read(newNext)).reason, 'layer_snapshot_changed');
  assert.equal(f.requests.length, 2);
  f.jobs[0] = f.job;
  f.store.put('attachment-perception-intent', f.ownerId, { ...f.intents[0], sampledFrames: undefined });
  const absent = await f.read({ assetPath: 'assets/0.png' });
  assert.equal(absent.items[0].review.status, 'unavailable');
  assert.equal(f.requests.length, 2);
  await assert.rejects(f.read({ offset: 1 }));
  await assert.rejects(f.read({ assetPath: '../secret.png' }));
  await assert.rejects(f.read({ limit: 3 }));
});

test('a later GET in the same page cannot publish an earlier intent that changed while reading', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 2);
  const current = readCurrentGameLayerCandidates(await f.context());
  const firstIntent = f.intents.find((intent) => intent.assetId === current.candidates[0].assetId);
  let reads = 0;
  f.onGet(() => {
    if (++reads === 2)
      f.store.put('attachment-perception-intent', f.ownerId, { ...firstIntent, state: 'unknown' });
  });
  const page = await f.read({ limit: 2 });
  assert.equal(reads, 2);
  assert.equal(page.items[0].review.status, 'unavailable');
  assert.equal(page.items[0].readReview, undefined);
  assert.equal(page.items[1].review.status, 'completed');
  assert.equal(page.grantsAcceptance, false);
});

test('compact pages preserve whole native identities and continuation instead of skipping omitted records', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 3);
  const page = await f.read({ limit: 2 });
  const context = JSON.parse(gameLayerReviewPageContext(page, 2000)!);
  assert(context.items.length > 0);
  assert.equal(context.items[0].assetId, page.items[0].assetId);
  assert.equal(context.items[0].readReview.parameters.jobId, page.items[0].review.jobId);
  assert.equal(context.items[0].review.outputSha256, page.items[0].review.outputSha256);
  assert.equal(context.items[0].origin.sourceSha256, page.items[0].origin?.sourceSha256);
  assert.equal(context.items[0].origin.frameSha256, page.items[0].origin?.frameSha256);
  assert.equal(context.items[0].origin.sampledSeconds, page.items[0].origin?.sampledSeconds);
  assert.deepEqual(context.items[0].origin.crop, page.items[0].origin?.crop);
  assert.equal(context.next.parameters.offset, context.offset + context.items.length);
  assert.equal(context.next.parameters.snapshot, page.snapshot);
  assert.equal(context.grantsAcceptance, false);
  assert(JSON.stringify(context).length <= 2000);
});

test('actual Pi follows the Main tool continuation to all original omitted reviews without writes or provider POST', { timeout: 30000 }, async (t) => {
  const f = await fixture(t, 5);
  await f.setContract([
    { slot: 'body', path: 'assets/0.png', use: 'Standing body in lineup', required: true },
    { slot: 'portrait', path: 'assets/consumer-alias.png', use: 'Card portrait in combat' },
  ]);
  const slots = new GameAssetSlots(f.store, f.directory, f.projects, f.executor);
  const [tool] = createGameAssetSlotTools({
    service: slots, owner: f.ownerId, project: f.project.id, allowed: ['list_game_asset_slots'],
    layerReviews: (query) => f.read(query),
    beforeWrite: async () => { throw Error('original observation query must never request write authority'); },
  });
  const pages: GameLayerReviewPage[] = [];
  const errors: string[] = [];
  let modelRequests = 0;
  const upstream = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      assert.deepEqual(body.tools.map((entry: any) => entry.function.name), ['list_game_asset_slots']);
      const last = pages.at(-1);
      const query = !last ? { view: 'layer_reviews', limit: 2 } : last.next?.parameters;
      if (last) {
        assert(last.items.every((item) => item.origin?.referenceId === f.reference.id &&
          item.origin.frameId === 'frame-1' && item.origin.stageFit === 'not-verified'));
        const results = body.messages.filter((message: any) => message.role === 'tool');
        assert(results.length);
        assert(results.some((message: any) => message.content.includes(last.snapshot)));
      }
      const delta = query ? { role: 'assistant', tool_calls: [{
        index: 0, id: 'local-layer-read-' + modelRequests++, type: 'function',
        function: { name: 'list_game_asset_slots', arguments: JSON.stringify(query) },
      }] } : { role: 'assistant', content: 'All original observations read. Game fidelity remains unproved.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [value, finish] of [[delta, null], [{}, query ? 'tool_calls' : 'stop']])
        response.write('data: ' + JSON.stringify({ id: 'unpaid-local-layer-read',
          object: 'chat.completion.chunk', choices: [{ index: 0, delta: value, finish_reason: finish }] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500).end('Local unpaid fixture rejected the request');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => { upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
  const before = f.records(), source = (await f.context()).source.sha256;
  const agent = new Agent({
    initialState: { model: gatewayModel(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`),
      systemPrompt: 'Unpaid protocol fixture. Read all pages using next; never claim current game acceptance.', tools: [tool] },
    identity: { attribution: null }, streamFn: arkStream('local-unpaid-fixture-only'),
    afterToolCall: async ({ result, isError }) => {
      assert(!isError);
      pages.push(JSON.parse((result.content[0] as { text: string }).text));
      return undefined;
    },
  });
  await agent.prompt('Inspect every current layer original review.');
  assert.deepEqual(errors, []);
  assert.equal(pages.length, 3);
  assert.equal(modelRequests, 3);
  assert.equal(pages.flatMap((page) => page.items).length, 5);
  assert(pages.every((page) => page.grantsAcceptance === false && page.submitsMedia === false));
  const originItems = pages.flatMap((page) => page.items);
  const declarations = originItems.find((item) => item.assetId === f.assets[0].id)!.declaredSlots;
  assert.deepEqual(new Set(declarations.map((slot) => slot.slot)), new Set(['body', 'portrait']));
  assert(declarations.every((slot) => slot.fit === 'not-verified'));
  assert.equal(f.requests.length, 5);
  assert(f.requests.every((request) => request.method === 'GET'));
  assert.equal(f.records(), before);
  assert.equal((await f.context()).source.sha256, source);
  for (const query of [
    { view: 'layer_reviews', slotId: randomUUID() }, { view: 'layer_reviews', offset: 1 },
    { view: 'coverage', snapshot: sha('bad') }, { view: 'candidates', assetPath: 'assets/0.png' },
  ]) {
    const rejected = await tool.execute('bad-combination', query);
    assert.equal((rejected.details as { failed?: boolean }).failed, true);
  }
});
