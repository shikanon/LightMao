import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { prepareGameLayerInvestigationWork, type GameLayerDiagnosticCandidate } from '../apps/agent/game-layer-work.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function fixture() {
  const jobId = randomUUID(), assetId = randomUUID(), referenceAssetId = randomUUID();
  const assetSha256 = sha('actual transparent layer'), referenceSha256 = sha('original exported frame');
  const layer: GameLayerDiagnosticCandidate = {
    jobId, assetId, assetSha256, path: 'assets/hero.png',
    pair: {
      assetId, referenceAssetId,
      layerComparison: {
        generationJobId: jobId, zIndex: 1, baseWidth: 720, baseHeight: 1280,
        absoluteBBox: [20, 100, 250, 800], assetSha256, referenceSha256,
      },
    },
    review: {
      referenceAssetId, jobId: randomUUID(), status: 'completed', purpose: 'vision',
      sourceSha256: assetSha256, referenceSha256, outputSha256: sha('original output'),
      terminalUpdatedAt: '2026-11-11T04:20:00.000Z',
      exactReferenceCrop: true, coordinateMapping: 'aspect-matched-scale',
      observationExcerpt: '右侧有分离残片，武器被遮挡的部分未知。',
    },
  };
  return {
    ownerId: 'owner', goalId: 'goal', contractHash: sha('contract'), sourceVersion: sha('source'),
    referenceSources: [{ id: 'recording', sha256: sha('video') }], layers: [layer],
  };
}

test('a fresh renderer snapshot or observation timestamp changes applicability but not layer work identity', () => {
  const input = fixture(), first = prepareGameLayerInvestigationWork(input)!;
  const newer = structuredClone(input);
  newer.sourceVersion = sha('renderer changed');
  newer.layers[0].path = 'assets/new-alias/hero.png';
  newer.layers[0].review!.terminalUpdatedAt = '2026-11-11T04:25:00.000Z';
  const next = prepareGameLayerInvestigationWork(newer)!;
  assert.equal(next.workKey, first.workKey);
  assert.notEqual(next.sourceVersion, first.sourceVersion);
  newer.layers[0].review!.outputSha256 = sha('a genuinely different native output');
  assert.notEqual(prepareGameLayerInvestigationWork(newer)!.workKey, first.workKey);
});

test('foreign native identity, unproven cropped input, conflicting assets and sensitive paths never become artist evidence', () => {
  for (const change of [
    (v: GameLayerDiagnosticCandidate) => { v.review!.referenceSha256 = sha('other frame'); },
    (v: GameLayerDiagnosticCandidate) => { v.review!.sourceSha256 = sha('other asset'); },
    (v: GameLayerDiagnosticCandidate) => { v.review!.outputSha256 = undefined; },
    (v: GameLayerDiagnosticCandidate) => { v.review!.purpose = 'audio'; },
    (v: GameLayerDiagnosticCandidate) => { v.review!.status = 'unknown'; },
    (v: GameLayerDiagnosticCandidate) => { v.review!.exactReferenceCrop = false; },
    (v: GameLayerDiagnosticCandidate) => { v.pair!.assetId = randomUUID(); },
    (v: GameLayerDiagnosticCandidate) => { v.pair!.layerComparison.generationJobId = randomUUID(); },
    (v: GameLayerDiagnosticCandidate) => { v.path = '/private/secret.png'; },
    (v: GameLayerDiagnosticCandidate) => { v.path = 'assets/../secret.png'; },
    (v: GameLayerDiagnosticCandidate) => { v.path = 'assets/Bearer fake-secret-value.png'; },
  ]) {
    const input = fixture();
    change(input.layers[0]);
    assert.equal(prepareGameLayerInvestigationWork(input), undefined);
  }
  const conflict = fixture();
  conflict.layers.push(structuredClone(conflict.layers[0]));
  conflict.layers[1].review!.outputSha256 = sha('conflicting observation');
  assert.equal(prepareGameLayerInvestigationWork(conflict), undefined);
});

test('large observed layer sets keep whole evidence records, explicit omissions and the original native lookup', () => {
  const input = fixture();
  input.layers = Array.from({ length: 32 }, (_, n) => {
    const { layers } = fixture();
    layers[0].path = 'assets/' + 'x'.repeat(400) + n + '.png';
    layers[0].review!.observationExcerpt = '可见残片及不确定遮挡。'.repeat(50);
    return layers[0];
  });
  const work = prepareGameLayerInvestigationWork(input)!;
  assert(work);
  assert(Buffer.byteLength(JSON.stringify(work)) <= 8000);
  assert.equal(work.candidateCount, 32);
  assert.equal(work.omittedCandidates, 32 - work.candidates.length);
  assert(work.omittedCandidates > 0);
  for (const candidate of work.candidates) {
    assert.equal(candidate.readReview.parameters.jobId, candidate.nativeObservation.jobId);
    assert.equal(candidate.runtimeDisplayed, 'unknown');
    assert.equal(candidate.intendedGameUse, 'not-verified');
    assert.equal(candidate.nativeObservation.outputSha256.length, 64);
  }
});
