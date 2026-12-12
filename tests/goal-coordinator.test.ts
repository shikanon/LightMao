import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, RunEvent, Session } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { GoalCoordinator } from '../apps/agent/goal-coordinator.ts';
import { reviewCheckpoint } from '../apps/agent/long-horizon.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';

for (const phase of ['main', 'review'] as const)
  test(
    `a real host upgrade wakes ${phase} once without resetting the Goal or replaying pending work`,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () =>
      fixture(async (f) => {
        if (phase === 'review') {
          const g = f.workflow.enableSupervision('owner', f.goal.sessionId);
          f.updateGoal({
            status: 'reviewing',
            supervision: { ...g.supervision!, status: 'pending' },
          });
        }
        const options = {
          store: f.store,
          projects: f.projects,
          executor: f.executor,
          sourceProbeMs: 0,
        };
        assert.throws(
          () => new GoalCoordinator({ ...options, hostRuntimeVersion: 'timestamp-or-model-text' }),
          /fingerprint/,
        );
        const oldHost = new GoalCoordinator({ ...options, hostRuntimeVersion: 'a'.repeat(64) });
        const upgraded = new GoalCoordinator({ ...options, hostRuntimeVersion: 'b'.repeat(64) });
        const restarted = new GoalCoordinator({ ...options, hostRuntimeVersion: 'b'.repeat(64) });
        const inspect = (host: GoalCoordinator) =>
          host.inspect('owner', f.getGoal(), phase, { pendingExternal: true });
        const originalGoal = JSON.stringify(f.getGoal()),
          originalTask = JSON.stringify(f.store.get('subagent-task', f.task.id, 'owner'));
        try {
          assert(oldHost.claim('owner', await inspect(oldHost)));
          assert.equal((await inspect(oldHost)).canProceed, false);
          const newTicket = await inspect(upgraded);
          assert(newTicket.limited && newTicket.canProceed);
          assert.equal(newTicket.hostRuntimeVersion, 'b'.repeat(64));
          assert.equal(
            oldHost.claim('owner', newTicket),
            false,
            'an old host cannot consume a new-host ticket',
          );
          assert(upgraded.claim('owner', newTicket));
          assert.equal((await inspect(upgraded)).canProceed, false);
          assert.equal(
            (await inspect(restarted)).canProceed,
            false,
            'restarting unchanged code cannot mint another attempt',
          );
          assert.equal(
            JSON.stringify(f.getGoal()),
            originalGoal,
            'scheduling is not progress, completion or a Goal reset',
          );
          assert.equal(
            JSON.stringify(f.store.get('subagent-task', f.task.id, 'owner')),
            originalTask,
          );
          const receipts = f.store.list<{ hostRuntimeVersion?: string }>(
            'goal-coordination-claim',
            'owner',
          );
          assert.deepEqual(receipts.map((r) => r.hostRuntimeVersion).sort(), [
            'a'.repeat(64),
            'b'.repeat(64),
          ]);
          f.updateGoal({ status: 'paused' });
          assert.equal(
            (await inspect(restarted)).canProceed,
            false,
            'host upgrades do not resume user-paused goals',
          );
        } finally {
          await oldHost.close();
          await upgraded.close();
          await restarted.close();
        }
      }),
  );

test(
  'a verified asset remediation cue wakes Main once while unrelated media remain pending and survives restart',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      let key: string | undefined;
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        assetRemediationKey: () => key,
      };
      const coordinator = new GoalCoordinator(options),
        inspect = () =>
          coordinator.inspect('owner', f.getGoal(), 'main', { pendingExternal: true });
      try {
        assert(coordinator.claim('owner', await inspect()));
        assert.equal((await inspect()).canProceed, false);
        key = 'a'.repeat(64);
        const ready = await inspect();
        assert(ready.canProceed && ready.limited);
        assert.equal(ready.assetRemediationKey, key);
        assert(coordinator.claim('owner', ready));
        assert.equal((await inspect()).canProceed, false);
        const restarted = new GoalCoordinator(options);
        try {
          assert.equal(
            (await restarted.inspect('owner', f.getGoal(), 'main', { pendingExternal: true }))
              .canProceed,
            false,
          );
        } finally {
          await restarted.close();
        }
        key = 'b'.repeat(64);
        const stale = await inspect();
        key = undefined;
        assert.equal(coordinator.claim('owner', stale), false);
        assert.equal(f.getGoal().evidence.length, 0);
      } finally {
        await coordinator.close();
      }
    }),
);

test(
  'a verified assessment wakes a limited Main once; stale assessment claims cannot run or grant completion',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      let key: string | undefined;
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        assessmentKey: () => key,
      };
      const coordinator = new GoalCoordinator(options),
        inspect = () => coordinator.inspect('owner', f.getGoal(), 'main');
      try {
        assert(coordinator.claim('owner', await inspect()));
        assert.equal((await inspect()).canProceed, false);
        key = '1'.repeat(64);
        const ready = await inspect();
        assert(ready.canProceed && ready.limited);
        assert.equal(ready.assessmentKey, key);
        assert(coordinator.claim('owner', ready));
        assert.equal((await inspect()).canProceed, false);
        const restarted = new GoalCoordinator(options);
        try {
          assert.equal((await restarted.inspect('owner', f.getGoal(), 'main')).canProceed, false);
        } finally {
          await restarted.close();
        }
        key = '2'.repeat(64);
        const stale = await inspect();
        key = '3'.repeat(64);
        assert.equal(coordinator.claim('owner', stale), false);
        assert(coordinator.claim('owner', await inspect()));
        assert.equal(f.getGoal().evidence.length, 0);
        assert.equal((await inspect()).canProceed, false);
      } finally {
        await coordinator.close();
      }
    }),
);

test(
  'an authenticated closed handoff wakes Main once without child status changes; stale and restarted claims remain bounded',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      let key: string | undefined;
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        handoffKey: () => key,
      };
      const coordinator = new GoalCoordinator(options);
      const inspect = () => coordinator.inspect('owner', f.getGoal(), 'main');
      const taskBefore = JSON.stringify(f.store.get('subagent-task', f.task.id, 'owner'));
      try {
        assert(coordinator.claim('owner', await inspect()));
        assert.equal((await inspect()).canProceed, false);
        key = 'd'.repeat(64);
        const closed = await inspect();
        assert(closed.canProceed && closed.limited);
        assert.equal(closed.handoffKey, key);
        assert(coordinator.claim('owner', closed));
        assert.equal((await inspect()).canProceed, false);
        assert.equal(JSON.stringify(f.store.get('subagent-task', f.task.id, 'owner')), taskBefore);
        key = 'e'.repeat(64);
        const stale = await inspect();
        key = 'f'.repeat(64);
        assert.equal(coordinator.claim('owner', stale), false);
        assert(coordinator.claim('owner', await inspect()));
        const restarted = new GoalCoordinator(options);
        try {
          assert.equal((await restarted.inspect('owner', f.getGoal(), 'main')).canProceed, false);
        } finally {
          await restarted.close();
        }
        assert.equal(f.getGoal().evidence.length, 0);
      } finally {
        await coordinator.close();
      }
    }),
);

test(
  'verified recovery evidence wakes a limited Main once; unchanged checks and stale tickets cannot repeat it',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      let key: string | undefined;
      const probe = new GoalCoordinator({
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        recoveryKey: () => key,
      });
      const inspect = () => probe.inspect('owner', f.getGoal(), 'main');
      try {
        assert(probe.claim('owner', await inspect()));
        assert.equal((await inspect()).canProceed, false);
        key = 'a'.repeat(64);
        const first = await inspect();
        assert(first.canProceed && first.limited);
        assert.equal(first.recoveryKey, key);
        assert(probe.claim('owner', first));
        assert.equal(
          (await inspect()).canProceed,
          false,
          'fresh timestamps and repeated identical checks are not new evidence',
        );
        key = 'b'.repeat(64);
        const stale = await inspect();
        assert(stale.canProceed);
        key = 'c'.repeat(64);
        assert.equal(probe.claim('owner', stale), false, 'recovery changed after inspection');
        assert(probe.claim('owner', await inspect()));
        assert.equal((await inspect()).canProceed, false);
        const reboot = new GoalCoordinator({
          store: f.store,
          projects: f.projects,
          executor: f.executor,
          sourceProbeMs: 0,
          recoveryKey: () => key,
        });
        try {
          assert.equal(
            (await reboot.inspect('owner', f.getGoal(), 'main')).canProceed,
            false,
            'claims survive a process restart',
          );
        } finally {
          await reboot.close();
        }
        assert.equal(
          f.getGoal().evidence.length,
          0,
          'recovery evidence does not become completion evidence',
        );
      } finally {
        await probe.close();
      }
    }),
);

test(
  'each authenticated external completion wakes Main once while another job remains pending',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () =>
    fixture(async (f) => {
      const probe = new GoalCoordinator({
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        dependencyProbeMs: 0,
        sourceProbeMs: 0,
      });
      let rows = [
        { id: 'vision-1', status: 'running' },
        { id: 'video-2', status: 'running' },
      ];
      const dependencies = () =>
        probe.probeExternal('owner', f.getGoal(), 'main', async () => rows, true);
      const ticket = async () => {
        const result = await dependencies();
        assert(result.valid);
        return probe.inspect('owner', f.getGoal(), 'main', {
          pendingExternal: result.pending.length > 0,
          settledExternal: result.settled,
        });
      };
      try {
        assert(probe.claim('owner', await ticket()));
        assert.equal((await ticket()).canProceed, false);
        rows = [
          { id: 'vision-1', status: 'completed' },
          { id: 'video-2', status: 'running' },
        ];
        const ready = await ticket();
        assert(
          ready.limited && ready.canProceed,
          'a completed perception job is material even without generation.progress',
        );
        assert(probe.claim('owner', ready));
        assert.equal(
          (await ticket()).canProceed,
          false,
          'polling the same receipt cannot mint model windows',
        );
        rows = [...rows, { id: 'audio-3', status: 'failed' }];
        assert(
          probe.claim('owner', await ticket()),
          'a real failed task also permits diagnosis without waiting for video',
        );
        assert.equal((await ticket()).canProceed, false);
        rows = [...rows, { id: 'unknown-4', status: 'unknown' }];
        assert.equal(
          (await dependencies()).uncertain,
          true,
          'unknown submission is still a hard guard',
        );
        f.updateGoal({ status: 'paused' });
        assert.equal((await dependencies()).valid, false, 'completion cannot resume a paused Goal');
        assert.equal(
          f.getGoal().evidence.length,
          0,
          'a scheduling receipt never grants acceptance',
        );
      } finally {
        await probe.close();
      }
    }),
);

async function fixture(fn: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const context = await setup();
  try {
    await fn(context);
  } finally {
    await context.coordinator.close();
    await context.executor.close();
    context.store.close();
    await rm(context.dir, { recursive: true, force: true });
  }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-goal-coordinator-'));
  const store = new Store(join(dir, 'local.sqlite')),
    executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir);
  assert((await executor.ready()).available);
  const project = await projects.create('owner', {
    name: 'Coordinator',
    engine: 'Web',
    description: '',
  });
  const workflow = new WorkflowService(store);
  const goal = workflow.create('owner', randomUUID(), project.id, '复刻参考游戏', 'demo', {
    evidencePolicy: 'artifact',
  });
  const parent: Run = {
    id: randomUUID(),
    goalId: goal.id,
    sessionId: goal.sessionId,
    projectId: project.id,
    status: 'completed',
    mode: 'demo',
    workMode: 'goal',
    prompt: goal.objective,
    text: '主入口待主 Agent 集成',
    startedAt: goal.createdAt,
  };
  store.put('run', 'owner', parent);
  const task: SubAgentTask = {
    id: randomUUID(),
    parentRunId: parent.id,
    sessionId: goal.sessionId,
    projectId: project.id,
    goalBinding: { goalId: goal.id, contractHash: goal.contractHash! },
    window: 1,
    role: { id: 'assets', name: '素材', kind: 'implementer', writePaths: ['handoffs/assets/'] },
    objective: '私有素材交付',
    acceptance: '实际像素 QA',
    writePaths: ['handoffs/assets/'],
    dependsOn: [],
    maxTurns: 4,
    turns: 15,
    status: 'running',
    summary: '等待主入口',
    changes: [],
    leases: [],
    createdAt: goal.createdAt,
    updatedAt: goal.createdAt,
  };
  store.put('subagent-task', 'owner', task);
  const coordinator = new GoalCoordinator({ store, executor, projects, sourceProbeMs: 0 });
  const updateGoal = (patch: Partial<AgentGoal>) =>
    store.put('agent-goal', 'owner', {
      ...store.get<AgentGoal>('agent-goal', goal.id, 'owner')!,
      ...patch,
    });
  const getGoal = () => store.get<AgentGoal>('agent-goal', goal.id, 'owner')!;
  const inspect = (phase: 'review' | 'main' = 'main', pendingExternal = false) =>
    coordinator.inspect('owner', getGoal(), phase, { pendingExternal });
  return {
    dir,
    store,
    executor,
    projects,
    project,
    goal,
    parent,
    task,
    coordinator,
    workflow,
    updateGoal,
    getGoal,
    inspect,
  };
}

test(
  'active children do not block the first independent main/review window; the same real evidence is claimed once per phase across concurrency and restart',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const tickets = await Promise.all([f.inspect(), f.inspect()]);
      assert(tickets.every((t) => t.limited && t.canProceed));
      assert.equal(tickets[0].materialKey, tickets[1].materialKey);
      assert.equal(f.coordinator.claim('owner', tickets[0]), true);
      assert.equal(f.coordinator.claim('owner', tickets[1]), false);
      assert.equal((await f.inspect()).canProceed, false);
      f.updateGoal({
        status: 'reviewing',
        supervision: { enabled: true, status: 'pending' } as AgentGoal['supervision'],
      });
      const review = await f.inspect('review');
      assert.equal(
        review.canProceed,
        true,
        'claiming main does not consume its independent review',
      );
      assert.equal(f.coordinator.claim('owner', review), true);
      const restarted = new GoalCoordinator({
        store: f.store,
        executor: f.executor,
        projects: f.projects,
        sourceProbeMs: 0,
      });
      try {
        assert.equal(
          (await restarted.inspect('owner', f.getGoal(), 'review')).canProceed,
          false,
          'unknown prior launch is never replayed on restart',
        );
        f.updateGoal({ status: 'active' });
        assert.equal((await restarted.inspect('owner', f.getGoal(), 'main')).canProceed, false);
      } finally {
        await restarted.close();
      }
    }),
);

test(
  'a bound strategy review gets one corrective Main turn per material state while a child is running',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const owner = 'owner';
      const session = f.goal.sessionId;
      f.workflow.enableSupervision(owner, session);
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        strategyReview: (account: string, goal: AgentGoal, source: string) =>
          f.workflow.coordinationStrategyReview(account, goal, source),
      };
      const scheduler = new GoalCoordinator(options);
      const restarted = new GoalCoordinator(options);
      const inspect = (host = scheduler) => host.inspect(owner, f.getGoal(), 'main');
      try {
        const regular = await inspect();
        assert(regular.sourceSha256 && scheduler.claim(owner, regular));
        const finishWithReview = (id: string, alternative: string) => {
          const run = { ...f.parent, id, endedAt: new Date().toISOString() };
          f.store.put('run', owner, run);
          f.workflow.begin(owner, f.goal.id, run.id);
          f.workflow.checkpoint(owner, f.goal.id, run.id, {
            phase: 'start',
            sourceVersion: regular.sourceSha256,
            environmentVersion: 'a'.repeat(64),
          });
          const pending = f.workflow.finishRun(owner, run)!;
          const { intent } = f.workflow.startReview(owner, session, pending.revision);
          f.workflow.recordReview(owner, session, intent.id, {
            action: 'change_strategy',
            summary: 'Use Main-owned entry while the art task continues.',
            alternatives: [alternative],
          });
          return intent.id;
        };
        const reviewId = finishWithReview(f.parent.id, 'Write the playable entry and run it.');
        assert.equal((await f.inspect()).canProceed, false, 'the original scheduler stalls');
        const [first, second] = await Promise.all([inspect(), inspect()]);
        assert(first.canProceed && first.limited);
        assert.equal(first.reason, 'review-strategy');
        assert.equal(first.strategyReviewId, reviewId);
        assert.equal(first.materialKey, second.materialKey);
        assert.notEqual(first.materialKey, regular.materialKey);
        assert.equal(scheduler.claim('other-owner', first), false);
        assert.equal(scheduler.claim(owner, { ...first, sourceSha256: 'b'.repeat(64) }), false);
        f.updateGoal({ lastRunId: randomUUID() });
        assert.equal(
          scheduler.claim(owner, first),
          false,
          'a newer Main run invalidates the review',
        );
        f.updateGoal({ lastRunId: f.parent.id });
        assert(scheduler.claim(owner, first));
        assert.equal(scheduler.claim(owner, second), false);
        assert.equal((await inspect(restarted)).canProceed, false);

        const otherReview = finishWithReview(randomUUID(), 'Try an equivalent boot path.');
        assert.notEqual(reviewId, otherReview);
        assert.equal(
          (await inspect(restarted)).canProceed,
          false,
          'another review on the same state cannot mint a second corrective turn',
        );
        assert.equal(
          f.store.get<SubAgentTask>('subagent-task', f.task.id, owner)?.status,
          'running',
        );
        assert.deepEqual(f.getGoal().evidence, []);
        await writeFile(join(f.project.root, 'index.html'), '<canvas></canvas>');
        const withProgress = await inspect(restarted);
        assert(withProgress.canProceed);
        assert.equal(withProgress.reason, 'new-evidence');
        assert.equal(withProgress.strategyReviewId, undefined);
      } finally {
        await scheduler.close();
        await restarted.close();
      }
    }),
);

test(
  'a newly required execution gets one review and Main window after same-material tickets were consumed',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const owner = 'owner', session = f.goal.sessionId;
      f.store.put('session', owner, {
        id: session, projectId: f.project.id, title: 'Execution boundary',
        createdAt: f.goal.createdAt, updatedAt: f.goal.createdAt,
      });
      const options = {
        store: f.store, projects: f.projects, executor: f.executor, sourceProbeMs: 0,
        executionReviewKey: (account: string, goal: AgentGoal, sha: string) =>
          f.workflow.coordinationExecutionReviewKey(account, goal, sha),
        strategyReview: (account: string, goal: AgentGoal, sha: string) =>
          f.workflow.coordinationStrategyReview(account, goal, sha),
      };
      const host = new GoalCoordinator(options), restarted = new GoalCoordinator(options);
      const inspect = (phase: 'main' | 'review', scheduler = host) =>
        scheduler.inspect(owner, f.getGoal(), phase);
      const source = (await f.inspect()).sourceSha256!, environment = 'e'.repeat(64);
      const begin = () => {
        const run = { ...f.parent, id: randomUUID(), endedAt: new Date().toISOString() };
        f.store.put('run', owner, run);
        f.workflow.begin(owner, f.goal.id, run.id);
        f.workflow.checkpoint(owner, f.goal.id, run.id, {
          phase: 'start', sourceVersion: source, environmentVersion: environment,
        });
        return run;
      };
      const finish = (run: Run) => {
        f.workflow.checkpoint(owner, f.goal.id, run.id, { phase: 'finish' });
        f.workflow.finishRun(owner, run);
      };
      const review = () => {
        const { intent } = f.workflow.startReview(owner, session, f.getGoal().revision);
        f.workflow.recordReview(owner, session, intent.id, {
          action: 'change_strategy', summary: 'Perform the anchored implementation.',
          alternatives: ['Repair the main-owned entry and verify the result.'],
        });
      };
      const read = (run: Run, index: number) => f.workflow.checkpoint(owner, f.goal.id, run.id, {
        phase: 'tool', operation: {
          name: 'read_file', argsSha256: index.toString(16).padStart(64, '0'), succeeded: true,
        },
      });
      try {
        const initial = begin();
        f.workflow.plan(owner, session, f.project.id, {
          objective: f.goal.objective,
          steps: [{ id: 'entry', text: '修复入口', status: 'in_progress', acceptance: '实际启动成功' }],
        });
        f.workflow.checkpoint(owner, f.goal.id, initial.id, {
          phase: 'tool',
          operation: { name: 'run_browser_playtest', argsSha256: 'a'.repeat(64), succeeded: true },
          execution: { kind: 'playtest', ref: randomUUID(), sourceVersion: source,
            outcome: 'passed', signature: 'b'.repeat(64) },
        });
        finish(initial);
        f.workflow.enableSupervision(owner, session);
        assert(host.claim(owner, await inspect('main')));
        const earlyRead = begin();
        read(earlyRead, 1);
        finish(earlyRead);
        assert(host.claim(owner, await inspect('review')));
        review();
        assert(host.claim(owner, await inspect('main')));
        const stalled = begin();
        for (let index = 2; index <= 7; index++) read(stalled, index);
        assert.equal(f.workflow.nextDirective(owner, session)?.requiredAction, 'continue');
        read(stalled, 8);
        assert.equal(f.workflow.nextDirective(owner, session)?.requiredAction, 'execute-or-verify');
        finish(stalled);
        assert.equal((await f.inspect('review')).canProceed, false, 'old scheduler loses the transition');
        const [ticket, concurrent] = await Promise.all([inspect('review'), inspect('review')]);
        assert(ticket.canProceed && ticket.executionReviewKey);
        assert.equal(ticket.reason, 'execution-transition-review');
        assert.equal(ticket.materialKey, concurrent.materialKey);
        assert.equal(host.claim('another-owner', ticket), false);
        assert.equal(host.claim(owner, { ...ticket, sourceSha256: 'c'.repeat(64) }), false);
        assert.equal(host.claim(owner, { ...ticket, executionReviewKey: undefined }), false);
        const pending = f.getGoal();
        for (const patch of [
          { status: 'paused' as const },
          { lastRunId: randomUUID() },
          { supervision: { ...pending.supervision!, lastReviewedRunId: randomUUID() } },
          { runtime: { ...pending.runtime!, conflictedLeases: 1 } },
          { runtime: { ...pending.runtime!, action: 'rebase' as const } },
          { runtime: { ...pending.runtime!, activeErrors: ['actual failure'] } },
        ]) {
          f.updateGoal(patch);
          assert.equal(host.claim(owner, ticket), false);
          f.updateGoal(pending);
        }
        assert(host.claim(owner, ticket));
        assert.equal(host.claim(owner, concurrent), false);
        assert.equal((await inspect('review', restarted)).canProceed, false);
        review();
        const corrective = await inspect('main');
        assert(corrective.canProceed && corrective.strategyReviewId);
        assert.equal(corrective.reason, 'execution-transition-main');
        assert.equal(corrective.executionReviewKey, ticket.executionReviewKey);
        assert(host.claim(owner, corrective));
        assert.equal(host.claim(owner, corrective), false);
        const repeated = begin();
        read(repeated, 9);
        finish(repeated);
        assert.equal((await inspect('review', restarted)).canProceed, false);
        review();
        assert.equal((await inspect('main', restarted)).canProceed, false,
          'a new review/run without actual delivery cannot renew the execution window');
        assert.deepEqual(f.getGoal().evidence, []);
        assert.equal(f.store.get<SubAgentTask>('subagent-task', f.task.id, owner)?.status, 'running');
      } finally {
        await host.close();
        await restarted.close();
      }
    }),
);

test(
  'a real failed execution with an untried repair earns one fresh review while a child still runs',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const owner = 'owner',
        session = f.goal.sessionId;
      const source = (await f.inspect()).sourceSha256!;
      const environment = 'e'.repeat(64);
      const error = 'Browser reported a project renderer exception';
      f.workflow.enableSupervision(owner, session);
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        repairReviewKey: (account: string, goal: AgentGoal, sha: string) =>
          f.workflow.coordinationRepairReviewKey(account, goal, sha),
        strategyReview: (account: string, goal: AgentGoal, sha: string) =>
          f.workflow.coordinationStrategyReview(account, goal, sha),
      };
      const coordinator = new GoalCoordinator(options);
      const restarted = new GoalCoordinator(options);
      const inspect = (phase: 'main' | 'review', host = coordinator) =>
        host.inspect(owner, f.getGoal(), phase);
      const begin = (id: string) => {
        const run = { ...f.parent, id, endedAt: new Date().toISOString() };
        f.store.put('run', owner, run);
        f.workflow.begin(owner, f.goal.id, id);
        f.workflow.checkpoint(owner, f.goal.id, id, {
          phase: 'start',
          sourceVersion: source,
          environmentVersion: environment,
        });
        return run;
      };
      const savePlan = (status: 'pending' | 'in_progress') =>
        f.workflow.plan(owner, session, f.goal.projectId, {
          objective: f.goal.objective,
          steps: [{ id: 'entry', text: '修复入口', status, acceptance: '实际启动成功' }],
        });
      const review = () => {
        const { intent } = f.workflow.startReview(owner, session, f.getGoal().revision);
        f.workflow.recordReview(owner, session, intent.id, {
          action: 'change_strategy',
          summary: 'Use the current runtime failure to repair the entry.',
          alternatives: ['Fix the failing renderer call and replay the browser test.'],
        });
      };
      const finishWithRead = () => {
        const run = begin(randomUUID());
        savePlan('in_progress');
        f.workflow.checkpoint(owner, f.goal.id, run.id, {
          phase: 'tool',
          operation: { name: 'read_file', argsSha256: 'b'.repeat(64), succeeded: true },
        });
        f.workflow.requestReview(owner, session, 'interval');
        f.workflow.finishRun(owner, run);
      };
      try {
        const initial = begin(f.parent.id);
        savePlan('pending');
        f.workflow.checkpoint(owner, f.goal.id, initial.id, {
          phase: 'tool',
          operation: {
            name: 'run_browser_playtest',
            argsSha256: 'a'.repeat(64),
            succeeded: false,
            error,
          },
          execution: {
            kind: 'playtest',
            ref: randomUUID(),
            sourceVersion: source,
            outcome: 'failed',
            signature: 'c'.repeat(64),
          },
          activeErrors: [error],
        });
        f.workflow.finishRun(owner, initial);
        const ordinary = await inspect('review');
        assert.equal(ordinary.reason, 'new-evidence');
        assert(coordinator.claim(owner, ordinary));
        review();
        assert(coordinator.claim(owner, await inspect('main')));
        finishWithRead();

        const pending = f.getGoal();
        assert.equal(pending.runtime?.strategyAttempt?.status, 'pending');
        assert.equal((await f.inspect('review')).canProceed, false);
        const [repair, concurrent] = await Promise.all([inspect('review'), inspect('review')]);
        assert(repair.limited && repair.canProceed && repair.repairReviewKey);
        assert.equal(repair.reason, 'runtime-repair-review');
        assert.equal(repair.materialKey, concurrent.materialKey);
        assert.notEqual(repair.materialKey, ordinary.materialKey);
        assert.equal(coordinator.claim('another-owner', repair), false);
        assert.equal(coordinator.claim(owner, { ...repair, sourceSha256: 'd'.repeat(64) }), false);
        assert.equal(coordinator.claim(owner, { ...repair, repairReviewKey: undefined }), false);
        f.updateGoal({ runtime: { ...pending.runtime!, activeErrors: [] } });
        assert.equal(coordinator.claim(owner, repair), false);
        f.updateGoal({ runtime: pending.runtime });
        assert(coordinator.claim(owner, repair));
        assert.equal(coordinator.claim(owner, concurrent), false);
        assert.equal((await inspect('review', restarted)).canProceed, false);

        review();
        const corrective = await inspect('main');
        assert.equal(corrective.reason, 'review-strategy');
        assert(coordinator.claim(owner, corrective));
        finishWithRead();
        assert.equal((await inspect('review', restarted)).canProceed, false);
        assert.equal(f.getGoal().status, 'reviewing');
        assert.deepEqual(f.getGoal().evidence, []);
        assert.equal(
          f.store.get<SubAgentTask>('subagent-task', f.task.id, owner)?.status,
          'running',
        );
      } finally {
        await coordinator.close();
        await restarted.close();
      }
    }),
);

test(
  'a sealed Main loop stop queues one new review even when the previous review consumed the same material',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const owner = 'owner';
      const session = f.goal.sessionId;
      const source = (await f.inspect()).sourceSha256!;
      f.workflow.enableSupervision(owner, session);
      const options = {
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        sourceProbeMs: 0,
        loopReviewKey: (account: string, goal: AgentGoal) =>
          f.workflow.coordinationLoopReviewKey(account, goal),
      };
      const scheduler = new GoalCoordinator(options);
      const restarted = new GoalCoordinator({ ...options, hostRuntimeVersion: 'b'.repeat(64) });
      const finish = (id: string, status: 'completed' | 'cancelled') => {
        const run = {
          ...f.parent,
          id,
          status,
          startedAt: new Date().toISOString(),
        };
        f.workflow.begin(owner, f.goal.id, id);
        const checkpoint = { sourceVersion: source, environmentVersion: 'a'.repeat(64) };
        f.workflow.checkpoint(owner, f.goal.id, id, { ...checkpoint, phase: 'start' });
        if (status === 'cancelled')
          for (let i = 0; i < 16; i++)
            f.workflow.checkpoint(owner, f.goal.id, id, {
              ...checkpoint,
              phase: 'tool',
              operation: { name: 'read_file', argsSha256: source, succeeded: true },
            });
        const ended = { ...run, endedAt: new Date().toISOString() };
        f.store.put('run', owner, ended);
        f.store.put<Session>('session', owner, {
          id: session,
          projectId: f.project.id,
          title: 'Coordinator loop review',
          status,
          messages: [],
          transcript: [],
          createdAt: run.startedAt,
          updatedAt: ended.endedAt,
        });
        const goal = f.workflow.finishRun(owner, ended)!;
        assert.equal(goal.supervision?.status, 'pending');
        return { goal, ended };
      };
      try {
        const first = finish(f.parent.id, 'completed');
        const prior = await scheduler.inspect(owner, first.goal, 'review');
        assert(prior.limited && scheduler.claim(owner, prior));
        const { intent } = f.workflow.startReview(owner, session, first.goal.revision);
        f.workflow.recordReview(owner, session, intent.id, {
          action: 'continue',
          summary: 'Normal review of the preceding Main turn.',
        });
        const { goal, ended } = finish(randomUUID(), 'cancelled');
        assert.equal(goal.runtime?.action, 'blocked');
        const old = await f.inspect('review');
        assert.equal(old.materialKey, prior.materialKey);
        assert.equal(old.canProceed, false, 'prior logic mistakes the stop for a duplicate review');

        const inspect = () => scheduler.inspect(owner, goal, 'review');
        const [ticket, concurrent] = await Promise.all([inspect(), inspect()]);
        assert(ticket.limited && ticket.canProceed && ticket.loopReviewKey);
        assert.equal(ticket.reason, 'stopped-loop-review');
        assert.equal(concurrent.materialKey, ticket.materialKey);
        assert.notEqual(ticket.materialKey, prior.materialKey);
        assert.equal(scheduler.claim(owner, { ...ticket, loopReviewKey: undefined }), false);
        f.store.put('run', owner, { ...ended, text: 'Changed terminal Main bytes.' });
        assert.equal(scheduler.claim(owner, ticket), false, 'the boundary must still match Main');
        f.store.put('run', owner, ended);
        f.updateGoal({ status: 'paused' });
        assert.equal(scheduler.claim(owner, ticket), false);
        f.updateGoal({ status: 'reviewing' });
        assert(scheduler.claim(owner, ticket));
        assert.equal(scheduler.claim(owner, concurrent), false);
        assert.equal((await inspect()).canProceed, false);
        await writeFile(join(f.project.root, 'extra.js'), '// Synthetic new source evidence.');
        const reopened = await restarted.inspect(owner, f.getGoal(), 'review', {
          settledExternal: [{ id: 'another-asset', status: 'completed' }],
        });
        assert.equal(reopened.materialKey, ticket.materialKey);
        assert.equal(reopened.canProceed, false, 'a new source or host does not resubmit the stop');
        assert.equal((await restarted.inspect(owner, f.getGoal(), 'main')).canProceed, false);
        assert.equal(
          JSON.stringify(f.getGoal()),
          JSON.stringify(goal),
          'claiming a review cannot clear the stopped Main',
        );
      } finally {
        await scheduler.close();
        await restarted.close();
      }
    }),
);

test(
  'verified execution identity wakes Main once per actual coverage change, not once per successful job',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => fixture(async (f) => {
    const observe = (signature: string) => {
      const ref = randomUUID(), sourceVersion = 'a'.repeat(64), environmentVersion = 'b'.repeat(64);
      f.updateGoal({ runtime: reviewCheckpoint(f.getGoal().runtime, {
        phase: 'tool', sourceVersion, environmentVersion,
        operation: { name: 'run_browser_playtest', argsSha256: 'c'.repeat(64), succeeded: true },
        execution: { kind: 'playtest', ref, sourceVersion, signature, outcome: 'passed' },
        verifiedEvidence: [{ kind: 'playtest', ref, sha256: sourceVersion, sourceVersion, environmentVersion }],
      }, { checkpointId: ref, at: new Date().toISOString(), planRevision: 1, evidencePolicy: 'playtest' }) });
      return ref;
    };
    observe('d'.repeat(64));
    assert(f.coordinator.claim('owner', await f.inspect()));
    const second = observe('d'.repeat(64));
    assert.equal(f.getGoal().runtime!.verifiedEvidence.at(-1)!.ref, second);
    assert.equal((await f.inspect()).canProceed, false);
    observe('e'.repeat(64));
    assert.equal((await f.inspect()).canProceed, true);
  }),
);

test(
  'actual source, ready child handoffs and host-covered new pages wake main; turn counters, plan names, reports and polling do not',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const claim = async () => {
        const ticket = await f.inspect();
        assert(ticket.canProceed);
        assert(f.coordinator.claim('owner', ticket));
        return ticket.materialKey;
      };
      const initial = await claim();
      f.store.put('subagent-task', 'owner', {
        ...f.task,
        turns: 99,
        summary: randomUUID(),
        updatedAt: new Date().toISOString(),
      });
      f.store.put('agent-plan', 'owner', { id: f.goal.sessionId, name: randomUUID() });
      const event = (status: string, jobId = 'real-job') =>
        f.store.put<RunEvent>('event', 'owner', {
          id: randomUUID(),
          runId: f.parent.id,
          seq: 1,
          type: 'generation.progress',
          at: new Date().toISOString(),
          data: { taskId: f.task.id, data: { jobId, status } },
        });
      event('queued');
      event('running');
      assert.equal((await f.inspect()).canProceed, false);
      await writeFile(join(f.project.root, 'index.html'), '<canvas id="game"></canvas>');
      assert.notEqual(
        await claim(),
        initial,
        'the main-owned entry can progress while children are active',
      );
      f.store.put('subagent-task', 'owner', {
        ...f.task,
        id: randomUUID(),
        status: 'reported',
        branchSha256: 'b'.repeat(64),
        changes: [{ path: 'runtime/render.js', before: null, after: 'c'.repeat(64) }],
      });
      await claim();
      event('completed');
      await claim();
      event('completed');
      assert.equal(
        (await f.inspect()).canProceed,
        false,
        'same completed backend event is not new work',
      );
      const runtime = {
        readCoverage: [
          {
            path: 'README.md',
            fileSha256: 'd'.repeat(64),
            totalChars: 20,
            ranges: [[0, 10]],
            archiveRefs: ['actual-ref'],
          },
        ],
      } as unknown as NonNullable<AgentGoal['runtime']>;
      f.updateGoal({ runtime });
      await claim();
      f.updateGoal({
        runtime: {
          ...runtime,
          readCoverage: [{ ...runtime.readCoverage![0], archiveRefs: [randomUUID()] }],
        },
      });
      assert.equal(
        (await f.inspect()).canProceed,
        false,
        'a new archive wrapper for the same bytes is not new coverage',
      );
      f.updateGoal({
        runtime: { ...runtime, readCoverage: [{ ...runtime.readCoverage![0], ranges: [[0, 20]] }] },
      });
      await claim();
      assert.equal((await f.inspect()).canProceed, false);
      assert.equal(
        f.getGoal().evidence.length,
        0,
        'coordination evidence cannot fabricate completion evidence',
      );
    }),
);

test(
  'contract amendment, pause, new Goal and unknown external outcomes never authorize stale tickets or completion',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      const ticket = await f.inspect();
      f.updateGoal({ status: 'paused' });
      assert.equal(f.coordinator.claim('owner', ticket), false);
      f.updateGoal({ status: 'active', contractHash: 'f'.repeat(64) });
      assert.equal(f.coordinator.claim('owner', ticket), false);
      f.updateGoal({ contractHash: f.goal.contractHash });
      const workflow = f.workflow;
      const current = workflow.goal('owner', f.goal.sessionId)!;
      workflow.waitForMedia('owner', current.sessionId, true);
      assert.equal(workflow.goal('owner', current.sessionId)?.status, 'interrupted');
      assert.equal(
        (await f.coordinator.inspect('owner', current, 'main', { pendingExternal: true }))
          .canProceed,
        false,
      );
      assert.equal(workflow.goal('owner', current.sessionId)?.completion, undefined);
      f.store.put('agent-goal', 'owner', { ...f.getGoal(), id: randomUUID(), status: 'active' });
      assert.equal(f.coordinator.claim('owner', ticket), false);
    }),
);

test(
  'known pending external work permits one independent main window, but ordinary settled-child Goals keep existing long-horizon scheduling',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      f.store.put('subagent-task', 'owner', { ...f.task, status: 'merged' });
      assert.equal((await f.inspect()).limited, false);
      const pending = await f.inspect('main', true);
      assert(pending.limited && pending.canProceed);
      assert(f.coordinator.claim('owner', pending));
      assert.equal((await f.inspect('main', true)).canProceed, false);
      assert.equal(
        (await f.inspect()).canProceed,
        true,
        'once dependencies settle, ordinary R2 controls the task',
      );
    }),
);

test(
  'no-ticket dependency probes are bounded, single-flight and force-fresh before model dispatch; late old-contract responses are discarded',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () =>
    fixture(async (f) => {
      let clock = 0,
        calls = 0;
      const probe = new GoalCoordinator({
        store: f.store,
        projects: f.projects,
        executor: f.executor,
        clock: () => clock,
        dependencyProbeMs: 5000,
      });
      let status = 'running';
      const load = async () => {
        calls++;
        return [{ id: 'actual-submission', status }];
      };
      try {
        const results = await Promise.all([
          probe.probeExternal('owner', f.getGoal(), 'main', load),
          probe.probeExternal('owner', f.getGoal(), 'main', load),
        ]);
        assert(results.every((r) => r.valid && r.fresh && !r.uncertain));
        assert.equal(calls, 1);
        status = 'unknown';
        clock = 4999;
        assert.equal(
          (await probe.probeExternal('owner', f.getGoal(), 'main', load)).uncertain,
          false,
        );
        assert.equal(calls, 1, 'no network call on each idle tick');
        clock = 5000;
        assert.equal(
          (await probe.probeExternal('owner', f.getGoal(), 'main', load)).uncertain,
          true,
        );
        assert.equal(calls, 2);
        status = 'running';
        assert.equal(
          (await probe.probeExternal('owner', f.getGoal(), 'main', load, true)).uncertain,
          false,
        );
        assert.equal(calls, 3, 'a model launch bypasses the stale cache');
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const late = probe.probeExternal(
          'owner',
          f.getGoal(),
          'main',
          async () => {
            await held;
            return [{ id: 'old-goal-orphan', status: 'unknown' }];
          },
          true,
        );
        f.updateGoal({ contractHash: 'e'.repeat(64) });
        release();
        assert.equal((await late).valid, false);
        assert.deepEqual(
          (await late).pending,
          [],
          'a late snapshot cannot interrupt the amended Goal',
        );
        let aborted = false;
        const pending = probe.probeExternal(
          'owner',
          f.getGoal(),
          'main',
          (signal) =>
            new Promise((_, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  reject(signal.reason);
                },
                { once: true },
              );
            }),
          true,
        );
        const handled = pending.catch(() => undefined);
        await probe.close();
        await handled;
        assert(aborted, 'shutdown aborts the authenticated GET, not just its local waiter');
      } finally {
        await probe.close();
      }
    }),
);
