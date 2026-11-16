import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { GoalReviewResult as WorkflowReviewResult } from '../packages/shared/goal-supervision.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import { adoptGoalReviewAttempts } from '../apps/agent/goal-review-adoption.ts';
import {
  parseGoalReviewResult,
  type GoalReviewInput,
  type GoalReviewResult,
} from '../apps/agent/goal-supervisor-protocol.ts';

const owner = 'adoption-owner',
  session = 'adoption-session',
  project = 'adoption-project';
const source = goalDigest('actual stable source'),
  environment = goalDigest('actual host environment');
const attempts = [
  {
    hypothesis: '实际运行入口可缩小未核实范围',
    steps: ['启动当前入口并核对真实返回'],
    successSignal: '取得可追溯的新运行结果',
  },
  {
    hypothesis: '一次最小源码修复可推进交付',
    steps: ['按已知诊断实施一项修改'],
    successSignal: '当前源码哈希变化且可回读',
  },
  {
    hypothesis: '对照最新画面能验证实现差距',
    steps: ['实际采集当前画面再比较'],
    successSignal: '获得当前版本的视觉观测',
  },
];
function result(input: GoalReviewInput, overrides: object = {}) {
  const raw = JSON.stringify({
    action: 'continue',
    summary: '主干已有新事实，可以尝试新的执行路线，目标仍未完成。',
    newAttempts: attempts,
    completionAssessment: {
      status: 'not_ready',
      explanation: '尚无当前可验收候选。',
      missingEvidence: ['实际运行与质量验证'],
    },
    ...overrides,
  });
  return { raw, validated: parseGoalReviewResult(raw, input) };
}
function legacy(
  result: GoalReviewResult,
  executionAction: GoalReviewResult['action'],
): WorkflowReviewResult {
  return {
    action: executionAction,
    summary: result.summary,
    alternatives: result.newAttempts.map(
      (a) => a.hypothesis + '；尝试：' + a.steps.join(' → ') + '；判断：' + a.successSignal,
    ),
    candidateId: result.candidateId,
  };
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
async function fixture(
  fn: (context: {
    service: WorkflowService;
    store: Store;
    goal: AgentGoal;
    intentId: string;
    snapshot: GoalReviewInput;
  }) => void,
) {
  const root = await mkdtemp(join(tmpdir(), 'lm-review-adoption-'));
  const store = new Store(join(root, 'records.sqlite'));
  try {
    const service = new WorkflowService(store);
    service.create(owner, session, project, '按参考完成可玩交付并实际验证', 'ark', {
      evidencePolicy: 'playtest',
    });
    const created = service.enableSupervision(owner, session);
    service.begin(owner, created.id, 'main');
    service.checkpoint(owner, created.id, 'main', {
      phase: 'start',
      sourceVersion: source,
      environmentVersion: environment,
    });
    for (let index = 0; index < 20 && service.goal(owner, session)?.status === 'active'; index++)
      service.checkpoint(owner, created.id, 'main', {
        phase: 'tool',
        sourceVersion: source,
        environmentVersion: environment,
        operation: { name: 'read_file', argsSha256: goalDigest('same range'), succeeded: true },
      });
    const blocked = service.goal(owner, session)!;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.runtime?.action, 'blocked');
    assert(blocked.runtime.findings.some((f) => f.code === 'loop_stopped'));
    const run: Run = {
      id: 'main',
      goalId: created.id,
      sessionId: session,
      projectId: project,
      mode: 'ark',
      workMode: 'goal',
      status: 'cancelled',
      prompt: created.objective,
      text: 'Only repeated reading happened; no completion.',
      startedAt: created.createdAt,
    };
    service.finishRun(owner, run);
    const review = service.startReview(owner, session, service.goal(owner, session)!.revision);
    const goal = service.goal(owner, session)!;
    fn({
      service,
      store,
      goal,
      intentId: review.intent.id,
      snapshot: mainReviewSnapshot(goal, undefined, [{ role: 'assistant', text: run.text }]),
    });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('a validated continue with concrete attempts starts a pending strategy for an actually blocked loop without changing its original report or historical counters', () =>
  fixture(({ service, store, goal, intentId, snapshot }) => {
    const { raw, validated } = result(snapshot);
    freeze(validated);
    store.put('goal-review-response', owner, {
      id: intentId,
      goalId: goal.id,
      text: raw,
      sha256: goalDigest(raw),
    });
    const before = structuredClone(validated),
      runtime = structuredClone(goal.runtime!);
    const adopted = adoptGoalReviewAttempts(validated, goal.runtime?.action === 'blocked');
    assert.deepEqual(adopted, {
      executionAction: 'change_strategy',
      adoption: {
        sourceAction: 'continue',
        executionAction: 'change_strategy',
        reason: 'loop_blocked_continue_with_new_attempts',
        attemptsCount: 3,
      },
    });
    const accepted = service.recordReview(
      owner,
      session,
      intentId,
      legacy(validated, adopted.executionAction),
      { inputTokens: 100, outputTokens: 30, totalTokens: 130 },
    );
    assert.equal(accepted.status, 'active');
    assert.equal(accepted.runtime?.action, 'change_strategy');
    assert.deepEqual(accepted.runtime?.strategyAttempt, {
      reviewId: intentId,
      status: 'pending',
      sourceVersion: source,
    });
    assert.equal(service.strategyAttempts(owner, session).at(-1)?.status, 'pending');
    for (const key of [
      'sourceVersion',
      'environmentVersion',
      'operationSignature',
      'repeatedOperation',
      'failureSignature',
      'repeatedFailure',
      'noProgressCheckpoints',
      'staleInvestigationCheckpoints',
      'cycle',
      'readCoverage',
      'observedResults',
      'executionResults',
      'activeErrors',
      'verifiedEvidence',
      'lastProgressCheckpointId',
    ] as const)
      assert.deepEqual(
        accepted.runtime?.[key],
        runtime[key],
        `${key} must remain unchanged by adoption`,
      );
    assert.equal(accepted.contractHash, goal.contractHash);
    assert.deepEqual(accepted.userConstraints, goal.userConstraints);
    assert.deepEqual(accepted.mediaBudget, goal.mediaBudget);
    assert.equal(accepted.supervision?.totalTokens, 130);
    assert.equal(accepted.supervision?.candidate, undefined);
    assert.equal(accepted.completion, undefined);
    assert.deepEqual(validated, before);
    assert.equal(validated.action, 'continue');
    assert.deepEqual(store.get('goal-review-response', intentId, owner), {
      id: intentId,
      goalId: goal.id,
      text: raw,
      sha256: goalDigest(raw),
    });
  }));

test('an ordinary continue or an empty-attempt continue cannot unlock a blocked workflow', () =>
  fixture(({ service, goal, intentId, snapshot }) => {
    const { validated } = result(snapshot, { newAttempts: [] });
    const adapted = adoptGoalReviewAttempts(validated, true);
    assert.deepEqual(adapted, { executionAction: 'continue' });
    assert.deepEqual(adoptGoalReviewAttempts(result(snapshot).validated, false), {
      executionAction: 'continue',
    });
    const accepted = service.recordReview(
      owner,
      session,
      intentId,
      legacy(validated, adapted.executionAction),
    );
    assert.equal(accepted.status, 'blocked');
    assert.equal(accepted.runtime?.noProgressCheckpoints, goal.runtime?.noProgressCheckpoints);
    assert.equal(accepted.runtime?.strategyAttempt, undefined);
    assert.equal(service.strategyAttempts(owner, session).length, 0);
  }));

test('explicit user questions, existing strategy decisions and exact completion candidates keep their original action', () =>
  fixture(({ snapshot }) => {
    for (const overrides of [
      { action: 'needs_user', question: '用户独有的项目凭据应选哪一个？' },
      { action: 'change_strategy' },
    ]) {
      const validated = result(snapshot, overrides).validated;
      assert.deepEqual(adoptGoalReviewAttempts(validated, true), {
        executionAction: validated.action,
      });
    }
    const withCandidate = {
      ...snapshot,
      candidate: {
        id: 'current-candidate',
        sourceRunId: 'main',
        createdAt: new Date().toISOString(),
      },
    };
    const candidate = result(withCandidate, {
      action: 'completion_candidate',
      candidateId: 'current-candidate',
      completionAssessment: {
        status: 'candidate',
        explanation: '交由宿主重新验证。',
        missingEvidence: [],
      },
    }).validated;
    assert.deepEqual(adoptGoalReviewAttempts(candidate, true), {
      executionAction: 'completion_candidate',
    });
    assert.throws(() =>
      result(snapshot, {
        action: 'completion_candidate',
        candidateId: 'invented',
        completionAssessment: {
          status: 'candidate',
          explanation: 'unsupported',
          missingEvidence: [],
        },
      }),
    );
    assert.throws(() =>
      result(withCandidate, {
        action: 'completion_candidate',
        candidateId: 'stale-candidate',
        completionAssessment: {
          status: 'candidate',
          explanation: 'unsupported',
          missingEvidence: [],
        },
      }),
    );
  }));

test('a derived strategy cannot bypass foreign ownership, a stale paused review or the settlement of an unknown request', () =>
  fixture(({ service, goal, intentId, snapshot }) => {
    const { validated } = result(snapshot);
    const adopted = adoptGoalReviewAttempts(validated, true);
    const derived = legacy(validated, adopted.executionAction);
    assert.throws(
      () => service.recordReview('foreign-owner', session, intentId, derived),
      /不存在|不属于/,
    );
    assert.equal(service.goal(owner, session)?.supervision?.status, 'running');
    service.failReview(
      owner,
      session,
      intentId,
      '原请求结果未知，等待原回执核对。',
      { totalTokens: 11 },
      true,
    );
    const settled = service.recordReview(owner, session, intentId, derived, { totalTokens: 27 });
    assert.equal(settled.status, 'interrupted');
    assert.equal(settled.supervision?.status, 'unknown');
    assert.equal(settled.supervision?.totalTokens, 27);
    assert.equal(settled.runtime?.action, 'blocked');
    assert.equal(settled.runtime?.noProgressCheckpoints, goal.runtime?.noProgressCheckpoints);
    assert.equal(settled.runtime?.strategyAttempt, undefined);
    assert.equal(settled.completion, undefined);
    assert.equal(service.due().length, 0);
    assert.equal(service.reviewDue().length, 0);
  }));

test('a late derived strategy cannot resume an explicitly paused Goal', () =>
  fixture(({ service, goal, intentId, snapshot }) => {
    const { validated } = result(snapshot);
    const derived = adoptGoalReviewAttempts(validated, true);
    service.control(owner, session, 'pause', goal.revision);
    const late = service.recordReview(
      owner,
      session,
      intentId,
      legacy(validated, derived.executionAction),
      { totalTokens: 23 },
    );
    assert.equal(late.status, 'paused');
    assert.equal(late.supervision?.totalTokens, 23);
    assert.equal(late.runtime?.strategyAttempt, undefined);
    assert.equal(late.completion, undefined);
    assert.equal(service.due().length, 0);
  }));
