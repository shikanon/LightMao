import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { Store } from '../packages/shared/store.ts';
import {
  CollaborationService,
  delegateInput,
  type ChildContext,
} from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';

const originalContract = 'a'.repeat(64),
  newContract = 'b'.repeat(64);
async function fixture(
  runChild?: (ctx: ChildContext) => Promise<{ summary: string; turns: number }>,
  canContinueGoalParent?: (owner: string, task: SubAgentTask, parent: Run) => boolean,
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-goal-bind-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  assert((await executor.ready()).available);
  const project = await projects.create('owner', {
    name: 'Goal contract branch',
    engine: 'Web',
    description: '',
  });
  await writeFile(join(project.root, 'gameplay.js'), 'main-original');
  const time = new Date().toISOString();
  const goal: AgentGoal = {
    id: 'goal-1',
    sessionId: 'session',
    projectId: project.id,
    objective: '实现当前用户契约',
    provider: 'demo',
    evidencePolicy: 'artifact',
    status: 'active',
    contractHash: originalContract,
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    evidence: [],
  };
  const parent: Run = {
    id: 'parent',
    sessionId: 'session',
    projectId: project.id,
    goalId: goal.id,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: goal.objective,
    startedAt: time,
    text: '',
  };
  store.put('agent-goal', 'owner', goal);
  store.put('run', 'owner', parent);
  let calls = 0;
  const service = new CollaborationService({
    store,
    dataDir: dir,
    executor,
    projects,
    groundTruth,
    canContinueGoalParent,
    runChild: async (ctx) => {
      calls++;
      if (runChild) return runChild(ctx);
      await ctx.assertLive();
      await executor.file(
        ctx.project.root,
        true,
        'write_file',
        { path: 'gameplay.js', content: 'private-child-change' },
        ctx.signal,
      );
      return { summary: '私有玩法模块；尚未进入主工程。', turns: 6 };
    },
  });
  service.setPlan('owner', 'session', project.id, {
    objective: goal.objective,
    milestones: ['核对契约与副本'],
    roles: [
      {
        id: 'builder',
        name: '玩法',
        kind: 'implementer',
        writePaths: ['gameplay.js'],
        capabilities: ['project'],
      },
    ],
  });
  return {
    store,
    executor,
    projects,
    project,
    service,
    goal,
    parent,
    calls: () => calls,
    updateGoal: (patch: Partial<AgentGoal>) =>
      store.put('agent-goal', 'owner', {
        ...store.get<AgentGoal>('agent-goal', goal.id, 'owner')!,
        ...patch,
      }),
    delegate: () =>
      service.delegate('owner', 'token', 'session', project.id, parent.id, 'demo', {
        roleId: 'builder',
        objective: '在当前契约实现玩法模块',
        acceptance: '主工程仍原样；当前契约核验后才可合并',
        writePaths: ['gameplay.js'],
        checkpointEveryTurns: 4,
      }),
    close: async () => {
      await service.close();
      await groundTruth.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const view of ['overview', 'page'] as const) for (const drift of ['goal-pause', 'private-revoke'] as const)
  test(`task specification ${view} refuses ${drift} during its asynchronous private grant check`,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      let env: Awaited<ReturnType<typeof fixture>>;
      let observed = false;
      env = await fixture(async ctx => {
        const requireAccess = env.projects.requireAccess.bind(env.projects);
        env.projects.requireAccess = async (id, owner, write, expected) => {
          const grant = await requireAccess(id, owner, write, expected);
          if (id === ctx.project.id && write === false) {
            observed = true;
            if (drift === 'goal-pause') env.updateGoal({ status: 'paused' });
            else env.store.put('project', owner, { ...grant, access: 'revoked', revision: (grant.revision ?? 0) + 1 });
          }
          return grant;
        };
        try {
          await assert.rejects(() => view === 'overview' ? ctx.taskContext!(4000)
            : ctx.readTaskContext!({ field: 'task', offset: 0 }, ctx.signal), /Goal|契约|授权/u);
        } finally { env.projects.requireAccess = requireAccess; }
        return { summary: 'Stopped specification read remains unverified.', turns: 1 };
      });
      try {
        const task = await env.delegate();
        await env.service.wait('owner', env.project.id, task.id, 25);
        assert(observed);
        assert.equal(await readFile(join(env.project.root, 'gameplay.js'), 'utf8'), 'main-original');
        assert.equal(env.store.list('subagent-integrated-delivery-v1', 'owner').length, 0);
      } finally { await env.close(); }
    });

for (const approved of [true, false])
  test(
    'a live worker of a completed parent ' +
      (approved
        ? 'survives a later Main recovery with host proof'
        : 'cannot cross interrupted Goal state without host proof'),
    { skip: process.platform !== 'darwin', timeout: 15000 },
    async () => {
      let enter!: () => void, release!: () => void, observed!: () => void, finish!: () => void;
      const entered = new Promise<void>((r) => (enter = r)),
        gate = new Promise<void>((r) => (release = r)),
        checked = new Promise<void>((r) => (observed = r)),
        done = new Promise<void>((r) => (finish = r));
      let proofCalls = 0,
        live = false;
      const env = await fixture(
        async (ctx) => {
          enter();
          await gate;
          try {
            await ctx.assertLive();
            live = true;
          } finally {
            observed();
          }
          await done;
          return { summary: 'Independent work remains private and unaccepted.', turns: 2 };
        },
        (_owner, task, parent) => {
          proofCalls++;
          assert.equal(task.parentRunId, parent.id);
          assert.equal(parent.status, 'completed');
          return approved;
        },
      );
      try {
        const task = await env.delegate();
        await entered;
        env.store.put('run', 'owner', {
          ...env.parent,
          status: 'completed',
          endedAt: new Date().toISOString(),
        });
        env.updateGoal({ status: 'interrupted' });
        release();
        await checked;
        assert(proofCalls > 0);
        assert.equal(live, approved);
        if (approved) env.updateGoal({ status: 'active' });
        finish();
        const final = await env.service.wait('owner', env.project.id, task.id, 25);
        assert.equal(final.status, approved ? 'reported' : 'stale', final.summary);
        assert.equal(
          await readFile(join(env.project.root, 'gameplay.js'), 'utf8'),
          'main-original',
        );
      } finally {
        release();
        finish();
        await env.close();
      }
    },
  );

test('Goal binding cannot be supplied by the model', () => {
  assert(
    !delegateInput.safeParse({
      roleId: 'builder',
      objective: 'work',
      acceptance: 'check',
      goalBinding: { goalId: 'chosen', contractHash: newContract },
    }).success,
  );
});

test(
  'trusted Goal contract is captured and the same contract survives a normal main-run handoff into reviewing',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let env!: Awaited<ReturnType<typeof fixture>>;
    env = await fixture(async (ctx) => {
      entered();
      await gate;
      await ctx.assertLive();
      await env.executor.file(
        ctx.project.root,
        true,
        'write_file',
        { path: 'gameplay.js', content: 'review-handoff-child' },
        ctx.signal,
      );
      return { summary: '保持同一契约继续完成私有模块。', turns: 9 };
    });
    try {
      const task = await env.delegate();
      assert.deepEqual(task.goalBinding, { goalId: env.goal.id, contractHash: originalContract });
      await started;
      env.updateGoal({ status: 'reviewing', currentRunId: undefined });
      env.store.put('run', 'owner', {
        ...env.parent,
        status: 'completed',
        endedAt: new Date().toISOString(),
      });
      release();
      const done = await env.service.wait('owner', env.project.id, task.id, 25);
      assert.equal(done.status, 'reported', done.summary);
      assert.equal(done.turns, 9);
      await env.service.verify('owner', env.project.id, 'next-main-run', task.id);
      await env.service.merge(
        'owner',
        env.project.id,
        'next-main-run',
        task.id,
        new AbortController().signal,
      );
      assert.equal(
        await readFile(join(env.project.root, 'gameplay.js'), 'utf8'),
        'review-handoff-child',
      );
      assert.equal(env.service.get('owner', env.project.id, task.id).status, 'merged');
    } finally {
      release();
      await env.close();
    }
  },
);

test(
  'a real private report refuses cache-only Goal hash drift without an immutable normative chain',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const env = await fixture();
    try {
      const task = await env.delegate();
      const done = await env.service.wait('owner', env.project.id, task.id, 25);
      assert.equal(done.status, 'reported', done.summary);
      env.updateGoal({ contractHash: newContract, contractVersion: 2 });
      await assert.rejects(
        env.service.verify('owner', env.project.id, 'parent', task.id),
        /子任务当前约束凭据无法认证；完整目标规范链缺失/u,
      );
      assert.equal(env.service.get('owner', env.project.id, task.id).status, 'stale');
      assert.equal(await readFile(join(env.project.root, 'gameplay.js'), 'utf8'), 'main-original');
      assert.equal(env.service.leases.list('owner', env.project.id).length, 0);
    } finally {
      await env.close();
    }
  },
);

test(
  'a previously verified branch refuses cache-only Goal hash drift during the final merge read',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const env = await fixture();
    let entered!: () => void, release!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const task = await env.delegate();
      await env.service.wait('owner', env.project.id, task.id, 25);
      await env.service.verify('owner', env.project.id, 'parent', task.id);
      const originalFile = env.executor.file.bind(env.executor);
      let held = false,
        applyCalls = 0;
      env.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
        if (args[2] === 'apply_changes') applyCalls++;
        const result = await originalFile(...args);
        if (!held && args[2] === 'read_file' && args[3].path === 'gameplay.js') {
          held = true;
          entered();
          await gate;
        }
        return result;
      }) as IsolatedExecutor['file'];
      const merge = env.service.merge(
        'owner',
        env.project.id,
        'parent',
        task.id,
        new AbortController().signal,
      );
      await reading;
      env.updateGoal({ contractHash: newContract, contractVersion: 2 });
      release();
      await assert.rejects(merge, /子任务当前约束凭据无法认证；完整目标规范链缺失/u);
      assert.equal(
        applyCalls,
        0,
        'late contract changes are rechecked before invoking the filesystem commit',
      );
      assert.equal(await readFile(join(env.project.root, 'gameplay.js'), 'utf8'), 'main-original');
      assert.equal(env.service.get('owner', env.project.id, task.id).status, 'stale');
      assert.equal(env.service.leases.list('owner', env.project.id).length, 0);
    } finally {
      release();
      await env.close();
    }
  },
);

for (const condition of [
  'paused',
  'interrupted',
  'completed',
  'replaced-goal',
  'failed-parent',
  'amended-contract',
] as const) {
  test(
    `live child is fenced before another tool when ${condition}`,
    { skip: process.platform !== 'darwin', timeout: 15000 },
    async () => {
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let forbiddenStep = 0;
      const env = await fixture(async (ctx) => {
        entered();
        await gate;
        await ctx.assertLive();
        forbiddenStep++;
        return { summary: 'must not execute after invalidation', turns: 6 };
      });
      try {
        const task = await env.delegate();
        await started;
        if (condition === 'replaced-goal')
          env.store.put('agent-goal', 'owner', { ...env.goal, id: 'goal-2', status: 'active' });
        else if (condition === 'failed-parent')
          env.store.put('run', 'owner', { ...env.parent, status: 'failed' });
        else if (condition === 'amended-contract') env.updateGoal({ contractHash: newContract });
        else env.updateGoal({ status: condition });
        release();
        const done = await env.service.wait('owner', env.project.id, task.id, 25);
        assert.equal(done.status, 'stale', done.summary);
        assert.equal(forbiddenStep, 0);
        assert.equal(env.service.leases.list('owner', env.project.id).length, 0);
        assert.equal(env.calls(), 1, 'no replacement worker or model request is replayed');
      } finally {
        release();
        await env.close();
      }
    },
  );
}

test(
  'legacy Goal reports missing a trusted binding cannot be upgraded to the current contract',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const env = await fixture();
    try {
      const task = await env.delegate();
      await env.service.wait('owner', env.project.id, task.id, 25);
      const stored = env.store.get<any>('subagent-task', task.id, 'owner');
      delete stored.goalBinding;
      env.store.put('subagent-task', 'owner', stored);
      await assert.rejects(
        env.service.verify('owner', env.project.id, 'parent', task.id),
        /契约已失效/,
      );
      assert.equal(env.service.get('owner', env.project.id, task.id).status, 'stale');
    } finally {
      await env.close();
    }
  },
);
