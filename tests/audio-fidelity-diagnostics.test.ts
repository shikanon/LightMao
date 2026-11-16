import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { audioFidelityContext } from '../apps/agent/audio-fidelity-context.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture(frameOrder = false) {
  const sourceVersion = hash('source'), referenceVersion = hash('original');
  const playtestId = randomUUID(), referenceId = randomUUID();
  const clock = frameOrder ? {
    version: 'audio-frame-order-clock-v1', clock: 'decoded-frame-order', originalClock: 'original-container-pts',
    sourceSha256: referenceVersion, timelineReceiptId: hash('timeline-id'), timelineReceiptSha256: hash('timeline'),
    parentPcmSha256: hash('reference-pcm'), decodedFramesSha256: hash('frames'), mappingSha256: hash('mapping'),
    nativeSampleRate: 24000, sampleRate: 24000, frameCount: 19200, segmentCount: 1,
    maximumModelSampleRoundingSeconds: 1 / 24000, semanticSynchronization: 'unverified',
  } : undefined;
  const inputs = [
    { id: 'actual-audio', kind: 'audio', sha256: hash('actual'), bytes: 24044, seconds: 12.5, durationSeconds: .5 },
    { id: 'reference-audio', kind: 'audio', sha256: hash('reference'), bytes: 38444,
      seconds: frameOrder ? 0 : 3, durationSeconds: .8, ...(clock ? { clock } : {}) },
  ];
  const version = frameOrder ? 'game-audio-fidelity-v2-frame-order' : 'game-audio-fidelity-v1';
  const verdict = {
    version, decision: 'revise',
    criteria: ['music', 'effects', 'speech', 'mix', 'timing'].map(criterion => ({
      criterion, status: criterion === 'effects' ? 'different' : 'matched', confidence: .9,
      actual: { evidenceId: 'actual-audio', description: criterion === 'effects' ? 'fixture-tone-hz=440' : 'Bounded fixture dimension.',
        startSeconds: inputs[0].seconds, endSeconds: inputs[0].seconds + inputs[0].durationSeconds },
      reference: { evidenceId: 'reference-audio', description: criterion === 'effects' ? 'fixture-tone-hz=880' : 'Bounded fixture dimension.',
        startSeconds: inputs[1].seconds, endSeconds: inputs[1].seconds + inputs[1].durationSeconds },
    })), uncertainties: [] as string[],
  };
  return {
    playtestId, captureKind: 'audio', sourceVersion, audioBytes: 24044,
    audio: { id: 'audio-0', playtestId, sourceSha256: sourceVersion, sha256: hash('actual'), bytes: 24044,
      manifestSha256: hash('capture-manifest'), offsetSeconds: 12.5, durationSeconds: .5,
      provenance: 'host-webcontents-audio-capture' },
    referenceAudio: { referenceId, sourceVersion: referenceVersion, window: frameOrder ? { native: {
      timelineReceiptId: hash('timeline-id'), timelineReceiptSha256: hash('timeline'), sampleRate: 24000,
      startPtsSample: 0, endPtsSample: 19200, firstSample: 0,
    } } : { startSeconds: 3, durationSeconds: .8 } },
    observation: { id: randomUUID(), purpose: 'audio', status: 'completed',
      requestId: 'playtest-audio-observation:' + hash('intent'), sourceVersion, referenceVersion,
      inputSha256: hash('inputs'), outputSha256: hash('output'),
      audioFidelityReview: { version, contextSha256: hash('review-context') }, inputManifest: inputs,
      result: { summary: 'An explicit independent fixture.', observations: [],
        unknowns: ['Whole-game semantic synchronization is unverified.'], audioFidelityReview: structuredClone(verdict) } },
    fidelityVerdict: verdict, fidelityScope: 'both-complete-submitted-clips-only',
  };
}
const project = (v: unknown, limit = 1580) => {
  const s = audioFidelityContext('inspect_playtest_capture', v, limit);
  assert(s && s.length <= limit); return JSON.parse(s);
};

test('first independent-review context prioritizes original mismatch and keeps both complete WAV clocks', () => {
  for (const frameOrder of [false, true]) {
    const value = fixture(frameOrder), before = JSON.stringify(value), p = project(value);
    const d = p.fidelityDiagnostics; assert(d);
    const effects = d.criteria[0]; assert.equal(effects.index, 1); assert.equal(effects.criterion, 'effects');
    assert.equal(effects.status, 'different'); assert.equal(effects.confidence, .9);
    assert.equal(effects.actual.description, 'fixture-tone-hz=440');
    assert.equal(effects.reference.description, 'fixture-tone-hz=880');
    assert.deepEqual(effects.actual.range, [12.5, 13]);
    assert.deepEqual(effects.reference.range, frameOrder ? [0, .8] : [3, 3.8]);
    assert.equal(d.clocks[0], 'host-capture-offset');
    assert.equal(d.clocks[1], frameOrder ? 'decoded-frame-order' : 'original-container-pts');
    assert.equal(d.criteria.length + d.omitted.criteria, 5);
    assert.equal((d.unknowns?.length ?? 0) + d.omitted.unknowns, 1);
    assert.equal(p.observation.id, value.observation.id);
    assert.deepEqual(p.referenceAudio.window, value.referenceAudio.window);
    assert.equal(p.sourceVersion, value.sourceVersion); assert.equal(p.audio.sha256, value.audio.sha256);
    assert.equal(p.wholeGameAcceptance, false); assert.equal(p.semanticSynchronization, 'unverified');
    assert.equal(JSON.stringify(value), before);
  }
});

test('uncertain and faithful reviews keep original dimensions and unknowns without becoming game acceptance', () => {
  const value = fixture();
  value.fidelityVerdict.decision = 'uncertain';
  value.fidelityVerdict.criteria[1].status = 'uncertain';
  value.fidelityVerdict.uncertainties.push('Cannot establish the sound event correspondence.');
  value.observation.result.audioFidelityReview = structuredClone(value.fidelityVerdict);
  const uncertain = project(value);
  assert.equal(uncertain.fidelityVerdict.decision, 'uncertain');
  assert.equal(uncertain.fidelityDiagnostics.criteria[0].status, 'uncertain');
  assert.equal((uncertain.fidelityDiagnostics.uncertainties?.length ?? 0) + uncertain.fidelityDiagnostics.omitted.uncertainties, 1);
  value.fidelityVerdict.decision = 'faithful';
  value.fidelityVerdict.criteria[1].status = 'matched'; value.fidelityVerdict.uncertainties = [];
  value.observation.result.audioFidelityReview = structuredClone(value.fidelityVerdict);
  const faithful = project(value);
  assert.equal(faithful.fidelityVerdict.decision, 'faithful');
  assert(faithful.fidelityDiagnostics.criteria.every((c: any) => c.status === 'matched'));
  assert.equal(faithful.wholeGameAcceptance, false);
});

test('every unfinished status hides all old verdicts and repair facts', () => {
  for (const status of ['queued', 'running', 'unknown', 'failed', 'interrupted']) {
    const value = fixture(); value.observation.status = status;
    const p = project(value);
    assert.equal(p.observation.status, status); assert.equal(p.fidelityVerdict, undefined);
    assert.equal(p.fidelityDiagnostics, undefined); assert.equal(p.observation.outputSha256, undefined);
    assert(!JSON.stringify(p).includes('fixture-tone'));
  }
});

test('unbound source, mismatched original review and incomplete ranges cannot supply repair diagnostics', () => {
  const mutations: ((v: ReturnType<typeof fixture>) => void)[] = [
    v => { v.observation.sourceVersion = hash('foreign'); },
    v => { v.observation.referenceVersion = hash('foreign'); },
    v => { v.audio.sourceSha256 = hash('foreign'); },
    v => { v.audio.playtestId = randomUUID(); },
    v => { v.observation.inputManifest[0].sha256 = hash('foreign'); },
    v => { v.observation.inputManifest[0].seconds += .1; },
    v => { v.observation.inputManifest[1].clock!.sourceSha256 = hash('foreign'); },
    v => { v.referenceAudio.window.native!.timelineReceiptSha256 = hash('foreign'); },
    v => { v.observation.result.audioFidelityReview.criteria[1].actual.description = 'Injected different result'; },
    v => { v.fidelityVerdict.criteria[1].actual.endSeconds -= .1;
      v.observation.result.audioFidelityReview = structuredClone(v.fidelityVerdict); },
    v => { v.fidelityVerdict.version = 'game-audio-fidelity-v1';
      v.observation.result.audioFidelityReview = structuredClone(v.fidelityVerdict); },
  ];
  for (const mutate of mutations) {
    const value = fixture(true); mutate(value);
    assert.equal(project(value).fidelityDiagnostics, undefined);
  }
  const ordinary = fixture(); delete (ordinary.observation as any).audioFidelityReview;
  assert.equal(audioFidelityContext('inspect_playtest_capture', ordinary, 1580), undefined);
  assert.equal(audioFidelityContext('get_perception_result', fixture(), 1580), undefined);
});

test('native audio clock is retained and every five-state cell is original when the budget admits it', () => {
  const value = fixture();
  value.audio.provenance = 'godot-movie-writer-audio';
  (value.audio as any).clock = 'fixed-engine-time';
  const p = project(value, 2100);
  assert.equal(p.fidelityDiagnostics.clocks[0], 'fixed-engine-time');
  assert.deepEqual(p.fidelityDiagnostics.states, value.fidelityVerdict.criteria.map(c => [c.criterion, c.status, c.confidence]));
  assert.equal(p.referenceAudio.sourceVersion, value.referenceAudio.sourceVersion);
  delete (value.audio as any).clock;
  assert.equal(project(value).fidelityDiagnostics, undefined);
});

test('long diagnostic text and small budgets are explicit omissions without altering original criteria', () => {
  const value = fixture();
  value.fidelityVerdict.criteria[1].actual.description = 'Original actual sound description. '.repeat(15);
  value.fidelityVerdict.criteria[1].reference.description = 'Original reference sound description. '.repeat(15);
  value.fidelityVerdict.uncertainties = ['An uncertainty with details. '.repeat(15)];
  value.observation.result.audioFidelityReview = structuredClone(value.fidelityVerdict);
  const before = JSON.stringify(value), p = project(value);
  assert(p.fidelityDiagnostics.textTruncated);
  assert(p.fidelityDiagnostics.criteria[0].actual.description.endsWith('…'));
  assert.equal(p.fidelityDiagnostics.criteria.length + p.fidelityDiagnostics.omitted.criteria, 5);
  assert.equal((p.fidelityDiagnostics.uncertainties?.length ?? 0) + p.fidelityDiagnostics.omitted.uncertainties, 1);
  const small = project(value, 1200);
  assert.equal(small.fidelityDiagnostics, undefined); assert.equal(small.fidelityVerdict.decision, 'revise');
  assert.match(small.note, /归档|原job/u);
  assert.equal(audioFidelityContext('inspect_playtest_capture', value, 500), undefined);
  assert.equal(JSON.stringify(value), before);
});
