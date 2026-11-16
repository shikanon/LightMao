import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run, Session } from '../packages/shared/types.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

for (const condition of ['healthy-ancestor', 'healthy-direct', 'missing-proof', 'forged-status',
  'tampered-run', 'goal-paused', 'changed-goal', 'contract-changed', 'lease-fenced',
  'project-readonly', 'child-user-stopped'] as const)
test(`an original never-started queue requires the committed terminal loop boundary: ${condition}`,
  { timeout: 15000, skip: process.platform !== 'darwin' }, async t => {
    const dir = await realpath(await mkdtemp('/tmp/lm-loop-queue-boundary-'));
    const store = new Store(join(dir, 'private.sqlite')), executor = new IsolatedExecutor(dir);
    const projects = new ProjectService(store, dir), groundTruth = new GroundTruthService(store, dir);
    const workflows = new WorkflowService(store);
    const project = await projects.create('owner', { name: 'Original queue boundary', engine: 'Web', description: '' });
    const contract = '{"entry":"index.html","modules":{"gameplay":{"paths":["gameplay.js"],"exports":["createGame()"]}}}';
    const originalSource = 'export function createGame(){return {count:0}}';
    await mkdir(join(project.root, 'docs'));
    await writeFile(join(project.root, 'docs/game-contract.json'), contract);
    await writeFile(join(project.root, 'gameplay.js'), originalSource);
    const sessionId = randomUUID();
    workflows.create('owner', sessionId, project.id, '保留原始游戏行为、画面、动作和完整同步音频义务', 'demo', {});
    const goal = workflows.enableSupervision('owner', sessionId, { intervalRounds: 12 });
    const parent: Run = { id: randomUUID(), sessionId, projectId: project.id, goalId: goal.id,
      mode: 'demo', workMode: 'goal', status: 'running', startedAt: new Date().toISOString(),
      prompt: goal.objective, text: '' };
    store.put('run', 'owner', parent);
    store.put<Session>('session', 'owner', { id: sessionId, projectId: project.id, title: 'Original native queue',
      messages: [], transcript: [], status: 'running', activeRunId: parent.id,
      createdAt: parent.startedAt, updatedAt: parent.startedAt });
    let release!: () => void, reached!: () => void, blockerCalls = 0, childCalls = 0;
    const gate = new Promise<void>(resolve => release = resolve);
    const ready = new Promise<void>(resolve => reached = resolve);
    const service = new CollaborationService({ store, executor, projects, groundTruth, dataDir: dir,
      loopReviewKey: (owner, g) => workflows.coordinationLoopReviewKey(owner, g),
      canContinueGoalParent: (owner, task, p) => !!task.goalBinding && !!workflows.existingChildContinuation(owner, {
        goalId: task.goalBinding.goalId, contractHash: task.goalBinding.contractHash,
        projectId: task.projectId, sessionId: task.sessionId, parentRunId: p.id,
      }),
      runChild: async ctx => {
        if (ctx.task.role.id !== 'gameplay') {
          if (++blockerCalls === 2) reached();
          await gate; await ctx.assertLive();
          return { summary: 'Original unrelated reviewer ended; no writes or acceptance', turns: 1 };
        }
        childCalls++;
        await ctx.assertLive();
        await executor.file(ctx.project.root, true, 'write_file', {
          path: 'gameplay.js', content: 'export function createGame(){return {count:1}}',
        }, ctx.signal);
        return { summary: 'Original first private source attempt; Main and fidelity obligations remain', turns: 1 };
      },
    });
    t.after(async () => {
      release(); await service.close(); await groundTruth.close(); await executor.close(); store.close();
    });
    const acceptance = sourceImplementationDeliveryContract(['gameplay.js'], 'index.html');
    service.setPlan('owner', sessionId, project.id, { objective: goal.objective, milestones: ['Original complete obligations'],
      roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', capabilities: ['project'],
        writePaths: ['gameplay.js'], deliveryContract: acceptance },
      ...['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer' as const, writePaths: [] }))] });
    const orchestrationId = hash('native-original-queue ' + project.id);
    const baselineRoot = join(dir, 'collaboration-baselines', 'owner', orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true });
    await cp(project.root, baselineRoot, { recursive: true });
    const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
    const blockers = [];
    for (const roleId of ['one', 'two'])
      blockers.push(await service.delegate('owner', 'token', sessionId, project.id, parent.id, 'demo',
        { roleId, objective: 'Original independent reviewer', acceptance: 'No write or acceptance', writePaths: [] }));
    await ready;
    const original = await service.delegate('owner', 'token', sessionId, project.id, parent.id, 'demo',
      { roleId: 'gameplay', objective: 'Original assigned source', acceptance, writePaths: ['gameplay.js'] },
      'original-delegation', { orchestrationId, baselineRoot, sourceBinding: {
        contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256,
      } });
    assert.equal(original.status, 'queued');
    assert.equal(original.runtimeAttempt, undefined);
    let main = parent;
    if (condition !== 'healthy-direct') {
      store.put('run', 'owner', { ...parent, status: 'completed', endedAt: new Date().toISOString() });
      main = { ...parent, id: randomUUID(), startedAt: new Date().toISOString() };
      store.put('run', 'owner', main);
      store.put('session', 'owner', { ...store.get<Session>('session', sessionId, 'owner')!, activeRunId: main.id });
    }
    workflows.begin('owner', goal.id, main.id);
    workflows.checkpoint('owner', goal.id, main.id, { phase: 'start', sourceVersion: baseline.sha256,
      environmentVersion: hash('native queue host') });
    for (let i = 0; i < 16; i++)
      workflows.checkpoint('owner', goal.id, main.id, { phase: 'tool', sourceVersion: baseline.sha256,
        environmentVersion: hash('native queue host'), operation: { name: 'read_file',
          argsSha256: hash('read ' + i), resultSha256: hash(contract), succeeded: true },
        unresolvedChildren: 3, conflictedLeases: 0, activeErrors: [] });
    const blocked = workflows.goal('owner', sessionId)!;
    assert.equal(blocked.status, 'blocked');
    assert.equal(service.notifyGoalLoopReview('owner', sessionId), false);
    release();
    for (const b of blockers) assert.equal((await service.wait('owner', project.id, b.id, 25)).status, 'reported');
    const held = service.get('owner', project.id, original.id);
    assert.equal(held.status, 'queued');
    assert.equal(held.runtimeAttempt, undefined);
    assert.equal(service.observation('owner', project.id, original.id).activity.workerStarted, false);
    assert.equal(childCalls, 0);
    assert.deepEqual(held.leases, original.leases);
    for (const lease of held.leases) service.leases.assert('owner', held.id, [lease]);
    const stopped: Run = { ...main, status: 'cancelled', endedAt: new Date().toISOString() };
    store.db.exec('BEGIN');
    const pending = workflows.finishRun('owner', stopped)!;
    assert.equal(service.notifyGoalLoopReview('owner', sessionId), false);
    store.put('run', 'owner', stopped);
    store.put('session', 'owner', { ...store.get<Session>('session', sessionId, 'owner')!,
      activeRunId: undefined, status: stopped.status, updatedAt: stopped.endedAt! });
    assert.equal(service.notifyGoalLoopReview('owner', sessionId), false);
    store.db.exec('COMMIT');
    assert.equal(pending.status, 'reviewing');
    const authenticKey = workflows.coordinationLoopReviewKey('owner', workflows.goal('owner', sessionId)!);
    assert(authenticKey);
    if (condition === 'missing-proof') {
      store.db.exec('DROP TRIGGER immutable_goal_loop_review_boundary_delete');
      for (const r of store.list<{ id: string }>('goal-loop-review-boundary', 'owner'))
        store.remove('goal-loop-review-boundary', r.id, 'owner');
    } else if (condition === 'forged-status')
      store.put('session', 'owner', { ...store.get<Session>('session', sessionId, 'owner')!,
        status: 'running', activeRunId: main.id });
    else if (condition === 'tampered-run') store.put('run', 'owner', { ...stopped, text: 'Forged terminal bytes' });
    else if (condition === 'goal-paused') workflows.control('owner', sessionId, 'pause', pending.revision);
    else if (condition === 'changed-goal') store.put('agent-goal', 'owner', { ...pending, contractHash: hash('Changed contract') });
    else if (condition === 'contract-changed') await writeFile(join(project.root, 'docs/game-contract.json'), contract + '\n');
    else if (condition === 'lease-fenced') service.leases.release('owner', held.id, held.leases);
    else if (condition === 'project-readonly') store.put('project', 'owner', { ...project, access: 'read', revision: 2 });
    else if (condition === 'child-user-stopped') await service.cancel('owner', project.id, held.id, { origin: 'user', code: 'USER_STOP' });
    assert.equal(service.notifyGoalLoopReview('other-owner', sessionId), false);
    assert.equal(service.notifyGoalLoopReview('owner', 'other-session'), false);
    const notified = service.notifyGoalLoopReview('owner', sessionId);
    const invalidProof = ['missing-proof', 'forged-status', 'tampered-run', 'goal-paused', 'changed-goal'].includes(condition);
    assert.equal(notified, !invalidProof);
    const final = invalidProof ? service.get('owner', project.id, held.id) : await service.wait('owner', project.id, held.id, 25);
    if (condition.startsWith('healthy')) {
      assert.equal(final.status, 'reported', final.summary);
      assert.equal(final.runtimeAttempt?.number, 1);
      assert.equal(final.parentRunId, parent.id);
      assert.equal(final.activeParentRunId, parent.id);
      assert.equal(childCalls, 1);
      assert.equal(await readFile(join(projects.get(held.id, 'owner').root, 'gameplay.js'), 'utf8'),
        'export function createGame(){return {count:1}}');
    } else {
      assert.equal(childCalls, 0, 'Invalid proof/permission/lease/contract cannot dispatch the first child');
      if (invalidProof) {
        assert.equal(final.status, 'queued');
        assert.equal(final.runtimeAttempt, undefined);
        assert.equal(service.observation('owner', project.id, held.id).activity.workerStarted, false);
      } else assert(['stale', 'interrupted', 'cancelled'].includes(final.status), final.summary);
    }
    assert.equal(await readFile(join(project.root, 'gameplay.js'), 'utf8'), originalSource);
    assert.equal(final.acceptance, acceptance);
    assert.equal(workflows.goal('owner', sessionId)?.completion, undefined);
    assert.deepEqual(store.get<Run>('run', main.id, 'owner'), condition === 'tampered-run'
      ? { ...stopped, text: 'Forged terminal bytes' } : stopped);
    const path = join(dir, 'evidence.json');
    await writeFile(path, JSON.stringify({ condition, original, held, blocked, stopped, authenticKey, notified,
      final, childCalls, paidCalls: 0, grantsAcceptance: false, fullGoalComplete: false }, null, 2),
      { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ queueBoundaryEvidence: path, condition, childCalls, fullGoalComplete: false }));
  });
