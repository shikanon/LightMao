import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run, Project } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';

const darwin = { skip: process.platform !== 'darwin', timeout: 15000 };
function barrier() {
  let enter!: () => void, release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => enter(),
    release: () => release(),
  };
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-child-cancellation-')),
    store = new Store(join(dir, 'local.sqlite')),
    projects = new ProjectService(store, dir),
    executor = new IsolatedExecutor(dir),
    ground = new GroundTruthService(store, dir),
    owner = randomUUID(),
    session = randomUUID();
  assert((await executor.ready()).available, 'real file-worker isolation must initialize');
  const project = await projects.create(owner, {
      name: 'Cancellation scope',
      engine: 'Web',
      description: '',
    }),
    at = new Date().toISOString(),
    parentId = randomUUID();
  const goal: AgentGoal = {
    id: randomUUID(),
    sessionId: session,
    projectId: project.id,
    objective: 'Build independent modules',
    provider: 'demo',
    evidencePolicy: 'artifact',
    status: 'active',
    contractHash: 'a'.repeat(64),
    currentRunId: parentId,
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    evidence: [],
  };
  const parent: Run = {
    id: parentId,
    projectId: project.id,
    sessionId: session,
    goalId: goal.id,
    workMode: 'goal',
    mode: 'demo',
    status: 'running',
    prompt: goal.objective,
    text: '',
    startedAt: at,
  };
  store.put('agent-goal', owner, goal);
  store.put('run', owner, parent);
  const holds = new Map<string, () => void>();
  let childStarts = 0;
  const options = {
    store,
    dataDir: dir,
    projects,
    executor,
    groundTruth: ground,
    runChild: async (ctx: ChildContext) => {
      childStarts++;
      await ctx.assertLive();
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          holds.delete(ctx.task.id);
          reject(Error('private child stopped'));
        };
        holds.set(ctx.task.id, () => {
          holds.delete(ctx.task.id);
          ctx.signal.removeEventListener('abort', abort);
          resolve();
        });
        ctx.signal.addEventListener('abort', abort, { once: true });
        if (ctx.signal.aborted) abort();
      });
      return { summary: 'Private module report still needs host verification', turns: 6 };
    },
  };
  let service = new CollaborationService(options);
  service.setPlan(owner, session, project.id, {
    objective: goal.objective,
    milestones: ['Independent delivery'],
    roles: ['a', 'b', 'c'].map((id) => ({
      id,
      name: id,
      kind: 'implementer',
      writePaths: [id + '.js'],
    })),
  });
  const untilStarted = async (id: string) => {
    const until = Date.now() + 5000;
    while (!holds.has(id) && Date.now() < until) await delay(10);
    assert(
      holds.has(id),
      'real isolated child must reach its held execution: ' +
        service.get(owner, project.id, id).summary,
    );
  };
  return {
    store,
    executor,
    projects,
    owner,
    session,
    project,
    goal,
    parent,
    untilStarted,
    childStarts: () => childStarts,
    get service() {
      return service;
    },
    delegate: (roleId = 'a') =>
      service.delegate(owner, 'unbilled-fixture', session, project.id, parent.id, 'demo', {
        roleId,
        objective: 'Independent module',
        acceptance: 'Actual host verification',
        writePaths: [roleId + '.js'],
      }),
    release: (id: string) => holds.get(id)?.(),
    tool: (name: string, args: unknown, scope: { run?: string; session?: string } = {}) =>
      createCollaborationTools({
        service,
        ground,
        owner,
        project: project.id,
        session: scope.session || session,
        run: scope.run || parent.id,
        token: 'unbilled-fixture',
        mode: 'demo',
      })
        .find((tool) => tool.name === name)!
        .execute(randomUUID(), args, new AbortController().signal),
    restart: () => {
      service = new CollaborationService(options);
    },
    async close() {
      await service.close();
      await ground.close();
      await executor.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

for (const stage of ['contract-check', 'branch-identity'] as const)
  test(
    `cancel during the real ${stage} initialization await cannot revive a task or start its model`,
    darwin,
    async () => {
      const f = await fixture(),
        held = barrier();
      const rawService = f.service as unknown as {
        assertFrozenContract: (...args: any[]) => Promise<void>;
      };
      const originalContract = rawService.assertFrozenContract.bind(f.service),
        originalIdentity = f.projects.identity.bind(f.projects);
      let blocked = false;
      if (stage === 'contract-check')
        rawService.assertFrozenContract = async (...args) => {
          await originalContract(...args);
          if (!blocked) {
            blocked = true;
            held.enter();
            await held.released;
          }
        };
      else
        f.projects.identity = async (root) => {
          const result = await originalIdentity(root);
          if (!blocked && root.includes('/collaboration/')) {
            blocked = true;
            held.enter();
            await held.released;
          }
          return result;
        };
      try {
        const task = await f.delegate();
        await held.entered;
        assert.equal(f.service.get(f.owner, f.project.id, task.id).status, 'queued');
        const cancelling = f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'user',
          code: 'USER_CANCELLED',
        });
        const stopped = structuredClone(f.service.get(f.owner, f.project.id, task.id)),
          proof = structuredClone(f.store.get('subagent-cancellation', task.id, f.owner));
        assert.equal(stopped.status, 'cancelled');
        held.release();
        await cancelling;
        assert.deepEqual(
          f.service.get(f.owner, f.project.id, task.id),
          stopped,
          'late initialization must not change status, fields, metadata or updatedAt',
        );
        assert.deepEqual(f.store.get('subagent-cancellation', task.id, f.owner), proof);
        assert.equal(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.origin,
          'user',
        );
        assert.equal(
          f.store.get('project', task.id, f.owner),
          undefined,
          'cancelled initialization cannot register a new branch after its await',
        );
        assert.equal(f.store.get('subagent-transcript', task.id, f.owner), undefined);
        assert.equal(
          f.childStarts(),
          0,
          'cancelled initialization must not invoke the child/model host callback',
        );
        assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
        await assert.rejects(f.service.verify(f.owner, f.project.id, f.parent.id, task.id));
        await assert.rejects(
          f.service.merge(
            f.owner,
            f.project.id,
            f.parent.id,
            task.id,
            new AbortController().signal,
          ),
        );
        await assert.rejects(access(join(f.project.root, 'a.js')));
      } finally {
        held.release();
        rawService.assertFrozenContract = originalContract;
        f.projects.identity = originalIdentity;
        await f.close();
      }
    },
  );

for (const stage of ['verify', 'merge-preflight'] as const)
  test(
    `a task cancelled during ${stage} cannot be accepted later or write its private delivery into the main project`,
    darwin,
    async () => {
      const f = await fixture(),
        held = barrier(),
        original = f.executor.file.bind(f.executor);
      try {
        const task = await f.delegate();
        await f.untilStarted(task.id);
        const branch = f.store.get<Project>('project', task.id, f.owner)!;
        await f.executor.file(branch.root, true, 'write_file', {
          path: 'a.js',
          content: 'private delivery must not be applied after cancellation',
        });
        f.release(task.id);
        const reported = await f.service.wait(f.owner, f.project.id, task.id, 25);
        assert.equal(reported.status, 'reported');
        assert.equal(reported.changes.length, 1);
        if (stage === 'merge-preflight')
          await f.service.verify(f.owner, f.project.id, f.parent.id, task.id);
        let blocked = false;
        f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
          const result = await original(...args);
          if (
            !blocked &&
            args[2] === 'fingerprint_project' &&
            args[0] === (stage === 'verify' ? f.project.root : branch.root)
          ) {
            blocked = true;
            held.enter();
            await held.released;
          }
          return result;
        }) as IsolatedExecutor['file'];
        const operation =
          stage === 'verify'
            ? f.service.verify(f.owner, f.project.id, f.parent.id, task.id)
            : f.service.merge(
                f.owner,
                f.project.id,
                f.parent.id,
                task.id,
                new AbortController().signal,
              );
        const settled = operation.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await held.entered;
        await f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'user',
          code: 'USER_CANCELLED',
        });
        const stopped = structuredClone(f.service.get(f.owner, f.project.id, task.id));
        held.release();
        assert(
          Object.hasOwn(await settled, 'error'),
          'cancelled verify/merge must reject rather than return accepted evidence',
        );
        assert.deepEqual(f.service.get(f.owner, f.project.id, task.id), stopped);
        assert.equal(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.origin,
          'user',
        );
        await assert.rejects(
          access(join(f.project.root, 'a.js')),
          'no main file may be created after user cancellation',
        );
        assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
      } finally {
        held.release();
        f.executor.file = original;
        await f.close();
      }
    },
  );

test(
  'a real user cancellation fences the isolated worker, retains the first immutable metadata, and cannot be relabelled by later host/unknown cleanup',
  darwin,
  async () => {
    const f = await fixture();
    try {
      const task = await f.delegate();
      await f.untilStarted(task.id);
      const goalBefore = structuredClone(f.store.get('agent-goal', f.goal.id, f.owner));
      const cancelled = await f.service.cancel(f.owner, f.project.id, task.id, {
        origin: 'user',
        code: 'USER_CANCELLED',
        reason: '用户明确停止此角色',
      });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.cancellation?.origin, 'user');
      assert.equal(cancelled.cancellation?.code, 'USER_CANCELLED');
      assert.equal(cancelled.cancellation?.sourceRunId, undefined);
      assert(!Number.isNaN(Date.parse(cancelled.cancellation!.at)));
      assert.deepEqual(
        f.service.verifiedCancellation(f.owner, f.project.id, task.id),
        cancelled.cancellation,
      );
      assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
      const original = structuredClone(f.service.get(f.owner, f.project.id, task.id)),
        record = structuredClone(f.store.get<any>('subagent-cancellation', task.id, f.owner)!);
      const { sha256, ...unsigned } = record;
      assert.equal(sha256, createHash('sha256').update(JSON.stringify(unsigned)).digest('hex'));
      await f.service.cancel(f.owner, f.project.id, task.id, {
        origin: 'host',
        code: 'SESSION_STOPPED',
      });
      await f.service.cancel(f.owner, f.project.id, task.id);
      assert.deepEqual(f.service.get(f.owner, f.project.id, task.id), original);
      assert.deepEqual(f.store.get('subagent-cancellation', task.id, f.owner), record);
      assert.deepEqual(f.store.get('agent-goal', f.goal.id, f.owner), goalBefore);
      assert.throws(
        () =>
          f.store.put('subagent-cancellation', f.owner, {
            ...record,
            cancellation: { ...record.cancellation, origin: 'host' },
          }),
        /immutable/,
      );
      assert.throws(() => f.store.remove('subagent-cancellation', task.id, f.owner), /immutable/);
      await assert.rejects(
        f.service.cancel('foreign-owner', f.project.id, task.id, { origin: 'user' }),
        /不属于/,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'model cancellation cannot forge actor/time/run metadata or cross chat/Goal/contract boundaries and always records its actual current main Run',
  darwin,
  async () => {
    const f = await fixture();
    try {
      const task = await f.delegate();
      await f.untilStarted(task.id);
      for (const extra of [
        { origin: 'user' },
        { sourceRunId: 'guessed' },
        { at: new Date().toISOString() },
        { cancellation: { origin: 'host' } },
      ]) {
        const result = await f.tool('cancel_subagent', { taskId: task.id, ...extra });
        assert.equal((result.details as any).failed, true);
      }
      assert.equal(
        (await f.tool('cancel_subagent', { taskId: task.id }, { session: 'foreign-chat' })).details
          ?.failed,
        true,
      );
      const rogue = { ...f.parent, id: randomUUID() };
      f.store.put('run', f.owner, rogue);
      assert.equal(
        (await f.tool('cancel_subagent', { taskId: task.id }, { run: rogue.id })).details?.failed,
        true,
        'another running Run is not the current Main even in the same Goal',
      );
      f.store.put('agent-goal', f.owner, { ...f.goal, contractHash: 'b'.repeat(64) });
      assert.equal((await f.tool('cancel_subagent', { taskId: task.id })).details?.failed, true);
      f.store.put('agent-goal', f.owner, f.goal);
      assert.equal(f.service.get(f.owner, f.project.id, task.id).status, 'running');
      assert.equal(f.service.get(f.owner, f.project.id, task.id).cancellation, undefined);
      assert.equal(
        f.service.leases.list(f.owner, f.project.id).length,
        1,
        'rejected spoofing must not release the worker lease',
      );
      const result = await f.tool('cancel_subagent', { taskId: task.id });
      assert.notEqual((result.details as any).failed, true);
      const body = JSON.parse((result.content[0] as { text: string }).text);
      assert.deepEqual(body.cancellation, {
        origin: 'agent',
        at: body.cancellation.at,
        code: 'AGENT_CANCELLED_SUBAGENT',
        sourceRunId: f.parent.id,
      });
      assert.deepEqual(
        f.service.verifiedCancellation(f.owner, f.project.id, task.id),
        body.cancellation,
      );
      await assert.rejects(
        f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'host',
          sourceRunId: randomUUID(),
        }),
        /撤销来源/,
      );
      assert.equal(f.service.get(f.owner, f.project.id, task.id).cancellation?.origin, 'agent');
    } finally {
      await f.close();
    }
  },
);

test(
  'unlabelled current cancellations remain unknown, legacy cancelled rows stay unguessed, and forged inline metadata has no verified host proof',
  darwin,
  async () => {
    const f = await fixture();
    try {
      const task = await f.delegate();
      await f.untilStarted(task.id);
      f.release(task.id);
      const reported = await f.service.wait(f.owner, f.project.id, task.id, 25);
      assert.equal(reported.status, 'reported');
      const legacy = {
        ...f.service.get(f.owner, f.project.id, task.id),
        id: randomUUID(),
        status: 'cancelled' as const,
      };
      f.store.put('subagent-task', f.owner, legacy);
      assert.equal(
        (
          await f.service.cancel(f.owner, f.project.id, legacy.id, {
            origin: 'host',
            code: 'SESSION_STOPPED',
          })
        ).cancellation,
        undefined,
      );
      assert.equal(f.service.verifiedCancellation(f.owner, f.project.id, legacy.id), undefined);
      assert.equal(f.store.get('subagent-cancellation', legacy.id, f.owner), undefined);
      const forged = {
        ...legacy,
        id: randomUUID(),
        cancellation: { origin: 'host' as const, at: new Date().toISOString() },
      };
      f.store.put('subagent-task', f.owner, forged);
      assert.equal(f.service.verifiedCancellation(f.owner, f.project.id, forged.id), undefined);
      await f.service.cancel(f.owner, f.project.id, legacy.id, {
        origin: 'user',
        code: 'USER_CANCELLED',
      });
      assert.equal(
        f.service.get(f.owner, f.project.id, legacy.id).cancellation,
        undefined,
        'a new user stop does not guess the original legacy actor',
      );
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, legacy.id)?.origin,
        'user',
        'a new explicit user action vetoes continuation even for a legacy task',
      );
      const cancelled = await f.service.cancel(f.owner, f.project.id, task.id);
      assert.equal(cancelled.cancellation?.origin, 'unknown');
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.origin,
        'unknown',
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'user session shutdown cancels two real workers and their queued sibling without losing user provenance or owner isolation',
  darwin,
  async () => {
    const f = await fixture();
    try {
      const tasks: SubAgentTask[] = [];
      for (const id of ['a', 'b', 'c']) tasks.push(await f.delegate(id));
      await Promise.all(tasks.slice(0, 2).map((task) => f.untilStarted(task.id)));
      assert.equal(f.service.get(f.owner, f.project.id, tasks[2].id).status, 'queued');
      await f.service.cancelSession('foreign-owner', f.session);
      assert.equal(f.service.get(f.owner, f.project.id, tasks[0].id).status, 'running');
      await f.service.cancelSession(f.owner, f.session, {
        origin: 'user',
        code: 'USER_PAUSED_GOAL',
        reason: '用户暂停整个目标',
      });

      for (const task of tasks) {
        assert.equal(f.service.get(f.owner, f.project.id, task.id).status, 'cancelled');
        assert.equal(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.origin,
          'user',
        );
        assert.equal(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.code,
          'USER_PAUSED_GOAL',
        );
      }
      assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
      await f.service.cancelParent(f.parent.id);
      assert(
        tasks.every(
          (task) =>
            f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.origin === 'user',
        ),
      );
    } finally {
      await f.close();
    }
  },
);

for (const earlier of ['host-interrupted', 'agent-cancelled'] as const)
  test(
    `a later explicit user stop vetoes ${earlier} continuation without overwriting first cancellation evidence`,
    darwin,
    async () => {
      const f = await fixture();
      try {
        const task = await f.delegate();
        await f.untilStarted(task.id);
        if (earlier === 'host-interrupted') await f.service.close();
        else
          assert.notEqual(
            (await f.tool('cancel_subagent', { taskId: task.id })).details?.failed,
            true,
          );
        const first = structuredClone(f.service.get(f.owner, f.project.id, task.id).cancellation),
          firstRecord = structuredClone(f.store.get('subagent-cancellation', task.id, f.owner));
        assert.equal(first?.origin, earlier === 'host-interrupted' ? 'host' : 'agent');
        const stopped = await f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'user',
          code: 'USER_CANCELLED',
          reason: '用户明确不再需要此角色',
        });
        assert.equal(stopped.status, 'cancelled');
        assert.deepEqual(stopped.cancellation, first);
        assert.deepEqual(f.store.get('subagent-cancellation', task.id, f.owner), firstRecord);
        assert.equal(stopped.userStop?.origin, 'user');
        assert.deepEqual(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id),
          stopped.userStop,
        );
        const veto = structuredClone(f.store.get<any>('subagent-user-stop', task.id, f.owner)!);
        await f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'host',
          code: 'SESSION_STOPPED',
        });
        await f.service.cancel(f.owner, f.project.id, task.id, {
          origin: 'user',
          code: 'USER_CANCELLED',
        });
        assert.deepEqual(f.store.get('subagent-user-stop', task.id, f.owner), veto);
        assert.throws(
          () =>
            f.store.put('subagent-user-stop', f.owner, {
              ...veto,
              cancellation: { ...veto.cancellation, origin: 'host' },
            }),
          /immutable/,
        );
        assert.throws(() => f.store.remove('subagent-user-stop', task.id, f.owner), /immutable/);
        f.store.put('subagent-task', f.owner, {
          ...f.service.get(f.owner, f.project.id, task.id),
          userStop: { ...stopped.userStop!, at: 'invalid' },
        });
        assert.equal(
          f.service.verifiedCancellation(f.owner, f.project.id, task.id),
          undefined,
          'corrupt veto cannot fall back to an earlier host/agent proof',
        );
      } finally {
        await f.close();
      }
    },
  );

test(
  'service restart and close author host interruption metadata without automatically replaying queued or running children',
  darwin,
  async () => {
    const f = await fixture();
    try {
      const task = await f.delegate();
      await f.untilStarted(task.id);
      await f.service.close();
      assert.equal(f.service.get(f.owner, f.project.id, task.id).status, 'interrupted');
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.code,
        'SERVICE_SHUTDOWN',
      );
      const interrupted = f.service.get(f.owner, f.project.id, task.id),
        staleQueue = {
          ...interrupted,
          id: randomUUID(),
          status: 'queued' as const,
          cancellation: undefined,
          leases: [],
        };
      f.store.put('subagent-task', f.owner, staleQueue);
      f.restart();
      assert.equal(f.service.get(f.owner, f.project.id, staleQueue.id).status, 'interrupted');
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, staleQueue.id)?.origin,
        'host',
      );
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, staleQueue.id)?.code,
        'SERVICE_RESTART',
      );
      assert.equal(
        f.service.verifiedCancellation(f.owner, f.project.id, task.id)?.code,
        'SERVICE_SHUTDOWN',
      );
    } finally {
      await f.close();
    }
  },
);
