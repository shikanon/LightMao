import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeToolOutput, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';

const sourceVersion = 'a'.repeat(64), jobId = '82e8a8eb-c76b-4af8-b35a-64671b5ac8c7';
const payload = () => ({
  id: jobId, purpose: 'audio', requestId: 'reference-window:' + 'b'.repeat(64),
  sourceVersion, model: 'original-audio-model', status: 'completed',
  inputManifest: [{
    id: 'reference-audio', kind: 'audio', sha256: 'c'.repeat(64), bytes: 48078,
    seconds: 0, durationSeconds: 1,
    clock: {
      version: 'audio-frame-order-clock-v1', clock: 'decoded-frame-order', originalClock: 'original-container-pts',
      sourceSha256: sourceVersion, timelineReceiptId: 'd'.repeat(64), timelineReceiptSha256: 'e'.repeat(64),
      parentPcmSha256: 'f'.repeat(64), decodedFramesSha256: '1'.repeat(64), mappingSha256: '2'.repeat(64),
      nativeSampleRate: 44100, sampleRate: 24000, frameCount: 24000, segmentCount: 3,
      maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified',
    },
  }],
  result: {
    summary: 'Original untrusted audio description. '.repeat(60),
    observations: [
      { evidenceId: 'reference-audio', text: 'Audible peak.', confidence: .9, startSeconds: .123456789 },
      { evidenceId: 'reference-audio', text: 'Speech in the selected WAV.', confidence: .8,
        startSeconds: .25, endSeconds: .5, transcript: 'Original short phrase.' },
      { evidenceId: 'reference-audio', text: 'Untimed event.', confidence: .4 },
      { evidenceId: 'reference-audio', text: 'Exclusive end.', confidence: .9, startSeconds: 1 },
    ],
    unknowns: ['Original PTS gaps remain unheard.', 'Semantic synchronization is unknown.', 'Third unknown.'],
  },
});
function projection(p = payload(), name = 'get_perception_result', limit = TOOL_CONTEXT_LIMITS.result - 220) {
  const original = JSON.stringify(p), s = summarizeToolOutput(name, original, false, limit);
  assert(s.length <= limit); assert.equal(JSON.stringify(p), original);
  const v = JSON.parse(s); assert.equal(v.version, 'reference-audio-observation-context-v1');
  assert.equal(v.grantsAcceptance, false); return v;
}

test('reference WAV context preserves indexed original times and uncertainty before bulky prose', () => {
  for (const name of ['analyze_reference', 'get_perception_result']) {
    const p = payload(), v = projection(p, name);
    assert.equal(v.id, jobId); assert.equal(v.sourceVersion, sourceVersion); assert.equal(v.status, 'completed');
    assert.equal(v.audio.seconds, 0); assert.equal(v.audio.durationSeconds, 1);
    assert.equal(v.audio.clock, 'decoded-frame-order'); assert.equal(v.audio.segmentCount, 3);
    assert.deepEqual(v.result.observations, p.result.observations.slice(0, 2).map((o, index) => ({ index, ...o })));
    assert.deepEqual(v.result.unknowns, p.result.unknowns.slice(0, 2));
    assert.equal(v.omittedObservations, 2); assert.equal(v.omittedUnknowns, 1);
    assert.equal(v.summaryTruncated, true);
    assert.equal(v.semanticSynchronization, 'unverified');
    assert.match(v.note, /audioObservation/u);
  }
});

test('short reference audio jobs retain explicit bounded frame-order scope', () => {
  const p = payload(); p.result = { summary: 'Short.', observations: [], unknowns: [] };
  assert(JSON.stringify(p).length < TOOL_CONTEXT_LIMITS.result - 220);
  const v = projection(p); assert.equal(v.result.summary, 'Short.');
  assert.equal(v.coverage, 'single-submitted-reference-wav-only');
});

test('unfinished audio jobs preserve their identity and cannot display stale previous observations', () => {
  for (const status of ['queued', 'running', 'failed', 'unknown', 'interrupted']) {
    const p = payload(); p.status = status; Object.assign(p, { error: 'Original request state is uncertain.' });
    const v = projection(p);
    assert.equal(v.status, status); assert.equal(v.result, undefined);
    assert.equal(v.error, 'Original request state is uncertain.');
  }
});

test('timing remains absent when the original observation did not supply it', () => {
  const p = payload(); p.result.observations = [p.result.observations[2]];
  const v = projection(p), o = v.result.observations[0];
  assert.equal(o.index, 0); assert.equal(o.startSeconds, undefined); assert.equal(o.endSeconds, undefined);
  assert.equal(o.confidence, .4);
});

test('audio projection marks text and transcript omissions without stitching windows', () => {
  const p = payload();
  p.result.observations[0].text = 'Long description. '.repeat(60);
  p.result.observations[1].transcript = 'Original speech. '.repeat(500);
  Object.assign(p.result, { transcript: 'Unsegmented original transcript. '.repeat(100) });
  const v = projection(p);
  assert.equal(v.textTruncated, true); assert.equal(v.transcriptTruncated, true);
  assert.equal(v.result.transcript, undefined); assert.equal(v.aggregateTranscriptOmitted, true);
  assert(v.result.observations[1].transcript.endsWith('…'));
  assert.deepEqual(v.result.observations.map((o: any) => [o.startSeconds, o.endSeconds]),
    [[.123456789, undefined], [.25, .5]]);
});

test('inconsistent evidence, clock and result timing decline the specialized projection', () => {
  const mutations: ((p: any) => void)[] = [
    p => { p.id = 'unverified-id'; },
    p => { p.requestId = 'playtest-audio-observation:' + 'b'.repeat(64); },
    p => { p.purpose = 'vision'; },
    p => { p.inputManifest[0].id = 'actual-audio'; },
    p => { p.inputManifest[0].kind = 'image'; },
    p => { p.inputManifest.push(p.inputManifest[0]); },
    p => { p.inputManifest[0].seconds = 5; },
    p => { p.inputManifest[0].durationSeconds = 2; },
    p => { p.inputManifest[0].clock.sourceSha256 = 'f'.repeat(64); },
    p => { p.inputManifest[0].clock.frameCount = 23999; },
    p => { p.result.observations[0].evidenceId = 'invented'; },
    p => { p.result.observations[0].startSeconds = 2; },
    p => { p.result.observations[1].endSeconds = .1; },
    p => { p.result.observations[0].timeBasis = 'source-absolute'; },
  ];
  for (const mutate of mutations) {
    const p = payload(); mutate(p);
    assert(!summarizeToolOutput('get_perception_result', JSON.stringify(p), false)
      .includes('"version":"reference-audio-observation-context-v1"'));
  }
  const legacy: any = payload(); delete legacy.inputManifest[0].clock;
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(legacy), false)
    .includes('"version":"reference-audio-observation-context-v1"'));
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(payload()), true)
    .includes('"version":"reference-audio-observation-context-v1"'));
});

test('tiny budgets decline projection instead of truncating job identities or timing', () => {
  const v = projection(payload(), 'get_perception_result', 1400);
  assert.equal(v.result.observations.length, 2); assert.equal(v.id, jobId);
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(payload()), false, 300)
    .includes('"version":"reference-audio-observation-context-v1"'));
});
