import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, ChatMessage, Run } from '../packages/shared/types.ts';
import type { GoalReviewResult as ExecutionResult } from '../packages/shared/goal-supervision.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import {
  assessGoalReviewBlockingBasis,
  mainReviewSnapshot,
  type MainExecutionAuthority,
} from '../apps/agent/goal-review-host.ts';
import { adoptGoalReviewNeedsUser } from '../apps/agent/goal-review-adoption.ts';
import {
  auditSettledGoalReviewNeedsUser,
  type SettledGoalReviewNeedsUserAuditOptions,
} from '../apps/agent/goal-review-settled-audit.ts';
import {
  parseGoalReviewResult,
  reviewHash,
  type GoalReviewInput,
  type GoalReviewResult,
} from '../apps/agent/goal-supervisor-protocol.ts';

const owner = 'needs-user-owner',
  project = 'needs-user-project',
  session = 'needs-user-session';
const source = 'a'.repeat(64),
  environment = 'b'.repeat(64);
const clone = <T>(value: T): T => structuredClone(value);
const nativeBase: GoalReviewResult = {
  action: 'needs_user',
  summary: '最新主干表示常规验证失败，尚未达到原目标。',
  question: '是否允许继续在原授权范围内诊断、最小修复并重新验证？',
  newAttempts: [
    {
      hypothesis: '先区分实际失败与参数错误。',
      steps: ['读取当前完整回执', '按实际状态做最小复现'],
      successSignal: '取得可定位的首个失败。',
    },
    {
      hypothesis: '可在既有权限内纠错。',
      steps: ['核对当前源码', '最小修改后实际重验'],
      successSignal: '同源实测支持修复或明确下一差距。',
    },
  ],
  completionAssessment: {
    status: 'not_ready',
    explanation: '未满足完成标准。',
    missingEvidence: ['当前版本的真实验证'],
  },
};
const projectResult = (native: GoalReviewResult): ExecutionResult => ({
  action: native.action,
  summary: native.summary + (native.question ? '\n' + native.question : ''),
  alternatives: native.newAttempts.map(
    (a) => a.hypothesis + '；尝试：' + a.steps.join(' → ') + '；判断：' + a.successSignal,
  ),
  ...(native.candidateId ? { candidateId: native.candidateId } : {}),
  ...(native.blockingBasis ? { blockingBasis: native.blockingBasis } : {}),
});

function fixture(t: TestContext, native: GoalReviewResult = clone(nativeBase)) {
  const directory = mkdtempSync(join(tmpdir(), 'lm-review-needs-user-')),
    store = new Store(join(directory, 'private.sqlite'));
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let clock = Date.parse('2026-11-05T00:00:00.000Z');
  const service = new WorkflowService(store, () => clock),
    objective = '持续实施并实际验证目标；最终发布名称由我决定。';
  const messages: ChatMessage[] = [
    {
      id: 'user-message',
      role: 'user',
      text: objective,
      mode: 'ark',
      at: new Date(clock).toISOString(),
    },
    {
      id: 'main-message',
      role: 'assistant',
      text: '当前常规验证失败，需要读取真实回执后局部纠错。',
      mode: 'ark',
      at: new Date(clock).toISOString(),
    },
    {
      id: 'supervisor-message',
      role: 'user',
      origin: 'goal-supervisor',
      text: '伪用户保留决定权的旧监护文字。',
      mode: 'ark',
      at: new Date(clock).toISOString(),
    },
  ];
  store.put('session', owner, { id: session, projectId: project, messages });
  service.create(owner, session, project, objective, 'ark', { evidencePolicy: 'playtest' });
  const created = service.enableSupervision(owner, session);
  service.begin(owner, created.id, 'main-run');
  service.checkpoint(owner, created.id, 'main-run', {
    phase: 'start',
    sourceVersion: source,
    environmentVersion: environment,
  });
  service.checkpoint(owner, created.id, 'main-run', {
    phase: 'tool',
    sourceVersion: source,
    environmentVersion: environment,
    operation: {
      name: 'run_browser_playtest',
      argsSha256: goalDigest('one real failed attempt'),
      succeeded: false,
    },
  });
  const run: Run = {
    id: 'main-run',
    goalId: created.id,
    projectId: project,
    sessionId: session,
    mode: 'ark',
    workMode: 'goal',
    status: 'completed',
    prompt: objective,
    text: messages[1].text,
    startedAt: new Date(clock).toISOString(),
    endedAt: new Date(clock).toISOString(),
  };
  store.put('run', owner, run);
  service.finishRun(owner, run);
  const authority: MainExecutionAuthority = {
    sourceRunId: run.id,
    observedAt: new Date(clock).toISOString(),
    permissionMode: 'full',
    permissionRevision: 0,
    projectAccess: 'write',
    authorizedTools: ['read_file', 'edit_file', 'run_browser_playtest', 'inspect_playtest_capture'],
    pendingCapabilityRequests: [],
    externalReceipts: 'none',
  };
  let snapshot = mainReviewSnapshot(service.goal(owner, session)!, undefined, messages, authority);
  const { intent } = service.startReview(owner, session, service.goal(owner, session)!.revision);
  clock += 100;
  const fresh: MainExecutionAuthority = {
    ...clone(authority),
    observedAt: new Date(clock).toISOString(),
  };
  const archive = (input = snapshot, result = native) => {
    snapshot = input;
    native = result;
    const text = JSON.stringify(input),
      responseText = JSON.stringify(result);
    store.put('goal-review-input', owner, {
      id: intent.id,
      goalId: created.id,
      projectId: project,
      sessionId: session,
      runId: run.id,
      contractHash: intent.contractHash,
      sourceVersion: source,
      environmentVersion: environment,
      text,
      sha256: reviewHash(text),
      bytes: Buffer.byteLength(text),
    });
    store.put('goal-review-response', owner, {
      id: intent.id,
      goalId: created.id,
      runId: run.id,
      text: responseText,
      sha256: reviewHash(responseText),
      bytes: Buffer.byteLength(responseText),
    });
    store.put('goal-review-submission', owner, {
      id: intent.id,
      runId: run.id,
      state: 'returned',
      usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
    });
  };
  archive();
  const getGoal = () => service.goal(owner, session)!;
  return {
    store,
    service,
    intent,
    fresh,
    messages,
    getGoal,
    archive,
    get snapshot() {
      return snapshot;
    },
    get native() {
      return native;
    },
    now: () => clock,
    apply: (authority = fresh, projection = projectResult(native)) =>
      service.recordReview(
        owner,
        session,
        intent.id,
        projection,
        { inputTokens: 40, outputTokens: 20, totalTokens: 60, durationMs: 100 },
        { needsUserAuthority: authority },
      ),
    raw: (kind: string) =>
      (
        store.db
          .prepare('SELECT data FROM records WHERE kind=? AND id=? AND owner=?')
          .get(kind, intent.id, owner) as { data: string } | undefined
      )?.data,
    replaceGoal: (fn: (g: AgentGoal) => AgentGoal) =>
      store.put('agent-goal', owner, fn(clone(getGoal()))),
  };
}

test('a false permission question derives one sealed scheduling policy while preserving native question, every attempt, counters and fees', (t) => {
  const f = fixture(t),
    before = f.getGoal(),
    runtime = clone(before.runtime),
    input = f.raw('goal-review-input'),
    response = f.raw('goal-review-response'),
    native = clone(f.native);
  const assessment = assessGoalReviewBlockingBasis({
    input: f.snapshot,
    result: f.native,
    goal: before,
    authority: f.fresh,
    now: f.now(),
  });
  assert.equal(assessment.canAdopt, true);
  const adopted = adoptGoalReviewNeedsUser(f.native, assessment);
  assert.equal(adopted.executionAction, 'change_strategy');
  const next = f.apply(),
    receipt = f.service.reviewAdoption(owner, session, f.intent.id)!;
  assert.equal(next.status, 'active');
  assert.equal(next.supervision?.lastReview?.action, 'needs_user');
  assert.equal(next.supervision?.lastReview?.summary, projectResult(native).summary);
  assert.equal(next.runtime?.action, 'change_strategy');
  assert.equal(next.runtime?.strategyAttempt?.reviewId, f.intent.id);
  assert.equal(receipt.sourceAction, 'needs_user');
  assert.equal(receipt.executionAction, 'change_strategy');
  assert.equal(receipt.applied, true);
  assert.equal(receipt.nativeResultChanged, false);
  assert.equal(receipt.grantsAcceptance, false);
  assert.equal(receipt.grantsNewPermission, false);
  assert.deepEqual(receipt.nativeResult, native);
  assert.deepEqual(f.native, native);
  assert.equal(f.raw('goal-review-input'), input);
  assert.equal(f.raw('goal-review-response'), response);
  assert.equal(next.contractHash, before.contractHash);
  assert.deepEqual(next.userConstraints, before.userConstraints);
  assert.deepEqual(next.evidence, before.evidence);
  for (const key of [
    'noProgressCheckpoints',
    'repeatedFailure',
    'readCoverage',
    'observedResults',
    'executionResults',
    'activeErrors',
    'verifiedEvidence',
    'sourceVersion',
    'environmentVersion',
  ] as const)
    assert.deepEqual(next.runtime?.[key], runtime?.[key], key + ' is not reset');
  assert.equal(next.supervision?.reviewsStarted, before.supervision?.reviewsStarted);
  assert.equal(next.supervision?.reviewsCompleted, before.supervision!.reviewsCompleted + 1);
  assert.equal(next.supervision?.totalTokens, before.supervision!.totalTokens + 60);
  assert.equal(next.completion, undefined);
  assert.equal(next.creditState, undefined, 'No backend balance is invented');
  assert.equal(next.supervision?.candidate, undefined);
  assert.equal(f.service.strategyAttempts(owner, session).length, 1);
  assert.equal(
    f.service.runtimePolicy(owner, session)?.hostReviewAdoption?.nativeQuestionStatus,
    'not_adopted_as_blocker',
  );
  assert(next.reason?.includes('宿主未核到'));
  const settled = f.store.get<any>('goal-review-result', f.intent.id, owner)!;
  assert.equal(settled.result.action, 'needs_user');
  assert.equal(settled.executionResult.action, 'change_strategy');
  assert.throws(() => f.store.put('goal-review-adoption', owner, receipt), /immutable/);
  assert.throws(
    () =>
      f.store.db
        .prepare("DELETE FROM records WHERE kind='goal-review-adoption' AND id=?")
        .run(f.intent.id),
    /immutable/,
  );
  assert.equal(f.service.reviewAdoption('foreign-owner', session, f.intent.id), undefined);
  assert.throws(() => f.service.reviewAdoption(owner, 'foreign-session', f.intent.id));
});

test('unsupported typed bases can hand concrete existing attempts back to Main; a single ordinary failure is not a loop gate', async (t) => {
  for (const basis of [
    { kind: 'permission', requestId: 'not-a-pending-request' },
    { kind: 'external_receipt', status: 'unknown' },
    { kind: 'exclusive_user_decision', pointer: '/conversation/1', quote: '当前常规验证失败' },
  ] as const)
    await t.test(basis.kind, (t) => {
      const f = fixture(t, { ...clone(nativeBase), blockingBasis: basis });
      assert.equal(f.getGoal().runtime?.repeatedFailure, 1);
      assert.equal(f.getGoal().runtime?.action, 'continue');
      assert.equal(f.apply().status, 'active');
      assert.deepEqual(
        f.service.reviewAdoption(owner, session, f.intent.id)?.nativeResult.blockingBasis,
        basis,
      );
    });
});

test('real pending permission, external unknown and exact user-reserved decisions retain needs_user', async (t) => {
  for (const kind of ['permission', 'external', 'user'] as const)
    await t.test(kind, (t) => {
      const f = fixture(t),
        input = clone(f.snapshot),
        authority = clone(f.fresh),
        native = clone(nativeBase);
      if (kind === 'permission') {
        const request = f.service.request(
          owner,
          session,
          project,
          'real-plugin',
          'A real capability is waiting.',
        );
        input.hostExecution!.pendingCapabilityRequests = authority.pendingCapabilityRequests = [
          { id: request.id, pluginId: request.pluginId },
        ];
        native.blockingBasis = { kind: 'permission', requestId: request.id };
      } else if (kind === 'external') {
        input.hostExecution!.externalReceipts = authority.externalReceipts = 'unknown';
        native.blockingBasis = { kind: 'external_receipt', status: 'unknown' };
      } else
        native.blockingBasis = {
          kind: 'exclusive_user_decision',
          pointer: '/conversation/0',
          quote: '最终发布名称由我决定',
        };
      f.archive(input, native);
      assert.equal(f.apply(authority).status, 'blocked');
      assert.equal(f.getGoal().supervision?.status, 'needs_user');
      assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
      assert.deepEqual(f.getGoal().supervision?.lastReview?.blockingBasis, native.blockingBasis);
    });
});

test('a supervisor user-role quote cannot become exclusive human authority in owner-scoped application', (t) => {
  const f = fixture(t),
    input = clone(f.snapshot),
    index = input.conversation.length;
  input.conversation.push({ role: 'user', text: f.messages[2].text });
  f.archive(input, {
    ...clone(nativeBase),
    blockingBasis: {
      kind: 'exclusive_user_decision',
      pointer: '/conversation/' + index,
      quote: f.messages[2].text,
    },
  });
  assert.equal(f.apply().status, 'active');
  assert.equal(
    f.service.reviewAdoption(owner, session, f.intent.id)?.assessmentReason,
    'user_statement_not_bound',
  );
});

test('custom/unknown authority, stale metadata, real capability requests, candidate, credit and runtime protection prevent adoption', async (t) => {
  const variants: [string, (f: ReturnType<typeof fixture>) => MainExecutionAuthority][] = [
    ['custom', (f) => ({ ...f.fresh, permissionMode: 'custom' })],
    ['read-only', (f) => ({ ...f.fresh, projectAccess: 'read' })],
    ['unknown', (f) => ({ ...f.fresh, permissionMode: 'unknown' })],
    ['no-tools', (f) => ({ ...f.fresh, authorizedTools: [] })],
    ['changed-permissions', (f) => ({ ...f.fresh, permissionRevision: 1 })],
    ['unknown-external', (f) => ({ ...f.fresh, externalReceipts: 'unknown' })],
    ['stale-observation', (f) => ({ ...f.fresh, observedAt: '2000-01-01T00:00:00.000Z' })],
    [
      'real-pending-request-hidden-by-caller',
      (f) => {
        f.service.request(owner, session, project, 'actual-plugin', 'Pending permission');
        return f.fresh;
      },
    ],
    [
      'credit-unknown',
      (f) => {
        f.service.recordCreditState(owner, session, f.getGoal().revision, {
          status: 'unknown',
          backend: 'https://fixture.invalid',
          requestId: 'r',
          observedAt: f.fresh.observedAt,
        });
        return f.fresh;
      },
    ],
    [
      'credit-exhausted',
      (f) => {
        f.service.recordCreditState(owner, session, f.getGoal().revision, {
          status: 'exhausted',
          backend: 'https://fixture.invalid',
          requestId: 'r',
          observedAt: f.fresh.observedAt,
          remaining: 0,
        });
        return f.fresh;
      },
    ],
    [
      'loop-blocked',
      (f) => {
        f.replaceGoal((g) => ({ ...g, runtime: { ...g.runtime!, action: 'blocked' } }));
        return f.fresh;
      },
    ],
    [
      'empty-attempts',
      (f) => {
        f.archive(f.snapshot, { ...f.native, newAttempts: [] });
        return f.fresh;
      },
    ],
  ];
  for (const [name, change] of variants)
    await t.test(name, (t) => {
      const f = fixture(t),
        authority = change(f);
      try {
        f.apply(authority);
      } catch (error) {
        assert.equal((error as any).statusCode, 409);
      }
      assert.notEqual(f.getGoal().status, 'active');
      assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
    });
});

test('foreign archives, modified response/hash and changed projection cannot create a receipt; adoption and settlement roll back atomically', async (t) => {
  for (const kind of [
    'foreign-input',
    'corrupt-response',
    'dropped-attempt',
    'atomic-failure',
  ] as const)
    await t.test(kind, (t) => {
      const f = fixture(t),
        original = clone(f.getGoal());
      let projection = projectResult(f.native);
      if (kind === 'foreign-input') {
        const input = f.store.get<any>('goal-review-input', f.intent.id, owner)!;
        f.store.put('goal-review-input', owner, { ...input, projectId: 'foreign-project' });
      } else if (kind === 'corrupt-response') {
        const raw = f.store.get<any>('goal-review-response', f.intent.id, owner)!;
        f.store.put('goal-review-response', owner, { ...raw, sha256: '0'.repeat(64) });
      } else if (kind === 'dropped-attempt')
        projection = { ...projection, alternatives: projection.alternatives!.slice(1) };
      else {
        const put = f.store.put.bind(f.store);
        t.mock.method(f.store, 'put', (recordKind: string, ownerId: string, value: any) => {
          if (recordKind === 'goal-review-adoption')
            throw Error('SIMULATED_ADOPTION_STORAGE_FAILURE');
          return put(recordKind, ownerId, value);
        });
      }
      assert.throws(() => f.apply(f.fresh, projection));
      assert.deepEqual(f.getGoal(), original);
      assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
      assert.equal(f.store.get('goal-review-result', f.intent.id, owner), undefined);
    });
});

test('already applied legacy needs_user remains blocked and byte-identical even when the new policy is later supplied', (t) => {
  const f = fixture(t),
    projection = projectResult(f.native);
  const blocked = f.service.recordReview(owner, session, f.intent.id, projection, {
    inputTokens: 40,
    outputTokens: 20,
    totalTokens: 60,
    durationMs: 100,
  });
  assert.equal(blocked.status, 'blocked');
  const originalResult = f.raw('goal-review-result'),
    native = f.raw('goal-review-response');
  const originalGoal = f.store.db
    .prepare("SELECT data FROM records WHERE kind='agent-goal' AND id=? AND owner=?")
    .get(blocked.id, owner) as { data: string };
  const unchanged = f.apply();
  assert.deepEqual(unchanged, JSON.parse(JSON.stringify(blocked)));
  assert.equal(
    (
      f.store.db
        .prepare("SELECT data FROM records WHERE kind='agent-goal' AND id=? AND owner=?")
        .get(blocked.id, owner) as { data: string }
    ).data,
    originalGoal.data,
  );
  assert.equal(f.raw('goal-review-result'), originalResult);
  assert.equal(f.raw('goal-review-response'), native);
  assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
});

test('source/environment/plan and Goal CAS drift settle only actual usage; they do not adopt the stale native decision', async (t) => {
  for (const change of ['source', 'environment', 'revision', 'plan'] as const)
    await t.test(change, (t) => {
      const f = fixture(t);
      if (change === 'plan')
        f.store.put('agent-plan', owner, {
          id: session,
          sessionId: session,
          projectId: project,
          objective: f.getGoal().objective,
          revision: 1,
          steps: [],
          updatedAt: f.fresh.observedAt,
        });
      else
        f.replaceGoal((g) =>
          change === 'revision'
            ? { ...g, revision: g.revision + 1 }
            : {
                ...g,
                runtime: {
                  ...g.runtime!,
                  [change === 'source' ? 'sourceVersion' : 'environmentVersion']: 'f'.repeat(64),
                },
              },
        );
      const next = f.apply();
      assert.notEqual(next.status, 'active');
      assert.equal(next.supervision?.totalTokens, 60);
      assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
      assert.equal(f.store.get<any>('goal-review-result', f.intent.id, owner)?.applied, false);
    });
});

function settledOptions(f: ReturnType<typeof fixture>): SettledGoalReviewNeedsUserAuditOptions {
  return {
    owner,
    goal: clone(f.getGoal()),
    intent: { owner, value: f.intent },
    record: { owner, value: f.store.get<any>('goal-review-result', f.intent.id, owner)! },
    input: { owner, value: f.store.get<any>('goal-review-input', f.intent.id, owner)! },
    response: { owner, value: f.store.get<any>('goal-review-response', f.intent.id, owner)! },
    run: { owner, value: f.store.get<Run>('run', f.intent.sourceRunId, owner)! },
    pendingReviewIds: [],
    authority: f.fresh,
    userMessages: f.messages,
    now: f.now(),
  };
}

test('settled audit uses the actual blocked phase and returns proof only, without retro-applying the old decision or changing any byte', (t) => {
  const f = fixture(t);
  f.service.recordReview(owner, session, f.intent.id, projectResult(f.native), {
    inputTokens: 40,
    outputTokens: 20,
    totalTokens: 60,
    durationMs: 100,
  });
  const options = settledOptions(f),
    goal = clone(f.getGoal()),
    result = f.raw('goal-review-result'),
    response = f.raw('goal-review-response');
  assert.equal(
    assessGoalReviewBlockingBasis({
      input: f.snapshot,
      result: f.native,
      goal,
      authority: f.fresh,
      now: f.now(),
    }).canAdopt,
    false,
  );
  const proof = auditSettledGoalReviewNeedsUser(options);
  assert.equal(proof.eligibleProof, true);
  assert.equal(proof.executesResume, false);
  assert.equal(proof.grantsNewPermission, false);
  assert.equal(proof.grantsAcceptance, false);
  assert.equal(proof.sourceAction, 'needs_user');
  assert.equal(proof.expectedRevision, goal.revision);
  assert.deepEqual(f.getGoal(), goal);
  assert.equal(f.raw('goal-review-result'), result);
  assert.equal(f.raw('goal-review-response'), response);
  assert.equal(f.service.reviewAdoption(owner, session, f.intent.id), undefined);
});

test('settled audit refuses other blocked causes, genuine user needs, foreign/hash/phase/source drift and unknown external work', async (t) => {
  for (const name of [
    'loop',
    'paused',
    'new-revision',
    'foreign-owner',
    'corrupt-response',
    'source-drift',
    'credit-unknown',
    'pending-review',
    'external-unknown',
    'true-user-choice',
  ] as const)
    await t.test(name, (t) => {
      const f = fixture(
        t,
        name === 'true-user-choice'
          ? {
              ...clone(nativeBase),
              blockingBasis: {
                kind: 'exclusive_user_decision',
                pointer: '/conversation/0',
                quote: '最终发布名称由我决定',
              },
            }
          : clone(nativeBase),
      );
      f.service.recordReview(owner, session, f.intent.id, projectResult(f.native), {
        inputTokens: 40,
        outputTokens: 20,
        totalTokens: 60,
        durationMs: 100,
      });
      const options = settledOptions(f);
      if (name === 'loop') options.goal.runtime!.action = 'blocked';
      if (name === 'paused') options.goal.status = 'paused';
      if (name === 'new-revision') options.goal.revision++;
      if (name === 'foreign-owner') options.response.owner = 'foreign';
      if (name === 'corrupt-response') options.response.value.sha256 = '0'.repeat(64);
      if (name === 'source-drift') options.goal.runtime!.sourceVersion = 'f'.repeat(64);
      if (name === 'credit-unknown')
        options.goal.creditState = {
          status: 'unknown',
          backend: 'https://fixture.invalid',
          requestId: 'r',
          observedAt: f.fresh.observedAt,
        };
      if (name === 'pending-review') options.pendingReviewIds = ['unsettled-review'];
      if (name === 'external-unknown')
        options.authority = { ...options.authority, externalReceipts: 'unknown' };
      assert.equal(auditSettledGoalReviewNeedsUser(options).eligibleProof, false);
      assert.equal(f.getGoal().status, 'blocked');
    });
});
