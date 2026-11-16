import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { SUBAGENT_ATTEMPT_KIND } from '../apps/agent/subagent-recovery.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const darwin = { skip: process.platform !== 'darwin', timeout: 20000 };
const path = 'module.js';
const before = 'export const value = "original";\n';
const after = 'export const value = "private child delivery";\n';
const contractPath = 'docs/game-contract.json';

function barrier() {
  let entered!: () => void, release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      entered = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => entered(),
    release: () => release(),
  };
}

async function fixture(
  t: TestContext,
  options: { proof?: 'approve' | 'deny' | 'absent'; monitor?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-parent-adoption-'));
  const owner = 'owner',
    session = 'session';
  const store = new Store(join(dir, 'test.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  let service: CollaborationService | undefined;
  t.after(async () => {
    await service?.close();
    await groundTruth.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available, 'Use the real isolated filesystem worker');
  const project = await projects.create(owner, {
    name: 'Explicit parent adoption',
    engine: 'Web',
    description: '',
  });
  await writeFile(join(project.root, path), before);
  await mkdir(join(project.root, 'docs'));
  const contract = JSON.stringify({
    objective: 'Implement the delegated module; Main verifies and integrates.',
  });
  await writeFile(join(project.root, contractPath), contract);
  const at = new Date().toISOString();
  const goal: AgentGoal = {
    id: 'goal',
    projectId: project.id,
    sessionId: session,
    objective: 'Implement the authorized existing module',
    provider: 'demo',
    evidencePolicy: 'artifact',
    status: 'active',
    contractHash: hash('original user contract'),
    currentRunId: 'old-main',
    maxRounds: 12,
    rounds: 1,
    noProgressRounds: 0,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    evidence: [],
  };
  const parent: Run = {
    id: 'old-main',
    projectId: project.id,
    sessionId: session,
    goalId: goal.id,
    mode: 'demo',
    workMode: 'goal',
    status: 'running',
    startedAt: at,
    prompt: goal.objective,
    text: '',
  };
  store.put('agent-goal', owner, goal);
  store.put('run', owner, parent);
  const proofCalls: { owner: string; taskId: string; parentId: string; verifierId: string }[] = [];
  const reports: { runId: string; kind: string; data: unknown }[] = [];
  let childCalls = 0,
    workerPermitCalls = 0;
  service = new CollaborationService({
    store,
    dataDir: dir,
    executor,
    projects,
    groundTruth,
    // A worker continuation grant must never stand in for explicit adoption.
    canContinueGoalParent: () => {
      workerPermitCalls++;
      return true;
    },
    ...(options.proof === 'absent'
      ? {}
      : {
          canAdoptGoalParent: (actor: string, task: SubAgentTask, old: Run, verifier: Run) => {
            assert.equal(actor, owner);
            assert.equal(task.projectId, project.id);
            assert.equal(task.sessionId, session);
            assert.equal(task.goalBinding?.goalId, goal.id);
            assert.equal(task.goalBinding?.contractHash, goal.contractHash);
            assert.equal(old.id, parent.id);
            assert(['failed', 'interrupted', 'cancelled'].includes(old.status));
            assert.equal(verifier.status, 'running');
            assert.equal(verifier.goalId, goal.id);
            proofCalls.push({
              owner: actor,
              taskId: task.id,
              parentId: old.id,
              verifierId: verifier.id,
            });
            // This is the host-policy seam. Workflow/canonical provenance is tested
            // by its owner; no model field can supply this callback or its decision.
            return options.proof !== 'deny';
          },
        }),
    report: (runId, _owner, kind, data) => {
      reports.push({ runId, kind, data });
    },
    runChild: async (ctx) => {
      childCalls++;
      await ctx.assertLive();
      await executor.file(
        ctx.project.root,
        true,
        'write_file',
        { path, content: after },
        ctx.signal,
      );
      await ctx.assertLive();
      return {
        summary: 'Private module ready for current Main verification; no acceptance claim.',
        turns: 3,
      };
    },
  });
  const collaboration = service;
  collaboration.setPlan(owner, session, project.id, {
    objective: goal.objective,
    milestones: ['Verify the actual private source'],
    roles: [
      {
        id: 'builder',
        name: 'Builder',
        kind: 'implementer',
        writePaths: [path],
        capabilities: ['project'],
      },
    ],
  });
  // Use a real frozen host baseline, rather than injecting a reported Task or
  // weakening the contract guard to make adoption pass.
  const orchestrationId = hash('host baseline ' + project.id);
  const baselineRoot = join(dir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true, force: false, errorOnExist: true });
  const baseline = await executor.file<EngineSnapshot>(
    baselineRoot,
    false,
    'fingerprint_project',
    {},
  );
  const monitor = options.monitor
    ? groundTruth.register(owner, project.id, {
        name: 'Owned protected source',
        pageUrl: 'http://127.0.0.1:9/',
        healthUrl: 'http://127.0.0.1:9/health',
        checks: [{ path: 'healthy', op: 'equals', value: true }],
        protectedPaths: [path],
      })
    : undefined;
  const task = await collaboration.delegate(
    owner,
    'no-model-fixture',
    session,
    project.id,
    parent.id,
    'demo',
    {
      roleId: 'builder',
      objective: 'Implement only the delegated private module',
      acceptance: 'Current source and all guards must pass before Main can merge',
      writePaths: [path],
      checkpointEveryTurns: 4,
      ...(monitor ? { monitorSourceId: monitor.id } : {}),
    },
    'real-delegation-call',
    {
      orchestrationId,
      baselineRoot,
      sourceBinding: {
        contractPath,
        contractSha256: hash(contract),
        sourceSha256: baseline.sha256,
      },
    },
  );
  const reported = await collaboration.wait(owner, project.id, task.id, 10);
  assert.equal(reported.status, 'reported', reported.summary);
  assert.equal(reported.changes.length, 1);
  assert.equal(reported.changes[0].path, path);
  assert.equal(await readFile(join(project.root, path), 'utf8'), before);
  const branch = projects.get(task.id, owner);
  assert.equal(await readFile(join(branch.root, path), 'utf8'), after);
  const raw = (kind: string, id: string) => {
    const row = store.db
      .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
      .get(kind, id, owner);
    assert(row && typeof row.data === 'string');
    return row.data;
  };
  const activate = (status: Run['status'] = 'failed', patch: Partial<Run> = {}) => {
    store.put('run', owner, {
      ...parent,
      status,
      endedAt: new Date().toISOString(),
      error: 'Original Main terminal receipt remains unchanged',
    });
    const verifier: Run = { ...parent, id: 'current-main', status: 'running', ...patch };
    store.put('run', owner, verifier);
    store.put('agent-goal', owner, {
      ...goal,
      currentRunId: verifier.id,
      lastRunId: parent.id,
      revision: 2,
    });
    return verifier;
  };
  return {
    owner,
    session,
    store,
    executor,
    projects,
    project,
    groundTruth,
    collaboration,
    task,
    reported,
    goal,
    parent,
    branch,
    raw,
    activate,
    proofCalls,
    reports,
    childCalls: () => childCalls,
    workerPermitCalls: () => workerPermitCalls,
  };
}

for (const [parentStatus, previouslyVerified] of [
  ['failed', false],
  ['cancelled', true],
  ['interrupted', false],
] as const)
  test(
    `an explicit current Main adopts a ${previouslyVerified ? 'verified' : 'reported'} delivery from its ${parentStatus} parent only after real verification, then merges exact bytes`,
    darwin,
    async (t) => {
      const f = await fixture(t);
      if (previouslyVerified)
        await f.collaboration.verify(f.owner, f.project.id, f.parent.id, f.task.id);
      const verifier = f.activate(parentStatus);
      const originalParent = f.raw('run', f.parent.id);
      const originalTask = f.collaboration.get(f.owner, f.project.id, f.task.id);
      assert(originalTask.runtimeAttempt);
      const attempt = structuredClone(originalTask.runtimeAttempt);
      const originalAttempt = f.raw(SUBAGENT_ATTEMPT_KIND, attempt.id);
      const originalBase = f.raw('subagent-base', f.task.id);
      await assert.rejects(
        f.collaboration.merge(
          f.owner,
          f.project.id,
          verifier.id,
          f.task.id,
          new AbortController().signal,
        ),
        /先由主 Agent/,
      );
      const verified = await f.collaboration.verify(f.owner, f.project.id, verifier.id, f.task.id);
      assert.equal(verified.status, 'verified');
      assert.equal(verified.activeParentRunId, verifier.id);
      assert.equal(verified.verifiedRunId, verifier.id);
      assert.equal(verified.parentRunId, f.parent.id);
      assert.deepEqual(verified.runtimeAttempt, attempt);
      assert.equal(
        await readFile(join(f.project.root, path), 'utf8'),
        before,
        'verification does not apply code',
      );
      await assert.rejects(
        f.collaboration.merge(
          f.owner,
          f.project.id,
          'other-main',
          f.task.id,
          new AbortController().signal,
        ),
        /先由主 Agent/,
      );
      const merged = await f.collaboration.merge(
        f.owner,
        f.project.id,
        verifier.id,
        f.task.id,
        new AbortController().signal,
      );
      assert.equal(merged.status, 'merged');
      assert.equal(await readFile(join(f.project.root, path), 'utf8'), after);
      assert.equal(f.raw('run', f.parent.id), originalParent);
      assert.equal(f.raw(SUBAGENT_ATTEMPT_KIND, attempt.id), originalAttempt);
      assert.equal(f.raw('subagent-base', f.task.id), originalBase);
      assert.equal(f.childCalls(), 1, 'adoption never starts or replays a worker');
      assert.equal(f.collaboration.leases.list(f.owner, f.project.id).length, 0);
      const receipt = f.reports.filter((event) => event.kind === 'subagent.parent_adopted');
      assert.equal(receipt.length, 1);
      assert.equal(receipt[0].runId, verifier.id);
      assert.deepEqual(receipt[0].data, {
        taskId: f.task.id,
        originalParentRunId: f.parent.id,
        activeParentRunId: verifier.id,
        goalBinding: f.task.goalBinding,
        filesApplied: false,
        qualityAccepted: false,
      });
    },
  );

for (const condition of [
  'absent-proof',
  'denied-proof',
  'foreign-goal',
  'foreign-project',
  'foreign-session',
  'not-current',
  'not-running',
] as const)
  test(
    `explicit adoption refuses ${condition}; an unrelated worker permit cannot authorize verification or merge`,
    darwin,
    async (t) => {
      const f = await fixture(t, {
        proof:
          condition === 'absent-proof'
            ? 'absent'
            : condition === 'denied-proof'
              ? 'deny'
              : 'approve',
      });
      const verifier = f.activate('failed', {
        ...(condition === 'foreign-goal' ? { goalId: 'foreign-goal' } : {}),
        ...(condition === 'foreign-project' ? { projectId: 'foreign-project' } : {}),
        ...(condition === 'foreign-session' ? { sessionId: 'foreign-session' } : {}),
        ...(condition === 'not-running' ? { status: 'completed' } : {}),
      });
      if (condition === 'not-current')
        f.store.put('agent-goal', f.owner, { ...f.goal, currentRunId: 'a-different-current-main' });
      const originalParent = f.raw('run', f.parent.id);
      await assert.rejects(
        f.collaboration.verify(f.owner, f.project.id, verifier.id, f.task.id),
        /契约已失效|当前活动主 Agent/,
      );
      const task = f.collaboration.get(f.owner, f.project.id, f.task.id);
      assert.equal(task.activeParentRunId, f.parent.id);
      assert.equal(task.verifiedRunId, undefined);
      assert.equal(f.workerPermitCalls(), 0);
      assert.equal(f.reports.filter((event) => event.kind === 'subagent.parent_adopted').length, 0);
      await assert.rejects(
        f.collaboration.merge(
          f.owner,
          f.project.id,
          verifier.id,
          f.task.id,
          new AbortController().signal,
        ),
      );
      assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
      assert.equal(f.raw('run', f.parent.id), originalParent);
      assert.equal(f.childCalls(), 1);
    },
  );

for (const change of ['user-cancel', 'task-metadata', 'runtime-attempt'] as const)
  test(
    `the full Task CAS refuses ${change} during native verification and preserves the concurrent row byte for byte`,
    darwin,
    async (t) => {
      const f = await fixture(t),
        verifier = f.activate();
      const held = barrier(),
        originalFile = f.executor.file.bind(f.executor);
      let blocked = false;
      f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
        const result = await originalFile(...args);
        if (!blocked && args[0] === f.project.root && args[2] === 'fingerprint_project') {
          blocked = true;
          held.enter();
          await held.released;
        }
        return result;
      }) as IsolatedExecutor['file'];
      try {
        const operation = f.collaboration.verify(f.owner, f.project.id, verifier.id, f.task.id);
        const settled = operation.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await held.entered;
        if (change === 'user-cancel')
          await f.collaboration.cancel(f.owner, f.project.id, f.task.id, {
            origin: 'user',
            code: 'USER_CANCELLED',
          });
        else {
          const current = f.collaboration.get(f.owner, f.project.id, f.task.id);
          assert(current.runtimeAttempt);
          f.store.put('subagent-task', f.owner, {
            ...current,
            ...(change === 'task-metadata'
              ? { summary: 'New concurrent task metadata must survive' }
              : {
                  runtimeAttempt: {
                    ...current.runtimeAttempt,
                    id: randomUUID(),
                    number: current.runtimeAttempt.number + 1,
                  },
                }),
          });
        }
        const concurrent = f.raw('subagent-task', f.task.id);
        held.release();
        const result = await settled;
        assert(
          Object.hasOwn(result, 'error'),
          'A changed Task must not be adopted from a stale snapshot',
        );
        assert.equal(f.raw('subagent-task', f.task.id), concurrent);
        assert.equal(
          f.collaboration.get(f.owner, f.project.id, f.task.id).activeParentRunId,
          f.parent.id,
        );
        assert.equal(
          f.reports.filter((event) => event.kind === 'subagent.parent_adopted').length,
          0,
        );
        assert.equal(await readFile(join(f.project.root, path), 'utf8'), before);
        assert.equal(await readFile(join(f.branch.root, path), 'utf8'), after);
      } finally {
        held.release();
        f.executor.file = originalFile;
      }
    },
  );

for (const guard of ['frozen-contract', 'ground-truth', 'current-source'] as const)
  test(
    `host parent proof cannot adopt before the original ${guard} guard succeeds`,
    darwin,
    async (t) => {
      const f = await fixture(t, { monitor: guard === 'ground-truth' });
      const verifier = f.activate();
      if (guard === 'frozen-contract')
        await writeFile(join(f.project.root, contractPath), 'A different frozen contract');
      if (guard === 'current-source')
        await writeFile(join(f.project.root, path), 'independent external source');
      const originalParent = f.raw('run', f.parent.id);
      const mainBytes = await readFile(join(f.project.root, path), 'utf8');
      await assert.rejects(
        f.collaboration.verify(f.owner, f.project.id, verifier.id, f.task.id),
        guard === 'ground-truth' ? /监控截图/ : guard === 'frozen-contract' ? /契约已失效/ : /版本/,
      );
      const task = f.collaboration.get(f.owner, f.project.id, f.task.id);
      assert.equal(task.activeParentRunId, f.parent.id);
      assert.equal(task.verifiedRunId, undefined);
      assert.notEqual(task.status, 'verified');
      assert.equal(f.reports.filter((event) => event.kind === 'subagent.parent_adopted').length, 0);
      assert.equal(await readFile(join(f.project.root, path), 'utf8'), mainBytes);
      assert.equal(f.raw('run', f.parent.id), originalParent);
      assert(
        f.proofCalls.length > 0,
        'The host proof is present, so the independent guard must remain decisive',
      );
    },
  );
