import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { captureEngineSnapshot } from '../apps/agent/engine-files.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import {
  SUBAGENT_QUEUED_RECOVERY_KIND, SUBAGENT_ATTEMPT_KIND,
  readQueuedSubagentRecovery, recoveryDigest, subagentDeliveryStopped,
} from '../apps/agent/subagent-recovery.ts';

const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const contract = '{"version":1,"entry":"index.html"}\n';
async function fixture(t: TestContext, holdRecovered = false) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-queued-recovery-'));
  const owner = randomUUID(), session = randomUUID();
  const store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir), executor = new IsolatedExecutor(dir);
  const ground = new GroundTruthService(store, dir);
  let service: CollaborationService;
  let allowExternal = true;
  let onReconcile: (() => unknown | Promise<unknown>) | undefined;
  const starts: ChildContext[] = [];
  const createService = () => new CollaborationService({
    store, projects, executor, groundTruth: ground, dataDir: dir,
    reconcileRecovery: async () => {
      await onReconcile?.();
      return { canResume: allowExternal, reason: 'fixture unknown external operation' };
    },
    runChild: async (ctx) => {
      starts.push(ctx);
      if (ctx.task.role.id === 'role2') {
        await ctx.assertLive();
        await executor.file(ctx.project.root, true, 'write_file', {
          path: 'module2/state.js', content: 'export const ready = true;\n',
        }, ctx.signal);
        await ctx.saveTranscript([
          { role: 'user', content: 'Original queued assignment.', timestamp: 1 },
        ], 1, 'request_boundary');
        if (!holdRecovered || ctx.restored)
          return { summary: 'Private first-start module ready for Main review.', turns: 1 };
      }
      await new Promise<void>((_, reject) => {
        const abort = () => reject(Error('fixture host interruption'));
        ctx.signal.addEventListener('abort', abort, { once: true });
        if (ctx.signal.aborted) abort();
      });
      return { summary: 'unreachable', turns: 0 };
    },
  });
  t.after(async () => {
    await service?.close();
    await ground.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available);
  const project = await projects.create(owner, { name: 'Queue recovery', engine: 'Web', description: '' });
  await mkdir(join(project.root, 'docs'));
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const at = new Date().toISOString();
  let parent: Run = {
    id: randomUUID(), projectId: project.id, sessionId: session, status: 'running',
    mode: 'demo', workMode: 'goal', prompt: 'Build independent modules', text: '', startedAt: at,
  };
  const goal: AgentGoal = {
    id: randomUUID(), projectId: project.id, sessionId: session, status: 'active',
    objective: parent.prompt, provider: 'demo', evidencePolicy: 'artifact',
    contractHash: sha('original goal'), currentRunId: parent.id, rounds: 1,
    maxRounds: 20, noProgressRounds: 0, revision: 1, evidence: [], createdAt: at, updatedAt: at,
  };
  parent.goalId = goal.id;
  store.put('run', owner, parent);
  store.put('agent-goal', owner, goal);
  service = createService();
  service.setPlan(owner, session, project.id, {
    objective: goal.objective, milestones: ['Private module then Main review'],
    roles: [0, 1, 2].map((index) => ({
      id: 'role' + index, name: 'Role ' + index, kind: 'implementer',
      capabilities: ['project'], writePaths: ['module' + index + '/'],
    })),
  });
  const orchestrationId = sha(randomUUID());
  const baselineRoot = join(dir, 'collaboration-baselines', encodeURIComponent(owner), orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  const base = await captureEngineSnapshot(
    executor, project.root, baselineRoot, 20000, new AbortController().signal, 'web',
  );
  const ids: string[] = [];
  for (const index of [0, 1, 2]) {
    const task = await service.delegate(
      owner, 'unbilled', session, project.id, parent.id, 'demo',
      { roleId: 'role' + index, objective: 'Original assignment ' + index,
        acceptance: 'Main review required.', writePaths: ['module' + index + '/'],
        checkpointEveryTurns: 4 },
      undefined, { orchestrationId, baselineRoot, sourceBinding: {
        sourceSha256: base.sha256, contractPath: 'docs/game-contract.json', contractSha256: sha(contract),
      } },
    );
    ids.push(task.id);
  }
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 12000;
    while (!predicate() && Date.now() < deadline) await delay(10);
    assert(predicate(), JSON.stringify(ids.map((id) => service.get(owner, project.id, id).status)));
  };
  await until(() => starts.length === 2);
  const taskId = ids[2];
  const task = () => service.get(owner, project.id, taskId);
  assert.equal(task().status, 'queued');
  assert.equal(task().runtimeAttempt, undefined);
  const restart = async () => {
    await service.close();
    assert.equal(task().status, 'interrupted');
    store.put('run', owner, { ...parent, status: 'interrupted' });
    service = createService();
    parent = { ...parent, id: randomUUID(), status: 'running' };
    store.put('run', owner, parent);
    store.put('agent-goal', owner, { ...goal, currentRunId: parent.id });
  };
  await restart();
  return {
    dir, owner, session, store, project, projects, executor, goal, starts, taskId, task,
    baselineRoot, until, restart,
    get service() { return service; },
    get parent() { return parent; },
    resume: () => service.resume(owner, 'unbilled', session, project.id, parent.id, 'demo', taskId),
    external: (allowed: boolean) => { allowExternal = allowed; },
    reconcile: (callback: () => unknown | Promise<unknown>) => { onReconcile = callback; },
  };
}

test('a real queued child starts once under its original assignment and exposes a verifiable delivery', native, async (t) => {
  const f = await fixture(t);
  const original = f.task();
  const stop = f.store.get('subagent-cancellation', f.taskId, f.owner);
  await writeFile(join(f.project.root, 'index.html'), '<main>Independent Main progress</main>');
  await f.resume();
  await assert.rejects(f.resume(), /运行|恢复|首次启动|中断/);
  const result = await f.service.wait(f.owner, f.project.id, f.taskId, 25);
  assert.equal(result.status, 'reported', result.summary);
  assert.equal(f.starts.filter((ctx) => ctx.task.id === f.taskId).length, 1);
  assert.equal(result.runtimeAttempt?.number, 1);
  assert.equal(result.runtimeAttempt?.resumedFrom, undefined);
  assert.equal(result.runtimeAttempt?.queuedRecoveryRef, result.queuedRecoveryRef);
  assert.equal(result.parentRunId, original.parentRunId);
  assert.equal(result.runtimeAttempt?.parentRunId, f.parent.id);
  assert.equal(result.objective, original.objective);
  assert.deepEqual(f.store.get('subagent-cancellation', f.taskId, f.owner), stop);
  const receipt = readQueuedSubagentRecovery(f.store, f.owner, result);
  assert(receipt);
  assert.equal(receipt.originalTaskSha256, recoveryDigest(original));
  assert.deepEqual(receipt.originalTask, original);
  assert.equal(subagentDeliveryStopped(f.store, f.owner, result), false);
  assert.throws(() => f.store.put(SUBAGENT_QUEUED_RECOVERY_KIND, f.owner, { ...receipt, at: 'changed' }), /immutable/);
  const changes = new SubagentChangesService({
    store: f.store, dataDir: f.dir, projects: f.projects, executor: f.executor,
  });
  const delivery = await f.service.sourceDeliveryContext(f.owner, f.project.id, f.session, f.taskId, changes);
  assert.equal(delivery?.status, 'available');
  assert.equal(delivery?.grantsAcceptance, false);
  assert.deepEqual(delivery?.files?.map((file) => file.path), ['module2/state.js']);
  await assert.rejects(readFile(join(f.project.root, 'module2/state.js')), /ENOENT/);
  assert.equal(subagentDeliveryStopped(f.store, f.owner, {
    ...result, queuedRecoveryRef: 'f'.repeat(64),
  }), true);
});

test('a first-start recovery can later use normal independent-memory recovery', native, async (t) => {
  const f = await fixture(t, true);
  await f.resume();
  await f.until(() => !!f.task().memory && f.starts.length === 3);
  const first = f.task().runtimeAttempt!;
  await f.restart();
  await f.resume();
  const result = await f.service.wait(f.owner, f.project.id, f.taskId, 25);
  assert.equal(result.status, 'reported', result.summary);
  assert.equal(result.runtimeAttempt?.number, 2);
  assert.equal(result.runtimeAttempt?.previousAttemptId, first.id);
  assert.equal(result.runtimeAttempt?.queuedRecoveryRef, undefined);
  assert.equal(subagentDeliveryStopped(f.store, f.owner, result), false);
});

test('first-start recovery rejects unknown effects, changed owned source and changed contract', native, async (t) => {
  const f = await fixture(t);
  const original = f.task();
  f.external(false);
  await assert.rejects(f.resume(), /unknown external/);
  f.external(true);
  await mkdir(join(f.project.root, 'module2'));
  await writeFile(join(f.project.root, 'module2/state.js'), 'Main now owns this change');
  await assert.rejects(f.resume(), /本角色目录已变化/);
  await rm(join(f.project.root, 'module2'), { recursive: true });
  await writeFile(join(f.project.root, 'docs/game-contract.json'), '{}');
  await assert.rejects(f.resume(), /契约/);
  await writeFile(join(f.project.root, 'docs/game-contract.json'), contract);
  await writeFile(join(f.baselineRoot, 'unexpected.js'), 'changed baseline');
  await assert.rejects(f.resume(), /冻结基线已变化/);
  assert.deepEqual(f.task(), original);
  assert.equal(f.starts.length, 2);
});

test('first-start recovery refuses partial initialization and orphan execution evidence', native, async (t) => {
  const f = await fixture(t);
  const path = join(f.dir, 'collaboration', f.owner, f.taskId);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'evidence.txt'), 'preserve interrupted initialization');
  await assert.rejects(f.resume(), /私有目录/);
  assert.equal(await readFile(join(path, 'evidence.txt'), 'utf8'), 'preserve interrupted initialization');
  await rm(path, { recursive: true });
  f.store.put(SUBAGENT_ATTEMPT_KIND, f.owner, { id: randomUUID(), taskId: f.taskId });
  await assert.rejects(f.resume(), /已有执行或记忆归档/);
  assert.equal(f.starts.length, 2);
});

test('a user stop during first-start reconciliation prevents queued revival', native, async (t) => {
  const f = await fixture(t);
  f.reconcile(() => f.service.cancel(f.owner, f.project.id, f.taskId, { origin: 'user' }));
  await assert.rejects(f.resume(), /任务.*变化|用户|取消/);
  assert.equal(f.starts.length, 2);
  assert.equal(f.task().status, 'cancelled');
  assert.equal(f.task().userStop?.origin, 'user');
});

test('a newer same-role delegation prevents revival of the superseded queue entry', native, async (t) => {
  const f = await fixture(t);
  const original = f.task();
  // The real delegation API creates a successor while the original remains interrupted.
  const successor = await f.service.delegate(
    f.owner, 'unbilled', f.session, f.project.id, f.parent.id, 'demo',
    { roleId: original.role.id, objective: 'Replacement framework assignment',
      acceptance: original.acceptance, writePaths: original.writePaths, checkpointEveryTurns: 4 },
  );
  await assert.rejects(f.resume(), /后续同职责调度/);
  assert.equal(f.task().status, 'interrupted');
  assert.equal(f.starts.filter((ctx) => ctx.task.id === f.taskId).length, 0);
  assert.notEqual(successor.id, f.taskId);
});
