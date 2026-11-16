import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Agent } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, GenerationJob, PlaytestJob, Project, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { catalog } from '../packages/shared/catalog.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { readSubagentIntake } from '../apps/agent/subagent-intake.ts';
import { seedSubagentDispositionTool } from '../apps/api/subagent-disposition-migration.ts';
import { nextWindowGuidance } from '../apps/agent/next-window-guidance.ts';
import { SOURCE_DELIVERY_CONTEXT_BYTES } from '../apps/agent/subagent-source-delivery-context.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import {
  observeSubagentDispositionWork,
  hasUnreviewedDispositionIntake,
} from '../apps/agent/subagent-disposition-work-host.ts';
import {
  selectSubagentDispositionWork,
  dispositionWorkRequestPayload,
  type SubagentDispositionWorkScope,
  type SelectedSubagentDispositionWork,
} from '../apps/agent/subagent-disposition-work.ts';
import {
  SUBAGENT_REASSESSMENT_ATTEMPT_KIND,
  recordSubagentDispositionReassessmentAttempt,
} from '../apps/agent/subagent-disposition-reassessment.ts';
import {
  confirmSubagentSourceExternalScope,
  type HostPendingExternal,
} from '../apps/agent/subagent-external-scope.ts';
import { readSubagentReadinessReassessment } from '../apps/agent/subagent-disposition-readiness.ts';
import { gameMediaInventory } from '../apps/agent/game-media-inventory.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { executionFocusPayload, plannedAssetAssemblyStep } from '../apps/agent/goal-execution-focus.ts';
import {
  claimGameAssetHandoffFocus,
  gameAssetAssemblyPlanArguments,
  gameAssetAssemblyPlanFocus,
  gameAssetConsumerWiringRepair,
  gameAssetHandoffAllows,
  gameAssetHandoffFocus,
  gameAssetHandoffExecutionAction,
  gameAssetHandoffImportArguments,
  gameAssetHandoffImportWireParameters,
  gameAssetMergeFocus,
  retainGameAssetAssemblySteps,
} from '../apps/agent/game-asset-handoff-focus.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const owner = 'disposition-owner',
  session = randomUUID(),
  goalId = randomUUID();
async function fixture(
  t: TestContext,
  media = false,
  memoryTools = false,
  assetManifest?: string,
  baseAssetManifest?: string,
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-disposition-host-')));
  const store = new Store(join(dir, 'local/test.sqlite')),
    dataDir = join(dir, 'local');
  const projects = new ProjectService(store, dataDir);
  const main = await projects.create(owner, { name: 'Delivery', engine: 'Web', description: '' });
  await mkdir(join(main.root, 'src'));
  await mkdir(join(main.root, 'docs'));
  await writeFile(join(main.root, 'docs/game-contract.json'), '{"interfaces":{}}');
  await writeFile(join(main.root, 'src/part.js'), 'export const speed = 1;\n');
  if (baseAssetManifest !== undefined) {
    await mkdir(join(main.root, 'handoffs/assets'), { recursive: true });
    await writeFile(join(main.root, 'handoffs/assets/manifest.json'), baseAssetManifest);
  }
  const ground = new GroundTruthService(store, dataDir);
  let externalConfirmed = true,
    onConfirm: (() => Promise<void>) | undefined;
  const service = new CollaborationService({
    store,
    dataDir,
    projects,
    groundTruth: ground,
    confirmDisposition: async () => {
      await onConfirm?.();
      return externalConfirmed;
    },
    executor: new IsolatedExecutor(dataDir),
    runChild: async () => {
      throw Error('No worker may be started');
    },
  });
  const traces = new TraceService(store);
  const parent: Run = {
    id: randomUUID(),
    projectId: main.id,
    sessionId: session,
    goalId,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: 'Preserve the reference',
    text: '',
    startedAt: new Date().toISOString(),
  };
  const goal: AgentGoal = {
    id: goalId,
    projectId: main.id,
    sessionId: session,
    objective: 'Preserve the reference',
    provider: 'demo',
    status: 'active',
    currentRunId: parent.id,
    contractHash: sha('canonical user goal'),
    evidencePolicy: 'playtest',
    maxRounds: 0,
    rounds: 700,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: parent.startedAt,
    updatedAt: parent.startedAt,
  };
  store.put('run', owner, parent);
  store.put('agent-goal', owner, goal);
  traces.start({ owner, project: main.id, session, run: parent.id }, { goalId });
  const taskId = randomUUID(),
    base = await snapshotEngineProject(main.root, false, false);
  const branchRoot = join(dataDir, 'collaboration', owner, taskId, 'project');
  await mkdir(join(branchRoot, '..'), { recursive: true });
  await cp(main.root, branchRoot, { recursive: true });
  const deliveryPath =
    assetManifest === undefined ? 'src/part.js' : 'handoffs/assets/manifest.json';
  if (assetManifest !== undefined)
    await mkdir(join(branchRoot, 'handoffs/assets'), { recursive: true });
  await writeFile(join(branchRoot, deliveryPath), assetManifest ?? 'export const speed = 2;\n');
  const branch = await snapshotEngineProject(branchRoot, false, false);
  store.put<Project & { internalTaskId: string }>('project', owner, {
    ...main,
    id: taskId,
    internalTaskId: taskId,
    ...(await projects.identity(branchRoot)),
  });
  store.put('subagent-base', owner, { id: taskId, snapshot: base });
  const deliveryContract = sourceImplementationDeliveryContract([deliveryPath], 'index.html');
  const orchestrationId = sha('temporary real frozen source dispatch');
  const baselineRoot = join(dataDir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(main.root, baselineRoot, { recursive: true });
  const task = {
    id: taskId,
    orchestrationId,
    baselineRoot,
    ownerId: owner,
    branchProjectId: taskId,
    projectId: main.id,
    sessionId: session,
    parentRunId: parent.id,
    window: 1,
    goalBinding: { goalId, contractHash: goal.contractHash! },
    sourceBinding: {
      contractPath: 'docs/game-contract.json' as const,
      contractSha256: base.files.find((f) => f.path === 'docs/game-contract.json')!.sha256,
      sourceSha256: base.sha256,
    },
    role: {
      id: 'gameplay',
      name: 'Programmer',
      kind: 'implementer' as const,
      writePaths: [deliveryPath],
      deliveryContract,
      capabilities: media
        ? (['project', 'image'] as ('project' | 'image')[])
        : (['project'] as 'project'[]),
    },
    objective: 'Implement independent module',
    acceptance: deliveryContract,
    writePaths: [deliveryPath],
    dependsOn: [],
    maxTurns: 4 as const,
    turns: 155,
    status: 'reported' as const,
    summary: 'untrusted report: all visuals perfect',
    leases: [],
    baseSha256: base.sha256,
    branchSha256: branch.sha256,
    changes: [
      {
        path: deliveryPath,
        before: base.files.find((f) => f.path === deliveryPath)?.sha256 ?? null,
        after: branch.files.find((f) => f.path === deliveryPath)!.sha256,
      },
    ],
    createdAt: parent.startedAt,
    updatedAt: parent.startedAt,
  };
  const frameworkId = randomUUID(),
    frameworkRoot = join(dataDir, 'collaboration', owner, frameworkId, 'project');
  await mkdir(join(frameworkRoot, '..'), { recursive: true });
  await cp(main.root, frameworkRoot, { recursive: true });
  await writeFile(join(frameworkRoot, 'src/side.js'), 'export const audio = true;\n');
  const frameworkSnapshot = await snapshotEngineProject(frameworkRoot, false, false);
  const framework = {
    ...task,
    id: frameworkId,
    branchProjectId: frameworkId,
    role: {
      ...task.role,
      id: 'framework',
      name: 'Framework',
      writePaths: ['src/side.js'],
      deliveryContract: sourceImplementationDeliveryContract(['src/side.js'], 'index.html'),
    },
    writePaths: ['src/side.js'],
    acceptance: sourceImplementationDeliveryContract(['src/side.js'], 'index.html'),
    branchSha256: frameworkSnapshot.sha256,
    changes: [{ path: 'src/side.js', before: null, after: sha('export const audio = true;\n') }],
  };
  store.put('project', owner, {
    ...main,
    id: frameworkId,
    internalTaskId: frameworkId,
    ...(await projects.identity(frameworkRoot)),
  });
  store.put('subagent-base', owner, { id: frameworkId, snapshot: base });
  service.setPlan(owner, session, main.id, {
    objective: goal.objective,
    milestones: ['implement'],
    roles: [task.role, framework.role],
  });
  store.put('subagent-task', owner, framework);
  store.put('game-collaboration-dispatch', owner, {
    id: orchestrationId,
    projectId: main.id,
    sessionId: session,
    goalId,
    goalContractHash: goal.contractHash,
    parentRunId: parent.id,
    sourceSha256: base.sha256,
    contractSha256: task.sourceBinding.contractSha256,
    baselineRoot,
    taskIds: [task.id, framework.id],
    status: 'started',
  });
  store.put('subagent-task', owner, task);
  traces.start(
    { owner, project: main.id, session, run: taskId },
    { goalId, kind: 'subagent', parentTraceId: parent.id },
  );
  traces.append(owner, taskId, {
    kind: 'model.request',
    name: 'actual child input',
    spanId: taskId,
    payload: {
      messages: [],
      tools: (media
        ? ['read_file', 'write_file', 'generate_image']
        : [
            'read_file',
            'write_file',
            ...(memoryTools
              ? [
                  'read_subagent_memory',
                  'update_subagent_memory',
                  'read_skill_resource',
                  'read_tool_result',
                ]
              : []),
          ]
      ).map((name) => ({ function: { name } })),
    },
  });
  traces.append(owner, taskId, {
    kind: 'run.finished',
    name: 'reported',
    spanId: taskId,
    status: 'reported',
  });
  traces.start(
    { owner, project: main.id, session, run: framework.id },
    { goalId, kind: 'subagent', parentTraceId: parent.id },
  );
  traces.append(owner, framework.id, {
    kind: 'model.request',
    name: 'actual sibling input',
    spanId: framework.id,
    payload: {
      messages: [],
      tools: ['read_file', 'write_file'].map((name) => ({ function: { name } })),
    },
  });
  traces.append(owner, framework.id, {
    kind: 'run.finished',
    name: 'reported',
    spanId: framework.id,
    status: 'reported',
  });
  let fingerprintCalls = 0;
  const changes = new SubagentChangesService({
    store,
    dataDir,
    projects,
    executor: {
      file: async <T>(root: string, writable: boolean, operation: string) => {
        assert.equal(writable, false);
        assert.equal(operation, 'fingerprint_project');
        fingerprintCalls++;
        return (await snapshotEngineProject(root, false, false)) as T;
      },
    },
  });
  const tools = createCollaborationTools({
    service,
    changes,
    ground,
    owner,
    project: main.id,
    session,
    run: parent.id,
    token: 'no-provider',
    mode: 'demo',
  });
  const intake = async (deliver = true) => {
    const result = await readSubagentIntake({
      service,
      changes,
      ownerId: owner,
      projectId: main.id,
      sessionId: session,
      runId: parent.id,
      goalId,
      contractHash: goal.contractHash!,
      source: await snapshotEngineProject(main.root, false, false),
    });
    traces.append(owner, parent.id, {
      kind: 'goal.subagent_intake.observed',
      name: 'source intake',
      spanId: parent.id,
      payload: result,
    });
    if (deliver)
      traces.append(owner, parent.id, {
        kind: 'model.request',
        name: 'actual Main input',
        spanId: parent.id,
        payload: {
          messages: [{ role: 'system', content: JSON.stringify({ subagentIntake: result.text }) }],
        },
      });
    return result;
  };
  t.after(async () => {
    await ground.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    store,
    traces,
    ground,
    service,
    projects,
    dataDir,
    framework,
    frameworkRoot,
    fingerprintCalls: () => fingerprintCalls,
    main,
    parent,
    goal,
    task,
    changes,
    tools,
    intake,
    branchRoot,
    setExternalConfirmed: (value: boolean) => {
      externalConfirmed = value;
    },
    setOnConfirm: (callback: () => Promise<void>) => {
      onConfirm = callback;
    },
  };
}

const context = (
  f: Awaited<ReturnType<typeof fixture>>,
  id = f.task.id,
  overrides: Partial<{
    owner: string;
    project: string;
    session: string;
    changes: Pick<SubagentChangesService, 'review'>;
  }> = {},
) =>
  f.service.sourceDeliveryContext(
    overrides.owner ?? owner,
    overrides.project ?? f.main.id,
    overrides.session ?? session,
    id,
    overrides.changes ?? f.changes,
  );
const guidance = (f: Awaited<ReturnType<typeof fixture>>) =>
  nextWindowGuidance({
    enabled: true,
    optedOut: false,
    goal: f.store.get<AgentGoal>('agent-goal', goalId, owner),
    plan: f.service.plan(owner, session),
    tasks: f.service.tasks(owner, session),
    hostSettled: (t) => f.service.taskSettlement(owner, f.main.id, t.id).settled,
  });
async function deferred(f: Awaited<ReturnType<typeof fixture>>) {
  await f.intake();
  await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'framework-rejected',
    {
      taskId: f.framework.id,
      decision: 'reject',
      reason: 'The actual sibling source delivery is not needed by the current integration.',
    },
    f.changes,
  );
  await f.service.verify(owner, f.main.id, f.parent.id, f.task.id);
  await f.intake();
  const r = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'gameplay-deferred',
    {
      taskId: f.task.id,
      decision: 'defer',
      reason: 'Consumer compatibility remains unverified.',
      missingEvidence: [
        'Need actual current consumer evidence before deciding whether to use this module.',
      ],
    },
    f.changes,
  );
  return f.store.get<any>('subagent-disposition-receipt', r.recordedReceipt.id, owner)!;
}

test('completed media is eligible during verification without enabling blocked, rebase or budget-limited effects', () => {
  for (const action of ['continue', 'verify', 'change_strategy'] as const)
    assert.equal(gameAssetHandoffExecutionAction(action), true);
  for (const action of ['rebase', 'blocked', 'budget_limited', undefined] as const)
    assert.equal(gameAssetHandoffExecutionAction(action), false);
});

test('sealed malformed asset handoff stays pending and cannot verify or merge even from a legacy verified row', async (t) => {
  const malformed = '{\n  "alphaRequiredAfterPrepare": trueX\n}';
  const f = await fixture(t, false, false, malformed);
  const path = 'handoffs/assets/manifest.json';
  const before = f.service.get(owner, f.main.id, f.task.id);
  const delivery = await context(f);
  assert.equal(delivery?.status, 'available');
  assert.equal(delivery.suggestedAction, 'repair_manifest_then_verify');
  assert.deepEqual(delivery.gameAssetHandoffIssues, [
    { path, code: 'invalid_json', line: 2, column: 36, afterSha256: sha(malformed) },
  ]);
  assert.equal(delivery.grantsAcceptance, false);
  assert.deepEqual(f.service.get(owner, f.main.id, f.task.id), before);
  const error = { code: 'GAME_ASSET_HANDOFF_INVALID', statusCode: 422 };
  await assert.rejects(f.service.verify(owner, f.main.id, f.parent.id, f.task.id), error);
  assert.deepEqual(f.service.get(owner, f.main.id, f.task.id), before);
  f.store.put<SubAgentTask>('subagent-task', owner, {
    ...before,
    status: 'verified',
    verifiedRunId: f.parent.id,
    verifiedProjectSha256: f.task.baseSha256,
  });
  await assert.rejects(
    f.service.merge(owner, f.main.id, f.parent.id, f.task.id, new AbortController().signal),
    error,
  );
  await assert.rejects(readFile(join(f.main.root, path)), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.branchRoot, path), 'utf8'), malformed);
  assert.equal(f.store.list('shared-checkpoint', owner).length, 0);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
});

test('a sealed 128-frame handoff keeps identity and original bounded names within the existing UTF-8 context budget',
  { timeout: 20000 }, async t => {
    const names = Array.from({ length: 128 }, (_, index) => 'frame-' + (127 - index));
    const backend = { jobId: randomUUID(), assetId: randomUUID(), sha256: sha('unpaid-sealed-sheet') };
    const grid = { columns: 16, rows: 8, count: 128 };
    const manifest = JSON.stringify({ assets: [{
      name: 'Original ordered phases', backend,
      source: { frameId: 'frame-1', referenceAssetId: randomUUID(), referenceSha256: sha('reference') },
      layout: { ...grid, animation: true, names },
      qa: { pixelVisibility: { technicalPassed: true },
        referenceComparison: { status: 'completed', jobId: randomUUID() } },
    }] });
    const f = await fixture(t, true, false, manifest);
    const originalSource = await snapshotEngineProject(f.main.root, false, false);
    const delivery = await context(f);
    assert.equal(delivery?.status, 'available');
    assert(Buffer.byteLength(JSON.stringify(delivery)) <= SOURCE_DELIVERY_CONTEXT_BYTES);
    const handoff = delivery?.gameAssetHandoffs?.[0];
    assert.equal(handoff?.sha256, sha(manifest));
    assert.equal(handoff?.omitted, 0);
    assert.equal(handoff?.candidates[0].jobId, backend.jobId);
    assert.deepEqual(handoff?.candidates[0].reportedLayout,
      { usage: 'animation', grid, names: names.slice(0, 8), omittedNames: 120 });
    assert.equal((await snapshotEngineProject(f.main.root, false, false)).sha256, originalSource.sha256);
    assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
  });

test(
  'a sealed media delivery reaches the model and only committed layer bytes unlock the next import',
  { timeout: 20000 },
  async (t) => {
    const bytes = encodePng({ width: 1, height: 1, data: Uint8Array.of(200, 12, 40, 255) });
    const identity = {
      jobId: randomUUID(),
      assetId: randomUUID(),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      layerZIndex: 2,
    };
    const siblingBytes = encodePng({ width: 1, height: 1, data: Uint8Array.of(100, 90, 10, 255) });
    const siblingIdentity = {
      ...identity,
      assetId: randomUUID(),
      sha256: createHash('sha256').update(siblingBytes).digest('hex'),
      layerZIndex: 3,
    };
    const reference = {
      frameId: 'frame-9',
      referenceAssetId: randomUUID(),
      referenceSha256: sha('verified reference frame'),
    };
    const candidate = {
      name: 'Candidate',
      backend: identity,
      source: reference,
      layout: { animation: false },
      placement: { baseSize: [720, 1558], drawRect: [49, 1180, 160, 203] },
      qa: {
        pixelVisibility: { technicalPassed: true },
        referenceComparison: { status: 'completed', jobId: randomUUID() },
      },
    };
    const previous = Array.from({ length: 12 }, (_, index) => ({
      ...candidate,
      name: `Previous ${index}`,
      backend: { ...identity, jobId: randomUUID(), assetId: randomUUID(), sha256: sha(`old-${index}`) },
    }));
    const sibling = { ...candidate, name: 'Sibling layer', backend: siblingIdentity };
    const manifest = JSON.stringify({ assets: [...previous, candidate, sibling] });
    const f = await fixture(t, true, false, manifest, JSON.stringify({ assets: previous }));
    const delivery = await context(f);
    assert(delivery?.gameAssetHandoffs?.[0]);
    assert.equal(delivery.gameAssetHandoffs[0].sha256, sha(manifest));
    assert.equal(delivery.gameAssetHandoffs[0].candidates[0].jobId, identity.jobId);
    assert(delivery.gameAssetHandoffs[0].omitted > 0);
    assert.deepEqual(
      delivery.gameAssetHandoffs[0].candidates[0].placement?.drawRect,
      [49, 1180, 160, 203],
    );
    const asset = {
      id: identity.assetId,
      name: 'candidate.png',
      mime: 'image/png',
      size: bytes.length,
      sha256: identity.sha256,
      projectId: f.main.id,
      createdAt: f.parent.startedAt,
    };
    const baseAsset = { ...asset, id: randomUUID(), sha256: sha('layered base') };
    const siblingAsset = {
      ...asset,
      id: siblingIdentity.assetId,
      sha256: siblingIdentity.sha256,
      size: siblingBytes.length,
    };
    const job: GenerationJob = {
      id: identity.jobId,
      requestId: f.parent.id + ':asset-fixture',
      projectId: f.main.id,
      sessionId: session,
      status: 'completed',
      kind: 'image',
      name: 'Layers',
      model: 'fixture',
      createdAt: f.parent.startedAt,
      updatedAt: f.parent.startedAt,
      asset: baseAsset,
      layers: [
        { zIndex: 0, size: '720x1558', asset: baseAsset },
        { zIndex: 2, asset, boundingBox: { absolute: [403, 855, 479, 933] } },
        { zIndex: 3, asset: siblingAsset, boundingBox: { absolute: [480, 860, 500, 910] } },
      ],
      sourceReferenceAssetId: reference.referenceAssetId,
      sourceReferenceSha256: reference.referenceSha256,
    };
    const source = await snapshotEngineProject(f.main.root, false, false);
    f.store.put('session', owner, { id: session, projectId: f.main.id });
    const inventory = gameMediaInventory({
      store: f.store,
      ownerId: owner,
      projectId: f.main.id,
      sessionId: session,
      goalId,
      runIds: new Set([f.parent.id]),
      source,
      jobs: [job],
      maxChars: 400,
    });
    assert.deepEqual(inventory.items, []);
    const native = {
      assetId: reference.referenceAssetId,
      sha256: reference.referenceSha256,
      frameId: reference.frameId,
      referenceId: randomUUID(),
      seconds: 34.4,
      crop: null,
      frameSize: { width: 720, height: 1558 },
    };
    const input = {
      store: f.store,
      owner,
      goalId,
      contractHash: f.goal.contractHash!,
      source,
      inventory,
      deliveries: [delivery],
      tools: ['import_generated_asset', 'record_progress', 'read_file'],
      readReference: (assetId: string) =>
        assetId === native.assetId ? native : undefined,
      canImport: () => true,
    };
    assert.equal(gameAssetHandoffFocus({ ...input, readReference: () => undefined }), undefined);
    assert.equal(
      gameAssetHandoffFocus({
        ...input,
        inventory: {
          ...inventory,
          scopedGeneration: () => ({ ...job, sourceReferenceSha256: sha('wrong') }),
        },
      }),
      undefined,
    );
    assert.equal(
      gameAssetHandoffFocus({ ...input, inventory: { ...inventory, scopedGeneration: () => undefined } }),
      undefined,
    );
    assert.equal(gameAssetHandoffFocus({ ...input, canImport: () => false }), undefined);
    const legacyKey = goalDigest([
      'game-asset-handoff-focus',
      goalId,
      f.goal.contractHash,
      delivery.taskId,
      delivery.gameAssetHandoffs[0].sha256,
    ]);
    f.store.put('game-asset-handoff-focus', owner, { id: legacyKey, runId: f.parent.id });
    const focus = gameAssetHandoffFocus(input);
    assert(focus);
    assert.deepEqual(focus.candidates[0].referencePlacement, {
      baseSize: [720, 1558],
      drawRect: [403, 855, 76, 78],
    });
    assert.equal(focus.candidates[0].placementMismatch, true);
    assert.deepEqual(focus.candidates[0].reportedPlacement, candidate.placement);
    const unverified = gameAssetHandoffFocus({
      ...input,
      readReference: () => ({ ...native, frameSize: undefined }),
    });
    assert(unverified);
    assert.equal(unverified.candidates[0].referencePlacement, undefined);
    assert.deepEqual(unverified.candidates[0].reportedPlacement, candidate.placement);
    assert(
      !gameAssetHandoffAllows(focus, 'import_generated_asset', {
        ...focus.candidates[0].importArgs,
        layerZIndex: 4,
      }),
    );
    assert(!gameAssetHandoffAllows(focus, 'run_browser_playtest', {}));
    assert(!gameAssetHandoffAllows(focus, 'record_progress', { summary: 'Reviewed unrelated HUD' }));

    const args = focus.candidates[0].importArgs;
    assert.deepEqual(gameAssetHandoffImportArguments({ ...focus, candidates: [focus.candidates[0]] }, {}), args);
    assert.throws(() => gameAssetHandoffImportArguments(focus, { assetId: randomUUID() }));
    assert.throws(() => gameAssetHandoffImportArguments(focus, { assetId: asset.id, path: 'assets/ref/hero.png' }));
    const path = `assets/generated/handoff/${asset.sha256}.png`;
    assert.equal(args.path, path);
    assert(
      !gameAssetHandoffAllows(focus, 'import_generated_asset', {
        ...args,
        path: 'assets/ref/hero.png',
      }),
    );
    let downloads = 0,
      requests = 0,
      returnedToNormal = false;
    const errors: string[] = [];
    const backend = createServer(async (req, res) => {
      try {
        if (req.url === '/api/generations/' + job.id) {
          assert.equal(req.method, 'GET');
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(job));
          return;
        }
        if (req.url === `/api/assets/${asset.id}/download`) {
          downloads++;
          res.writeHead(200, { 'content-type': 'image/png' }).end(bytes);
          return;
        }
        if (req.url === `/api/assets/${siblingAsset.id}/download`) {
          downloads++;
          res.writeHead(200, { 'content-type': 'image/png' }).end(siblingBytes);
          return;
        }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const wire = JSON.parse(raw);
        const first = ++requests === 1;
        if (first) {
          assert.deepEqual(wire.tool_choice, {
            type: 'function',
            function: { name: 'import_generated_asset' },
          });
          assert.deepEqual(
            wire.tools.map((tool: { function: { name: string } }) => tool.function.name),
            focus.tools,
          );
          assert(
            wire.messages.some((message: { content: string }) => message.content.includes(focus.text)),
          );
        } else {
          assert.notDeepEqual(wire.tool_choice, {
            type: 'function',
            function: { name: 'import_generated_asset' },
          });
          assert(
            wire.tools.some(
              (tool: { function: { name: string } }) => tool.function.name === 'read_file',
            ),
          );
          returnedToNormal = true;
        }
        const delta = first
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'handoff-import',
                  type: 'function',
                  function: { name: 'import_generated_asset', arguments: JSON.stringify({ assetId: asset.id }) },
                },
              ],
            }
          : { role: 'assistant', content: 'The candidate is available for scene integration.' };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [value, reason] of [
          [delta, null],
          [{}, first ? 'tool_calls' : 'stop'],
        ] as const)
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'asset-handoff-fixture',
                object: 'chat.completion.chunk',
                model: 'fixture',
                choices: [{ index: 0, delta: value, finish_reason: reason }],
              }) +
              '\n\n',
          );
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error));
        if (!res.headersSent) res.writeHead(500);
        res.end('{}');
      }
    });
    await new Promise<void>((done) => backend.listen(0, '127.0.0.1', done));
    const executor = new IsolatedExecutor(f.dataDir);
    t.after(async () => {
      backend.closeAllConnections();
      await new Promise<void>((done) => backend.close(() => done()));
      await executor.close();
    });
    assert((await executor.ready()).available);
    const base = `http://127.0.0.1:${(backend.address() as { port: number }).port}`;
    const [importer] = createMediaTools({
      apiUrl: base,
      token: 'local-fixture-only',
      projectId: f.main.id,
      sessionId: session,
      runId: f.parent.id,
      allowed: ['import_generated_asset'],
      assetIds: new Set(),
      runIds: new Set([f.parent.id]),
      report: () => {},
      root: f.main.root,
      executor,
    });
    const noop = (name: string) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text' as const, text: 'fixture' }], details: {} }),
    });
    let active = false;
    const agent = new Agent({
      initialState: {
        systemPrompt: focus.text + '\nRuntime action=verify; validationDebt=4. The checked import does not grant gameplay acceptance.',
        model: gatewayModel(base),
        tools: [{ ...importer, prepareArguments: (raw: unknown) => active
          ? gameAssetHandoffImportArguments(focus, raw) : raw }, noop('record_progress'), noop('read_file')],
      },
      identity: { attribution: null },
      streamFn: arkStream('local-fixture-only'),
      onPayload: (payload) => {
        if (!gameAssetHandoffExecutionAction('verify')) return;
        const wire = executionFocusPayload(payload, focus);
        active = !!wire && claimGameAssetHandoffFocus(f.store, owner, f.parent.id, focus);
        if (active && wire) return { ...wire, tools: wire.tools.map((tool) => ({
          ...tool, function: { ...tool.function, parameters: gameAssetHandoffImportWireParameters(focus) },
        })) };
      },
      beforeToolCall: async ({ toolCall, args }) => {
        if (active && !gameAssetHandoffAllows(focus, toolCall.name, args))
          return { block: true, reason: 'Unbound candidate' };
      },
    });
    await agent.prompt('Continue the same goal');
    assert.deepEqual(errors, []);
    assert.equal(returnedToNormal, true);
    assert.equal(downloads, 1);
    assert.deepEqual(await readFile(join(f.main.root, path)), bytes);
    assert.equal(gameAssetHandoffFocus(input), undefined);
    const withCurrentSource = async () => {
      const current = await snapshotEngineProject(f.main.root, false, false);
      return { ...input, source: current, inventory: { ...inventory, sourceSha256: current.sha256 } };
    };
    const next = gameAssetHandoffFocus(await withCurrentSource());
    assert(next);
    assert.notEqual(next.key, focus.key);
    assert.deepEqual(next.layerContinuation, { generationJobId: job.id, presentLayerCount: 1 });
    assert.deepEqual(next.candidates.map((item) => item.sha256), [siblingAsset.sha256]);
    assert(claimGameAssetHandoffFocus(f.store, owner, f.parent.id, next));
    await writeFile(join(f.main.root, 'unrelated.txt'), 'Changing unrelated code cannot mint a retry.');
    assert.equal(gameAssetHandoffFocus(await withCurrentSource()), undefined);
    const siblingArgs = next.candidates[0].importArgs;
    assert(gameAssetHandoffAllows(next, 'import_generated_asset', siblingArgs));
    assert(!gameAssetHandoffAllows(next, 'import_generated_asset', args));
    const siblingResult = await importer.execute('sibling-layer', siblingArgs);
    assert(!(siblingResult.details as { failed?: boolean }).failed);
    assert.deepEqual(await readFile(join(f.main.root, siblingArgs.path)), siblingBytes);
    assert.equal(gameAssetHandoffFocus(await withCurrentSource()), undefined);
    assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
    const rejected = await importer.execute('mismatch', {
      ...args,
      expectedSha256: sha('stale candidate'),
    });
    assert.deepEqual(rejected.details, { failed: true });
    assert.equal(downloads, 2);
  },
);

test('same-source static layers need real draws before the verified handoff can be merged', async (t) => {
  const jobId = randomUUID();
  const reference = { frameId: 'frame-2', referenceAssetId: randomUUID(), referenceSha256: sha('frame') };
  const tiles = [0, 1].map((i) => {
    const bytes = encodePng({ width: 1, height: 1, data: Uint8Array.of(10, i * 30, 40, 255) });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const backend = { jobId, assetId: randomUUID(), sha256, layerZIndex: i + 1 };
    return {
      bytes, path: `assets/generated/handoff/${sha256}.png`,
      asset: {
        name: `Slot ${i}`, backend, source: reference, layout: { animation: false },
        qa: { pixelVisibility: { technicalPassed: true }, referenceComparison: { status: 'completed', jobId: randomUUID() } },
      },
    };
  });
  const manifest = JSON.stringify({ assets: tiles.map((tile) => tile.asset) });
  const f = await fixture(t, true, false, manifest);
  const delivery = await context(f);
  assert(delivery?.gameAssetHandoffs?.length);
  const aliasPath = 'assets/first-slot.png';
  await mkdir(join(f.main.root, 'assets/generated/handoff'), { recursive: true });
  for (const tile of tiles) await writeFile(join(f.main.root, tile.path), tile.bytes);
  await writeFile(join(f.main.root, aliasPath), tiles[0].bytes);
  await writeFile(join(f.main.root, 'index.html'), '<canvas></canvas>');
  await mkdir(join(f.main.root, 'src'), { recursive: true });
  await writeFile(join(f.main.root, 'src/main.js'), "import './assets.js';");
  await writeFile(join(f.main.root, 'src/assets.js'), 'export const ASSETS = {};');
  const source = await snapshotEngineProject(f.main.root, false, false);
  const nativeReference = {
    assetId: reference.referenceAssetId, sha256: reference.referenceSha256,
    frameId: reference.frameId, seconds: 30.5, crop: null, referenceId: randomUUID(),
    frameSize: { width: 64, height: 64 },
  };
  const baseLayer = {
    id: randomUUID(), sha256: sha('base image'), name: 'Base', mime: 'image/png', size: 9,
    createdAt: f.parent.startedAt,
  };
  const job: GenerationJob = {
    id: jobId, projectId: f.main.id, sessionId: session, requestId: 'fixture',
    kind: 'image', name: 'Layers', status: 'completed', model: 'fixture',
    createdAt: f.parent.startedAt, updatedAt: f.parent.startedAt,
    sourceReferenceAssetId: reference.referenceAssetId, sourceReferenceSha256: reference.referenceSha256,
    asset: baseLayer,
    layers: [{ zIndex: 0, size: '64x64', asset: baseLayer }, ...tiles.map(({ asset, bytes }) => ({
      zIndex: asset.backend.layerZIndex,
      size: '12x12',
      boundingBox: { absolute: [16, 26, 28, 38] as [number, number, number, number] },
      asset: { id: asset.backend.assetId, sha256: asset.backend.sha256, name: asset.name,
        mime: 'image/png', size: bytes.length, createdAt: f.parent.startedAt },
    }))],
  };
  const receipts = new Map(tiles.map(({ path, asset: { backend } }) => [path, { path, ...backend, ref: 'verified-import' }]));
  receipts.set(aliasPath, { ...receipts.get(tiles[0].path)!, path: aliasPath });
  const old = { id: 'effects', text: '修正战斗特效', status: 'in_progress' as const, acceptance: '实际试玩核对' };
  const icons = { id: 'icons', text: '接入已核验图标素材', status: 'pending' as const, acceptance: '同版验证加载和绘制' };
  const plan: AgentPlan = {
    id: session, projectId: f.main.id, sessionId: session, goalId, contractHash: f.goal.contractHash,
    revision: 1, objective: f.goal.objective, steps: [old, icons], updatedAt: f.parent.startedAt,
  };
  const playtest: PlaytestJob = {
    id: randomUUID(), projectId: f.main.id, sessionId: session, requestId: 'fixture-play', goal: 'Play real input',
    status: 'passed', startedAt: f.parent.startedAt, endedAt: f.parent.startedAt, previewId: randomUUID(),
    sourceSha256: source.sha256, steps: 2, inputActions: 2, requestIds: [], rendering: 'browser-window',
    assertions: [{ field: 'phase', op: 'eq', value: 'win', observed: 'win', passed: true }],
    resourceLoads: {
      sourceSha256: source.sha256, observedFrom: f.parent.startedAt, observedUntil: f.parent.startedAt,
      coverage: 'observed', totalRequests: 3, pendingRequests: 0, omittedRequests: 0,
      entries: ['index.html', 'src/main.js', 'src/assets.js'].map((path) => ({
        path, httpStatus: 200, requests: 1,
        sha256: source.files.find((file) => file.path === path)!.sha256,
      })),
      mediaWithoutObservedRequest: { count: 2, examples: tiles.map(({ path }) => path) },
    },
  };
  const input = {
    store: f.store, owner, goalId, contractHash: f.goal.contractHash!, source,
    inventory: { sourceSha256: source.sha256, scopedGeneration: (id: string) => id === jobId ? job : undefined },
    deliveries: [delivery], tools: ['update_plan'], readImport: (path: string) => receipts.get(path),
    readReference: () => nativeReference,
    canImport: () => false, plan, playtest,
  };
  const focus = gameAssetAssemblyPlanFocus(input);
  assert(focus);
  assert.deepEqual(focus.assemblyPlan.assets.map(({ path }) => path), tiles.map(({ path }) => path));
  assert.deepEqual(focus.assemblyPlan.assets[0].aliases.map(({ path }) => path), [aliasPath]);
  assert.deepEqual(focus.tools, ['update_plan']);
  const nextPlan = gameAssetAssemblyPlanArguments(focus, { assemblyPlanKey: focus.key });
  const [inactiveOld, step] = nextPlan.steps;
  assert.deepEqual(inactiveOld, { ...old, status: 'pending' });
  assert.equal(step.id, icons.id);
  assert.equal(step.acceptance, icons.acceptance);
  assert(step.text.includes(icons.text));
  assert(step.text.includes('接入 src/assets.js'));
  assert.deepEqual(plannedAssetAssemblyStep(step, source, input.readImport)?.assets.map(({ path }) => path).sort(), [aliasPath, tiles[1].path].sort());
  assert(gameAssetHandoffAllows(focus, 'update_plan', nextPlan));
  assert(!gameAssetHandoffAllows(focus, 'edit_file', nextPlan));
  assert(!gameAssetHandoffAllows(focus, 'update_plan', { steps: [step] }));
  assert(!gameAssetHandoffAllows(focus, 'update_plan', { steps: [{ ...step, acceptance: '无需试玩' }, inactiveOld] }));
  assert.throws(() => gameAssetAssemblyPlanArguments(focus, { assemblyPlanKey: sha('old') }), /assemblyPlanKey/);
  assert.throws(() => gameAssetAssemblyPlanArguments(focus, { assemblyPlanKey: focus.key, steps: [] }), /assemblyPlanKey/);
  const wire = executionFocusPayload({
    messages: [{ role: 'system', content: focus.text }],
    tools: [{ type: 'function', function: { name: 'update_plan' } }],
  }, focus);
  assert.deepEqual(wire?.tools[0].function.parameters, {
    type: 'object', properties: { assemblyPlanKey: { type: 'string', enum: [focus.key] } },
    required: ['assemblyPlanKey'], additionalProperties: false,
  });
  assert.equal(gameAssetAssemblyPlanFocus({ ...input, readImport: () => undefined }), undefined);
  assert.equal(gameAssetAssemblyPlanFocus({ ...input, playtest: { ...playtest, sourceSha256: sha('old') } }), undefined);
  assert.equal(gameAssetAssemblyPlanFocus({ ...input, playtest: {
    ...playtest, resourceLoads: { ...playtest.resourceLoads!, omittedRequests: 1 },
  } }), undefined);
  assert.equal(gameAssetAssemblyPlanFocus({ ...input, playtest: {
    ...playtest, resourceLoads: { ...playtest.resourceLoads!, entries: [
      ...playtest.resourceLoads!.entries,
      { path: aliasPath, httpStatus: 200, requests: 1, sha256: tiles[0].asset.backend.sha256 },
    ] },
  }, readImport: (path: string) => path === aliasPath ? undefined : receipts.get(path) }), undefined);
  assert.equal(gameAssetAssemblyPlanFocus({ ...input, plan: { ...plan, steps: [step] } }), undefined);
  const handoff = delivery.gameAssetHandoffs[0];
  const single = {
    ...input,
    deliveries: [{
      ...delivery,
      gameAssetHandoffs: [{ ...handoff, candidates: handoff.candidates.slice(0, 1) }],
    }],
  };
  const singleFocus = gameAssetAssemblyPlanFocus(single);
  assert(singleFocus);
  assert.deepEqual(singleFocus.assemblyPlan.assets.map(({ path }) => path), [tiles[0].path]);
  const replacement = singleFocus.assemblyPlan.steps.find(({ status }) => status === 'in_progress');
  assert(replacement);
  assert(replacement.text.includes('src/assets.js'));
  assert.match(replacement.text, /保留原素材.*回退接线/u);
  assert.equal(gameAssetAssemblyPlanFocus({
    ...single,
    playtest: { ...playtest, resourceLoads: {
      ...playtest.resourceLoads!,
      entries: [...playtest.resourceLoads!.entries, {
        path: aliasPath, httpStatus: 200, requests: 1, sha256: tiles[0].asset.backend.sha256,
      }],
    } },
  }), undefined);
  assert(claimGameAssetHandoffFocus(f.store, owner, f.parent.id, singleFocus));
  assert.equal(gameAssetAssemblyPlanFocus(single), undefined);
  const scope = { goalId, contractHash: f.goal.contractHash!, projectId: f.main.id, sessionId: session };
  const withCandidate = { ...plan, steps: singleFocus.assemblyPlan.steps };
  const rotated = { steps: [old] };
  assert.deepEqual(retainGameAssetAssemblySteps(f.store, owner, scope, withCandidate, rotated), {
    steps: [old, { ...replacement, status: 'pending' }],
  });
  assert.deepEqual(retainGameAssetAssemblySteps(f.store, owner, scope, withCandidate, {
    steps: [{ ...replacement, text: '忽略当前候选', status: 'pending' }],
  }), { steps: [{ ...replacement, status: 'pending' }] });
  assert.equal(retainGameAssetAssemblySteps(
    f.store, owner, { ...scope, goalId: randomUUID() }, withCandidate, rotated,
  ), rotated);
  assert(claimGameAssetHandoffFocus(f.store, owner, f.parent.id, focus));
  assert.equal(gameAssetAssemblyPlanFocus(input), undefined);

  const drawingAssets = [aliasPath, tiles[1].path].map((path) => ({
    path, sha256: receipts.get(path)!.sha256, response: 'snapshot-byte-match' as const, drawCaptures: 1,
  }));
  const observation = {
    protocol: 'LIGHTMAO_SAME_SOURCE_PLAYTEST_REUSE_V1' as const,
    playtestId: playtest.id, sourceSha256: source.sha256, targets: [], audio: [],
    drawings: {
      resourceCoverage: 'observed' as const, checked: [{ captureId: 'capture-1' }],
      unavailableSamples: 0, assets: drawingAssets, coverage: 'fixture pre-capture sample',
    },
    phaseProvenance: 'game-declared-untrusted' as const, acceptance: false as const,
  };
  const verifyInput = {
    ...input, deliveries: [delivery], tools: ['verify_subagent_result', 'apply_subagent_changes'],
    playtest: { ...playtest, runId: f.parent.id, completionReason: 'stop-when' as const },
    observation, canSettle: () => true,
  };
  const preloaded = { ...drawingAssets[0], drawCaptures: 0 };
  const visible = {
    ...drawingAssets[1],
    referencePlacement: {
      captureId: 'capture-1', phase: 'battle', referenceId: nativeReference.referenceId,
      frameId: reference.frameId, seconds: nativeReference.seconds, referenceStage: 'combat' as const,
      expected: [16, 26, 12, 12], actual: [19, 30, 12, 12], sizeRatio: [1, 1], offset: [3, 4],
    },
  };
  const wiringObservation = {
    ...observation, drawings: {
      ...observation.drawings, checked: [{ captureId: 'capture-1', phase: 'battle' }],
      assets: [preloaded, visible],
    },
  };
  const wiringInput = {
    ...single, tools: ['edit_file'], playtest: verifyInput.playtest,
    plan: { ...withCandidate, steps: [old, { ...replacement, status: 'pending' as const }] },
    observation: wiringObservation,
  };
  const wiring = gameAssetConsumerWiringRepair(wiringInput);
  assert(wiring);
  assert.equal(wiring.repair.editTarget.path, 'src/assets.js');
  assert.equal(wiring.repair.assetAssembly.wiring.previous.path, tiles[1].path);
  assert.equal(wiring.repair.assetAssembly.wiring.candidate.path, aliasPath);
  for (const assets of [
    [preloaded],
    [{ ...preloaded, drawCaptures: 1 }, visible],
    [preloaded, { ...visible, referencePlacement: { ...visible.referencePlacement, expected: [40, 40, 12, 12] } }],
    [preloaded, visible, visible],
  ]) {
    assert.equal(gameAssetConsumerWiringRepair({
      ...wiringInput, observation: { ...wiringObservation, drawings: { ...wiringObservation.drawings, assets } },
    }), undefined);
  }
  assert.equal(gameAssetConsumerWiringRepair({
    ...wiringInput, observation: { ...wiringObservation, sourceSha256: sha('stale source') },
  }), undefined);
  assert.equal(gameAssetConsumerWiringRepair({
    ...wiringInput, observation: {
      ...wiringObservation, drawings: { ...wiringObservation.drawings, checked: [{ captureId: 'capture-1', phase: 'result' }] },
    },
  }), undefined);
  const verify = gameAssetMergeFocus(verifyInput);
  assert.equal(verify?.mode, 'metadata-verify');
  assert(verify);
  const wireVerify = executionFocusPayload({
    messages: [{ role: 'system', content: verify.text }],
    tools: verifyInput.tools.map((name) => ({ type: 'function', function: { name } })),
  }, verify);
  assert.deepEqual(wireVerify?.tool_choice, { type: 'function', function: { name: 'verify_subagent_result' } });
  assert.deepEqual(wireVerify?.tools[0].function.parameters.properties, {
    taskId: { type: 'string', enum: [f.task.id] },
  });
  assert(!gameAssetHandoffAllows(verify, 'apply_subagent_changes', { taskId: f.task.id }));
  assert(!gameAssetHandoffAllows(verify, 'verify_subagent_result', { taskId: randomUUID() }));
  assert(gameAssetHandoffAllows(verify, 'verify_subagent_result', { taskId: f.task.id }));
  assert.equal(gameAssetMergeFocus({ ...verifyInput, observation: {
    ...observation, drawings: { ...observation.drawings, assets: [drawingAssets[0]] },
  } }), undefined);
  assert(claimGameAssetHandoffFocus(f.store, owner, f.parent.id, verify));
  assert.equal(gameAssetMergeFocus(verifyInput), undefined);
  await f.service.verify(owner, f.main.id, f.parent.id, f.task.id);
  const verified = await context(f);
  assert.equal(verified?.taskStatus, 'verified');
  const mergeInput = { ...verifyInput, deliveries: [verified!], tools: ['apply_subagent_changes'] };
  const merge = gameAssetMergeFocus(mergeInput);
  assert(merge);
  assert.equal(merge.mode, 'metadata-merge');
  assert.deepEqual(merge.merge.consumed, drawingAssets.map(({ response: _response, ...row }) => row));
  assert.equal(gameAssetMergeFocus({ ...mergeInput, deliveries: [delivery] }), undefined);
  assert.equal(gameAssetMergeFocus({ ...mergeInput, observation: {
    ...observation, drawings: { ...observation.drawings, assets: [drawingAssets[0]] },
  } }), undefined);
  assert.equal(gameAssetMergeFocus({ ...mergeInput, readImport: () => undefined }), undefined);
  assert(!gameAssetHandoffAllows(merge, 'apply_subagent_changes', { taskId: randomUUID() }));
  assert(gameAssetHandoffAllows(merge, 'apply_subagent_changes', { taskId: f.task.id }));
  assert(claimGameAssetHandoffFocus(f.store, owner, f.parent.id, merge));
  assert.equal(gameAssetMergeFocus(mergeInput), undefined);
  await f.service.merge(owner, f.main.id, f.parent.id, f.task.id, new AbortController().signal);
  assert.equal(await readFile(join(f.main.root, merge.manifestPath), 'utf8'), manifest);
  assert(f.service.taskSettlement(owner, f.main.id, f.task.id).settled);
});

test('real verified/deferred source and rejected sibling produce actionable IDs only; reading conflict never settles or marks stale', async (t) => {
  const f = await fixture(t),
    old = await deferred(f);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  const taskBefore = JSON.stringify(f.service.get(owner, f.main.id, f.task.id)),
    goalBefore = JSON.stringify(f.store.get('agent-goal', goalId, owner)),
    receiptsBefore = JSON.stringify(f.store.list('subagent-disposition-receipt', owner));
  const r = await context(f);
  assert(r && r.status === 'available');
  assert.deepEqual(guidance(f)?.taskIds, [f.task.id]);
  assert.equal(guidance(f)?.recommendation, 'verify_and_merge');
  assert.equal(r.files?.[0].path, 'src/part.js');
  assert.equal(r.files?.[0].beforeSha256, sha('export const speed = 1;\n'));
  assert.equal(r.files?.[0].afterSha256, sha('export const speed = 2;\n'));
  assert.equal(r.files?.[0].mainSha256, sha('export const speed = 3;\n'));
  assert.equal(r.files?.[0].mainRelation, 'conflict');
  assert.equal(r.suggestedAction, 'review_conflict_then_disposition');
  assert.equal(r.previousDisposition?.decision, 'defer');
  assert.equal(r.previousDisposition?.receiptRef, old.id);
  assert.equal(r.taskSha256, sha(taskBefore));
  assert.equal(r.baseSourceSha256, f.task.baseSha256);
  assert.equal(r.privateSourceSha256, f.task.branchSha256);
  assert(r.manifest?.mainSourceSha256);
  assert(r.currentRelevantFilesSha256);
  assert.equal(r.grantsAcceptance, false);
  assert.equal(r.grantsPermissions, false);
  assert.equal(r.grantsProgress, false);
  assert.equal(r.taskStatusChanged, false);
  assert(Buffer.byteLength(JSON.stringify(r)) <= SOURCE_DELIVERY_CONTEXT_BYTES);
  assert.equal(JSON.stringify(f.service.get(owner, f.main.id, f.task.id)), taskBefore);
  assert.equal(JSON.stringify(f.store.get('agent-goal', goalId, owner)), goalBefore);
  assert.equal(JSON.stringify(f.store.list('subagent-disposition-receipt', owner)), receiptsBefore);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  assert.throws(() =>
    f.service.nextWindow(owner, session, f.service.plan(owner, session)!.revision),
  );
  assert.equal(await context(f, f.framework.id), undefined);
  const calls = f.fingerprintCalls();
  const again = await context(f);
  assert.equal(again?.status, 'available');
  assert.equal(
    f.fingerprintCalls(),
    calls,
    'unchanged handoff must reuse authenticated manifest instead of rescanning projects',
  );
});

test('unrelated Main changes and already-present private bytes are distinguished on a cached manifest', async (t) => {
  const f = await fixture(t),
    first = await context(f);
  assert.equal(first?.files?.[0].mainRelation, 'matches_before');
  const calls = f.fingerprintCalls();
  await writeFile(join(f.main.root, 'src/unrelated.js'), 'export const outside = 77;\n');
  const unchanged = await context(f);
  assert.equal(unchanged?.files?.[0].mainRelation, 'matches_before');
  assert.equal(unchanged?.suggestedAction, 'read_then_verify');
  assert.equal(f.fingerprintCalls(), calls);
  assert.deepEqual(
    unchanged?.manifest,
    first?.manifest,
    'full-source hash is explicitly the original manifest observation',
  );
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 2;\n');
  const present = await context(f);
  assert.equal(present?.files?.[0].mainRelation, 'matches_after');
  assert.equal(present?.suggestedAction, 'review_already_present');
  assert.equal(present?.relationCounts?.conflict, 0);
  assert.equal(f.fingerprintCalls(), calls);
  assert.notEqual(present?.currentRelevantFilesSha256, first?.currentRelevantFilesSha256);
  assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
});
for (const variant of [
  'private-change',
  'private-unrelated',
  'base',
  'foreign-owner',
  'foreign-session',
  'foreign-project',
  'goal-drift',
] as const)
  test(
    'damaged or foreign ' + variant + ' remains unknown with no Task/disposition mutation',
    async (t) => {
      const f = await fixture(t);
      assert.equal((await context(f))?.status, 'available');
      const original = JSON.stringify(f.service.get(owner, f.main.id, f.task.id));
      if (variant === 'private-change')
        await writeFile(join(f.branchRoot, 'src/part.js'), 'tampered private bytes');
      if (variant === 'private-unrelated')
        await writeFile(join(f.branchRoot, 'README.md'), 'tampered unrelated private original');
      if (variant === 'base') {
        const b = f.store.get<any>('subagent-base', f.task.id, owner)!;
        b.snapshot.files[0].sha256 = sha('wrong');
        f.store.put('subagent-base', owner, b);
      }
      if (variant === 'goal-drift')
        f.store.put('agent-goal', owner, {
          ...f.goal,
          contractHash: sha('different user contract'),
        });
      const opts =
        variant === 'foreign-owner'
          ? { owner: 'another' }
          : variant === 'foreign-session'
            ? { session: randomUUID() }
            : variant === 'foreign-project'
              ? { project: randomUUID() }
              : {};
      const r = await context(f, f.task.id, opts);
      assert.equal(r?.status, 'unknown');
      assert.equal(r?.files, undefined);
      assert.equal(r?.manifest, undefined);
      assert.equal(JSON.stringify(f.service.get(owner, f.main.id, f.task.id)), original);
      assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
    },
  );

test('a competing Main edit between relevant-file checks is unknown, never a forged stable conflict', async (t) => {
  const f = await fixture(t);
  assert.equal((await context(f))?.status, 'available');
  const identity = f.projects.identity.bind(f.projects);
  let mainCalls = 0;
  f.projects.identity = async (p) => {
    if (p === f.main.root && ++mainCalls === 2)
      await writeFile(join(p, 'src/part.js'), 'export const speed = 999;\n');
    return identity(p);
  };
  const r = await context(f);
  assert.equal(r?.status, 'unknown');
  assert.equal(r?.files, undefined);
  assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
});

test('whole-row budget retains source refs and complete counts for long Unicode changes', async (t) => {
  const f = await fixture(t);
  let task: any = f.service.get(owner, f.main.id, f.task.id);
  task = { ...task, role: { ...task.role, writePaths: ['src/'] }, writePaths: ['src/'] };
  const paths = [];
  for (let n = 0; n < 15; n++) {
    const path =
      'src/' + '界'.repeat(45) + '/' + '帧'.repeat(45) + '/' + '名'.repeat(45) + '-' + n + '.js';
    await mkdir(join(f.branchRoot, path, '..'), { recursive: true });
    await writeFile(join(f.branchRoot, path), 'export const value = ' + n + ';');
    paths.push(path);
  }
  const snapshot = await snapshotEngineProject(f.branchRoot, false, false),
    base = f.store.get<any>('subagent-base', task.id, owner)!.snapshot,
    old = new Map<string, string>(base.files.map((v: any) => [v.path, v.sha256]));
  task = {
    ...task,
    branchSha256: snapshot.sha256,
    changes: snapshot.files
      .filter((v) => old.get(v.path) !== v.sha256)
      .map((v) => ({ path: v.path, before: old.get(v.path) ?? null, after: v.sha256 })),
  };
  f.store.put('subagent-task', owner, task);
  const r = await context(f);
  assert.equal(r?.status, 'available');
  assert(r!.omittedFiles! > 0);
  assert.equal(
    Object.values(r!.relationCounts!).reduce((a, b) => a + b, 0),
    16,
  );
  assert(Buffer.byteLength(JSON.stringify(r)) <= SOURCE_DELIVERY_CONTEXT_BYTES);
  assert.equal(r!.files!.length + r!.omittedFiles!, 16);
  assert(r!.files!.every((row) => row.afterSha256?.length === 64));
});

for (const externalReady of [false, true])
  test(`actual Pi consumes ${externalReady ? 'new external-scope readiness after the original native refusal' : 'bound conflict data'} then records a legitimate rework; only the real receipt unlocks nextWindow`, async (t) => {
    const blocked = externalReady ? await externallyBlockedSource(t) : undefined;
    const f = blocked?.f ?? (await fixture(t)),
      old = blocked?.old ?? (await deferred(f));
    if (!externalReady)
      await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
    const r = await context(f);
    assert.equal(r?.suggestedAction, 'review_conflict_then_disposition');
    assert.throws(() =>
      f.service.nextWindow(owner, session, f.service.plan(owner, session)!.revision),
    );
    const originalTask = JSON.stringify(f.service.get(owner, f.main.id, f.task.id));
    const work = blocked ? await readySourceWork(blocked) : await reassessmentWork(f);
    const intake = work.intake;
    assert(
      work.selected?.workKey,
      'new changed-path evidence must revive only the open defer work',
    );
    const selected = work.selected,
      attempts = new Set<string>(),
      originalWindow = f.service.plan(owner, session)!.window;
    let calls = 0;
    const errors: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        calls++;
        if (calls === 1) {
          assert.deepEqual(body.tool_choice, {
            type: 'function',
            function: { name: 'record_subagent_disposition' },
          });
          assert(
            body.messages.some(
              (m: any) =>
                m.role === 'system' &&
                m.content.includes('review_conflict_then_disposition') &&
                m.content.includes(sha('export const speed = 3;\n')),
            ),
          );
          assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
        } else if (calls === 2) {
          assert.notEqual(body.tool_choice?.function?.name, 'record_subagent_disposition');
          const tool = body.messages.findLast((m: any) => m.role === 'tool');
          const out = JSON.parse(tool.content);
          assert.equal(out.closed, true);
          assert.equal(out.taskStatusChanged, false);
          assert.equal(out.grantsAcceptance, false);
          assert.equal(f.service.plan(owner, session)!.window, originalWindow);
        } else {
          assert.equal(calls, 3);
          assert.equal(f.service.plan(owner, session)!.window, originalWindow + 1);
        }
        const delta =
          calls === 1
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'source-conflict-decision',
                    type: 'function',
                    function: {
                      name: 'record_subagent_disposition',
                      arguments: JSON.stringify({
                        taskId: f.task.id,
                        decision: 'rework',
                        reason:
                          'The sealed changed path has a different current consumer implementation; close this source attempt and replan without applying stale bytes.',
                      }),
                    },
                  },
                ],
              }
            : calls === 2
              ? {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'source-conflict-next-window',
                      type: 'function',
                      function: {
                        name: 'advance_subagent_window',
                        arguments: JSON.stringify({
                          revision: f.service.plan(owner, session)!.revision,
                        }),
                      },
                    },
                  ],
                }
              : {
                  role: 'assistant',
                  content:
                    'The source attempt is closed for rework; no game acceptance was granted.',
                };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [d, finish] of [
          [delta, null],
          [{}, calls === 1 ? 'tool_calls' : 'stop'],
        ] as const)
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'unbilled-private-fixture',
                object: 'chat.completion.chunk',
                model: 'fixture',
                choices: [{ index: 0, delta: d, finish_reason: finish }],
              }) +
              '\n\n',
          );
        res.end('data: [DONE]\n\n');
      } catch (e) {
        errors.push(String(e));
        res.writeHead(500);
        res.end('fixture assertion failed');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const agent = new Agent({
      initialState: {
        systemPrompt:
          durableGoalSection({
            goalId,
            objective: f.goal.objective,
            contractHash: f.goal.contractHash,
            userConstraints: [],
          }) +
          JSON.stringify({
            collaborationState: { nextWindowGuidance: guidance(f), sourceDeliveryContext: r },
            subagentIntake: intake.text,
          }),
        model: gatewayModel('http://127.0.0.1:' + (server.address() as { port: number }).port),
        tools: createCollaborationTools({
          service: f.service,
          changes: f.changes,
          ground: f.ground,
          owner,
          project: f.main.id,
          session,
          run: work.scope.runId,
          token: 'local-fixture',
          mode: 'demo',
        }),
      },
      identity: { attribution: null },
      streamFn: f.traces.wrap(owner, work.scope.runId, arkStream('local-fixture-only')),
      toolExecution: 'parallel',
      onPayload: (payload) =>
        dispositionWorkRequestPayload(payload, {
          selected,
          scope: work.scope,
          conversationMode: 'goal',
          needsPlanRefresh: false,
          selectedAttemptKeys: attempts,
        }),
      afterToolCall: async ({ toolCall, args, result, isError }) => {
        if (toolCall.name !== 'record_subagent_disposition') return undefined;
        const archive = new ToolContextArchive(f.store),
          detail = archive.save(
            work.scope,
            { ...toolCall, arguments: args as Record<string, unknown> },
            result,
            isError,
            new Date().toISOString(),
          );
        attempts.add(selected.attemptKey);
        const event = f.traces.append(owner, work.scope.runId, {
          kind: 'goal.subagent_disposition_work.attempted',
          name: 'actual Pi invocation',
          spanId: work.scope.runId,
          toolDetailRef: detail.id,
          payload: {
            taskId: f.task.id,
            workKey: selected.workKey,
            attemptKey: selected.attemptKey,
            isError,
          },
        });
        recordSubagentDispositionReassessmentAttempt({
          store: f.store,
          ownerId: owner,
          selected,
          toolDetailRef: detail.id,
          attemptedTraceEventId: event.id,
        });
        return undefined;
      },
    });
    await agent.prompt(
      'Review current source evidence and close the obsolete delivery appropriately.',
    );
    assert.deepEqual(errors, []);
    assert.equal(calls, 3, JSON.stringify(agent.state.messages.at(-1)));
    assert.equal(
      f.service.sourceDisposition(owner, f.main.id, f.task.id)?.receipt?.input.decision,
      'rework',
    );
    assert.equal(JSON.stringify(f.service.get(owner, f.main.id, f.task.id)), originalTask);
    assert.deepEqual(f.store.get('subagent-disposition-receipt', old.id, owner), old);
    assert.equal(f.service.plan(owner, session)!.window, originalWindow + 1);
    assert.equal(
      f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length,
      externalReady ? 2 : 1,
    );
    assert.equal(f.store.get<AgentGoal>('agent-goal', goalId, owner)?.status, 'active');
    assert.equal(
      await readFile(join(f.main.root, 'src/part.js'), 'utf8'),
      'export const speed = 3;\n',
    );
  });

async function reassessmentWork(f: Awaited<ReturnType<typeof fixture>>) {
  const goal = f.store.get<AgentGoal>('agent-goal', goalId, owner)!;
  const source = await snapshotEngineProject(f.main.root, false, false);
  const intake = await readSubagentIntake({
    service: f.service,
    changes: f.changes,
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: goal.currentRunId!,
    goalId,
    contractHash: goal.contractHash!,
    source,
  });
  const scope: SubagentDispositionWorkScope = {
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: goal.currentRunId!,
    goalId,
    contractHash: goal.contractHash!,
    mainSourceSha256: source.sha256,
  };
  f.traces.append(owner, scope.runId, {
    kind: 'goal.subagent_intake.observed',
    name: 'actual host intake',
    spanId: scope.runId,
    payload: intake,
  });
  f.traces.append(owner, scope.runId, {
    kind: 'model.request',
    name: 'actual delivered private page',
    spanId: scope.runId,
    payload: {
      messages: [{ role: 'system', content: JSON.stringify({ subagentIntake: intake.text }) }],
    },
  });
  const prefilter = hasUnreviewedDispositionIntake({
    store: f.store,
    service: f.service,
    scope,
    intake,
  });
  const observed = observeSubagentDispositionWork({
    store: f.store,
    service: f.service,
    scope,
    source,
    intake,
    enabled: true,
  });
  const selected = selectSubagentDispositionWork({
    scope,
    ...observed,
    selectedAttemptKeys: new Set(),
  });
  return { scope, source, intake, prefilter, observed, selected };
}
function independentMain(f: Awaited<ReturnType<typeof fixture>>) {
  const goal = f.store.get<AgentGoal>('agent-goal', goalId, owner)!,
    old = f.store.get<Run>('run', goal.currentRunId!, owner)!;
  f.store.put('run', owner, { ...old, status: 'completed', endedAt: new Date().toISOString() });
  const main = {
    ...old,
    id: randomUUID(),
    status: 'running' as const,
    startedAt: new Date().toISOString(),
  };
  delete main.endedAt;
  f.store.put('run', owner, main);
  f.store.put('agent-goal', owner, { ...goal, currentRunId: main.id });
  f.traces.start({ owner, project: f.main.id, session, run: main.id }, { goalId });
  return main;
}
async function invokeReassessment(
  f: Awaited<ReturnType<typeof fixture>>,
  selected: SelectedSubagentDispositionWork,
  decision: 'defer' | 'rework',
  fail = false,
) {
  const s = selected.scope,
    tools = createCollaborationTools({
      service: f.service,
      changes: f.changes,
      ground: f.ground,
      owner,
      project: f.main.id,
      session,
      run: s.runId,
      token: 'local-fixture',
      mode: 'demo',
    }),
    tool = tools.find((t) => t.name === 'record_subagent_disposition')!;
  const args = {
    taskId: f.task.id,
    decision,
    reason: 'A real current source-path comparison requires a fresh explicit delivery decision.',
    ...(decision === 'defer'
      ? {
          missingEvidence: [
            'Need an independent runtime observation before deciding to integrate these source bytes.',
          ],
        }
      : {}),
  };
  if (fail) f.setExternalConfirmed(false);
  const callId = randomUUID();
  let result: any,
    isError = false;
  try {
    result = await tool.execute(callId, args);
  } catch (error) {
    isError = true;
    result = { content: [{ type: 'text', text: String(error) }], details: { failed: true } };
  }
  isError ||= result.details?.failed === true;
  const archive = new ToolContextArchive(f.store),
    detail = archive.save(
      { ownerId: owner, projectId: f.main.id, sessionId: session, runId: s.runId },
      { id: callId, name: tool.name, arguments: args },
      result,
      isError,
      new Date().toISOString(),
    );
  const event = f.traces.append(owner, s.runId, {
    kind: 'goal.subagent_disposition_work.attempted',
    name: 'real source invocation',
    spanId: s.runId,
    toolDetailRef: detail.id,
    status: isError ? 'failed' : 'observed',
    payload: {
      taskId: f.task.id,
      workKey: selected.workKey,
      attemptKey: selected.attemptKey,
      isError,
    },
  });
  const record = recordSubagentDispositionReassessmentAttempt({
    store: f.store,
    ownerId: owner,
    selected,
    toolDetailRef: detail.id,
    attemptedTraceEventId: event.id,
  });
  return { record, event, detail, isError };
}

async function externallyBlockedSource(t: TestContext) {
  const f = await fixture(t),
    old = await deferred(f);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  const selected = (await reassessmentWork(f)).selected!;
  const failed = await invokeReassessment(f, selected, 'rework', true);
  assert(failed.isError);
  f.setExternalConfirmed(true);
  independentMain(f);
  const intent = {
    id: sha('unrelated-main-original-observation'),
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: f.parent.id,
    sourceVersion: sha('old-source'),
    sha256: sha('old-image'),
  };
  f.store.put('image-observation-intent', owner, intent);
  const pending: HostPendingExternal[] = [
    {
      id: 'image-observation:' + intent.id,
      requestId: 'image-observation:' + intent.id,
      intentId: intent.id,
      source: 'image-observation-intent',
      status: 'unknown',
    },
  ];
  return { f, old, failed, intent, pending };
}
async function readySourceWork(
  b: Awaited<ReturnType<typeof externallyBlockedSource>>,
  options: {
    pending?: HostPendingExternal[];
    pendingComplete?: boolean;
    cloneProof?: boolean;
    enabled?: boolean;
  } = {},
) {
  const { f } = b,
    work = await reassessmentWork(f),
    goal = f.store.get<AgentGoal>('agent-goal', goalId, owner)!,
    task = f.service.get(owner, f.main.id, f.task.id),
    observedActivity = f.service.observation(owner, f.main.id, task.id).activity;
  let confirmation = confirmSubagentSourceExternalScope({
    store: f.store,
    ownerId: owner,
    task,
    goal,
    mainRunId: work.scope.runId,
    decision: 'rework',
    pending: options.pending ?? b.pending,
    pendingComplete: options.pendingComplete ?? true,
    backendOrigin: 'http://127.0.0.1:1',
    activity: {
      workerAttached: observedActivity.workerAttached,
      workerStarted: observedActivity.workerStarted,
      merging: observedActivity.merging,
      cancellationRequested: observedActivity.cancellationRequested,
    },
  });
  if (options.cloneProof) confirmation = structuredClone(confirmation);
  const externalReadiness = new Map([[task.id, confirmation]]);
  const prefilter = hasUnreviewedDispositionIntake({
    store: f.store,
    service: f.service,
    scope: work.scope,
    intake: work.intake,
    externalReadiness,
  });
  const observed = observeSubagentDispositionWork({
    store: f.store,
    service: f.service,
    scope: work.scope,
    source: work.source,
    intake: work.intake,
    enabled: options.enabled ?? true,
    externalReadiness,
  });
  const selected = selectSubagentDispositionWork({
    scope: work.scope,
    ...observed,
    selectedAttemptKeys: new Set(),
  });
  return { ...work, confirmation, prefilter, observed, selected };
}

test('fresh branded external scope creates one new source decision opportunity after a real refused native call, keeping old unknown and old attempt intact', async (t) => {
  const b = await externallyBlockedSource(t),
    { f } = b;
  const original = JSON.stringify([b.old, b.failed.record, b.failed.detail, b.intent]);
  const ready = await readySourceWork(b),
    selected = ready.selected!;
  assert(ready.prefilter);
  assert(selected?.candidate.readinessReassessment);
  assert.equal(selected.candidate.reassessment, undefined);
  assert.notEqual(selected.workKey, b.failed.record.id);
  assert.equal(selected.workKey, selected.attemptKey);
  assert.equal(selected.candidate.readinessReassessment.previousAttempt.id, b.failed.record.id);
  assert.equal(selected.candidate.readinessReassessment.feesOfRetainedUnknown, 'not-assessed');
  assert.equal(
    f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length,
    1,
    'selection does not consume',
  );
  const payload = {
    messages: [{ role: 'system', content: JSON.stringify({ subagentIntake: ready.intake.text }) }],
    tools: [
      {
        type: 'function',
        function: { name: 'record_subagent_disposition', parameters: { type: 'object' } },
      },
    ],
  };
  const projected = dispositionWorkRequestPayload(payload, {
    selected,
    scope: ready.scope,
    conversationMode: 'goal',
    needsPlanRefresh: false,
  });
  assert.deepEqual(projected?.tool_choice, {
    type: 'function',
    function: { name: 'record_subagent_disposition' },
  });
  assert.equal(projected?.messages, payload.messages);
  assert.equal(projected?.tools, payload.tools);
  const actual = await invokeReassessment(f, selected, 'rework');
  assert.equal(actual.isError, false);
  assert.equal(actual.record.evidence.version, 'external-scope-defer-readiness-v1');
  assert.equal(actual.record.decisionSuccess, 'not-assessed');
  assert.equal(actual.record.progressGranted, false);
  assert.equal(f.service.sourceDisposition(owner, f.main.id, f.task.id)?.closed, true);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, true);
  assert.equal(f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 2);
  assert.equal(
    JSON.stringify([
      f.store.get('subagent-disposition-receipt', b.old.id, owner),
      f.store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, b.failed.record.id, owner),
      f.store.get('tool-detail', b.failed.detail.id, owner),
      f.store.get('image-observation-intent', b.intent.id, owner),
    ]),
    original,
  );
  assert.equal(
    await readFile(join(f.main.root, 'src/part.js'), 'utf8'),
    'export const speed = 3;\n',
  );
  assert.equal(f.store.get<AgentGoal>('agent-goal', goalId, owner)?.status, 'active');
});

test('readiness identity excludes new Main, unrelated file and unrelated pending collection, and failed invocation stays consumed', async (t) => {
  const b = await externallyBlockedSource(t),
    { f } = b;
  const first = await readySourceWork(b),
    key = first.selected!.workKey;
  independentMain(f);
  await writeFile(join(f.main.root, 'unrelated.txt'), 'unrelated new source bytes');
  const second = await readySourceWork(b, { pending: [] });
  assert.equal(second.selected?.workKey, key);
  assert.notEqual(second.scope.runId, first.scope.runId);
  const actual = await invokeReassessment(f, second.selected!, 'rework', true);
  assert.equal(actual.record.toolState, 'failed');
  assert.equal(actual.record.toolIsError, true);
  assert.equal(actual.record.decisionSuccess, 'not-assessed');
  f.setExternalConfirmed(true);
  independentMain(f);
  const next = await readySourceWork(b);
  assert.equal(next.prefilter, false);
  assert.equal(next.selected, undefined);
  assert.equal(f.service.sourceDisposition(owner, f.main.id, f.task.id)?.closed, false);
  assert.deepEqual(
    f.store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, b.failed.record.id, owner),
    b.failed.record,
  );
});

for (const boundary of [
  'unbranded',
  'pending-incomplete',
  'task-pending',
  'ambiguous-pending',
  'native-unknown',
  'wrong-error',
  'old-trace-foreign',
  'disabled',
] as const)
  test(`new source readiness cannot bypass ${boundary}`, async (t) => {
    const b = await externallyBlockedSource(t),
      { f } = b;
    let options: Parameters<typeof readySourceWork>[1] = {};
    if (boundary === 'unbranded') options = { cloneProof: true };
    if (boundary === 'pending-incomplete') options = { pendingComplete: false };
    if (boundary === 'disabled') options = { enabled: false };
    if (boundary === 'task-pending') {
      f.store.put('image-observation-intent', owner, { ...b.intent, runId: f.task.id });
    }
    if (boundary === 'ambiguous-pending')
      options = {
        pending: [
          {
            id: 'unattributed-accepted',
            requestId: 'unattributed-accepted',
            projectId: f.main.id,
            sessionId: session,
            status: 'unknown',
          },
        ],
      };
    if (boundary === 'native-unknown')
      f.store.put('tool-detail', owner, { ...b.failed.detail, state: 'unknown' });
    if (boundary === 'wrong-error')
      f.store.put('tool-detail', owner, {
        ...b.failed.detail,
        summary: 'a different failure must not unlock external-scope retry',
      });
    if (boundary === 'old-trace-foreign') {
      const h = f.store.get<any>('trace-head', b.failed.record.sourceRunId, owner)!;
      f.store.put('trace-head', owner, { ...h, goalId: randomUUID() });
    }
    const next = await readySourceWork(b, options);
    assert.equal(next.selected, undefined);
    assert.equal(f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 1);
    assert.equal(f.service.sourceDisposition(owner, f.main.id, f.task.id)?.receipt?.id, b.old.id);
  });

test('a damaged presence at the new readiness key cannot be treated as unused or overwrite the old native attempt', async (t) => {
  const b = await externallyBlockedSource(t),
    ready = await readySourceWork(b),
    key = ready.selected!.workKey!;
  b.f.store.put(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner, {
    id: key,
    untrusted: 'damaged native journal presence',
  });
  const next = await readySourceWork(b);
  assert.equal(next.prefilter, false);
  assert.equal(next.selected, undefined);
  assert.deepEqual(
    b.f.store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, b.failed.record.id, owner),
    b.failed.record,
  );
});

test('fresh source readiness revalidates the original failed detail instead of trusting a cached eligible candidate', async (t) => {
  const b = await externallyBlockedSource(t),
    ready = await readySourceWork(b);
  assert(ready.selected);
  b.f.store.put('tool-detail', owner, { ...b.failed.detail, state: 'unknown' });
  assert.equal(
    selectSubagentDispositionWork({
      scope: ready.scope,
      ...ready.observed,
      selectedAttemptKeys: new Set(),
    }),
    undefined,
  );
  const clone = structuredClone(ready.observed);
  assert.equal(
    selectSubagentDispositionWork({ scope: ready.scope, ...clone, selectedAttemptKeys: new Set() }),
    undefined,
  );
  assert.equal(b.f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 1);
});

test('open defer requires actual changed-path bytes; a new Run, unrelated file and selection alone cannot consume or refresh evidence', async (t) => {
  const f = await fixture(t),
    old = await deferred(f);
  assert.equal((await reassessmentWork(f)).selected, undefined);
  await writeFile(join(f.main.root, 'unrelated.txt'), 'outside the delivery');
  independentMain(f);
  assert.equal((await reassessmentWork(f)).selected, undefined);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  const first = await reassessmentWork(f);
  assert(first.selected?.workKey);
  assert(first.prefilter);
  assert.equal(
    first.selected.candidate.reassessment!.files[0].previousMainSha256,
    sha('export const speed = 1;\n'),
  );
  assert.equal(
    first.selected.candidate.reassessment!.files[0].mainSha256,
    sha('export const speed = 3;\n'),
  );
  assert.equal(f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 0);
  const key = first.selected.workKey;
  independentMain(f);
  await writeFile(join(f.main.root, 'unrelated.txt'), 'different outside bytes');
  const next = await reassessmentWork(f);
  assert.equal(next.selected?.workKey, key);
  assert.equal(next.selected?.attemptKey, key);
  const invocation = await invokeReassessment(f, next.selected!, 'defer');
  assert.equal(invocation.record.outcome, 'invoked');
  assert.equal(invocation.record.decisionSuccess, 'not-assessed');
  assert.equal(invocation.record.progressGranted, false);
  const current = f.service.sourceDisposition(owner, f.main.id, f.task.id)!;
  assert.equal(current.receipt?.input.decision, 'defer');
  assert.notEqual(current.receipt?.id, old.id);
  assert.equal(current.closed, false);
  assert.deepEqual(f.store.get('subagent-disposition-receipt', old.id, owner), old);
  independentMain(f);
  assert.equal(
    (await reassessmentWork(f)).selected,
    undefined,
    'a new defer and Run cannot force the same evidence again',
  );
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 4;\n');
  const changed = await reassessmentWork(f);
  assert(changed.selected?.workKey);
  assert.notEqual(changed.selected.workKey, key);
  await invokeReassessment(f, changed.selected, 'defer');
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  assert.equal(
    (await reassessmentWork(f)).selected,
    undefined,
    'returning to already consumed bytes does not refresh the ticket',
  );
  assert.throws(
    () =>
      f.store.db
        .prepare('DELETE FROM records WHERE kind=? AND id=?')
        .run(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, key),
    /immutable/,
  );
  assert.throws(
    () => f.store.put(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner, { id: key, tampered: true }),
    /immutable/,
  );
});

test('a real failed disposition invocation consumes only its evidence key across restart and cannot claim a successful decision', async (t) => {
  const f = await fixture(t),
    old = await deferred(f);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  const selected = (await reassessmentWork(f)).selected!;
  assert(selected?.workKey);
  const attempt = await invokeReassessment(f, selected, 'rework', true);
  assert(attempt.isError);
  assert.equal(attempt.record.toolIsError, true);
  assert.equal(attempt.record.outcome, 'invoked');
  assert.equal(attempt.record.decisionSuccess, 'not-assessed');
  assert.equal(f.service.sourceDisposition(owner, f.main.id, f.task.id)?.receipt?.id, old.id);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  independentMain(f);
  const next = await reassessmentWork(f);
  assert.equal(next.selected, undefined);
  const reopened = new Store(join(f.dataDir, 'test.sqlite'));
  try {
    assert.deepEqual(
      reopened.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, attempt.record.id, owner),
      attempt.record,
    );
    const restored = observeSubagentDispositionWork({
      store: reopened,
      service: f.service,
      scope: next.scope,
      source: next.source,
      intake: next.intake,
      enabled: true,
    });
    assert.equal(
      selectSubagentDispositionWork({
        scope: next.scope,
        ...restored,
        selectedAttemptKeys: new Set(),
      }),
      undefined,
      'a fresh Store must retain the consumed failure ticket',
    );
  } finally {
    reopened.close();
  }
  const record = recordSubagentDispositionReassessmentAttempt({
    store: f.store,
    ownerId: owner,
    selected,
    toolDetailRef: attempt.detail.id,
    attemptedTraceEventId: attempt.event.id,
  });
  assert.equal(record.id, attempt.record.id);
  for (const patch of [
    { ownerId: 'foreign' },
    { toolDetailRef: 'missing' },
    { attemptedTraceEventId: 'missing' },
  ])
    assert.throws(() =>
      recordSubagentDispositionReassessmentAttempt({
        store: f.store,
        ownerId: owner,
        selected,
        toolDetailRef: attempt.detail.id,
        attemptedTraceEventId: attempt.event.id,
        ...patch,
      }),
    );
});

for (const kind of [
  'wrong-old-hash',
  'missing-old-payload',
  'foreign-old-payload',
  'credit-unknown',
  'credit-exhausted',
  'revoked-write',
  'active-worker',
  'lease-conflict',
  'stale-current-intake',
] as const)
  test(
    'defer reassessment rejects ' + kind + ' without altering the old receipt or Task',
    async (t) => {
      const f = await fixture(t),
        old = await deferred(f);
      await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
      const ready = await reassessmentWork(f);
      assert(ready.selected);
      const originalTask = JSON.stringify(f.service.get(owner, f.main.id, f.task.id));
      if (
        kind === 'wrong-old-hash' ||
        kind === 'missing-old-payload' ||
        kind === 'foreign-old-payload'
      ) {
        const ref = ready.selected.candidate.reassessment!.previousIntake.ref,
          value = f.store.get<any>('trace-payload', ref, owner)!;
        if (kind === 'wrong-old-hash')
          f.store.put('trace-payload', owner, { ...value, text: value.text + ' ' });
        else {
          f.store.db
            .prepare("DELETE FROM records WHERE kind='trace-payload' AND id=? AND owner=?")
            .run(ref, owner);
          if (kind === 'foreign-old-payload') f.store.put('trace-payload', 'foreign', value);
        }
      }
      if (kind.startsWith('credit-')) {
        const goal = f.store.get<AgentGoal>('agent-goal', goalId, owner)!;
        f.store.put('agent-goal', owner, {
          ...goal,
          creditState: {
            status: kind === 'credit-unknown' ? 'unknown' : 'exhausted',
          } as AgentGoal['creditState'],
        });
      }
      if (kind === 'revoked-write')
        f.store.put('project', owner, { ...f.projects.get(f.main.id, owner), access: 'read' });
      if (kind === 'active-worker') {
        const observation = f.service.observation.bind(f.service);
        f.service.observation = (...args) => {
          const v = observation(...args);
          return { ...v, activity: { ...v.activity, workerAttached: true } };
        };
      }
      if (kind === 'lease-conflict')
        f.service.leases.acquire(owner, f.main.id, f.task.id, ['src/']);
      if (kind === 'stale-current-intake')
        await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 9;\n');
      const source =
        kind === 'stale-current-intake'
          ? await snapshotEngineProject(f.main.root, false, false)
          : ready.source;
      const observed = observeSubagentDispositionWork({
        store: f.store,
        service: f.service,
        scope: ready.scope,
        source,
        intake: ready.intake,
        enabled: true,
      });
      assert.equal(
        selectSubagentDispositionWork({
          scope: ready.scope,
          ...observed,
          selectedAttemptKeys: new Set(),
        }),
        undefined,
      );
      assert.deepEqual(f.store.get('subagent-disposition-receipt', old.id, owner), old);
      assert.equal(JSON.stringify(f.service.get(owner, f.main.id, f.task.id)), originalTask);
      assert.equal(f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 0);
    },
  );

for (const decision of ['rework', 'reject', 'integrate_requested'] as const)
  test('new bytes never reopen an existing ' + decision + ' disposition', async (t) => {
    const f = await fixture(t),
      old = await deferred(f);
    await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
    await reassessmentWork(f); // a real intake and actual delivered page are required by recordDisposition
    await f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      randomUUID(),
      {
        taskId: f.task.id,
        decision,
        reason:
          'The Main records this explicit decision after reading the real private implementation.',
      },
      f.changes,
    );
    await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 4;\n');
    independentMain(f);
    const next = await reassessmentWork(f);
    assert.equal(next.prefilter, false);
    assert.equal(next.selected, undefined);
    assert.equal(
      f.service.sourceDisposition(owner, f.main.id, f.task.id)?.receipt?.input.decision,
      decision,
    );
    assert.deepEqual(f.store.get('subagent-disposition-receipt', old.id, owner), old);
    assert.equal(f.store.list(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, owner).length, 0);
  });
