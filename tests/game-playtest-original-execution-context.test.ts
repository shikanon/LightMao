import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { gamePlaytestExecutionContext } from '../apps/agent/game-playtest-execution-context.ts';
import type { PlaytestJob, Run } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
async function fixture(t: any) {
  const root = await mkdtemp('/tmp/lm-original-execution-context-');
  const store = new Store(join(root, 'local.sqlite'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const owner = randomUUID(), projectId = randomUUID(), sessionId = randomUUID();
  const workflows = new WorkflowService(store);
  let goal = workflows.create(owner, sessionId, projectId, 'Retain full original gameplay and audiovisual requirements.', 'ark', {});
  const originalId = randomUUID(), currentId = randomUUID();
  const project = { id: projectId, engine: 'Web', root, revision: 1 } as any;
  const contractText = '{"entry":"index.html","observedFacts":["No slice or acceptance invented."]}';
  const files = [{ path: 'docs/game-contract.json', sha256: sha(contractText), bytes: Buffer.byteLength(contractText) }];
  const source: EngineSnapshot = { sha256: sha(JSON.stringify(files)), files,
    totalBytes: files[0].bytes, excluded: [], excludedCount: 0 };
  const originalRun = { id: originalId, projectId, sessionId, goalId: goal.id,
    workMode: 'goal', status: 'running' } as Run;
  store.put('run', owner, originalRun);
  const job = { id: randomUUID(), projectId, sessionId, runId: originalId,
    sourceSha256: source.sha256 } as PlaytestJob;
  store.put('playtest', owner, job);
  goal = store.put('agent-goal', owner, { ...goal, currentRunId: originalId });
  const context = (runId: string) => gamePlaytestExecutionContext({
    store, owner, projectId, sessionId, runId, goalId: goal.id, backend: 'explicit-unbilled-loopback',
    hostRuntimeVersion: sha('fixed-runtime'),
    readProject: async () => project,
    readBootstrap: async () => ({ runtimeVersion: 'fixed-backend', model: { modelId: 'free-protocol' },
      permissions: { mode: 'custom', revision: 1 }, plugins: [], skills: [] }) as any,
    readContract: async () => contractText,
  });
  const originalContext = await context(originalId).read(source);
  const currentRun = { ...originalRun, id: currentId };
  store.put('run', owner, { ...originalRun, status: 'completed' });
  store.put('run', owner, currentRun);
  goal = store.put('agent-goal', owner, { ...goal, currentRunId: currentId });
  return { store, owner, goal, project, source, originalRun, currentRun, job, context, originalContext };
}

async function childFixture(t: any) {
  const f = await fixture(t);
  const task: SubAgentTask = {
    id: randomUUID(), parentRunId: f.currentRun.id, sessionId: f.goal.sessionId,
    projectId: f.goal.projectId, window: 0, orchestrationId: randomUUID(),
    role: { id: 'player', name: 'Player', responsibility: 'Original input evidence' } as any,
    objective: 'Check only original observed behavior.', acceptance: 'Keep missing evidence unknown.',
    writePaths: [], dependsOn: [], maxTurns: 3, status: 'running', changes: [], leases: [],
    turns: 0, summary: '', createdAt: '2026-11-17T00:00:00.000Z', updatedAt: '2026-11-17T00:00:00.000Z',
    goalBinding: { goalId: f.goal.id, contractHash: f.goal.contractHash! },
    runtimeAttempt: { id: randomUUID(), number: 1, parentRunId: f.currentRun.id,
      startedAt: '2026-11-17T00:00:00.000Z' },
  } as SubAgentTask;
  f.store.put('subagent-task', f.owner, task);
  const privateProject = { ...f.project, id: task.id };
  const job = { ...f.job, id: randomUUID(), projectId: privateProject.id,
    sessionId: task.id, runId: task.runtimeAttempt!.id };
  f.store.put('playtest', f.owner, job);
  const context = (options: {
    task?: SubAgentTask; project?: typeof privateProject; sessionId?: string; runId?: string; owner?: string;
    duringContractRead?: () => void;
  } = {}) => gamePlaytestExecutionContext({
    store: f.store, owner: options.owner ?? f.owner,
    projectId: (options.project ?? privateProject).id, sessionId: options.sessionId ?? task.id,
    runId: options.runId ?? task.runtimeAttempt!.id, goalId: f.goal.id, task: options.task ?? task,
    backend: 'explicit-unbilled-loopback', hostRuntimeVersion: sha('fixed-runtime'),
    readProject: async () => options.project ?? privateProject,
    readBootstrap: async () => ({ runtimeVersion: 'fixed-backend', model: { modelId: 'free-protocol' },
      permissions: { mode: 'custom', revision: 1 }, plugins: [], skills: [] }) as any,
    readContract: async () => {
      options.duringContractRead?.();
      return '{"entry":"index.html","observedFacts":["No slice or acceptance invented."]}';
    },
  });
  return { ...f, task, privateProject, job, context };
}

test('Child execution and original read retain exact current private project, task session and attempt', async t => {
  const f = await childFixture(t), before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  const current = await f.context().read(f.source);
  assert.deepEqual(current.execution, { ownerId: f.owner, projectId: f.task.id,
    sessionId: f.task.id, runId: f.task.runtimeAttempt!.id, projectRevision: 1, engine: 'Web' });
  assert.equal(current.task?.id, f.task.id);
  assert.deepEqual(await f.context().forOriginalExecution(f.job).read(f.source), current);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
});

test('already running Child retains original context during a continuing supervisor review', async t => {
  const f = await childFixture(t);
  const original = await f.context().read(f.source);
  f.store.put('agent-goal', f.owner, { ...f.goal, status: 'reviewing',
    runtime: { ...f.goal.runtime, action: 'continue' } } as any);
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  assert.deepEqual(await f.context().read(f.source), original);
  assert.deepEqual(await f.context().forOriginalExecution(f.job).read(f.source), original);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
});

test('Child authenticates the actual complete Goal after asynchronous contract reads', async t => {
  const f = await childFixture(t), original = await f.context().read(f.source);
  const advanced = { ...f.goal, revision: f.goal.revision + 1,
    updatedAt: '2026-11-17T12:00:00.000Z', checkpointCount: (f.goal.checkpointCount ?? 0) + 1 };
  const context = f.context({ duringContractRead: () => f.store.put('agent-goal', f.owner, advanced) });
  assert.deepEqual(await context.read(f.source), original);
  assert.deepEqual(await context.forOriginalExecution(f.job).read(f.source), original);
  assert.deepEqual(f.store.get('agent-goal', f.goal.id, f.owner), advanced);
});

test('a Goal paused during contract collection remains refused for the running Child', async t => {
  const f = await childFixture(t);
  const context = f.context({ duringContractRead: () => f.store.put('agent-goal', f.owner,
    { ...f.goal, status: 'paused' }) });
  await assert.rejects(() => context.read(f.source), /活动Goal/u);
  await assert.rejects(() => context.forOriginalExecution(f.job).read(f.source), /活动Goal/u);
});

for (const boundary of ['review-blocked', 'review-runtime-missing', 'review-action-missing',
  'review-paused', 'paused', 'blocked', 'interrupted', 'completed', 'cancelled'] as const) {
  test('Child context review does not bypass protected Goal: ' + boundary, async t => {
    const f = await childFixture(t);
    const reviewing = boundary.startsWith('review-');
    const runtime = boundary === 'review-runtime-missing' ? undefined
      : { ...f.goal.runtime, action: boundary === 'review-action-missing' ? undefined
        : boundary === 'review-blocked' ? 'blocked' : boundary === 'review-paused' ? 'paused' : 'continue' };
    f.store.put('agent-goal', f.owner, { ...f.goal, status: reviewing ? 'reviewing' : boundary,
      runtime } as any);
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    await assert.rejects(() => f.context().read(f.source), /活动Goal/u);
    await assert.rejects(() => f.context().forOriginalExecution(f.job).read(f.source), /活动Goal/u);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  });
}

test('continuing review cannot authenticate a changed Child assignment or a new Main execution', async t => {
  const f = await childFixture(t);
  f.store.put('agent-goal', f.owner, { ...f.goal, status: 'reviewing',
    runtime: { ...f.goal.runtime, action: 'continue' } } as any);
  f.store.put('subagent-task', f.owner, { ...f.task, objective: 'Changed after the genuine execution started.' });
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  await assert.rejects(() => f.context().read(f.source), /原任务身份/u);
  await assert.rejects(() => gamePlaytestExecutionContext({
    store: f.store, owner: f.owner, projectId: f.project.id, sessionId: f.goal.sessionId,
    runId: f.currentRun.id, goalId: f.goal.id, backend: 'explicit-unbilled-loopback',
    hostRuntimeVersion: sha('fixed-runtime'), readProject: async () => f.project,
    readBootstrap: async () => ({ runtimeVersion: 'fixed-backend', model: {},
      permissions: { mode: 'custom', revision: 1 }, plugins: [], skills: [] }) as any,
    readContract: async () => '{"entry":"index.html","observedFacts":["No slice or acceptance invented."]}',
  }).read(f.source), /活动Goal/u);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
});

for (const boundary of ['queued', 'reported', 'verified', 'merged', 'failed', 'interrupted',
  'cancelled', 'stale', 'contradicted', 'missing-task', 'missing-attempt', 'empty-attempt',
  'changed-attempt', 'changed-assignment', 'foreign-task-project', 'foreign-task-session',
  'foreign-task-goal', 'parent-execution-project', 'foreign-private-project',
  'foreign-execution-session', 'foreign-owner', 'user-stop', 'persisted-user-stop',
  'user-cancellation', 'old-attempt-original-job'] as const) {
  test('Child execution refuses ' + boundary + ' without changing original records', async t => {
    const f = await childFixture(t);
    const options: Parameters<typeof f.context>[0] = {};
    let task = { ...f.task };
    if (['queued', 'reported', 'verified', 'merged', 'failed', 'interrupted',
      'cancelled', 'stale', 'contradicted'].includes(boundary))
      task.status = boundary as SubAgentTask['status'];
    if (boundary === 'missing-attempt') {
      task.runtimeAttempt = undefined; options.task = task; options.runId = task.id;
    }
    if (boundary === 'empty-attempt') {
      task.runtimeAttempt = { ...task.runtimeAttempt!, id: '' }; options.task = task; options.runId = '';
    }
    if (boundary === 'changed-attempt') task.runtimeAttempt = { ...task.runtimeAttempt!, id: randomUUID() };
    if (boundary === 'changed-assignment') task.objective = 'Different assignment';
    if (boundary === 'foreign-task-project') task.projectId = randomUUID();
    if (boundary === 'foreign-task-session') task.sessionId = randomUUID();
    if (boundary === 'foreign-task-goal') task.goalBinding = { ...task.goalBinding!, goalId: randomUUID() };
    if (boundary === 'parent-execution-project') options.project = f.project;
    if (boundary === 'foreign-private-project') options.project = { ...f.privateProject, id: randomUUID() };
    if (boundary === 'foreign-execution-session') options.sessionId = randomUUID();
    if (boundary === 'foreign-owner') options.owner = randomUUID();
    if (boundary === 'user-stop') task.userStop = { at: '2026-11-17T00:00:00.000Z' } as any;
    if (boundary === 'persisted-user-stop') f.store.put('subagent-user-stop', f.owner, { id: task.id });
    if (boundary === 'user-cancellation') task.cancellation = { origin: 'user' } as any;
    f.store.put('subagent-task', f.owner, task);
    if (boundary === 'missing-task') f.store.remove('subagent-task', task.id, f.owner);
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const context = f.context(options);
    if (boundary === 'old-attempt-original-job') {
      const job = { ...f.job, id: randomUUID(), runId: randomUUID() };
      f.store.put('playtest', f.owner, job);
      const saved = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
      await assert.rejects(() => context.forOriginalExecution(job).read(f.source), /相同实际执行尝试/u);
      assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), saved);
    } else {
      await assert.rejects(() => context.read(f.source), /原任务身份|活动Goal/u);
      await assert.rejects(() => context.forOriginalExecution(f.job).read(f.source), /原任务身份|原试玩|活动Goal/u);
      assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
    }
  });
}

test('later actual Main reads the original execution identity without allowing it to start a new execution', async t => {
  const f = await fixture(t), current = f.context(f.currentRun.id);
  const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
  assert.equal((await current.read(f.source)).execution.runId, f.currentRun.id);
  assert.deepEqual(await current.forOriginalExecution(f.job).read(f.source), f.originalContext);
  await assert.rejects(() => f.context(f.originalRun.id).read(f.source), /实际当前Goal轮次/u);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
});
for (const boundary of ['missing-job', 'foreign-job-session', 'foreign-job-project', 'changed-source',
  'cancelled-original', 'interrupted-original', 'foreign-original-goal', 'foreign-original-session',
  'stopped-current', 'foreign-current-goal', 'stale-current-run'] as const) {
  test('original read refuses ' + boundary + ' without changing original records', async t => {
    const f = await fixture(t);
    let source = f.source;
    if (boundary === 'missing-job') f.store.remove('playtest', f.job.id, f.owner);
    if (boundary === 'foreign-job-session') f.store.put('playtest', f.owner, { ...f.job, sessionId: randomUUID() });
    if (boundary === 'foreign-job-project') f.store.put('playtest', f.owner, { ...f.job, projectId: randomUUID() });
    if (boundary === 'changed-source') source = { ...source, sha256: sha('different-complete-source') };
    if (boundary === 'cancelled-original' || boundary === 'interrupted-original')
      f.store.put('run', f.owner, { ...f.originalRun,
        status: boundary === 'cancelled-original' ? 'cancelled' : 'interrupted' });
    if (boundary === 'foreign-original-goal') f.store.put('run', f.owner, { ...f.originalRun, status: 'completed', goalId: randomUUID() });
    if (boundary === 'foreign-original-session') f.store.put('run', f.owner, { ...f.originalRun, status: 'completed', sessionId: randomUUID() });
    if (boundary === 'stopped-current') f.store.put('run', f.owner, { ...f.currentRun, status: 'cancelled' });
    if (boundary === 'foreign-current-goal') f.store.put('run', f.owner, { ...f.currentRun, goalId: randomUUID() });
    if (boundary === 'stale-current-run') f.store.put('agent-goal', f.owner, { ...f.goal, currentRunId: randomUUID() });
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    await assert.rejects(() => f.context(f.currentRun.id).forOriginalExecution(f.job).read(source),
      /原试玩|原Main|当前Goal轮次|实际当前Main/u);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  });
}

for (const boundary of ['missing-current', 'cancelled-current', 'interrupted-current', 'completed-current',
  'foreign-current-goal', 'foreign-current-session', 'foreign-current-project'] as const) {
  test('same-run execution refuses ' + boundary + ' without changing original records', async t => {
    const f = await fixture(t);
    f.store.put('agent-goal', f.owner, { ...f.goal, currentRunId: f.originalRun.id });
    let caller = { ...f.originalRun };
    if (boundary === 'missing-current') f.store.remove('run', caller.id, f.owner);
    else {
      if (boundary === 'cancelled-current') caller.status = 'cancelled';
      if (boundary === 'interrupted-current') caller.status = 'interrupted';
      if (boundary === 'completed-current') caller.status = 'completed';
      if (boundary === 'foreign-current-goal') caller.goalId = randomUUID();
      if (boundary === 'foreign-current-session') caller.sessionId = randomUUID();
      if (boundary === 'foreign-current-project') caller.projectId = randomUUID();
      f.store.put('run', f.owner, caller);
    }
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all();
    const context = f.context(f.originalRun.id);
    await assert.rejects(() => context.read(f.source), /实际当前Main/u);
    await assert.rejects(() => context.forOriginalExecution(f.job).read(f.source), /实际当前Main/u);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all(), before);
  });
}
