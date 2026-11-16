import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, Session } from '../packages/shared/types.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

for (const queued of [false, true])
  for (const condition of ['missing-proof', 'goal-paused', 'child-user-stopped',
    'frozen-contract-changed', 'project-revoked', 'project-readonly', 'lease-fenced',
    'changed-goal', 'genuine-runtime-fault'] as const)
    test(`an existing ${queued ? 'initializing queued' : 'running'} worker remains fenced by ${condition} despite a preterminal Main loop`,
      { skip: process.platform !== 'darwin', timeout: 15000 }, async t => {
        const dir = await realpath(await mkdtemp('/tmp/lm-loop-child-negative-'));
        const store = new Store(join(dir, 'private.sqlite')), executor = new IsolatedExecutor(dir);
        const projects = new ProjectService(store, dir), groundTruth = new GroundTruthService(store, dir);
        const workflows = new WorkflowService(store);
        let allow!: () => void, reached!: () => void;
        const gate = new Promise<void>(resolve => allow = resolve);
        const ready = new Promise<void>(resolve => reached = resolve);
        let releaseBlockers!: () => void, blockersReached!: () => void;
        const blockerGate = new Promise<void>(resolve => releaseBlockers = resolve);
        const blockersReady = new Promise<void>(resolve => blockersReached = resolve);
        let blockerCalls = 0;
        let childCalls = 0, forbiddenWrites = 0, enteredSnapshot = false;
        const project = await projects.create('owner', { name: 'Native transition controls', engine: 'Web', description: '' });
        await mkdir(join(project.root, 'docs'));
        const contract = '{"entry":"index.html","modules":{"gameplay":{"paths":["gameplay.js"],"exports":["createGame()"]}}}';
        await writeFile(join(project.root, 'docs/game-contract.json'), contract);
        await writeFile(join(project.root, 'gameplay.js'), 'export function createGame(){return {count:0}}');
        const sessionId = randomUUID();
        let goal = workflows.create('owner', sessionId, project.id, '完成原游戏目标并保留真实验收义务', 'demo', {});
        goal = workflows.enableSupervision('owner', sessionId, { intervalRounds: 12 });
        const parent: Run = { id: randomUUID(), projectId: project.id, sessionId, goalId: goal.id,
          status: 'running', mode: 'demo', workMode: 'goal', startedAt: new Date().toISOString(),
          prompt: goal.objective, text: '' };
        store.put('run', 'owner', parent);
        store.put<Session>('session', 'owner', { id: sessionId, projectId: project.id, title: 'Private control',
          messages: [], transcript: [], status: 'running', activeRunId: parent.id,
          createdAt: parent.startedAt, updatedAt: parent.startedAt });
        const service = new CollaborationService({ store, dataDir: dir, projects, executor, groundTruth,
          canContinueGoalParent: (owner, task, run) => !!task.goalBinding && !!workflows.existingChildContinuation(owner, {
            goalId: task.goalBinding.goalId, contractHash: task.goalBinding.contractHash,
            projectId: task.projectId, sessionId: task.sessionId, parentRunId: run.id,
          }),
          runChild: async ctx => {
            if (ctx.task.role.id !== 'gameplay') {
              if (++blockerCalls === 2) blockersReached();
              await blockerGate; await ctx.assertLive();
              return { summary: 'The two original unrelated reviewers have ended without a write', turns: 1 };
            }
            childCalls++;
            if (!queued) { reached(); await gate; }
            await ctx.assertLive();
            forbiddenWrites++;
            await executor.file(ctx.project.root, true, 'write_file',
              { path: 'gameplay.js', content: 'export const changed = true' }, ctx.signal);
            return { summary: 'This code must never run after the tested invalidation', turns: 1 };
          },
        });
        t.after(async () => {
          allow(); releaseBlockers();
          await service.close(); await groundTruth.close(); await executor.close();
          store.close(); await rm(dir, { recursive: true, force: true });
        });
        const acceptance = sourceImplementationDeliveryContract(['gameplay.js'], 'index.html');
        service.setPlan('owner', sessionId, project.id, { objective: goal.objective, milestones: ['original obligations'],
          roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: ['gameplay.js'],
            capabilities: ['project'], deliveryContract: acceptance },
          ...['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer' as const, writePaths: [] }))] });
        const orchestrationId = hash('native private baseline ' + project.id);
        const baselineRoot = join(dir, 'collaboration-baselines', 'owner', orchestrationId, 'project');
        await mkdir(join(baselineRoot, '..'), { recursive: true });
        await cp(project.root, baselineRoot, { recursive: true });
        const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
        const originalExclusive = executor.exclusive.bind(executor);
        executor.exclusive = <T>(root: string, work: () => Promise<T>) =>
          originalExclusive(root, async () => {
            if (queued && !enteredSnapshot && root === baselineRoot) {
              enteredSnapshot = true; reached(); await gate;
            }
            return work();
          });
        const input = { roleId: 'gameplay', objective: 'Implement original assigned module',
          acceptance, writePaths: ['gameplay.js'] };
        const task = await service.delegate('owner', 'token', sessionId, project.id, parent.id, 'demo', input,
          'original-unbilled-delegation', { orchestrationId, baselineRoot,
            sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
        await ready;
        assert.equal(service.get('owner', project.id, task.id).status, queued ? 'queued' : 'running');
        assert.equal(service.observation('owner', project.id, task.id).activity.workerStarted, true);
        const originalAttempt = service.get('owner', project.id, task.id).runtimeAttempt?.id;
        store.put('run', 'owner', { ...parent, status: 'completed', endedAt: new Date().toISOString() });
        const main: Run = { ...parent, id: randomUUID(), startedAt: new Date().toISOString() };
        store.put('run', 'owner', main);
        store.put('session', 'owner', { ...store.get<Session>('session', sessionId, 'owner')!, activeRunId: main.id });
        workflows.begin('owner', goal.id, main.id);
        workflows.checkpoint('owner', goal.id, main.id, { phase: 'start',
          sourceVersion: baseline.sha256, environmentVersion: hash('actual host') });
        for (let i = 0; i < 16; i++)
          workflows.checkpoint('owner', goal.id, main.id, { phase: 'tool',
            sourceVersion: baseline.sha256, environmentVersion: hash('actual host'),
            operation: { name: 'read_file', argsSha256: hash('actual read ' + i), resultSha256: hash(contract), succeeded: true },
            unresolvedChildren: 1, conflictedLeases: 0, activeErrors: [] });
        const blocked = workflows.goal('owner', sessionId)!;
        assert.equal(blocked.status, 'blocked');
        assert.equal(blocked.runtime!.staleInvestigationCheckpoints, 16);
        assert.equal(workflows.guard('owner', goal.id).allowed, false);
        assert(workflows.existingChildContinuation('owner', { goalId: goal.id, projectId: project.id, sessionId,
          contractHash: goal.contractHash!, parentRunId: parent.id }));
        const tasksBefore = service.tasks('owner', sessionId).length;
        await assert.rejects(service.delegate('owner', 'token', sessionId, project.id, main.id, 'demo', input),
          /当前 Goal|契约不一致/, 'The receipt cannot create a new delegation while blocked');
        assert.equal(service.tasks('owner', sessionId).length, tasksBefore);
        if (condition === 'missing-proof') {
          store.db.exec('DROP TRIGGER immutable_goal_loop_child_transition_delete');
          for (const r of store.list<{ id: string }>('goal-loop-child-transition', 'owner'))
            store.remove('goal-loop-child-transition', r.id, 'owner');
        } else if (condition === 'goal-paused') workflows.control('owner', sessionId, 'pause', blocked.revision);
        else if (condition === 'child-user-stopped') {
          // cancel fences and aborts before awaiting cooperative worker exit.
          const cancellation = service.cancel('owner', project.id, task.id, { origin: 'user', code: 'USER_STOP' });
          allow(); await cancellation;
        } else if (condition === 'frozen-contract-changed')
          await writeFile(join(project.root, 'docs/game-contract.json'), contract + '\n');
        else if (condition === 'project-revoked' || condition === 'project-readonly')
          store.put('project', 'owner', { ...project, revision: (project.revision || 0) + 1,
            access: condition === 'project-revoked' ? 'revoked' : 'read' });
        else if (condition === 'lease-fenced') service.leases.release('owner', task.id, task.leases);
        else if (condition === 'changed-goal')
          store.put('agent-goal', 'owner', { ...blocked, contractHash: hash('another contract') });
        else if (condition === 'genuine-runtime-fault')
          store.put('agent-goal', 'owner', { ...blocked, runtime: { ...blocked.runtime!, activeErrors: ['actual runtime fault'] } });
        allow();
        const final = await service.wait('owner', project.id, task.id, 25);
        if (condition === 'project-revoked' || condition === 'project-readonly' || condition === 'lease-fenced') {
          assert.equal(final.status, 'interrupted', final.summary);
          assert.equal(final.cancellation?.origin, 'host');
          assert.equal(final.cancellation?.code, 'SUBAGENT_EXECUTION_FAILED');
          assert.match(final.summary, condition === 'lease-fenced' ? /租约已失效/
            : condition === 'project-revoked' ? /目录已断开/ : /项目为只读/);
        } else assert(['stale', 'cancelled'].includes(final.status), final.summary);
        assert.equal(final.sourceSubmission, undefined);
        assert.equal(forbiddenWrites, 0);
        assert.equal(childCalls, queued ? 0 : 1, 'No replacement child or model call is launched');
        if (originalAttempt)
          assert.equal(final.runtimeAttempt?.id, originalAttempt, 'The original attempt is not replaced');
        else assert((final.runtimeAttempt?.number ?? 0) <= 1, 'At most the first native initialization may be recorded');
        assert.equal(await readFile(join(project.root, 'gameplay.js'), 'utf8'), 'export function createGame(){return {count:0}}');
        assert.equal(store.get<Run>('run', main.id, 'owner')?.status, 'running');
        assert.equal(workflows.goal('owner', sessionId)?.completion, undefined);
      });
