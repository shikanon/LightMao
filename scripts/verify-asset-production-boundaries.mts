import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { createGameAssetProduction, readGameAssetProduction,
  gameAssetProductionKind } from '../apps/agent/game-asset-production.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { newVerificationRun } from './verification-output.mjs';

// Authored local service/file protocol verification. No API, provider, media
// generation or perception submission is configured or called by this script.
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const value = (v: any) => JSON.parse(v.content[0].text);
const at = () => new Date().toISOString();
const checks: { name: string; details?: unknown }[] = [];
const passed = (name: string, details?: unknown) => checks.push({ name, details });
const paths = ['art/', 'handoffs/assets/'];
const declaredModule = 'art/draw.js';
const manifestPath = 'handoffs/assets/pack-a/manifest.json';
const remaining = ['Main must still review full reference art, continuous motion and synchronized audio.'];
const args = { summary: 'Authored local production declaration; full game acceptance remains unproved.', remaining, slots: [] };
const signal = () => new AbortController().signal;
const audioOnly = process.argv.includes('--audio-only');
const audioPath = 'handoffs/assets/audio-a/manifest.json';
type Mutation = (f: { store: Store; owner: string; task: SubAgentTask;
  record: any; receipt: any; snapshot: EngineSnapshot }) => void;

async function fixture(worker: (ctx: ChildContext, f: any) => Promise<void>, mutation?: Mutation) {
  const dir = await newVerificationRun('asset-production-boundary');
  const db = join(dir, 'local.sqlite'), owner = randomUUID(), session = randomUUID();
  let store = new Store(db), projects = new ProjectService(store, dir);
  let executor = new IsolatedExecutor(dir), groundTruth = new GroundTruthService(store, dir);
  let service: CollaborationService;
  let childCount = 0, reconciliationCount = 0;
  let context!: ChildContext, release!: () => void, reached!: () => void;
  const entered = new Promise<void>(resolve => reached = resolve);
  const released = new Promise<void>(resolve => release = resolve);
  const f: any = {
    dir, owner, session, entered, release,
    get store() { return store; }, get projects() { return projects; },
    get executor() { return executor; }, get service() { return service; },
    get context() { return context; }, get childCount() { return childCount; },
    get reconciliationCount() { return reconciliationCount; },
  };
  const makeService = () => new CollaborationService({
    store, projects, executor, groundTruth, dataDir: dir,
    reconcileRecovery: async () => { reconciliationCount++; return { canResume: true }; },
    runChild: async ctx => {
      context = ctx; childCount++;
      if (ctx.restored) { reached(); await released; return { summary: 'Control resumed old sealed worker', turns: 2 }; }
      try { await worker(ctx, f); } finally { reached(); }
      if (f.hold) await new Promise<void>(resolve => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { summary: 'Actual local declaration handed to Main; no semantic acceptance.', turns: 2 };
    },
  });
  f.close = async () => { release(); await service.close(); await groundTruth.close(); await executor.close(); store.close(); };
  assert((await executor.ready()).available);
  const project = await projects.create(owner, { name: 'Authored art production boundary', description: '', engine: 'Web' });
  const contract = JSON.stringify({ entry: 'index.html',
    modules: { artwork: { owner: 'assets', path: declaredModule } },
    assets: { slots: [
      { slot: 'hero.still', path: 'art/hero.png', required: true },
      { slot: 'hero.motion', path: 'art/motion.json', required: false },
      ...(audioOnly ? [{ slot: 'combat.sound', path: 'art/combat.wav', required: true }] : []),
    ] } });
  await mkdir(join(project.root, 'docs'));
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const referenceId = randomUUID(), parentId = randomUUID();
  const goal: AgentGoal = { id: randomUUID(), projectId: project.id, sessionId: session,
    objective: 'Full playable reference game with faithful artwork, motion and synchronized sound.',
    provider: 'demo', evidencePolicy: 'playtest', status: 'active', currentRunId: parentId,
    contractHash: sha('full original reference objective'), rounds: 1, maxRounds: 12,
    noProgressRounds: 0, revision: 1, evidence: [], createdAt: at(), updatedAt: at() };
  const parent: Run = { id: parentId, projectId: project.id, sessionId: session, goalId: goal.id,
    referenceIds: [referenceId], mode: 'demo', workMode: 'goal', status: 'running',
    prompt: goal.objective, text: '', startedAt: at() };
  store.put('agent-goal', owner, goal); store.put('run', owner, parent);
  store.put('reference-media', owner, { id: referenceId, projectId: project.id, status: 'ready', sha256: sha('authored local reference') });
  service = makeService();
  service.setPlan(owner, session, project.id, { objective: goal.objective, milestones: ['Hand over all art duties'],
    roles: [{ id: 'assets', name: 'Artwork', kind: 'implementer', writePaths: paths,
      capabilities: ['project', 'image', 'perception', 'audio'], responsibility: 'All initial reference artwork, effects, continuous motion and sound.' }] });
  const orchestrationId = sha('local-production-boundary ' + project.id);
  const baselineRoot = join(dir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  f.production = (ctx: ChildContext, customExecutor = executor) => createGameAssetProduction({
    store, owner, task: ctx.task, root: ctx.project.root, executor: customExecutor, runs: ctx.runIds,
    assertLive: ctx.assertLive, commit: (record, receipt, snapshot) => {
      mutation?.({ store, owner, task: service.get(owner, project.id, ctx.task.id), record, receipt, snapshot });
      ctx.commitAssetProduction!(record, receipt, snapshot);
    },
  });
  f.write = (ctx: ChildContext, path: string, content: string) =>
    executor.file(ctx.project.root, true, 'write_file', { path, content }, ctx.signal);
  f.hand = async (ctx: ChildContext) => {
    const candidate = { name: 'Explicit authored candidate',
      backend: { jobId: randomUUID(), assetId: randomUUID(), sha256: sha('authored pixel bytes') },
      source: { referenceAssetId: randomUUID(), referenceSha256: sha('authored comparison reference'), frameId: 'local-frame' },
      layout: { animation: false }, qa: { pixelVisibility: { technicalPassed: true },
        referenceComparison: { status: 'completed', jobId: randomUUID() } } };
    const content = JSON.stringify({ version: 'authored-local-fixture', assets: [candidate], grantsAcceptance: false });
    await f.write(ctx, manifestPath, content);
    // This deliberately authored archive covers provenance validation only.
    // Actual native pixels/handoff tools are covered by the separate HTTP case.
    const archive = new ToolContextArchive(store);
    archive.save({ ownerId: owner, projectId: ctx.task.id, sessionId: ctx.task.id, runId: ctx.task.runtimeAttempt!.id },
      { id: 'authored-handoff', name: 'write_game_asset_handoff', arguments: { path: manifestPath } },
      { content: [{ type: 'text', text: 'Explicit authored handoff fixture' }],
        details: { path: manifestPath, sha256: sha(content) } }, false, at());
    return candidate;
  };
  const delegated = await service.delegate(owner, 'no-provider-configured', session, project.id, parentId, 'demo',
    { roleId: 'assets', objective: 'Hand back the entire initial art responsibility', acceptance: 'Main reviews actual game identity and motion', writePaths: paths },
    'authored-native-production-boundary', { orchestrationId, baselineRoot,
      assetHandoffProtocol: 'incremental-production-v1',
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: sha(contract), sourceSha256: baseline.sha256 } });
  Object.assign(f, { project, goal, parent, taskId: delegated.id });
  f.task = () => service.get(owner, project.id, delegated.id);
  f.wait = () => service.wait(owner, project.id, delegated.id, 25);
  f.read = (view: 'manifest' | 'after' = 'after', path?: string) => new SubagentChangesService({
    store, projects, executor, dataDir: dir }).review({
      ownerId: owner, projectId: project.id, sessionId: session, taskId: delegated.id, view,
      ...(view === 'after' ? { path: path ?? f.task().assetProduction.path } : {}), limit: 4000,
    });
  f.restart = async () => {
    await service.close(); await groundTruth.close(); await executor.close(); store.close();
    store = new Store(db); projects = new ProjectService(store, dir);
    executor = new IsolatedExecutor(dir); groundTruth = new GroundTruthService(store, dir);
    assert((await executor.ready()).available); service = makeService();
    const next = { ...parent, id: randomUUID(), startedAt: at() };
    store.put('run', owner, next); store.put('agent-goal', owner, { ...goal, currentRunId: next.id, revision: 2 });
    f.currentParent = next;
  };
  return f;
}

async function recovery() {
  const f = await fixture(async (ctx, f) => {
    f.hold = true;
    const result = await f.production(ctx).tool.execute('seal-before-crash', args, ctx.signal);
    assert.equal(value(result).submitted, true);
    await ctx.saveTranscript([{ role: 'user', content: 'Original local production task.', timestamp: 1 }], 2, 'request_boundary');
  });
  try {
    await f.entered;
    const sealed = f.task();
    assert.equal(sealed.status, 'running'); assert(sealed.assetProduction);
    await f.restart();
    const stopped = f.task();
    assert.equal(stopped.status, 'interrupted'); assert.equal(stopped.cancellation.code, 'SERVICE_SHUTDOWN');
    assert.deepEqual(stopped.runtimeAttempt, sealed.runtimeAttempt);
    assert.deepEqual(stopped.assetProduction, sealed.assetProduction);
    const page = await f.read();
    assert.equal(page.status, 'sealed'); assert.equal(page.taskStatus, 'interrupted');
    assert(page.text.includes('game-asset-production-declaration-v1'));
    assert.equal(f.service.assetProductionObligations(f.owner, f.project.id, f.session).tasks[0].availability,
      'authenticated_declaration');
    const resume = () => f.service.resume(f.owner, 'no-provider-configured', f.session, f.project.id,
      f.currentParent.id, 'demo', f.taskId);
    if (process.argv.includes('--expect-resume')) {
      await resume();
      f.release();
      await f.wait();
      assert.equal(f.childCount, 2);
      assert.notEqual(f.task().runtimeAttempt.id, sealed.runtimeAttempt.id);
      passed('pre-fix sealed art can enter a second worker attempt', { dir: f.dir, original: sealed.runtimeAttempt,
        next: f.task().runtimeAttempt, childCount: f.childCount, reconciliationCount: f.reconciliationCount });
    } else {
      await assert.rejects(resume(), /素材制作.*封存/u);
      assert.equal(f.childCount, 1); assert.equal(f.reconciliationCount, 0);
      assert.deepEqual(f.task(), stopped);
      passed('sealed art survives real shutdown/reopen; original report readable; resume refuses before reconciliation');
      await f.service.cancel(f.owner, f.project.id, f.taskId,
        { origin: 'user', code: 'LOCAL_USER_STOP', reason: 'Stop this authored local fixture.' });
      assert.equal(f.task().status, 'cancelled');
      const cancelledPage = await f.read();
      assert.equal(cancelledPage.status, 'sealed'); assert.equal(cancelledPage.taskStatus, 'cancelled');
      assert(cancelledPage.text.includes('game-asset-production-declaration-v1'));
      await assert.rejects(resume(), /素材制作.*封存/u);
      passed('user cancellation preserves read-only sealed report and prevents restart');
    }
  } finally { await f.close(); }
}

if (audioOnly) {
  const f = await fixture(async (ctx, f) => {
    const visual = await f.hand(ctx);
    const media = { name: 'Authored local combat sound', kind: 'audio', jobId: randomUUID(),
      assetId: randomUUID(), sha256: sha('authored audio bytes'),
      source: 'seed-audio-generation-task', status: 'completed',
      remaining: ['Main must listen to full audio and verify timing in the actual game.'] };
    const query = { jobId: media.jobId, kind: media.kind, status: media.status,
      asset: { id: media.assetId, sha256: media.sha256 }, source: media.source };
    const scope = {
      ownerId: f.owner, projectId: ctx.task.id, sessionId: ctx.task.id, runId: ctx.task.runtimeAttempt!.id,
    };
    const archive = new ToolContextArchive(f.store);
    const observe = (id: string, data: any, options: { scope?: any; args?: any; name?: string; failed?: boolean } = {}) =>
      archive.save(options.scope ?? scope,
        { id, name: options.name ?? 'get_media_job', arguments: options.args ?? { jobId: data.jobId } },
        { content: [{ type: 'text', text: JSON.stringify(data) }], details: options.failed ? { failed: true } : {} },
        options.failed ?? false, at());
    observe('authored-original-audio-query', query);
    const document = (materials: any[]) => JSON.stringify({ version: 'game-media-production-batch-v1',
      grantsAcceptance: false, materials }, null, 2) + '\n';
    const manifest = document([media]);
    const production = f.production(ctx);
    const rejected = async (name: string, materials: any[], slots: any[] = []) => {
      await f.write(ctx, audioPath, document(materials));
      const result = value(await production.tool.execute(name, { ...args, slots }, ctx.signal));
      assert.equal(result.submitted, false, name + ': ' + JSON.stringify(result));
      assert.equal(f.store.list(gameAssetProductionKind, f.owner).length, 0);
      assert.equal(f.task().assetProduction, undefined);
      passed(name);
    };
    const candidate = (slot: string, assetId = media.assetId) => ({ slot, status: 'candidate', manifestPath: audioPath, assetId });
    const extras: any[] = [];
    if (!process.argv.includes('--expect-audio-rejection')) {
      for (const [name, change] of [
        ['foreign asset identity rejected', { assetId: randomUUID() }],
        ['foreign asset SHA rejected', { sha256: sha('foreign audio') }],
        ['wrong source declaration rejected', { source: 'ark-generation-task' }],
        ['unobserved completed status rejected', { status: 'queued' }],
        ['invented reference identity rejected', { sourceReferenceAssetId: randomUUID(), sourceReferenceSha256: sha('invented reference') }],
        ['unobserved job identity rejected', { jobId: randomUUID() }],
      ]) await rejected(name as string, [{ ...media, ...change as object }]);
      for (const field of ['ownerId', 'projectId', 'sessionId', 'runId']) {
        const jobId = randomUUID(), foreign = { ...media, jobId };
        observe('foreign-' + field, { ...query, jobId }, { scope: { ...scope, [field]: randomUUID() } });
        await rejected('foreign original ' + field + ' archive not adopted', [foreign]);
      }
      const wrongJobId = randomUUID();
      observe('wrong-args-job', { ...query, jobId: wrongJobId }, { args: { jobId: randomUUID() } });
      await rejected('original query and output job mismatch rejected', [{ ...media, jobId: wrongJobId }]);
      const wrongSourceId = randomUUID();
      observe('wrong-original-source', { ...query, jobId: wrongSourceId, source: 'invented-provider' });
      await rejected('wrong original provider source rejected', [{ ...media, jobId: wrongSourceId }]);
      await rejected('duplicate media task in same batch rejected', [media, media]);
      await rejected('audio receipt cannot fill frozen visual file slot', [media], [candidate('hero.still')]);
      const unreviewed = { ...media, jobId: randomUUID(), assetId: randomUUID(), kind: 'image',
        source: 'ark-generation-task', name: 'Unreviewed image, not checked visual QA' };
      observe('unreviewed-image', { jobId: unreviewed.jobId, kind: unreviewed.kind,
        status: unreviewed.status, source: unreviewed.source,
        asset: { id: unreviewed.assetId, sha256: unreviewed.sha256 } });
      await rejected('unreviewed media image cannot become checked visual slot candidate', [unreviewed],
        [candidate('hero.still', unreviewed.assetId)]);
      extras.push(unreviewed);
      const unknown = { ...media, jobId: randomUUID(), assetId: undefined, sha256: undefined,
        status: 'unknown', name: 'Original unknown task, do not buy again', remaining: [] };
      observe('old-completed-observation', { ...query, jobId: unknown.jobId });
      observe('latest-unknown-observation', { jobId: unknown.jobId, kind: 'audio', status: 'unknown',
        source: media.source, error: 'Authored unresolved original task' }, { failed: true });
      await rejected('old completed receipt cannot override latest unknown status', [{ ...media, jobId: unknown.jobId }]);
      await rejected('unknown audio cannot become completed slot candidate', [unknown], [candidate('combat.sound')]);
      extras.push(unknown);
      const failed = { ...unknown, jobId: randomUUID(), status: 'failed', name: 'Failed original audio task' };
      observe('failed-original', { jobId: failed.jobId, kind: 'audio', status: 'failed', source: media.source }, { failed: true });
      extras.push(failed);
      const queued = { ...unknown, jobId: randomUUID(), status: 'queued', name: 'Original submitted audio task' };
      observe('original-audio-submission', { jobId: queued.jobId, status: 'queued' }, { name: 'generate_audio', args: { prompt: 'Local authored submission archive only' } });
      extras.push(queued);
    }
    await f.write(ctx, audioPath, document([media, ...extras]));
    const manyBatches = process.argv.includes('--many-batches');
    if (manyBatches) for (let i = 1; i <= 13; i++)
      await f.write(ctx, `handoffs/assets/audio-long-${i}-${'b'.repeat(170)}/${'c'.repeat(160)}/manifest.json`, document([media, ...extras]));
    if (manyBatches) {
      const extra = 'handoffs/assets/beyond-cap/manifest.json';
      await f.write(ctx, extra, document([media]));
      const overCap = value(await production.tool.execute('one-beyond-file-cap', args, ctx.signal));
      assert.equal(overCap.submitted, false);
      assert.match(overCap.error, /16文件交付预算/u);
      assert.equal(f.task().assetProduction, undefined);
      assert.equal(f.store.list(gameAssetProductionKind, f.owner).length, 0);
      await unlink(join(ctx.project.root, extra));
      passed('seventeen-file submission refused before writing report or publishing receipt');
    }
    if (!manyBatches && !process.argv.includes('--expect-audio-rejection'))
      await f.write(ctx, declaredModule, 'export const draw = () => null;\n');
    const result = value(await production.tool.execute('local-audio-production', {
      ...args, summary: manyBatches ? 'b'.repeat(799) : args.summary,
      remaining: manyBatches ? remaining : [], slots: [
        { slot: 'hero.still', status: 'candidate', manifestPath, assetId: visual.backend.assetId },
        { slot: 'combat.sound', status: 'candidate', manifestPath: audioPath, assetId: media.assetId },
        ...(!manyBatches && !process.argv.includes('--expect-audio-rejection')
          ? [{ slot: 'hero.motion', status: 'implementation', modulePath: declaredModule }] : []),
      ],
    }, ctx.signal));
    if (process.argv.includes('--expect-audio-rejection')) {
      assert.equal(result.submitted, false);
      assert.match(result.error, /没有原始检查交接回执/u);
      passed('pre-fix mixed checked PNG and completed audio batch cannot submit production', {
        dir: f.dir, result, media, query, manifestPath: audioPath, manifestSha256: sha(manifest),
      });
      throw Error('Expected pre-fix audio batch rejection');
    }
    assert.equal(result.submitted, true, JSON.stringify(result));
    const record = readGameAssetProduction(f.store, f.owner, f.task());
    assert.equal(record.report.packs.length, 1);
    assert.equal(record.report.mediaBatches?.length, manyBatches ? 14 : 1);
    assert.equal(record.report.mediaBatches![0].materials[0].status, 'completed');
    assert.equal(record.report.slots.find(slot => slot.slot === 'combat.sound')?.candidateEvidence, 'audio-receipt-only');
    assert.deepEqual(record.report.mediaBatches![0].materials.slice(1).map(m => m.status), ['completed', 'unknown', 'failed', 'queued']);
    assert(record.report.mediaBatches![0].materials.every(m => m.verification === 'receipt-only'));
    assert.equal(record.report.grantsAcceptance, false);
    if (!manyBatches) {
      assert.deepEqual(record.report.remaining, []);
      assert(record.report.slots.every(slot => slot.status !== 'unknown' && slot.status !== 'pending'));
      assert.equal(record.report.status, 'needs_parent');
      passed('empty remaining and all declared slots retain unknown failed and queued media as needs_parent');
    }
    passed('mixed checked PNG and original completed audio receipt submit independently', { dir: f.dir });
  });
  try {
    await f.entered;
    const task = await f.wait();
    if (process.argv.includes('--expect-audio-rejection')) {
      assert.equal(task.assetProduction, undefined);
    } else {
      assert.equal(task.status, 'reported', task.summary);
      const record = readGameAssetProduction(f.store, f.owner, task);
      const page = await f.read();
      assert(page.text.includes('game-media-production-batch-v1') || page.nextOffset !== null);
      await f.service.verify(f.owner, f.project.id, f.parent.id, f.taskId);
      await f.service.merge(f.owner, f.project.id, f.parent.id, f.taskId, signal());
      assert.equal(await readFile(join(f.project.root, record.document.path), 'utf8'),
        JSON.stringify(record.report, null, 2) + '\n');
      const production = f.service.assetProduction(f.owner, f.project.id, f.taskId);
      assert.equal(production.mediaBatches.length + production.omittedMediaBatches,
        process.argv.includes('--many-batches') ? 14 : 1);
      const obligations = f.service.assetProductionObligations(f.owner, f.project.id, f.session);
      assert.equal(obligations.tasks.length, 1);
      assert.equal(obligations.tasks[0].availability, 'authenticated_declaration');
      assert.equal(obligations.tasks[0].read.path, record.document.path);
      assert(Buffer.byteLength(JSON.stringify(obligations)) <= 6000);
      assert.equal((f.store as Store).get<AgentGoal>('agent-goal', f.goal.id, f.owner)!.status, 'active');
      passed('Main read and real verify/merge retain original audio batch and pending acceptance');
      if (process.argv.includes('--many-batches'))
        assert.equal(obligations.tasks[0].omittedMediaBatches, 14, 'oversized metadata must retain complete-document pointer');
      if (process.argv.includes('--many-batches'))
        passed('fourteen media batches retain complete Main pointer within existing 6000-byte context and sixteen-file cap', {
          files: task.changes.length, mediaBatches: record.report.mediaBatches!.length,
          contextBytes: Buffer.byteLength(JSON.stringify(obligations)),
          omittedMediaBatches: obligations.tasks[0].omittedMediaBatches,
        });
    }
  } finally { await f.close(); }
}
if (!audioOnly) await recovery();
if (!audioOnly && !process.argv.includes('--recovery-only')) {
  const f = await fixture(async (ctx, f) => {
    const candidate = await f.hand(ctx);
    await f.write(ctx, declaredModule, 'export const draw = () => null;\n');
    const production = f.production(ctx);
    for (const [name, slots] of [
      ['unknown slot', [{ slot: 'outside', status: 'unknown', reason: 'Not a frozen slot' }]],
      ['duplicate slot', [{ slot: 'hero.still', status: 'pending', reason: 'pending' }, { slot: 'hero.still', status: 'unknown', reason: 'unknown' }]],
      ['foreign candidate', [{ slot: 'hero.still', status: 'candidate', manifestPath, assetId: randomUUID() }]],
      ['unhanded candidate manifest', [{ slot: 'hero.still', status: 'candidate', manifestPath: 'handoffs/assets/other/manifest.json', assetId: candidate.backend.assetId }]],
      ['undeclared implementation', [{ slot: 'hero.still', status: 'implementation', modulePath: 'art/undeclared.js' }]],
      ['path traversal implementation', [{ slot: 'hero.still', status: 'implementation', modulePath: '../art/draw.js' }]],
    ] as const) {
      assert.equal(value(await production.tool.execute(name, { ...args, slots }, ctx.signal)).submitted, false);
      assert.equal(f.store.list(gameAssetProductionKind, f.owner).length, 0); passed(name);
    }
    const original = await f.executor.file(ctx.project.root, false, 'read_file', { path: manifestPath });
    await f.write(ctx, manifestPath, original + ' ');
    assert.equal(value(await production.tool.execute('changed-manifest', args, ctx.signal)).submitted, false);
    passed('modified handed manifest bytes rejected');
    await f.write(ctx, manifestPath, original);
    const unhanded = 'handoffs/assets/unhanded/manifest.json';
    await f.write(ctx, unhanded, original);
    assert.equal(value(await production.tool.execute('unhanded-new-manifest', args, ctx.signal)).submitted, false);
    passed('new manifest without original handoff archive rejected');
    // Remove only this newly authored invalid fixture file from its temporary project.
    await unlink(join(ctx.project.root, unhanded));
    const result = await production.tool.execute('local-valid-report', { ...args, remaining: [],
      slots: [{ slot: 'hero.still', status: 'candidate', manifestPath, assetId: candidate.backend.assetId }] }, ctx.signal);
    assert.equal(value(result).submitted, true);
    assert.equal(result.details.assetProduction.status, 'needs_parent');
    const live = f.service.get(f.owner, ctx.task.projectId, ctx.task.id);
    const record = readGameAssetProduction(f.store, f.owner, live);
    assert.equal(record.report.slots[1].requirement, 'optional'); assert.equal(record.report.slots[1].status, 'unknown');
    assert.equal(record.report.scopeReview, 'pending'); assert.equal(record.report.grantsAcceptance, false);
    passed('empty remaining preserves omitted optional slot as unknown and needs_parent');
    for (const change of [
      { ...live, runtimeAttempt: { ...live.runtimeAttempt!, id: randomUUID() } },
      { ...live, acceptance: 'different acceptance' },
      { ...live, goalBinding: { ...live.goalBinding!, goalId: randomUUID() } },
      { ...live, writePaths: ['other/'] },
    ]) assert.throws(() => readGameAssetProduction(f.store, f.owner, change));
    assert.throws(() => readGameAssetProduction(f.store, 'foreign-owner', live));
    assert.throws(() => f.store.put(gameAssetProductionKind, f.owner, { ...record, report: { ...record.report, remaining: [] } }));
    passed('foreign owner/attempt/acceptance/goal/scope and immutable archive overwrite rejected');
  });
  try {
    const task = await f.wait(); assert.equal(task.status, 'reported', task.summary);
    await f.service.verify(f.owner, f.project.id, f.parent.id, f.taskId);
    await f.service.merge(f.owner, f.project.id, f.parent.id, f.taskId, signal());
    assert.equal(f.task().status, 'merged');
    const obligations = f.service.assetProductionObligations(f.owner, f.project.id, f.session);
    assert.equal(obligations.tasks[0].availability, 'authenticated_declaration');
    assert.equal(obligations.tasks[0].slots[1].status, 'unknown');
    assert.equal(obligations.grantsAcceptance, false);
    assert.equal(await readFile(join(f.project.root, task.assetProduction.path), 'utf8'),
      await readFile(join(f.context.project.root, task.assetProduction.path), 'utf8'));
    passed('real verify/merge applies exact report bytes and preserves unknown Main obligations');
    await f.write(f.context, declaredModule, 'export const drift = true;\n');
    await assert.rejects(f.read());
    passed('actual private source drift after merge refuses old report page');
    assert.equal((f.store as Store).get<AgentGoal>('agent-goal', f.goal.id, f.owner)!.status, 'active');
  } finally { await f.close(); }

  const mergeRace = await fixture(async (ctx, f) => {
    assert.equal(value(await f.production(ctx).tool.execute('seal-before-merge', args, ctx.signal)).submitted, true);
  });
  try {
    assert.equal((await mergeRace.wait()).status, 'reported');
    const stored = mergeRace.store.get('subagent-task', mergeRace.taskId, mergeRace.owner);
    mergeRace.store.put('subagent-task', mergeRace.owner, { ...stored,
      assetProduction: { ...stored.assetProduction, fileSha256: sha('forged receipt') } });
    await assert.rejects(mergeRace.service.verify(mergeRace.owner, mergeRace.project.id, mergeRace.parent.id, mergeRace.taskId));
    assert.equal(mergeRace.task().status, 'reported');
    mergeRace.store.put('subagent-task', mergeRace.owner, stored);
    await mergeRace.service.verify(mergeRace.owner, mergeRace.project.id, mergeRace.parent.id, mergeRace.taskId);
    let applyCalls = 0, removed = false;
    const realFile = mergeRace.executor.file.bind(mergeRace.executor);
    mergeRace.executor.file = async (...fileArgs: Parameters<IsolatedExecutor['file']>) => {
      if (fileArgs[2] === 'apply_changes') applyCalls++;
      if (!removed && fileArgs[0] === mergeRace.context.project.root && fileArgs[2] === 'read_file' &&
        fileArgs[3].path === stored.assetProduction.path) {
        removed = true;
        const verified = mergeRace.store.get('subagent-task', mergeRace.taskId, mergeRace.owner);
        mergeRace.store.put('subagent-task', mergeRace.owner, { ...verified, assetProduction: undefined });
      }
      return realFile(...fileArgs);
    };
    await assert.rejects(mergeRace.service.merge(mergeRace.owner, mergeRace.project.id, mergeRace.parent.id, mergeRace.taskId, signal()));
    assert(removed); assert.equal(applyCalls, 0);
    await assert.rejects(readFile(join(mergeRace.project.root, stored.assetProduction.path)), { code: 'ENOENT' });
    passed('verify rejects forged receipt; merge refuses receipt removal during actual private read before apply');
  } finally { await mergeRace.close(); }

  for (const mode of ['all_methods', 'fallback'] as const) {
    const f = await fixture(async (ctx, f) => {
      await f.write(ctx, declaredModule, 'export const draw = () => null;\n');
      const production = f.production(ctx);
      if (mode === 'fallback') await production.fallback('Natural local stop, not a model submission.', ctx.signal);
      else {
        const result = await production.tool.execute('local-methods', { ...args, remaining: [],
          slots: ['hero.still', 'hero.motion'].map(slot => ({ slot, status: 'implementation', modulePath: declaredModule })) }, ctx.signal);
        assert.equal(value(result).submitted, true);
      }
    });
    try {
      assert.equal((await f.wait()).status, 'reported');
      const record = readGameAssetProduction(f.store, f.owner, f.task());
      assert.equal(record.report.scopeReview, 'pending'); assert.equal(record.report.grantsAcceptance, false);
      assert.equal(record.report.status, mode === 'fallback' ? 'needs_parent' : 'for_review');
      if (mode === 'fallback') {
        assert.equal(record.report.origin, 'host_terminal_fallback');
        assert(record.report.slots.every(slot => slot.status === 'unknown'));
      } else assert(record.report.slots.every(slot => slot.status === 'implementation'));
      passed(mode === 'fallback' ? 'natural fallback retains exact duties and all slots unknown'
        : 'all declared existing methods with empty remaining are for_review, never accepted');
      assert.equal(f.childCount, 1); assert.equal((f.store as Store).get<AgentGoal>('agent-goal', f.goal.id, f.owner)!.status, 'active');
      assert.equal(f.store.list('generation', f.owner).length, 0);
      assert.equal(f.store.list('game-collaboration-remaining-dispatch', f.owner).length, 0);
    } finally { await f.close(); }
  }
  for (const [name, mutation] of [
    ['attempt changed before commit', (f: any) => f.store.put('subagent-task', f.owner,
      { ...f.task, runtimeAttempt: { ...f.task.runtimeAttempt, id: randomUUID() } })],
    ['Main grant revoked before commit', (f: any) => f.store.put('project', f.owner,
      { ...f.store.get('project', f.task.projectId, f.owner), access: 'read' })],
    ['private grant revoked before commit', (f: any) => f.store.put('project', f.owner,
      { ...f.store.get('project', f.task.id, f.owner), access: 'read' })],
    ['user stop before commit', (f: any) => f.store.put('subagent-user-stop', f.owner, { id: f.task.id })],
    ['attempt stop before commit', (f: any) => f.store.put('subagent-attempt-stop', f.owner,
      { id: digest({ owner: f.owner, taskId: f.task.id, attemptId: f.task.runtimeAttempt.id }) })],
    ['receipt damaged before commit', (f: any) => { f.receipt.fileSha256 = sha('foreign document'); }],
    ['record damaged before commit', (f: any) => { f.record.report.summary = 'forged report'; }],
    ['snapshot damaged before commit', (f: any) => { f.snapshot.sha256 = sha('foreign snapshot'); }],
    ['task publication fails', (f: any) => f.store.db.exec(
      `CREATE TRIGGER reject_local_asset_receipt BEFORE UPDATE ON records WHEN NEW.kind='subagent-task' AND json_extract(NEW.data,'$.assetProduction') IS NOT NULL BEGIN SELECT RAISE(ABORT,'authored local CAS failure'); END;`)],
  ] as const) {
    const f = await fixture(async (ctx, f) => {
      const result = await f.production(ctx).tool.execute('local-rejected-commit', args, ctx.signal);
      assert.equal(value(result).submitted, false);
      assert.equal(f.store.list(gameAssetProductionKind, f.owner).length, 0);
      assert.equal(f.service.get(f.owner, ctx.task.projectId, ctx.task.id).assetProduction, undefined);
      throw Error('Expected local transactional commit rejection');
    }, mutation);
    try {
      const task = await f.wait(); assert.equal(task.status, 'interrupted', task.summary);
      assert.equal(task.assetProduction, undefined); assert.equal(task.branchSha256, undefined);
      assert.deepEqual(task.changes, []);
      assert.equal(f.store.list(gameAssetProductionKind, f.owner).length, 0);
      await assert.rejects(f.service.verify(f.owner, f.project.id, f.parent.id, f.taskId));
      await assert.rejects(f.service.merge(f.owner, f.project.id, f.parent.id, f.taskId, signal()));
      passed(name + ': no partial archive, pointer, verification or merge');
    } finally { await f.close(); }
  }
}
const output = process.argv.find(arg => arg.startsWith('--output='))?.slice('--output='.length);
assert(output, 'Pass --output=<new-evidence-path>');
const files = await Promise.all(['apps/agent/game-asset-production.ts', 'apps/agent/game-media-production-batch.ts',
  'apps/agent/collaboration.ts', 'apps/agent/subagent-changes.ts', 'scripts/verify-asset-production-boundaries.mts']
  .map(async path => ({ path, sha256: sha(await readFile(path)) })));
await writeFile(output, JSON.stringify({ kind: 'authored-native-asset-production-boundaries-v1',
  checks, files, realProviderCalls: 0, generationSubmissions: 0, perceptionSubmissions: 0,
  evaluatedCaseWrites: 0, capsChanged: false, grantsAcceptance: false,
  limitations: ['Service/file provenance and lifecycle verification only; no model output quality or full-game acceptance.'],
}, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ output, checks: checks.length, sha256: sha(await readFile(output)), grantsAcceptance: false }));
