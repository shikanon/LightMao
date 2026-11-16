import test from 'node:test';
import assert from 'node:assert/strict';
import { gameVisualSelectionSchema } from '../apps/agent/assessment-sampling.ts';
import { actualScoreStage } from '../apps/agent/reference-score-stages.ts';
import { resolveObservedStateFramePairs } from '../apps/agent/playtest-state-selection.ts';
import type { PlaytestJob } from '../packages/shared/types.ts';

test('state conditions can locate a saved card panel or cutin without adding phase semantics', () => {
  const selection = {
    stagePairs: [
      { referenceFrameId: 'frame-4', actualWhen: { all: [
        { field: 'phase', op: 'eq', value: 'battle' },
        { field: 'cardOpen', op: 'eq', value: 1 },
      ] } },
      { referenceFrameId: 'frame-5', actualWhen: { all: [
        { field: 'units.0.animation', op: 'eq', value: 'attack' },
        { field: 'cutin', op: 'truthy' },
      ] } },
    ],
  };
  assert.deepEqual(gameVisualSelectionSchema.parse(selection), selection);
  for (const pair of [
    { actualWhen: { all: [] } },
    { actualWhen: { all: [{ field: 'units.__proto__.animation', op: 'eq', value: 'attack' }] } },
    { actualWhen: { all: [{ field: 'units[0].animation', op: 'eq', value: 'attack' }] } },
    { actualWhen: { all: [{ field: 'phase', op: 'eq' }] } },
    { actualWhen: { all: [{ field: 'wave', op: 'gte', value: '3' }] } },
    { actualWhen: { all: [{ field: 'phase', op: 'eq', value: 'battle' }] }, actualStage: { phase: 'battle' } },
  ]) assert.equal(gameVisualSelectionSchema.safeParse({
    stagePairs: [{ referenceFrameId: 'frame-1', ...pair }],
  }).success, false);
});

test('a pending custom transition cannot acquire the combat-choice label from its flag', () => {
  assert.equal(actualScoreStage('duel', 1), undefined);
  assert.equal(actualScoreStage('versus', true), undefined);
  assert.equal(actualScoreStage('custom', 1), undefined);
  assert.equal(actualScoreStage('battle', 1), 'combat-choice');
  assert.equal(actualScoreStage('battle', 0), 'combat');
  assert.equal(actualScoreStage('preselect', 1), 'draft');
  assert.equal(actualScoreStage('preselect', 1, true), 'combat-choice');
});

test('condition matching uses same-source observation identity and scalar own fields only', () => {
  const capture = {
    id: 'capture-0', phase: 'battle', seconds: 3, sha256: 'a'.repeat(64), bytes: 42,
    phaseProvenance: 'game-declared-untrusted' as const, sourceSha256: 'b'.repeat(64),
    observationId: 'observation-0',
  };
  const job = { id: 'play', sourceSha256: capture.sourceSha256, captures: [capture] } as PlaytestJob;
  const observation = (state: Record<string, unknown>, patch = {}) => ({
    name: '浏览器实际观测',
    payload: { playtestId: job.id, sourceVersion: job.sourceSha256, capture,
      observation: { id: capture.observationId, gameState: state }, ...patch },
  });
  const pair = { referenceFrameId: 'frame-1', actualWhen: { all: [
    { field: 'actors.0.pose', op: 'eq' as const, value: 'attack' },
    { field: 'cutin', op: 'truthy' as const },
  ] } };
  const state = { actors: [{ pose: 'attack' }], cutin: 1 };
  const expected = [{ referenceFrameId: 'frame-1', actualCaptureId: capture.id }];
  assert.deepEqual(resolveObservedStateFramePairs(job, [pair], [observation(state)]), expected);
  for (const rows of [
    [observation(state, { sourceVersion: 'foreign' })],
    [observation(state, { playtestId: 'foreign' })],
    [observation(state, { observation: { id: 'wrong', gameState: state } })],
    [observation({ ...state, cutin: {} })],
    [observation(state), observation({ ...state, cutin: 0 })],
  ]) assert.throws(() => resolveObservedStateFramePairs(job, [pair], rows),
    { code: 'PLAYTEST_STAGE_CAPTURE_MISSING' });
  assert.deepEqual(resolveObservedStateFramePairs(job, [pair],
    [observation(state), observation(structuredClone(state))]), expected);
  assert.throws(() => resolveObservedStateFramePairs(job, [{
    referenceFrameId: 'frame-1', actualWhen: { all: [{ field: 'missing', op: 'ne', value: 1 }] },
  }], [observation(state)]), { code: 'PLAYTEST_STAGE_CAPTURE_MISSING' });
});
