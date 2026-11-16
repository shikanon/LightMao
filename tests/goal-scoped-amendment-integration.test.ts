import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:http';
import { Agent } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { SubagentMemoryService } from '../apps/agent/subagent-memory.ts';
import { SubagentTaskContexts } from '../apps/agent/subagent-task-context.ts';
import { GoalAmendmentService, readGoalAmendmentLineage, goalUserAmendmentKind,
  goalTaskConstraintUpdateKind, goalPlanAmendmentImpactKind,
  type LocalGoalAmendmentScope } from '../apps/agent/goal-scoped-amendment.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { GoalTaskConstraintBoundaries, readGoalTaskConstraintBoundary, goalTaskConstraintBoundaryKind } from
  '../apps/agent/goal-task-constraint-boundary.ts';
import { readGameContractMigration, readHistoricalGameContractMigration } from '../apps/agent/game-contract-migration.ts';
import { readIntegratedDelivery, readConsumedDependencies, selectUpstreamDeliveries } from '../apps/agent/subagent-dependency-delivery.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { readSubagentIntake } from '../apps/agent/subagent-intake.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { createSubagentSourceSubmissionTool } from '../apps/agent/subagent-source-submission.ts';
import { createGameAssetProduction } from '../apps/agent/game-asset-production.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { observeSubagentDispositionWork, hasUnreviewedDispositionIntake } from '../apps/agent/subagent-disposition-work-host.ts';
import { selectSubagentDispositionWork, dispositionWorkRequestPayload } from '../apps/agent/subagent-disposition-work.ts';
import { recordSubagentDispositionReassessmentAttempt, SUBAGENT_REASSESSMENT_ATTEMPT_KIND } from '../apps/agent/subagent-disposition-reassessment.ts';
import { confirmSubagentSourceExternalScope, assertFreshSubagentSourceExternalScope,
  type SubagentSourceExternalConfirmation } from '../apps/agent/subagent-external-scope.ts';
import { subagentSourceLedgerScope, readSubagentSourceReview } from '../apps/agent/subagent-source-review.ts';
import { durableGoalSection } from '../apps/agent/request-context.ts';
import { goalExternalJobs } from '../apps/agent/goal-external-job-scope.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const canonical = () => ({
  entry: 'index.html', observedFacts: ['Free native user amendment fixture; full-game behavior remains unproven.'],
  timeUnit: 'seconds',
  modules: {
    entry: { path: 'index.html', owner: 'main' },
    rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
    animation: { path: 'runtime/animation.js', owner: 'framework' },
    audio: { path: 'runtime/audio.js', owner: 'framework' },
    swatch: { path: 'assets/swatch.png', owner: 'assets' },
  },
  events: { hit: { producer: { path: 'gameplay/rules.js' },
    consumers: [{ path: 'runtime/animation.js' }, { path: 'runtime/audio.js' }] } },
});
async function fixture(t: any, options: { long?: boolean; noTasks?: boolean; privateImport?: boolean;
  declarations?: boolean; dependencies?: boolean } = {}) {
  const dir = await realpath(await mkdtemp('/tmp/lm-scoped-goal-'));
  const store = new Store(join(dir, 'local.sqlite')), workflows = new WorkflowService(store);
  const executor = new IsolatedExecutor(dir), projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  let collaboration: CollaborationService;
  t.after(async () => {
    const boundaries = store.list<any>(goalTaskConstraintBoundaryKind, 'owner');
    const sourceReviews = store.list<any>('subagent-disposition-receipt', 'owner')
      .filter(value => value.witness.currentReview);
    const compatibilityGranted = boundaries.some(value => value.state === 'acknowledged');
    await collaboration?.close(); await groundTruth.close(); await executor.close(); store.close();
    if (process.env.LIGHTMAO_SCOPED_CAPTURE === '1') {
      const paths = ['apps/agent/goal-scoped-amendment.ts', 'apps/agent/goal-contract-lineage.ts',
        'apps/agent/game-contract-migration.ts', 'apps/agent/subagent-task-context.ts',
        'apps/agent/workflows.ts', 'apps/agent/server.ts', 'apps/agent/isolation.ts',
        'apps/agent/goal-task-constraint-boundary.ts', 'apps/agent/collaboration.ts',
        'apps/agent/subagent-task-context-tools.ts', 'apps/agent/subagent-intake.ts',
        'apps/agent/subagent-source-delivery-context.ts', 'apps/agent/subagent-changes.ts',
        'apps/agent/subagent-dependency-delivery.ts', 'apps/agent/game-collaboration-orchestrator.ts',
        'apps/agent/main-request-source-deliveries.ts', 'apps/agent/main-request-source-intake.ts',
        'apps/agent/subagent-source-review.ts', 'apps/agent/subagent-disposition.ts',
        'apps/agent/subagent-disposition-host.ts', 'apps/agent/subagent-disposition-work.ts',
        'apps/agent/subagent-disposition-work-host.ts', 'apps/agent/subagent-disposition-reassessment.ts',
        'apps/agent/subagent-disposition-readiness.ts', 'apps/agent/subagent-external-scope.ts',
        'apps/agent/goal-external-job-scope.ts', 'packages/shared/subagent-disposition.ts',
        'dist/runtime/file-worker.cjs', 'tests/goal-scoped-amendment-integration.test.ts'];
      const identities = await Promise.all(paths.map(async path => {
        const content = await readFile(join(import.meta.dirname, '..', path));
        return { path, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
      }));
      await writeFile(join(dir, 'capture.private.json'), JSON.stringify({
        protocol: sourceReviews.length ? 'free-scoped-source-review-native-capture-v1' :
          boundaries.length ? 'free-scoped-boundary-native-capture-v1' : 'free-scoped-admission-native-capture-v1',
        name: t.name,
        dataDir: dir, database: join(dir, 'local.sqlite'), identities,
        grantsAcceptance: false, paidRequests: 0, workerCompatibilityGranted: compatibilityGranted,
        constraintBoundaries: boundaries.map(value => ({ ref: value.id, sha256: value.sha256, state: value.state })),
      }, null, 2), { mode: 0o600, flag: 'wx' });
      t.diagnostic('Scoped native capture: ' + dir);
    } else await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available);
  const project = await projects.create('owner', { name: 'Scoped user goal fixture', engine: 'Web', description: '' });
  const nativeContract = canonical();
  if (options.dependencies) Object.assign(nativeContract.modules, {
    icons: { path: 'runtime/icons.js', owner: 'framework', dependsOn: ['swatch'] },
    consumer: { path: 'runtime/consumer.js', owner: 'framework', dependsOn: ['icons'] },
  });
  const files: Record<string, string> = {
    'index.html': '<!doctype html><canvas></canvas>\n',
    'gameplay/rules.js': 'export const damage=2;\n',
    'runtime/animation.js': 'export {damage} from "../gameplay/rules.js";\n',
    'runtime/audio.js': 'export {damage} from "./animation.js";\n',
    'assets/swatch.png': 'free-native-opaque-resource-fixture',
    'docs/game-contract.json': JSON.stringify(nativeContract),
  };
  if (options.dependencies) Object.assign(files, {
    'runtime/icons.js': 'export const icons="unimplemented";\n',
    'runtime/consumer.js': 'export const consumer="unimplemented";\n',
  });
  for (const [path, content] of Object.entries(files))
    await executor.file(project.root, true, 'write_file', { path, content });
  workflows.plan('owner', 'session', project.id, {
    objective: 'Full-game original requirements',
    steps: [
      { id: 'rules', text: 'Match skill damage', acceptance: 'Exact rule behavior', status: 'pending',
        action: 'edit', target: { path: 'gameplay/rules.js' },
        expectedEvidence: [{ kind: 'file', ref: 'gameplay/rules.js' }] },
      { id: 'animation', text: 'Consume damage in animation', acceptance: 'Continuous faithful motion', status: 'pending',
        action: 'edit', target: { path: 'runtime/animation.js' }, dependsOn: ['rules'],
        expectedEvidence: [{ kind: 'file', ref: 'runtime/animation.js' }] },
      { id: 'swatch', text: 'Keep independent art', acceptance: 'Exact resource identity', status: 'pending',
        action: 'edit', target: { path: 'assets/swatch.png' },
        expectedEvidence: [{ kind: 'file', ref: 'assets/swatch.png' }] },
      { id: 'whole-game', text: 'Verify full audiovisual behavior', acceptance: 'All gameplay, pixels, motion and audio',
        status: 'pending', action: 'assess', target: { kind: 'audio', scope: 'whole-game' },
        expectedEvidence: [{ kind: 'audio-assessment' }] },
    ],
  }, true);
  const goal = workflows.create('owner', 'session', project.id,
    (options.long ? 'Preserve the complete original game. '.repeat(90) : '') +
    '根据游戏录屏复刻全部玩法、像素、角色身份、连续动作及完整音轨和同步。', 'demo',
    { evidencePolicy: 'playtest', visualMinScore: 90 });
  const parent: Run = { id: 'native-main', sessionId: 'session', projectId: project.id,
    goalId: goal.id, status: 'running', mode: 'demo', workMode: 'goal',
    prompt: goal.objective, text: '', startedAt: new Date().toISOString() };
  store.put('run', 'owner', parent); workflows.begin('owner', goal.id, parent.id);
  if (options.declarations) {
    // A physically retained free fixture reference, not game fidelity evidence.
    const text = 'Free source/asset obligation index fixture; no media acceptance.';
    await writeFile(join(dir, 'fixture-reference.txt'), text);
    store.put('reference-media', 'owner', { id: 'fixture-reference', projectId: project.id,
      name: 'Free fixture reference', mime: 'text/plain', bytes: Buffer.byteLength(text),
      status: 'ready', sha256: hash(text), path: join(dir, 'fixture-reference.txt'),
      createdAt: new Date().toISOString(), frames: [], audios: [] });
    parent.referenceIds = ['fixture-reference'];
    store.put('run', 'owner', parent);
  }
  const started: string[] = [];
  const terminals = new Map<string, ReturnType<typeof deferred>>();
  const terminal = (id: string) => {
    let value = terminals.get(id);
    if (!value) { value = deferred(); terminals.set(id, value); }
    return value;
  };
  let childBoundary: ((context: ChildContext) => Promise<void>) | undefined;
  let confirmDisposition: NonNullable<ConstructorParameters<typeof CollaborationService>[0]['confirmDisposition']> | undefined;
  collaboration = new CollaborationService({
    store, dataDir: dir, executor, projects, groundTruth,
    report: (_run, _owner, kind, value: any) => {
      if (kind === 'subagent.finished') terminal(value.id).resolve();
    },
    confirmDisposition: input => confirmDisposition?.(input) ?? Promise.resolve(false),
    runChild: async context => {
      started.push(context.task.id);
      // Free native task/specification boundaries only. No model, replay,
      // acceptance evidence or reference game is constructed in this fixture.
      await context.taskContext?.(10000);
      await childBoundary?.(context);
      return { summary: 'Free original native task read; no gameplay or fidelity evidence.', turns: 1 };
    },
  });
  const paths = { gameplay: ['gameplay/rules.js'], framework: options.dependencies
    ? ['runtime/icons.js', 'runtime/consumer.js'] : ['runtime/animation.js', 'runtime/audio.js'],
    assets: ['assets/swatch.png', ...(options.declarations ? ['handoffs/assets/'] : [])] };
  const acceptance = (id: string) => options.declarations && id !== 'assets'
    ? sourceImplementationDeliveryContract(paths[id as keyof typeof paths], 'index.html')
    : 'Main must verify actual behavior';
  collaboration.setPlan('owner', 'session', project.id, {
    objective: 'Original full-game role responsibilities; full normative Goal remains in task packages.',
    milestones: ['Read native scope'],
    roles: Object.entries(paths).map(([id, writePaths]) =>
      ({ id, name: id, kind: 'implementer', writePaths,
        ...(options.declarations ? { capabilities: ['project'], deliveryContract: acceptance(id) } : {}) })) });
  const orchestrationId = hash(dir), baselineRoot = join(dir, 'collaboration-baselines',
    'owner', orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true, force: false });
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  // Original fixture dispatch is recorded before admission. Later source
  // readers authenticate these native Task IDs and the physical baseline;
  // nothing is recreated from an amended Goal or a worker's final prose.
  const dispatch = { id: orchestrationId, parentRunId: parent.id, projectId: project.id,
    sessionId: 'session', goalId: goal.id, goalContractHash: goal.contractHash,
    sourceSha256: baseline.sha256, contractSha256: hash(files['docs/game-contract.json']),
    baselineRoot, taskIds: [] as string[] };
  store.put('game-collaboration-dispatch', 'owner', dispatch);
  const recordDelegation = (task: { id: string }) => {
    dispatch.taskIds.push(task.id);
    store.put('game-collaboration-dispatch', 'owner', { ...dispatch, taskIds: [...dispatch.taskIds] });
    return task;
  };
  if (!options.noTasks) for (const [roleId, writePaths] of Object.entries(paths)) {
    const task = await collaboration.delegate('owner', 'free-fixture', 'session', project.id,
      parent.id, 'demo', { roleId, objective: 'Complete original ' + roleId + ' responsibility',
        acceptance: 'Main must verify actual behavior', writePaths }, undefined, {
        orchestrationId, baselineRoot,
        sourceBinding: { contractPath: 'docs/game-contract.json',
          contractSha256: hash(files['docs/game-contract.json']), sourceSha256: baseline.sha256 },
      });
    recordDelegation(task);
    const settled = await collaboration.wait('owner', project.id, task.id, 25);
    assert.equal(settled.status, 'reported', settled.summary);
  }
  const tasks = collaboration.tasks('owner', 'session');
  const delegateRole = async (roleId: keyof typeof paths, dependsOn: string[] = [], writePaths = paths[roleId]) => {
    let source = { orchestrationId, baselineRoot, sourceBinding: {
      contractPath: 'docs/game-contract.json' as const, contractSha256: hash(files['docs/game-contract.json']),
      sourceSha256: baseline.sha256,
    } };
    if (dependsOn.length) {
      const current = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
      const id = hash('new-current-consumer:' + randomUUID());
      const root = join(dir, 'collaboration-baselines', 'owner', id, 'project');
      await mkdir(join(root, '..'), { recursive: true });
      await cp(project.root, root, { recursive: true, force: false });
      source = { orchestrationId: id, baselineRoot: root, sourceBinding: {
        contractPath: 'docs/game-contract.json',
        contractSha256: current.files.find(file => file.path === 'docs/game-contract.json')!.sha256,
        sourceSha256: current.sha256,
      } };
      store.put('game-collaboration-dispatch', 'owner', { ...dispatch, id, baselineRoot: root,
        goalContractHash: workflows.goal('owner', 'session')!.contractHash,
        sourceSha256: current.sha256, contractSha256: source.sourceBinding.contractSha256, taskIds: [] });
    }
    const task = await collaboration.delegate(
    'owner', 'free-fixture', 'session', project.id, parent.id, 'demo', {
      roleId, objective: 'Complete original ' + roleId + ' responsibility',
      acceptance: acceptance(roleId), writePaths, dependsOn,
    }, undefined, { ...source, ...(options.declarations && roleId === 'assets'
      ? { assetHandoffProtocol: 'incremental-production-v1' as const } : {}) });
    if (dependsOn.length) {
      const current: any = store.get('game-collaboration-dispatch', source.orchestrationId, 'owner');
      store.put('game-collaboration-dispatch', 'owner', { ...current, taskIds: [task.id] });
    } else recordDelegation(task);
    return task;
  };
  if (options.privateImport) {
    const art = tasks.find(task => task.role.id === 'assets')!;
    // The actual private tree acquires an executable module. An opaque art
    // role must not become independent just because its write scope says art.
    await executor.file(join(dir, 'collaboration', 'owner', art.id, 'project'), true, 'write_file', {
      path: 'assets/swatches.js', content: 'export {damage} from "../gameplay/rules.js";',
    });
    const branch = await executor.file<EngineSnapshot>(
      join(dir, 'collaboration', 'owner', art.id, 'project'), false, 'fingerprint_project', {});
    store.put('subagent-task', 'owner', { ...store.get<any>('subagent-task', art.id, 'owner'),
      branchSha256: branch.sha256 });
  }
  const amendments = new GoalAmendmentService({ store, workflows, executor, projects, dataDir: dir });
  const scope: LocalGoalAmendmentScope = { kind: 'local', expectedGoalContractHash: workflows.goal('owner', 'session')!.contractHash!,
    expectedGameContractSha256: hash(files['docs/game-contract.json']),
    expectedMainSourceSha256: baseline.sha256, moduleIds: ['rules'], eventIds: [] };
  const rows = () => store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const preserved = () => store.db.prepare(`SELECT kind,id,owner,data FROM records
    WHERE kind IN ('subagent-task','subagent-execution-attempt','subagent-base','subagent-task-context-v1',
      'subagent-consumed-dependencies-v1','shared-lease') ORDER BY kind,id`).all();
  const sources = async () => ({
    main: await executor.file(project.root, false, 'fingerprint_project', {}),
    baseline: await executor.file(baselineRoot, false, 'fingerprint_project', {}),
    private: await Promise.all(tasks.map(task => executor.file(
      join(dir, 'collaboration', 'owner', task.id, 'project'), false, 'fingerprint_project', {}))),
  });
  return { dir, store, workflows, executor, projects, project, parent, tasks, amendments, goal, scope, groundTruth,
    rows, preserved, sources, started, collaboration, delegateRole, nativeContract,
    awaitTerminal: (id: string) => terminal(id).promise,
    setDispositionConfirmation: (value: NonNullable<typeof confirmDisposition>) => { confirmDisposition = value; },
    setChildBoundary: (value: (context: ChildContext) => Promise<void>) => { childBoundary = value; } };
}

test('real native obsolete source retains original disposition ledger across amendments and actual SDK defer/reject',
  { timeout: 90000 }, async t => {
    const f = await fixture(t, { noTasks: true, declarations: true });
    const traces = new TraceService(f.store);
    traces.start({ owner: 'owner', project: f.project.id, session: 'session', run: f.parent.id }, { goalId: f.goal.id });
    f.setChildBoundary(async context => {
      traces.start({ owner: 'owner', project: f.project.id, session: 'session', run: context.task.id },
        { goalId: f.goal.id, kind: 'subagent', parentTraceId: f.parent.id });
      traces.append('owner', context.task.id, { kind: 'model.request', name: 'free native source callback declarations',
        spanId: context.task.id, payload: { messages: [], tools: ['read_file', 'write_file'].map(name => ({ function: { name } })) } });
      await f.executor.file(context.project.root, true, 'write_file',
        { path: 'gameplay/rules.js', content: 'export const damage=7;\n' }, context.signal, context.assertLive);
    });
    const dispatched = await f.delegateRole('gameplay');
    await f.awaitTerminal(dispatched.id);
    const task = f.collaboration.get('owner', f.project.id, dispatched.id);
    assert.equal(task.status, 'reported', task.summary);
    traces.append('owner', task.id, { kind: 'run.finished', name: 'genuine native callback reported',
      spanId: task.id, status: 'reported' });
    const preserved = f.preserved();
    const changes = new SubagentChangesService({ store: f.store, projects: f.projects, executor: f.executor, dataDir: f.dir });
    const source = () => f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    const amend = async (text: string) => {
      const main = await source(), goal = f.workflows.goal('owner', 'session')!;
      return f.amendments.amend('owner', 'session', text, 'actual-source-review-' + randomUUID(), {
        ...f.scope, expectedGoalContractHash: goal.contractHash!, expectedMainSourceSha256: main.sha256,
      });
    };
    await amend('只修订已声明伤害模块；完整玩法、连续动作、角色身份和全部同步音轨仍须逐项终验。');
    assert.equal(f.collaboration.goalApplicability('owner', f.project.id, task.id).state, 'historical');
    const jobs = goalExternalJobs({ store: f.store, ownerId: 'owner', goalId: f.goal.id,
      projectId: f.project.id, sessionId: 'session', runIds: new Set([f.parent.id, task.id, task.runtimeAttempt!.id]),
      generations: [], perception: [{ id: 'original-native-unknown', projectId: f.project.id,
        sessionId: task.id, runId: task.runtimeAttempt!.id, requestId: 'image-observation:original-native',
        purpose: 'vision', model: 'uninvoked-free-fixture', status: 'unknown',
        inputSha256: hash('native-original-input'), inputManifest: [],
        createdAt: task.createdAt, updatedAt: task.updatedAt } as PerceptionJob] });
    assert.equal(jobs[0].goalScope, 'current', JSON.stringify(jobs));
    const originalPendingProof = confirmSubagentSourceExternalScope({ store: f.store, ownerId: 'owner', task,
      goal: f.workflows.goal('owner', 'session')!, mainRunId: f.parent.id, decision: 'reject',
      source: await source(), pending: jobs, pendingComplete: true,
      activity: { workerAttached: false, workerStarted: false, merging: false, cancellationRequested: false } });
    assert.equal(originalPendingProof.confirmed, false);
    assert.equal(originalPendingProof.classifications[0].relation, 'task');
    assert.equal(jobs[0].status, 'unknown');
    const read = async (externalReadiness?: ReadonlyMap<string, Readonly<SubagentSourceExternalConfirmation>>) => {
      const main = await source(), goal = f.workflows.goal('owner', 'session')!;
      const scope = { ...subagentSourceLedgerScope('owner', task), contractHash: goal.contractHash!,
        runId: f.parent.id, mainSourceSha256: main.sha256 };
      const intake = await readSubagentIntake({ service: f.collaboration, changes,
        contractCompatibility: f.collaboration.contractCompatibility.bind(f.collaboration),
        goalApplicability: f.collaboration.goalApplicability.bind(f.collaboration),
        sourceReview: f.collaboration.sourceReview.bind(f.collaboration),
        ...scope, source: main });
      const observed = observeSubagentDispositionWork({ store: f.store, service: f.collaboration,
        scope, source: main, intake, enabled: true, externalReadiness });
      return { main, scope, intake, observed,
        work: selectSubagentDispositionWork({ scope, ...observed, selectedAttemptKeys: new Set<string>() }) };
    };
    let current = await read();
    assert.equal(current.intake.proof.receipts.length, 1, JSON.stringify(current.intake));
    assert(current.work);
    assert.equal(current.work.candidate.ledgerScope!.contractHash, task.goalBinding!.contractHash);
    assert.equal(current.intake.proof.receipts[0].currentReview?.grantsCompatibility, false);
    const delivery = await f.collaboration.sourceDeliveryContext('owner', f.project.id, 'session', task.id, changes);
    assert.equal(delivery?.status, 'available', JSON.stringify(delivery));
    assert.equal(delivery!.goalApplicability!.state, 'historical');
    assert.equal(delivery!.currentReview!.reviewOnly, true);
    await assert.rejects(f.collaboration.recordDisposition('owner', f.project.id, 'session', f.parent.id,
      'no-borrowed-integration', { taskId: task.id, decision: 'integrate_requested', reason: 'Original source is obsolete' }, changes),
    /未确认原交付兼容/u);
    const confirm: Parameters<typeof f.setDispositionConfirmation>[0] = async input => {
      const goal = f.workflows.goal('owner', 'session')!, main = await source();
      const proofInput = { store: f.store, ownerId: 'owner', task: input.task, goal,
        mainRunId: input.runId, decision: 'reject' as const, pending: [], pendingComplete: true,
        source: main, activity: { workerAttached: false, workerStarted: false, merging: false, cancellationRequested: false } };
      const proof = confirmSubagentSourceExternalScope(proofInput);
      assert.equal(proof.confirmed, true, JSON.stringify(proof));
      return () => assertFreshSubagentSourceExternalScope(proof, proofInput);
    };
    f.setDispositionConfirmation(confirm);
    const wires: unknown[] = [], wireErrors: string[] = [];
    const consume = async (decision: 'defer' | 'reject', expectedError = false) => {
      const selected = current.work!; assert(selected);
      traces.append('owner', f.parent.id, { kind: 'goal.subagent_intake.observed',
        name: 'genuine current source intake', spanId: f.parent.id, payload: current.intake });
      let count = 0;
      const server = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
          const wire = JSON.parse(Buffer.concat(chunks).toString()); wires.push(wire); count++;
          if (count === 1) {
            assert.deepEqual(wire.tool_choice, { type: 'function', function: { name: 'record_subagent_disposition' } });
            const system = JSON.stringify(wire.messages.filter((m: any) => m.role === 'system'));
            assert(system.includes(current.scope.contractHash));
            assert(wire.messages.some((m: any) => m.role === 'system' &&
              String(m.content).includes(JSON.stringify(current.intake.text))));
          }
          const delta = count === 1 ? { role: 'assistant', tool_calls: [{ index: 0,
            id: decision + '-genuine-source-call', type: 'function', function: {
              name: 'record_subagent_disposition', arguments: JSON.stringify({
                taskId: task.id, decision, reason: 'Reviewed obsolete damage implementation against complete current constraints',
                ...(decision === 'defer' ? { missingEvidence: ['Current changed-path damage bytes and actual independent runtime verification'] } : {}),
              }) } }] } : { role: 'assistant', content: expectedError ?
                'The source decision was refused; keep the original defer and external uncertainty.' :
                'Source decision recorded; full game acceptance remains unproven.' };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const [d, finish] of [[delta, null], [{}, count === 1 ? 'tool_calls' : 'stop']])
            res.write('data: ' + JSON.stringify({ id: 'explicit-unbilled-native-source-sdk',
              choices: [{ index: 0, delta: d, finish_reason: finish }] }) + '\n\n');
          res.end('data: [DONE]\n\n');
        } catch (error) { wireErrors.push(String(error)); res.writeHead(500); res.end('{}'); }
      });
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      try {
        const attempts = new Set<string>();
        const outcomes: unknown[] = [];
        const agent = new Agent({ initialState: {
          systemPrompt: durableGoalSection({ goalId: f.goal.id,
            objective: f.goal.objective, contractHash: current.scope.contractHash,
            userConstraints: f.workflows.goal('owner', 'session')!.userConstraints }) +
            JSON.stringify({ completeGoal: f.workflows.goal('owner', 'session'),
            subagentIntake: current.intake.text, sourceDelivery: delivery }),
          model: gatewayModel('http://127.0.0.1:' + (server.address() as { port: number }).port),
          tools: createCollaborationTools({ service: f.collaboration, changes, ground: f.groundTruth,
            owner: 'owner', project: f.project.id, session: 'session', run: f.parent.id, token: 'free-fixture', mode: 'demo' }),
        }, identity: { attribution: null }, streamFn: traces.wrap('owner', f.parent.id, arkStream('explicit-free-fixture')),
        onPayload: payload => dispositionWorkRequestPayload(payload, { selected, scope: current.scope,
          conversationMode: 'goal', needsPlanRefresh: false, selectedAttemptKeys: attempts }),
        afterToolCall: async ({ toolCall, args, result, isError }) => {
          const failed = isError || result.details?.failed === true;
          outcomes.push({ tool: toolCall.name, result, failed });
          attempts.add(selected.attemptKey);
          const detail = new ToolContextArchive(f.store).save(current.scope,
            { ...toolCall, arguments: args as Record<string, unknown> }, result, failed, new Date().toISOString());
          const event = traces.append('owner', f.parent.id, { kind: 'goal.subagent_disposition_work.attempted',
            name: 'actual native SDK decision', spanId: f.parent.id, toolDetailRef: detail.id,
            payload: { taskId: task.id, workKey: selected.workKey, attemptKey: selected.attemptKey, isError: failed } });
          if (selected.workKey) recordSubagentDispositionReassessmentAttempt({
            store: f.store, ownerId: 'owner', selected, toolDetailRef: detail.id, attemptedTraceEventId: event.id });
          return undefined;
        } });
        await agent.prompt('审阅当前约束下的原始源码交付。');
        assert.equal(count, 2, JSON.stringify(agent.state.messages.at(-1))); assert.deepEqual(wireErrors, []);
        assert.equal((outcomes[0] as { failed: boolean })?.failed, expectedError, JSON.stringify(outcomes));
        assert.equal(f.collaboration.sourceDisposition('owner', f.project.id, task.id)?.receipt?.input.decision,
          expectedError ? 'defer' : decision, JSON.stringify({ outcomes, messages: agent.state.messages }));
      } finally {
        server.closeAllConnections();
        await new Promise<void>(done => server.close(() => done()));
      }
    };
    await consume('defer');
    const first = f.collaboration.sourceDisposition('owner', f.project.id, task.id)!;
    assert.equal(first.receipt!.scope.contractHash, task.goalBinding!.contractHash);
    assert.equal(first.receipt!.witness.currentReview!.currentGoalHash, current.scope.contractHash);
    f.setDispositionConfirmation(async input => {
      await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: 'export const damage=13;\n' });
      await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: 'export const damage=2;\n' });
      return confirm(input);
    });
    await assert.rejects(f.collaboration.recordDisposition('owner', f.project.id, 'session', f.parent.id,
      'byte-restoring-native-race', { taskId: task.id, decision: 'reject',
        reason: 'Actual consumed source must still refuse native write settlement races' }, changes), /状态已变化/u);
    assert.equal(f.collaboration.sourceDisposition('owner', f.project.id, task.id)!.receipt!.id, first.receipt!.id);
    f.setDispositionConfirmation(confirm);
    await amend('再次核对同一伤害职责，全部原约束逐字保留；不得用静态页面替代完整动作与音画同步。');
    current = await read(); assert.equal(current.work, undefined);
    assert.equal(hasUnreviewedDispositionIntake({ store: f.store, service: f.collaboration,
      scope: current.scope, intake: current.intake }), false);
    await f.executor.file(f.project.root, true, 'write_file', { path: 'notes/unrelated.txt', content: 'unrelated source edit' });
    current = await read(); assert.equal(current.work, undefined);
    await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: 'export const damage=8;\n' });
    current = await read(); assert(current.work?.candidate.reassessment, JSON.stringify(current));
    assert.equal(current.work!.candidate.reassessment!.scope.contractHash, task.goalBinding!.contractHash);
    const consumedKey = current.work!.workKey!;
    f.setDispositionConfirmation(async () => false);
    await consume('reject', true);
    const failedAttempt: any = f.store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, consumedKey, 'owner');
    assert.equal(failedAttempt.toolState, 'failed');
    assert.equal(failedAttempt.grantsAcceptance, false);
    current = await read(); assert.equal(current.work, undefined);
    await amend('保留全部旧约束；新的需求版本不能刷新已失败的同一源码重审机会。');
    current = await read(); assert.equal(current.work, undefined);
    await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: 'export const damage=9;\n' });
    current = await read(); assert(current.work?.candidate.reassessment);
    await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: 'export const damage=8;\n' });
    current = await read(); assert.equal(current.work, undefined);
    f.setDispositionConfirmation(confirm);
    const readinessInput = { store: f.store, ownerId: 'owner', task,
      goal: f.workflows.goal('owner', 'session')!, mainRunId: f.parent.id, decision: 'reject' as const,
      pending: [], pendingComplete: true, source: await source(),
      activity: { workerAttached: false, workerStarted: false, merging: false, cancellationRequested: false } };
    const readiness = confirmSubagentSourceExternalScope(readinessInput);
    assert.equal(readiness.confirmed, true, JSON.stringify(readiness));
    current = await read(new Map([[task.id, readiness]]));
    assert(current.work?.candidate.readinessReassessment, JSON.stringify(current));
    assert.notEqual(current.work!.workKey, consumedKey);
    await consume('reject');
    const closed = f.collaboration.sourceDisposition('owner', f.project.id, task.id)!;
    assert.equal(closed.closed, true);
    assert.equal(closed.receipt!.sequence, 2);
    assert.equal(closed.receipt!.previous!.id, first.receipt!.id);
    assert.equal(closed.attemptId, first.attemptId);
    assert.deepEqual(f.store.get(SUBAGENT_REASSESSMENT_ATTEMPT_KIND, consumedKey, 'owner'), failedAttempt);
    assert.notEqual(closed.receipt!.witness.currentReview!.currentGoalHash, first.receipt!.witness.currentReview!.currentGoalHash);
    await amend('保留全部原要求，继续核验完整游戏；旧拒绝记录不可借追加需求重新打开。');
    current = await read(); assert.equal(current.work, undefined);
    assert.deepEqual(f.preserved(), preserved);
    assert.equal(f.store.list( 'goal-task-constraint-boundary-v1', 'owner').length, 0);
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    const db = new DatabaseSync(join(f.dir, 'local.sqlite'), { readOnly: true });
    const readonlyStore = { db, get: f.store.get.bind(f.store), list: f.store.list.bind(f.store) };
    // Route actual reads through the physically read-only connection.
    readonlyStore.get = ((kind: string, id: string, owner: string) => {
      const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, owner) as { data: string } | undefined;
      return row && JSON.parse(row.data);
    }) as typeof readonlyStore.get;
    readonlyStore.list = ((kind: string, owner: string) => (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
      .all(kind, owner) as { data: string }[]).map(row => JSON.parse(row.data))) as typeof readonlyStore.list;
    try { assert(readSubagentSourceReview(readonlyStore, 'owner', task,
      f.workflows.goal('owner', 'session'), await source())); } finally { db.close(); }
    if (process.env.LIGHTMAO_SCOPED_CAPTURE === '1') await writeFile(join(f.dir, 'source-review-observations.private.json'),
      JSON.stringify({ protocol: 'free-scoped-source-review-observations-v1',
        originalTask: task, originalRows: preserved, mainSource: await source(),
        intake: current.intake, first, closed, delivery, originalPendingProof, jobs, wires,
        currentGoal: f.workflows.goal('owner', 'session'),
        taskSnapshot: f.collaboration.get('owner', f.project.id, task.id),
        grantsAcceptance: false, grantsPermissions: false, paidRequests: 0 }, null, 2), { mode: 0o600, flag: 'wx' });
    t.diagnostic('Six actual loopback SDK requests; original source ledger, failed ticket, fresh readiness and four complete amendments authenticated.');
  });

test('native new consumers authenticate original transitive deliveries across two amendments without rewriting consumed history',
  { timeout: 600000 }, async t => {
    const f = await fixture(t, { noTasks: true, dependencies: true });
    const arrived = deferred(), release = deferred();
    f.setChildBoundary(async context => {
      if (context.task.role.id === 'assets') {
        arrived.resolve(); await release.promise;
        await context.assertLive();
        await f.executor.file(context.project.root, true, 'write_file', {
          path: 'assets/swatch.png', content: 'native-original-delivery-after-first-local-amendment',
        }, context.signal, context.assertLive);
      } else {
        await context.assertLive();
        const path = context.task.writePaths[0], upstream = path === 'runtime/icons.js'
          ? 'assets/swatch.png' : 'runtime/icons.js';
        const original = await f.executor.file<string>(context.project.root, false, 'read_file',
          { path: upstream }, context.signal);
        assert(original.includes(path === 'runtime/icons.js' ? 'native-original-delivery' : 'native-consumed-icons'));
        const content = path === 'runtime/icons.js'
          ? 'import swatch from "../assets/swatch.png"; export const icons="native-consumed-icons";\n'
          : 'import {icons} from "./icons.js"; export const consumer=icons;\n';
        await f.executor.file(context.project.root, true, 'write_file', { path, content },
          context.signal, context.assertLive);
      }
    });
    const a = await f.delegateRole('assets'); await arrived.promise;
    const amend = async (messageId: string, damage: number) => {
      const contract = structuredClone(f.nativeContract);
      (contract.modules.rules as any).damage = damage;
      const text = JSON.stringify(contract);
      await f.executor.file(f.project.root, true, 'write_file', { path: 'docs/game-contract.json', content: text });
      const source = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
      return f.amendments.amend('owner', 'session', '仅修订技能伤害；保留完整游戏、连续动作及完整音轨同步终验。',
        messageId, { ...f.scope, expectedGoalContractHash: f.workflows.goal('owner', 'session')!.contractHash!,
          expectedGameContractSha256: hash(text), expectedMainSourceSha256: source.sha256 });
    };
    const first = await amend('native-dependency-first-user', 3);
    release.resolve();
    const integrate = async (id: string) => {
      await f.awaitTerminal(id);
      const reported = await f.collaboration.wait('owner', f.project.id, id, 25);
      assert.equal(reported.status, 'reported', reported.summary);
      await f.collaboration.verify('owner', f.project.id, f.parent.id, id);
      return f.collaboration.merge('owner', f.project.id, f.parent.id, id, new AbortController().signal);
    };
    const mergedA = await integrate(a.id), originalA = readIntegratedDelivery(f.store, 'owner', mergedA);
    assert(originalA.contractMigration);
    const b = await f.delegateRole('framework', [a.id], ['runtime/icons.js']);
    const mergedB = await integrate(b.id);
    const originalB = readIntegratedDelivery(f.store, 'owner', mergedB);
    const consumedB = readConsumedDependencies(f.store, 'owner', mergedB);
    assert.deepEqual(consumedB.deliveries, [originalA]);
    assert.equal(consumedB.applicability!.length, 1);
    assert.equal(consumedB.applicability![0].consumedGoalBinding!.contractHash, first.goal.contractHash);
    const originalRecords = f.store.db.prepare(`SELECT kind,id,owner,data FROM records
      WHERE kind IN ('subagent-integrated-delivery-v1','subagent-consumed-dependencies-v1',
        'subagent-execution-attempt','subagent-task-context-v1') ORDER BY kind,id`).all();
    const second = await amend('native-dependency-second-user', 4);
    // Original proofs remain readable before any second-amendment Main
    // acknowledgement. History alone must still refuse a new consumer.
    assert.deepEqual(readIntegratedDelivery(f.store, 'owner', mergedA), originalA);
    assert.deepEqual(readIntegratedDelivery(f.store, 'owner', mergedB), originalB);
    assert.deepEqual(readConsumedDependencies(f.store, 'owner', mergedB), consumedB);
    const current = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    const probe = { ...mergedB, id: 'unstarted-current-consumer',
      goalBinding: { goalId: f.goal.id, contractHash: second.goal.contractHash! },
      sourceBinding: { ...mergedB.sourceBinding!, sourceSha256: current.sha256,
        contractSha256: current.files.find(file => file.path === 'docs/game-contract.json')!.sha256 },
      writePaths: ['runtime/consumer.js'], dependsOn: [b.id], upstreamDeliveries: undefined,
      consumedDependencies: undefined };
    assert.throws(() => selectUpstreamDeliveries(f.store, 'owner', probe),
      (error: any) => error.code === 'SUBAGENT_DEPENDENCY_INVALID');
    assert.throws(() => selectUpstreamDeliveries(f.store, 'owner', probe, current),
      (error: any) => error.code === 'SUBAGENT_DEPENDENCY_INVALID');
    const c = await f.delegateRole('framework', [b.id], ['runtime/consumer.js']);
    const mergedC = await integrate(c.id), consumedC = readConsumedDependencies(f.store, 'owner', mergedC);
    assert.deepEqual(consumedC.deliveries, [originalB]);
    assert.equal(consumedC.applicability![0].consumedGoalBinding!.contractHash, second.goal.contractHash);
    assert.equal(consumedC.applicability![0].mainSourceSha256, current.sha256);
    assert.equal(mergedC.status, 'merged');
    for (const row of originalRecords as any[])
      assert.deepEqual(f.store.db.prepare('SELECT kind,id,owner,data FROM records WHERE kind=? AND id=? AND owner=?')
        .get(row.kind, row.id, row.owner), row);
    assert.deepEqual(readIntegratedDelivery(f.store, 'owner', mergedA), originalA);
    assert.deepEqual(readConsumedDependencies(f.store, 'owner', mergedB), consumedB);
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    // Corruption is injected only into this disposable native fixture.
    const migration = readHistoricalGameContractMigration(f.store, 'owner', mergedA, originalA.contractMigration!);
    assert.throws(() => f.store.put('game-contract-migration-v1', 'owner',
      { ...migration, originalGoalSha256: '0'.repeat(64) }), /immutable/);
    f.store.db.exec('DROP TRIGGER immutable_game_contract_migration_update');
    f.store.put('game-contract-migration-v1', 'owner', { ...migration, originalGoalSha256: '0'.repeat(64) });
    assert.throws(() => readIntegratedDelivery(f.store, 'owner', mergedA), /历史迁移/);
    assert.throws(() => readConsumedDependencies(f.store, 'owner', mergedC));
    f.store.put('game-contract-migration-v1', 'owner', migration);
    const base: any = f.store.get('subagent-base', b.id, 'owner');
    f.store.put('subagent-base', 'owner', { ...base, snapshot: { ...base.snapshot, totalBytes: base.snapshot.totalBytes + 1 } });
    assert.throws(() => readConsumedDependencies(f.store, 'owner', mergedC),
      { code: 'GOAL_SCOPED_AMENDMENT_INVALID', statusCode: 409 });
    f.store.put('subagent-base', 'owner', base);
    const consumption: any = f.store.get('subagent-consumed-dependencies-v1', consumedB.id, 'owner');
    assert.throws(() => f.store.put('subagent-consumed-dependencies-v1', 'owner',
      { ...consumption, baselineSha256: '0'.repeat(64) }), /immutable/);
    f.store.db.exec('DROP TRIGGER immutable_subagent_consumed_dependencies_v1_update');
    f.store.put('subagent-consumed-dependencies-v1', 'owner',
      { ...consumption, baselineSha256: '0'.repeat(64) });
    assert.throws(() => readConsumedDependencies(f.store, 'owner', mergedC), /消费回执/);
    f.store.put('subagent-consumed-dependencies-v1', 'owner', consumption);
    const finalSource = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    const freshProbe = { ...probe, id: 'refused-with-drifted-main', dependsOn: [a.id],
      sourceBinding: { ...probe.sourceBinding, sourceSha256: finalSource.sha256 } };
    await f.executor.file(f.project.root, true, 'write_file',
      { path: 'gameplay/rules.js', content: 'export const damage=unobservedSource;\n' });
    const drifted = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    assert.throws(() => selectUpstreamDeliveries(f.store, 'owner', freshProbe, drifted),
      (error: any) => error.code === 'SUBAGENT_DEPENDENCY_INVALID');
    await f.executor.file(f.project.root, true, 'write_file',
      { path: 'gameplay/rules.js', content: 'export const damage=2;\n' });
    assert.deepEqual(await f.executor.file(f.project.root, false, 'fingerprint_project', {}), finalSource);
    if (process.env.LIGHTMAO_SCOPED_CAPTURE === '1') await writeFile(join(f.dir, 'dependency-observations.private.json'),
      JSON.stringify({ protocol: 'free-scoped-dependency-history-native-v1', originalA, originalB,
        consumedB, consumedC, mergedA, mergedB, mergedC, originalRecords, first: first.receipt.id,
        second: second.receipt.id, current, finalSource, drifted, started: f.started,
        refusalChecks: ['history-only', 'unacknowledged-current-main', 'immutable-migration',
          'corrupt-migration', 'corrupt-original-baseline', 'immutable-consumption', 'corrupt-consumption', 'drifted-main'],
        paidRequests: 0, grantsAcceptance: false, grantsPermissions: false },
      null, 2), { mode: 0o600, flag: 'wx' });
  });

for (const migrateContract of [false, true])
test('real running native workers consume current constraints while affected mutation stops and independent art integrates' +
  (migrateContract ? ' across a local game contract change' : ''),
  { timeout: 90000 }, async t => {
    const f = await fixture(t, { noTasks: true });
    const reached = new Map<string, ChildContext>();
    const arrivals = deferred(), release = deferred(), artBoundaryFinished = deferred();
    const seen: unknown[] = [];
    f.setChildBoundary(async context => {
      reached.set(context.task.role.id, context);
      if (reached.size === 2) arrivals.resolve();
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(Error('native fixture stopped at pending boundary'));
        context.signal.addEventListener('abort', abort, { once: true });
        void release.promise.then(() => {
          context.signal.removeEventListener('abort', abort); resolve();
        }, reject);
      });
      if (context.task.role.id === 'gameplay') {
        await context.assertLive();
        await f.executor.file(context.project.root, true, 'write_file',
          { path: 'gameplay/rules.js', content: 'export const damage=999;\n' },
          context.signal, context.assertLive);
        return;
      }
      try {
      const view: any = await context.taskContext!(14000);
      assert(view.currentUpdate?.ref);
      assert(view.displayedFields.some((value: any) => value.field === 'current-constraint:0'));
      const page: any = await context.readTaskContext!({
        packageRef: context.task.contextPackage!.ref, updateRef: view.currentUpdate.ref,
        field: 'current-constraint:0', offset: 0,
      }, context.signal);
      const end: any = await context.readTaskContext!({
        packageRef: context.task.contextPackage!.ref, updateRef: page.updateRef,
        field: 'current-constraint:0', offset: page.nextOffset,
      }, context.signal);
      assert.equal(page.text + end.text, text);
      assert.equal(end.provenance.currentGoalHash, amended.goal.contractHash);
      seen.push(view, page, end);
      await f.executor.file(context.project.root, true, 'write_file',
        { path: 'assets/swatch.png', content: 'native-independent-art-changed-with-current-constraints' },
        context.signal, context.assertLive);
      } finally { artBoundaryFinished.resolve(); }
    });
    const art = await f.delegateRole('assets'), gameplay = await f.delegateRole('gameplay');
    await arrivals.promise;
    if (migrateContract) {
      const contract = canonical();
      (contract.modules.rules as any).damage = 3;
      const text = JSON.stringify(contract);
      await f.executor.file(f.project.root, true, 'write_file',
        { path: 'docs/game-contract.json', content: text });
      f.scope.expectedGameContractSha256 = hash(text);
      f.scope.expectedMainSourceSha256 = (await f.executor.file<EngineSnapshot>(
        f.project.root, false, 'fingerprint_project', {})).sha256;
    }
    const originalArt = f.collaboration.get('owner', f.project.id, art.id);
    const originalRules = f.collaboration.get('owner', f.project.id, gameplay.id);
    const originalSpecification = f.store.get('subagent-task-context-v1', originalArt.contextPackage!.ref, 'owner');
    const originalAttempt = f.store.get('subagent-execution-attempt', originalArt.runtimeAttempt!.id, 'owner');
    const text = '保留完整原始复刻要求。'.repeat(450) + '终验必须包括完整音轨、角色身份、连续动作相位和音画同步。';
    const amended = await f.amendments.amend('owner', 'session', text, 'running-genuine-user', f.scope);
    assert.deepEqual(f.collaboration.get('owner', f.project.id, art.id), originalArt);
    assert.deepEqual(f.collaboration.get('owner', f.project.id, gameplay.id), originalRules);
    release.resolve();
    // Observe the free worker callback completing, then use the product's
    // unchanged25-second wait to inspect its actual terminal publication.
    await artBoundaryFinished.promise;
    const settledRules = await f.collaboration.wait('owner', f.project.id, gameplay.id, 25);
    const settledArt = await f.collaboration.wait('owner', f.project.id, art.id, 25);
    assert.equal(settledRules.status, 'stale', settledRules.summary);
    assert.equal(settledArt.status, 'reported', settledArt.summary);
    assert.equal(settledRules.runtimeAttempt!.id, originalRules.runtimeAttempt!.id);
    assert.equal(settledArt.runtimeAttempt!.id, originalArt.runtimeAttempt!.id);
    assert.equal(settledArt.contextPackage!.ref, originalArt.contextPackage!.ref);
    assert.deepEqual(settledArt.sourceBinding, originalArt.sourceBinding);
    assert.deepEqual(settledArt.goalBinding, originalArt.goalBinding);
    assert.deepEqual(f.store.get('subagent-task-context-v1', originalArt.contextPackage!.ref, 'owner'), originalSpecification);
    assert.deepEqual(f.store.get('subagent-execution-attempt', originalArt.runtimeAttempt!.id, 'owner'), originalAttempt);
    assert.equal(await f.executor.file(reached.get('gameplay')!.project.root, false, 'read_file',
      { path: 'gameplay/rules.js' }), 'export const damage=2;\n');
    const witness = readGoalTaskConstraintBoundary(f.store, 'owner',
      f.collaboration.get('owner', f.project.id, art.id))!;
    assert.equal(witness.state, 'acknowledged');
    assert.equal(witness.currentContract.userConstraints[0].text, text);
    assert.equal(witness.originalGoalHash, f.goal.contractHash);
    assert.equal(witness.grantsAcceptance, false); assert.equal(seen.length, 3);
    const observed = f.collaboration.observation('owner', f.project.id, art.id);
    assert.equal(observed.matchesCurrentGoal, true);
    assert.equal(observed.goalApplicability.state, 'acknowledged');
    assert.equal(observed.goalApplicability.scope, 'recorded-boundary');
    assert.equal(observed.goalApplicability.grantsPermissions, false);
    const changes = new SubagentChangesService({
      store: f.store, projects: f.projects, executor: f.executor, dataDir: f.dir,
    });
    const source = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    const intakeInput = { service: f.collaboration,
      contractCompatibility: f.collaboration.contractCompatibility.bind(f.collaboration),
      goalApplicability: f.collaboration.goalApplicability.bind(f.collaboration),
      changes, ownerId: 'owner', projectId: f.project.id, sessionId: 'session',
      runId: f.parent.id, goalId: f.goal.id, contractHash: amended.goal.contractHash!, source };
    const intake = await readSubagentIntake(intakeInput);
    assert.equal(intake.proof.receipts.length, 1);
    assert.equal(intake.proof.receipts[0].taskId, art.id);
    assert.equal(intake.proof.receipts[0].goalApplicability?.scope, 'supplied-main-snapshot');
    assert.equal(intake.proof.receipts[0].goalApplicability?.witness?.mainSourceSha256, source.sha256);
    assert(JSON.parse(intake.text).tasks[0].page.text.includes('native-independent-art'));
    const delivery = await f.collaboration.sourceDeliveryContext('owner', f.project.id, 'session', art.id, changes);
    assert.equal(delivery?.status, 'available', JSON.stringify(delivery));
    assert.deepEqual(delivery!.originalGoalBinding, originalArt.goalBinding);
    assert.equal(delivery!.contractHash, amended.goal.contractHash);
    assert.equal(delivery!.goalApplicability?.scope, 'supplied-main-snapshot');
    if (migrateContract) assert(delivery!.contractCompatibility);
    // A recorded observation alone must not admit a new actual Main version.
    await f.executor.file(f.project.root, true, 'write_file',
      { path: 'gameplay/rules.js', content: 'export const damage=73;\n' });
    const drifted = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    assert.equal(f.collaboration.observation('owner', f.project.id, art.id).matchesCurrentGoal, true);
    assert.notEqual(f.collaboration.goalApplicability('owner', f.project.id, art.id, drifted).state, 'acknowledged');
    const refused = await readSubagentIntake({ ...intakeInput, source: drifted });
    assert.equal(refused.proof.receipts.length, 0);
    assert(refused.rejected.some(value => value.taskId === art.id && value.code === 'SUBAGENT_INTAKE_SCOPE'));
    const reviewOnly = await f.collaboration.sourceDeliveryContext('owner', f.project.id, 'session', art.id, changes);
    assert.equal(reviewOnly?.status, 'available');
    assert.equal(reviewOnly!.goalApplicability!.state, 'historical');
    assert.equal(reviewOnly!.currentReview!.grantsCompatibility, false);
    await f.executor.file(f.project.root, true, 'write_file',
      { path: 'gameplay/rules.js', content: 'export const damage=2;\n' });
    if (migrateContract) {
      const migration = readGameContractMigration(f.store, 'owner',
        f.collaboration.get('owner', f.project.id, art.id), f.scope.expectedGameContractSha256)!;
      assert(migration);
      assert.equal(migration.originalGoal.contractHash, f.goal.contractHash);
      assert.equal(migration.currentGoal!.contractHash, amended.goal.contractHash);
      assert.equal(migration.goalConstraintBoundary!.currentGoalHash, amended.goal.contractHash);
      assert.equal((migration.userGoalContract as { sha256: string }).sha256, f.goal.contractHash);
      assert.equal(migration.filesApplied, false);
    }
    assert(f.store.list<any>(goalTaskConstraintBoundaryKind, 'owner').some(value =>
      value.taskId === gameplay.id && value.state === 'invalidated'));
    const verified = await f.collaboration.verify('owner', f.project.id, f.parent.id, art.id);
    assert.equal(verified.status, 'verified');
    const merged = await f.collaboration.merge('owner', f.project.id, f.parent.id, art.id, new AbortController().signal);
    assert.equal(merged.status, 'merged');
    assert.equal(await f.executor.file(f.project.root, false, 'read_file', { path: 'assets/swatch.png' }),
      'native-independent-art-changed-with-current-constraints');
    assert.equal(merged.goalBinding!.contractHash, f.goal.contractHash);
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    if (process.env.LIGHTMAO_SCOPED_CAPTURE === '1') await writeFile(join(f.dir, 'index-observations.private.json'),
      JSON.stringify({ protocol: 'free-scoped-current-index-native-v1', source, intake, delivery,
        drifted, refused, observed, originalArt, originalRules, merged,
        grantsAcceptance: false, grantsPermissions: false, paidRequests: 0 }, null, 2), { mode: 0o600, flag: 'wx' });
  });

test('native source and asset declarations remain original and visible with explicit applicability after a local amendment',
  { timeout: 90000 }, async t => {
    const f = await fixture(t, { noTasks: true, declarations: true });
    const remaining = ['Full original gameplay, continuous motion and complete synchronized audio remain unverified.'];
    f.setChildBoundary(async context => {
      if (context.task.role.id === 'assets') {
        const production = createGameAssetProduction({
          store: f.store, owner: 'owner', task: context.task, root: context.project.root,
          executor: f.executor, runs: context.runIds, assertLive: context.assertLive,
          commit: context.commitAssetProduction!,
        });
        const result = await production.tool.execute('free-native-production',
          { summary: 'No media generated; actual original obligations only.', remaining }, context.signal);
        assert.equal((result.details as any).failed, undefined, JSON.stringify(result));
      } else {
        await f.executor.file(context.project.root, true, 'write_file',
          { path: 'runtime/animation.js', content: 'export {damage} from "../gameplay/rules.js";\nexport const pending=true;\n' },
          context.signal, context.assertLive);
        const baseline = f.store.get<{ snapshot: EngineSnapshot }>('subagent-base', context.task.id, 'owner')!.snapshot;
        const tool = createSubagentSourceSubmissionTool({
          store: f.store, owner: 'owner', task: context.task, root: context.project.root,
          executor: f.executor, baseline, tools: ['read_file', 'write_file', 'inspect_module_links'],
          assertLive: context.assertLive, commit: context.commitSourceSubmission!,
        });
        const result = await tool.execute('free-native-source',
          { summary: 'Real private source with declared unverified behavior.', remaining }, context.signal);
        assert.equal((result.details as any).failed, undefined, JSON.stringify(result));
      }
    });
    const art = await f.delegateRole('assets');
    await f.collaboration.wait('owner', f.project.id, art.id, 25);
    const framework = await f.delegateRole('framework');
    await f.collaboration.wait('owner', f.project.id, framework.id, 25);
    const originalArt = f.collaboration.get('owner', f.project.id, art.id),
      originalFramework = f.collaboration.get('owner', f.project.id, framework.id);
    assert.equal(originalArt.status, 'reported', originalArt.summary);
    assert.equal(originalFramework.status, 'reported', originalFramework.summary);
    assert(originalArt.assetProduction && originalFramework.sourceSubmission);
    const originals = f.preserved();
    const result = await f.amendments.amend('owner', 'session',
      '修改技能规则；完整音轨、动作相位和同步仍须终验。', 'declaration-scope-user', f.scope);
    assert.deepEqual(f.preserved(), originals);
    assert.equal(f.collaboration.goalApplicability('owner', f.project.id, art.id).state, 'historical');
    const before = f.collaboration.sourceSubmissionObligations('owner', f.project.id, 'session').tasks;
    assert.equal(before.length, 1);
    assert.deepEqual(before[0].remaining, remaining);
    assert.equal(before[0].goalApplicability.state, 'historical');
    assert.deepEqual(before[0].goalApplicability.originalGoalBinding, originalFramework.goalBinding);
    const verified = await f.collaboration.verify('owner', f.project.id, f.parent.id, art.id);
    assert.equal(verified.status, 'verified');
    const production = f.collaboration.assetProductionObligations('owner', f.project.id, 'session').tasks;
    assert.equal(production.length, 1);
    assert.equal((production[0].goalApplicability as any).state, 'acknowledged');
    assert.equal((production[0].goalApplicability as any).scope, 'recorded-boundary');
    assert.equal((production[0].goalApplicability as any).currentGoalBinding.contractHash, result.goal.contractHash);
    assert.deepEqual(production[0].remaining, remaining);
    assert.equal(production[0].ref, originalArt.assetProduction.ref);
    assert.equal(production[0].grantsAcceptance, false);
    assert(Buffer.byteLength(JSON.stringify(production)) < 6000);
    assert.deepEqual(f.collaboration.get('owner', f.project.id, art.id).goalBinding, originalArt.goalBinding);
    // The affected original declaration does not disappear when its worker is
    // invalidated at the ordinary verification boundary.
    await assert.rejects(f.collaboration.verify('owner', f.project.id, f.parent.id, framework.id));
    const after = f.collaboration.sourceSubmissionObligations('owner', f.project.id, 'session').tasks;
    assert.equal(after[0].taskStatus, 'stale');
    assert.equal(after[0].availability, 'authenticated_declaration');
    assert.equal(after[0].goalApplicability.state, 'historical');
    assert.deepEqual(after[0].remaining, remaining);
    assert.equal(after[0].ref, originalFramework.sourceSubmission.ref);
    assert.deepEqual(f.collaboration.get('owner', f.project.id, framework.id).goalBinding, originalFramework.goalBinding);
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    if (process.env.LIGHTMAO_SCOPED_CAPTURE === '1') await writeFile(join(f.dir, 'obligation-observations.private.json'),
      JSON.stringify({ protocol: 'free-scoped-current-obligations-native-v1', originalArt, originalFramework,
        before, production, after, remaining, result, grantsAcceptance: false, grantsPermissions: false,
        paidRequests: 0 }, null, 2), { mode: 0o600, flag: 'wx' });
  });

for (const selected of ['module', 'event'] as const)
  test('real native scoped user ' + selected + ' amendment preserves original Task and full normative bytes',
    { timeout: 60000 }, async t => {
      const f = await fixture(t, { long: selected === 'module' });
      const before = f.preserved(), sources = await f.sources();
      const scope = selected === 'event' ? { ...f.scope, moduleIds: [], eventIds: ['hit'] } : f.scope;
      const text = (selected === 'module' ? 'Every original audiovisual requirement remains mandatory. '.repeat(75) : '') +
        '技能伤害必须与原片一致；终验仍包含全部音轨、角色身份、连续动作相位和音画同步。';
      const { goal, receipt } = await f.amendments.amend('owner', 'session', text, 'genuine-user-message', scope);
      assert.equal(goal.id, f.goal.id); assert.equal(goal.objective, f.goal.objective);
      assert.equal(goal.userConstraints!.at(-1)!.text, text);
      assert.equal(goal.userConstraints!.at(-1)!.sourceMessageId, 'genuine-user-message');
      assert.equal(receipt.currentContract.sha256, goal.contractHash);
      assert.equal(receipt.request.scope.kind, 'local');
      const art = receipt.tasks.find(task => task.originalTask.role.id === 'assets')!;
      assert.equal(art.classification, 'unaffected-candidate', JSON.stringify(art.reasons));
      for (const role of ['gameplay', 'framework']) {
        const affected = receipt.tasks.find(task => task.originalTask.role.id === role)!;
        assert.equal(affected.classification, 'affected', JSON.stringify(affected.reasons));
        assert.deepEqual(affected.impact!.affectedModules, ['animation', 'audio', 'rules']);
      }
      assert(receipt.tasks.every(task => task.sources && task.originalSpecification && task.originalAttempt));
      assert.equal(receipt.grantsCompatibility, false); assert.equal(receipt.grantsAcceptance, false);
      assert.deepEqual(f.preserved(), before); assert.deepEqual(await f.sources(), sources);
      assert.equal(f.started.length, 3); assert.deepEqual(goal.evidence, []);
      const read = readGoalAmendmentLineage(f.store, 'owner', goal.id, 'session', f.project.id,
        f.goal.contractHash!, goal.contractHash!);
      assert.equal(read.entirelyLocal, true); assert.equal(read.receipts.length, 1);
      assert.deepEqual(read.receipts[0], receipt);
      const plan = f.store.get<any>(goalPlanAmendmentImpactKind, receipt.planImpact!.ref, 'owner');
      assert.equal(plan.steps.find((step: any) => step.stepId === 'swatch').classification, 'unaffected-candidate');
      assert.equal(plan.steps.find((step: any) => step.stepId === 'animation').classification, 'affected');
      assert.equal(plan.steps.find((step: any) => step.stepId === 'whole-game').classification, 'affected');
      const contexts = new SubagentTaskContexts(f.store,
        new SubagentMemoryService({ store: f.store, dataDir: f.dir }));
      const original = f.tasks.find(task => task.role.id === 'assets')!;
      assert.throws(() => contexts.load('owner', original), /完整约束版本已变化/);
      assert.equal(contexts.loadOriginal('owner', original).id, original.contextPackage!.ref);
      assert.equal(f.store.list<any>(goalTaskConstraintUpdateKind, 'owner').length, 3);
      assert(f.store.list<any>(goalTaskConstraintUpdateKind, 'owner').every(update =>
        update.state === 'pending-safe-boundary' && update.grantsCompatibility === false &&
        update.completeCurrentContract.userConstraints.at(-1).text === text &&
        update.originalGoalBinding.contractHash === f.goal.contractHash));
      assert.throws(() => f.store.put(goalUserAmendmentKind, 'owner', receipt), /immutable/);
      assert.throws(() => f.store.remove(goalUserAmendmentKind, receipt.id, 'owner'), /immutable/);
      // Normative identity/refusal is not a game completion claim.
      assert.notEqual(goal.status, 'completed'); assert.equal(goal.completion, undefined);
    });

test('unscoped prose remains global even when it says only or names a role', { timeout: 60000 }, async t => {
  const f = await fixture(t), before = f.preserved();
  const result = await f.amendments.amend('owner', 'session',
    'Only fix gameplay damage; leave assets alone. 保留完整游戏验收。', 'unscoped-user');
  assert.deepEqual(result.receipt.request.scope, { kind: 'global' });
  assert(result.receipt.tasks.every(task => task.classification === 'affected'));
  assert.deepEqual(f.preserved(), before);
  assert.equal(readGoalAmendmentLineage(f.store, 'owner', f.goal.id, 'session', f.project.id,
    f.goal.contractHash!, result.goal.contractHash!).entirelyLocal, false);
});

test('native safe boundary refuses source and Task races, authenticates immutable updates read-only and rejects repaired corruptions',
  { timeout: 90000 }, async t => {
    const f = await fixture(t);
    const amended = await f.amendments.amend('owner', 'session', '技能伤害与原片一致，完整音轨、连续动作和同步仍必须验收。',
      'boundary-audit-user', f.scope);
    const art = f.collaboration.get('owner', f.project.id, f.tasks.find(task => task.role.id === 'assets')!.id);
    const boundaries = new GoalTaskConstraintBoundaries({
      store: f.store, dataDir: f.dir, executor: f.executor, projects: f.projects,
    });
    const boundary = { kind: 'main-verification' as const, attemptId: art.runtimeAttempt!.id, runId: f.parent.id };
    const call = f.executor.file.bind(f.executor);
    const beforeRecords = f.store.list(goalTaskConstraintBoundaryKind, 'owner');
    for (const fault of ['main-source', 'private-source', 'late-main-source', 'task'] as const) {
      let injected = false, branchFingerprints = 0;
      f.executor.file = (async (root: string, writable: boolean, operation: string, args: any, ...rest: any[]) => {
        const value = await (call as any)(root, writable, operation, args, ...rest);
        if (root === f.projects.get(art.id, 'owner').root && operation === 'fingerprint_project')
          branchFingerprints++;
        if (!injected && (fault === 'late-main-source'
            ? root === f.projects.get(art.id, 'owner').root && operation === 'fingerprint_project' && branchFingerprints === 2
            : root === f.project.root && operation === 'read_file' && args.path === 'docs/game-contract.json')) {
          injected = true;
          if (fault === 'task') f.store.put('subagent-task', 'owner', { ...art, acceptance: 'changed while reading' });
          else {
            const target = fault === 'main-source' || fault === 'late-main-source'
              ? f.project.root : f.projects.get(art.id, 'owner').root;
            await call(target, true, 'write_file', { path: 'assets/swatch.png', content: 'raced source bytes' });
          }
        }
        return value;
      }) as typeof f.executor.file;
      try {
        await assert.rejects(boundaries.consume('owner', art, boundary),
          (error: any) => error.code === 'GOAL_TASK_CONSTRAINT_BOUNDARY_INVALID' &&
            /变化|原生写入/u.test(error.message));
        assert(injected); assert.deepEqual(f.store.list(goalTaskConstraintBoundaryKind, 'owner'), beforeRecords);
      } finally {
        f.executor.file = call;
        f.store.put('subagent-task', 'owner', art);
        if (fault !== 'task') await call(fault === 'main-source' || fault === 'late-main-source'
          ? f.project.root : f.projects.get(art.id, 'owner').root,
          true, 'write_file', { path: 'assets/swatch.png', content: 'free-native-opaque-resource-fixture' });
      }
    }
    let activePackets = 0, overlappingPackets = 0;
    const packetRoots = new Set<string>();
    f.executor.file = (async (root: string, writable: boolean, operation: string, args: any, ...rest: any[]) => {
      if (operation !== 'read_contract_source_packet')
        return (call as any)(root, writable, operation, args, ...rest);
      packetRoots.add(root); activePackets++;
      overlappingPackets = Math.max(overlappingPackets, activePackets);
      try { return await (call as any)(root, writable, operation, args, ...rest); }
      finally { activePackets--; }
    }) as typeof f.executor.file;
    let record: Awaited<ReturnType<typeof boundaries.consume>>;
    try { record = await boundaries.consume('owner', art, boundary); }
    finally { f.executor.file = call; }
    assert.equal(packetRoots.size, 3, 'all original/Main/private source packets remain required');
    assert(overlappingPackets >= 2, 'independent physical packet reads must overlap');
    assert(record && record.state === 'acknowledged');
    const source = await call<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    assert.equal(readGoalTaskConstraintBoundary(f.store, 'owner', art, source)!.id, record.id);
    const rows = f.rows() as Array<{ kind: string; id: string; owner: string; data: string }>;
    const db = new DatabaseSync(join(f.dir, 'local.sqlite'), { readOnly: true });
    try {
      const reader = {
        get: <T>(kind: string, id: string, owner?: string): T | undefined => {
          const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, owner!);
          return row && JSON.parse(row.data);
        },
        list: <T>(kind: string, owner?: string): T[] =>
          db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner!)
            .map((row: any) => JSON.parse(row.data)),
      };
      assert.deepEqual(readGoalTaskConstraintBoundary(reader, 'owner', art, source), record);
    } finally { db.close(); }
    assert.deepEqual(f.rows(), rows);
    for (const fault of ['property-order', 'current-contract', 'original-attempt', 'source-bytes',
      'private-grant', 'repaired-state', 'missing-update'] as const) {
      const copy = new Store(join(f.dir, 'boundary-' + fault + '.sqlite'));
      try {
        const insert = copy.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)');
        for (const row of rows) insert.run(row.kind, row.id, row.owner, row.data);
        const damaged = copy.get<any>(goalTaskConstraintBoundaryKind, record.id, 'owner')!;
        if (fault === 'property-order')
          copy.put(goalTaskConstraintBoundaryKind, 'owner', Object.fromEntries(Object.entries(damaged).reverse()) as any);
        else if (fault === 'missing-update')
          copy.remove(goalTaskConstraintUpdateKind, damaged.updates[0].ref, 'owner');
        else {
          if (fault === 'current-contract') damaged.currentContract.userConstraints[0].text = 'shortened normative text';
          if (fault === 'original-attempt') damaged.originalTask.runtimeAttempt.id = 'substituted attempt';
          if (fault === 'source-bytes') damaged.sources.main.files[0].text = 'substituted unobserved source';
          if (fault === 'private-grant') damaged.privateProject.root = f.project.root;
          if (fault === 'repaired-state') damaged.state = 'invalidated';
          damaged.originalTaskSha256 = digest(damaged.originalTask);
          const { id: _id, sha256: _sha, ...body } = damaged;
          const sha256 = digest(body), id = digest([goalTaskConstraintBoundaryKind, 'owner', sha256]);
          copy.remove(goalTaskConstraintBoundaryKind, record.id, 'owner');
          copy.put(goalTaskConstraintBoundaryKind, 'owner', { id, sha256, ...body });
        }
        const before = copy.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
        assert.throws(() => readGoalTaskConstraintBoundary(copy, 'owner', art, source),
          (error: any) => ['GOAL_TASK_CONSTRAINT_BOUNDARY_INVALID', 'GOAL_SCOPED_AMENDMENT_INVALID'].includes(error.code));
        assert.deepEqual(copy.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), before);
      } finally { copy.close(); }
    }
    assert.throws(() => f.store.put(goalTaskConstraintBoundaryKind, 'owner', record), /immutable/);
    assert.throws(() => f.store.remove(goalTaskConstraintBoundaryKind, record.id, 'owner'), /immutable/);
    const second = await f.amendments.amend('owner', 'session', '该技能触发次数也须一致，保留全部终验要求。',
      'boundary-audit-second-user', { ...f.scope, expectedGoalContractHash: amended.goal.contractHash! });
    const contexts = new SubagentTaskContexts(f.store, new SubagentMemoryService({ store: f.store, dataDir: f.dir }));
    await boundaries.consume('owner', art, boundary);
    assert.throws(() => contexts.read('owner', art, {
      packageRef: art.contextPackage!.ref, updateRef: record.id, field: 'current-constraint:0', offset: 0,
    }, new AbortController().signal), (error: any) => error.code === 'GOAL_TASK_CONSTRAINT_BOUNDARY_INVALID');
    const current: any = contexts.read('owner', art, {
      packageRef: art.contextPackage!.ref, field: 'current-constraint:1', offset: 0,
    }, new AbortController().signal);
    assert.equal(current.text, second.goal.userConstraints![1].text);
    assert.equal(current.currentGoalHash, second.goal.contractHash);
    assert.equal(second.goal.completion, undefined);
  });

for (const fault of ['stale-goal', 'stale-main', 'stale-contract', 'unknown-module', 'unknown-event',
  'duplicate-module', 'empty-scope', 'wrong-owner', 'wrong-session'] as const)
  test('authenticated scoped preparation refuses ' + fault + ' without persisted changes',
    { timeout: 60000 }, async t => {
      const f = await fixture(t, { noTasks: true }), before = f.rows();
      let scope = structuredClone(f.scope), owner = 'owner', session = 'session';
      if (fault === 'stale-goal') scope.expectedGoalContractHash = 'a'.repeat(64);
      if (fault === 'stale-main') scope.expectedMainSourceSha256 = 'a'.repeat(64);
      if (fault === 'stale-contract') scope.expectedGameContractSha256 = 'a'.repeat(64);
      if (fault === 'unknown-module') scope.moduleIds = ['not-declared'];
      if (fault === 'unknown-event') scope.eventIds = ['not-declared'];
      if (fault === 'duplicate-module') scope.moduleIds = ['rules', 'rules'];
      if (fault === 'empty-scope') scope.moduleIds = [];
      if (fault === 'wrong-owner') owner = 'foreign';
      if (fault === 'wrong-session') session = 'foreign';
      await assert.rejects(f.amendments.prepare(owner, session, '完整新增要求', 'user-amendment', scope));
      assert.deepEqual(f.rows(), before);
    });

for (const fault of ['goal', 'task', 'attempt', 'source', 'private', 'specification', 'plan', 'draft'] as const)
  test('real scoped atomic commit refuses ' + fault + ' race before normative append',
    { timeout: 60000 }, async t => {
      const f = await fixture(t), draft = await f.amendments.prepare('owner', 'session',
        '保留终验完整硬约束，调整技能伤害', 'racing-user', f.scope);
      const original = f.tasks.find(task => task.role.id === 'assets')!;
      if (fault === 'goal') f.store.put('agent-goal', 'owner',
        { ...f.workflows.goal('owner', 'session')!, reason: 'changed during check' });
      if (fault === 'task') f.store.put('subagent-task', 'owner', { ...original, summary: 'changed during check' });
      if (fault === 'plan') f.store.put('agent-plan', 'owner',
        { ...f.store.get<any>('agent-plan', 'session', 'owner'), revision: 999 });
      if (fault === 'attempt') {
        f.store.db.exec('DROP TRIGGER immutable_subagent_attempt_update');
        const attempt = f.store.get<any>('subagent-execution-attempt', original.runtimeAttempt!.id, 'owner');
        f.store.put('subagent-execution-attempt', 'owner', { ...attempt, sha256: 'a'.repeat(64) });
      }
      if (fault === 'specification') {
        f.store.db.exec('DROP TRIGGER immutable_subagent_task_context_update');
        const context = f.store.get<any>('subagent-task-context-v1', original.contextPackage!.ref, 'owner');
        f.store.put('subagent-task-context-v1', 'owner', { ...context, createdAt: 'bad' });
      }
      if (fault === 'source') await f.executor.file(f.project.root, true, 'write_file',
        { path: 'gameplay/rules.js', content: 'export const damage=999;' });
      if (fault === 'private') await f.executor.file(
        join(f.dir, 'collaboration', 'owner', original.id, 'project'), true, 'write_file',
        { path: 'assets/swatch.png', content: 'actual-private-version-changed' });
      if (fault === 'draft') draft.request.text = 'replace complete user requirements';
      const before = f.rows();
      await assert.rejects(f.amendments.commit(draft));
      assert.deepEqual(f.rows(), before);
      assert.equal(f.store.list(goalUserAmendmentKind, 'owner').length, 0);
      assert.equal(f.store.list(goalTaskConstraintUpdateKind, 'owner').length, 0);
      assert.equal(f.workflows.goal('owner', 'session')!.contractHash, f.goal.contractHash);
    });

test('unknown actual private executable dependency cannot become an independent art candidate',
  { timeout: 60000 }, async t => {
    const f = await fixture(t, { privateImport: true }), before = f.preserved();
    const { receipt } = await f.amendments.amend('owner', 'session', '调整技能规则，保留全部终验',
      'unknown-private-source', f.scope);
    const art = receipt.tasks.find(task => task.originalTask.role.id === 'assets')!;
    assert.equal(art.classification, 'unknown', JSON.stringify(art));
    assert(art.reasons.some(reason => reason.includes('执行文件缺少完整模块归属')));
    assert.deepEqual(f.preserved(), before);
  });

test('transactional receipt failure rolls back normative append and old review cancellation',
  { timeout: 60000 }, async t => {
    const f = await fixture(t, { noTasks: true });
    const original = f.workflows.enableSupervision('owner', 'session');
    // A real Workflow review intent seals old review/contract identity; no
    // paid reviewer or fabricated review result is needed for this rollback.
    const run = { ...f.parent, status: 'completed' as const, finishedAt: new Date().toISOString() };
    f.store.put('run', 'owner', run);
    f.workflows.finishRun('owner', run);
    const pending = f.workflows.requestReview('owner', 'session', 'interval');
    const { intent } = f.workflows.startReview('owner', 'session', pending.revision);
    assert(intent);
    const draft = await f.amendments.prepare('owner', 'session', '全量终验约束保持',
      'transaction-rejection', { ...f.scope, expectedGoalContractHash: original.contractHash! });
    f.store.db.exec(`CREATE TRIGGER reject_scope_fixture BEFORE INSERT ON records
      WHEN NEW.kind='${goalTaskConstraintUpdateKind}' OR NEW.kind='${goalUserAmendmentKind}'
      BEGIN SELECT RAISE(ABORT,'explicit fixture insertion failure'); END;`);
    const before = f.rows();
    await assert.rejects(f.amendments.commit(draft), /fixture insertion failure/);
    assert.deepEqual(f.rows(), before);
  });

test('multiple genuine local amendments preserve all full constraints and require every earlier scoped witness',
  { timeout: 60000 }, async t => {
    const f = await fixture(t), before = f.preserved();
    const first = await f.amendments.amend('owner', 'session', '技能伤害与原片一致，保留全部音画终验',
      'local-first', f.scope);
    const second = await f.amendments.amend('owner', 'session', '同一技能触发次数也必须一致，仍保留完整同步音轨和连续动作',
      'local-second', { ...f.scope, expectedGoalContractHash: first.goal.contractHash! });
    assert.deepEqual(second.goal.userConstraints!.slice(0, 1), first.goal.userConstraints);
    assert.equal(second.receipt.tasks.find(task => task.originalTask.role.id === 'assets')!.classification,
      'unaffected-candidate');
    const complete = readGoalAmendmentLineage(f.store, 'owner', f.goal.id, 'session', f.project.id,
      f.goal.contractHash!, second.goal.contractHash!);
    assert.equal(complete.receipts.length, 2); assert.equal(complete.entirelyLocal, true);
    const tail = readGoalAmendmentLineage(f.store, 'owner', f.goal.id, 'session', f.project.id,
      first.goal.contractHash!, second.goal.contractHash!);
    assert.equal(tail.receipts.length, 1); assert.equal(tail.entirelyLocal, true);
    const rows = f.rows(), db = new DatabaseSync(join(f.dir, 'local.sqlite'), { readOnly: true });
    try {
      const reader = {
        get: <T>(kind: string, id: string, owner?: string): T | undefined => {
          assert(owner);
          const row: any = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?').get(kind, id, owner);
          return row && JSON.parse(row.data);
        },
        list: <T>(kind: string, owner?: string): T[] => {
          assert(owner);
          return db.prepare('SELECT data FROM records WHERE kind=? AND owner=? ORDER BY rowid').all(kind, owner)
            .map((row: any) => JSON.parse(row.data));
        },
      };
      assert.deepEqual(readGoalAmendmentLineage(reader, 'owner', f.goal.id, 'session', f.project.id,
        f.goal.contractHash!, second.goal.contractHash!), complete);
    } finally { db.close(); }
    assert.deepEqual(f.rows(), rows); assert.deepEqual(f.preserved(), before);
    const third = await f.amendments.amend('owner', 'session', 'Only rules need edits, but no structured scope.',
      'real-global');
    const fourth = await f.amendments.amend('owner', 'session', '保留完整游戏目标，明确仅调整技能模块',
      'local-after-global', { ...f.scope, expectedGoalContractHash: third.goal.contractHash! });
    assert(fourth.receipt.tasks.every(task => task.classification === 'unknown'));
    assert.equal(readGoalAmendmentLineage(f.store, 'owner', f.goal.id, 'session', f.project.id,
      f.goal.contractHash!, fourth.goal.contractHash!).entirelyLocal, false);
    assert.deepEqual(f.preserved(), before);
  });

test('actual native scoped receipt rejects corrupted sources, specification, directory and repaired candidate classification',
  { timeout: 60000 }, async t => {
    const f = await fixture(t), { goal, receipt } = await f.amendments.amend('owner', 'session',
      '完整音轨和动作终验保持，技能扣血需要一致', 'audited-local', f.scope);
    const originalRows = f.rows() as Array<{ kind: string; id: string; owner: string; data: string }>;
    for (const fault of ['receipt-order', 'missing-update', 'source-bytes', 'original-specification',
      'repaired-classification'] as const) {
      // Fault copies retain the real host's original DB records and physical
      // source snapshots. Never modify the normal witness or source tree.
      const copy = new Store(join(f.dir, fault + '.sqlite'));
      try {
        const insert = copy.db.prepare('INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?)');
        for (const row of originalRows) insert.run(row.kind, row.id, row.owner, row.data);
        const damaged = copy.get<any>(goalUserAmendmentKind, receipt.id, 'owner')!;
        if (fault === 'receipt-order')
          copy.put(goalUserAmendmentKind, 'owner', Object.fromEntries(Object.entries(damaged).reverse()) as any);
        if (fault === 'missing-update') copy.remove(goalTaskConstraintUpdateKind, damaged.taskUpdates[0].ref, 'owner');
        if (fault === 'original-specification') {
          const context = damaged.tasks.find((task: any) => task.originalSpecification).originalSpecification;
          copy.put('subagent-task-context-v1', 'owner', { ...context, createdAt: 'replaced' });
        }
        if (fault === 'source-bytes')
          damaged.tasks.find((task: any) => task.sources).sources.branch.files[0].text = 'unobserved substituted source';
        if (fault === 'repaired-classification') {
          const task = damaged.tasks.find((task: any) => task.originalTask.role.id === 'gameplay');
          task.classification = 'unaffected-candidate';
          const ref = damaged.taskUpdates.find((value: any) => value.taskId === task.taskId);
          const old = copy.get<any>(goalTaskConstraintUpdateKind, ref.ref, 'owner')!;
          const { id: _id, sha256: _sha, ...body } = old;
          body.classification = 'unaffected-candidate';
          const sha256 = digest(body), id = digest([goalTaskConstraintUpdateKind, 'owner', sha256]);
          copy.remove(goalTaskConstraintUpdateKind, old.id, 'owner');
          copy.put(goalTaskConstraintUpdateKind, 'owner', { id, sha256, ...body });
          ref.ref = id; ref.sha256 = sha256;
        }
        if (['source-bytes', 'repaired-classification'].includes(fault)) {
          const { id: _id, sha256: _sha, ...body } = damaged;
          copy.put(goalUserAmendmentKind, 'owner', { id: damaged.id, sha256: digest(body), ...body });
        }
        const before = copy.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
        assert.throws(() => readGoalAmendmentLineage(copy, 'owner', goal.id, 'session', f.project.id,
          f.goal.contractHash!, goal.contractHash!), { code: 'GOAL_SCOPED_AMENDMENT_INVALID' }, fault);
        assert.deepEqual(copy.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), before);
      } finally { copy.close(); }
    }
    assert.deepEqual(f.rows(), originalRows);
  });
