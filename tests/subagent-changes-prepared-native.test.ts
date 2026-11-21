import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import {
  createGameDependencyWait, createGameDependencyPreparation,
  installGameDependencyWaitRecords, readGameDependencyWait,
} from '../apps/agent/game-dependency-wait.ts';
import { selectUpstreamDeliveries, readConsumedDependencies } from '../apps/agent/subagent-dependency-delivery.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const owner = 'prepared-review-owner', sessionId = 'session';
const before = 'export const feedback = "before 🐉";\n'.repeat(140);
const after = before.replace('before 🐉', 'after 🐉');

test('prepared source review authenticates both dispatch generations, real consumption and exact paginated bytes',
  { skip: process.platform !== 'darwin', timeout: 60000 }, async t => {
    const root = await realpath(await mkdtemp('/tmp/lm-prepared-changes-'));
    const store = new Store(join(root, 'local.sqlite')), executor = new IsolatedExecutor(root),
      projects = new ProjectService(store, root), groundTruth = new GroundTruthService(store, root);
    let collaboration: CollaborationService | undefined;
    t.after(async () => {
      await collaboration?.close(); await groundTruth.close(); await executor.close(); store.close();
      await rm(root, { recursive: true, force: true });
    });
    assert((await executor.ready()).available);
    installGameDependencyWaitRecords(store);
    const project = await projects.create(owner, { name: 'Free prepared review', engine: 'Web', description: '' });
    await mkdir(join(project.root, 'docs'), { recursive: true });
    const contractText = JSON.stringify({ observedFacts: ['Authored regression only.'],
      entry: 'index.html', modules: { rules: { path: 'rules.js', owner: 'gameplay' },
        feedback: { path: 'feedback.js', owner: 'framework', dependsOn: ['rules'] } } });
    await writeFile(join(project.root, 'docs/game-contract.json'), contractText);
    await writeFile(join(project.root, 'rules.js'), 'export const damage = 2;\n');
    await writeFile(join(project.root, 'feedback.js'), before);
    const workflows = new WorkflowService(store);
    const goal = workflows.create(owner, sessionId, project.id, 'Keep full game reproduction requirements.', 'ark', {});
    assert(goal.contractHash);
    const parent = (id: string) => store.put('run', owner, {
      id, projectId: project.id, sessionId, goalId: goal.id, status: 'running',
      mode: 'ark', workMode: 'goal', prompt: goal.objective, text: '', startedAt: new Date().toISOString(),
    });
    parent('original-main'); parent('preparing-main');
    collaboration = new CollaborationService({ store, executor, projects, groundTruth, dataDir: root,
      runChild: async ctx => {
        await ctx.assertLive();
        await executor.file(ctx.project.root, true, 'write_file', {
          path: ctx.task.writePaths[0], content: ctx.task.role.id === 'gameplay'
            ? 'export const damage = 3;\n' : after,
        }, ctx.signal);
        return { turns: 1, summary: 'Authored free fixture; full fidelity remains unverified.' };
      } });
    const plan = collaboration.setPlan(owner, sessionId, project.id, {
      objective: 'Real prepared dependency source review', milestones: ['Read exact delivered bytes'],
      roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: ['rules.js'] },
        { id: 'framework', name: 'Framework', kind: 'implementer', writePaths: ['feedback.js'] }],
    });
    const original = await snapshotEngineProject(project.root, false, false);
    const intentId = hash('prepared-review-dispatch');
    const dispatchRoot = join(root, 'collaboration-baselines', owner, intentId, 'project');
    await mkdir(join(dispatchRoot, '..'), { recursive: true }); await cp(project.root, dispatchRoot, { recursive: true });
    const sourceBinding = { contractPath: 'docs/game-contract.json' as const,
      contractSha256: hash(contractText), sourceSha256: original.sha256 };
    const waiting = createGameDependencyWait(store, {
      ownerId: owner, orchestrationId: intentId, projectId: project.id, sessionId,
      parentRunId: 'original-main', goalId: goal.id, goalContractHash: goal.contractHash,
      contractSha256: hash(contractText), originalSourceSha256: original.sha256,
      window: plan.window, planRevision: plan.revision, dependsOnRoles: ['gameplay'],
      assignment: { roleId: 'framework', objective: 'Review prepared feedback', acceptance: 'Exact source only',
        writePaths: ['feedback.js'], checkpointEveryTurns: 4 },
    });
    const wait = readGameDependencyWait(store, owner, { ref: waiting.id, sha256: waiting.sha256 });
    const producer = await collaboration.delegate(owner, 'free', sessionId, project.id, 'original-main', 'ark',
      { roleId: 'gameplay', objective: 'Change authored damage', acceptance: 'Exact source only',
        writePaths: ['rules.js'] }, undefined, { orchestrationId: intentId, baselineRoot: dispatchRoot, sourceBinding });
    await collaboration.wait(owner, project.id, producer.id, 25);
    assert.equal(collaboration.get(owner, project.id, producer.id).status, 'reported');
    await collaboration.verify(owner, project.id, 'original-main', producer.id);
    await collaboration.merge(owner, project.id, 'original-main', producer.id, new AbortController().signal);
    const effective = await snapshotEngineProject(project.root, false, false);
    assert.notEqual(effective.sha256, original.sha256);
    const probe = { id: wait.taskId, projectId: project.id, sessionId, role: plan.roles[1],
      goalBinding: { goalId: goal.id, contractHash: goal.contractHash },
      sourceBinding: { ...sourceBinding, sourceSha256: effective.sha256 },
      writePaths: wait.assignment.writePaths, dependsOn: [producer.id] } as SubAgentTask;
    probe.upstreamDeliveries = selectUpstreamDeliveries(store, owner, probe, effective);
    const baselineId = hash('unique-prepared-baseline');
    const preparedRoot = join(root, 'collaboration-baselines', owner, intentId,
      'dependencies', wait.id, baselineId, 'project');
    await mkdir(join(preparedRoot, '..'), { recursive: true }); await cp(project.root, preparedRoot, { recursive: true });
    const preparation = createGameDependencyPreparation(store, wait, effective, probe, 'preparing-main', baselineId);
    store.put('agent-goal', owner, { ...goal, currentRunId: 'preparing-main' });
    const consumer = await collaboration.delegate(owner, 'free', sessionId, project.id, 'preparing-main', 'ark',
      { ...wait.assignment, dependsOn: probe.dependsOn }, undefined, {
        orchestrationId: intentId, baselineRoot: preparedRoot, sourceBinding: probe.sourceBinding!,
        dependencyPreparation: { ref: preparation.id, sha256: preparation.sha256 },
      });
    await collaboration.wait(owner, project.id, consumer.id, 25);
    const task = store.get<SubAgentTask & { baselineRoot: string }>('subagent-task', consumer.id, owner)!;
    assert.equal(task.status, 'reported'); assert.equal(task.id, wait.taskId);
    assert.equal(readConsumedDependencies(store, owner, task).baselineSha256, effective.sha256);
    const dispatch = store.put('game-collaboration-dispatch', owner, {
      id: intentId, projectId: project.id, sessionId, parentRunId: 'original-main',
      goalId: goal.id, goalContractHash: goal.contractHash, baselineRoot: dispatchRoot,
      sourceSha256: original.sha256, contractSha256: hash(contractText), taskIds: [producer.id, task.id],
      dependencyWaits: [{ ref: wait.id, sha256: wait.sha256 }], status: 'started',
    });
    await writeFile(join(project.root, 'feedback.js'), 'Independent current Main\n');
    const service = new SubagentChangesService({ store, dataDir: root, projects, executor });
    const input = { ownerId: owner, projectId: project.id, sessionId, taskId: task.id, path: 'feedback.js' };
    const records = JSON.stringify(store.db.prepare('SELECT * FROM records ORDER BY kind,id').all());
    for (const view of ['before', 'diff', 'after'] as const) {
      let offset = 0, ref: string | undefined, full = '', expectedSha: string | undefined;
      for (;;) {
        const page = await service.review({ ...input, view, offset, limit: 997, ...(ref ? { ref } : {}) });
        ref ??= page.ref; expectedSha ??= page.sha256;
        assert.equal(page.ref, ref); assert.equal(page.sha256, expectedSha);
        assert.equal(page.baseSourceSha256, effective.sha256);
        assert.equal(page.beforeSource, 'host-orchestration-baseline');
        assert.equal(page.file?.mainRelation, 'conflict');
        assert.equal(page.grantsAcceptance, false); assert.equal(page.grantsPermissions, false);
        assert.equal(page.applied, false); full += page.text;
        if (page.nextOffset === null) break;
        assert.equal(page.nextOffset, offset + page.text.length); offset = page.nextOffset;
      }
      assert.equal(hash(full), expectedSha);
      if (view === 'before') assert.equal(full, before);
      else if (view === 'after') assert.equal(full, after);
      else { assert.match(full, /-export const feedback = "before 🐉";/u);
        assert.match(full, /\+export const feedback = "after 🐉";/u); }
    }
    assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()), records);
    const refuses = () => assert.rejects(service.review({ ...input, view: 'after' }),
      { code: 'SUBAGENT_CHANGES_BASELINE_INVALID' });
    for (const patch of [
      { dependencyPreparation: { ref: preparation.id, sha256: '0'.repeat(64) } },
      { baselineRoot: dispatchRoot }, { baselineRoot: join(preparedRoot, '..', 'another-project') },
      { parentRunId: 'original-main' }, { consumedDependencies: undefined },
      { sourceBinding: { ...task.sourceBinding!, sourceSha256: original.sha256 } },
    ]) {
      store.put('subagent-task', owner, { ...task, ...patch }); await refuses();
      store.put('subagent-task', owner, task);
    }
    for (const patch of [
      { parentRunId: 'preparing-main' }, { sourceSha256: effective.sha256 },
      { dependencyWaits: [] }, { dependencyWaits: [{ ref: wait.id, sha256: '0'.repeat(64) }] },
      { sessionId: 'foreign-session' }, { baselineRoot: preparedRoot }, { taskIds: [producer.id] },
    ]) {
      store.put('game-collaboration-dispatch', owner, { ...dispatch, ...patch }); await refuses();
      store.put('game-collaboration-dispatch', owner, dispatch);
    }
    assert.throws(() => store.put('game-dependency-wait-v1', owner, { ...wait, parentRunId: 'forged' }), /immutable/u);
    assert.throws(() => store.put('game-dependency-preparation-v1', owner,
      { ...preparation, baselineId: hash('forged') }), /immutable/u);
    await writeFile(join(preparedRoot, 'unexpected.js'), 'Untracked prepared bytes\n');
    await refuses(); await unlink(join(preparedRoot, 'unexpected.js'));
    await writeFile(join(dispatchRoot, 'rules.js'), 'Changed original dispatch\n'); await refuses();
    await writeFile(join(dispatchRoot, 'rules.js'), 'export const damage = 2;\n');
    const point: any = store.get('shared-checkpoint', collaboration.get(owner, project.id, producer.id).checkpointId!, owner);
    store.put('shared-checkpoint', owner, { ...point, status: 'rolled_back' }); await refuses();
    store.put('shared-checkpoint', owner, point);
    assert.equal((await service.review({ ...input, view: 'after' })).sha256, hash(after));
    let privateReads = 0;
    const privateRoot = join(root, 'collaboration', owner, task.id, 'project');
    const racing = new SubagentChangesService({ store, dataDir: root, projects, executor: {
      file: async <T>(path: string, writable: boolean, operation: string,
        args: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await executor.file<T>(path, writable, operation, args, signal);
        if (path === privateRoot && ++privateReads === 2)
          store.put('game-collaboration-dispatch', owner, { ...dispatch, dependencyWaits: [] });
        return result;
      },
    } });
    await assert.rejects(racing.review({ ...input, view: 'after' }),
      { code: 'SUBAGENT_CHANGES_BASELINE_INVALID' });
    store.put('game-collaboration-dispatch', owner, dispatch);
    // A stop arriving in the final asynchronous baseline verification must
    // still invalidate the page; this read must not return the cached Task.
    let preparedReads = 0;
    const stopping = new SubagentChangesService({ store, dataDir: root, projects, executor: {
      file: async <T>(path: string, writable: boolean, operation: string,
        args: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await executor.file<T>(path, writable, operation, args, signal);
        if (path === preparedRoot && ++preparedReads === 2)
          store.put('subagent-task', owner, { ...task, status: 'cancelled',
            cancellation: { origin: 'user', at: new Date().toISOString() } });
        return result;
      },
    } });
    await assert.rejects(stopping.review({ ...input, view: 'after' }),
      { code: 'SUBAGENT_CHANGES_STALE' });
    assert.equal(store.get<SubAgentTask>('subagent-task', task.id, owner)?.status, 'cancelled');
    assert.equal(await readFile(join(project.root, 'feedback.js'), 'utf8'), 'Independent current Main\n');
    assert.equal(await readFile(join(root, 'collaboration', owner, task.id, 'project/feedback.js'), 'utf8'), after);
  });
