import { gameRule } from './helpers/game-scope.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  gameQualityContext,
  GAME_QUALITY_CONTEXT_MAX_BYTES,
} from '../apps/agent/game-quality-context.ts';
import type { GoalQualityState } from '../packages/shared/goal-quality.ts';

function state(): GoalQualityState {
  const latest = {
    attemptId: 'attempt-current',
    jobId: 'score-current',
    playtestId: 'playtest-current',
    sourceVersion: 'a'.repeat(64),
    score: 61,
    testedAt: '2026-11-04T00:00:00Z',
    playtestPassed: true,
    criteria: [
      { id: 'reference' as const, score: 58 },
      { id: 'hierarchy' as const, score: 62 },
      { id: 'feedback' as const, score: 61 },
      { id: 'coherence' as const, score: 64 },
    ],
  };
  return {
    version: 1,
    goalId: 'goal',
    contractHash: 'b'.repeat(64),
    familyKey: 'c'.repeat(64),
    latest,
    bestObserved: {
      ...latest,
      playtestId: 'playtest-best',
      sourceVersion: 'd'.repeat(64),
      score: 68,
    },
    bestObservedArtifact: {
      status: 'available',
      sourceVersion: 'd'.repeat(64),
      previewId: 'preview-best',
    },
    distinctSources: 3,
    observations: 4,
    lowScoreDistinctSources: 3,
    threshold: 85,
    signal: 'change_strategy',
    comparisonLevel: 'family_only',
    trend: 'apparent_regression',
    currentRelation: 'historical_only',
    diagnosticOnly: true,
  };
}

test('sustained low visual evidence preserves Main orchestration and prioritizes traceable checks without assigning blame', () => {
  const input = state(),
    before = structuredClone(input);
  const context = gameQualityContext(input),
    value = JSON.parse(context.text);
  assert.equal(context.phase, 'orchestration');
  assert.equal(
    context.requiresVisualDiagnosis,
    false,
    'Legacy state does not invent frame evidence',
  );
  assert.equal(value.diagnosticOnly, true);
  assert.equal(value.comparison, 'family_only');
  assert.equal(value.currentRelation, 'historical_only');
  assert.equal(value.historicalSourceRead.parameters.playtestId, 'playtest-best');
  assert.equal(value.latest.playtestId, 'playtest-current');
  assert(value.interpretation.includes('不能据分差断定受控退步'));
  assert(value.nextAction.includes('主Agent保持统筹'));
  assert.deepEqual(
    value.priorityPlan.priorities.map((p: { id: string }) => p.id),
    ['phase-alignment', 'resource-assembly', 'composition', 'asset-technical-qa', 'presentation'],
  );
  assert.equal(value.priorityPlan.status, 'checks-not-confirmed-causes');
  assert.deepEqual(input, before, 'No scores, task status, source or permissions are changed');
  assert(Buffer.byteLength(context.text) <= GAME_QUALITY_CONTEXT_MAX_BYTES);
});

test('missing historical bytes and failed playtests retain uncertainty without replacing Main with a restricted role', () => {
  const input = state();
  input.bestObservedArtifact = { status: 'unavailable', reason: 'missing original' };
  input.latest.playtestPassed = false;
  const context = gameQualityContext(input),
    value = JSON.parse(context.text);
  assert.equal(context.phase, 'orchestration');
  assert.equal(context.requiresVisualDiagnosis, false);
  assert(!value.historicalSourceRead);
  assert.equal(value.bestObservedArtifact.status, 'unavailable');
  assert.equal(value.latest.playtestPassed, false);
});

test('a new low-score family still gets structural priorities, while high scores do not force a role or claim completion', () => {
  assert.deepEqual(gameQualityContext(undefined), { text: '', requiresVisualDiagnosis: false });
  const input = state();
  input.signal = 'none';
  assert.equal(gameQualityContext(input).phase, 'orchestration');
  assert.equal(
    JSON.parse(gameQualityContext(input).text).strategyStrength,
    'latest-low-observation',
  );
  input.signal = 'change_strategy';
  input.latest.criteria = input.latest.criteria.map((c) => ({
    ...c,
    score: c.id === 'hierarchy' ? 50 : 90,
  }));
  assert.equal(gameQualityContext(input).phase, 'orchestration');
  input.signal = 'none';
  input.latest.score = 92;
  assert.equal(gameQualityContext(input).phase, undefined);
  assert(!JSON.parse(gameQualityContext(input).text).nextAction);
  assert(!('completed' in JSON.parse(gameQualityContext(input).text)));
});

function withDiagnostics(input = state()) {
  const reason = '同阶段观察到主体比例和场景分区有差距；实际加载与遮挡因果仍需核验。';
  const frame = (id: string, seconds: number) => ({
    id,
    seconds,
    sha256: 'e'.repeat(64),
    originalSha256: 'f'.repeat(64),
  });
  input.latest.diagnostics = {
    version: 'attested-visual-diagnostics-v1',
    criteria: input.latest.criteria.map(({ id }) => ({
      id,
      reason,
      reasonSha256: createHash('sha256').update(reason).digest('hex'),
      originalBytes: Buffer.byteLength(reason),
      excerptOnly: false,
      evidenceIds: ['reference-0', 'actual-0'],
    })),
    referenceFrames: [frame('reference-0', 12.2)],
    actualFrames: [frame('actual-0', 8.7)],
  };
  return input;
}

test('asset-only quality guidance uses matched assets and retains whole-game scores without treating them as asset failures', () => {
  const task = {
    constraints: [gameRule('gameAssets', '制作与原片一致的一名主角和攻击动画')],
    objective:
      '根据这段游戏视频，制作与原片一致的一名主角和攻击动画，先展示素材效果并与原视频对比。',
  };
  const input = withDiagnostics(),
    before = structuredClone(input);
  for (const current of [undefined, input]) {
    const context = gameQualityContext(current, task),
      value = JSON.parse(context.text);
    assert.equal(context.phase, 'art-production');
    assert.equal(context.requiresVisualDiagnosis, false);
    assert.equal(value.taskScope, 'game-assets');
    assert.equal(value.grantsAcceptance, false);
    assert.equal(value.grantsPermissions, false);
    assert(!value.priorityPlan);
    assert.match(value.priorities.join('\n'), /referenceAssetId/);
    assert.match(value.priorities.join('\n'), /最多8帧/);
    assert(Buffer.byteLength(context.text) <= GAME_QUALITY_CONTEXT_MAX_BYTES);
    if (current) {
      assert.equal(value.wholeGameAssessment.score, current.latest.score);
      assert.equal(value.wholeGameAssessment.applicability, 'not-an-asset-similarity-score');
      assert.equal(value.diagnosticRead.parameters.jobId, current.latest.jobId);
    }
  }
  assert.deepEqual(input, before);
  const full = gameQualityContext(input, {
    ...task,
    userConstraints: ['制作完整可玩游戏并实际试玩'],
    constraints: [gameRule('gameAssets', '制作完整可玩游戏', 'forbid'), gameRule('playtest', '实际试玩')],
  });
  assert.equal(full.phase, 'orchestration');
  assert.equal(full.requiresVisualDiagnosis, true);
  assert.equal(JSON.parse(full.text).threshold, input.threshold);
});

test('attested reasons and both frame identities reach the bounded handoff without fabricating a phase pairing', () => {
  const input = withDiagnostics(),
    before = structuredClone(input);
  input.signal = 'none';
  input.lowScoreDistinctSources = 1;
  input.distinctSources = 1;
  const context = gameQualityContext(input),
    value = JSON.parse(context.text);
  assert.equal(
    context.requiresVisualDiagnosis,
    true,
    'A new family is not a reason to hide an existing low-score diagnosis',
  );
  assert.equal(context.phase, 'orchestration');
  assert.equal(value.diagnostics.status, 'attested-data');
  assert.deepEqual(value.diagnostics.referenceFrames, input.latest.diagnostics!.referenceFrames);
  assert.deepEqual(value.diagnostics.actualFrames, input.latest.diagnostics!.actualFrames);
  assert(
    value.diagnostics.criteria.every(
      (c: { reason: string; evidenceIds: string[] }) =>
        c.reason.includes('主体比例') && c.evidenceIds.includes('actual-0'),
    ),
  );
  assert.deepEqual(
    value.diagnostics.criteria[0].evidenceIds,
    input.latest.diagnostics!.criteria[0].evidenceIds,
  );
  assert.equal(value.diagnostics.phasePairing, 'not_established_by_frame_metadata');
  assert.equal(value.currentRelation, 'historical_only');
  assert.equal(value.grantsAcceptance, false);
  assert.equal(value.grantsPermissions, false);
  assert.equal(
    input.latest.diagnostics!.criteria[0].reason,
    before.latest.diagnostics!.criteria[0].reason,
  );
  const noActual = structuredClone(input);
  noActual.latest.diagnostics!.actualFrames = [];
  assert.equal(gameQualityContext(noActual).requiresVisualDiagnosis, false);
  const foreign = structuredClone(input);
  foreign.latest.diagnostics!.criteria[0].evidenceIds = ['actual-foreign'];
  assert.equal(gameQualityContext(foreign).requiresVisualDiagnosis, false);
  const failed = structuredClone(input);
  failed.latest.playtestPassed = false;
  assert.equal(gameQualityContext(failed).requiresVisualDiagnosis, false);
});

test('UTF8 and JSON escaping stay within 12KiB with explicit excerpts, omitted references and intact lookup IDs', () => {
  const input = withDiagnostics(),
    d = input.latest.diagnostics!;
  const ids = Array.from(
    { length: 12 },
    (_, i) => (i < 5 ? 'reference-' : 'actual-') + i + '中'.repeat(36),
  );
  const frames = ids.map((id, i) => ({
    id,
    seconds: i + 0.5,
    sha256: 'e'.repeat(64),
    originalSha256: 'f'.repeat(64),
  }));
  d.referenceFrames = frames.slice(0, 5);
  d.actualFrames = frames.slice(5);
  const reason = '中文😀<external>"\\'.repeat(180);
  for (const c of d.criteria)
    Object.assign(c, {
      reason,
      reasonSha256: createHash('sha256').update(reason).digest('hex'),
      originalBytes: Buffer.byteLength(reason),
      excerptOnly: false,
      evidenceIds: [...ids],
    });
  const before = structuredClone(input),
    context = gameQualityContext(input),
    v = JSON.parse(context.text);
  assert(Buffer.byteLength(context.text, 'utf8') <= GAME_QUALITY_CONTEXT_MAX_BYTES);
  assert(!context.text.includes('<external>'));
  assert.equal(v.latest.jobId, 'score-current');
  assert.equal(v.diagnosticRead.parameters.jobId, 'score-current');
  assert(
    v.diagnostics.criteria.every(
      (c: {
        excerptOnly: boolean;
        originalBytes: number;
        reason: string;
        omittedEvidenceIds: number;
      }) =>
        c.excerptOnly && c.originalBytes === Buffer.byteLength(reason) && c.omittedEvidenceIds > 0,
    ),
  );
  assert(v.diagnostics.criteria.every((c: { reason: string }) => !c.reason.includes('\uFFFD')));
  assert.equal(v.diagnostics.phasePairing, 'not_established_by_frame_metadata');
  assert.deepEqual(input, before);
});
