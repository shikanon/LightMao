import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { audioFidelityContext } from '../apps/agent/audio-fidelity-context.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const gaps = Array.from({ length: 24 }, (_, i) => ({ startSample: 100000 + i * 4, endSample: 100001 + i * 4 }));
const reviews = Array.from({ length: 24 }, (_, i) => ({ jobId: randomUUID(), status: 'verified',
  decision: 'faithful', interval: { startSample: i * 2, endSample: i * 2 + 1 } }));
function page(offset = 0) {
  const missing = gaps.slice(offset, offset + 16);
  return {
    referenceId: randomUUID(), sourceVersion: sha('current-source'), referenceVersion: sha('original-media'),
    timelineReceiptId: sha('timeline-id'), timelineReceiptSha256: sha('timeline'),
    sampleRate: 24000, offset, requiredIntervals: offset ? [] : [{ startSample: 0, endSample: 200000 }],
    totalRequiredIntervals: 1, coveredIntervals: [], totalCoveredIntervals: 0,
    missingIntervals: missing, totalMissingIntervals: gaps.length,
    frameOrderCoverage: Object.fromEntries(['native', 'parentPcm'].map(key => [key, {
      sampleRate: key === 'native' ? 44100 : 24000, required: { startSample: 0, endSample: 200000 },
      coveredIntervals: [], totalCoveredIntervals: 0, missingIntervals: missing, totalMissingIntervals: gaps.length,
    }])),
    frameOrderCoverageAuthority: 'verified-original-frame-order-samples',
    reviews: reviews.slice(offset, offset + 16), totalReviews: reviews.length, blockingReviewCount: 0,
    ...(offset + 16 < gaps.length ? { nextOffset: offset + 16 } : {}),
    completeRecordedAudio: false, wholeGameAcceptance: false,
    coverageAuthority: 'verified-current-source-native-audio-reviews-only',
  };
}

test('bounded Main coverage pages expose every missing native sample and review without skipping hidden rows', () => {
  const seen: Record<string, any[]> = { pts: [], native: [], parentPcm: [], reviews: [] };
  let offset: number | null = 0, iterations = 0;
  while (offset !== null) {
    const original = page(offset), before = JSON.stringify(original);
    const text = audioFidelityContext('list_references', original, 1580)!;
    assert(text && text.length <= 1580);
    const p = JSON.parse(text);
    assert.equal(p.completeRecordedAudio, false); assert.equal(p.wholeGameAcceptance, false);
    assert.equal(p.frameOrderCoverage.native.totalMissingIntervals, gaps.length);
    seen.pts.push(...p.missingIntervals);
    for (const key of ['native', 'parentPcm']) seen[key].push(...p.frameOrderCoverage[key].missingIntervals);
    seen.reviews.push(...p.reviews);
    if (p.nextOffset !== null) {
      assert(p.nextOffset > offset, 'A normal budget must leave at least one row in every active list');
      // Larger individual arrays can contain extra visible rows; a shared
      // cursor moves only through the common prefix and re-displays the rest.
      const count = p.nextOffset - offset;
      for (const key of Object.keys(seen)) seen[key].splice(seen[key].length - (
        key === 'reviews' ? p.reviews.length : key === 'pts' ? p.missingIntervals.length
          : p.frameOrderCoverage[key].missingIntervals.length) + count);
    }
    assert.equal(JSON.stringify(original), before);
    offset = p.nextOffset; assert(++iterations <= 24);
  }
  assert.deepEqual(seen.pts, gaps); assert.deepEqual(seen.native, gaps); assert.deepEqual(seen.parentPcm, gaps);
  assert.deepEqual(seen.reviews, reviews);
});

test('an omitted current gap remains blocking and a full native continuation cannot become an end-of-data claim', () => {
  const original = page(0), before = JSON.stringify(original);
  const tiny = audioFidelityContext('list_references', original, 1250)!;
  const p = JSON.parse(tiny);
  assert.equal(p.completeRecordedAudio, false);
  assert.equal(p.frameOrderCoverage.native.totalMissingIntervals, 24);
  assert.equal(p.nextOffset, 0); assert.equal(p.rowsUnavailable, true);
  assert(p.contextOmittedRows > 0); assert.match(p.note, /回读原页/u);
  assert.equal(JSON.stringify(original), before);
  const onlyHidden = { ...page(24), nextOffset: 40 };
  const hidden = JSON.parse(audioFidelityContext('list_references', onlyHidden, 1580)!);
  assert.equal(hidden.nextOffset, 24); assert.equal(hidden.rowsUnavailable, true);
  assert.equal(hidden.nativePageMoreAvailable, true);
});

test('invalid complete status cannot enter an audio context projection and legacy archived pages keep their interpretation', () => {
  const original = page();
  assert.equal(audioFidelityContext('list_references', { ...original,
    completeRecordedAudio: true, audioAssessmentRef: sha('unearned-aggregate'), verifiedVerdictJobCount: 24 }, 1580), undefined);
  const { offset: _offset, ...legacy } = original;
  assert.equal(audioFidelityContext('list_references', legacy, 1580), undefined);
  assert.equal(audioFidelityContext('other_tool', original, 1580), undefined);
});
