import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowService } from '../apps/agent/workflows.ts';
import {
  attestGoalRecoveryHostSnapshot,
  readGoalFailureRecoveryJournal,
} from '../apps/agent/goal-failure-recovery.ts';
import { sealGoalRecoveryContext } from '../apps/agent/goal-recovery-active-context.ts';
import { goalEnvironment } from '../apps/agent/goal-observer.ts';
import { fingerprintRuntime } from '../apps/agent/runtime-identity.ts';
import { SessionService } from '../apps/agent/sessions.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { Store } from '../packages/shared/store.ts';
import type {
  AgentGoal,
  CloudBootstrap,
  GoalEvidence,
  Run,
  Session,
} from '../packages/shared/types.ts';
import type { GoalSupervisionConfig } from '../packages/shared/goal-supervision.ts';

const owner = 'review-budget-owner',
  session = 'review-budget-session',
  project = 'review-budget-project';
type Amendment = {
  id: string;
  goalId: string;
  version: number;
  previousHash: string;
  baseHash: string;
  newLimits: { maxReviews: number; maxTotalTokens: number };
  createdAt: string;
  sha256: string;
};
const rehash = (record: Amendment): Amendment => {
  const { sha256: _, ...body } = record;
  return { ...body, sha256: goalDigest(body) };
};
const assertStatus = (statusCode: number) => (error: unknown) =>
  error instanceof Error && (error as Error & { statusCode: number }).statusCode === statusCode;

async function fixture(
  fn: (context: {
    store: Store;
    service: WorkflowService;
    advance: (ms: number) => void;
    create: (config?: GoalSupervisionConfig) => AgentGoal;
    restart: () => WorkflowService;
    root: string;
    clock: () => number;
  }) => void | Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-review-budget-'));
  const path = join(root, 'db');
  let clock = Date.now();
  let store = new Store(path),
    service = new WorkflowService(store, () => clock);
  try {
    await fn({
      root,
      clock: () => clock,
      get store() {
        return store;
      },
      get service() {
        return service;
      },
      advance: (ms) => {
        clock += ms;
      },
      create: (config = {}) => {
        service.create(
          owner,
          session,
          project,
          '保留原始游戏目标与实际验收，不因预算扩展宣称完成',
          'ark',
          { maxRounds: 8, maxMinutes: 60, evidencePolicy: 'artifact' },
        );
        return service.enableSupervision(owner, session, { maxOutputTokens: 256, ...config });
      },
      restart: () => {
        store.close();
        store = new Store(path);
        service = new WorkflowService(store, () => clock);
        return service;
      },
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}
function run(goal: AgentGoal, id: string): Run {
  return {
    id,
    goalId: goal.id,
    sessionId: session,
    projectId: project,
    workMode: 'goal',
    mode: 'ark',
    prompt: goal.objective,
    text: '本轮进展已说明，尚未通过目标验收。',
    status: 'completed',
    startedAt: goal.updatedAt,
  };
}
function startReview(service: WorkflowService, goal: AgentGoal, id: string) {
  service.begin(owner, goal.id, id);
  service.finishRun(owner, run(goal, id));
  return service.startReview(owner, session, service.goal(owner, session)!.revision);
}

test('explicit review-budget extensions append a linked immutable chain without changing the original contract or paused goal state', () =>
  fixture(({ service, store, create }) => {
    const goal = create();
    const base = store.get<{ id: string; sha256: string }>(
      'goal-supervision-contract',
      goal.id,
      owner,
    )!;
    const oldTrigger = store.db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='immutable_goal_supervision_update'",
      )
      .get();
    const paused = service.control(owner, session, 'pause', goal.revision);
    const changed = service.extendReviewBudget(owner, session, paused.revision, {
      maxReviews: 24,
      maxTotalTokens: 98304,
    });
    assert.equal(changed.id, goal.id);
    assert.equal(changed.revision, paused.revision + 1);
    assert.equal(changed.status, 'paused');
    assert.equal(changed.nextRunAt, undefined);
    assert.equal(changed.completion, undefined);
    assert.equal(changed.maxRounds, goal.maxRounds);
    assert.equal(changed.maxMinutes, goal.maxMinutes);
    assert.equal(changed.activeElapsedMs, paused.activeElapsedMs);
    assert.equal(changed.supervision?.maxReviews, 24);
    assert.equal(
      changed.supervision?.maxTotalTokens,
      98304,
      'count extension need not increase the token allowance',
    );
    const twice = service.extendReviewBudget(owner, session, changed.revision, {
      maxReviews: 24,
      maxTotalTokens: 100000,
    });
    const chain = store.list<Amendment>('goal-supervision-budget', owner);
    assert.equal(chain.length, 2);
    for (let index = 0; index < chain.length; index++) {
      assert.equal(chain[index].goalId, goal.id);
      assert.equal(chain[index].id, `${goal.id}:review-budget:v${index + 1}`);
      assert.equal(chain[index].version, index + 1);
      assert.equal(chain[index].baseHash, base.sha256);
      assert.equal(chain[index].previousHash, index ? chain[index - 1].sha256 : base.sha256);
      assert.deepEqual(chain[index], rehash(chain[index]));
    }
    assert.deepEqual(chain[1].newLimits, { maxReviews: 24, maxTotalTokens: 100000 });
    assert.deepEqual(store.get('goal-supervision-contract', goal.id, owner), base);
    assert.deepEqual(
      store.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='immutable_goal_supervision_update'",
        )
        .get(),
      oldTrigger,
    );
    assert.equal(twice.status, 'paused');
    assert.deepEqual(service.due(), []);
    assert.deepEqual(service.reviewDue(), []);
    assert(service.runtimePolicy(owner, session)?.supervision);
    assert.equal(service.goal(owner, session)?.supervision?.maxTotalTokens, 100000);
  }));

test('review-budget extension rejects other owners, stale revisions, reductions, no-op changes and invalid caps atomically', () =>
  fixture(({ service, store, create }) => {
    const goal = create();
    const limits = { maxReviews: 24, maxTotalTokens: 98304 };
    assert.throws(
      () => service.extendReviewBudget('other-owner', session, goal.revision, limits),
      assertStatus(404),
    );
    assert.throws(
      () => service.extendReviewBudget(owner, 'other-session', goal.revision, limits),
      assertStatus(404),
    );
    assert.throws(
      () => service.extendReviewBudget(owner, session, goal.revision - 1, limits),
      assertStatus(409),
    );
    for (const invalid of [
      { maxReviews: 12, maxTotalTokens: 98304 },
      { maxReviews: 11, maxTotalTokens: 100000 },
      { maxReviews: 24, maxTotalTokens: 98303 },
      { maxReviews: 101, maxTotalTokens: 98304 },
      { maxReviews: 24, maxTotalTokens: 1000001 },
      { maxReviews: 24.5, maxTotalTokens: 98304 },
    ])
      assert.throws(() => service.extendReviewBudget(owner, session, goal.revision, invalid));
    assert.equal(store.list('goal-supervision-budget', owner).length, 0);
    assert.deepEqual(service.goal(owner, session), goal);
    const maximum = service.extendReviewBudget(owner, session, goal.revision, {
      maxReviews: 100,
      maxTotalTokens: 1000000,
    });
    assert.equal(maximum.supervision?.maxReviews, 100);
    assert.equal(maximum.supervision?.maxTotalTokens, 1000000);
    assert.equal(maximum.completion, undefined);
  }));

test('an unsupervised goal cannot gain review budget through an extension', () =>
  fixture(({ service, store }) => {
    const goal = service.create(owner, session, project, '没有独立监护的目标', 'ark', {});
    assert.throws(
      () =>
        service.extendReviewBudget(owner, session, goal.revision, {
          maxReviews: 24,
          maxTotalTokens: 98304,
        }),
      assertStatus(409),
    );
    assert.equal(store.list('goal-supervision-budget', owner).length, 0);
    assert.equal(service.goal(owner, session)?.supervision, undefined);
  }));

test('active main runs, running or ready reviews, and completed goals reject review-budget changes', () =>
  fixture(({ service, store, create }) => {
    const goal = create();
    const limits = { maxReviews: 24, maxTotalTokens: 98304 };
    const source = goalDigest('trusted source'),
      environment = goalDigest('trusted environment');
    const proof: GoalEvidence = {
      kind: 'file',
      ref: 'evidence.txt',
      sha256: source,
      sourceVersion: source,
      environmentVersion: environment,
      summary: 'Trusted verifier fixture',
    };
    const running = service.begin(owner, goal.id, 'main-1');
    assert.throws(
      () => service.extendReviewBudget(owner, session, running.revision, limits),
      assertStatus(409),
    );
    service.checkpoint(owner, goal.id, 'main-1', {
      phase: 'acceptance',
      sourceVersion: source,
      environmentVersion: environment,
      activeErrors: [],
      verifiedEvidence: [
        {
          kind: 'file',
          ref: proof.ref,
          sha256: source,
          sourceVersion: source,
          environmentVersion: environment,
        },
      ],
    });
    const candidate = service.complete(owner, session, [proof], goal.contractHash);
    service.finishRun(owner, run(goal, 'main-1'));
    const started = service.startReview(owner, session, service.goal(owner, session)!.revision);
    assert.throws(
      () => service.extendReviewBudget(owner, session, started.goal.revision, limits),
      assertStatus(409),
    );
    const ready = service.recordReview(
      owner,
      session,
      started.intent.id,
      {
        action: 'completion_candidate',
        candidateId: candidate.supervision!.candidate!.id,
        summary: '交由宿主核验当前证据',
      },
      { totalTokens: 20 },
    );
    assert.equal(ready.supervision?.status, 'ready');
    assert.throws(
      () => service.extendReviewBudget(owner, session, ready.revision, limits),
      assertStatus(409),
    );
    const record = service.completionCandidate(owner, session)!;
    const completed = service.finalizeCandidate(owner, session, started.intent.id, {
      contractHash: record.contractHash,
      sourceRunId: record.sourceRunId,
      sourceVersion: record.sourceVersion,
      environmentVersion: record.environmentVersion,
      evidence: record.evidence,
    });
    assert.equal(completed.status, 'completed');
    assert.throws(
      () => service.extendReviewBudget(owner, session, completed.revision, limits),
      assertStatus(409),
    );
    assert.equal(store.list('goal-supervision-budget', owner).length, 0);
  }));

test('unknown receipts, actual token fees and active time survive a review-budget extension and database restart without replay', () =>
  fixture(async (context) => {
    const goal = context.create({ maxReviews: 1, maxTotalTokens: 4096 });
    await writeFile(join(context.root, 'scene.js'), 'export const actualGameFixture = 1;\n');
    await writeFile(join(context.root, 'host.mjs'), 'export const actualHostFixture = 1;\n');
    const sessions = new SessionService({
      store: context.store,
      key: Buffer.alloc(32, 1),
      normalize: (messages) => messages,
      checkRef: () => assert.fail('this fixture has no archived tool references'),
    });
    const originalRun: Run = { ...run(goal, 'main-1'), status: 'running' };
    const originalSession: Session = {
      id: session,
      projectId: project,
      title: 'Original unknown review source fixture',
      messages: [
        {
          id: randomUUID(),
          role: 'user',
          text: originalRun.prompt,
          at: originalRun.startedAt,
          mode: 'ark',
          runId: originalRun.id,
        },
      ],
      transcript: [],
      activeRunId: originalRun.id,
      status: 'running',
      createdAt: originalRun.startedAt,
      updatedAt: originalRun.startedAt,
    };
    const traces = new TraceService(context.store);
    traces.start({ owner, project, session, run: originalRun.id }, { goalId: goal.id });
    traces.close();
    sessions.start(owner, originalSession, originalRun, () =>
      context.service.begin(owner, goal.id, originalRun.id),
    );
    context.advance(100);
    const finishedRun: Run = {
      ...originalRun,
      status: 'completed',
      endedAt: new Date(context.clock()).toISOString(),
    };
    sessions.finish(
      owner,
      {
        ...originalSession,
        activeRunId: undefined,
        status: 'idle',
        messages: [
          ...originalSession.messages,
          {
            id: randomUUID(),
            role: 'assistant',
            text: finishedRun.text,
            at: finishedRun.endedAt!,
            mode: 'ark',
            runId: finishedRun.id,
          },
        ],
      },
      finishedRun,
      () => context.service.finishRun(owner, finishedRun),
    );
    const { intent } = context.service.startReview(
      owner,
      session,
      context.service.goal(owner, session)!.revision,
    );
    context.advance(200);
    const unknown = context.service.failReview(
      owner,
      session,
      intent.id,
      '已提交请求的结果未知，不自动重试',
      { inputTokens: 30, outputTokens: 20, totalTokens: 50, durationMs: 200 },
      true,
    );
    assert.equal(unknown.status, 'interrupted');
    assert.equal(unknown.supervision?.status, 'unknown');
    const originalUnknownBytes = context.store.db
      .prepare("SELECT data FROM records WHERE kind='goal-review-result' AND id=? AND owner=?")
      .get(intent.id, owner)!.data;
    assert((originalUnknownBytes as string).includes('已提交请求的结果未知，不自动重试'));
    const extended = context.service.extendReviewBudget(owner, session, unknown.revision, {
      maxReviews: 3,
      maxTotalTokens: 4096,
    });
    assert.equal(extended.status, unknown.status);
    assert.equal(extended.supervision?.status, 'unknown');
    assert.deepEqual(extended.supervision?.lastReview, unknown.supervision?.lastReview);
    assert.equal(extended.activeElapsedMs, unknown.activeElapsedMs);
    assert.equal(extended.rounds, 1);
    assert.equal(extended.supervision?.reviewsStarted, 1);
    assert.equal(extended.supervision?.reviewsCompleted, 0);
    assert.equal(extended.supervision?.totalTokens, 50);
    context.restart();
    assert(context.service.runtimePolicy(owner, session)?.supervision);
    assert.equal(context.service.goal(owner, session)?.supervision?.maxReviews, 3);
    const restored = context.service.goal(owner, session)!;
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.supervision?.status, 'unknown');
    assert.equal(context.store.list('goal-review-intent', owner).length, 1);
    assert.deepEqual(context.service.due(), []);
    assert.deepEqual(context.service.reviewDue(), []);
    const late = context.service.recordReview(
      owner,
      session,
      intent.id,
      { action: 'continue', summary: '旧建议不自动恢复主 Agent' },
      { inputTokens: 40, outputTokens: 30, totalTokens: 70, durationMs: 400 },
    );
    assert.equal(late.supervision?.totalTokens, 70);
    assert.equal(late.supervision?.reviewsCompleted, 1);
    assert.equal(late.status, 'interrupted');
    assert.equal(late.activeElapsedMs, unknown.activeElapsedMs! + 200);
    const resumed = context.service.control(owner, session, 'resume', late.revision);
    assert.equal(context.service.failureRecovery(owner, session)?.status, 'waiting');
    assert.throws(() => context.service.begin(owner, goal.id, 'main-2'), /宿主核对仍在退避/);
    assert.deepEqual(context.service.due(), []);
    context.advance(
      Math.max(
        0,
        Date.parse(context.service.failureRecovery(owner, session)!.nextCheckAt!) - context.clock(),
      ) + 1,
    );
    assert.deepEqual(
      context.service.due(),
      [],
      'backoff expiry cannot replace fresh host verification',
    );
    const due = context.service.failureRecoveryDue().find((item) => item.sessionId === session)!;
    assert(due);
    const claim = context.service.claimFailureRecovery(
      owner,
      session,
      due.goalRevision,
      due.eventId,
    );
    assert.throws(() => context.service.begin(owner, resumed.id, 'main-2'), /宿主核对仍在退避/);
    assert.deepEqual(context.service.due(), []);
    const currentGoal = context.service.goal(owner, session)!;
    assert(context.service.runtimePolicy(owner, session));
    const sealed = sealGoalRecoveryContext({
      store: context.store,
      scope: {
        ownerId: owner,
        projectId: project,
        sessionId: session,
        goalId: currentGoal.id,
        runId: claim.sourceRunId,
        contractHash: currentGoal.contractHash!,
      },
    });
    assert.equal(sealed.verification.status, 'verified', sealed.verification.errorClass);
    assert(sealed.ref);
    const sourceBytes = await readFile(join(context.root, 'scene.js'));
    const sourceFiles = [
      { path: 'scene.js', bytes: sourceBytes.length, sha256: goalDigest(sourceBytes.toString()) },
    ];
    const runtime = await fingerprintRuntime({
      entryFile: join(context.root, 'host.mjs'),
      sourceRoots: [],
    });
    const bootstrap = {
      model: { modelId: 'same-review-budget-fixture-model', enabled: true, revision: 1 },
      permissions: { mode: 'full', revision: 1 },
      plugins: [],
      skills: [],
    } as unknown as CloudBootstrap;
    const host = attestGoalRecoveryHostSnapshot({
      version: 1,
      goalId: currentGoal.id,
      projectId: project,
      sessionId: session,
      contractHash: currentGoal.contractHash!,
      sourceRunId: claim.sourceRunId,
      observedAt: new Date(context.clock()).toISOString(),
      sourceVersion: goalDigest(sourceFiles),
      environmentVersion: goalEnvironment(
        bootstrap,
        'https://backend.example.test',
        1,
        runtime.version,
      ),
      connectivity: 'available',
      permissions: 'authorized',
      canonicalVerified: true,
      citationsVerified: sealed.verification.citationsVerified,
      quarantines: claim.quarantines,
      observationRefs: [sealed.ref],
    });
    const recovered = context.service.reconcileFailureRecovery(
      owner,
      session,
      currentGoal.revision,
      claim.claimId,
      host,
    );
    assert.equal(context.service.failureRecovery(owner, session)?.status, 'active');
    assert.equal(
      readGoalFailureRecoveryJournal(context.store, owner, recovered)?.state.claimUntil,
      undefined,
      'the host check releases its claim without cancelling the recovery journal',
    );
    assert(context.service.due().some((item) => item.id === goal.id));
    assert.equal(recovered.activeElapsedMs, late.activeElapsedMs);
    assert.equal(recovered.supervision?.totalTokens, 70);
    assert.deepEqual(context.store.list('conversation-memory', owner), []);
    assert.equal(
      context.store.db
        .prepare("SELECT data FROM records WHERE kind='goal-review-result' AND id=? AND owner=?")
        .get(intent.id, owner)!.data,
      originalUnknownBytes,
    );
    const next = startReview(context.service, goal, 'main-2');
    context.advance(50);
    const progressed = context.service.recordReview(
      owner,
      session,
      next.intent.id,
      { action: 'continue', summary: '继续实际核验，仍未完成' },
      { totalTokens: 20, durationMs: 50 },
    );
    assert.equal(progressed.id, goal.id);
    assert.equal(progressed.rounds, 2);
    assert.equal(progressed.supervision?.reviewsStarted, 2);
    assert.equal(progressed.supervision?.reviewsCompleted, 2);
    assert.equal(progressed.supervision?.totalTokens, 90);
    assert.equal(progressed.completion, undefined);
    assert.equal(
      context.store.db
        .prepare("SELECT data FROM records WHERE kind='goal-review-result' AND id=? AND owner=?")
        .get(intent.id, owner)!.data,
      originalUnknownBytes,
    );
  }));

test('advisory review settings can be extended on the same Goal without resuming a user pause', () =>
  fixture(({ service, create }) => {
    const goal = create({ maxReviews: 1 });
    const first = startReview(service, goal, 'main-1');
    service.recordReview(
      owner,
      session,
      first.intent.id,
      { action: 'continue', summary: '需要更多验证' },
      { totalTokens: 10 },
    );
    service.begin(owner, goal.id, 'main-2');
    service.finishRun(owner, run(goal, 'main-2'));
    const pending = service.goal(owner, session)!;
    const limited = service.control(owner, session, 'pause', pending.revision);
    assert.equal(limited.status, 'paused');
    const extended = service.extendReviewBudget(owner, session, limited.revision, {
      maxReviews: 2,
      maxTotalTokens: 98304,
    });
    assert.equal(extended.status, 'paused');
    assert.equal(extended.rounds, limited.rounds);
    assert.equal(extended.supervision?.reviewsStarted, 1);
    assert.equal(extended.supervision?.totalTokens, 10);
    assert.equal(extended.completion, undefined);
    assert.deepEqual(service.due(), []);
    assert.deepEqual(service.reviewDue(), []);
    service.control(owner, session, 'resume', extended.revision);
    const second = startReview(service, goal, 'main-3');
    const continued = service.recordReview(
      owner,
      session,
      second.intent.id,
      { action: 'continue', summary: '继续；预算扩展本身不是完成依据' },
      { totalTokens: 15 },
    );
    assert.equal(continued.id, goal.id);
    assert.equal(continued.supervision?.reviewsStarted, 2);
    assert.equal(continued.supervision?.totalTokens, 25);
    assert.equal(continued.completion, undefined);
    assert.deepEqual(continued.evidence, []);
  }));

test('SQL guards independently prevent overwriting or deleting budget amendments', () =>
  fixture(({ service, store, create }) => {
    const goal = create();
    service.extendReviewBudget(owner, session, goal.revision, {
      maxReviews: 24,
      maxTotalTokens: 98304,
    });
    const amendment = store.list<Amendment>('goal-supervision-budget', owner)[0];
    assert.throws(
      () => store.put('goal-supervision-budget', owner, amendment),
      /immutable goal supervision budget/,
    );
    assert.throws(
      () => store.remove('goal-supervision-budget', amendment.id, owner),
      /immutable goal supervision budget/,
    );
    assert.equal(store.list('goal-supervision-budget', owner).length, 1);
  }));

test('mutable cache expansion, rollback and changes to original interval or output limits are rejected', () =>
  fixture(({ service, store, create }) => {
    const goal = create();
    const authorized = service.extendReviewBudget(owner, session, goal.revision, {
      maxReviews: 24,
      maxTotalTokens: 98304,
    });
    for (const changed of [
      { maxReviews: 25 },
      { maxReviews: 12 },
      { maxTotalTokens: 98305 },
      { intervalRounds: 5 },
      { maxOutputTokens: 512 },
      { totalTokens: 1 },
    ]) {
      store.put('agent-goal', owner, {
        ...authorized,
        supervision: { ...authorized.supervision!, ...changed },
      });
      assert.throws(() => service.runtimePolicy(owner, session), assertStatus(409));
    }
    store.put('agent-goal', owner, authorized);
    assert(service.runtimePolicy(owner, session)?.supervision);
    assert.equal(service.goal(owner, session)?.supervision?.maxReviews, 24);
    assert.equal(store.list('goal-supervision-budget', owner).length, 1);
  }));

for (const tamper of [
  {
    name: 'invalid payload hash',
    edit: (entry: Amendment) => ({ ...entry, sha256: goalDigest('tampered') }),
  },
  {
    name: 'broken previous link',
    edit: (entry: Amendment) => rehash({ ...entry, previousHash: goalDigest('wrong ancestor') }),
  },
  {
    name: 'wrong base contract',
    edit: (entry: Amendment) => rehash({ ...entry, baseHash: goalDigest('wrong base') }),
  },
  {
    name: 'decreased limits',
    edit: (entry: Amendment) =>
      rehash({ ...entry, newLimits: { maxReviews: 11, maxTotalTokens: 98304 } }),
  },
  {
    name: 'nonincreasing limits',
    edit: (entry: Amendment) =>
      rehash({ ...entry, newLimits: { maxReviews: 12, maxTotalTokens: 98304 } }),
  },
  { name: 'missing version', edit: (entry: Amendment) => rehash({ ...entry, version: 2 }) },
])
  test(`a ${tamper.name} budget chain is rejected before and after a database restart`, () =>
    fixture((context) => {
      const goal = context.create();
      context.service.extendReviewBudget(owner, session, goal.revision, {
        maxReviews: 24,
        maxTotalTokens: 98304,
      });
      const amendment = context.store.list<Amendment>('goal-supervision-budget', owner)[0];
      // Simulate offline corruption by bypassing the SQL guard; recomputed hashes
      // still cannot justify a different base, decreasing limits, or a broken chain.
      context.store.db.exec('DROP TRIGGER immutable_goal_supervision_budget_update');
      context.store.db
        .prepare(
          "UPDATE records SET data=? WHERE kind='goal-supervision-budget' AND id=? AND owner=?",
        )
        .run(JSON.stringify(tamper.edit(amendment)), amendment.id, owner);
      assert.throws(() => context.service.runtimePolicy(owner, session), assertStatus(409));
      context.restart();
      assert.equal(context.service.goal(owner, session)?.status, 'blocked');
      assert.throws(() => context.service.runtimePolicy(owner, session), assertStatus(409));
      assert.deepEqual(context.service.due(), []);
      assert.deepEqual(context.service.reviewDue(), []);
    }));

test('failure while saving the mutable state rolls back the appended budget record in the same transaction', async (t) =>
  fixture(({ service, store, create }) => {
    const goal = create();
    const put = store.put.bind(store);
    t.mock.method(store, 'put', function <
      T extends { id: string },
    >(kind: string, recordOwner: string, value: T): T {
      if (kind === 'agent-goal') throw Error('simulated budget state persistence failure');
      return put(kind, recordOwner, value);
    });
    assert.throws(
      () =>
        service.extendReviewBudget(owner, session, goal.revision, {
          maxReviews: 24,
          maxTotalTokens: 98304,
        }),
      /simulated budget state persistence failure/,
    );
    assert.equal(store.list('goal-supervision-budget', owner).length, 0);
    assert.deepEqual(service.goal(owner, session), goal);
    t.mock.restoreAll();
    assert.equal(
      service.extendReviewBudget(owner, session, goal.revision, {
        maxReviews: 24,
        maxTotalTokens: 98304,
      }).supervision?.maxReviews,
      24,
    );
  }));
