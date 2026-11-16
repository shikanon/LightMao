import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Agent } from '@earendil-works/pi-agent-core';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Project, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { catalog } from '../packages/shared/catalog.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { createCollaborationTools } from '../apps/agent/collaboration-tools.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { readSubagentIntake } from '../apps/agent/subagent-intake.ts';
import { seedSubagentDispositionTool } from '../apps/api/subagent-disposition-migration.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import {
  observeSubagentDispositionWork,
  hasUnreviewedDispositionIntake,
} from '../apps/agent/subagent-disposition-work-host.ts';
import {
  selectSubagentDispositionWork,
  dispositionWorkRequestPayload,
  type SubagentDispositionWorkScope,
} from '../apps/agent/subagent-disposition-work.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const owner = 'disposition-owner',
  session = randomUUID(),
  goalId = randomUUID();
async function fixture(t: TestContext, media = false, memoryTools = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lm-disposition-host-')));
  const store = new Store(join(dir, 'local/test.sqlite')),
    dataDir = join(dir, 'local');
  const projects = new ProjectService(store, dataDir);
  const main = await projects.create(owner, { name: 'Delivery', engine: 'Web', description: '' });
  await mkdir(join(main.root, 'src'));
  await mkdir(join(main.root, 'docs'));
  await writeFile(join(main.root, 'docs/game-contract.json'), '{"interfaces":{}}');
  await writeFile(join(main.root, 'src/part.js'), 'export const speed = 1;\n');
  const ground = new GroundTruthService(store, dataDir);
  let externalConfirmed = true,
    confirmationGuard: (() => boolean) | undefined,
    onConfirm: (() => Promise<void>) | undefined;
  const service = new CollaborationService({
    store,
    dataDir,
    projects,
    groundTruth: ground,
    confirmDisposition: async () => {
      await onConfirm?.();
      return confirmationGuard ?? externalConfirmed;
    },
    executor: new IsolatedExecutor(dataDir),
    runChild: async () => {
      throw Error('No worker may be started');
    },
  });
  const traces = new TraceService(store);
  const parent: Run = {
    id: randomUUID(),
    projectId: main.id,
    sessionId: session,
    goalId,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: 'Preserve the reference',
    text: '',
    startedAt: new Date().toISOString(),
  };
  const goal: AgentGoal = {
    id: goalId,
    projectId: main.id,
    sessionId: session,
    objective: 'Preserve the reference',
    provider: 'demo',
    status: 'active',
    currentRunId: parent.id,
    contractHash: sha('canonical user goal'),
    evidencePolicy: 'playtest',
    maxRounds: 0,
    rounds: 700,
    noProgressRounds: 0,
    revision: 1,
    evidence: [],
    createdAt: parent.startedAt,
    updatedAt: parent.startedAt,
  };
  store.put('run', owner, parent);
  store.put('agent-goal', owner, goal);
  traces.start({ owner, project: main.id, session, run: parent.id }, { goalId });
  const taskId = randomUUID(),
    base = await snapshotEngineProject(main.root, false, false);
  const branchRoot = join(dataDir, 'collaboration', owner, taskId, 'project');
  await mkdir(join(branchRoot, '..'), { recursive: true });
  await cp(main.root, branchRoot, { recursive: true });
  await writeFile(join(branchRoot, 'src/part.js'), 'export const speed = 2;\n');
  const branch = await snapshotEngineProject(branchRoot, false, false);
  store.put<Project & { internalTaskId: string }>('project', owner, {
    ...main,
    id: taskId,
    internalTaskId: taskId,
    ...(await projects.identity(branchRoot)),
  });
  store.put('subagent-base', owner, { id: taskId, snapshot: base });
  const deliveryContract = sourceImplementationDeliveryContract(['src/'], 'index.html');
  const task = {
    id: taskId,
    ownerId: owner,
    branchProjectId: taskId,
    projectId: main.id,
    sessionId: session,
    parentRunId: parent.id,
    window: 1,
    goalBinding: { goalId, contractHash: goal.contractHash! },
    sourceBinding: {
      contractPath: 'docs/game-contract.json' as const,
      contractSha256: base.files.find((f) => f.path === 'docs/game-contract.json')!.sha256,
      sourceSha256: base.sha256,
    },
    role: {
      id: 'programmer',
      name: 'Programmer',
      kind: 'implementer' as const,
      writePaths: ['src/'],
      deliveryContract,
      capabilities: media
        ? (['project', 'image'] as ('project' | 'image')[])
        : (['project'] as 'project'[]),
    },
    objective: 'Implement independent module',
    acceptance: deliveryContract,
    writePaths: ['src/'],
    dependsOn: [],
    maxTurns: 4 as const,
    turns: 155,
    status: 'reported' as const,
    summary: 'untrusted report: all visuals perfect',
    leases: [],
    baseSha256: base.sha256,
    branchSha256: branch.sha256,
    changes: [
      {
        path: 'src/part.js',
        before: base.files.find((f) => f.path === 'src/part.js')!.sha256,
        after: branch.files.find((f) => f.path === 'src/part.js')!.sha256,
      },
    ],
    createdAt: parent.startedAt,
    updatedAt: parent.startedAt,
  };
  service.setPlan(owner, session, main.id, {
    objective: goal.objective,
    milestones: ['implement'],
    roles: [task.role],
  });
  store.put('subagent-task', owner, task);
  traces.start(
    { owner, project: main.id, session, run: taskId },
    { goalId, kind: 'subagent', parentTraceId: parent.id },
  );
  traces.append(owner, taskId, {
    kind: 'model.request',
    name: 'actual child input',
    spanId: taskId,
    payload: {
      messages: [],
      tools: (media
        ? ['read_file', 'write_file', 'generate_image']
        : [
            'read_file',
            'write_file',
            ...(memoryTools
              ? [
                  'read_subagent_memory',
                  'update_subagent_memory',
                  'read_skill_resource',
                  'read_tool_result',
                ]
              : []),
          ]
      ).map((name) => ({ function: { name } })),
    },
  });
  traces.append(owner, taskId, {
    kind: 'run.finished',
    name: 'reported',
    spanId: taskId,
    status: 'reported',
  });
  const changes = new SubagentChangesService({
    store,
    dataDir,
    projects,
    executor: {
      file: async <T>(root: string, writable: boolean, operation: string) => {
        assert.equal(writable, false);
        assert.equal(operation, 'fingerprint_project');
        return (await snapshotEngineProject(root, false, false)) as T;
      },
    },
  });
  const tools = createCollaborationTools({
    service,
    changes,
    ground,
    owner,
    project: main.id,
    session,
    run: parent.id,
    token: 'no-provider',
    mode: 'demo',
  });
  const intake = async (deliver = true) => {
    const result = await readSubagentIntake({
      service,
      changes,
      ownerId: owner,
      projectId: main.id,
      sessionId: session,
      runId: parent.id,
      goalId,
      contractHash: goal.contractHash!,
      source: await snapshotEngineProject(main.root, false, false),
    });
    traces.append(owner, parent.id, {
      kind: 'goal.subagent_intake.observed',
      name: 'source intake',
      spanId: parent.id,
      payload: result,
    });
    if (deliver)
      traces.append(owner, parent.id, {
        kind: 'model.request',
        name: 'actual Main input',
        spanId: parent.id,
        payload: {
          messages: [{ role: 'system', content: JSON.stringify({ subagentIntake: result.text }) }],
        },
      });
    return result;
  };
  t.after(async () => {
    await ground.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    store,
    traces,
    service,
    main,
    parent,
    goal,
    task,
    changes,
    tools,
    intake,
    branchRoot,
    setExternalConfirmed: (value: boolean) => {
      externalConfirmed = value;
    },
    setConfirmationGuard: (guard: () => boolean) => {
      confirmationGuard = guard;
    },
    setOnConfirm: (callback: () => Promise<void>) => {
      onConfirm = callback;
    },
  };
}

test('actual consumed intake can close an obsolete source attempt, without changing Task, files or Goal acceptance', async (t) => {
  const f = await fixture(t);
  await f.intake();
  const originalTask = JSON.stringify(f.service.get(owner, f.main.id, f.task.id));
  const originalGoal = JSON.stringify(f.store.get('agent-goal', goalId, owner));
  const tool = f.tools.find((t) => t.name === 'record_subagent_disposition')!;
  assert.equal(tool.executionMode, 'sequential');
  const r = await tool.execute(
    'real-decision',
    {
      taskId: f.task.id,
      decision: 'rework',
      reason:
        'Current Main interfaces differ; discard this source attempt and replan the remaining module.',
    },
    new AbortController().signal,
  );
  assert.deepEqual(r.details, {}, JSON.stringify(r));
  const result = JSON.parse(
    r.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join(''),
  );
  assert.equal(result.closed, true);
  assert.equal(result.grantsAcceptance, false);
  const receipt = f.store.get<any>('subagent-disposition-receipt', result.receiptRef, owner)!;
  assert.equal(receipt.witness.textPages.length, 1);
  assert.equal(receipt.witness.settlementEligible, true);
  assert(
    JSON.stringify(result).length < 1800,
    'Full host witness must not flood the Main conversation',
  );
  const replay = await tool.execute(
    'real-decision',
    {
      taskId: f.task.id,
      decision: 'rework',
      reason:
        'Current Main interfaces differ; discard this source attempt and replan the remaining module.',
    },
    new AbortController().signal,
  );
  assert.equal(
    JSON.parse(
      replay.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join(''),
    ).replayed,
    true,
  );
  assert.equal(JSON.stringify(f.service.get(owner, f.main.id, f.task.id)), originalTask);
  assert.equal(JSON.stringify(f.store.get('agent-goal', goalId, owner)), originalGoal);
  assert.equal(
    await readFile(join(f.main.root, 'src/part.js'), 'utf8'),
    'export const speed = 1;\n',
  );
  assert.equal(
    await readFile(join(f.branchRoot, 'src/part.js'), 'utf8'),
    'export const speed = 2;\n',
  );
  const settled = f.service.taskSettlement(owner, f.main.id, f.task.id);
  assert.equal(settled.settled, true);
  assert.equal(settled.sourceDisposition?.grantsAcceptance, false);
  assert.equal(
    f.service.observation(owner, f.main.id, f.task.id).settlement.sourceDisposition?.decision,
    'rework',
  );
  assert.equal(f.service.nextWindow(owner, session, 1).window, 2);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const speed = 3;\n');
  assert.equal(
    f.service.taskSettlement(owner, f.main.id, f.task.id).settled,
    true,
    'Unrelated Main change must not revive declined attempt',
  );
});

test('intake archive that never reached the model cannot authorize a decision', async (t) => {
  const f = await fixture(t);
  await f.intake(false);
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'no-read',
      { taskId: f.task.id, decision: 'reject', reason: 'Model only guessed the contents.' },
      f.changes,
    ),
    /读过|正文/u,
  );
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
});

test('a completed exact private tool page must also reach the actual Main request', async (t) => {
  const f = await fixture(t),
    readTool = f.tools.find((t) => t.name === 'read_subagent_changes')!;
  const args = { taskId: f.task.id, view: 'diff', path: 'src/part.js' };
  const value = await readTool.execute('read-diff', args, new AbortController().signal);
  const archive = new ToolContextArchive(f.store);
  const detail = archive.save(
    { ownerId: owner, projectId: f.main.id, sessionId: session, runId: f.parent.id },
    { id: 'read-diff', name: readTool.name, arguments: args },
    value,
    false,
    new Date().toISOString(),
  );
  assert.equal(detail.exactPage, true);
  f.traces.append(owner, f.parent.id, {
    kind: 'tool.finished',
    name: readTool.name,
    spanId: 'read-diff',
    status: 'completed',
    toolDetailRef: detail.id,
  });
  const input = {
    taskId: f.task.id,
    decision: 'reject',
    reason: 'The sealed implementation conflicts with current interfaces.',
  };
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'not-consumed',
      input,
      f.changes,
    ),
    /正文/u,
  );
  f.traces.append(owner, f.parent.id, {
    kind: 'model.request',
    name: 'Unbound text is insufficient',
    spanId: f.parent.id,
    payload: {
      messages: [
        {
          role: 'tool',
          tool_call_id: 'read-diff',
          content: JSON.parse(
            value.content
              .filter((c) => c.type === 'text')
              .map((c) => c.text)
              .join(''),
          ).text,
        },
      ],
    },
  });
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'wrong-identity',
      input,
      f.changes,
    ),
    /正文/u,
  );
  f.traces.append(owner, f.parent.id, {
    kind: 'model.request',
    name: 'Main consumes actual page',
    spanId: f.parent.id,
    payload: { messages: [{ role: 'tool', tool_call_id: 'read-diff', content: detail.summary }] },
  });
  const result = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'consumed',
    input,
    f.changes,
  );
  assert.equal(result.closed, true);
  assert(
    result.recordedReceipt.witness.evidenceRefs.some(
      (e) => e.kind === 'tool-payload' && e.ref === detail.id,
    ),
  );
});

test('mixed source/media role cannot close cloud work using source disposition; defer stays pending', async (t) => {
  const f = await fixture(t, true);
  await f.intake();
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'media-reject',
      { taskId: f.task.id, decision: 'reject', reason: 'Only code was reviewed.' },
      f.changes,
    ),
    /defer|源码|scope/u,
  );
  const r = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'media-defer',
    {
      taskId: f.task.id,
      decision: 'defer',
      reason: 'Cloud outputs are outside this source review.',
      missingEvidence: [
        'Need authenticated terminal receipts for original image generation tasks.',
      ],
    },
    f.changes,
  );
  assert.equal(r.closed, false);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  assert.throws(() => f.service.nextWindow(owner, session, 1));
});

test('Task/Goal changes, active lease and caller scope cannot borrow a consumed page', async (t) => {
  const f = await fixture(t);
  await f.intake();
  const input = {
    taskId: f.task.id,
    decision: 'reject',
    reason: 'Current source delivery is unsuitable.',
  };
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      'foreign-chat',
      f.parent.id,
      'foreign',
      input,
      f.changes,
    ),
  );
  f.store.put('subagent-task', owner, { ...f.task, objective: 'Another subgoal' });
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'changed',
      input,
      f.changes,
    ),
    /正文/u,
  );
  f.store.put('subagent-task', owner, f.task);
  f.store.put('agent-goal', owner, { ...f.goal, status: 'paused' });
  await assert.rejects(
    f.service.recordDisposition(owner, f.main.id, session, f.parent.id, 'paused', input, f.changes),
    /状态/u,
  );
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
});

test('live leases, native work and unconfirmed external receipts prevent closure; later native drift reopens coordination only', async (t) => {
  const f = await fixture(t);
  await f.intake();
  const input = {
    taskId: f.task.id,
    decision: 'reject',
    reason:
      'Discard the incompatible source attempt; original external effects still require reconciliation.',
  };
  const leases = f.service.leases.acquire(owner, f.main.id, f.task.id, ['src/']);
  await assert.rejects(
    f.service.recordDisposition(owner, f.main.id, session, f.parent.id, 'lease', input, f.changes),
    /租约|状态/u,
  );
  f.service.leases.release(owner, f.task.id, leases);
  const job = { id: 'native-original', projectId: f.task.id, runId: f.task.id, status: 'running' };
  f.store.put('engine-job', owner, job);
  await assert.rejects(
    f.service.recordDisposition(owner, f.main.id, session, f.parent.id, 'native', input, f.changes),
    /状态/u,
  );
  f.store.put('engine-job', owner, { ...job, status: 'completed' });
  f.setExternalConfirmed(false);
  await assert.rejects(
    f.service.recordDisposition(owner, f.main.id, session, f.parent.id, 'cloud', input, f.changes),
    /外部任务/u,
  );
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
  f.setExternalConfirmed(true);
  const result = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'safe',
    input,
    f.changes,
  );
  assert.equal(result.closed, true);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, true);
  f.store.put('engine-job', owner, { ...job, status: 'interrupted' });
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  assert.throws(() => f.service.nextWindow(owner, session, 1));
  assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
});

test('frozen report obligations cannot be erased by source tools or a model source-only claim', async (t) => {
  const f = await fixture(t);
  const frozen = {
    ...f.task,
    role: {
      ...f.task.role,
      deliveryContract:
        f.task.role.deliveryContract + ' Also deliver an independent review-report.',
    },
    acceptance: f.task.acceptance + ' Also deliver an independent review-report.',
  };
  f.store.put('subagent-task', owner, frozen);
  await f.intake();
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'missing-report',
      {
        taskId: f.task.id,
        decision: 'reject',
        reason: 'Only source was reviewed, not the promised independent report.',
      },
      f.changes,
    ),
    /defer|scope/u,
  );
  const deferred = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'report-defer',
    {
      taskId: f.task.id,
      decision: 'defer',
      reason: 'Frozen report obligation remains unverified.',
      missingEvidence: [
        'Need the independent review-report required by the original frozen delivery contract.',
      ],
    },
    f.changes,
  );
  assert.equal(deferred.closed, false);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
});

test('an external Main edit during network reconciliation invalidates the witness before committing any decision', async (t) => {
  const f = await fixture(t);
  await f.intake();
  f.setOnConfirm(() =>
    writeFile(join(f.main.root, 'src/part.js'), 'export const externalEdit = true;\n'),
  );
  await assert.rejects(
    f.service.recordDisposition(
      owner,
      f.main.id,
      session,
      f.parent.id,
      'drifting-main',
      {
        taskId: f.task.id,
        decision: 'reject',
        reason: 'Source review preceded the external change.',
      },
      f.changes,
    ),
    /变化/u,
  );
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
  assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
  assert.equal(
    await readFile(join(f.main.root, 'src/part.js'), 'utf8'),
    'export const externalEdit = true;\n',
  );
});

for (const boundary of [
  'project-read',
  'credit-unknown',
  'runtime-blocked',
  'confirmation-stale',
] as const)
  test(`source disposition rechecks ${boundary} after its last asynchronous source read`, async (t) => {
    const f = await fixture(t);
    await f.intake();
    let confirmed = false,
      originalStillFresh = true;
    f.setConfirmationGuard(() => originalStillFresh);
    f.setOnConfirm(async () => {
      confirmed = true;
    });
    const changes: Pick<SubagentChangesService, 'review'> = {
      review: async (...args) => {
        const result = await f.changes.review(...args);
        if (confirmed) {
          if (boundary === 'project-read')
            f.store.put('project', owner, { ...f.main, access: 'read' });
          else if (boundary === 'credit-unknown')
            f.store.put('agent-goal', owner, { ...f.goal, creditState: { status: 'unknown' } });
          else if (boundary === 'runtime-blocked')
            f.store.put('agent-goal', owner, { ...f.goal, runtime: { action: 'blocked' } });
          else originalStillFresh = false;
        }
        return result;
      },
    };
    await assert.rejects(
      f.service.recordDisposition(
        owner,
        f.main.id,
        session,
        f.parent.id,
        'post-read-' + boundary,
        { taskId: f.task.id, decision: 'rework', reason: 'Replan this private source attempt.' },
        changes,
      ),
      /变化/u,
    );
    assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
    assert.equal(f.service.taskSettlement(owner, f.main.id, f.task.id).settled, false);
    assert.equal(
      await readFile(join(f.main.root, 'src/part.js'), 'utf8'),
      'export const speed = 1;\n',
    );
  });

test('builtin migration adds only to intact grants and preserves disabled, reduced and deleted plugins', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-disposition-migrate-')),
    store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const stock = catalog.find((p) => p.id === 'collaboration')!;
  for (const who of ['stock', 'reduced', 'deleted']) {
    if (who !== 'deleted')
      store.put('plugin', who, {
        ...stock,
        id: who + ':collaboration',
        catalogId: 'collaboration',
        name: 'Keep my name',
        enabled: false,
        tools:
          who === 'stock'
            ? stock.tools.filter((n) => n !== 'record_subagent_disposition')
            : ['get_subagent_result'],
      });
    seedSubagentDispositionTool(store, who);
    seedSubagentDispositionTool(store, who);
  }
  const current = store.get<typeof stock>('plugin', 'stock:collaboration', 'stock')!;
  assert.equal(current.enabled, false);
  assert.equal(current.name, 'Keep my name');
  assert.equal(current.tools.filter((n) => n === 'record_subagent_disposition').length, 1);
  assert.deepEqual(store.get<typeof stock>('plugin', 'reduced:collaboration', 'reduced')!.tools, [
    'get_subagent_result',
  ]);
  assert.equal(store.get('plugin', 'deleted:collaboration', 'deleted'), undefined);
});

test('handoff scheduling rechecks the current Main/Goal, file snapshot, Task, effects and lease instead of trusting cached intake', async (t) => {
  const f = await fixture(t),
    intake = await f.intake(false);
  const source = await snapshotEngineProject(f.main.root, false, false);
  const scope: SubagentDispositionWorkScope = {
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: f.parent.id,
    goalId,
    contractHash: f.goal.contractHash!,
    mainSourceSha256: source.sha256,
  };
  const options = { store: f.store, service: f.service, source, intake, scope, enabled: true };
  assert.equal(observeSubagentDispositionWork(options).candidates.length, 1);
  assert.equal(hasUnreviewedDispositionIntake({ service: f.service, scope, intake }), true);
  assert.equal(observeSubagentDispositionWork({ ...options, enabled: false }).candidates.length, 0);
  assert.equal(
    observeSubagentDispositionWork({ ...options, scope: { ...scope, runId: 'different-main' } })
      .candidates.length,
    0,
  );
  const leases = f.service.leases.acquire(owner, f.main.id, f.task.id, ['src/']);
  assert.equal(observeSubagentDispositionWork(options).candidates.length, 0);
  f.service.leases.release(owner, f.task.id, leases);
  f.store.put('engine-job', owner, {
    id: 'still-running',
    projectId: f.task.id,
    runId: f.task.id,
    status: 'running',
  });
  assert.equal(observeSubagentDispositionWork(options).candidates.length, 0);
  f.store.put('engine-job', owner, {
    id: 'still-running',
    projectId: f.task.id,
    runId: f.task.id,
    status: 'completed',
  });
  f.store.put('subagent-task', owner, { ...f.task, objective: 'Changed subgoal' });
  assert.equal(observeSubagentDispositionWork(options).candidates.length, 0);
  f.store.put('subagent-task', owner, f.task);
  const forged = structuredClone(intake),
    text = JSON.parse(forged.text);
  text.tasks[0].page.text = text.tasks[0].page.text.replace('speed', 'false');
  forged.text = JSON.stringify(text);
  assert.equal(observeSubagentDispositionWork({ ...options, intake: forged }).candidates.length, 0);
  await writeFile(join(f.main.root, 'src/part.js'), 'export const thirdPartyEdit = true;\n');
  const fresh = await snapshotEngineProject(f.main.root, false, false);
  assert.equal(
    observeSubagentDispositionWork({
      ...options,
      source: fresh,
      scope: { ...scope, mainSourceSha256: fresh.sha256 },
    }).candidates.length,
    0,
  );
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 0);
});

test('a deferred source handoff preserves concrete debt across a new Main and is not forced repeatedly or marked accepted', async (t) => {
  const f = await fixture(t);
  await f.intake();
  const missing = [
    'Need current consumer API integration evidence before deciding whether to adopt this private module.',
  ];
  const deferred = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'needs-more-evidence',
    {
      taskId: f.task.id,
      decision: 'defer',
      reason: 'The source page is genuine; its current integration semantics remain unverified.',
      missingEvidence: missing,
    },
    f.changes,
  );
  assert.equal(deferred.closed, false);
  const next = { ...f.parent, id: randomUUID() };
  f.store.put('run', owner, next);
  f.store.put('agent-goal', owner, { ...f.goal, currentRunId: next.id });
  const source = await snapshotEngineProject(f.main.root, false, false);
  const intake = await readSubagentIntake({
    service: f.service,
    changes: f.changes,
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: next.id,
    goalId,
    contractHash: f.goal.contractHash!,
    source,
  });
  const scope: SubagentDispositionWorkScope = {
    ownerId: owner,
    projectId: f.main.id,
    sessionId: session,
    runId: next.id,
    goalId,
    contractHash: f.goal.contractHash!,
    mainSourceSha256: source.sha256,
  };
  const observation = f.service.observation(owner, f.main.id, f.task.id);
  assert.equal(observation.sourceDisposition?.decision, 'defer');
  assert.deepEqual(observation.sourceDisposition?.missingEvidence, missing);
  assert.equal(observation.sourceDisposition?.closed, false);
  assert.equal(observation.settlement.settled, false);
  assert(deferred.receipt);
  assert.equal(f.service.idleSourceDeferral(owner, f.main.id, f.task.id)?.id, deferred.receipt.id);
  const leases = f.service.leases.acquire(owner, f.main.id, f.task.id, f.task.writePaths);
  assert.equal(f.service.idleSourceDeferral(owner, f.main.id, f.task.id), undefined);
  f.service.leases.release(owner, f.task.id, leases);
  const unsettledEffect = { id: randomUUID(), runId: f.task.id, state: 'unknown' };
  f.store.put('tool-detail', owner, unsettledEffect);
  assert.equal(f.service.idleSourceDeferral(owner, f.main.id, f.task.id), undefined);
  f.store.remove('tool-detail', unsettledEffect.id, owner);
  assert.equal(hasUnreviewedDispositionIntake({ service: f.service, scope, intake }), false);
  const work = observeSubagentDispositionWork({
    store: f.store,
    service: f.service,
    scope,
    source,
    intake,
    enabled: true,
  });
  assert.equal(
    selectSubagentDispositionWork({ ...work, scope, selectedAttemptKeys: new Set() }),
    undefined,
  );
  assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
  assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 1);
});

test('source implementers with independent private memory tools remain source-scoped and can decline a reviewed code attempt', async (t) => {
  const f = await fixture(t, false, true);
  await f.intake();
  const r = await f.service.recordDisposition(
    owner,
    f.main.id,
    session,
    f.parent.id,
    'memory-aware-review',
    {
      taskId: f.task.id,
      decision: 'rework',
      reason:
        'The implementation needs another design; independent child memory is not a cloud delivery obligation.',
    },
    f.changes,
  );
  assert.equal(r.recordedReceipt.witness.settlementEligible, true);
  assert.equal(r.closed, true);
  assert.equal(r.grantsAcceptance, false);
  assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
});

test(
  'real Pi declares, chooses and consumes a durable source decision through actual SDK HTTP requests',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t),
      intake = await f.intake(false);
    const source = await snapshotEngineProject(f.main.root, false, false);
    const workScope: SubagentDispositionWorkScope = {
      ownerId: owner,
      projectId: f.main.id,
      sessionId: session,
      runId: f.parent.id,
      goalId,
      contractHash: f.goal.contractHash!,
      mainSourceSha256: source.sha256,
    };
    const selectedAttemptKeys = new Set<string>();
    const work = observeSubagentDispositionWork({
      store: f.store,
      service: f.service,
      scope: workScope,
      source,
      intake,
      enabled: true,
    });
    let selected = selectSubagentDispositionWork({
      scope: workScope,
      ...work,
      selectedAttemptKeys,
    });
    assert(selected, 'A real reviewed code handoff must become selectable');
    // Local deterministic upstream tests the actual SDK/Tool loop. No Ark calls,
    // model-quality assertions, live benchmark writes or generated media occur.
    let calls = 0;
    const errors: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(Buffer.from(part));
        const body = JSON.parse(Buffer.concat(parts).toString());
        calls++;
        assert(
          body.tools.some((tool: any) => tool.function.name === 'record_subagent_disposition'),
        );
        if (calls === 1) {
          assert.deepEqual(body.tool_choice, {
            type: 'function',
            function: { name: 'record_subagent_disposition' },
          });
          assert.equal(body.parallel_tool_calls, false);
          assert(
            body.messages.some(
              (m: any) => m.role === 'system' && m.content.includes(JSON.stringify(intake.text)),
            ),
          );
        } else {
          assert.notDeepEqual(body.tool_choice, {
            type: 'function',
            function: { name: 'record_subagent_disposition' },
          });
          const result = body.messages.findLast((m: any) => m.role === 'tool');
          const value = JSON.parse(result.content);
          assert.equal(value.closed, true);
          assert.equal(value.grantsAcceptance, false);
          assert(value.receiptRef);
          assert.equal(value.taskStatusChanged, false);
          assert(result.content.length < 1800);
        }
        const delta =
          calls === 1
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'pi-disposition',
                    type: 'function',
                    function: {
                      name: 'record_subagent_disposition',
                      arguments: JSON.stringify({
                        taskId: f.task.id,
                        decision: 'rework',
                        reason:
                          'The actual sealed module conflicts with current interfaces; replan remaining implementation.',
                      }),
                    },
                  },
                ],
              }
            : {
                role: 'assistant',
                content: 'Source attempt declined. The Goal remains unaccepted.',
              };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [d, finish] of [
          [delta, null],
          [{}, calls === 1 ? 'tool_calls' : 'stop'],
        ] as const)
          res.write(
            'data: ' +
              JSON.stringify({
                id: 'fixture',
                object: 'chat.completion.chunk',
                model: 'fixture',
                choices: [{ index: 0, delta: d, finish_reason: finish }],
              }) +
              '\n\n',
          );
        res.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error));
        res.writeHead(500);
        res.end('fixture error');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const contract = {
      goalId,
      contractHash: f.goal.contractHash,
      objective: f.goal.objective,
      userConstraints: [],
    };
    const agent = new Agent({
      initialState: {
        systemPrompt:
          '<lightmao-goal-contract>' +
          JSON.stringify(contract) +
          '</lightmao-goal-contract>\n' +
          JSON.stringify({ subagentIntake: intake.text }),
        model: gatewayModel('http://127.0.0.1:' + (server.address() as { port: number }).port),
        tools: f.tools,
      },
      identity: { attribution: null },
      streamFn: f.traces.wrap(owner, f.parent.id, arkStream('local-fixture-only')),
      toolExecution: 'parallel',
      onPayload: (payload) =>
        dispositionWorkRequestPayload(payload, {
          selected,
          scope: workScope,
          conversationMode: 'goal',
          needsPlanRefresh: false,
          selectedAttemptKeys,
        }),
      afterToolCall: async ({ toolCall }) => {
        if (
          toolCall.name === 'record_subagent_disposition' &&
          selected &&
          (toolCall.arguments as { taskId?: string })?.taskId === selected.candidate.taskId
        ) {
          selectedAttemptKeys.add(selected.attemptKey);
          selected = undefined;
        }
        return undefined;
      },
    });
    await agent.prompt('Review the pending implementation and continue toward the original goal.');
    assert.deepEqual(errors, []);
    assert.equal(calls, 2);
    assert.equal(
      f.service.taskSettlement(owner, f.main.id, f.task.id).sourceDisposition?.decision,
      'rework',
    );
    assert.equal(f.store.list('subagent-disposition-receipt', owner).length, 1);
    assert.equal(f.store.get<AgentGoal>('agent-goal', goalId, owner)?.status, 'active');
    assert.equal(f.service.get(owner, f.main.id, f.task.id).status, 'reported');
  },
);
