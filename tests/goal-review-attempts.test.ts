import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { GOAL_REVIEW_ATTEMPT_LIMIT } from '../packages/shared/goal-supervision.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import {
  GOAL_REVIEW_LIMITS,
  parseGoalReviewInput,
  parseGoalReviewResult,
  reviewHash,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';

const input: GoalReviewInput = {
  contract: {
    goalId: 'goal',
    objective: '保留原目标并持续实现与验收',
    contractHash: 'a'.repeat(64),
    contractVersion: 1,
    userConstraints: [],
    acceptanceAnchors: ['实际验收'],
  },
  conversation: [{ role: 'assistant', text: '已有新事实，但尚未完成目标。' }],
};
const decision = (count: number) => ({
  action: 'change_strategy',
  summary: '保留已有工作，依据新的具体尝试继续。',
  newAttempts: Array.from({ length: count }, (_, i) => ({
    hypothesis: `可核验的新假设${i + 1}`,
    steps: Array.from(
      { length: [3, 3, 2, 1][i % 4] },
      (_, step) => `执行新方法${i + 1}的具体步骤${step + 1}`,
    ),
    successSignal: `取得方法${i + 1}的实际观测结果`,
  })),
  completionAssessment: {
    status: 'not_ready',
    explanation: '新建议不是执行或完成证据。',
    missingEvidence: ['当前版本实际验收'],
  },
});

test('local parsing preserves four archived-shaped attempts and up to eight complete suggestions with unchanged raw hash and zero network', (t) => {
  let networkRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    networkRequests++;
    throw Error('local parsing must not submit a model request');
  });
  const before = structuredClone(input);
  assert.equal(GOAL_REVIEW_ATTEMPT_LIMIT, 8);
  for (const count of [4, 5, 6, 7, 8]) {
    const value = decision(count),
      raw = JSON.stringify(value),
      sourceHash = reviewHash(raw);
    const result = parseGoalReviewResult(raw, parseGoalReviewInput(input));
    assert.deepEqual(result, value);
    assert.equal(result.newAttempts.length, count);
    assert.equal(reviewHash(raw), sourceHash);
    assert.equal(raw, JSON.stringify(value));
    assert.notEqual(result.action, 'completion_candidate');
  }
  assert.deepEqual(input, before);
  assert.equal(networkRequests, 0);
});

test('response tolerance does not accept a ninth attempt, invalid semantic fields, forged candidates or larger byte/step/string budgets', () => {
  const four = decision(4);
  for (const value of [
    decision(9),
    { ...four, invented: true },
    { ...four, newAttempts: four.newAttempts.map((a, i) => (i ? a : { ...a, invented: 'no' })) },
    { ...four, newAttempts: four.newAttempts.map((a, i) => (i ? a : { ...a, hypothesis: '' })) },
    {
      ...four,
      newAttempts: four.newAttempts.map((a, i) =>
        i ? a : { ...a, steps: ['x', 'x', 'x', 'x', 'x', 'x', 'x'] },
      ),
    },
    {
      ...four,
      newAttempts: four.newAttempts.map((a, i) =>
        i ? a : { hypothesis: a.hypothesis, steps: a.steps },
      ),
    },
    {
      ...four,
      newAttempts: four.newAttempts.map((a, i) =>
        i ? a : { ...a, successSignal: 'x'.repeat(1201) },
      ),
    },
    { ...four, candidateId: 'outside-current-snapshot' },
  ])
    assert.throws(() => parseGoalReviewResult(JSON.stringify(value), input));
  const large = decision(8);
  large.newAttempts = large.newAttempts.map((a) => ({
    ...a,
    hypothesis: 'x'.repeat(1200),
    steps: ['x'.repeat(1200)],
    successSignal: 'x'.repeat(1200),
  }));
  const raw = JSON.stringify(large);
  assert(Buffer.byteLength(raw) > GOAL_REVIEW_LIMITS.responseBytes);
  assert.throws(() => parseGoalReviewResult(raw, input), /byte budget/);
  assert.throws(() => parseGoalReviewResult(JSON.stringify(four).slice(0, -1), input));
});

for (const count of [4, 5, 6, 7, 8, 9])
  test(`actual Workflow consumes ${count} alternatives within the shared single-response bound, retaining counters and paid receipts`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'lm-review-attempt-bound-'));
    const store = new Store(join(root, 'records.sqlite'));
    try {
      const service = new WorkflowService(store),
        owner = 'owner',
        session = 'session';
      service.create(owner, session, 'project', input.contract.objective, 'ark', {
        evidencePolicy: 'playtest',
      });
      const created = service.enableSupervision(owner, session);
      service.begin(owner, created.id, 'main');
      const source = goalDigest('actual source'),
        environment = goalDigest('actual environment');
      service.checkpoint(owner, created.id, 'main', {
        phase: 'start',
        sourceVersion: source,
        environmentVersion: environment,
      });
      for (let i = 0; i < 20 && service.goal(owner, session)?.status === 'active'; i++)
        service.checkpoint(owner, created.id, 'main', {
          phase: 'tool',
          sourceVersion: source,
          environmentVersion: environment,
          operation: { name: 'read_file', argsSha256: source, succeeded: true },
        });
      const blocked = service.goal(owner, session)!;
      assert.equal(blocked.status, 'blocked');
      const run: Run = {
        id: 'main',
        goalId: created.id,
        sessionId: session,
        projectId: 'project',
        mode: 'ark',
        workMode: 'goal',
        status: 'cancelled',
        prompt: created.objective,
        text: '目标未完成，仍需新尝试与真实验收。',
        startedAt: created.createdAt,
      };
      service.finishRun(owner, run);
      const { intent } = service.startReview(
        owner,
        session,
        service.goal(owner, session)!.revision,
      );
      const raw = JSON.stringify(decision(count));
      store.put('goal-review-response', owner, {
        id: intent.id,
        text: raw,
        sha256: reviewHash(raw),
      });
      const runtime = structuredClone(blocked.runtime!);
      const wire = decision(count);
      const alternatives = wire.newAttempts.map(
        (a) => a.hypothesis + '；尝试：' + a.steps.join(' → ') + '；判断：' + a.successSignal,
      );
      const legacy = { action: 'change_strategy' as const, summary: wire.summary, alternatives };
      if (count > GOAL_REVIEW_ATTEMPT_LIMIT) {
        assert.throws(() =>
          service.recordReview(owner, session, intent.id, legacy, {
            inputTokens: 7059,
            outputTokens: 694,
            totalTokens: 7753,
          }),
        );
        const rejected = service.goal(owner, session)!;
        assert.equal(rejected.status, 'interrupted');
        assert.equal(rejected.supervision?.totalTokens, 7753);
        assert.equal(rejected.runtime?.strategyAttempt, undefined);
      } else {
        const parsed = parseGoalReviewResult(
          raw,
          mainReviewSnapshot(blocked, undefined, [{ role: 'assistant', text: run.text }]),
        );
        assert.equal(parsed.newAttempts.length, count);
        const accepted = service.recordReview(owner, session, intent.id, legacy, {
          inputTokens: 7059,
          outputTokens: 694,
          totalTokens: 7753,
        });
        assert.equal(accepted.status, 'active');
        assert.deepEqual(accepted.supervision?.lastReview?.alternatives, alternatives);
        assert.equal(accepted.runtime?.strategyAttempt?.status, 'pending');
        assert.equal(service.strategyAttempts(owner, session).at(-1)?.alternatives?.length, count);
        assert.equal(accepted.supervision?.reviewsStarted, 1);
        assert.equal(accepted.supervision?.reviewsCompleted, 1);
        assert.equal(accepted.supervision?.totalTokens, 7753);
        assert.equal(accepted.rounds, blocked.rounds);
        for (const key of [
          'sourceVersion',
          'environmentVersion',
          'noProgressCheckpoints',
          'staleInvestigationCheckpoints',
          'repeatedOperation',
          'repeatedFailure',
          'cycle',
          'verifiedEvidence',
        ] as const)
          assert.deepEqual(accepted.runtime?.[key], runtime[key]);
        assert.equal(accepted.completion, undefined);
      }
      assert.deepEqual(store.get('goal-review-response', intent.id, owner), {
        id: intent.id,
        text: raw,
        sha256: reviewHash(raw),
      });
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
