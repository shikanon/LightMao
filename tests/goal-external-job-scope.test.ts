import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentGoal, GenerationJob, Run } from '../packages/shared/types.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { goalExternalJobs } from '../apps/agent/goal-external-job-scope.ts';
import { recoveryDigest, type SubagentExecutionAttempt } from '../apps/agent/subagent-recovery.ts';

const owner = 'owner';
const project = 'project';
const session = 'session';
const goalId = 'goal';
const contract = 'a'.repeat(64);

function fixture() {
  const rows = new Map<string, unknown>();
  const reads: string[] = [];
  const key = (kind: string, id: string, scope = owner) => scope + '\0' + kind + '\0' + id;
  const put = <T extends { id: string }>(kind: string, value: T, scope = owner) =>
    rows.set(key(kind, value.id, scope), structuredClone(value));
  const store = {
    get<T>(kind: string, id: string, scope?: string): T | undefined {
      assert.equal(scope, owner, 'Every point lookup must retain the authenticated owner');
      reads.push(kind + ':' + id);
      return structuredClone(rows.get(key(kind, id))) as T | undefined;
    },
    list() {
      throw Error('Owner-wide history scan forbidden');
    },
  };
  const goal = (id = goalId, s = session): AgentGoal =>
    ({
      id,
      projectId: project,
      sessionId: s,
      contractHash: contract,
    }) as AgentGoal;
  const main = (id = 'main', g = goalId, s = session): Run => ({
    id,
    projectId: project,
    sessionId: s,
    goalId: g,
    workMode: 'goal',
    mode: 'ark',
    status: 'completed',
    startedAt: '2026-11-06T00:00:00Z',
    endedAt: '2026-11-06T00:00:01Z',
    prompt: '',
    text: '',
  });
  put('agent-goal', goal());
  put('run', main());
  put('agent-goal', goal('other-goal', 'other-session'));
  put('run', main('other-main', 'other-goal', 'other-session'));
  const runIds = new Set(['main']);
  const input = {
    store,
    ownerId: owner,
    goalId,
    projectId: project,
    sessionId: session,
    runIds,
    generations: [] as GenerationJob[],
    perception: [] as PerceptionJob[],
  };
  const perception = (extra: Record<string, unknown> = {}): PerceptionJob => ({
    id: 'native-perception',
    projectId: project,
    sessionId: session,
    runId: 'main',
    requestId: 'image-observation:original',
    purpose: 'vision',
    model: 'uninvoked',
    status: 'unknown',
    inputSha256: 'b'.repeat(64),
    inputManifest: [],
    createdAt: '2026-11-06T00:00:00Z',
    updatedAt: '2026-11-06T00:00:01Z',
    ...extra,
  });
  const generation = (extra: Record<string, unknown> = {}): GenerationJob => ({
    id: 'native-generation',
    projectId: project,
    sessionId: session,
    requestId: 'main:original-call',
    kind: 'image',
    name: 'Original',
    model: 'uninvoked',
    status: 'unknown',
    createdAt: '2026-11-06T00:00:00Z',
    updatedAt: '2026-11-06T00:00:01Z',
    ...extra,
  });
  function child(other = false) {
    const id = other ? 'other-task' : 'current-task';
    const parent = other ? 'other-main' : 'main';
    const task = {
      id,
      ownerId: owner,
      agentId: id + '-agent',
      projectId: project,
      sessionId: other ? 'other-session' : session,
      parentRunId: parent,
      goalBinding: { goalId: other ? 'other-goal' : goalId, contractHash: contract },
      runtimeAttempt: {
        id: id + '-attempt',
        number: 1,
        parentRunId: parent,
        startedAt: '2026-11-06T00:00:00Z',
      },
    } as SubAgentTask & { ownerId: string };
    const unsigned = {
      id: task.runtimeAttempt!.id,
      ownerId: owner,
      taskId: id,
      agentId: task.agentId!,
      projectId: project,
      sessionId: task.sessionId,
      goalBinding: task.goalBinding,
      attempt: task.runtimeAttempt!,
      sourceSha256: 'c'.repeat(64),
    };
    const attempt: SubagentExecutionAttempt = { ...unsigned, sha256: recoveryDigest(unsigned) };
    put('subagent-task', task);
    put('subagent-execution-attempt', attempt);
    if (!other) {
      runIds.add(id);
      runIds.add(attempt.id);
    }
    return { task, attempt };
  }
  return { rows, reads, put, goal, main, input, perception, generation, child, key };
}

test('accepted native perception with no run or local intent remains ambiguous and owner-attested', () => {
  const f = fixture(),
    original = Object.freeze(f.perception({ runId: undefined }));
  const before = JSON.stringify(original);
  const [row] = goalExternalJobs({ ...f.input, perception: [original] });
  assert.equal(row.id, original.id);
  assert.equal(row.status, 'unknown');
  assert.equal(row.runId, undefined);
  assert.equal(row.goalScope, 'ambiguous');
  assert.equal(row.goalScopeReason, 'executor_missing');
  assert.equal(row.originClass, 'authenticated-perception');
  assert.equal(row.hostAuthenticatedOwnerId, owner);
  assert.equal(JSON.stringify(original), before);
  assert.equal(f.reads.length, 1, 'Missing executor cannot trigger any history search');
});

test('current Main, legacy child Task and verified child attempt all remain in the Goal facade', () => {
  const f = fixture(),
    { task, attempt } = f.child();
  const jobs = [
    f.perception(),
    f.perception({ id: 'task-job', runId: task.id, sessionId: task.id }),
    f.perception({ id: 'attempt-job', runId: attempt.id, sessionId: task.id }),
  ];
  const before = JSON.stringify([...f.rows]);
  const rows = goalExternalJobs({ ...f.input, perception: jobs });
  assert.deepEqual(
    rows.map((r) => r.id),
    jobs.map((j) => j.id),
  );
  assert(rows.every((row) => row.goalScope === 'current'));
  assert.equal(JSON.stringify([...f.rows]), before, 'Proof is read-only, not a journal write');
  assert(f.reads.length < 20);
});

test('only proven owned other-Goal executors and explicit other projects are excluded', () => {
  const f = fixture(),
    { task, attempt } = f.child(true);
  const rows = goalExternalJobs({
    ...f.input,
    perception: [
      f.perception({ id: 'other-project', projectId: 'other-project', runId: undefined }),
      f.perception({ id: 'other-main', runId: 'other-main', sessionId: 'other-session' }),
      f.perception({ id: 'other-task', runId: task.id, sessionId: task.id }),
      f.perception({ id: 'other-attempt', runId: attempt.id, sessionId: task.id }),
      f.perception(),
    ],
  });
  assert.deepEqual(
    rows.map((row) => row.id),
    ['native-perception'],
  );
});

for (const [name, patch] of [
  ['unregistered-run', { runId: 'never-registered' }],
  ['foreign-session-conflict', { runId: 'other-main', sessionId: session }],
  ['current-executor-wrong-session', { sessionId: 'other-session' }],
  ['explicit-goal-conflict', { goalId: 'other-goal' }],
  ['explicit-task-conflict', { taskId: 'unregistered-task' }],
  ['missing-project', { projectId: undefined }],
] as const)
  test(`${name} is retained as ambiguous rather than discarded`, () => {
    const f = fixture();
    const rows = goalExternalJobs({ ...f.input, perception: [f.perception(patch)] });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].goalScope, 'ambiguous');
    assert.equal(rows[0].status, 'unknown');
  });

test('another owner cannot prove registered executor ownership', () => {
  const f = fixture();
  f.put('run', f.main('foreign-owned-main', 'other-goal', 'other-session'), 'another-owner');
  const [row] = goalExternalJobs({
    ...f.input,
    perception: [
      f.perception({
        runId: 'foreign-owned-main',
        sessionId: 'other-session',
      }),
    ],
  });
  assert.equal(row.goalScope, 'ambiguous');
  assert.equal(row.goalScopeReason, 'executor_not_verified');
});

test('explicit backend owner mismatch cannot inherit or forge a host authentication annotation', () => {
  const f = fixture();
  const job = f.perception({
    ownerId: 'foreign',
    hostAuthenticatedOwnerId: owner,
    originClass: 'authenticated-perception',
  });
  const before = JSON.stringify(job);
  const [row] = goalExternalJobs({ ...f.input, perception: [job] });
  assert.equal(row.goalScope, 'ambiguous');
  assert.equal(row.goalScopeReason, 'backend_owner_mismatch');
  assert.equal(row.hostAuthenticatedOwnerId, undefined);
  assert.equal(row.originClass, undefined);
  assert.equal(JSON.stringify(job), before);
});

test('native jobs cannot inject local origin locators ahead of host authentication', () => {
  const f = fixture();
  const hostile = {
    source: 'image-observation-intent',
    intentId: 'unrelated-local-intent',
    origin: { kind: 'image-observation-intent', id: 'unrelated-local-intent' },
    jobId: 'forged-native-alias',
    originClass: 'authenticated-generation',
    hostAuthenticatedOwnerId: 'foreign',
  };
  for (const family of ['perception', 'generations'] as const) {
    const native =
      family === 'perception'
        ? f.perception({ ...hostile, runId: undefined })
        : f.generation({ ...hostile, requestId: 'unknown-executor:original-call' });
    const before = JSON.stringify(native);
    const [row] = goalExternalJobs({ ...f.input, [family]: [native] });
    assert.equal(row.goalScope, 'ambiguous');
    for (const field of ['source', 'intentId', 'origin', 'jobId'])
      assert(!Object.hasOwn(row, field), field);
    assert.equal(row.hostAuthenticatedOwnerId, owner);
    assert.equal(
      row.originClass,
      family === 'perception' ? 'authenticated-perception' : 'authenticated-generation',
    );
    assert.equal(row.requestId, native.requestId);
    assert.equal(row.status, native.status);
    assert.equal(JSON.stringify(native), before);
  }
});

test('generation uses the original request namespace without mutating or inventing an explicit runId', () => {
  const f = fixture(),
    original = f.generation();
  const before = JSON.stringify(original);
  const [row] = goalExternalJobs({ ...f.input, generations: [original] });
  assert.equal(row.goalScope, 'current');
  assert.equal(row.originClass, 'authenticated-generation');
  assert.equal(row.runId, undefined);
  assert.equal(JSON.stringify(original), before);
  assert.equal(
    goalExternalJobs({
      ...f.input,
      generations: [
        f.generation({
          requestId: 'other-main:old-call',
          sessionId: 'other-session',
        }),
      ],
    }).length,
    0,
  );
});

for (const requestId of ['missing-namespace', ':empty-prefix', 'main:'])
  test(`generation malformed namespace ${requestId} is not proven unrelated`, () => {
    const f = fixture();
    const [row] = goalExternalJobs({ ...f.input, generations: [f.generation({ requestId })] });
    assert.equal(row.goalScope, 'ambiguous');
    assert.equal(row.goalScopeReason, 'generation_namespace_missing');
  });

test('generation namespace and explicit run conflicts remain ambiguous even when either executor is known', () => {
  const f = fixture();
  for (const [requestId, runId] of [
    ['main:call', 'other-main'],
    ['other-main:call', 'main'],
  ]) {
    const [row] = goalExternalJobs({
      ...f.input,
      generations: [f.generation({ requestId, runId })],
    });
    assert.equal(row.goalScope, 'ambiguous');
    assert.equal(row.goalScopeReason, 'generation_run_conflict');
    assert.equal(row.runId, runId);
  }
});

test('corrupt, unbound or contradictory child execution cannot certify another Goal', () => {
  for (const variant of ['digest', 'parent', 'binding', 'current-attempt-missing']) {
    const f = fixture(),
      { task, attempt } = f.child(true);
    if (variant === 'digest')
      f.put('subagent-execution-attempt', { ...attempt, sha256: 'd'.repeat(64) });
    if (variant === 'parent') f.put('subagent-task', { ...task, parentRunId: 'main' });
    if (variant === 'binding')
      f.put('subagent-task', {
        ...task,
        goalBinding: { goalId: 'other-goal', contractHash: 'd'.repeat(64) },
      });
    if (variant === 'current-attempt-missing')
      f.rows.delete(f.key('subagent-execution-attempt', attempt.id));
    const [row] = goalExternalJobs({
      ...f.input,
      perception: [
        f.perception({
          runId: attempt.id,
          sessionId: task.id,
        }),
      ],
    });
    assert.equal(row.goalScope, 'ambiguous', variant);
  }
});

test('a contradictory host run set never turns foreign scope into an exclusion', () => {
  const f = fixture();
  f.input.runIds.add('other-main');
  const [row] = goalExternalJobs({
    ...f.input,
    perception: [
      f.perception({
        runId: 'other-main',
        sessionId: 'other-session',
      }),
    ],
  });
  assert.equal(row.goalScope, 'ambiguous');
  assert.equal(row.goalScopeReason, 'host_run_set_conflict');
});

test('all native statuses and original result/source/usage fields survive without fee or acceptance edits', () => {
  const f = fixture();
  const jobs = ['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted'].map(
    (status) =>
      f.perception({
        id: status,
        status,
        sourceVersion: 'e'.repeat(64),
        usageId: 'original-usage',
        result: { summary: 'Original bounded result', observations: [], unknowns: ['unknown fee'] },
      }),
  );
  const rows = goalExternalJobs({ ...f.input, perception: jobs });
  assert.deepEqual(
    rows.map((row) => row.status),
    jobs.map((job) => job.status),
  );
  for (let i = 0; i < rows.length; i++) {
    for (const [key, value] of Object.entries(jobs[i]))
      assert.deepEqual((rows[i] as unknown as Record<string, unknown>)[key], value);
    assert.equal((rows[i] as unknown as Record<string, unknown>).fee, undefined);
  }
});

test('point reads are bounded per unique executor and later calls re-read mutable provenance', () => {
  const f = fixture();
  const jobs = Array.from({ length: 50 }, (_, n) => f.perception({ id: 'job-' + n }));
  assert.equal(goalExternalJobs({ ...f.input, perception: jobs }).length, 50);
  assert.equal(f.reads.length, 2, 'One Goal and one executor lookup, no owner-wide list');
  f.put('run', { ...f.main(), goalId: undefined });
  const [row] = goalExternalJobs({ ...f.input, perception: [f.perception()] });
  assert.equal(row.goalScope, 'ambiguous');
});

test('wrong requested Goal scope fails closed rather than claiming an empty external queue', () => {
  const f = fixture();
  assert.throws(
    () => goalExternalJobs({ ...f.input, sessionId: 'foreign-session' }),
    /owned Goal scope/,
  );
});
