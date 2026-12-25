import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { SubagentMemoryData } from '../packages/shared/subagent-memory.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { captureEngineSnapshot } from '../apps/agent/engine-files.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { SubagentProgressTracker } from '../apps/agent/collaboration-policy.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { bindSubagentMemory } from '../apps/agent/subagent-memory.ts';
import { SUBAGENT_ATTEMPT_KIND, SUBAGENT_STOP_KIND, recoveryDigest, subagentExecutionRuns } from '../apps/agent/subagent-recovery.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import type { SharedLease } from '../packages/shared/collaboration.ts';

const native = { skip: process.platform !== 'darwin', timeout: 45000 };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const file = 'modules/gameplay.js';
const initial = 'export const state = "main-original";\n';
const privateCode = 'export const state = "private-original-attempt";\n';
const marker = 'ORIGINAL_CHILD_TRANSCRIPT_NOT_A_NEW_DELEGATION';
const contractText = JSON.stringify({ version: 1, module: file });
function semantic(): SubagentMemoryData {
  return {
    facts: [
      {
        id: 'receipt',
        text: 'Reuse the original completed media receipt; no new submission.',
        refs: [
          { kind: 'job', id: 'original-completed-job', sha256: sha('unbilled fixture receipt') },
        ],
      },
    ],
    unknowns: [
      { id: 'main-acceptance', text: 'The Main has not accepted or merged this private module.' },
    ],
    attempts: [
      {
        id: 'original-method',
        hypothesis: 'Keep the original module and inspect its next part.',
        outcome: 'in_progress',
      },
    ],
    next: [{ action: 'Continue this same private task without replaying an old tool request.' }],
    externalTasks: [
      {
        kind: 'generation',
        requestId: 'original-request',
        jobId: 'original-completed-job',
        assetIds: ['original-asset'],
        status: 'completed',
      },
    ],
    assetHandoffs: [
      {
        id: 'original-icon',
        jobId: 'original-completed-job',
        assetId: 'original-asset',
        stage: 'generated',
      },
    ],
  };
}
function transcript(): AgentMessage[] {
  return [
    { role: 'user', content: 'Continue this independent implementation task.', timestamp: 1 },
    {
      role: 'assistant',
      content: [{ type: 'text', text: marker }],
      api: 'openai-completions',
      provider: 'fixture',
      model: 'unbilled',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    },
  ];
}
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

async function fixture(t: TestContext, finishOnResume = false) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-subagent-recovery-'));
  const db = join(dir, 'local.sqlite'),
    owner = randomUUID(),
    session = randomUUID();
  let store = new Store(db),
    projects = new ProjectService(store, dir),
    executor = new IsolatedExecutor(dir),
    ground = new GroundTruthService(store, dir);
  let service: CollaborationService;
  const contexts: ChildContext[] = [];
  let onRecovery: (() => Promise<{ canResume: boolean; reason?: string }>) | undefined;
  const reports: { type: string; data: unknown }[] = [];
  const createService = () =>
    new CollaborationService({
      store,
      dataDir: dir,
      projects,
      executor,
      groundTruth: ground,
      reconcileRecovery: async () => (onRecovery ? onRecovery() : { canResume: true }),
      report: (_parent, _owner, type, data) => {
        reports.push({ type, data });
      },
      runChild: async (ctx) => {
        await ctx.assertLive();
        if (!ctx.restored) {
          await executor.file(
            ctx.project.root,
            true,
            'write_file',
            { path: file, content: privateCode },
            ctx.signal,
          );
          await ctx.saveTranscript(transcript(), 9, 'request_boundary');
          await ctx.updateMemory(ctx.memoryContext().revision, semantic(), ctx.signal);
        }
        contexts.push(ctx);
        if (ctx.restored && finishOnResume) return { summary: 'Resumed private source is ready for Main review.', turns: ctx.task.turns };
        await new Promise<void>((_resolve, reject) => {
          const aborted = () => reject(Error('fixture worker held until real host interruption'));
          ctx.signal.addEventListener('abort', aborted, { once: true });
          if (ctx.signal.aborted) aborted();
        });
        return { summary: 'Unreachable held fixture, not accepted.', turns: ctx.task.turns };
      },
    });
  t.after(async () => {
    await service?.close();
    await ground.close();
    await executor.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert((await executor.ready()).available, 'real isolated file worker is required');
  const project = await projects.create(owner, {
    name: 'Private recovery fixture',
    description: '',
    engine: 'Web',
  });
  await mkdir(join(project.root, 'modules'));
  await mkdir(join(project.root, 'docs'));
  await writeFile(join(project.root, file), initial);
  await writeFile(join(project.root, 'docs/game-contract.json'), contractText);
  const parentId = randomUUID(),
    at = new Date().toISOString();
  const goal: AgentGoal = {
    id: randomUUID(),
    sessionId: session,
    projectId: project.id,
    objective: 'Continue an independent source module under the same Goal.',
    provider: 'demo',
    evidencePolicy: 'artifact',
    status: 'active',
    contractHash: sha('original canonical Goal'),
    currentRunId: parentId,
    rounds: 1,
    maxRounds: 12,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: at,
    updatedAt: at,
  };
  const parent: Run = {
    id: parentId,
    sessionId: session,
    projectId: project.id,
    goalId: goal.id,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: goal.objective,
    text: '',
    startedAt: at,
  };
  store.put('agent-goal', owner, goal);
  store.put('run', owner, parent);
  service = createService();
  service.setPlan(owner, session, project.id, {
    objective: goal.objective,
    milestones: ['Continue private implementation'],
    roles: [
      {
        id: 'gameplay',
        name: 'Gameplay',
        kind: 'implementer',
        capabilities: ['project'],
        writePaths: ['modules/'],
        responsibility: 'Source-only independent module.',
      },
    ],
  });
  const orchestrationId = sha(randomUUID());
  const baselineRoot = join(
    dir,
    'collaboration-baselines',
    encodeURIComponent(owner),
    orchestrationId,
    'project',
  );
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  const base = await captureEngineSnapshot(
    executor,
    project.root,
    baselineRoot,
    20000,
    new AbortController().signal,
    'web',
  );
  const delegated = await service.delegate(
    owner,
    'unbilled-fixture',
    session,
    project.id,
    parent.id,
    'demo',
    {
      roleId: 'gameplay',
      objective: 'Continue the original private module.',
      acceptance: 'Real Main verification before merge.',
      writePaths: ['modules/'],
      checkpointEveryTurns: 4,
    },
    undefined,
    {
      orchestrationId,
      baselineRoot,
      sourceBinding: {
        contractPath: 'docs/game-contract.json',
        contractSha256: sha(contractText),
        sourceSha256: base.sha256,
      },
    },
  );
  const waitForContext = async (count: number) => {
    const deadline = Date.now() + 10000;
    while (contexts.length < count && Date.now() < deadline) {
      const current = service.get(owner, project.id, delegated.id);
      assert(!['interrupted', 'cancelled', 'stale'].includes(current.status), current.summary);
      await delay(10);
    }
    assert.equal(contexts.length, count, service.get(owner, project.id, delegated.id).summary);
    return contexts[count - 1];
  };
  await waitForContext(1);
  let currentParent = parent;
  const restart = async () => {
    await service.close();
    const oldTask = service.get(owner, project.id, delegated.id);
    assert.equal(oldTask.status, 'interrupted');
    assert.equal(service.verifiedCancellation(owner, project.id, delegated.id)?.origin, 'host');
    store.put('run', owner, {
      ...currentParent,
      status: 'interrupted',
      endedAt: new Date().toISOString(),
    });
    await ground.close();
    await executor.close();
    store.close();
    store = new Store(db);
    projects = new ProjectService(store, dir);
    executor = new IsolatedExecutor(dir);
    ground = new GroundTruthService(store, dir);
    assert((await executor.ready()).available);
    service = createService();
    currentParent = { ...parent, id: randomUUID(), startedAt: new Date().toISOString() };
    store.put('run', owner, currentParent);
    store.put('agent-goal', owner, {
      ...store.get<AgentGoal>('agent-goal', goal.id, owner)!,
      status: 'active',
      currentRunId: currentParent.id,
      lastRunId: oldTask.runtimeAttempt?.parentRunId,
      revision: store.get<AgentGoal>('agent-goal', goal.id, owner)!.revision + 1,
    });
    return oldTask;
  };
  return {
    owner,
    session,
    dir,
    project,
    goal,
    parent,
    taskId: delegated.id,
    reports,
    contexts,
    waitForContext,
    restart,
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    get projects() {
      return projects;
    },
    get executor() {
      return executor;
    },
    get currentParent() {
      return currentParent;
    },
    task: () => service.get(owner, project.id, delegated.id),
    recovery: (next: typeof onRecovery) => {
      onRecovery = next;
    },
    resume: (signal?: AbortSignal) =>
      service.resume(
        owner,
        'unbilled-fixture',
        session,
        project.id,
        currentParent.id,
        'demo',
        delegated.id,
        signal,
      ),
  };
}

test('a reported resumed delivery reaches Main while its old stop remains archived', native, async (t) => {
  const f = await fixture(t, true);
  const before = await f.restart();
  const historical = f.store.get(SUBAGENT_STOP_KIND, before.interruptionRef!, f.owner);
  assert(historical);
  await f.resume();
  const result = await f.service.wait(f.owner, f.project.id, f.taskId, 25);
  assert.equal(result.status, 'reported');
  assert.equal(result.runtimeAttempt?.previousAttemptId, before.runtimeAttempt?.id);
  assert.equal(result.cancellation?.code, 'SERVICE_SHUTDOWN');
  assert.deepEqual(f.store.get(SUBAGENT_STOP_KIND, before.interruptionRef!, f.owner), historical);
  const changes = new SubagentChangesService({ store: f.store, dataDir: f.dir, projects: f.projects, executor: f.executor });
  const read = () => f.service.sourceDeliveryContext(f.owner, f.project.id, f.session, f.taskId, changes);
  const delivery = await read();
  assert.equal(delivery?.status, 'available');
  assert.deepEqual(delivery?.files?.map(({ path }) => path), [file]);
  assert.equal(delivery?.grantsAcceptance, false);
  assert.equal(f.service.observation(f.owner, f.project.id, f.taskId).activity.deliveryStopped, false);

  const stop = { id: recoveryDigest({ owner: f.owner, taskId: f.taskId, attemptId: result.runtimeAttempt!.id }),
    ownerId: f.owner, taskId: f.taskId, attemptId: result.runtimeAttempt!.id, cancellation: result.cancellation };
  f.store.put(SUBAGENT_STOP_KIND, f.owner, { ...stop, sha256: recoveryDigest(stop) });
  assert.equal(await read(), undefined);
  assert.equal(f.service.observation(f.owner, f.project.id, f.taskId).activity.deliveryStopped, true);
});

async function expireFixtureLease(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const before = f.task();
  for (const ref of before.leases) {
    const lease = f.store.get<SharedLease>('shared-lease', ref.id, f.owner)!;
    f.store.put('shared-lease', f.owner, {
      ...lease,
      expiresAt: new Date(Date.now() - 1).toISOString(),
    });
  }
  t.mock.timers.tick(20000);
  const end = Date.now() + 5000;
  while (f.service.hasActive(f.owner, f.session) && Date.now() < end) await delay(10);
  assert.equal(f.service.hasActive(f.owner, f.session), false);
  assert.equal(f.task().status, 'interrupted');
  assert.equal(
    f.service.verifiedCancellation(f.owner, f.project.id, f.taskId)?.code,
    'LEASE_FENCED',
  );
  return before;
}

test(
  'real lease heartbeat fences an expired worker and resumes its same durable subgoal under fresh fencing tokens',
  native,
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = await fixture(t),
      first = await expireFixtureLease(t, f);
    const checkpoint = first.memory!.checkpointId;
    const stopped = f.task();
    const stopReceipt = f.store.get('subagent-attempt-stop', stopped.interruptionRef!, f.owner);
    const beforeAttempt = f.store.get(SUBAGENT_ATTEMPT_KIND, first.runtimeAttempt!.id, f.owner);
    assert(f.contexts[0].signal.aborted);
    assert.equal(f.service.leases.list(f.owner, f.project.id).length, 0);
    await f.resume();
    const restored = await f.waitForContext(2),
      current = f.task();
    assert.equal(current.id, first.id);
    assert.equal(current.runtimeAttempt!.number, 2);
    assert.equal(current.runtimeAttempt!.resumedFrom, checkpoint);
    assert.notEqual(current.runtimeAttempt!.id, first.runtimeAttempt!.id);
    assert(
      current.leases.every(
        (ref) => ref.token > first.leases.find((old) => old.id === ref.id)!.token,
      ),
    );
    assert.equal(restored.project.root, f.contexts[0].project.root);
    assert.deepEqual(restored.restored!.messages, transcript());
    assert.deepEqual(restored.restored!.state.externalTasks, semantic().externalTasks);
    assert.equal(await readFile(join(restored.project.root, file), 'utf8'), privateCode);
    assert.equal(await readFile(join(f.project.root, file), 'utf8'), initial);
    assert.deepEqual(
      f.store.get('subagent-attempt-stop', stopped.interruptionRef!, f.owner),
      stopReceipt,
    );
    assert.deepEqual(
      f.store.get(SUBAGENT_ATTEMPT_KIND, first.runtimeAttempt!.id, f.owner),
      beforeAttempt,
    );
  },
);

test(
  'lease recovery still refuses a new live holder, current file drift, unknown side effects and later user cancellation',
  native,
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const f = await fixture(t);
    await expireFixtureLease(t, f);
    const holder = 'new-current-holder';
    const refs = f.service.leases.acquire(f.owner, f.project.id, holder, ['modules/']);
    await assert.rejects(f.resume(), /另一任务/u);
    f.service.leases.assert(f.owner, holder, refs);
    f.service.leases.release(f.owner, holder, refs);
    await writeFile(join(f.project.root, file), 'EXTERNAL_CURRENT_MAIN_EDIT');
    await assert.rejects(f.resume(), /本角色目录/u);
    assert.equal(await readFile(join(f.project.root, file), 'utf8'), 'EXTERNAL_CURRENT_MAIN_EDIT');
    await writeFile(join(f.project.root, file), initial);
    const archive = new ToolContextArchive(f.store);
    const detail = archive.begin(
      {
        ownerId: f.owner,
        projectId: f.taskId,
        sessionId: f.taskId,
        runId: f.task().runtimeAttempt!.id,
      },
      {
        id: 'original-unresolved-submit',
        name: 'generate_image',
        arguments: { prompt: 'Unbilled unknown fixture; never submitted.' },
      },
      new Date().toISOString(),
    );
    const raw = f.store.get('tool-payload', detail.id, f.owner);
    await assert.rejects(f.resume(), /结果未知的工具/u);
    assert.deepEqual(f.store.get('tool-payload', detail.id, f.owner), raw);
    await f.service.cancel(f.owner, f.project.id, f.taskId, {
      origin: 'user',
      code: 'USER_CANCELLED',
    });
    await assert.rejects(f.resume(), /取消|复活/u);
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'service/store restart restores the same private Agent, source bytes, full transcript, semantic memory, turns and original job references',
  native,
  async (t) => {
    const f = await fixture(t),
      first = f.task(),
      original = f.contexts[0];
    assert.equal(first.agentId, first.id);
    assert.equal(first.turns, 9);
    assert(first.runtimeAttempt);
    assert.equal(await readFile(join(original.project.root, file), 'utf8'), privateCode);
    assert.equal(await readFile(join(f.project.root, file), 'utf8'), initial);
    const checkpoint = first.memory!.checkpointId;
    await f.restart();
    assert.equal(f.contexts.length, 1, 'constructor never calls/replays the child');
    const originalAttempt = f.store.get(SUBAGENT_ATTEMPT_KIND, first.runtimeAttempt.id, f.owner);
    await writeFile(
      join(f.project.root, 'main-owned-entry.js'),
      'Main may work outside the role directory.',
    );
    await f.resume();
    const restored = await f.waitForContext(2),
      current = f.task();
    assert.equal(current.id, first.id);
    assert.equal(current.agentId, first.agentId);
    assert.equal(current.parentRunId, f.parent.id, 'original delegation provenance is immutable');
    assert.equal(current.activeParentRunId, f.currentParent.id);
    assert.equal(restored.project.root, original.project.root);
    assert.equal(current.turns, 9);
    assert.equal(current.runtimeAttempt!.number, 2);
    assert.notEqual(current.runtimeAttempt!.id, first.runtimeAttempt.id);
    assert.equal(current.runtimeAttempt!.resumedFrom, checkpoint);
    assert.equal(current.runtimeAttempt!.previousAttemptId, first.runtimeAttempt.id);
    assert(restored.runIds.has(first.id));
    assert(restored.runIds.has(first.runtimeAttempt.id));
    assert(restored.runIds.has(current.runtimeAttempt!.id));
    assert.deepEqual(
      [...restored.runIds].sort(),
      [...subagentExecutionRuns(f.store, f.owner, current)].sort(),
    );
    assert.deepEqual(
      f.store.get(SUBAGENT_ATTEMPT_KIND, first.runtimeAttempt.id, f.owner),
      originalAttempt,
    );
    assert.deepEqual(restored.restored!.messages, transcript());
    assert.match(restored.restored!.transcriptText, new RegExp(marker));
    assert.deepEqual(restored.restored!.state.externalTasks, semantic().externalTasks);
    assert.deepEqual(restored.restored!.state.assetHandoffs, semantic().assetHandoffs);
    const revision = restored.memoryContext().revision;
    const state = {
      ...restored.restored!.state,
      notes: 'Continue after host restart; original job IDs are data.',
    };
    await restored.updateMemory(revision, state, restored.signal);
    assert.equal(restored.memoryContext().revision, revision + 1);
    await assert.rejects(restored.updateMemory(revision, state, restored.signal), /修订/);
    assert.match(
      JSON.stringify(await restored.readMemory(0, restored.signal)),
      /original-completed-job/,
    );
    await restored.saveTranscript(
      [...restored.restored!.messages, { role: 'user', content: 'NEW_BOUNDARY', timestamp: 3 }],
      13,
      'turn_end',
    );
    assert.equal(f.task().turns, 13);
    assert.equal(await readFile(join(restored.project.root, file), 'utf8'), privateCode);
    assert.equal(await readFile(join(f.project.root, file), 'utf8'), initial);
  },
);

test(
  'resume rejects foreign owner/session/Goal/contract and changed frozen source contract without starting a child',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const before = f.task(),
      goal = f.store.get<AgentGoal>('agent-goal', f.goal.id, f.owner)!;
    await assert.rejects(
      f.service.resume(
        'foreign-owner',
        'fixture',
        f.session,
        f.project.id,
        f.currentParent.id,
        'demo',
        f.taskId,
      ),
    );
    await assert.rejects(
      f.service.resume(
        f.owner,
        'fixture',
        'foreign-session',
        f.project.id,
        f.currentParent.id,
        'demo',
        f.taskId,
      ),
      /会话/,
    );
    const parent = f.store.get<Run>('run', f.currentParent.id, f.owner)!;
    f.store.put('run', f.owner, { ...parent, goalId: randomUUID() });
    await assert.rejects(f.resume(), /Goal|目标/);
    f.store.put('run', f.owner, parent);
    f.store.put('agent-goal', f.owner, {
      ...goal,
      contractHash: sha('foreign canonical contract'),
    });
    await assert.rejects(f.resume(), /目标|契约/);
    f.store.put('agent-goal', f.owner, goal);
    await writeFile(join(f.project.root, 'docs/game-contract.json'), '{"changed":true}');
    await assert.rejects(f.resume(), /接口契约/);
    assert.deepEqual(f.task(), before);
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'a committed newer immutable Memory head survives a crash before the Task pointer was published',
  native,
  async (t) => {
    const f = await fixture(t),
      task = f.task();
    const binding = bindSubagentMemory(f.owner, task, { actorId: task.agentId });
    const newerMessages: AgentMessage[] = [
      ...transcript(),
      { role: 'user', content: 'LATEST_COMMITTED_BOUNDARY', timestamp: 3 },
    ];
    const newer = await f.service.memories.write(binding, {
      expectedRevision: task.memory!.revision,
      state: {
        ...f.service.memories.restore(binding).state,
        notes: 'LATEST_COMMITTED_SEMANTICS',
      },
      transcript: newerMessages,
      source: {
        baseSha256: task.baseSha256!,
        branchSha256: task.memory!.sourceSha256,
        contractSha256: task.sourceBinding!.contractSha256,
      },
      boundary: { kind: 'request_boundary', turn: 17, attemptId: task.runtimeAttempt!.id },
    });
    assert.notEqual(newer.checkpoint.id, task.memory!.checkpointId);
    assert.deepEqual(
      f.task().memory,
      task.memory,
      'simulate committed Memory with stale Task pointer, not a rewritten old checkpoint',
    );
    const oldPointer = f.task().memory;
    await f.restart();
    assert.deepEqual(f.task().memory, oldPointer);
    await f.resume();
    const resumed = await f.waitForContext(2);
    assert.equal(resumed.restored!.checkpoint.id, newer.checkpoint.id);
    assert.deepEqual(resumed.restored!.messages, newerMessages);
    assert.equal(resumed.restored!.state.notes, 'LATEST_COMMITTED_SEMANTICS');
    // The current attempt owns a new durable starting boundary before child
    // bootstrap. It must retain the newer original transcript and semantics.
    assert.equal(resumed.memoryContext().revision, newer.revision + 1);
    const currentMemory = f.service.memories.restore(binding);
    assert.equal(f.task().memory!.checkpointId, currentMemory.checkpoint.id);
    assert.equal(currentMemory.checkpoint.previousCheckpointId, newer.checkpoint.id);
    assert.equal(currentMemory.checkpoint.boundary.attemptId, f.task().runtimeAttempt!.id);
    assert.deepEqual(currentMemory.messages, newerMessages);
    assert.equal(currentMemory.state.notes, 'LATEST_COMMITTED_SEMANTICS');
    assert.equal(resumed.restored!.checkpoint.boundary.turn, 17);
    assert.equal(
      resumed.task.turns,
      17,
      'a newer committed boundary cannot resume at the stale Task turn count',
    );
    assert.equal(f.task().turns, 17);
    assert.equal(await readFile(join(resumed.project.root, file), 'utf8'), privateCode);
    assert.equal(f.contexts.length, 2);
  },
);

test(
  'user cancellation and legacy tasks without durable memory cannot be revived',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const before = f.task();
    f.store.put('subagent-task', f.owner, { ...before, memory: undefined });
    await assert.rejects(f.resume(), /完整独立记忆/);
    f.store.put('subagent-task', f.owner, { ...before, agentId: undefined });
    await assert.rejects(f.resume(), /完整独立记忆/);
    f.store.put('subagent-task', f.owner, before);
    await f.service.cancel(f.owner, f.project.id, f.taskId, {
      origin: 'user',
      code: 'USER_CANCELLED',
    });
    const stopped = f.task(),
      proof = f.service.verifiedCancellation(f.owner, f.project.id, f.taskId);
    assert.equal(proof?.origin, 'user');
    await assert.rejects(f.resume(), /取消|复活/);
    assert.deepEqual(f.task(), stopped);
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'private source drift, Main role-directory drift and an independent lease holder each refuse recovery without overwriting either copy',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const branchRoot = f.contexts[0].project.root;
    await writeFile(join(branchRoot, file), 'EXTERNAL_PRIVATE_EDIT');
    await assert.rejects(f.resume(), /私有工程/);
    assert.equal(await readFile(join(branchRoot, file), 'utf8'), 'EXTERNAL_PRIVATE_EDIT');
    await writeFile(join(branchRoot, file), privateCode);
    await writeFile(join(f.project.root, file), 'MAIN_ROLE_DIRECTORY_CHANGED');
    await assert.rejects(f.resume(), /本角色目录/);
    assert.equal(await readFile(join(f.project.root, file), 'utf8'), 'MAIN_ROLE_DIRECTORY_CHANGED');
    await writeFile(join(f.project.root, file), initial);
    const other = f.service.leases.acquire(f.owner, f.project.id, 'independent-current-worker', [
      'modules/',
    ]);
    await assert.rejects(f.resume(), /另一任务/);
    f.service.leases.assert(f.owner, 'independent-current-worker', other);
    assert.equal(f.contexts.length, 1);
    assert.equal(await readFile(join(branchRoot, file), 'utf8'), privateCode);
  },
);

test(
  'a real archived unfinished write/submission remains unknown and is never replayed on resume',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const before = f.task(),
      archive = new ToolContextArchive(f.store);
    const detail = archive.begin(
      {
        ownerId: f.owner,
        projectId: f.taskId,
        sessionId: f.taskId,
        runId: before.runtimeAttempt!.id,
      },
      {
        id: 'original-unresolved-side-effect',
        name: 'generate_image',
        arguments: { prompt: 'Unbilled fixture; submission deliberately not executed.' },
      },
      new Date().toISOString(),
    );
    const raw = f.store.get('tool-payload', detail.id, f.owner);
    assert.equal(detail.state, 'running');
    await assert.rejects(f.resume(), /结果未知的工具/);
    assert.deepEqual(f.store.get('tool-payload', detail.id, f.owner), raw);
    assert.deepEqual(f.store.get('tool-detail', detail.id, f.owner), detail);
    assert.deepEqual(f.task(), before);
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'actual private-task recovery passes a proven aborted draft without replaying its unknown write or losing the same independent memory',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const prior = f.task(),
      archive = new ToolContextArchive(f.store),
      call = { id: 'aborted-draft', name: 'write_file', arguments: {} };
    const detail = archive.begin(
      {
        ownerId: f.owner,
        projectId: f.taskId,
        sessionId: f.taskId,
        runId: prior.runtimeAttempt!.id,
      },
      call,
      new Date().toISOString(),
    );
    const raw = f.store.get('tool-payload', detail.id, f.owner),
      traces = new TraceService(f.store);
    traces.start(
      { owner: f.owner, project: f.project.id, session: f.session, run: f.taskId },
      { kind: 'subagent', parentTraceId: prior.parentRunId, goalId: f.goal.id },
    );
    traces.append(f.owner, f.taskId, {
      kind: 'model.attempt.started',
      name: 'conversation',
      spanId: 'aborted-provider-step',
      status: 'running',
      payload: {},
    });
    traces.append(f.owner, f.taskId, {
      kind: 'model.attempt.finished',
      name: 'conversation',
      spanId: 'aborted-provider-step',
      status: 'aborted',
      payload: { stopReason: 'aborted', content: [{ type: 'toolCall', ...call }] },
    });
    traces.event(f.owner, f.taskId, 'run.finished', { status: 'interrupted' });
    await f.resume();
    const ctx = await f.waitForContext(2);
    assert(ctx.restored);
    assert(ctx.restored.transcriptText.includes(marker));
    assert.equal(ctx.task.id, prior.id);
    assert.equal(ctx.task.agentId, prior.agentId);
    assert.deepEqual(f.store.get('tool-payload', detail.id, f.owner), raw);
    assert.deepEqual(f.store.get('tool-detail', detail.id, f.owner), detail);
    assert(f.reports.some((r) => r.type === 'subagent.unexecuted_calls_observed'));
    assert.equal(f.store.list('unexecuted-subagent-call-v1', f.owner).length, 1);
  },
);

test(
  'duplicate resume and a concurrent explicit cancellation cannot revive a task after asynchronous reconciliation',
  native,
  async (t) => {
    const f = await fixture(t),
      gate = barrier();
    await f.restart();
    f.recovery(async () => {
      gate.enter();
      await gate.released;
      return { canResume: true };
    });
    const resuming = f.resume();
    await gate.entered;
    await assert.rejects(f.resume(), /重复接续/);
    await f.service.cancel(f.owner, f.project.id, f.taskId, {
      origin: 'user',
      code: 'USER_CANCELLED',
    });
    const stopped = f.task();
    gate.release();
    await assert.rejects(resuming, /已变化|取消/);
    assert.deepEqual(f.task(), stopped);
    assert.equal(f.task().status, 'cancelled');
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'unknown external reconciliation and an aborted resume do not submit a new attempt',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.restart();
    const attempts = f.store.list(SUBAGENT_ATTEMPT_KIND, f.owner);
    f.recovery(async () => ({
      canResume: false,
      reason: 'Original backend receipt is unknown; do not resubmit.',
    }));
    await assert.rejects(f.resume(), /unknown/);
    f.recovery(undefined);
    const controller = new AbortController();
    controller.abort(Error('operator cancelled recovery'));
    await assert.rejects(f.resume(controller.signal), /cancelled recovery/);
    assert.deepEqual(f.store.list(SUBAGENT_ATTEMPT_KIND, f.owner), attempts);
    assert.equal(f.contexts.length, 1);
  },
);

test(
  'repeated tracker restoration preserves actual read coverage and accumulated no-progress debt instead of granting fresh turns',
  native,
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lm-recovery-progress-'));
    const executor = new IsolatedExecutor(join(dir, 'runtime'));
    t.after(async () => {
      await executor.close();
      await rm(dir, { recursive: true, force: true });
    });
    assert((await executor.ready()).available);
    const text = 'Actual source with Chinese 数据 and stable exact page.\n'.repeat(30);
    // The isolated executor installs trusted tool symlinks outside the project.
    const root = await mkdtemp(join(dir, 'project-'));
    await writeFile(join(root, 'data.js'), text);
    const snapshot = await executor.file<EngineSnapshot>(root, false, 'fingerprint_project', {});
    const reader = createProjectTools(root, ['read_file'], executor)[0];
    const page = await reader.execute(
      randomUUID(),
      { path: 'data.js', offset: 0, limit: 120 },
      new AbortController().signal,
    );
    assert.equal((page.details as any).inspection.fileSha256, sha(text));
    const task = {
      maxTurns: 4 as const,
      checkpointEveryTurns: 4 as const,
      stopConditions: { maxNoProgressCheckpoints: 3 },
    };
    let tracker = new SubagentProgressTracker(task, snapshot);
    tracker.recordToolResult('read_file', { path: 'data.js', offset: 0, limit: 120 }, page);
    assert.equal(tracker.checkpoint(4, snapshot).unchangedCheckpoints, 0);
    for (const turn of [8, 12, 16]) {
      const saved = JSON.parse(JSON.stringify(tracker.snapshot()));
      tracker = new SubagentProgressTracker(task, snapshot, saved);
      tracker.recordToolResult('read_file', { path: 'data.js', offset: 10, limit: 20 }, page);
      const decision = tracker.checkpoint(turn, snapshot);
      assert.equal(
        decision.coverageCount,
        1,
        'overlapping original SHA/range remains already inspected after restart',
      );
      assert.equal(decision.unchangedCheckpoints, (turn - 4) / 4);
      assert.equal(decision.shouldStop, turn === 16);
    }
    tracker = new SubagentProgressTracker(task, snapshot, tracker.snapshot());
    assert.equal(
      tracker.checkpoint(20, snapshot).shouldStop,
      true,
      'a stopped tracker cannot be reset by another constructor',
    );
  },
);

test(
  'semantic updates survive queued host checkpoints, retain the latest transcript and reject a genuine competing semantic write',
  native,
  async (t) => {
    const f = await fixture(t),
      ctx = f.contexts[0],
      signal = new AbortController().signal;
    const page = (await ctx.readMemory(0, signal)) as { revision: number };
    const latest: AgentMessage[] = [
      ...transcript(),
      { role: 'user', content: 'LATEST_HOST_TRANSCRIPT_MUST_SURVIVE', timestamp: 3 },
    ];
    const data = {
      ...semantic(),
      notes: 'updated after automatic save',
      hostProgress: { malicious: 'must not survive' },
    };
    const saving = ctx.saveTranscript(latest, 12, 'request_boundary'),
      updating = ctx.updateMemory(page.revision, data, signal);
    await saving;
    await updating;
    let restored = f.service.memories.restore(bindSubagentMemory(f.owner, f.task()));
    assert(restored.transcriptText.includes('LATEST_HOST_TRANSCRIPT_MUST_SURVIVE'));
    assert.equal(restored.state.notes, 'updated after automatic save');
    assert.equal(restored.checkpoint.boundary.turn, 12);
    assert.equal(restored.state.hostProgress?.malicious, undefined);
    assert(restored.state.hostProgress?.tracker);
    const again = (await ctx.readMemory(0, signal)) as { revision: number };
    const cancelled = new AbortController(),
      beforeCancel = f.task().memory!.revision;
    const pending = ctx.updateMemory(
      again.revision,
      { ...semantic(), notes: 'cancelled update' },
      cancelled.signal,
    );
    cancelled.abort();
    await assert.rejects(pending);
    assert.equal(
      f.task().memory!.revision,
      beforeCancel,
      'a cancelled queued semantic update never commits',
    );
    const results = await Promise.allSettled([
      ctx.updateMemory(again.revision, { ...semantic(), notes: 'semantic winner' }, signal),
      ctx.updateMemory(
        again.revision,
        { ...semantic(), notes: 'must lose stale semantic CAS' },
        signal,
      ),
    ]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    restored = f.service.memories.restore(bindSubagentMemory(f.owner, f.task()));
    assert.equal(restored.state.notes, 'semantic winner');
    assert(restored.transcriptText.includes('LATEST_HOST_TRANSCRIPT_MUST_SURVIVE'));
  },
);
