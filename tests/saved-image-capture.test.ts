import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { PlaytestJob } from '../packages/shared/types.ts';
import { boundSavedImageCapture } from '../apps/agent/saved-image-capture.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
function fixture(selector = 'target:combat') {
  const capture = {
    id: 'capture-7', seconds: 12.5, bytes: 200, sha256: sha('pixels'),
    observationId: 'observed', sourceSha256: sha('source'), phase: 'battle',
    phaseProvenance: 'game-declared-untrusted' as const,
  };
  const evidence = {
    provenance: 'game-declared-untrusted', observationId: capture.observationId,
    sourceSha256: capture.sourceSha256, captureId: capture.id,
    captureSha256: capture.sha256, captureKind: 'sample-jpeg',
  };
  const job = {
    id: 'play', sourceSha256: capture.sourceSha256, status: 'failed',
    captures: [capture], captureTargets: [{ id: 'combat', evidence }],
    stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'battle' }] },
    stopEvidence: { match: evidence, satisfied: false },
    screenshotSha256: sha('final pixels'), finalCaptureSeconds: 20,
  } as unknown as PlaytestJob;
  const args: Record<string, unknown> = { playtestId: job.id, captureId: selector };
  const value: Record<string, any> = {
    playtestId: job.id, capture: structuredClone(capture), sourceVersion: job.sourceSha256,
    imageBytes: capture.bytes, selectedCaptureId: capture.id,
    stageEvidence: structuredClone(selector === 'stop' ? job.stopEvidence : evidence),
    stageProvenance: 'game-declared-untrusted',
    ...(selector !== 'stop' ? { captureTarget: selector } : {}),
  };
  const original = { sha256: capture.sha256, bytes: capture.bytes };
  return { job, args, value, original };
}
const read = (f: ReturnType<typeof fixture>) =>
  boundSavedImageCapture(f.job, f.args, f.value, f.original);

test('a failed stop experiment keeps its genuine match image without claiming the requested hold succeeded', () => {
  const f = fixture('stop'), before = JSON.stringify(f);
  const bound = read(f)!;
  assert.equal(bound.id, 'capture-7'); assert.equal(bound.requestedSelector, 'stop');
  assert.equal(bound.declaredPhase, 'battle');
  assert.equal((bound as any).passed, undefined);
  assert.equal(JSON.stringify(f), before);
});

test('a native Godot sample preserves fixed-engine capture time and original bytes', () => {
  const f = fixture();
  const saved = f.job.captures![0];
  saved.nativeFrame = {
    version: 'godot-rendered-frame-v1', engineJobId: 'engine',
    movieManifestSha256: sha('manifest'), containerSha256: sha('avi'),
    observationsSha256: sha('inputs'), driverSha256: sha('driver'),
    frameIndex: 750, engineFrame: 750, provenance: 'original-avi-jpeg',
    clock: 'fixed-engine-time', acceptance: false,
  };
  f.value.capture = structuredClone(saved);
  assert.equal(read(f)?.seconds, 12.5);
  assert.equal(read(f)?.sha256, saved.sha256);
});

test('legacy final image remains bound when capture time was never recorded, without borrowing a sample phase', () => {
  const f = fixture();
  f.args = { playtestId: f.job.id };
  f.value = { playtestId: f.job.id, sourceVersion: f.job.sourceSha256, imageBytes: 400 };
  f.original = { sha256: f.job.screenshotSha256!, bytes: 400 };
  delete f.job.finalCaptureSeconds;
  const bound = read(f)!;
  assert.equal(bound.id, 'final'); assert.equal(bound.seconds, undefined);
  assert.equal(bound.declaredPhase, undefined);
  assert.equal(bound.requestedSelector, undefined);
  assert.equal((bound as any).visualScore, undefined);
});

test('an original stop match bound to the final PNG remains distinct from a JPEG sample', () => {
  const f = fixture('stop');
  Object.assign(f.job.stopEvidence!.match, {
    captureId: 'final', captureKind: 'final-png', captureSha256: f.job.screenshotSha256,
  });
  f.original = { sha256: f.job.screenshotSha256!, bytes: 400 };
  f.value.imageBytes = 400;
  delete f.value.capture;
  f.value.selectedCaptureId = 'final';
  f.value.stageEvidence = structuredClone(f.job.stopEvidence);
  assert.equal(read(f)?.id, 'final');
  assert.equal(read(f)?.requestedSelector, 'stop');
});

test('conflicting or ambiguous native selector bindings never become image locations', async t => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ['missing-target', f => { f.job.captureTargets = []; }],
    ['duplicate-target', f => { f.job.captureTargets!.push(structuredClone(f.job.captureTargets![0])); }],
    ['duplicate-capture', f => { f.job.captures!.push(structuredClone(f.job.captures![0])); }],
    ['missing-selected', f => { delete f.value.selectedCaptureId; }],
    ['different-selected', f => { f.value.selectedCaptureId = 'capture-8'; }],
    ['different-target', f => { f.value.captureTarget = 'target:other'; }],
    ['different-evidence', f => { f.value.stageEvidence.observationId = 'substituted'; }],
    ['different-evidence-source', f => { f.job.captureTargets![0].evidence!.sourceSha256 = sha('old'); }],
    ['different-evidence-pixels', f => { f.job.captureTargets![0].evidence!.captureSha256 = sha('other'); }],
    ['different-capture-observation', f => { f.job.captures![0].observationId = 'different'; f.value.capture.observationId = 'different'; }],
    ['different-capture-source', f => { f.job.captures![0].sourceSha256 = sha('old'); f.value.capture.sourceSha256 = sha('old'); }],
    ['different-returned-pixels', f => { f.value.capture.sha256 = sha('other'); }],
    ['different-returned-time', f => { f.value.capture.seconds++; }],
    ['different-returned-phase', f => { f.value.capture.phase = 'won'; }],
    ['different-returned-original-bytes', f => { f.value.imageBytes = 100; }],
    ['missing-returned-sample', f => { delete f.value.capture; }],
    ['untrusted-provenance-substitution', f => { f.value.stageProvenance = 'verified'; }],
    ['wrong-evidence-kind', f => { f.value.stageEvidence.captureKind = 'final-png'; }],
    ['wrong-playtest', f => { f.value.playtestId = 'other'; }],
    ['wrong-selector', f => { f.args.captureId = 'capture-8'; }],
    ['malformed-selector', f => { f.args.captureId = 'target:../combat'; }],
    ['null-capture', f => { f.value.capture = null; }],
  ];
  for (const [name, mutate] of cases) await t.test(name, () => {
    const f = fixture(); mutate(f);
    assert.equal(read(f), undefined);
  });
});

test('default final rejects source, pixels, original length and supplied metadata conflicts', async t => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ['pixels', f => { f.job.screenshotSha256 = sha('substituted'); }],
    ['source', f => { f.value.sourceVersion = sha('old'); }],
    ['original-size', f => { f.value.imageBytes--; }],
    ['borrowed-sample', f => { f.value.capture = structuredClone(f.job.captures![0]); }],
    ['invalid-recorded-time', f => { f.job.finalCaptureSeconds = -1; }],
    ['invalid-selected', f => { f.value.selectedCaptureId = 'capture-7'; }],
  ];
  for (const [name, mutate] of cases) await t.test(name, () => {
    const f = fixture();
    f.args = { playtestId: f.job.id };
    f.value = { playtestId: f.job.id, sourceVersion: f.job.sourceSha256, imageBytes: 400 };
    f.original = { sha256: f.job.screenshotSha256!, bytes: 400 };
    mutate(f); assert.equal(read(f), undefined);
  });
});
