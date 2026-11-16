import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { validatePerceptionOutput } from '../apps/api/perception.ts';
import {
  visualCriteria,
  visualScoreBands,
  type PerceptionJob,
  type VisualScoreBand,
} from '../packages/shared/perception.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const job = (rubricVersion = 'game-visual-v3'): PerceptionJob => ({
  id: 'calibration-fixture',
  projectId: 'project',
  requestId: 'known-single-request',
  purpose: 'score',
  model: 'fixture',
  status: 'running',
  createdAt: '2026-11-04T00:00:00.000Z',
  updatedAt: '2026-11-04T00:00:00.000Z',
  inputSha256: sha('input'),
  rubricVersion,
  inputManifest: ['reference-0', 'actual-0'].map((id) => ({
    id,
    kind: 'image',
    sha256: sha(id),
    bytes: 100,
    seconds: 0,
  })),
});
const response = (band: VisualScoreBand, score: number) => ({
  summary: 'Only supplied sampled images were assessed.',
  observations: [],
  unknowns: ['Still frames do not establish audio or continuous motion.'],
  scores: visualCriteria.map(({ id }) => ({
    criterion: id,
    evidenceIds: ['reference-0', 'actual-0'],
    reason: 'This fixture explicitly declares the quality category selected by the reviewer.',
    band,
    score,
  })),
});

test('every calibration boundary preserves the supplied integer and original output hash without inventing a score', () => {
  for (const [band, [minimum, maximum]] of Object.entries(visualScoreBands)) {
    for (const score of new Set([minimum, maximum])) {
      const raw = JSON.stringify(response(band as VisualScoreBand, score));
      const checked = validatePerceptionOutput(job(), raw);
      assert.equal(checked.visualScore, score);
      assert.equal(checked.outputSha256, sha(raw));
      assert(checked.result.scores!.every((item) => item.score === score && item.band === band));
    }
  }
});

test('contradictory band/score pairs fail in both directions, including placeholder zero and inflated acceptance scores', () => {
  for (const [band, score] of [
    ['recognizable', 0],
    ['close', 0],
    ['partial', 1],
    ['minimal', 50],
    ['absent', 1],
    ['recognizable', 85],
    ['faithful', 84],
    ['close', 100],
  ] as [VisualScoreBand, number][]) {
    const original = response(band, score),
      before = structuredClone(original);
    assert.throws(() => validatePerceptionOutput(job(), JSON.stringify(original)), /档位矛盾/);
    assert.deepEqual(original, before, 'No corrective scoring or raw-response rewrite');
  }
});

test('v3 requires explicit calibration; legacy receipts keep their historical rubric and cannot be silently upgraded', () => {
  const legacy = response('recognizable', 62);
  const withoutBands = { ...legacy, scores: legacy.scores.map(({ band: _, ...item }) => item) };
  const raw = JSON.stringify(withoutBands);
  assert.throws(() => validatePerceptionOutput(job(), raw), /缺少.*档位/);
  for (const version of ['game-visual-v1', 'game-visual-v2']) {
    const result = validatePerceptionOutput(job(version), raw);
    assert.equal(result.visualScore, 62);
    assert.equal(result.rubricVersion, version);
    assert(!result.result.scores!.some((item) => item.band));
  }
  // Old zero grades are historical, not rewritten as newly calibrated grades.
  const oldZero = JSON.stringify({
    ...withoutBands,
    scores: withoutBands.scores.map((item) => ({ ...item, score: 0 })),
  });
  assert.equal(validatePerceptionOutput(job('game-visual-v2'), oldZero).visualScore, 0);
});

test('calibration never substitutes for actual evidence, criterion coverage or a real integer', () => {
  const base = response('faithful', 90);
  for (const change of [
    (value: any) => value.scores.splice(1, 1),
    (value: any) => (value.scores[0].evidenceIds = ['reference-0']),
    (value: any) => (value.scores[0].evidenceIds = ['actual-not-sent']),
    (value: any) => (value.scores[0].score = '90'),
    (value: any) => (value.scores[0].score = null),
    (value: any) => (value.scores[0].score = 90.5),
    (value: any) => (value.scores[0].band = 'excellent'),
    (value: any) => (value.scores[0].reason = ''),
  ]) {
    const changed = structuredClone(base);
    change(changed);
    assert.throws(() => validatePerceptionOutput(job(), JSON.stringify(changed)));
  }
});
