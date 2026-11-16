import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeToolOutput, TOOL_CONTEXT_LIMITS } from '../apps/agent/tool-context.ts';

const jobId = 'f87b2169-8282-4a57-a91f-510d7c34df51';
const sourceVersion = 'a'.repeat(64);
const payload = (sample = true) => ({
  playtestId: '565a089c-0980-4895-b795-21346e32c6b7',
  sourceVersion, imageBytes: 10000,
  ...(sample ? {
    selectedCaptureId: 'capture-1', captureTarget: 'target:done',
    stageProvenance: 'game-declared-untrusted',
    capture: { id: 'capture-1', sourceSha256: sourceVersion, sha256: 'b'.repeat(64),
      bytes: 10000, seconds: 4.125, phase: 'done', phaseProvenance: 'game-declared-untrusted' },
    stageEvidence: { provenance: 'game-declared-untrusted', detail: 'archived metadata '.repeat(150) },
  } : {}),
  observation: {
    id: jobId, status: 'completed', purpose: 'vision', model: 'actual-vision-model',
    projectId: 'project', sessionId: 'session', runId: 'run',
    requestId: 'image-observation:' + 'c'.repeat(64),
    sourceVersion, inputSha256: 'd'.repeat(64),
    inputManifest: [{ id: 'actual-frame', kind: 'image', sha256: 'e'.repeat(64), bytes: 8000, seconds: 0 }],
    result: {
      summary: 'Bounded still summary. '.repeat(100),
      observations: [
        { evidenceId: 'actual-frame', text: 'Visible HUD overlaps the player.', confidence: 0.9 },
        { evidenceId: 'actual-frame', text: 'The saved background is red.', confidence: 0.9 },
        { evidenceId: 'actual-frame', text: 'Other archived description.', confidence: 0.5 },
      ],
      unknowns: ['Continuous motion remains unknown.', 'Audio remains unheard.', 'Other uncertainty.'],
    },
  },
  coverage: 'Actual screenshot at this instant; not a continuous video or audio recording.',
});
const summarized = (value: unknown, limit = TOOL_CONTEXT_LIMITS.result - 220) =>
  summarizeToolOutput('inspect_playtest_capture', JSON.stringify(value), false, limit);
const projection = (value: unknown, limit?: number) => {
  const s = summarized(value, limit); assert(s.length <= (limit ?? TOOL_CONTEXT_LIMITS.result - 220));
  const v = JSON.parse(s);
  assert.equal(v.coverage, 'single-saved-image-only'); assert.equal(v.grantsAcceptance, false);
  return v;
};

test('saved still context keeps actionable observations and uncertainty before bulky stage metadata', () => {
  const p = payload(), copy = JSON.stringify(p), v = projection(p);
  assert.equal(v.observation.id, jobId); assert.equal(v.observation.status, 'completed');
  assert.equal(v.sourceVersion, sourceVersion);
  assert.equal(v.observation.result.observations[0].text, 'Visible HUD overlaps the player.');
  assert.equal(v.observation.result.observations[1].text, 'The saved background is red.');
  assert(v.observation.result.unknowns.includes('Audio remains unheard.'));
  assert.equal(v.observation.omittedObservations, 1);
  assert.equal(v.observation.omittedUnknowns, 1);
  assert.equal(v.observation.summaryTruncated, true);
  assert.equal(v.capture.id, 'capture-1'); assert.equal(v.capture.seconds, 4.125);
  assert.equal(v.capture.declaredPhase, 'done');
  assert.equal(v.capture.phaseProvenance, 'game-declared-untrusted');
  assert.equal(JSON.stringify(p), copy);
});

test('default final context never turns synthetic manifest time zero into capture time', () => {
  const v = projection(payload(false));
  assert.equal(v.capture.id, 'final'); assert.equal(v.capture.seconds, undefined);
  assert.equal(v.capture.declaredPhase, undefined);
  assert.equal(v.observation.result.observations[0].evidenceId, 'actual-frame');
});

test('unfinished image jobs expose their original status without displaying stale results', () => {
  for (const status of ['queued', 'running', 'unknown', 'interrupted', 'failed']) {
    const p = payload(); p.observation.status = status;
    Object.assign(p.observation, { error: 'Original image validation failed.' });
    const v = projection(p);
    assert.equal(v.observation.status, status);
    assert.equal(v.observation.result, undefined);
    assert.equal(v.observation.error, 'Original image validation failed.');
  }
});

test('short native image wrappers still carry explicit single-image scope', () => {
  const p = payload(false); p.observation.result = {
    summary: 'Short.', observations: [], unknowns: [],
  };
  assert(JSON.stringify(p).length < TOOL_CONTEXT_LIMITS.result - 220);
  const v = projection(p);
  assert.equal(v.capture.id, 'final'); assert.equal(v.observation.result.summary, 'Short.');
});

test('invalid saved-image bindings cannot produce the specialized observation projection', () => {
  const mutations: ((p: any) => void)[] = [
    p => { p.observation.sourceVersion = 'f'.repeat(64); },
    p => { p.observation.requestId = 'video-observation:' + 'c'.repeat(64); },
    p => { p.observation.purpose = 'score'; },
    p => { p.observation.inputManifest[0].kind = 'video'; },
    p => { p.observation.inputManifest[0].id = 'another-image'; },
    p => { p.observation.inputManifest.push(p.observation.inputManifest[0]); },
    p => { p.observation.result.observations[0].evidenceId = 'another-image'; },
    p => { p.capture.sourceSha256 = 'f'.repeat(64); },
    p => { p.capture.bytes = 8000; },
    p => { p.capture.seconds = -1; },
    p => { p.selectedCaptureId = 'capture-2'; },
    p => { p.imageBytes = 0; },
  ];
  for (const mutate of mutations) {
    const p = payload(); mutate(p);
    assert(!summarized(p).includes('"coverage":"single-saved-image-only"'));
  }
  assert(!summarizeToolOutput('get_perception_result', JSON.stringify(payload()), false)
    .includes('"coverage":"single-saved-image-only"'));
  assert(!summarizeToolOutput('inspect_playtest_capture', JSON.stringify(payload()), true)
    .includes('"coverage":"single-saved-image-only"'));
});

test('bounded summary preserves a validated fill location without promoting bounds into visibility', () => {
  const p = payload();
  Object.assign(p, { largeFillRegions: [{
    canvasId: 'canvas-1', bounds: { x: 0, y: 0, width: 100, height: 80 },
    buffer: { width: 320, height: 180 }, coverage: 0.14, ageMs: 10,
    paint: '#8f2038', globalAlpha: 1, composite: 'source-over', contextClip: 'none-observed',
    script: { path: 'index.html', line: 9, column: 1, sha256: 'f'.repeat(64) },
  }] });
  const v = projection(p);
  assert.equal(v.sampledFills[0].script.path, 'index.html');
  assert.deepEqual(v.sampledFills[0].bounds, [0, 0, 100, 80]);
  assert.equal(v.fillVisibility, 'unknown');
  assert.equal(v.observation.id, jobId); assert.equal(v.grantsAcceptance, false);
});

test('small allowance does not clip a specialized identity or pretend all descriptions were shown', () => {
  const p = payload(), s = summarized(p, 200);
  assert(s.length <= 200);
  assert(!s.includes('"coverage":"single-saved-image-only"'));
  for (const limit of [1100, 1560, 2000]) {
    const v = projection(p, limit);
    assert.equal(v.observation.id, jobId);
    assert(v.observation.omittedObservations > 0);
    assert(v.observation.omittedUnknowns > 0);
    assert.equal(v.observation.result.observations[0].text, 'Visible HUD overlaps the player.');
  }
});

test('long phase labels and additional sampled fill rows explicitly retain archive omissions', () => {
  const p = payload(); p.capture!.phase = 'long phase label '.repeat(20);
  const fill = {
    canvasId: 'canvas-1', bounds: { x: 0, y: 0, width: 100, height: 80 },
    buffer: { width: 320, height: 180 }, coverage: 0.14, ageMs: 10,
    paint: '#8f2038', globalAlpha: 1, composite: 'source-over', contextClip: 'none-observed',
    script: { path: 'assets/source-of-fill.js', line: 9, column: 1, sha256: 'f'.repeat(64) },
  };
  Object.assign(p, { largeFillRegions: [fill, fill, fill, fill] });
  const v = projection(p);
  assert.equal(v.capture.phaseTruncated, true);
  assert.equal(v.sampledFills.length + v.archivedFillRows, 4);
  assert(v.archivedFillRows >= 1); assert(v.sampledFills.length >= 1);
  assert.equal(v.observation.result.observations[0].confidence, 0.9);
});
