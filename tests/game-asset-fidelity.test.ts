import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type {
  AgentGoal,
  Asset,
  GenerationJob,
  Project,
  Run,
  Session,
  ToolDetail,
} from '../packages/shared/types.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { SubagentDispositionReceipt } from '../packages/shared/subagent-disposition.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import type { GenerationPromptReviewResult } from '../apps/agent/generation-prompt-review.ts';
import {
  assetPromptReviewVersion,
  assetPromptReviewLegacyVersion,
} from '../packages/shared/generation-prompt-review.ts';
import {
  observeGameAssetFidelity,
  GAME_ASSET_FIDELITY_CLAIM,
  GAME_ASSET_FIDELITY_RECEIPT,
  gameAssetFidelityIndexVersion,
  type GameAssetFidelityCandidate,
  type GameAssetFidelityOptions,
} from '../apps/agent/game-asset-fidelity.ts';
import {
  recoveryDigest,
  SUBAGENT_ATTEMPT_KIND,
  type SubagentExecutionAttempt,
} from '../apps/agent/subagent-recovery.ts';
import { readAssetRemediationWork } from '../apps/agent/asset-remediation.ts';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const at = '2026-11-04T00:00:00.000Z';

async function publishRemediationFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  review?: GameAssetFidelityOptions['review'],
) {
  const options = await f.options(review),
    observation = await observeGameAssetFidelity(options);
  assert(observation.publishable);
  const store = f.store(),
    goal = store.get<AgentGoal>('agent-goal', f.goalId, f.ownerId)!;
  store.put('agent-goal', f.ownerId, {
    ...goal,
    runtime: { ...goal.runtime!, sourceVersion: options.source.sha256 },
  });
  const body = {
    version: 'main-run-asset-fidelity-v1',
    projectId: f.projectId,
    sessionId: f.sessionId,
    runId: f.runId,
    goalId: f.goalId,
    contractHash: f.goal.contractHash,
    sourceSha256: observation.sourceSha256,
    text: observation.text,
    receiptRef: observation.receiptRef,
    at,
  };
  store.put('main-run-asset-fidelity', f.ownerId, {
    id: f.runId,
    ...body,
    sha256: sha(JSON.stringify(body)),
  });
  return store.get<AgentGoal>('agent-goal', f.goalId, f.ownerId)!;
}

test('verified current intrinsic revisions become a bounded read-only artist task without spending, changing Goal or clearing old unknowns', async (t) => {
  const f = await fixture(t);
  await f.add();
  const goal = await publishRemediationFixture(f),
    store = f.store();
  store.put('image-observation-intent', f.ownerId, {
    id: 'old-unknown',
    requestId: 'old-unknown',
    state: 'unknown',
  });
  const before = JSON.stringify(
    store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
  );
  const work = readAssetRemediationWork({ store, owner: f.ownerId, goal });
  assert(work);
  assert.equal(work.phase, 'art-production');
  assert.equal(work.candidateCount, 1);
  assert.equal(work.candidates[0].assetSha256, f.jobs[0].asset!.sha256);
  assert.equal(work.candidates[0].deviations.length, 1);
  assert.equal(work.grantsPermissions, false);
  assert.equal(work.grantsCompletion, false);
  assert.equal(work.progressGranted, false);
  assert.equal(work.submitsMedia, false);
  assert.equal(
    JSON.stringify(
      store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(),
    ),
    before,
  );
  assert(Buffer.byteLength(JSON.stringify(work)) <= 8000);
});

test('renderer changes need fresh presence but never buy another material work identity; new asset bytes do', async (t) => {
  const f = await fixture(t);
  await f.add();
  let goal = await publishRemediationFixture(f);
  const read = () => readAssetRemediationWork({ store: f.store(), owner: f.ownerId, goal });
  const first = read();
  assert(first);
  await writeFile(
    join(f.project.root, 'unrelated-render.js'),
    'changed alpha in a different renderer',
  );
  goal = f.store().put('agent-goal', f.ownerId, {
    ...goal,
    runtime: { ...goal.runtime!, sourceVersion: (await f.source()).sha256 },
  });
  assert.equal(read(), undefined, 'old snapshot cannot assert current file presence');
  goal = await publishRemediationFixture(f);
  const again = read();
  assert(again);
  assert.equal(again.workKey, first.workKey);
  const marker = f.store().get<any>('main-run-asset-fidelity', f.runId, f.ownerId)!;
  const { id, sha256: _seal, ...body } = marker;
  body.at = '2026-11-06T00:00:00.000Z';
  f.store().put('main-run-asset-fidelity', f.ownerId, {
    id,
    ...body,
    sha256: sha(JSON.stringify(body)),
  });
  assert.equal(read()!.workKey, first.workKey, 'a new clock is not a new remediation method');
  await f.add(9);
  goal = await publishRemediationFixture(f);
  assert.notEqual(read()!.workKey, first.workKey, 'new actual reviewed bytes change the work');
});

test('bounded artist handoff retains a concrete defect for each included asset and exposes omitted original review details', async (t) => {
  const f = await fixture(t);
  for (let n = 0; n < 6; n++) await f.add(n);
  const review: GameAssetFidelityOptions['review'] = async (candidate) => {
    const result = f.result(candidate);
    result.review!.deviations = Array.from({ length: 8 }, (_, n) => ({
      aspect: 'identity-' + n,
      observed: '原视频可见轮廓和坐骑，并非按角色名称推测。'.repeat(7),
      requested: '候选素材改变了身体和装饰，需依据原帧修订。'.repeat(7),
      reason: '原图与素材存在可见差异。',
      evidenceIds: ['reference-0', 'input-anchor'],
    }));
    return result;
  };
  // The real observer intentionally admits one new review per checkpoint.
  for (let n = 0; n < 5; n++) await publishRemediationFixture(f, review);
  const goal = await publishRemediationFixture(f, review);
  const work = readAssetRemediationWork({ store: f.store(), owner: f.ownerId, goal })!;
  assert(work.candidates.length >= 2);
  assert.equal(work.candidateCount, 6);
  assert.equal(work.omittedCandidates, 6 - work.candidates.length);
  for (const item of work.candidates) {
    assert(item.deviations.length >= 1, 'later hero defects must not be erased to empty arrays');
    assert.equal(item.deviationCount, 8);
    assert.equal(item.omittedDeviations, 8 - item.deviations.length);
    assert.deepEqual(item.readReview, {
      tool: 'get_perception_result',
      parameters: { jobId: item.reviewJobId },
    });
    assert(item.deviations[0].observed.startsWith('原视频可见'));
  }
  assert(Buffer.byteLength(JSON.stringify(work)) <= 8000);
});

test('missing/corrupt/stale and foreign marker or original reference facts cannot route material work', async (t) => {
  const f = await fixture(t);
  await f.add();
  const goal = await publishRemediationFixture(f),
    store = f.store();
  const original = store.get<any>('main-run-asset-fidelity', f.runId, f.ownerId)!;
  const read = (owner: string = f.ownerId) => readAssetRemediationWork({ store, owner, goal });
  assert.equal(read('foreign-owner'), undefined);
  for (const patch of [
    { sha256: '0'.repeat(64) },
    { sourceSha256: sha('stale source') },
    { projectId: 'foreign' },
    { contractHash: sha('foreign goal') },
    { runId: 'foreign' },
    { text: '{' },
  ]) {
    store.put('main-run-asset-fidelity', f.ownerId, { ...original, ...patch });
    assert.equal(read(), undefined, JSON.stringify(patch));
  }
  store.put('main-run-asset-fidelity', f.ownerId, original);
  store.put('agent-goal', f.ownerId, { ...goal, status: 'paused' });
  assert.equal(read(), undefined);
  store.put('agent-goal', f.ownerId, { ...goal, creditState: { status: 'unknown' } });
  assert.equal(read(), undefined);
  store.put('agent-goal', f.ownerId, goal);
  store.put('project', f.ownerId, { ...f.project, access: 'read' });
  assert.equal(read(), undefined);
  store.put('project', f.ownerId, f.project);
  store.remove('reference-media', f.ref.id, f.ownerId);
  assert.equal(read(), undefined);
});

test('healthy or unreviewed art roles retain ownership; cancelled roles are never revived or changed by Main routing', async (t) => {
  const f = await fixture(t);
  await f.add();
  const goal = await publishRemediationFixture(f),
    store = f.store();
  const task = {
    id: randomUUID(),
    projectId: f.projectId,
    sessionId: f.sessionId,
    goalBinding: { goalId: goal.id, contractHash: goal.contractHash },
    role: { id: 'assets', kind: 'implementer', capabilities: ['image'] },
    status: 'running',
  };
  store.put('subagent-task', f.ownerId, task);
  const read = () => readAssetRemediationWork({ store, owner: f.ownerId, goal });
  assert.equal(read(), undefined);
  store.put('subagent-task', f.ownerId, { ...task, status: 'reported' });
  assert.equal(read(), undefined);
  const cancelled = { ...task, status: 'cancelled', cancellation: { origin: 'user' } };
  store.put('subagent-task', f.ownerId, cancelled);
  assert(read(), 'Main may use its existing tools; this is not a new assets child');
  assert.deepEqual(store.get('subagent-task', task.id, f.ownerId), cancelled);
});

test('an idle deferred manifest leaves the current image revision visible to Main without closing the old delivery', async (t) => {
  const f = await fixture(t);
  await f.add();
  const goal = await publishRemediationFixture(f),
    store = f.store();
  const read = (deferral?: SubagentDispositionReceipt) =>
    readAssetRemediationWork({ store, owner: f.ownerId, goal, idleSourceDeferral: () => deferral });
  const before = read()!;
  const path = 'handoffs/assets/previous-batch/manifest.json';
  const task = {
    id: randomUUID(),
    projectId: f.projectId,
    sessionId: f.sessionId,
    status: 'reported',
    orchestrationId: sha('original dispatch'),
    goalBinding: { goalId: goal.id, contractHash: goal.contractHash },
    writePaths: ['handoffs/assets/'],
    role: {
      id: 'assets',
      kind: 'implementer',
      writePaths: ['handoffs/assets/'],
      capabilities: ['project', 'image', 'audio'],
      deliveryContract: 'Manifest scoped to the private asset handoff',
    },
    acceptance: 'Manifest scoped to the private asset handoff',
  };
  const stubHostDeferral = (path: string, kind = 'added') =>
    ({ id: sha('defer receipt'), witness: { manifest: { files: [{ path, kind }] } } }) as
      SubagentDispositionReceipt;
  const deferral = stubHostDeferral(path);
  store.put('subagent-task', f.ownerId, task);
  assert.equal(read(), undefined, 'the reported state alone never clears the role');
  assert.equal(read(stubHostDeferral('assets/hero.png')), undefined);
  assert.equal(read(stubHostDeferral(path, 'modified')), undefined);
  const work = read(deferral)!;
  assert.deepEqual(work.deferredHandoff, { taskId: task.id, receiptRef: deferral.id, count: 1 });
  assert.equal(work.workKey, before.workKey, 'a defer receipt does not buy another generation');
  assert.equal(work.grantsCompletion, false);
  assert.equal(work.submitsMedia, false);
  assert.deepEqual(store.get('subagent-task', task.id, f.ownerId), task);
  for (const status of ['queued', 'running', 'verified']) {
    store.put('subagent-task', f.ownerId, { ...task, status });
    assert.equal(read(deferral), undefined);
  }
  store.put('subagent-task', f.ownerId, { ...task, goalBinding: { ...task.goalBinding, goalId: 'old' } });
  assert.equal(read(deferral), undefined);
});

test('a shared decomposition prompt cannot give another layer a revise verdict', async (t) => {
  const f = await fixture(t);
  const hero = await f.add(0, undefined, 'decompose_reference_image');
  const old = await observeGameAssetFidelity(await f.options(async (c) => f.result(c, 'revise')));
  assert.equal(JSON.parse(old.text).items[0].decision, 'revise');
  const enemy = await f.add();
  const referenceAssetId = randomUUID();
  const baseAsset = { ...hero.asset, id: randomUUID(), sha256: sha('unimported base canvas') };
  const options = await f.options(async () => {
    assert.fail('the shared request must not buy a per-layer review');
  });
  options.jobs = [
    {
      ...hero.job,
      asset: baseAsset,
      sourceReferenceAssetId: referenceAssetId,
      sourceReferenceSha256: sha('original frame'),
      layers: [
        { zIndex: 0, size: '100x100', asset: baseAsset },
        { zIndex: 1, boundingBox: { absolute: [10, 10, 40, 40], normalized: [100, 100, 400, 400] }, asset: hero.asset },
        { zIndex: 2, boundingBox: { absolute: [50, 50, 90, 90], normalized: [500, 500, 900, 900] }, asset: enemy.asset },
      ],
    },
  ];
  const observed = await observeGameAssetFidelity(options);
  const index = JSON.parse(observed.text);
  assert(observed.publishable);
  assert.equal(index.version, gameAssetFidelityIndexVersion);
  assert.deepEqual(index.items, []);
  assert.equal(index.layerReview.status, 'needs-scoped-comparison');
  assert.equal(index.layerReview.count, 2);
  assert.deepEqual(index.layerReview.candidates.map(({ compare }: any) => compare), [
    { tool: 'analyze_attachment', parameters: { assetId: hero.asset.id, referenceAssetId } },
    { tool: 'analyze_attachment', parameters: { assetId: enemy.asset.id, referenceAssetId } },
  ]);
  assert.equal(observed.diagnostics.reviewed, 0);
  assert(f.store().get(GAME_ASSET_FIDELITY_RECEIPT, old.receiptRef!, f.ownerId));
});

test('scoped decomposition observations reach a separate artist investigation without inventing a revise verdict or another provider job', async (t) => {
  const f = await fixture(t);
  const hero = await f.add(0, undefined, 'decompose_reference_image');
  const enemy = await f.add();
  const referenceAssetId = randomUUID();
  const base = { ...hero.asset, id: randomUUID(), sha256: sha('unimported canvas') };
  const options = await f.options(async () => {
    assert.fail('a decomposition observation cannot trigger an ordinary prompt review');
  });
  options.jobs = [{
    ...hero.job,
    asset: base,
    sourceReferenceAssetId: referenceAssetId,
    sourceReferenceSha256: sha('original layer frame'),
    layers: [
      { zIndex: 0, size: '100x100', asset: base },
      { zIndex: 1, boundingBox: { absolute: [10, 10, 40, 40] }, asset: hero.asset },
      { zIndex: 2, boundingBox: { absolute: [50, 50, 90, 90] }, asset: enemy.asset },
    ],
  }];
  const reviewJobId = randomUUID();
  let binding: 'exact' | 'changed-source' | 'unknown' | 'no-crop' = 'exact';
  options.layerReviews = async (pairs) => pairs.map((pair) => ({
    assetId: pair.assetId,
    referenceAssetId: pair.referenceAssetId,
    status: pair.assetId === hero.asset.id && binding !== 'unknown' ? 'completed' : 'unknown',
    jobId: reviewJobId,
    sourceSha256: binding === 'changed-source' ? sha('other asset') : pair.layerComparison.assetSha256,
    referenceSha256: pair.layerComparison.referenceSha256,
    outputSha256: sha('original native layer observation'),
    purpose: 'vision',
    terminalUpdatedAt: at,
    observationExcerpt: '原帧遮挡下武器不可辨；图层右侧另有分离残片，须核对实际显示。',
    exactReferenceCrop: binding !== 'no-crop',
    coordinateMapping: 'aspect-matched-scale',
  }));
  const before = JSON.stringify(f.store().db.prepare('SELECT * FROM records ORDER BY kind,id').all());
  const observed = await observeGameAssetFidelity(options);
  const work = (observed as any).layerWork;
  assert(work, 'completed scoped layers must reach the artist working context even when items=[]');
  assert.equal(work.protocol, 'game-layer-investigation-v1');
  assert.equal(work.phase, 'art-production');
  assert.equal(work.candidates.length, 1);
  assert.equal(work.candidates[0].assetId, hero.asset.id);
  assert.equal(work.candidates[0].assetSha256, hero.asset.sha256);
  assert.equal(work.candidates[0].readReview.parameters.jobId, reviewJobId);
  assert.equal(work.candidates[0].layer.generationJobId, hero.job.id);
  assert.equal(work.grantsPermissions, false);
  assert.equal(work.grantsCompletion, false);
  assert.equal(work.progressGranted, false);
  assert.equal(work.submitsMedia, false);
  assert.equal(work.grantsReplay, false);
  assert.equal(work.grantsSpending, false);
  assert.equal(work.decision, undefined);
  assert.deepEqual(JSON.parse(observed.text).items, []);
  assert.match(work.instruction, /不预设.*返工/);
  assert.equal(JSON.stringify(f.store().db.prepare('SELECT * FROM records ORDER BY kind,id').all()), before);
  assert(Buffer.byteLength(JSON.stringify(work)) <= 8000);
  const restarted = await observeGameAssetFidelity({ ...options, runId: options.runId });
  assert.equal((restarted as any).layerWork.workKey, work.workKey);
  for (const invalid of ['changed-source', 'unknown', 'no-crop'] as const) {
    binding = invalid;
    const rejected = await observeGameAssetFidelity(options);
    assert.equal((rejected as any).layerWork, undefined, invalid);
  }
});

test('an invented revise index cannot replace a sealed aligned or uncertain original verdict', async (t) => {
  const f = await fixture(t);
  await f.add();
  const options = await f.options(async (c) => f.result(c, 'aligned'));
  const observation = await observeGameAssetFidelity(options);
  const store = f.store(),
    goal = store.put('agent-goal', f.ownerId, {
      ...f.goal,
      runtime: { sourceVersion: options.source.sha256 } as AgentGoal['runtime'],
    });
  const index = JSON.parse(observation.text);
  index.items[0].decision = 'revise';
  const body = {
    version: 'main-run-asset-fidelity-v1',
    projectId: f.projectId,
    sessionId: f.sessionId,
    runId: f.runId,
    goalId: f.goalId,
    contractHash: goal.contractHash,
    sourceSha256: options.source.sha256,
    text: JSON.stringify(index),
    at,
  };
  store.put('main-run-asset-fidelity', f.ownerId, {
    id: f.runId,
    ...body,
    sha256: sha(JSON.stringify(body)),
  });
  assert.equal(readAssetRemediationWork({ store, owner: f.ownerId, goal }), undefined);
});
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lightmao-fidelity-')));
  let store = new Store(join(root, 'test.sqlite'));
  const ownerId = randomUUID(),
    projectId = randomUUID(),
    sessionId = randomUUID(),
    runId = randomUUID(),
    goalId = randomUUID();
  const project: Project = {
    id: projectId,
    name: 'Read-only material evidence',
    description: '',
    engine: 'Web',
    root: join(root, 'game'),
    createdAt: at,
    access: 'write',
  };
  await mkdir(project.root);
  const ref: ReferenceMedia = {
    id: randomUUID(),
    projectId,
    name: 'Chosen canonical source',
    kind: 'video',
    mime: 'video/quicktime',
    bytes: 12345,
    sha256: sha('original selected video'),
    status: 'ready',
    frames: [],
    audios: [],
    createdAt: at,
  } as ReferenceMedia;
  const goal: AgentGoal = {
    id: goalId,
    projectId,
    sessionId,
    objective: 'Faithfully reproduce the selected source',
    provider: 'ark',
    evidencePolicy: 'playtest',
    status: 'active',
    maxRounds: 100,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    evidence: [],
    contractHash: sha('canonical contract'),
    currentRunId: runId,
  };
  const run: Run = {
    id: runId,
    projectId,
    sessionId,
    goalId,
    mode: 'ark',
    workMode: 'goal',
    status: 'running',
    prompt: 'Simple source replica request',
    startedAt: at,
    text: '',
    referenceIds: [ref.id],
  };
  const session: Session = {
    id: sessionId,
    projectId,
    title: 'Private fixture',
    messages: [],
    transcript: [],
    status: 'running',
    createdAt: at,
    updatedAt: at,
    activeRunId: runId,
  };
  for (const [kind, value] of [
    ['project', project],
    ['session', session],
    ['agent-goal', goal],
    ['run', run],
    ['reference-media', ref],
  ] as const)
    store.put(kind, ownerId, value);
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
  });
  const runIds = new Set([runId]),
    jobs: GenerationJob[] = [],
    originals = new Map<string, string>();
  const source = () => snapshotEngineProject(project.root, false, false);
  async function add(
    index = jobs.length,
    actor = { projectId, sessionId, runId },
    operation = 'generate_image',
  ) {
    const bytes = encodePng({
      width: 2,
      height: 2,
      data: new Uint8Array([index + 1, 40, 50, 255, 0, 0, 0, 0, 40, 90, 70, 255, 20, 20, 150, 255]),
    });
    const asset: Asset = {
      id: randomUUID(),
      projectId,
      name: 'actual asset ' + index,
      mime: 'image/png',
      size: bytes.length,
      sha256: sha(bytes),
      createdAt: at,
    };
    const prompt = `Keep actual silhouette and source composition ${index}. Private original candidate prompt.`;
    const callId = randomUUID(),
      job: GenerationJob = {
        id: randomUUID(),
        projectId,
        sessionId: actor.sessionId,
        requestId: actor.runId + ':' + callId,
        kind: 'image',
        name: 'Existing generation ' + index,
        model: 'fixture-no-provider',
        status: 'completed',
        createdAt: new Date(Date.parse(at) + index).toISOString(),
        updatedAt: at,
        promptSha256: sha(prompt),
        asset,
      };
    const archive = new ToolContextArchive(store);
    const detail = archive.save(
      { ownerId, ...actor },
      { id: callId, name: operation, arguments: { name: job.name, prompt: '  ' + prompt + '  ' } },
      {
        content: [{ type: 'text', text: JSON.stringify({ jobId: job.id, status: 'created' }) }],
        details: {},
      },
      false,
      at,
    );
    await mkdir(join(project.root, 'assets'), { recursive: true });
    await writeFile(join(project.root, 'assets/' + index + '.png'), bytes);
    jobs.push(job);
    originals.set(detail.id, store.get<{ text: string }>('tool-payload', detail.id, ownerId)!.text);
    return { job, asset, prompt, detail, bytes };
  }
  const result = (
    candidate: GameAssetFidelityCandidate,
    decision: GenerationPromptReviewResult['decision'] = 'revise',
  ): GenerationPromptReviewResult => {
    const image = {
      version: 'perception-image-transport-v1' as const,
      original: {
        sha256: candidate.asset.sha256,
        bytes: candidate.asset.size,
        mime: 'image/png' as const,
      },
      encoded: {
        sha256: candidate.asset.sha256,
        bytes: candidate.asset.size,
        mime: 'image/png' as const,
      },
      method: 'original' as const,
      alpha: 'unchanged' as const,
    };
    const referenceVersion = sha('real reference and anchor identity ' + candidate.asset.sha256);
    return {
      decision,
      policyVersion: assetPromptReviewVersion,
      sourceVersion: candidate.job.promptSha256!,
      referenceVersion,
      jobId: randomUUID(),
      requestId: 'existing-review:' + candidate.job.id,
      refs: [
        {
          referenceId: ref.id,
          sourceSha256: ref.sha256,
          sourceBytes: ref.bytes,
          totalFrames: 1,
          omittedFrames: 0,
          selected: [
            { frameId: 'frame-0', evidenceId: 'reference-0', seconds: 0, transport: image },
          ],
        },
      ],
      proof: {
        intentId: sha('intent ' + candidate.job.id),
        intentSha256: sha('original review intent bytes'),
        inputSha256: sha('actual input manifest'),
        contextSha256: sha('original review context'),
        referenceVersion,
        receiptRef: sha('original review response ' + candidate.job.id),
        anchor: { assetId: candidate.asset.id, transport: image },
      },
      ...(decision === 'revise' || decision === 'aligned' || decision === 'uncertain'
        ? {
            review: {
              decision,
              preserved: [
                {
                  aspect: 'Source identity',
                  observation: 'The selected reference and candidate share the same subject.',
                  evidenceIds: ['reference-0', 'input-anchor'],
                },
              ],
              deviations:
                decision === 'revise'
                  ? [
                      {
                        aspect: 'Composition',
                        observed: 'Candidate changes the selected scene.',
                        requested: 'Preserve the actual canonical composition.',
                        reason: 'The two actual evidence images show different structure.',
                        evidenceIds: ['reference-0', 'input-anchor'],
                      },
                    ]
                  : [],
              uncertainties:
                decision === 'uncertain' ? ['Occluded regions cannot be compared.'] : [],
              permittedAdaptations: [],
            },
          }
        : {}),
      noImageGeneration: true,
      grantsAcceptance: false,
    };
  };
  const options = async (
    review: GameAssetFidelityOptions['review'] = async (c) => result(c),
  ): Promise<GameAssetFidelityOptions> => ({
    store,
    ownerId,
    projectId,
    sessionId,
    runId,
    goalId,
    contractHash: goal.contractHash!,
    source: await source(),
    jobs,
    runIds,
    referenceSources: [{ id: ref.id, sha256: ref.sha256 }],
    review,
    currentSource: source,
  });
  const restart = () => {
    store.close();
    store = new Store(join(root, 'test.sqlite'));
  };
  return {
    root,
    store: () => store,
    ownerId,
    projectId,
    sessionId,
    runId,
    goalId,
    project,
    goal,
    run,
    session,
    ref,
    runIds,
    jobs,
    originals,
    add,
    result,
    options,
    source,
    restart,
  };
}

async function seedLegacyClaim(
  f: Awaited<ReturnType<typeof fixture>>,
  a: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['add']>>,
  decision: 'unknown' | 'revise' = 'unknown',
) {
  const options = await f.options();
  const scope = {
    ownerId: options.ownerId,
    projectId: options.projectId,
    sessionId: options.sessionId,
    goalId: options.goalId,
    contractHash: options.contractHash,
    referenceSources: options.referenceSources,
  };
  const hash = (value: unknown) => sha(JSON.stringify(value));
  const identity = hash({
    version: 'game-asset-fidelity-v1',
    ...scope,
    jobId: a.job.id,
    assetId: a.asset.id,
    assetSha256: a.asset.sha256,
    promptSha256: a.job.promptSha256,
  });
  const claim = {
    ...scope,
    id: identity,
    version: 'game-asset-fidelity-v1',
    jobId: a.job.id,
    requestId: a.job.requestId,
    assetId: a.asset.id,
    assetSha256: a.asset.sha256,
    promptSha256: a.job.promptSha256,
    producerArchiveRef: a.detail.id,
    producerPayloadSha256: a.detail.sha256,
    sourceSha256: options.source.sha256,
    runId: f.runId,
  };
  const candidate = {
    job: a.job,
    asset: a.asset,
    prompt: a.prompt,
    producerArchiveRef: a.detail.id,
    producerPayloadSha256: a.detail.sha256,
  };
  const result = f.result(candidate, decision);
  delete result.policyVersion;
  const sealed = { id: identity, sha256: hash(claim), value: claim };
  const receipt = {
    id: identity + ':1',
    claimRef: identity,
    claimSha256: sealed.sha256,
    sequence: 1,
    previous: null,
    runId: f.runId,
    sourceSha256: options.source.sha256,
    at,
    result,
    outcome: decision === 'unknown' ? 'unknown' : 'terminal',
    validated: true,
  };
  const saved = { id: receipt.id, sha256: hash(receipt), value: receipt };
  const head = {
    id: identity,
    claimSha256: sealed.sha256,
    sequence: 1,
    receiptRef: saved.id,
    receiptSha256: saved.sha256,
  };
  f.store().put(GAME_ASSET_FIDELITY_CLAIM, f.ownerId, sealed);
  f.store().put(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId, saved);
  f.store().put('game-asset-fidelity-head', f.ownerId, { ...head, sha256: hash(head) });
  return { identity, sealed, saved, result, candidate };
}

test('actual PNG bytes and successful producer archive qualify one asset; source-only edits reuse terminal reviews and rotate', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    b = await f.add();
  const calls: string[] = [];
  const review = async (c: GameAssetFidelityCandidate) => {
    calls.push(c.job.id);
    assert.equal(c.prompt, calls.length === 1 ? a.prompt : b.prompt);
    return f.result(c);
  };
  const first = await observeGameAssetFidelity(await f.options(review));
  assert.deepEqual(calls, [a.job.id]);
  assert.equal(first.diagnostics.reviewed, 1);
  assert.equal(first.publishable, true);
  const text = JSON.parse(first.text);
  assert.equal(text.items[0].assetSha256, a.asset.sha256);
  assert.equal(text.presence, 'snapshot-byte-match-only');
  assert.equal(text.runtimeDisplayed, 'unknown');
  assert.equal(text.grantsAcceptance, false);
  assert(!first.text.includes(a.prompt));
  await writeFile(
    join(f.project.root, 'layout.txt'),
    'A source-only layout edit cannot repay the same material review.',
  );
  const second = await observeGameAssetFidelity(await f.options(review));
  assert.notEqual(second.sourceSha256, first.sourceSha256);
  assert.deepEqual(calls, [a.job.id, b.job.id]);
  const third = await observeGameAssetFidelity(await f.options(review));
  assert.equal(third.diagnostics.reviewed, 0);
  assert.equal(JSON.parse(third.text).items.length, 2);
  assert.equal(calls.length, 2);
  await rm(join(f.project.root, 'assets/0.png'));
  const fourth = await observeGameAssetFidelity(await f.options(review));
  assert.equal(
    JSON.parse(fourth.text).items.length,
    1,
    'a removed historical asset is not presented as current',
  );
  assert.equal(calls.length, 2);
  for (const [ref, raw] of f.originals)
    assert.equal(f.store().get<{ text: string }>('tool-payload', ref, f.ownerId)!.text, raw);
  for (const kind of [GAME_ASSET_FIDELITY_CLAIM, GAME_ASSET_FIDELITY_RECEIPT]) {
    const row = f.store().list<any>(kind, f.ownerId)[0];
    assert.equal(sha(JSON.stringify(row.value)), row.sha256);
    assert.throws(() => f.store().put(kind, f.ownerId, { ...row, sha256: 'wrong' }), /immutable/);
    assert.throws(() => f.store().remove(kind, row.id, f.ownerId), /immutable/);
  }
});

test('pending and unknown reconcile the same identity across restart before another asset can be reviewed', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    b = await f.add();
  const calls: string[] = [];
  const review = async (c: GameAssetFidelityCandidate) => {
    calls.push(c.job.id);
    return f.result(c, calls.length === 1 ? 'pending' : calls.length === 2 ? 'unknown' : 'revise');
  };
  const first = await observeGameAssetFidelity(await f.options(review));
  f.restart();
  const second = await observeGameAssetFidelity(await f.options(review)),
    third = await observeGameAssetFidelity(await f.options(review));
  assert.equal(first.selectedIdentity, second.selectedIdentity);
  assert.equal(second.selectedIdentity, third.selectedIdentity);
  assert.deepEqual(calls, [a.job.id, a.job.id, a.job.id]);
  const fourth = await observeGameAssetFidelity(await f.options(review));
  assert.notEqual(fourth.selectedIdentity, first.selectedIdentity);
  assert.equal(calls.at(-1), b.job.id);
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_CLAIM, f.ownerId).length, 2);
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId).length, 4);
});

test('concurrent checkpoint observers share exactly one review and one immutable receipt', async (t) => {
  const f = await fixture(t);
  await f.add();
  let calls = 0,
    release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const options = await f.options(async (c) => {
    calls++;
    await wait;
    return f.result(c);
  });
  const a = observeGameAssetFidelity(options),
    b = observeGameAssetFidelity(options);
  release();
  const [first, second] = await Promise.all([a, b]);
  assert.deepEqual(first, second);
  assert.equal(calls, 1);
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId).length, 1);
});

test('v1 terminal findings remain immutable history while v2 gets one distinct semantic claim independent of Main source edits', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    old = await seedLegacyClaim(f, a, 'revise');
  const before = JSON.stringify([old.sealed, old.saved]);
  let calls = 0;
  const review = async (candidate: GameAssetFidelityCandidate) => {
    calls++;
    return f.result(candidate);
  };
  const first = await observeGameAssetFidelity(await f.options(review));
  assert.notEqual(first.selectedIdentity, old.identity);
  assert.equal(calls, 1);
  const claim = f.store().get<any>(GAME_ASSET_FIDELITY_CLAIM, first.selectedIdentity!, f.ownerId);
  assert.equal(claim.value.reviewPolicyVersion, assetPromptReviewVersion);
  assert.equal(JSON.parse(first.text).items[0].reviewPolicyVersion, assetPromptReviewVersion);
  await writeFile(join(f.project.root, 'a-source-only-edit.js'), 'export const edit = true;');
  await observeGameAssetFidelity(await f.options(review));
  assert.equal(calls, 1);
  assert.equal(
    JSON.stringify([
      f.store().get(GAME_ASSET_FIDELITY_CLAIM, old.identity, f.ownerId),
      f.store().get(GAME_ASSET_FIDELITY_RECEIPT, old.saved.id, f.ownerId),
    ]),
    before,
  );
});

test('a v1 unknown is reconciled by original ID even after its asset is removed; no v2 review happens until its fee receipt closes', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    old = await seedLegacyClaim(f, a);
  await rm(join(f.project.root, 'assets/0.png'));
  let queries = 0,
    reviews = 0,
    closed = false;
  const reconcileLegacy: GameAssetFidelityOptions['reconcileLegacy'] = async (input) => {
    queries++;
    assert.equal(input.requestId, old.result.requestId);
    assert.equal(input.jobId, old.result.jobId);
    assert.equal(input.policyVersion, assetPromptReviewLegacyVersion);
    return {
      ...f.result(old.candidate, closed ? 'aligned' : 'unknown'),
      policyVersion: assetPromptReviewLegacyVersion,
      jobId: old.result.jobId,
      jobStatus: closed ? 'completed' : 'unknown',
    };
  };
  const review = async (candidate: GameAssetFidelityCandidate) => {
    reviews++;
    return f.result(candidate);
  };
  const options = async () => ({ ...(await f.options(review)), reconcileLegacy });
  const pending = await observeGameAssetFidelity(await options());
  assert.equal(queries, 1);
  assert.equal(reviews, 0);
  assert.equal(pending.diagnostics.legacyReconciled, false);
  assert.equal(
    JSON.parse(pending.text).items.length,
    0,
    'Removed legacy asset never becomes a current displayed asset',
  );
  closed = true;
  const done = await observeGameAssetFidelity(await options());
  assert.equal(queries, 2);
  assert.equal(reviews, 0);
  assert.equal(done.diagnostics.legacyReconciled, true);
  await f.add(1);
  const next = await observeGameAssetFidelity(await options());
  assert.equal(reviews, 1);
  assert.notEqual(next.selectedIdentity, old.identity);
  assert.deepEqual(f.store().get(GAME_ASSET_FIDELITY_CLAIM, old.identity, f.ownerId), old.sealed);
  assert.deepEqual(f.store().get(GAME_ASSET_FIDELITY_RECEIPT, old.saved.id, f.ownerId), old.saved);
});

test('missing original legacy request or a forged policy response cannot unblock a v2 model request', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    old = await seedLegacyClaim(f, a);
  let reviews = 0;
  const review = async (candidate: GameAssetFidelityCandidate) => {
    reviews++;
    return f.result(candidate);
  };
  const noReader = await observeGameAssetFidelity(await f.options(review));
  assert.equal(noReader.diagnostics.reason, 'legacy_review_pending');
  assert.equal(reviews, 0);
  await observeGameAssetFidelity({
    ...(await f.options(review)),
    reconcileLegacy: async () => ({
      ...f.result(old.candidate, 'aligned'),
      policyVersion: assetPromptReviewVersion,
      jobStatus: 'completed',
      jobId: old.result.jobId,
    }),
  });
  assert.equal(reviews, 0);
  const stillPending = await observeGameAssetFidelity(await f.options(review));
  assert.equal(stillPending.diagnostics.reason, 'legacy_review_pending');
  assert.equal(reviews, 0);
});

for (const mutation of [
  'payload-text',
  'payload-sha',
  'call',
  'archive-project',
  'archive-session',
  'is-error',
  'wrong-body-job',
  'prompt-sha',
  'excluded-run',
  'wrong-length',
  'wrong-image',
  'wrong-goal',
  'job-session',
] as const)
  test(`producer/scope/actual byte guard rejects ${mutation} before any callback`, async (t) => {
    const f = await fixture(t),
      a = await f.add(),
      store = f.store();
    const raw = store.get<{ id: string; text: string; sha256?: string }>(
      'tool-payload',
      a.detail.id,
      f.ownerId,
    )!;
    const detail = store.get<ToolDetail>('tool-detail', a.detail.id, f.ownerId)!;
    if (mutation === 'payload-text')
      store.put('tool-payload', f.ownerId, { ...raw, text: raw.text + ' ' });
    if (mutation === 'payload-sha')
      store.put('tool-payload', f.ownerId, { ...raw, sha256: sha('other') });
    if (mutation === 'call')
      store.put('tool-detail', f.ownerId, { ...detail, toolCallId: randomUUID() });
    if (mutation === 'archive-project')
      store.put('tool-detail', f.ownerId, { ...detail, projectId: randomUUID() });
    if (mutation === 'archive-session')
      store.put('tool-detail', f.ownerId, { ...detail, sessionId: randomUUID() });
    if (mutation === 'is-error') store.put('tool-detail', f.ownerId, { ...detail, isError: true });
    if (mutation === 'wrong-body-job') {
      const payload = JSON.parse(raw.text);
      payload.result.content[0].text = JSON.stringify({ jobId: randomUUID(), status: 'created' });
      const text = JSON.stringify(payload);
      store.put('tool-payload', f.ownerId, { ...raw, text });
      store.put('tool-detail', f.ownerId, {
        ...detail,
        payloadChars: text.length,
        sha256: sha(text),
      });
    }
    if (mutation === 'prompt-sha') a.job.promptSha256 = sha('different prompt');
    if (mutation === 'excluded-run') {
      const oldId = randomUUID();
      store.put('run', f.ownerId, { ...f.run, id: oldId, status: 'completed' });
      a.job.requestId = oldId + ':' + detail.toolCallId;
    }
    if (mutation === 'wrong-length') a.asset.size++;
    if (mutation === 'wrong-image')
      await writeFile(join(f.project.root, 'assets/0.png'), 'different actual bytes');
    if (mutation === 'wrong-goal') store.put('run', f.ownerId, { ...f.run, goalId: randomUUID() });
    if (mutation === 'job-session') a.job.sessionId = randomUUID();
    let calls = 0;
    const run = () =>
      f
        .options(async (c) => {
          calls++;
          return f.result(c);
        })
        .then(observeGameAssetFidelity);
    if (mutation === 'wrong-goal') await assert.rejects(run, /未通过核验/);
    else assert.equal((await run()).diagnostics.reviewed, 0);
    assert.equal(calls, 0);
    assert.equal(store.list(GAME_ASSET_FIDELITY_CLAIM).length, 0);
    assert.equal(store.list(GAME_ASSET_FIDELITY_RECEIPT).length, 0);
  });

for (const mutation of [
  'owner',
  'project',
  'session',
  'contract',
  'reference-sha',
  'reference-not-selected',
  'snapshot-hash',
  'snapshot-bytes',
] as const)
  test(`foreign/forged context ${mutation} cannot be diagnosed or persist a claim`, async (t) => {
    const f = await fixture(t);
    await f.add();
    let calls = 0;
    const o = await f.options(async (c) => {
      calls++;
      return f.result(c);
    });
    if (mutation === 'owner') o.ownerId = randomUUID();
    if (mutation === 'project') o.projectId = randomUUID();
    if (mutation === 'session') o.sessionId = randomUUID();
    if (mutation === 'contract') o.contractHash = sha('new contract');
    if (mutation === 'reference-sha') o.referenceSources[0].sha256 = sha('different video');
    if (mutation === 'reference-not-selected')
      f.store().put('run', f.ownerId, { ...f.run, referenceIds: [] });
    if (mutation === 'snapshot-hash') o.source.sha256 = sha('invented manifest');
    if (mutation === 'snapshot-bytes') o.source.totalBytes++;
    await assert.rejects(() => observeGameAssetFidelity(o));
    assert.equal(calls, 0);
    assert.equal(f.store().list(GAME_ASSET_FIDELITY_CLAIM).length, 0);
  });

for (const attempt of [false, true])
  test(`an existing cancelled child's cloud image remains diagnosable only through its bound ${attempt ? 'sealed attempt' : 'legacy task'} producer`, async (t) => {
    const f = await fixture(t),
      taskId = randomUUID();
    const task = {
      id: taskId,
      ownerId: f.ownerId,
      agentId: taskId,
      projectId: f.projectId,
      sessionId: f.sessionId,
      parentRunId: f.runId,
      goalBinding: { goalId: f.goalId, contractHash: f.goal.contractHash! },
      status: 'cancelled',
      changes: [],
    } as unknown as SubAgentTask;
    f.store().put('subagent-task', f.ownerId, task);
    const childRun = attempt ? randomUUID() : taskId;
    if (attempt) {
      const body: Omit<SubagentExecutionAttempt, 'sha256'> = {
        id: childRun,
        ownerId: f.ownerId,
        agentId: taskId,
        taskId,
        projectId: f.projectId,
        sessionId: f.sessionId,
        goalBinding: task.goalBinding,
        attempt: { id: childRun, number: 2, parentRunId: f.runId, startedAt: at },
        sourceSha256: sha('original branch baseline'),
      };
      f.store().put(SUBAGENT_ATTEMPT_KIND, f.ownerId, { ...body, sha256: recoveryDigest(body) });
    }
    f.runIds.add(childRun);
    const a = await f.add(
      0,
      { projectId: taskId, sessionId: taskId, runId: childRun },
      'decompose_reference_image',
    );
    let calls = 0;
    const observed = await observeGameAssetFidelity(
      await f.options(async (c) => {
        calls++;
        assert.equal(c.producerArchiveRef, a.detail.id);
        return f.result(c);
      }),
    );
    assert.equal(calls, 1);
    assert.equal(observed.diagnostics.eligibleAssets, 1);
    f.store().put('subagent-task', f.ownerId, {
      ...task,
      goalBinding: { goalId: randomUUID(), contractHash: f.goal.contractHash! },
    });
    const rejected = await observeGameAssetFidelity(
      await f.options(async (c) => {
        calls++;
        return f.result(c);
      }),
    );
    assert.equal(rejected.diagnostics.eligibleAssets, 0);
    assert.equal(calls, 1);
  });

for (const drift of ['source', 'goal'] as const)
  test(`a paid review result remains immutable but is withheld when ${drift} changes during callback`, async (t) => {
    const f = await fixture(t);
    await f.add();
    let original: GenerationPromptReviewResult | undefined;
    const observed = await observeGameAssetFidelity(
      await f.options(async (c) => {
        original = f.result(c);
        if (drift === 'source')
          await writeFile(join(f.project.root, 'new-layout.txt'), 'Changed concurrently');
        else
          f.store().put('agent-goal', f.ownerId, {
            ...f.goal,
            contractHash: sha('amended user goal'),
          });
        return original;
      }),
    );
    assert.equal(observed.publishable, false);
    assert.equal(observed.text, '');
    assert.equal(
      observed.diagnostics.reason,
      drift === 'source' ? 'source_changed' : 'scope_changed',
    );
    const receipt = f.store().list<any>(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId)[0];
    assert.deepEqual(receipt.value.result, original);
    assert.equal(receipt.sha256, sha(JSON.stringify(receipt.value)));
  });

test('an unknown review for a removed asset cannot silently start a different paid review', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.add();
  let calls = 0;
  const review = async (c: GameAssetFidelityCandidate) => {
    calls++;
    return f.result(c, 'unknown');
  };
  await observeGameAssetFidelity(await f.options(review));
  await rm(join(f.project.root, 'assets/0.png'));
  const result = await observeGameAssetFidelity(await f.options(review));
  assert.equal(calls, 1);
  assert.equal(result.diagnostics.reason, 'pending_asset_absent');
  const current = JSON.parse(result.text).items;
  assert.equal(current.length, 1);
  assert.equal(current[0].assetId, f.jobs[1].asset!.id);
  assert.equal(current[0].decision, 'not_reviewed');
  assert.equal(current[0].reviewJobId, null);
  assert.equal(current[0].diagnosticReceiptRef, null);
});

for (const mismatch of ['prompt', 'anchor', 'reference'] as const)
  test(`a review with a mismatched ${mismatch} proof remains unknown and cannot unlock the next asset`, async (t) => {
    const f = await fixture(t),
      a = await f.add();
    await f.add();
    const calls: string[] = [];
    const review = async (c: GameAssetFidelityCandidate) => {
      calls.push(c.job.id);
      const result = f.result(c);
      if (mismatch === 'prompt') result.sourceVersion = sha('different reviewed prompt');
      if (mismatch === 'anchor')
        result.proof!.anchor!.transport.original.sha256 = sha('different reviewed asset');
      if (mismatch === 'reference') result.refs![0].sourceSha256 = sha('different reviewed video');
      return result;
    };
    const first = await observeGameAssetFidelity(await f.options(review));
    const text = JSON.parse(first.text),
      item = text.items[0];
    assert.equal(item.decision, 'unknown');
    assert(text.details.every((entry: any) => entry.item !== 0 || !entry.differences.length));
    await observeGameAssetFidelity(await f.options(review));
    assert.deepEqual(calls, [a.job.id, a.job.id]);
    const receipt = f.store().list<any>(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId)[0];
    assert.equal(receipt.value.validated, false);
  });

test('a known failed review yields to a new asset, then may legally revalidate the same job without rewriting its failure receipt', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    b = await f.add();
  const calls: string[] = [];
  const reviewJobId = randomUUID();
  const review = async (c: GameAssetFidelityCandidate) => {
    calls.push(c.job.id);
    const result =
      calls.length === 1
        ? { ...f.result(c, 'unknown'), jobId: reviewJobId, reason: 'perception_failed' }
        : { ...f.result(c, 'aligned'), ...(c.job.id === a.job.id ? { jobId: reviewJobId } : {}) };
    result.proof!.receiptRef = sha(
      calls.length === 1
        ? 'original failed response bytes'
        : 'new legally revalidated response bytes',
    );
    return result;
  };
  const first = await observeGameAssetFidelity(await f.options(review));
  assert.equal(JSON.parse(first.text).items[0].decision, 'unknown');
  assert.equal(JSON.parse(first.text).grantsAcceptance, false);
  const original = f.store().get<any>(GAME_ASSET_FIDELITY_RECEIPT, first.receiptRef!, f.ownerId);
  await observeGameAssetFidelity(await f.options(review));
  assert.deepEqual(calls, [a.job.id, b.job.id]);
  const revalidated = await observeGameAssetFidelity(await f.options(review));
  assert.deepEqual(calls, [a.job.id, b.job.id, a.job.id]);
  const recovered = f
    .store()
    .get<any>(GAME_ASSET_FIDELITY_RECEIPT, revalidated.receiptRef!, f.ownerId);
  assert.equal(recovered.value.result.decision, 'aligned');
  assert.equal(recovered.value.result.jobId, original.value.result.jobId);
  assert.deepEqual(
    f.store().get(GAME_ASSET_FIDELITY_RECEIPT, first.receiptRef!, f.ownerId),
    original,
  );
  await observeGameAssetFidelity(await f.options(review));
  assert.equal(calls.length, 3, 'only semantic decisions are cached, after both assets have one');
});

for (const refusal of ['unavailable', 'not_started'] as const)
  test(`temporary ${refusal} preserves its original receipt, yields to new work and refreshes after permission/capacity recovers`, async (t) => {
    const f = await fixture(t),
      a = await f.add(),
      b = await f.add();
    const calls: string[] = [];
    const review = async (c: GameAssetFidelityCandidate): Promise<GenerationPromptReviewResult> => {
      calls.push(c.job.id);
      if (calls.length === 1)
        return {
          decision: refusal,
          reason:
            refusal === 'not_started'
              ? 'backend_confirmed_not_started'
              : 'review_unavailable_or_permission_changed',
          sourceVersion: c.job.promptSha256!,
          noImageGeneration: true,
          grantsAcceptance: false,
        };
      // A real in-flight request still outranks refreshing a known refusal.
      return f.result(c, calls.length === 2 ? 'pending' : 'aligned');
    };
    const first = await observeGameAssetFidelity(await f.options(review));
    const original = f.store().get<any>(GAME_ASSET_FIDELITY_RECEIPT, first.receiptRef!, f.ownerId);
    assert.equal(original.value.outcome, 'refreshable');
    f.restart();
    await observeGameAssetFidelity(await f.options(review));
    await observeGameAssetFidelity(await f.options(review));
    assert.deepEqual(calls, [a.job.id, b.job.id, b.job.id]);
    const refreshed = await observeGameAssetFidelity(await f.options(review));
    assert.equal(refreshed.selectedIdentity, first.selectedIdentity);
    assert.deepEqual(calls, [a.job.id, b.job.id, b.job.id, a.job.id]);
    assert.equal(
      f.store().get<any>(GAME_ASSET_FIDELITY_RECEIPT, refreshed.receiptRef!, f.ownerId).value.result
        .decision,
      'aligned',
    );
    assert.deepEqual(
      f.store().get(GAME_ASSET_FIDELITY_RECEIPT, first.receiptRef!, f.ownerId),
      original,
    );
    await observeGameAssetFidelity(await f.options(review));
    assert.equal(calls.length, 4);
  });

test('repeated temporary refusals rotate by actual receipt order after all fresh candidates, without starving another asset', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    b = await f.add(),
    c = await f.add();
  const calls: string[] = [];
  const review = async (
    candidate: GameAssetFidelityCandidate,
  ): Promise<GenerationPromptReviewResult> => {
    calls.push(candidate.job.id);
    return {
      decision: calls.length % 2 ? 'unavailable' : 'not_started',
      sourceVersion: candidate.job.promptSha256!,
      reason: 'temporary_configuration_or_capacity_refusal',
      noImageGeneration: true,
      grantsAcceptance: false,
    };
  };
  for (let i = 0; i < 6; i++) {
    const observed = await observeGameAssetFidelity(await f.options(review));
    assert.equal(observed.diagnostics.reviewed, 1);
  }
  assert.deepEqual(calls, [a.job.id, b.job.id, c.job.id, a.job.id, b.job.id, c.job.id]);
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_CLAIM, f.ownerId).length, 3);
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId).length, 6);
});

test('a thrown callback is preserved as unresolved and cannot become success or select a second asset', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.add();
  let calls = 0;
  const review = async (): Promise<GenerationPromptReviewResult> => {
    calls++;
    throw Error('Bearer must-never-leak');
  };
  const first = await observeGameAssetFidelity(await f.options(review));
  assert(!first.text.includes('must-never-leak'));
  assert.equal(JSON.parse(first.text).items[0].decision, 'unknown');
  const second = await observeGameAssetFidelity(await f.options(review));
  assert.equal(second.selectedIdentity, first.selectedIdentity);
  assert.equal(calls, 2);
});

test('diagnostic JSON indexes current assets before bounded details and never leaks prompt, URL or bearer data', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) await f.add();
  let calls = 0;
  const review = async (c: GameAssetFidelityCandidate) => {
    calls++;
    const result = f.result(c);
    result.review!.deviations = Array.from({ length: 8 }, () => ({
      aspect: 'Scene',
      observed:
        c.prompt + ' https://private.example.test/signed?secret=abc Bearer actual-private-token',
      requested: '保留真实参考中的角色轮廓、构图与色彩。'.repeat(25),
      reason: 'secret=do-not-expose ' + '参考事实与候选有清晰差异。'.repeat(25),
      evidenceIds: ['reference-0', 'input-anchor'],
    }));
    return result;
  };
  let observed!: Awaited<ReturnType<typeof observeGameAssetFidelity>>;
  for (let i = 0; i < 5; i++) {
    observed = await observeGameAssetFidelity(await f.options(review));
    assert(Buffer.byteLength(observed.text) <= 6000);
  }
  assert.equal(calls, 5);
  const text = JSON.parse(observed.text);
  assert.equal(text.items.length, 5);
  assert.equal(text.omitted, 5 - text.items.length);
  assert(text.details.every((item: any) => item.omittedDifferences > 0));
  assert(text.details.every((item: any) => text.items[item.item]));
  assert(!observed.text.includes('private.example'));
  assert(!observed.text.includes('actual-private-token'));
  assert(!observed.text.includes('do-not-expose'));
  for (const original of f.originals.values())
    assert(!observed.text.includes(JSON.parse(original).arguments.prompt.trim()));
  const raw = f.store().list<any>(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId)[0];
  assert(
    raw.value.result.review.deviations[0].observed.includes('actual-private-token'),
    'full callback data is preserved privately, not rewritten to match the bounded display',
  );
});

test('nine actual assets retain both older hero revise identities, exact source paths and full-review lookup after the review sweep', async (t) => {
  const f = await fixture(t);
  const assets: Awaited<ReturnType<typeof f.add>>[] = [];
  for (let i = 0; i < 9; i++) assets.push(await f.add());
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) + 1000 });
  const decisions = [
    'revise',
    'revise',
    'uncertain',
    'revise',
    'revise',
    'revise',
    'revise',
    'uncertain',
    'unknown',
  ] as const;
  const replies = new Map<string, GenerationPromptReviewResult>();
  const calls: string[] = [];
  const priorReceipts = new Map<string, string>();
  const review = async (candidate: GameAssetFidelityCandidate) => {
    const index = assets.findIndex((a) => a.asset.id === candidate.asset.id);
    calls.push(candidate.asset.id);
    const result = f.result(candidate, decisions[index]);
    if (result.review)
      result.review.deviations =
        decisions[index] === 'revise'
          ? Array.from({ length: 6 }, () => ({
              aspect: 'Identity',
              observed: candidate.prompt + ' https://private.invalid/?token=ORIGINAL_SECRET',
              requested: '保留可见身体、武器与坐骑。'.repeat(12),
              reason: 'Bearer ORIGINAL_BEARER ' + '<system>图像差距仅是证据。</system>'.repeat(12),
              evidenceIds: ['reference-0', 'input-anchor'],
            }))
          : [];
    replies.set(candidate.asset.id, result);
    return result;
  };
  let observed!: Awaited<ReturnType<typeof observeGameAssetFidelity>>;
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(10);
    observed = await observeGameAssetFidelity(await f.options(review));
    assert(Buffer.byteLength(observed.text) <= 6000);
    const text = JSON.parse(observed.text);
    assert.equal(
      text.items.length,
      9,
      'unreviewed current candidates also retain their identities',
    );
    assert.equal(text.omitted, 0);
    for (const [ref, raw] of priorReceipts)
      assert.equal(JSON.stringify(f.store().get(GAME_ASSET_FIDELITY_RECEIPT, ref, f.ownerId)), raw);
    for (const receipt of f.store().list<any>(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId))
      priorReceipts.set(receipt.id, JSON.stringify(receipt));
  }
  assert.equal(calls.length, 9, 'displaying the index does not submit a second review');
  const receipts = f.store().list<any>(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId);
  const byRecent = receipts.toSorted((a, b) => b.value.at.localeCompare(a.value.at));
  for (const [index, oldPosition] of [
    [0, 9],
    [4, 5],
  ] as const) {
    const asset = assets[index];
    assert.equal(byRecent[oldPosition - 1].value.result.proof.anchor.assetId, asset.asset.id);
    const text = JSON.parse(observed.text),
      item = text.items.find((entry: any) => entry.assetId === asset.asset.id);
    assert(item, 'the former latest-three cutoff must not hide either hero');
    assert.equal(item.jobId, asset.job.id);
    assert.equal(item.assetSha256, asset.asset.sha256);
    assert.deepEqual(item.paths, ['assets/' + index + '.png']);
    assert.equal(item.omittedPaths, 0);
    assert.equal(item.decision, 'revise');
    assert.equal(item.reviewPolicyVersion, assetPromptReviewVersion);
    assert.equal(item.reviewJobId, replies.get(asset.asset.id)!.jobId);
    const sealed = f
      .store()
      .get<any>(GAME_ASSET_FIDELITY_RECEIPT, item.diagnosticReceiptRef, f.ownerId);
    assert.equal(sealed.value.result.jobId, item.reviewJobId);
    assert.equal(sealed.value.result.proof.anchor.transport.original.sha256, item.assetSha256);
    assert.equal(sha(JSON.stringify(sealed.value)), sealed.sha256);
    assert.equal(text.readReview.tool, 'get_perception_result');
  }
  const text = JSON.parse(observed.text);
  assert.equal(text.items[0].decision, 'revise');
  assert(text.items.slice(0, 6).every((item: any) => item.decision === 'revise'));
  assert(text.details.length > 0);
  assert(
    observed.text.includes('\\u003c'),
    'untrusted prose is JSON-escaped in the system section',
  );
  assert(!observed.text.includes('<system>'));
  assert(!observed.text.includes('ORIGINAL_SECRET'));
  assert(!observed.text.includes('ORIGINAL_BEARER'));
  for (const { prompt } of assets) assert(!observed.text.includes(prompt));
  assert.equal(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId).length, 9);
  for (const [ref, raw] of f.originals)
    assert.equal(f.store().get<{ text: string }>('tool-payload', ref, f.ownerId)!.text, raw);
});

test('long escaped source aliases cannot crowd out other asset identities or their short exact paths', async (t) => {
  const f = await fixture(t);
  const assets: Awaited<ReturnType<typeof f.add>>[] = [];
  for (let i = 0; i < 9; i++) assets.push(await f.add());
  const segment = '<"'.repeat(45),
    directory = 'assets/' + Array.from({ length: 4 }, () => segment).join('/'),
    longPath = directory + '/actual.png';
  await mkdir(join(f.project.root, directory), { recursive: true });
  await writeFile(join(f.project.root, longPath), assets[0].bytes);
  await rm(join(f.project.root, 'assets/0.png'));
  let calls = 0;
  const review = async (candidate: GameAssetFidelityCandidate) => {
    calls++;
    return f.result(candidate);
  };
  let observed!: Awaited<ReturnType<typeof observeGameAssetFidelity>>;
  for (let i = 0; i < 9; i++) observed = await observeGameAssetFidelity(await f.options(review));
  const text = JSON.parse(observed.text);
  assert.equal(text.items.length, 9);
  assert.equal(text.omitted, 0);
  assert(Buffer.byteLength(observed.text) <= 6000);
  for (let i = 1; i < 9; i++) {
    const item = text.items.find((item: any) => item.assetId === assets[i].asset.id);
    assert.deepEqual(item.paths, ['assets/' + i + '.png']);
    assert.equal(item.omittedPaths, 0);
  }
  const verbose = text.items.find((item: any) => item.assetId === assets[0].asset.id);
  assert.equal(verbose.omittedPaths, 1);
  assert.deepEqual(verbose.paths, []);
  const before = JSON.stringify(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId));
  await writeFile(join(f.project.root, 'source-only.js'), 'const layout = true;');
  f.restart();
  const cached = await observeGameAssetFidelity(await f.options(review));
  assert.equal(calls, 9, 'a larger index does not restart completed review work');
  assert.equal(JSON.parse(cached.text).items.length, 9);
  assert.equal(JSON.stringify(f.store().list(GAME_ASSET_FIDELITY_RECEIPT, f.ownerId)), before);
});

test('large current candidate sets report exact omissions rather than a false complete list', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 40; i++) await f.add();
  let calls = 0;
  const observed = await observeGameAssetFidelity(
    await f.options(async (candidate) => {
      calls++;
      return f.result(candidate);
    }),
  );
  const text = JSON.parse(observed.text);
  assert.equal(calls, 1);
  assert.equal(text.eligibleAssets, 40);
  assert(text.items.length > 3 && text.items.length < 40);
  assert.equal(text.omitted, 40 - text.items.length);
  assert.equal(observed.diagnostics.included, text.items.length);
  assert.equal(observed.diagnostics.omitted, text.omitted);
  assert(Buffer.byteLength(observed.text) <= 6000);
  for (const item of text.items.filter((item: any) => item.decision === 'not_reviewed')) {
    assert.equal(item.status, 'not_reviewed');
    assert.equal(item.reviewPolicyVersion, null);
    assert.equal(item.reviewJobId, null);
    assert.equal(item.diagnosticReceiptRef, null);
  }
});

test('an unresolved legacy receipt does not populate current-policy index decisions or review pointers', async (t) => {
  const f = await fixture(t),
    a = await f.add(),
    old = await seedLegacyClaim(f, a);
  const original = JSON.stringify([old.sealed, old.saved]);
  let reviews = 0;
  const options = await f.options(async (candidate) => {
    reviews++;
    return f.result(candidate);
  });
  options.reconcileLegacy = async () => old.result;
  const observed = await observeGameAssetFidelity(options);
  assert.equal(
    reviews,
    0,
    'unresolved original fee receipt still blocks current-policy evaluation',
  );
  const text = JSON.parse(observed.text),
    item = text.items[0];
  assert.equal(text.reviewPolicyVersion, assetPromptReviewVersion);
  assert.equal(text.items.length, 1);
  assert.equal(item.assetId, a.asset.id);
  assert.deepEqual(item.paths, ['assets/0.png']);
  assert.equal(item.decision, 'not_reviewed');
  assert.equal(item.reviewPolicyVersion, null);
  assert.equal(item.reviewJobId, null);
  assert.equal(item.diagnosticReceiptRef, null);
  assert.equal(
    JSON.stringify([
      f.store().get(GAME_ASSET_FIDELITY_CLAIM, old.identity, f.ownerId),
      f.store().get(GAME_ASSET_FIDELITY_RECEIPT, old.saved.id, f.ownerId),
    ]),
    original,
  );
});
