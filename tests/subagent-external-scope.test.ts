import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../packages/shared/store.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { withProvisionalDeliveryDebt } from '../apps/agent/game-contract-format.ts';
import { subagentDigest } from '../apps/agent/subagent-no-delivery.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import {
  confirmSubagentSourceExternalScope,
  assertFreshSubagentSourceExternalScope,
  type SubagentSourceExternalInput,
  type HostPendingExternal,
} from '../apps/agent/subagent-external-scope.ts';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-source-external-')),
    path = join(dir, 'scope.sqlite'),
    store = new Store(path),
    owner = 'owner',
    project = 'root-project',
    session = 'goal-session',
    goalId = 'canonical-goal',
    contractHash = sha('canonical'),
    mainId = 'fresh-main',
    parentId = 'old-main',
    taskId = 'source-task';
  const goal: AgentGoal = {
    id: goalId,
    projectId: project,
    sessionId: session,
    objective: 'Preserve the reference and implement the original goal',
    provider: 'ark',
    status: 'active',
    currentRunId: mainId,
    contractHash,
    evidencePolicy: 'artifact',
    maxRounds: 0,
    rounds: 1200,
    noProgressRounds: 0,
    revision: 4,
    evidence: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.put('agent-goal', owner, goal);
  store.put('project', owner, { id: project, access: 'write', status: 'active' });
  const main: Run = {
    id: mainId,
    projectId: project,
    sessionId: session,
    goalId,
    status: 'running',
    mode: 'ark',
    workMode: 'goal',
    prompt: 'Continue the canonical goal',
    text: '',
    startedAt: new Date().toISOString(),
  };
  store.put('run', owner, main);
  store.put('run', owner, {
    ...main,
    id: parentId,
    status: 'completed',
    endedAt: new Date().toISOString(),
  });
  const contract = sourceImplementationDeliveryContract(['src/'], 'index.html');
  const task: SubAgentTask & { ownerId: string } = {
    id: taskId,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    parentRunId: parentId,
    window: 1,
    goalBinding: { goalId, contractHash },
    sourceBinding: {
      contractPath: 'docs/game-contract.json',
      contractSha256: sha('frozen source contract'),
      sourceSha256: sha('base'),
    },
    role: {
      id: 'implementation',
      name: 'Source-only implementation',
      kind: 'implementer',
      writePaths: ['src/'],
      capabilities: ['project'],
      deliveryContract: contract,
    },
    objective: 'Independent source module',
    acceptance: contract,
    writePaths: ['src/'],
    dependsOn: [],
    maxTurns: 4,
    turns: 150,
    status: 'reported',
    summary: 'Source only; no acceptance claim',
    leases: [],
    baseSha256: sha('base'),
    branchSha256: sha('private'),
    changes: [{ path: 'src/module.js', before: sha('before'), after: sha('after') }],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  store.put('subagent-task', owner, task);
  const traces = new TraceService(store);
  traces.start(
    { owner, project, session, run: task.id },
    { kind: 'subagent', goalId, parentTraceId: parentId },
  );
  traces.append(owner, task.id, {
    kind: 'model.request',
    name: 'actual host tool grant',
    spanId: task.id,
    payload: {
      messages: [],
      tools: ['read_file', 'write_file'].map((name) => ({ type: 'function', function: { name } })),
    },
  });
  traces.append(owner, task.id, {
    kind: 'run.finished',
    name: 'reported private source',
    spanId: task.id,
    status: 'reported',
  });
  const ro = new DatabaseSync(path, { readOnly: true });
  ro.exec('PRAGMA query_only=ON');
  const reader = {
    db: ro,
    get: <T>(kind: string, id: string, actor?: string): T | undefined => {
      const r =
        actor === undefined
          ? ro.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id)
          : ro
              .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
              .get(kind, id, actor);
      return r ? JSON.parse(String(r.data)) : undefined;
    },
    list: <T>(kind: string, actor?: string): T[] => {
      const rows =
        actor === undefined
          ? ro.prepare('SELECT data FROM records WHERE kind=?').all(kind)
          : ro.prepare('SELECT data FROM records WHERE kind=? AND owner=?').all(kind, actor);
      return rows.map((r) => JSON.parse(String(r.data)));
    },
  };
  const input = (pending: HostPendingExternal[] = []): SubagentSourceExternalInput => ({
    store: reader,
    ownerId: owner,
    task: store.get<SubAgentTask>('subagent-task', taskId, owner)!,
    goal: store.get<AgentGoal>('agent-goal', goalId, owner)!,
    mainRunId: mainId,
    decision: 'reject',
    pending,
    pendingComplete: true,
    backendOrigin: 'http://127.0.0.1:4318',
    activity: {
      workerAttached: false,
      workerStarted: false,
      merging: false,
      cancellationRequested: false,
    },
  });
  const image = (runId = parentId, extra: Record<string, unknown> = {}): HostPendingExternal => {
    const id = sha('image-' + runId + JSON.stringify(extra));
    store.put('image-observation-intent', owner, {
      id,
      projectId: project,
      sessionId: session,
      runId,
      sourceVersion: sha('same-source'),
      ...extra,
    });
    return {
      id: 'image-observation:' + id,
      requestId: 'image-observation:' + id,
      source: 'image-observation-intent',
      intentId: id,
      status: 'unknown',
    };
  };
  t.after(async () => {
    ro.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { store, reader, owner, project, session, goal, main, task, traces, input, image };
}

test('real read-only Store proves old Main image unknown is unrelated while preserving its unknown and source-only limits', async (t) => {
  const f = await fixture(t),
    pending = f.image(),
    before = subagentDigest(f.store.list('image-observation-intent', f.owner)),
    allBefore = subagentDigest(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all());
  const o = f.input([pending]),
    proof = confirmSubagentSourceExternalScope(o);
  assert(proof.confirmed, JSON.stringify(proof.reasons));
  assert.equal(proof.classifications[0].relation, 'unrelated');
  assert.equal(proof.classifications[0].registeredRun?.id, 'old-main');
  assert.equal(proof.classifications[0].status, 'unknown');
  assert(proof.readinessKey);
  assert.equal(assertFreshSubagentSourceExternalScope(proof, o), true);
  assert.equal(subagentDigest(f.store.list('image-observation-intent', f.owner)), before);
  assert.equal(
    subagentDigest(f.store.db.prepare('SELECT * FROM records ORDER BY kind,id').all()),
    allBefore,
  );
  assert.equal(proof.grantsReplay, false);
  assert.equal(proof.grantsCompletion, false);
  assert.equal(proof.grantsPermissions, false);
  assert.equal(proof.taskSettled, false);
  assert.equal(proof.feeState, 'not-assessed');
  assert.throws(
    () => assertFreshSubagentSourceExternalScope(JSON.parse(JSON.stringify(proof)), o),
    /Untrusted/,
  );
});

test('the exact host provisional note preserves source closure eligibility without erasing other delivery obligations', async (t) => {
  const f = await fixture(t);
  const pending = f.image();
  const setDelivery = (deliveryContract: string, acceptance = deliveryContract) => {
    f.store.put('subagent-task', f.owner, {
      ...f.task,
      role: { ...f.task.role, deliveryContract },
      acceptance,
    });
  };
  const provisional = withProvisionalDeliveryDebt(f.task.acceptance);
  setDelivery(provisional);
  const o = f.input([pending]);
  const proof = confirmSubagentSourceExternalScope(o);
  assert(proof.confirmed, JSON.stringify(proof.reasons));
  assert.equal(proof.classifications[0].relation, 'unrelated');
  assert.equal(assertFreshSubagentSourceExternalScope(proof, o), true);
  assert.equal(proof.taskSettled, false);
  assert.equal(proof.grantsCompletion, false);
  assert.equal(proof.grantsReplay, false);

  for (const [contract, acceptance] of [
    [provisional + '\nAn independent review report is also required.', undefined],
    [provisional, f.task.acceptance],
  ] as const) {
    setDelivery(contract, acceptance);
    const denied = confirmSubagentSourceExternalScope(f.input([pending]));
    assert.equal(denied.confirmed, false);
    assert(denied.reasons.includes('source_only_execution_unverified'));
  }
});

test('readiness is stable across unrelated requests, new Main, defer metadata and source-independent Task summaries', async (t) => {
  const f = await fixture(t),
    first = confirmSubagentSourceExternalScope(f.input([f.image()]));
  assert(first.confirmed);
  f.store.put('run', f.owner, {
    ...f.main,
    id: 'another-main',
    status: 'completed',
    endedAt: new Date().toISOString(),
  });
  const second = confirmSubagentSourceExternalScope(f.input([f.image(), f.image('another-main')]));
  assert(second.confirmed);
  assert.notEqual(second.causalEvidenceKey, first.causalEvidenceKey);
  assert.equal(second.readinessKey, first.readinessKey);
  const main = { ...f.main, id: 'later-main' };
  f.store.put('run', f.owner, main);
  f.store.put('agent-goal', f.owner, { ...f.goal, currentRunId: main.id, revision: 99 });
  f.store.put('subagent-task', f.owner, {
    ...f.task,
    summary: 'Another report wording',
    updatedAt: new Date(Date.now() + 999).toISOString(),
  });
  const o = f.input([f.image()]);
  o.mainRunId = main.id;
  const third = confirmSubagentSourceExternalScope(o);
  assert(third.confirmed);
  assert.equal(third.readinessKey, first.readinessKey);
  assert.equal(third.decision, 'reject');
});

for (const variant of [
  'task-run',
  'private-session',
  'private-project',
  'missing-run',
  'foreign-main',
  'foreign-owner',
  'dto-conflict',
  'missing-origin',
  'missing-row',
  'wrong-row-sha',
  'conflicting-task-run',
] as const)
  test('unknown ' + variant + ' is retained and cannot confirm source closure', async (t) => {
    const f = await fixture(t);
    let pending = f.image();
    if (variant === 'task-run') pending = f.image(f.task.id);
    if (variant === 'private-session')
      pending = f.image('old-main', { runId: undefined, sessionId: f.task.id });
    if (variant === 'private-project')
      pending = f.image('old-main', { runId: undefined, projectId: f.task.id });
    if (variant === 'missing-run') pending = f.image('old-main', { runId: undefined });
    if (variant === 'foreign-main') {
      f.store.put('run', f.owner, { ...f.main, id: 'foreign-main', goalId: 'another-goal' });
      pending = f.image('foreign-main');
    }
    if (variant === 'foreign-owner') pending = f.image('old-main', { ownerId: 'foreign' });
    if (variant === 'dto-conflict') pending = { ...pending, runId: f.task.id };
    if (variant === 'missing-origin')
      pending = {
        id: 'unknown-public-job',
        status: 'unknown',
        projectId: f.project,
        sessionId: f.session,
      };
    if (variant === 'missing-row') pending = { ...pending, intentId: 'missing' };
    if (variant === 'wrong-row-sha')
      pending = {
        ...pending,
        origin: {
          kind: 'image-observation-intent',
          id: pending.intentId!,
          sha256: sha('not-original'),
        },
      };
    if (variant === 'conflicting-task-run') pending = f.image('old-main', { sessionId: f.task.id });
    const proof = confirmSubagentSourceExternalScope(f.input([pending]));
    assert.equal(proof.confirmed, false);
    assert.equal(proof.readinessKey, undefined);
    assert.equal(proof.classifications.length, 1);
    assert.equal(proof.classifications[0].status, 'unknown');
    assert.notEqual(proof.classifications[0].relation, 'unrelated');
  });

for (const variant of [
  'pending-incomplete',
  'media-role',
  'legacy-contract',
  'undeclared-tool',
  'active-worker',
  'live-lease',
  'unknown-local-tool',
  'paused',
  'credit-unknown',
  'integrate-requested',
  'foreign-task',
  'fake-runtime-attempt',
] as const)
  test('host/source boundary ' + variant + ' never grants closure', async (t) => {
    const f = await fixture(t);
    const o = f.input([f.image()]);
    if (variant === 'pending-incomplete') o.pendingComplete = false;
    if (variant === 'media-role') {
      f.store.put('subagent-task', f.owner, {
        ...f.task,
        role: { ...f.task.role, capabilities: ['project', 'image'] },
      });
      o.task = f.store.get('subagent-task', f.task.id, f.owner)!;
    }
    if (variant === 'legacy-contract') {
      f.store.put('subagent-task', f.owner, {
        ...f.task,
        role: { ...f.task.role, deliveryContract: undefined },
      });
      o.task = f.store.get('subagent-task', f.task.id, f.owner)!;
    }
    if (variant === 'undeclared-tool') {
      const head = f.store.get<any>('trace-head', f.task.id, f.owner)!;
      const events = f.store
        .list<any>('trace-event', f.owner)
        .filter((e) => e.traceId === f.task.id);
      const request = events.find((e) => e.kind === 'model.request')!;
      const p = f.store.get<any>('trace-payload', request.payloadRef, f.owner)!;
      f.store.put('trace-payload', f.owner, {
        ...p,
        text: p.text.replace('write_file', 'generate_image'),
      });
      assert(head);
    }
    if (variant === 'active-worker') o.activity.workerAttached = true;
    if (variant === 'live-lease')
      f.store.put('shared-lease', f.owner, {
        id: 'lease',
        projectId: f.project,
        holder: f.task.id,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      });
    if (variant === 'unknown-local-tool')
      new ToolContextArchive(f.store).begin(
        { ownerId: f.owner, projectId: f.task.id, sessionId: f.task.id, runId: f.task.id },
        {
          id: 'unknown-actual-call',
          name: 'write_file',
          arguments: { path: 'src/module.js', content: 'unknown' },
        },
        new Date().toISOString(),
      );
    if (variant === 'paused') f.store.put('agent-goal', f.owner, { ...f.goal, status: 'paused' });
    if (variant === 'credit-unknown')
      f.store.put('agent-goal', f.owner, { ...f.goal, creditState: { status: 'unknown' } });
    if (variant === 'integrate-requested') (o as any).decision = 'integrate_requested';
    if (variant === 'foreign-task') o.task = { ...o.task, sessionId: 'foreign' };
    if (variant === 'fake-runtime-attempt') {
      f.store.put('subagent-task', f.owner, {
        ...f.task,
        runtimeAttempt: {
          id: 'foreign-attempt',
          number: 1,
          parentRunId: 'old-main',
          startedAt: new Date().toISOString(),
        },
      });
      o.task = f.store.get('subagent-task', f.task.id, f.owner)!;
    }
    const proof = confirmSubagentSourceExternalScope(o);
    assert.equal(proof.confirmed, false, variant);
    assert.equal(proof.readinessKey, undefined);
    assert.equal(proof.grantsCompletion, false);
  });

test('native authenticated jobs retain Task/private/unknown identity and require registered run scope', async (t) => {
  const f = await fixture(t);
  const native: HostPendingExternal = {
    id: 'native-perception-job',
    status: 'unknown',
    projectId: f.project,
    sessionId: f.session,
    runId: 'old-main',
    requestId: 'native-request',
    originClass: 'authenticated-perception',
    hostAuthenticatedOwnerId: f.owner,
  };
  assert(confirmSubagentSourceExternalScope(f.input([native])).confirmed);
  for (const change of [
    { hostAuthenticatedOwnerId: 'foreign' },
    { hostAuthenticatedOwnerId: undefined },
    { runId: undefined },
    { runId: undefined, sessionId: f.task.id },
    { runId: 'unregistered' },
    { runId: 'old-main', projectId: 'foreign-project' },
  ]) {
    const proof = confirmSubagentSourceExternalScope(f.input([{ ...native, ...change }]));
    assert.equal(proof.confirmed, false, JSON.stringify(change));
  }
  const generation = {
    ...native,
    id: 'native-generation',
    originClass: 'authenticated-generation' as const,
    runId: undefined,
    requestId: 'old-main:actual-call',
  };
  assert(confirmSubagentSourceExternalScope(f.input([generation])).confirmed);
  assert.equal(
    confirmSubagentSourceExternalScope(
      f.input([{ ...generation, requestId: f.task.id + ':actual-call' }]),
    ).confirmed,
    false,
  );
});

test('original generation reservation needs real Goal namespace and host tool call; prompt-review sealed identities are independently checked', async (t) => {
  const f = await fixture(t),
    archive = new ToolContextArchive(f.store),
    requestId = 'old-main:original-generation-call';
  archive.begin(
    { ownerId: f.owner, projectId: f.project, sessionId: f.session, runId: 'old-main' },
    {
      id: 'original-generation-call',
      name: 'generate_image',
      arguments: { prompt: 'fixture only' },
    },
    new Date().toISOString(),
  );
  f.store.put('generation-budget-reservation', f.owner, {
    id: requestId,
    scope: f.goal.id,
    kind: 'image',
    submitted: true,
    acknowledged: false,
  });
  const pending: HostPendingExternal = {
    id: requestId,
    requestId,
    status: 'unknown',
    source: 'unreconciled-local-generation-intent',
  };
  assert(confirmSubagentSourceExternalScope(f.input([pending])).confirmed);
  f.store.put('generation-budget-reservation', f.owner, {
    id: requestId,
    scope: 'foreign-goal',
    kind: 'image',
    submitted: true,
  });
  assert.equal(confirmSubagentSourceExternalScope(f.input([pending])).confirmed, false);
  const id = sha('prompt-intent'),
    context = {
      version: 'asset-prompt-fidelity-v2',
      stage: 'asset_production',
      goalId: f.goal.id,
      contractHash: f.goal.contractHash,
      prompt: 'preserve reference',
      promptSha256: sha('preserve reference'),
    },
    value = {
      id,
      ownerId: f.owner,
      projectId: f.project,
      sessionId: f.session,
      goalSessionId: f.session,
      runId: 'old-main',
      goalId: f.goal.id,
      contractHash: f.goal.contractHash,
      backend: 'http://127.0.0.1:4318',
      requestId: 'asset-prompt-review:' + id,
      context,
      contextSha256: subagentDigest(context),
    };
  f.store.put('generation-prompt-review-intent', f.owner, {
    id,
    sha256: subagentDigest(value),
    value,
  });
  const review: HostPendingExternal = {
    id: value.requestId,
    requestId: value.requestId,
    status: 'unknown',
    source: 'generation-prompt-review',
    origin: { kind: 'generation-prompt-review-intent', id },
  };
  assert(confirmSubagentSourceExternalScope(f.input([review])).confirmed);
  f.store.put('generation-prompt-review-intent', f.owner, {
    id,
    sha256: subagentDigest(value),
    value: { ...value, runId: f.task.id },
  });
  assert.equal(confirmSubagentSourceExternalScope(f.input([review])).confirmed, false);
});

test('proof freshness rejects changed origins/Main and never accepts a model/JSON copy', async (t) => {
  const f = await fixture(t),
    p = f.image(),
    o = f.input([p]),
    proof = confirmSubagentSourceExternalScope(o);
  assert(proof.confirmed);
  assertFreshSubagentSourceExternalScope(proof, o);
  const original = f.store.get<any>('image-observation-intent', p.intentId!, f.owner);
  f.store.put('image-observation-intent', f.owner, { ...original, jobId: 'new-original-receipt' });
  assert.throws(() => assertFreshSubagentSourceExternalScope(proof, o), /intent changed/);
  const fresh = confirmSubagentSourceExternalScope(o);
  assert(fresh.confirmed);
  f.store.put('run', f.owner, { ...f.main, status: 'completed' });
  assert.throws(() => assertFreshSubagentSourceExternalScope(fresh, o), /stale/);
});

test('visual-comparison exact original locator keeps its request namespace and never treats comparison as acceptance', async (t) => {
  const f = await fixture(t),
    id = 'comparison:game-comparison-v1:' + sha('comparison');
  f.store.put('visual-comparison-intent', f.owner, {
    id,
    requestId: id,
    projectId: f.project,
    sessionId: f.session,
    runId: 'old-main',
    sourceVersion: sha('source'),
    referenceVersion: sha('reference'),
  });
  const proof = confirmSubagentSourceExternalScope(
    f.input([
      { id, requestId: id, status: 'unknown', source: 'visual-comparison-intent', intentId: id },
    ]),
  );
  assert(proof.confirmed);
  assert.equal(proof.classifications[0].status, 'unknown');
  assert.equal(proof.grantsCompletion, false);
});

for (const change of ['goal', 'project', 'session', 'decision'] as const)
  test('fresh proof cannot be adopted by another ' + change, async (t) => {
    const f = await fixture(t),
      o = f.input([f.image()]),
      proof = confirmSubagentSourceExternalScope(o);
    assert(proof.confirmed);
    const edited = { ...o, goal: { ...o.goal } };
    if (change === 'goal') edited.goal.id = 'another-goal';
    if (change === 'project') edited.goal.projectId = 'another-project';
    if (change === 'session') edited.goal.sessionId = 'another-session';
    if (change === 'decision') edited.decision = 'rework';
    assert.throws(() => assertFreshSubagentSourceExternalScope(proof, edited), /Untrusted/);
  });

for (const conflict of ['intentId', 'source', 'ownerId', 'goalScope'] as const)
  test('an explicit local origin cannot override conflicting ' + conflict, async (t) => {
    const f = await fixture(t),
      pending = f.image();
    pending.origin = { kind: 'image-observation-intent', id: pending.intentId! };
    if (conflict === 'intentId') pending.intentId = 'another-intent';
    if (conflict === 'source') pending.source = 'visual-assessment-intent';
    if (conflict === 'ownerId') pending.ownerId = 'foreign';
    if (conflict === 'goalScope') pending.goalScope = 'ambiguous';
    const proof = confirmSubagentSourceExternalScope(f.input([pending]));
    assert.equal(proof.confirmed, false);
    assert.equal(proof.classifications[0].relation, 'ambiguous');
  });

test('Task effects use indexed scope queries without listing historical tool/native records', async (t) => {
  const f = await fixture(t),
    originalList = f.reader.list.bind(f.reader);
  f.reader.list = (kind, actor) => {
    assert(
      !['tool-detail', 'engine-job', 'playtest'].includes(kind),
      'whole owner JSON history must not be listed',
    );
    return originalList(kind, actor);
  };
  assert(confirmSubagentSourceExternalScope(f.input([f.image()])).confirmed);
  new ToolContextArchive(f.store).begin(
    { ownerId: f.owner, projectId: f.task.id, sessionId: f.task.id, runId: f.task.id },
    {
      id: 'still-running',
      name: 'write_file',
      arguments: { path: 'src/module.js', content: 'unknown' },
    },
    new Date().toISOString(),
  );
  const blocked = confirmSubagentSourceExternalScope(f.input([f.image()]));
  assert.equal(blocked.confirmed, false);
  assert(blocked.localTaskEffects.some((e) => e.kind === 'tool-detail' && e.status === 'running'));
});

test('actual prompt-review head UUID DTO binds sealed intent/head/receipt rather than trusting the jobId alias', async (t) => {
  const f = await fixture(t),
    intentId = sha('real-shaped-prompt'),
    requestId = 'asset-prompt-review:' + intentId,
    context = {
      version: 'asset-prompt-fidelity-v2',
      stage: 'asset_production',
      goalId: f.goal.id,
      contractHash: f.goal.contractHash,
    },
    value = {
      id: intentId,
      ownerId: f.owner,
      projectId: f.project,
      sessionId: f.session,
      goalSessionId: f.session,
      runId: 'old-main',
      goalId: f.goal.id,
      contractHash: f.goal.contractHash,
      backend: 'http://127.0.0.1:4318',
      requestId,
      context,
      contextSha256: subagentDigest(context),
    },
    jobId = randomUUID();
  f.store.put('generation-prompt-review-intent', f.owner, {
    id: intentId,
    sha256: subagentDigest(value),
    value,
  });
  const pending: HostPendingExternal = {
    id: jobId,
    jobId,
    requestId,
    intentId,
    status: 'unknown',
    source: 'generation-prompt-review',
    origin: { kind: 'generation-prompt-review-intent', id: intentId },
  };
  assert.equal(
    confirmSubagentSourceExternalScope(f.input([pending])).confirmed,
    false,
    'a claimed alias without the original Head is unknown',
  );
  const job = {
      id: jobId,
      requestId,
      projectId: f.project,
      sessionId: f.session,
      runId: 'old-main',
      status: 'running',
    },
    receiptValue = { intentId, job },
    receiptRef = subagentDigest(receiptValue),
    head = { id: intentId, jobId, receiptRef };
  f.store.put('generation-prompt-review-receipt', f.owner, {
    id: receiptRef,
    sha256: subagentDigest(receiptValue),
    value: receiptValue,
  });
  f.store.put('generation-prompt-review-head', f.owner, head);
  const o = f.input([pending]),
    proof = confirmSubagentSourceExternalScope(o);
  assert(proof.confirmed, JSON.stringify(proof.reasons));
  assert.equal(proof.classifications[0].relation, 'unrelated');
  assert.equal(proof.classifications[0].status, 'unknown');
  assert.equal(proof.observedOrigins.length, 3);
  assertFreshSubagentSourceExternalScope(proof, o);
  f.store.put('generation-prompt-review-head', f.owner, { ...head, jobId: randomUUID() });
  assert.equal(confirmSubagentSourceExternalScope(o).confirmed, false);
  assert.throws(() => assertFreshSubagentSourceExternalScope(proof, o), /intent changed/);
  f.store.put('generation-prompt-review-head', f.owner, head);
  const wrong = { intentId, job: { ...job, runId: f.task.id } };
  f.store.put('generation-prompt-review-receipt', f.owner, {
    id: receiptRef,
    sha256: subagentDigest(wrong),
    value: wrong,
  });
  assert.equal(confirmSubagentSourceExternalScope(o).confirmed, false);
});
