import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { structuredPlanInput, planEvidenceMatches, planTargetEvidenceMatches,
  planStepDefinitionHash, planDependenciesReady } from '../apps/agent/structured-plan.ts';
import { videoMotionAssessmentSchema, videoMotionCriteria } from '../packages/shared/video-motion-review.ts';
import { motionSha as sha } from './video-motion-review-fixture.ts';
import type { GoalEvidence, PlanStep } from '../packages/shared/types.ts';

const referenceId = randomUUID();
const step = (): PlanStep => ({ id: 'motion', text: '取得原动作观察', acceptance: '保留原相位与未知',
  status: 'completed', action: 'assess',
  target: { kind: 'motion', scope: 'phases', referenceId, referenceVersion: sha('reference'),
    motionContextSha256: sha('context') },
  expectedEvidence: [{ kind: 'motion-assessment', ref: 'original-job', decision: 'matched', phases: ['impact'] }] });
const evidence = (): GoalEvidence => ({ kind: 'motion-assessment', ref: 'original-job', sha256: sha('source'),
  summary: 'Local contract fixture only',
  assessment: { scope: 'sampled-visible-phases-only', referenceId, referenceVersion: sha('reference'),
    receiptSha256: sha('original-receipt'), wholeGameVerified: false,
    motion: { contextSha256: sha('context'), playtestId: randomUUID(), clipId: 'video-0',
      parentManifestSha256: sha('parent'), decision: 'matched', correspondence: 'established',
      uncertaintiesCount: 0, criteria: videoMotionCriteria.map(criterion => ({
        criterion, status: 'matched', actualVisiblePhases: ['impact'], referenceVisiblePhases: ['impact'] })) } } });

test('motion plans require original context and reference pins, bounded phases and motion-only quality gates', () => {
  const accepts = (s: unknown) => structuredPlanInput.safeParse({ objective: '完整游戏', steps: [s] }).success;
  assert(accepts(step()));
  for (const target of [
    { ...step().target, scope: 'whole-game' }, { ...step().target, motionContextSha256: undefined },
    { ...step().target, referenceVersion: undefined }, { ...step().target, referenceId: undefined },
    { ...step().target, kind: 'visual' }, { ...step().target, kind: 'audio' },
  ]) assert.equal(accepts({ ...step(), target }), false);
  for (const expected of [
    { kind: 'motion-assessment', minScore: 80 }, { kind: 'visual-assessment', decision: 'matched' },
    { kind: 'motion-assessment', phases: ['impact'] },
    { kind: 'motion-assessment', decision: 'matched', phases: ['impact', 'impact'] },
  ]) assert.equal(accepts({ ...step(), expectedEvidence: [expected] }), false);
  assert(accepts({ ...step(), expectedEvidence: [{ kind: 'motion-assessment' }] }));
});
test('matched gates preserve all six dimensions and require every declared visible phase on both sides', () => {
  const actual = evidence(), expected = step().expectedEvidence![0];
  assert(planEvidenceMatches(expected, actual));
  for (const mutate of [
    (e: GoalEvidence) => e.assessment!.motion!.criteria[0].actualVisiblePhases = ['context'],
    (e: GoalEvidence) => e.assessment!.motion!.criteria[2].referenceVisiblePhases = [],
    (e: GoalEvidence) => e.assessment!.motion!.criteria[5].status = 'uncertain',
    (e: GoalEvidence) => e.assessment!.motion!.correspondence = 'uncertain',
    (e: GoalEvidence) => e.assessment!.motion!.uncertaintiesCount = 1,
    (e: GoalEvidence) => e.assessment!.motion!.criteria.pop(),
    (e: GoalEvidence) => e.assessment!.motion!.decision = 'revise',
  ]) {
    const changed = structuredClone(actual); mutate(changed);
    assert.equal(planEvidenceMatches(expected, changed), false);
  }
  const diagnosis = structuredClone(actual); diagnosis.assessment!.motion!.decision = 'revise';
  diagnosis.assessment!.motion!.criteria[1].status = 'different';
  assert(videoMotionAssessmentSchema.safeParse(diagnosis.assessment!.motion).success);
  assert(planEvidenceMatches({ kind: 'motion-assessment' }, diagnosis));
});
test('context changes and missing motion metadata cannot release dependencies; rephrasing preserves exact semantics', () => {
  const s = step(), e = evidence();
  s.completion = { at: new Date().toISOString(), definitionHash: planStepDefinitionHash(s), evidence: [e] };
  const next = { ...step(), id: 'repair', dependsOn: [s.id], status: 'in_progress' as const };
  assert(planDependenciesReady(next, [s, next]));
  assert.equal(planStepDefinitionHash({ ...s, text: '试玩修复回读只是解释' }), planStepDefinitionHash(s));
  for (const mutate of [
    (a: GoalEvidence) => a.assessment!.motion!.contextSha256 = sha('narrower-window'),
    (a: GoalEvidence) => delete a.assessment!.motion,
    (a: GoalEvidence) => a.assessment!.scope = 'sampled-frames',
    (a: GoalEvidence) => a.assessment!.referenceVersion = sha('other'),
  ]) {
    const old = structuredClone(s); mutate(old.completion!.evidence[0]);
    assert.equal(planTargetEvidenceMatches(old, old.completion!.evidence[0]), false);
    assert.equal(planDependenciesReady(next, [old, next]), false);
  }
});
