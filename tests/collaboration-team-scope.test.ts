import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { SubagentTaskContexts } from '../apps/agent/subagent-task-context.ts';
import { GameCollaborationOrchestrator } from '../apps/agent/game-collaboration-orchestrator.ts';

const owner = 'owner',
  session = 'session',
  now = new Date().toISOString();
const role = { id: 'review', name: '审查', kind: 'reviewer' as const, writePaths: [] };
const plan = { objective: '审查当前项目', milestones: ['提交报告'], roles: [role] };
const delegate = { roleId: role.id, objective: '核对文档', acceptance: '汇报观察结果' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-collaboration-scope-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    ground = new GroundTruthService(store, dir);
  let calls = 0;
  const service = new CollaborationService({
    store,
    dataDir: dir,
    executor,
    projects,
    groundTruth: ground,
    runChild: async (child) => {
      calls++;
      await child.assertLive();
      return { summary: 'ordinary report', turns: 1 };
    },
  });
  t.after(async () => {
    await service.close();
    await ground.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const project = (await projects.create(owner, { name: '通用', engine: 'Web', description: '' }))
    .id;
  const bind = (expertTeamId: Run['expertTeamId']) =>
    store.put<Run>('run', owner, {
      id: randomUUID(),
      projectId: project,
      sessionId: session,
      expertTeamId,
      mode: 'demo',
      status: 'running',
      prompt: 'review',
      text: '',
      startedAt: now,
    });
  const game = bind('game-canvas-2d'),
    other = bind('game-threejs-3d'),
    general = bind(null);
  const tools = (run: Run) =>
    createCollaborationTools({
      service,
      ground,
      owner,
      project,
      session,
      changes: {
        review: async () => {
          throw Error('review should not have been called');
        },
      },
      run: run.id,
      expertTeamId: run.expertTeamId,
      token: 'fixture',
      mode: 'demo',
    });
  const execute = async (run: Run, name: string, args: Record<string, unknown>) => {
    const r = await tools(run)
      .find((x) => x.name === name)!
      .execute(randomUUID(), args, new AbortController().signal);
    const failed = !!(r.details as { failed?: boolean }).failed;
    const body = (r.content[0] as { text: string }).text;
    return { failed, body, value: failed ? undefined : JSON.parse(body) };
  };
  const task = (run: Run, status: SubAgentTask['status'] = 'reported') =>
    store.put<SubAgentTask>('subagent-task', owner, {
      id: randomUUID(),
      parentRunId: run.id,
      projectId: project,
      sessionId: session,
      window: 1,
      role,
      ...delegate,
      writePaths: [],
      dependsOn: [],
      maxTurns: 4,
      turns: 1,
      status,
      summary: 'private-report-' + run.id,
      leases: [],
      changes: [],
      createdAt: now,
      updatedAt: now,
    });
  return {
    dir,
    projects,
    service,
    executor,
    ground,
    project,
    store,
    bind,
    game,
    other,
    general,
    task,
    tools,
    execute,
    calls: () => calls,
  };
}

test('the host binds collaboration plans to the originating run and checks capabilities beyond the model schema', async (t) => {
  const f = await fixture(t);
  assert.doesNotMatch(
    JSON.stringify(f.tools(f.general)),
    /游戏|玩法|美术|试玩|"game"|"audio"|"image"|"video"/,
  );
  assert.match(JSON.stringify(f.tools(f.game)), /"game"/);
  const specialist = {
    ...plan,
    objective: 'private plan',
    roles: [{ ...role, capabilities: ['game'] }],
  };
  assert.equal((await f.execute(f.general, 'plan_subagents', specialist)).failed, true);
  assert.equal(
    (await f.execute(f.general, 'plan_subagents', { ...plan, expertTeamId: f.game.expertTeamId }))
      .failed,
    true,
  );
  const active = (await f.execute(f.game, 'plan_subagents', specialist)).value;
  assert.equal(active.expertTeamId, f.game.expertTeamId);
  assert.equal(
    f.service.plan(owner, session, f.bind(f.game.expertTeamId).id)?.objective,
    specialist.objective,
  );
  for (const run of [f.general, f.other]) {
    assert.equal(f.service.plan(owner, session, run.id), undefined);
    assert.equal((await f.execute(run, 'delegate_subagent', delegate)).failed, true);
    assert.equal(
      (await f.execute(run, 'advance_subagent_window', { revision: active.revision })).failed,
      true,
    );
    assert.equal(
      (await f.execute(run, 'plan_subagents', { ...plan, revision: active.revision })).failed,
      true,
    );
  }
  const original = f.task(f.game);
  assert.match((await f.execute(f.general, 'plan_subagents', plan)).body, /待核验/);
  f.store.put('subagent-task', owner, { ...original, status: 'verified' });
  const replacement = (await f.execute(f.general, 'plan_subagents', plan)).value;
  assert.equal(replacement.expertTeamId, null);
  assert.equal(replacement.window, 2);
  assert.equal(f.service.plan(owner, session, f.game.id), undefined);
  assert.match(
    (await f.execute(f.general, 'delegate_subagent', { ...delegate, dependsOn: [original.id] }))
      .body,
    /协作范围/,
  );
  assert.equal(f.calls(), 0);
});

test('switching teams or leaving one cannot expose prior tasks or mutate private work through model calls', async (t) => {
  const f = await fixture(t);
  const task = f.task(f.game);
  const checkpointId = randomUUID();
  f.store.put('shared-checkpoint', owner, {
    id: checkpointId,
    projectId: f.project,
    taskId: task.id,
    status: 'applied',
    files: [],
  });
  f.store.put('ground-truth', owner, {
    id: randomUUID(),
    sessionId: session,
    projectId: f.project,
    runId: f.game.id,
  });
  f.service.leases.acquire(owner, f.project, task.id, ['private/']);
  f.store.put('subagent-transcript', owner, {
    id: task.id,
    messages: [{ role: 'assistant', content: 'private worker log' }],
  });
  const peer = f.bind(f.game.expertTeamId);
  assert.match((await f.execute(peer, 'get_subagent_result', {})).body, /private-report/);
  assert.match(
    (await f.execute(peer, 'read_subagent_log', { taskId: task.id })).body,
    /private worker log/,
  );
  for (const run of [f.general, f.other]) {
    const view = (await f.execute(run, 'get_subagent_result', {})).value;
    for (const field of ['tasks', 'leases', 'evidence', 'checkpoints'])
      assert.deepEqual(view[field], []);
    for (const name of [
      'get_subagent_result',
      'read_subagent_changes',
      'read_subagent_log',
      'read_subagent_memory',
      'verify_subagent_result',
      'apply_subagent_changes',
      'record_subagent_disposition',
      'cancel_subagent',
      'resume_subagent',
      'rollback_shared_changes',
    ]) {
      const result = await f.execute(
        run,
        name,
        name === 'rollback_shared_changes' ? { checkpointId } : { taskId: task.id },
      );
      assert.equal(result.failed, true, name);
      assert.match(result.body, /协作范围/, name);
    }
    await assert.rejects(f.service.verify(owner, f.project, run.id, task.id), /协作范围/);
    await assert.rejects(
      f.service.merge(owner, f.project, run.id, task.id, new AbortController().signal),
      /协作范围/,
    );
  }
  assert.equal(f.service.view(owner, session, f.project).tasks.length, 1);
  assert.equal(f.service.view(owner, session, f.project).checkpoints.length, 1);
  assert.equal(f.service.view(owner, session, f.project).leases.length, 1);
  assert.equal(f.service.view(owner, session, f.project).evidence.length, 1);
  assert.deepEqual(f.service.get(owner, f.project, task.id), task);
  assert.equal(f.calls(), 0);
});

test('legacy plans inherit only a provable original team; orphaned task history remains available in the human view', async (t) => {
  const f = await fixture(t);
  f.service.setPlan(owner, session, f.project, plan);
  assert.equal(f.service.plan(owner, session, f.general.id), undefined);
  const old = f.task(f.game);
  assert.equal(f.service.plan(owner, session, f.game.id)?.objective, plan.objective);
  assert.equal(f.service.plan(owner, session, f.other.id), undefined);
  f.store.put('subagent-task', owner, { ...old, parentRunId: 'no-such-parent' });
  assert.equal(f.service.plan(owner, session, f.game.id), undefined);
  for (const run of [f.game, f.other, f.general])
    assert.equal(f.service.tasks(owner, session, run.id).length, 0);
  assert.equal(f.service.view(owner, session, f.project).tasks[0].id, old.id);
});

function makeGoal(project: string): AgentGoal {
  return {
    id: randomUUID(),
    projectId: project,
    sessionId: session,
    provider: 'demo',
    status: 'active',
    objective: '审阅工程',
    contractHash: 'a'.repeat(64),
    evidencePolicy: 'artifact',
    maxRounds: 5,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    evidence: [],
  };
}

test('automatic delegation keeps a single Goal claim private across concurrent and restarted teams', async (t) => {
  const f = await fixture(t);
  const objective = '复刻参考视频的完整浏览器游戏，包含角色素材、技能战斗和实际试玩';
  const goal = f.store.put<AgentGoal>('agent-goal', owner, {
    ...makeGoal(f.project),
    objective,
    evidencePolicy: 'playtest',
    currentRunId: f.game.id,
  });
  for (const run of [f.game, f.other]) f.store.put('run', owner, {
    ...run, goalId: goal.id, requirements: {revision:1,messageIds:['source'],
      constraints:[{action:'playtest',value:'require',messageId:'source',quote:objective}]},
  });
  const orchestrator = new GameCollaborationOrchestrator({
    store: f.store,
    dataDir: f.dir,
    projects: f.projects,
    collaboration: f.service,
    executor: f.executor,
  });
  const input = {
    owner,
    project: f.project,
    session,
    goalId: goal.id,
    parentRun: f.game.id,
    engine: 'web' as const,
    token: 'fixture',
    authorized: true,
    mode: 'demo' as const,
    referenceIds: [],
    objective,
  };
  const foreign = { ...input, parentRun: f.other.id };
  const task = f.task(f.game);
  const [active, denied] = await Promise.all([
    orchestrator.ensure(input),
    orchestrator.ensure(foreign),
  ]);
  assert.deepEqual(active.taskIds, [task.id]);
  assert.deepEqual(denied, { status: 'needs_reconcile', reason: 'dispatch_scope_changed' });
  const id = createHash('sha256')
    .update(JSON.stringify(['game-collaboration-v1', owner, f.project, session, goal.id]))
    .digest('hex');
  f.store.put('game-collaboration-dispatch', owner, {
    id,
    projectId: f.project,
    sessionId: session,
    goalId: goal.id,
    parentRunId: f.game.id,
    taskIds: [task.id],
  });
  assert.deepEqual(await orchestrator.ensure(foreign), denied);
  assert.equal(f.calls(), 0);
});

test('same Goal, role and paths recover history only from the same team', async (t) => {
  const f = await fixture(t);
  const goal = makeGoal(f.project);
  const worker = (run: Run) =>
    f.store.put<SubAgentTask>('subagent-task', owner, {
      ...f.task(run),
      baseSha256: 'b'.repeat(64),
      goalBinding: { goalId: goal.id, contractHash: goal.contractHash! },
      role: { ...role, kind: 'implementer', writePaths: ['docs/'] },
      writePaths: ['docs/'],
    });
  const same = worker(f.bind(null)),
    game = worker(f.game),
    other = worker(f.other),
    current = worker(f.general);
  const contexts = new SubagentTaskContexts(f.store, f.service.memories);
  const signal = new AbortController().signal;
  const packet = contexts.build(owner, current, { goal, parent: f.general, signal });
  assert.deepEqual(
    JSON.parse(packet.fields.find((field) => field.id === 'history')!.text).items.map(
      (item: { taskId: string }) => item.taskId,
    ),
    [same.id],
  );
  for (const hidden of [game, other]) assert(!JSON.stringify(packet).includes(hidden.id));
  assert(!packet.fields.some((f) => f.id === 'conventions'));
  assert.throws(() => contexts.build(owner, current, { goal, parent: f.game, signal }), /协作范围/);
});

test(
  'general workers keep their scope across turns and are hidden after a team is selected',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    assert.equal((await f.executor.ready()).available, true);
    await f.execute(f.general, 'plan_subagents', plan);
    const task = (await f.execute(f.general, 'delegate_subagent', delegate)).value;
    assert.equal(task.expertTeamId, null);
    const reported = await f.service.wait(owner, f.project, task.id, 20);
    assert.equal(reported.status, 'reported', reported.summary);
    assert.equal(f.calls(), 1);
    const peer = f.bind(null);
    assert.match(
      (await f.execute(peer, 'get_subagent_result', { taskId: task.id })).body,
      /ordinary report/,
    );
    assert.equal(
      (await f.execute(f.game, 'get_subagent_result', { taskId: task.id })).failed,
      true,
    );
    const verified = await f.execute(peer, 'verify_subagent_result', { taskId: task.id });
    assert.equal(verified.failed, false, verified.body);
    assert.equal(verified.value.status, 'verified');
  },
);
