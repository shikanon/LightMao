import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGoalReviewPrompt,
  goalReviewResultSchema,
  parseGoalReviewResult,
  type GoalReviewInput,
} from '../apps/agent/goal-supervisor-protocol.ts';

const input: GoalReviewInput = {
  contract: {
    goalId: 'actual-goal',
    objective: '完成并真实验证原目标',
    contractHash: 'a'.repeat(64),
    contractVersion: 1,
    userConstraints: [],
    acceptanceAnchors: ['实际证据'],
  },
  conversation: [{ role: 'assistant', text: '已有部分进展，尚未完成。' }],
};
const decision = (action = 'continue') => ({
  action,
  summary: '只确认本轮有进展，目标仍待核验。',
  newAttempts:
    action === 'change_strategy'
      ? [
          {
            hypothesis: '用真实运行缩小问题',
            steps: ['实际运行当前产物'],
            successSignal: '新诊断可复核',
          },
        ]
      : [],
  completionAssessment: {
    status: 'not_ready',
    explanation: '尚无完成证据',
    missingEvidence: ['实际验收'],
  },
});

for (const action of ['continue', 'change_strategy'])
  test(`${action} permits only action-inapplicable null optionals and emits the same strict worker/parent result as omitted keys`, () => {
    const raw = { ...decision(action), question: null, candidateId: null };
    const original = JSON.stringify(raw);
    const parsed = parseGoalReviewResult(original, input);
    assert.deepEqual(parsed, decision(action));
    assert.deepEqual(goalReviewResultSchema.parse(raw), parsed);
    assert.equal(Object.hasOwn(parsed, 'question'), false);
    assert.equal(Object.hasOwn(parsed, 'candidateId'), false);
    assert.equal(
      JSON.stringify(raw),
      original,
      'normalization must not overwrite the original model response',
    );
    assert.notEqual(parsed.action, 'completion_candidate');
  });

test('needs_user accepts an irrelevant null candidateId but still requires a concrete nonblank question', () => {
  const ready = {
    ...decision('needs_user'),
    candidateId: null,
    question: '下一步使用用户已选的哪一个输入？',
  };
  const parsed = parseGoalReviewResult(JSON.stringify(ready), input);
  assert.equal(parsed.action, 'needs_user');
  assert.equal(parsed.question, ready.question);
  assert(!Object.hasOwn(parsed, 'candidateId'));
  for (const question of [null, undefined, '', '   ', false, 0, {}])
    assert.throws(() => parseGoalReviewResult(JSON.stringify({ ...ready, question }), input));
});

test('a real completion candidate may omit an irrelevant null question while candidate identity remains exact and mandatory', () => {
  const snapshot = {
    ...input,
    candidate: {
      id: 'exact-current-candidate',
      sourceRunId: 'actual-main-run',
      createdAt: new Date().toISOString(),
    },
  };
  const ready = {
    ...decision('completion_candidate'),
    candidateId: snapshot.candidate.id,
    question: null,
    completionAssessment: { status: 'candidate', explanation: '仍须宿主验收', missingEvidence: [] },
  };
  const parsed = parseGoalReviewResult(JSON.stringify(ready), snapshot);
  assert.equal(parsed.candidateId, snapshot.candidate.id);
  assert(!Object.hasOwn(parsed, 'question'));
  for (const candidateId of [null, undefined, '', 'old-candidate', false, 1, {}])
    assert.throws(() => parseGoalReviewResult(JSON.stringify({ ...ready, candidateId }), snapshot));
  assert.throws(() => parseGoalReviewResult(JSON.stringify(ready), input));
});

test('nullable optionals do not loosen unknown fields, wrong types, false candidate assessments or forged noncandidate IDs', () => {
  const base = { ...decision(), candidateId: null, question: null };
  for (const value of [
    { ...base, unknownField: null },
    { ...base, candidateId: 1 },
    { ...base, question: 1 },
    { ...base, candidateId: 'invented-candidate' },
    { ...base, summary: null },
    { ...base, newAttempts: null },
    { ...base, completionAssessment: null },
    { ...base, action: null },
    { ...base, completionAssessment: { ...base.completionAssessment, status: 'candidate' } },
    { ...base, completionAssessment: { ...base.completionAssessment, unknownField: null } },
  ])
    assert.throws(() => parseGoalReviewResult(JSON.stringify(value), input));
});

test('the supervisor prompt includes complete ordinary examples that omit optional keys instead of inviting null placeholders', () => {
  const prompt = buildGoalReviewPrompt(input);
  const examples = prompt.split('\n').filter((line) => line.startsWith('{"action":'));
  assert.equal(examples.length, 2);
  for (const example of examples) {
    const parsed = parseGoalReviewResult(example, input);
    assert(['continue', 'change_strategy'].includes(parsed.action));
    assert(!Object.hasOwn(parsed, 'question'));
    assert(!Object.hasOwn(parsed, 'candidateId'));
  }
});
