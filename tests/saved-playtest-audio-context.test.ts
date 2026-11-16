import test from 'node:test';
import assert from 'node:assert/strict';
import { savedPlaytestAudioContext } from '../apps/agent/saved-playtest-audio-context.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const id = '82e8a8eb-c76b-4af8-b35a-64671b5ac8c7';
const playtestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sourceVersion = 'a'.repeat(64), referenceVersion = 'b'.repeat(64);
function job(): any {
  return {
    id, purpose: 'audio', requestId: 'playtest-audio-observation:' + 'c'.repeat(64),
    sourceVersion, referenceVersion, model: 'original-audio-model', status: 'completed',
    inputManifest: [
      { id: 'actual-audio', kind: 'audio', sha256: 'd'.repeat(64), bytes: 48044, seconds: 5.125, durationSeconds: 1 },
      { id: 'reference-audio', kind: 'audio', sha256: 'e'.repeat(64), bytes: 24044, seconds: 0, durationSeconds: .5,
        clock: { version: 'audio-frame-order-clock-v1', clock: 'decoded-frame-order', originalClock: 'original-container-pts',
          sourceSha256: referenceVersion, timelineReceiptId: 'f'.repeat(64), timelineReceiptSha256: '1'.repeat(64),
          parentPcmSha256: '2'.repeat(64), decodedFramesSha256: '3'.repeat(64), mappingSha256: '4'.repeat(64),
          nativeSampleRate: 44100, sampleRate: 24000, frameCount: 12000, segmentCount: 2,
          maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified' } },
    ],
    result: {
      summary: 'Original untrusted two-clip observation. '.repeat(50),
      observations: [
        { evidenceId: 'actual-audio', text: 'Actual captured sound.', confidence: .9, startSeconds: 5.25, endSeconds: 5.75 },
        { evidenceId: 'reference-audio', text: 'Reference clip speech.', confidence: .8,
          startSeconds: .123456789, endSeconds: .25, transcript: 'Original words.' },
        { evidenceId: 'actual-audio', text: 'Untimed sound.', confidence: .4 },
      ],
      unknowns: ['Independent clocks; event correspondence unknown.', 'Original gaps were not heard.', 'Third unknown.'],
    },
  };
}
function wrapper(): any {
  return {
    playtestId, captureKind: 'audio', sourceVersion, audioBytes: 48044,
    audio: { id: 'audio-1', playtestId, sourceSha256: sourceVersion,
      sha256: '5'.repeat(64), manifestSha256: '6'.repeat(64), bytes: 96044,
      sampleRate: 24000, channels: 1, frameCount: 48000, offsetSeconds: 4.125, durationSeconds: 2,
      provenance: 'host-webcontents-audio-capture', playbackMuted: true, acceptance: false },
    audioWindow: {
      version: 'playtest-pcm-window-v1',
      parent: { playtestId, projectId: id, sessionId: id, clipId: 'audio-1',
        sourceSha256: sourceVersion, captureSessionId: id, sourceWebContentsId: 1,
        sourceURL: 'http://127.0.0.1/game', sha256: '5'.repeat(64), bytes: 96044,
        manifestSha256: '6'.repeat(64), webm: { mime: 'audio/webm', sha256: '7'.repeat(64), bytes: 10 },
        sampleRate: 24000, channels: 1, frameCount: 48000, offsetSeconds: 4.125, durationSeconds: 2 },
      window: { startSample: 24000, endSample: 48000 },
      actual: { sha256: 'd'.repeat(64), bytes: 48044, offsetSeconds: 5.125, durationSeconds: 1,
        sampleRate: 24000, channels: 1, frameCount: 24000, rms: .1, peak: .2, silent: false },
    },
    referenceAudio: { referenceId: id, sourceVersion: referenceVersion,
      window: { startSeconds: 10, durationSeconds: .5 } },
    observation: job(),
  };
}
function projection(name: string, p: any, limit = 1580) {
  const before = JSON.stringify(p), s = savedPlaytestAudioContext(name, p, limit);
  assert(s && s.length <= limit); assert.equal(JSON.stringify(p), before);
  const v = JSON.parse(s); assert.equal(v.grantsAcceptance, false);
  assert.equal(v.semanticSynchronization, 'unverified'); return v;
}
test('ordinary paired audio keeps the two input clocks and indexed times independent', () => {
  const p = job(), v = projection('get_perception_result', p);
  assert.equal(v.id, id); assert.equal(v.sourceVersion, sourceVersion); assert.equal(v.referenceVersion, referenceVersion);
  assert.deepEqual(v.result.observations, p.result.observations.slice(0, 2).map((o: any, index: number) => ({ index, ...o })));
  assert.equal(v.audios[0].seconds, 5.125); assert.equal(v.audios[1].seconds, 0);
  assert.equal(v.audios[1].clock.clock, 'decoded-frame-order');
  assert.equal(v.audios[1].clock.segmentCount, 2); assert.equal(v.audios[0].clock, undefined);
  assert.equal(v.omittedObservations, 1); assert.equal(v.omittedUnknowns, 1);
  assert.equal(v.fidelityVerdict, undefined);
});
test('ordinary wrapper exposes the original job and exact parent sample selection', () => {
  const p = wrapper(), v = projection('inspect_playtest_capture', p);
  assert.equal(v.id, id); assert.equal(v.playtestId, playtestId); assert.equal(v.audioClipId, 'audio-1');
  assert.deepEqual(v.actualWindow, p.audioWindow.window);
  assert.equal(v.actualCaptureClock, 'host-capture-offset');
  const s = summarizeToolOutput('inspect_playtest_capture', JSON.stringify(p), false);
  assert.equal(JSON.parse(s).id, id);
});
test('unfinished ordinary jobs cannot display stale observations, transcript or verdict', () => {
  for (const status of ['queued', 'running', 'unknown', 'failed', 'interrupted']) {
    for (const name of ['inspect_playtest_capture', 'get_perception_result']) {
      const p = name === 'inspect_playtest_capture' ? wrapper() : job(), j = p.observation ?? p;
      j.status = status; j.error = 'Original uncertain request.';
      const v = projection(name, p);
      assert.equal(v.status, status); assert.equal(v.result, undefined);
      assert.equal(v.error, j.error); assert.equal(v.omittedObservations, undefined);
      assert.equal(JSON.parse(summarizeToolOutput(name, JSON.stringify(p), false)).result, undefined);
    }
  }
});
test('single clip and untimed facts retain bounded scope and explicit omissions', () => {
  const p = job(); p.inputManifest.pop(); delete p.referenceVersion;
  p.result.observations = [p.result.observations[2]];
  p.result.observations[0].text = 'Original lengthy sound description. '.repeat(35);
  p.result.observations[0].transcript = 'Original speech. '.repeat(400);
  p.result.transcript = 'Unsegmented transcript.';
  const v = projection('get_perception_result', p);
  assert.equal(v.audios.length, 1); assert.equal(v.result.observations[0].startSeconds, undefined);
  assert.equal(v.textTruncated, true); assert.equal(v.transcriptTruncated, true);
  assert.equal(v.aggregateTranscriptOmitted, true);
  assert.equal(v.coverage, 'submitted-audio-clips-only');
});
test('native capture time stays fixed engine time and legacy reference offsets are not relabeled as frame order', () => {
  const p = wrapper();
  p.audio.provenance = 'godot-movie-writer-audio'; p.audio.clock = 'fixed-engine-time';
  const old = p.audioWindow.parent;
  p.audioWindow.version = 'godot-playtest-pcm-window-v1';
  const { captureSessionId: _capture, sourceWebContentsId: _contents, sourceURL: _url, webm: _webm, ...parent } = old;
  p.audioWindow.parent = { ...parent, provenance: 'godot-movie-writer-audio', clock: 'fixed-engine-time',
    movie: { engineJobId: id, movieManifestSha256: '7'.repeat(64),
      container: { sha256: '8'.repeat(64), bytes: 100, mime: 'video/x-msvideo' },
      exactPcm: { sha256: '9'.repeat(64), bytes: 100, sampleRate: 44100, channels: 2 } } };
  const v = projection('inspect_playtest_capture', p);
  assert.equal(v.actualCaptureClock, 'fixed-engine-time'); assert.equal(v.audioClipId, 'audio-1');
  assert.deepEqual(v.actualWindow, { startSample: 24000, endSample: 48000 });
  const legacy = job(); delete legacy.inputManifest[1].clock;
  legacy.inputManifest[1].seconds = 10;
  legacy.result.observations[1].startSeconds = 10.125; legacy.result.observations[1].endSeconds = 10.25;
  const r = projection('get_perception_result', legacy);
  assert.equal(r.audios[1].clock, undefined); assert.equal(r.audios[1].seconds, 10);
  assert.equal(r.result.observations[1].startSeconds, 10.125);
});
test('independent reviews, wrong evidence, conflicting sources and out-of-window timing retain the original path', () => {
  const mutations: ((p: any) => void)[] = [
    p => { p.observation.audioFidelityReview = { version: 'independent-review' }; },
    p => { p.observation.result.audioFidelityReview = { version: 'independent-review' }; },
    p => { p.sourceVersion = '8'.repeat(64); },
    p => { p.audio.id = 'audio-0'; },
    p => { p.audioWindow.parent.manifestSha256 = '9'.repeat(64); },
    p => { p.audioWindow.actual.sha256 = '9'.repeat(64); },
    p => { p.observation.inputManifest[1].clock.sourceSha256 = sourceVersion; },
    p => { p.observation.inputManifest[0].clock = p.observation.inputManifest[1].clock; },
    p => { p.observation.inputManifest[1].durationSeconds = 1; },
    p => { p.observation.result.observations[0].evidenceId = 'invented'; },
    p => { p.observation.result.observations[0].startSeconds = 0; },
    p => { p.observation.result.observations[1].endSeconds = .6; },
    p => { p.observation.result.observations[1].timeBasis = 'clip-relative'; },
  ];
  for (const mutate of mutations) {
    const p = wrapper(); mutate(p);
    assert.equal(savedPlaytestAudioContext('inspect_playtest_capture', p, 1580), undefined);
  }
  assert.equal(savedPlaytestAudioContext('analyze_reference', job(), 1580), undefined);
  assert.equal(savedPlaytestAudioContext('get_perception_result', job(), 300), undefined);
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(job()), true)
    .includes('"version":"playtest-audio-observation-context-v1"'));
});
