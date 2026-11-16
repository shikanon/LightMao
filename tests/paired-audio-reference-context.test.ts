import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import {
  referenceAudioMappedWindowSchema, referenceAudioObservationTimesPage,
} from '../apps/agent/reference-audio-container.ts';
import { referenceAudioContext } from '../apps/agent/reference-audio-context.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const referenceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function fixture() {
  // Explicit protocol boundary fixture. No event correspondence or original
  // game fidelity is asserted from these independently supplied clocks.
  const segments = [
    { firstSample: 0, frameCount: 240, parentStartSample: 2400, parentEndSample: 2640,
      ptsSamples: 240000, endPtsSamples: 240480 },
    { firstSample: 240, frameCount: 240, parentStartSample: 2640, parentEndSample: 2880,
      ptsSamples: 240528, endPtsSamples: 241008 },
    { firstSample: 480, frameCount: 240, parentStartSample: 2880, parentEndSample: 3120,
      ptsSamples: 240984, endPtsSamples: 241464 },
  ];
  const sample = referenceAudioMappedWindowSchema.parse({
    pipelineVersion: 'reference-audio-window-v2', sourceSha256: sha('original reference'),
    decoderSha256: sha('decoder'), window: { startSeconds: 5, durationSeconds: .1 },
    parent: { timelineReceiptId: sha('timeline'), timelineReceiptSha256: sha('receipt'),
      pcmSha256: sha('pcm'), decodedFramesSha256: sha('native frames'), nativeSampleRate: 48000 },
    audio: { id: 'reference-audio', offsetSeconds: 0, durationSeconds: .03,
      sha256: sha('submitted reference'), bytes: 1484, sampleRate: 24000, channels: 1,
      frameCount: 720, rms: .1, peak: .2, silent: false },
    segments, mappingSha256: sha(JSON.stringify(segments)), clock: 'decoded-frame-order',
    originalClock: 'original-container-pts', maximumModelSampleRoundingSeconds: 1 / 24000,
    semanticSynchronization: 'unverified',
  });
  const job = {
    id, status: 'completed', inputSha256: sha('two input WAVs'), outputSha256: sha('reply'),
    sourceVersion: sha('actual source'), referenceVersion: sample.sourceSha256,
    result: { summary: 'Explicit timing fixture.', observations: [
      { evidenceId: 'actual-audio', text: 'Actual independent interval.', confidence: .5,
        startSeconds: 1.25, endSeconds: 1.28 },
      { evidenceId: 'reference-audio', text: 'Original reference observation.', confidence: .5,
        startSeconds: 0, endSeconds: .03 },
    ], unknowns: ['Original uncertainty; event identity unverified.'] },
  } as unknown as PerceptionJob;
  const page = () => ({
    ...referenceAudioObservationTimesPage(sample, job, 1, 0, 16),
    referenceId, playtest: { id, audioClipId: 'audio-1', sourceSha256: job.sourceVersion },
  });
  return { sample, job, page };
}

test('paired reference context retains both sources and continues from displayed original PTS rows', () => {
  const f = fixture(), p = f.page(), before = JSON.stringify(p);
  const text = referenceAudioContext('inspect_playtest_capture', p, 1580);
  assert(text && text.length <= 1580);
  const v = JSON.parse(text);
  assert.equal(v.referenceId, referenceId);
  assert.deepEqual(v.playtest, p.playtest); assert.equal(v.sourceSha256, f.sample.sourceSha256);
  assert.equal(v.jobId, id); assert.equal(v.observationIndex, 1);
  assert.equal(v.observationSha256, sha(JSON.stringify(f.job.result!.observations[1])));
  assert(v.rows.length > 0); assert.deepEqual(v.rows, p.rows.slice(0, v.rows.length));
  assert.equal(v.nextOffset, v.rows.length < p.total ? v.rows.length : null);
  assert.equal(v.rows[0].seconds, 5); assert.equal(v.inputClock, 'decoded-frame-order');
  assert.equal(v.semanticSynchronization, 'unverified'); assert.equal(v.acceptance, false);
  assert.equal(JSON.stringify(p), before);
  const routed = JSON.parse(summarizeToolOutput('inspect_playtest_capture', JSON.stringify(p), false));
  assert.equal(routed.referenceId, referenceId); assert.deepEqual(routed.playtest, p.playtest);
});

test('noncompleted reference maps expose no historical observations or uncertainty as current facts', () => {
  const f = fixture();
  for (const status of ['queued', 'running', 'unknown', 'failed', 'interrupted'] as const) {
    f.job.status = status;
    const p = f.page();
    assert.equal(p.status, 'unmapped'); assert.equal(p.jobStatus, status);
    assert.equal(p.observation, undefined);
    assert.equal('observationSha256' in p ? p.observationSha256 : undefined, undefined);
    assert.deepEqual(p.unknowns, []); assert.deepEqual(p.rows, []); assert.equal(p.nextOffset, null);
    const rendered = referenceAudioContext('inspect_playtest_capture', p, 1580);
    assert(rendered); assert(!rendered.includes('Original reference observation.'));
    assert(!rendered.includes('Original uncertainty;'));
  }
});
