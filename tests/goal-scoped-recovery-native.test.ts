import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { GoalAmendmentService } from '../apps/agent/goal-scoped-amendment.ts';
import { readGoalTaskConstraintBoundary, readHistoricalGoalTaskConstraintBoundary } from '../apps/agent/goal-task-constraint-boundary.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { readSubagentRecoveryLineage, subagentRecoveryLineageKind } from '../apps/agent/subagent-recovery-lineage.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { DatabaseSync } from 'node:sqlite';
import { SubagentTaskContexts } from '../apps/agent/subagent-task-context.ts';
import { readConsumedDependencies, readIntegratedDelivery } from '../apps/agent/subagent-dependency-delivery.ts';
import { prepareGameContractMigration, readGameContractMigration, readHistoricalGameContractMigration } from
  '../apps/agent/game-contract-migration.ts';
import { collectContractSourcePacket } from '../apps/agent/game-contract-source-dependencies.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const originalMessages: AgentMessage[] = [
  { role: 'user', content: 'ORIGINAL_NATIVE_PRIVATE_TASK_TRANSCRIPT', timestamp: 1 },
];

async function fixture(t: TestContext, options: { consumer?: boolean; queued?: boolean } = {}) {
  const dir = await realpath(await mkdtemp('/tmp/lm-scoped-recovery-')), db = join(dir, 'local.sqlite');
  let store = new Store(db), workflows = new WorkflowService(store),
    executor = new IsolatedExecutor(dir), projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir), service: CollaborationService;
  let parent: Run;
  const contexts: ChildContext[] = [];
  const arrivals = new Map<number, ReturnType<typeof gate<ChildContext>>>();
  const terminals = new Map<string, ReturnType<typeof gate<void>>>();
  const arrive = (n: number) => {
    if (!arrivals.has(n)) arrivals.set(n, gate<ChildContext>());
    return arrivals.get(n)!;
  };
  const terminal = (id: string) => {
    if (!terminals.has(id)) terminals.set(id, gate<void>());
    return terminals.get(id)!;
  };
  let finish = false;
  const create = () => new CollaborationService({
    store, executor, projects, groundTruth, dataDir: dir,
    reconcileRecovery: async () => ({ canResume: true }),
    report: (_run, _owner, kind, data: any) => {
      if (kind === 'subagent.finished') terminal(data.id).resolve();
    },
    runChild: async ctx => {
      await ctx.taskContext!(10000);
      if (options.queued && ctx.task.role.id === 'framework') {
        contexts.push(ctx); arrive(contexts.length).resolve(ctx);
        await new Promise<void>((_done, reject) => {
          ctx.signal.addEventListener('abort', () => reject(Error('native held peer host interruption')),
            { once: true });
        });
        return { summary: 'Unreachable held peer', turns: 0 };
      }
      if (options.consumer && ctx.task.role.id === 'assets') {
        await executor.file(ctx.project.root, true, 'write_file', {
          path: 'assets/swatch.png', content: 'native-integrated-upstream-resource',
        }, ctx.signal, ctx.assertLive);
        await ctx.saveTranscript(originalMessages, 3, 'request_boundary');
        return { summary: 'Actual native upstream fixture delivery.', turns: 3 };
      }
      if (!ctx.restored) {
        if (options.consumer) assert.equal(await executor.file(ctx.project.root, false, 'read_file',
          { path: 'assets/swatch.png' }, ctx.signal), 'native-integrated-upstream-resource');
        await executor.file(ctx.project.root, true, 'write_file', {
          path: options.consumer ? 'runtime/icons.js' : 'assets/swatch.png',
          content: options.consumer ? 'export const icons="native-consumed-upstream";\n' : 'native-private-original-resource',
        }, ctx.signal, ctx.assertLive);
        await ctx.saveTranscript(originalMessages, 3, 'request_boundary');
        await ctx.updateMemory(ctx.memoryContext().revision, {
          facts: [], unknowns: [{ id: 'whole-game', text: 'Whole game has not been accepted.' }],
          attempts: [], next: [{ action: 'Continue original private work without replay.' }],
          externalTasks: [{ kind: 'generation', requestId: 'original-request', jobId: 'original-job',
            assetIds: ['original-asset'], status: 'completed' }],
          assetHandoffs: [],
        }, ctx.signal);
      }
      contexts.push(ctx); arrive(contexts.length).resolve(ctx);
      if (finish) return { summary: 'Free recovered resource; no game acceptance.', turns: ctx.task.turns };
      await new Promise<void>((_done, reject) => {
        const abort = () => reject(Error('actual native fixture host interruption'));
        ctx.signal.addEventListener('abort', abort, { once: true });
        if (ctx.signal.aborted) abort();
      });
      return { summary: 'Unreachable', turns: 3 };
    },
  });
  t.after(async () => {
    await service?.close(); await groundTruth.close(); await executor.close(); store.close();
    if (process.env.LIGHTMAO_SCOPED_RECOVERY_CAPTURE === '1') {
      const paths = ['apps/agent/collaboration.ts', 'apps/agent/subagent-recovery.ts',
        'apps/agent/goal-task-constraint-boundary.ts', 'apps/agent/goal-scoped-amendment.ts',
        'apps/agent/subagent-task-context.ts', 'apps/agent/subagent-memory.ts',
        'apps/agent/subagent-recovery-lineage.ts', 'apps/agent/subagent-assignment-identity.ts',
        'apps/agent/subagent-source-review.ts', 'apps/agent/subagent-dependency-delivery.ts',
        'apps/agent/game-contract-migration.ts',
        'tests/goal-scoped-recovery-native.test.ts', 'dist/runtime/file-worker.cjs'];
      const identities = await Promise.all(paths.map(async path => {
        const bytes = await readFile(join(import.meta.dirname, '..', path));
        return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      }));
      await writeFile(join(dir, 'capture.private.json'), JSON.stringify({
        protocol: 'free-scoped-recovery-native-capture-v1', name: t.name, dataDir: dir, database: db,
        identities, paidRequests: 0, grantsAcceptance: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
      t.diagnostic('Scoped recovery capture: ' + dir);
    } else await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available);
  const project = await projects.create('owner', { name: 'Native scoped recovery', engine: 'Web', description: '' });
  const contract = JSON.stringify({
    entry: 'index.html', timeUnit: 'seconds', observedFacts: ['Free fixture; game fidelity remains unknown.'],
    modules: { entry: { path: 'index.html', owner: 'main' },
      rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
      swatch: { path: 'assets/swatch.png', owner: 'assets' },
      ...(options.queued ? { held: { path: 'runtime/held.js', owner: 'framework' } } : {}),
      ...(options.consumer ? { icons: { path: 'runtime/icons.js', owner: 'framework', dependsOn: ['swatch'] } } : {}) },
    events: {},
  });
  for (const [path, content] of Object.entries({
    'index.html': '<!doctype html><canvas></canvas>\n',
    'gameplay/rules.js': 'export const damage=2;\n',
    'assets/swatch.png': 'original-main-resource', 'docs/game-contract.json': contract,
    ...(options.queued ? { 'runtime/held.js': 'export const held="original-main";\n' } : {}),
    ...(options.consumer ? { 'runtime/icons.js': 'export const icons="original-main";\n' } : {}),
  })) await executor.file(project.root, true, 'write_file', { path, content });
  workflows.plan('owner', 'session', project.id, {
    objective: 'All game requirements',
    steps: [{ id: 'art', text: 'Preserve original resource identity', acceptance: 'Actual resource bytes',
      status: 'pending', action: 'edit', target: { path: 'assets/swatch.png' },
      expectedEvidence: [{ kind: 'file', ref: 'assets/swatch.png' }] }],
  }, true);
  const goal = workflows.create('owner', 'session', project.id,
    '根据原视频保留完整玩法、像素、角色身份、连续动作和完整音轨同步。', 'demo',
    { evidencePolicy: 'playtest', visualMinScore: 90 });
  parent = { id: randomUUID(), sessionId: 'session', projectId: project.id, goalId: goal.id,
    status: 'running', mode: 'demo', workMode: 'goal', prompt: goal.objective, text: '',
    startedAt: new Date().toISOString() };
  store.put('run', 'owner', parent); workflows.begin('owner', goal.id, parent.id);
  service = create();
  service.setPlan('owner', 'session', project.id, { objective: goal.objective,
    milestones: ['Original task'],
    roles: [{ id: 'assets', name: 'assets', kind: 'implementer', capabilities: ['project'],
      writePaths: ['assets/swatch.png'] },
      ...(options.queued ? [
        { id: 'framework', name: 'framework', kind: 'implementer' as const,
          capabilities: ['project' as const], writePaths: ['runtime/held.js'] },
        { id: 'gameplay', name: 'gameplay', kind: 'implementer' as const,
          capabilities: ['project' as const], writePaths: ['gameplay/rules.js'] },
      ] : []),
      ...(options.consumer ? [{ id: 'framework', name: 'framework', kind: 'implementer' as const,
        capabilities: ['project' as const], writePaths: ['runtime/icons.js'] }] : [])] });
  let orchestrationId = sha(dir), baselineRoot = join(dir, 'collaboration-baselines',
    'owner', orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  let baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  store.put('game-collaboration-dispatch', 'owner', {
    id: orchestrationId, projectId: project.id, sessionId: 'session', goalId: goal.id,
    goalContractHash: goal.contractHash, parentRunId: parent.id,
    sourceSha256: baseline.sha256, contractSha256: sha(contract), baselineRoot, taskIds: [],
  });
  let task = await service.delegate('owner', 'free-fixture', 'session', project.id, parent.id, 'demo',
    { roleId: 'assets', objective: 'Continue the original art task', acceptance: 'Main verifies original bytes',
      writePaths: ['assets/swatch.png'] }, undefined, { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: sha(contract),
        sourceSha256: baseline.sha256 } });
  const dispatch = store.get<any>('game-collaboration-dispatch', orchestrationId, 'owner');
  store.put('game-collaboration-dispatch', 'owner', { ...dispatch, taskIds: [task.id] });
  let upstream: ReturnType<CollaborationService['get']> | undefined;
  if (options.consumer) {
    await terminal(task.id).promise;
    await service.verify('owner', project.id, parent.id, task.id);
    await service.merge('owner', project.id, parent.id, task.id, new AbortController().signal);
    upstream = service.get('owner', project.id, task.id);
    assert.equal(upstream.status, 'merged');
    orchestrationId = sha(dir + ':consumer');
    baselineRoot = join(dir, 'collaboration-baselines', 'owner', orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    await cp(project.root, baselineRoot, { recursive: true });
    baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
    store.put('game-collaboration-dispatch', 'owner', {
      ...dispatch, id: orchestrationId, sourceSha256: baseline.sha256, baselineRoot, taskIds: [],
    });
    task = await service.delegate('owner', 'free-fixture', 'session', project.id, parent.id, 'demo',
      { roleId: 'framework', objective: 'Consume the actually merged original resource',
        acceptance: 'Main verifies the original consumer bytes', writePaths: ['runtime/icons.js'],
        dependsOn: [upstream.id] }, undefined, { orchestrationId, baselineRoot,
        sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: sha(contract),
          sourceSha256: baseline.sha256 } });
    store.put('game-collaboration-dispatch', 'owner', {
      ...store.get<any>('game-collaboration-dispatch', orchestrationId, 'owner'), taskIds: [task.id],
    });
  }
  await arrive(1).promise;
  let queued: Awaited<ReturnType<CollaborationService['delegate']>> | undefined;
  if (options.queued) {
    const peer = await service.delegate('owner', 'free-fixture', 'session', project.id, parent.id, 'demo',
      { roleId: 'framework', objective: 'Keep the actual second native slot occupied',
        acceptance: 'No game quality claim', writePaths: ['runtime/held.js'] }, undefined,
      { orchestrationId, baselineRoot, sourceBinding: {
        contractPath: 'docs/game-contract.json', contractSha256: sha(contract), sourceSha256: baseline.sha256 } });
    await arrive(2).promise;
    queued = await service.delegate('owner', 'free-fixture', 'session', project.id, parent.id, 'demo',
      { roleId: 'gameplay', objective: 'Never-started original native queue',
        acceptance: 'No execution or game acceptance', writePaths: ['gameplay/rules.js'] }, undefined,
      { orchestrationId, baselineRoot, sourceBinding: {
        contractPath: 'docs/game-contract.json', contractSha256: sha(contract), sourceSha256: baseline.sha256 } });
    store.put('game-collaboration-dispatch', 'owner', {
      ...store.get<any>('game-collaboration-dispatch', orchestrationId, 'owner'),
      taskIds: [task.id, peer.id, queued.id],
    });
    assert.equal(service.get('owner', project.id, queued.id).status, 'queued');
  }
  const get = () => service.get('owner', project.id, task.id);
  const amend = async (text: string, global = false, moduleIds = ['rules']) => {
    const main = await executor.file<EngineSnapshot>(project.root, false, 'fingerprint_project', {});
    return new GoalAmendmentService({ store, workflows, executor, projects, dataDir: dir })
      .amend('owner', 'session', text, 'genuine-native-recovery-' + randomUUID(), global ? undefined : {
        kind: 'local', expectedGoalContractHash: workflows.goal('owner', 'session')!.contractHash!,
        expectedGameContractSha256: main.files.find(f => f.path === 'docs/game-contract.json')!.sha256,
        expectedMainSourceSha256: main.sha256, moduleIds, eventIds: [],
      });
  };
  const restart = async () => {
    await service.close();
    // The free Main ends its turn after the actual child host shutdown. The
    // normal Workflow finish/begin path creates the next Main identity.
    const ended: Run = { ...parent, status: 'completed', endedAt: new Date().toISOString() };
    store.put('run', 'owner', ended); workflows.finishRun('owner', ended);
    workflows.control('owner', 'session', 'pause', workflows.goal('owner', 'session')!.revision);
    await groundTruth.close(); await executor.close(); store.close();
    store = new Store(db); workflows = new WorkflowService(store);
    executor = new IsolatedExecutor(dir); projects = new ProjectService(store, dir);
    groundTruth = new GroundTruthService(store, dir); assert((await executor.ready()).available);
    service = create();
    terminals.delete(task.id);
    workflows.control('owner', 'session', 'resume', workflows.goal('owner', 'session')!.revision);
    parent = { ...parent, id: randomUUID(), startedAt: new Date().toISOString() };
    store.put('run', 'owner', parent); workflows.begin('owner', goal.id, parent.id);
  };
  const preserved = () => store.db.prepare(`SELECT kind,id,owner,data FROM records WHERE kind IN
    ('subagent-execution-attempt','subagent-task-context-v1','subagent-base',
    'goal-contract','goal-user-amendment-v1','goal-task-constraint-update-v1')
    ORDER BY kind,id`).all();
  return { dir, project, goal, task, upstream, queued, contexts, get, amend, restart, preserved,
    arrive: (n: number) => arrive(n).promise, terminal: () => terminal(task.id).promise,
    finish: () => { finish = true; },
    resume: () => service.resume('owner', 'free-fixture', 'session', project.id, parent.id, 'demo', task.id),
    get store() { return store; }, get service() { return service; },
    get executor() { return executor; }, get parent() { return parent; },
    get workflows() { return workflows; },
  };
}

test('native affected local responsibility cannot start another attempt after a genuine host interruption',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    const amended = await f.amend('修改原素材模块；完整玩法、像素、身份、动作和音画同步继续待验。', false, ['swatch']);
    assert.equal(amended.receipt.tasks.find(task => task.taskId === f.task.id)!.classification, 'affected');
    await f.restart();
    const original = f.get(), preserved = f.preserved(), count = f.contexts.length;
    await assert.rejects(f.resume(), /恢复的完整当前约束影响原职责或实际依赖/u);
    assert.deepEqual(f.preserved(), preserved);
    assert.deepEqual(f.get().runtimeAttempt, original.runtimeAttempt);
    assert.deepEqual(f.get().contextPackage, original.contextPackage);
    assert.equal(f.contexts.length, count);
    assert.equal(f.store.list('subagent-recovery-lineage-v1', 'owner').length, 0);
  });

test('native shared interface-only change refuses ordinary same-Goal child recovery',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.restart();
    const original = f.get(), preserved = f.preserved(), count = f.contexts.length;
    const contract = JSON.parse(await readFile(join(f.project.root, 'docs/game-contract.json'), 'utf8'));
    contract.timeUnit = 'milliseconds';
    await f.executor.file(f.project.root, true, 'write_file', {
      path: 'docs/game-contract.json', content: JSON.stringify(contract),
    });
    assert.equal(f.workflows.goal('owner', 'session')!.contractHash, original.goalBinding!.contractHash);
    await assert.rejects(f.resume(), /主工程接口契约已变化/u);
    assert.deepEqual(f.preserved(), preserved);
    assert.deepEqual(f.get().runtimeAttempt, original.runtimeAttempt);
    assert.equal(f.contexts.length, count);
    assert.equal(f.store.list('subagent-recovery-lineage-v1', 'owner').length, 0);
  });

test('actual never-started native queue cannot inherit a running task local amendment exception',
  { timeout: 60000 }, async t => {
    const f = await fixture(t, { queued: true });
    const queued = f.queued!;
    assert.equal(queued.runtimeAttempt, undefined); assert.equal(queued.memory, undefined);
    await f.amend('只修改独立玩法模块；未启动队列必须重新核对完整规范。');
    await f.restart();
    const original = f.service.get('owner', f.project.id, queued.id), preserved = f.preserved();
    assert.equal(original.status, 'interrupted');
    await assert.rejects(f.service.resume('owner', 'free-fixture', 'session', f.project.id,
      f.parent.id, 'demo', queued.id), /未启动队列|原子目标不一致/u);
    assert.deepEqual(f.preserved(), preserved);
    assert.equal(f.service.get('owner', f.project.id, queued.id).runtimeAttempt, undefined);
    assert.equal(f.service.get('owner', f.project.id, queued.id).memory, undefined);
    assert.equal(f.store.list('subagent-recovery-lineage-v1', 'owner').length, 0);
  });

test('genuine locally amended running task recovers across repeated native service restart with its own constraint boundary',
  { timeout: 120000 }, async t => {
    const f = await fixture(t);
    await f.amend('只调整独立伤害模块；完整视频像素、角色身份、连续动作、全部音轨和同步约束继续有效。');
    await f.contexts[0].assertLive();
    const original = f.get();
    const acknowledged = readGoalTaskConstraintBoundary(f.store, 'owner', original)!;
    assert.equal(acknowledged.state, 'acknowledged');
    assert.equal(acknowledged.boundary.attemptId, original.runtimeAttempt!.id);
    const preserved = f.preserved();
    await f.restart();
    assert.equal(f.get().status, 'interrupted');
    await f.resume();
    const resumed = await Promise.race([f.arrive(2), f.terminal().then(() => {
      throw Error(f.get().summary);
    })]);
    const second = f.get();
    assert.deepEqual(resumed.restored!.messages, originalMessages);
    assert.deepEqual(resumed.restored!.state.externalTasks,
      [{ kind: 'generation', requestId: 'original-request', jobId: 'original-job',
        assetIds: ['original-asset'], status: 'completed' }]);
    assert.deepEqual(second.goalBinding, original.goalBinding);
    assert.deepEqual(second.contextPackage, original.contextPackage);
    assert.notEqual(second.runtimeAttempt!.id, original.runtimeAttempt!.id);
    assert.equal(second.runtimeAttempt!.previousAttemptId, original.runtimeAttempt!.id);
    const newBoundary = readGoalTaskConstraintBoundary(f.store, 'owner', second)!;
    assert.equal(newBoundary.boundary.kind, 'worker-safe-boundary');
    assert.equal(newBoundary.boundary.attemptId, second.runtimeAttempt!.id);
    assert.notEqual(newBoundary.id, acknowledged.id);
    assert.equal(readSubagentRecoveryLineage(f.store, 'owner', second).edges.length, 1);
    const rawRows = new Map(f.preserved().map((row: any) => [row.kind + ':' + row.id, row]));
    for (const row of preserved as any[]) assert.deepEqual(rawRows.get(row.kind + ':' + row.id), row);
    const lateConstraint = '本任务须保留完整连续动作与全部音轨的逐帧同步。'.repeat(200) + 'RECOVERED_TERMINAL_CONSTRAINT';
    await f.amend(lateConstraint); await resumed.assertLive();
    const page: any = await resumed.readTaskContext!({ field: 'current-constraint:1' }, resumed.signal);
    const tail: any = await resumed.readTaskContext!({ field: 'current-constraint:1',
      updateRef: page.updateRef, offset: page.nextOffset }, resumed.signal);
    assert.equal(page.complete, false); assert.equal(tail.complete, true);
    assert.equal(page.text + tail.text, lateConstraint);
    const binding = bindSubagentMemory('owner', f.get(), { actorId: f.get().agentId });
    const newerMessages: AgentMessage[] = [...originalMessages,
      { role: 'user', content: 'LATEST_COMMITTED_NATIVE_BOUNDARY', timestamp: 2 }];
    const oldMemory = f.get().memory;
    const newer = await f.service.memories.write(binding, {
      expectedRevision: f.get().memory!.revision,
      state: { ...f.service.memories.restore(binding).state, notes: 'LATEST_NATIVE_SEMANTICS' },
      transcript: newerMessages, source: { baseSha256: f.get().baseSha256!,
        branchSha256: f.get().memory!.sourceSha256, contractSha256: f.get().sourceBinding!.contractSha256 },
      boundary: { kind: 'request_boundary', attemptId: f.get().runtimeAttempt!.id, turn: 4 },
    });
    assert.deepEqual(f.get().memory, oldMemory, 'real memory commit without Task pointer publication');
    // Stop after the host committed newer memory but before its Task pointer
    // was published; both native recovery edges must remain authentic.
    await f.restart(); f.finish(); await f.resume();
    const thirdContext = await f.arrive(3); await f.terminal();
    const third = f.get();
    assert.equal(third.status, 'reported', third.summary);
    assert.equal(third.runtimeAttempt!.number, 3);
    assert.equal(readSubagentRecoveryLineage(f.store, 'owner', third).edges.length, 2);
    assert.equal(thirdContext.restored!.checkpoint.id, newer.checkpoint.id);
    assert.deepEqual(thirdContext.restored!.messages, newerMessages);
    assert.equal(thirdContext.restored!.state.notes, 'LATEST_NATIVE_SEMANTICS');
    assert.equal(f.store.list(subagentRecoveryLineageKind, 'owner').length, 2);
    const source = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
    assert.equal(f.service.sourceReview('owner', f.project.id, third.id, source)?.reviewOnly, true);
    assert.equal(await f.executor.file(f.project.root, false, 'read_file', { path: 'assets/swatch.png' }),
      'original-main-resource');
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    const faultChecks: string[] = [];
    const modifications = [
      ['missing-edge', undefined],
      ['repaired-starting-pointer', (record: any) => {
        record.startingCheckpoint = record.restoredCheckpoint;
      }],
      ['repaired-normative-objective', (record: any) => {
        record.currentGoal.objective = 'Replaced full game objective';
      }],
      ['repaired-original-stop', (record: any) => {
        record.previousStop.cancellation.origin = 'user';
      }],
    ] as const;
    for (const [name, modify] of modifications) {
      const copy = join(f.dir, 'fault-' + name + '.sqlite');
      f.store.db.prepare('VACUUM INTO ?').run(copy);
      const db = new DatabaseSync(copy);
      try {
        const record: any = f.store.list<any>(subagentRecoveryLineageKind, 'owner')
          .find(value => value.attempt.id === third.runtimeAttempt!.id)!;
        db.exec(`DROP TRIGGER immutable_subagent_recovery_lineage_update;
          DROP TRIGGER immutable_subagent_recovery_lineage_delete;`);
        if (modify) {
          const changed = structuredClone(record); modify(changed);
          const { id: _, sha256: __, ...body } = changed; changed.sha256 = sha(JSON.stringify(body));
          db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
            .run(JSON.stringify(changed), subagentRecoveryLineageKind, changed.id);
        } else db.prepare('DELETE FROM records WHERE kind=? AND id=?')
          .run(subagentRecoveryLineageKind, record.id);
        const readStore: Pick<Store, 'get' | 'list'> = {
          get<T>(kind: string, id: string, owner: string): T | undefined {
            const row = db.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
              .get(kind, id, owner) as { data: string } | undefined;
            return row && JSON.parse(row.data);
          },
          list<T>(kind: string, owner?: string): T[] {
            return (db.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
              .all(kind, owner!) as { data: string }[]).map(row => JSON.parse(row.data));
          },
        };
        assert.throws(() => readSubagentRecoveryLineage(readStore, 'owner', third),
          /恢复|前一|attempt|规范/);
        faultChecks.push(name);
      } finally { db.close(); }
    }
    const verified = await f.service.verify('owner', f.project.id, f.parent.id, third.id);
    assert.equal(verified.status, 'verified');
    const merged = await f.service.merge('owner', f.project.id, f.parent.id, third.id, new AbortController().signal);
    assert.equal(merged.status, 'merged');
    assert.equal(await f.executor.file(f.project.root, false, 'read_file', { path: 'assets/swatch.png' }),
      'native-private-original-resource');
    assert.equal(f.workflows.goal('owner', 'session')!.completion, undefined);
    if (process.env.LIGHTMAO_SCOPED_RECOVERY_CAPTURE === '1')
      await writeFile(join(f.dir, 'observations.private.json'), JSON.stringify({
        original, acknowledged, second, newBoundary, third, merged, preserved, source,
        lateConstraint, page, tail, oldMemory, newer, faultChecks,
        replayedTools: false, paidRequests: 0, grantsAcceptance: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
  });

test('a native byte-restoring Main write during recovery preparation refuses a new attempt',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.amend('只调整伤害模块，保持完整原始视听目标。');
    await f.contexts[0].assertLive(); await f.restart();
    const before = f.get(), file = f.executor.file.bind(f.executor);
    let injected = false;
    f.executor.file = (async (root: string, write: boolean, operation: string, args: Record<string, unknown>,
      signal?: AbortSignal, beforeWrite?: () => Promise<void>) => {
      const result = await file(root, write, operation as any, args, signal, beforeWrite);
      if (!injected && root === f.project.root && operation === 'fingerprint_project') {
        injected = true;
        await file(root, true, 'write_file', { path: 'index.html', content: 'temporary-native-race' });
        await file(root, true, 'write_file', { path: 'index.html', content: '<!doctype html><canvas></canvas>\n' });
      }
      return result;
    }) as typeof f.executor.file;
    await assert.rejects(f.resume(), /原生写入|源码|安全边界/);
    assert.equal(injected, true); assert.deepEqual(f.get(), before);
    assert.equal(f.contexts.length, 1);
    assert.equal(f.store.list(subagentRecoveryLineageKind, 'owner').length, 0);
  });

test('a genuine global amendment cannot inherit local recovery permission',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.amend('只修订伤害模块，完整原视听目标继续有效。');
    await f.contexts[0].assertLive(); await f.restart();
    await f.amend('用户追加未声明局部范围的整体角色视觉规范。', true);
    const before = f.get();
    await assert.rejects(f.resume(), /全局修订/);
    assert.deepEqual(f.get(), before);
    assert.equal(f.contexts.length, 1);
  });

test('an explicit user stop after a local amendment refuses recovery without reviving the worker',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.amend('只调整伤害模块；完整原始视听目标继续有效。');
    await f.contexts[0].assertLive(); await f.restart();
    await f.service.cancel('owner', f.project.id, f.task.id, { origin: 'user', code: 'USER_CANCELLED' });
    const stopped = f.get();
    await assert.rejects(f.resume(), /复活|停止|取消/);
    assert.deepEqual(f.get(), stopped); assert.equal(f.contexts.length, 1);
  });

test('native amended restart retains unknown original side effect without replay',
  { timeout: 60000 }, async t => {
    const f = await fixture(t);
    await f.amend('只修订伤害模块，原素材及完整视听约束继续保留。');
    await f.contexts[0].assertLive(); await f.restart();
    const archive = new ToolContextArchive(f.store);
    const detail = archive.begin({ ownerId: 'owner', projectId: f.task.id, sessionId: f.task.id,
      runId: f.get().runtimeAttempt!.id }, { id: 'unknown-original-effect', name: 'generate_image',
      arguments: { prompt: 'Unbilled fixture; never sent.' } }, new Date().toISOString());
    const raw = f.store.get('tool-payload', detail.id, 'owner'), before = f.get();
    await assert.rejects(f.resume(), /结果未知的工具/);
    assert.deepEqual(f.store.get('tool-detail', detail.id, 'owner'), detail);
    assert.deepEqual(f.store.get('tool-payload', detail.id, 'owner'), raw);
    assert.deepEqual(f.get(), before); assert.equal(f.contexts.length, 1);
  });

for (const consumer of [false, true]) test(
  `native same-Goal ${consumer ? 'actual dependency consumer' : 'original specification'} requires every recovery edge`,
  { timeout: 120000 }, async t => {
    const f = await fixture(t, { consumer });
    const original = f.get();
    const originalPackage = f.store.get('subagent-task-context-v1', original.contextPackage!.ref, 'owner');
    const consumption = consumer ? readConsumedDependencies(f.store, 'owner', original) : undefined;
    const upstreamDelivery = consumer ? readIntegratedDelivery(f.store, 'owner', f.upstream!) : undefined;
    const originalRaw = f.store.db.prepare(`SELECT kind,id,owner,data FROM records WHERE
      (kind='subagent-task-context-v1' AND id=?) OR
      (kind='subagent-consumed-dependencies-v1' AND id=?) OR
      (kind='subagent-integrated-delivery-v1' AND id=?) ORDER BY kind,id`)
      .all(original.contextPackage!.ref, consumption?.id ?? '', upstreamDelivery?.id ?? '');
    for (let n = 2; n <= 3; n++) {
      await f.restart(); await f.resume();
      await Promise.race([f.arrive(n), f.terminal().then(() => { throw Error(f.get().summary); })]);
      const current = f.get(), contexts = new SubagentTaskContexts(f.store, f.service.memories);
      assert.deepEqual(contexts.load('owner', current), originalPackage);
      assert.deepEqual(contexts.loadOriginal('owner', original), originalPackage);
      const internal = f.store.get<any>('subagent-task', current.id, 'owner');
      assert.deepEqual(contexts.loadOriginal('owner', internal), originalPackage);
      assert.deepEqual(contexts.loadOriginal('owner', f.service.publicTask(current)), originalPackage);
      if (consumer) {
        assert.deepEqual(readConsumedDependencies(f.store, 'owner', current), consumption);
        assert.deepEqual(readIntegratedDelivery(f.store, 'owner', f.upstream!), upstreamDelivery);
      }
    }
    const third = f.get(), chain = readSubagentRecoveryLineage(f.store, 'owner', third);
    const faultChecks: string[] = [];
    for (const name of ['missing-first-edge', 'missing-last-edge', 'repaired-root', 'repaired-stop']) {
      const path = join(f.dir, name + '.sqlite');
      f.store.db.prepare('VACUUM INTO ?').run(path);
      const db = new DatabaseSync(path);
      try {
        db.exec(`DROP TRIGGER immutable_subagent_recovery_lineage_update;
          DROP TRIGGER immutable_subagent_recovery_lineage_delete;`);
        const edge = chain.edges[name === 'missing-first-edge' ? 1 : 0];
        if (name.startsWith('missing')) db.prepare('DELETE FROM records WHERE kind=? AND id=?')
          .run(subagentRecoveryLineageKind, edge.id);
        else {
          const changed = structuredClone(edge);
          if (name === 'repaired-root') {
            changed.previousTask.baselineRoot = join(f.dir, 'unrelated-root');
            changed.previousTaskSha256 = sha(JSON.stringify(changed.previousTask));
          }
          else (changed.previousStop as any).cancellation.origin = 'user';
          const { id: _, sha256: __, ...body } = changed; changed.sha256 = sha(JSON.stringify(body));
          db.prepare('UPDATE records SET data=? WHERE kind=? AND id=?')
            .run(JSON.stringify(changed), subagentRecoveryLineageKind, edge.id);
        }
        db.close();
        const readonly = new DatabaseSync(path, { readOnly: true });
        try {
          const reader = {
            db: readonly,
            get<T>(kind: string, id: string, owner: string): T | undefined {
              const row = readonly.prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
                .get(kind, id, owner) as { data: string } | undefined;
              return row && JSON.parse(row.data);
            },
            list<T>(kind: string, owner?: string): T[] {
              return (readonly.prepare('SELECT data FROM records WHERE kind=? AND owner=?')
                .all(kind, owner!) as { data: string }[]).map(row => JSON.parse(row.data));
            },
          };
          for (const task of [third, original, f.service.publicTask(third)])
            assert.throws(() => SubagentTaskContexts.authenticateRecord(reader as Pick<Store, 'get' | 'list' | 'db'>,
              'owner', task, task.contextPackage!.ref, true), /恢复|停止|基线/);
          if (consumer) assert.throws(() => readConsumedDependencies(reader, 'owner', third), /恢复|停止|基线/);
          faultChecks.push(name);
        } finally { readonly.close(); }
      } finally { if (db.isOpen) db.close(); }
    }
    if (process.env.LIGHTMAO_SCOPED_RECOVERY_CAPTURE === '1')
      await writeFile(join(f.dir, 'consumption.private.json'), JSON.stringify({
        original, third, originalPackage, consumption, upstream: f.upstream, upstreamDelivery,
        originalRaw, faultChecks, paidRequests: 0, grantsAcceptance: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
  });

test('native local-interface recovery reads the original pinned migration across repeated interruptions',
  { timeout: 120000 }, async t => {
    const f = await fixture(t);
    const contract = JSON.parse(await f.executor.file<string>(f.project.root, false, 'read_file',
      { path: 'docs/game-contract.json' }));
    contract.modules.rules.damage = 3;
    const text = JSON.stringify(contract);
    await f.executor.file(f.project.root, true, 'write_file', { path: 'docs/game-contract.json', content: text });
    await f.amend('只调整独立伤害接口；原视频、角色身份、连续动作和完整音轨同步要求仍完整有效。');
    await f.contexts[0].assertLive();
    const original = f.get(), boundary = readGoalTaskConstraintBoundary(f.store, 'owner', original)!;
    const migration = prepareGameContractMigration(f.store, 'owner', original, f.workflows.goal('owner', 'session')!,
      await f.executor.file<string>(f.contexts[0].project.root, false, 'read_file',
        { path: 'docs/game-contract.json' }), text, boundary.sources.main.snapshot, boundary.sources);
    const pointer = { ref: migration.id, sha256: migration.sha256, currentContractSha256: sha(text) };
    const raw = f.store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?')
      .get('game-contract-migration-v1', migration.id);
    for (let n = 2; n <= 3; n++) {
      await f.restart(); await f.resume();
      await Promise.race([f.arrive(n), f.terminal().then(() => { throw Error(f.get().summary); })]);
      const task = f.get(), current = readGoalTaskConstraintBoundary(f.store, 'owner', task)!;
      assert.notEqual(current.boundary.attemptId, boundary.boundary.attemptId);
      assert.deepEqual(readHistoricalGoalTaskConstraintBoundary(f.store, 'owner', task,
        { ref: boundary.id, sha256: boundary.sha256 }), boundary);
      assert.deepEqual(readHistoricalGameContractMigration(f.store, 'owner', task, pointer), migration);
      assert.deepEqual(readGameContractMigration(f.store, 'owner', task, sha(text),
        current.sources.main.snapshot), migration);
      assert.deepEqual(f.store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?')
        .get('game-contract-migration-v1', migration.id), raw);
      assert.equal(f.store.list('game-contract-migration-v1', 'owner').length, 1);
      assert.deepEqual(await collectContractSourcePacket(f.executor, f.contexts[n - 1].project.root,
        current.sources.branch.snapshot), current.sources.branch);
    }
    if (process.env.LIGHTMAO_SCOPED_RECOVERY_CAPTURE === '1')
      await writeFile(join(f.dir, 'migration.private.json'), JSON.stringify({
        original, boundary, migration, pointer, third: f.get(), raw, paidRequests: 0, grantsAcceptance: false,
      }, null, 2), { mode: 0o600, flag: 'wx' });
  });
