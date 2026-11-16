import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validatePerceptionOutput } from '../apps/api/perception.ts';
import { visualCriteria, type PerceptionJob } from '../packages/shared/perception.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const job: PerceptionJob = {
  id: 'score-fixture',
  projectId: 'project',
  sessionId: 'session',
  requestId: 'already-returned-response',
  purpose: 'score',
  model: 'fixture',
  status: 'failed',
  createdAt: '2026-11-04T00:00:00.000Z',
  updatedAt: '2026-11-04T00:00:00.000Z',
  inputSha256: sha('actual input'),
  sourceVersion: sha('actual project snapshot'),
  referenceVersion: sha('actual reference snapshot'),
  rubricVersion: 'game-visual-v2',
  inputManifest: ['reference-0', 'actual-0'].map((id) => ({
    id,
    kind: 'image',
    sha256: sha(id + ' image bytes'),
    bytes: 100,
    seconds: 0,
  })),
};
const output = () => ({
  summary: 'Observed fixture frames only',
  observations: [{ evidenceId: 'actual-0', text: 'Actual game view', confidence: 0.9 }],
  unknowns: ['Audio and full continuous motion are not established by these frames.'],
  scores: visualCriteria.map((criterion, index) => ({
    criterion: criterion.id,
    score: [62, 74, 56, 61][index],
    evidenceIds: ['reference-0', 'actual-0'],
    reason: 'The supplied frame shows this criterion with remaining visual gaps.',
    score_reason: '',
  })),
});

test('an empty score_reason annotation normalizes only beside real canonical reasoning, preserving original hashes, scores and evidence', () => {
  const original = output(),
    raw = JSON.stringify(original),
    beforeJob = structuredClone(job);
  const checked = validatePerceptionOutput(job, raw);
  assert.equal(checked.visualScore, 63);
  assert.equal(checked.outputSha256, sha(raw));
  assert.equal(checked.rubricVersion, job.rubricVersion);
  assert.deepEqual(
    checked.normalizationNotes,
    visualCriteria.map((_, i) => `scores[${i}].score_reason: empty annotation; reason retained`),
  );
  for (const [index, item] of checked.result.scores!.entries()) {
    const { score_reason: _, ...canonical } = original.scores[index];
    assert.deepEqual(item, canonical);
  }
  assert.deepEqual(job, beforeJob);
  assert.deepEqual(JSON.parse(raw), original, 'Original provider text is never rewritten');
});

for (const alias of ['replacement reason', ' ', 0, false, null])
  test('a nonempty or nonstring score_reason stays rejected: ' + JSON.stringify(alias), () => {
    const raw = output();
    const scores = raw.scores.map((item, index) =>
      index ? item : { ...item, score_reason: alias },
    );
    assert.throws(() => validatePerceptionOutput(job, JSON.stringify({ ...raw, scores })));
  });

for (const reason of [undefined, '', '   ', null, 1])
  test(
    'an empty annotation cannot replace missing or invalid canonical reason: ' +
      JSON.stringify(reason),
    () => {
      const raw = output();
      const scores = raw.scores.map((item, index) => (index ? item : { ...item, reason }));
      assert.throws(() => validatePerceptionOutput(job, JSON.stringify({ ...raw, scores })));
    },
  );

test('empty alias compatibility leaves all four rubric items, actual evidence and strict unknown-field checks mandatory', () => {
  const raw = output();
  for (const scores of [
    raw.scores.slice(0, 1),
    raw.scores.map((item, index) => (index === 1 ? { ...item, criterion: 'reference' } : item)),
    raw.scores.map((item) => ({ ...item, evidenceIds: ['reference-0'] })),
    raw.scores.map((item) => ({ ...item, evidenceIds: ['actual-not-sent'] })),
    raw.scores.map((item) => ({ ...item, unexpected: '' })),
  ])
    assert.throws(() => validatePerceptionOutput(job, JSON.stringify({ ...raw, scores })));
});

// Actual private receipts stay outside the repository. CI still exercises the
// closed compatibility rule above; this optional local regression consumes the
// exact archived bytes/manifest without touching any live database or service.
const privateFixtures = process.env.LIGHTMAO_PRIVATE_PERCEPTION_FIXTURES;
for (const fixture of [
  {
    id: '7e9442cb-275b-4ff9-ae6c-6328c494b2a9',
    sha256: 'e13f75095602bff568c674b7ce1b4723a6d7c35b59ebf7b8bd3cd50782735084',
    recoverable: true,
  },
  {
    id: 'a7c9b288-53d4-46ae-beb6-b0abea5ca3ee',
    sha256: '507e2accd8929720798bc21870c65693276e097cf8c911363c8bb659449b4760',
    recoverable: false,
  },
  {
    id: '088f85cf-2062-4e69-a352-4a9e41f29ac7',
    sha256: '20894013bd91e6835bf1b4680b3e9d8b5d109159a23a12612c0a592fb2e9f6aa',
    recoverable: false,
  },
])
  test(
    'original archived score protocol regression: ' + fixture.id,
    { skip: !privateFixtures },
    async () => {
      const receipt = JSON.parse(
        await readFile(join(privateFixtures!, fixture.id + '.json'), 'utf8'),
      ) as {
        job: PerceptionJob;
        rawText: string;
        expectedRawSha256: string;
      };
      assert.equal(receipt.job.id, fixture.id);
      assert.equal(sha(receipt.rawText), fixture.sha256);
      assert.equal(receipt.expectedRawSha256, fixture.sha256);
      const before = structuredClone(receipt);
      if (fixture.recoverable) {
        const checked = validatePerceptionOutput(receipt.job, receipt.rawText);
        assert.equal(checked.visualScore, 63);
        assert.equal(checked.outputSha256, fixture.sha256);
        assert.equal(checked.normalizationNotes!.length, 4);
        const original = JSON.parse(receipt.rawText);
        for (const [index, score] of checked.result.scores!.entries()) {
          const { score_reason: _, ...canonical } = original.scores[index];
          assert.deepEqual(score, canonical);
        }
      } else assert.throws(() => validatePerceptionOutput(receipt.job, receipt.rawText));
      assert.deepEqual(receipt, before, 'Offline inspection must not alter the original receipt');
    },
  );
