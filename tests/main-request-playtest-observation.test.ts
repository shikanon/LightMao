import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { refreshMainPlaytestObservation, type MainPlaytestObservationInput } from '../apps/agent/main-request-playtest-observation.ts';
import { mainPreparationSnapshot, verifyMainPreparation } from '../apps/agent/main-request-preparation.ts';
import { PLAYTEST_REUSE_IMAGE_LIMIT } from '../apps/agent/playtest-rendering-context.ts';

function fixture() {
  const source = { sha256: goalDigest('source'), files: [], totalBytes: 0, excluded: [], excludedCount: 0 };
  const probe = { id: randomUUID(), projectId: randomUUID(), sessionId: randomUUID(), runId: randomUUID(),
    status: 'passed', rendering: 'browser-window', sourceSha256: source.sha256, inputActions: 4,
    captures: [], renderingCaptures: [] } as any;
  const calls = { prior: 0, rules: 0, rendering: [] as string[], motion: 0, overview: 0, wiring: 0, reuse: 0, audio: 0 };
  const input: MainPlaytestObservationInput = {
    ownerId: 'owner', projectId: probe.projectId,
    goal: { id: 'goal', projectId: probe.projectId, contractHash: goalDigest('contract'), status: 'active' } as any,
    source, latestProbe: probe, progressReport: false, runIds: new Set([probe.runId]), tools: ['run_browser_playtest'],
    selectedReferences: [], readHandoffReference: () => undefined, agentToken: 'unbilled-fixture',
    signal: new AbortController().signal, cache: { priorRulePasses: new Map() },
    references: { placementOverview: async () => { calls.overview++; return undefined; } },
    playtests: {
      priorRulePass: () => { calls.prior++; return undefined; },
      goalPlaytests: () => [],
      ruleRecipe: () => { calls.rules++; return undefined; },
      renderingEvidence: async (_, __, id) => { calls.rendering.push(id!); return { status: 'unavailable' } as any; },
      motionTimeline: async () => { calls.motion++; return undefined as any; },
      assetWiringEvidence: async () => { calls.wiring++; return undefined; },
    },
    onReuse: () => { calls.reuse++; }, onAudioRecipe: () => { calls.audio++; },
  };
  const run = (changes: Partial<MainPlaytestObservationInput> = {}) => refreshMainPlaytestObservation({ ...input, ...changes });
  return { input, calls, source, probe, run };
}
const row = (result: Awaited<ReturnType<typeof refreshMainPlaytestObservation>>, operation: string) =>
  result.records.find(r => r.facts.operation === operation)!;
function capture(probe: any, index: number) {
  return { id: 'capture-' + index, sourceSha256: probe.sourceSha256, sha256: goalDigest('pixels-' + index),
    observationId: 'observation-' + index, phase: 'battle', phaseProvenance: 'game-declared-untrusted' };
}
function sample(probe: any, frame: any) {
  return { status: 'available', sourceSha256: probe.sourceSha256, captureId: frame.id, pixelsSha256: frame.sha256,
    observationId: frame.observationId, evidenceSha256: goalDigest(frame.id), drawCalls: [], canvases: [],
    samplingWindow: { pageTimeBeforeCapture: 1, callsBeforeCapture: 0 } } as any;
}
test('historical evidence and report requests never collect current rendering, motion or audio', async () => {
  const f = fixture(), originalGoal = structuredClone(f.input.goal);
  const old = await f.run({ latestProbe: { ...f.probe, sourceSha256: goalDigest('old') } });
  assert.equal(old.sameSource, false); assert.equal(old.reused, undefined);
  for (const operation of ['rendering', 'motion', 'audio'])
    assert(row(old, operation).reasons.includes('playtest-source-mismatch'));
  const report = await f.run({ progressReport: true });
  assert(row(report, 'rendering').reasons.includes('progress-report-request'));
  assert.equal(f.calls.motion, 0); assert.equal(f.calls.overview, 0); assert.equal(f.calls.reuse, 0);
  assert.deepEqual(f.calls.rendering, []);
  assert.deepEqual(f.input.goal, originalGoal);
  const snapshot = mainPreparationSnapshot('run', old.records);
  verifyMainPreparation(JSON.parse(JSON.stringify(snapshot)), 'run');
  assert.equal(snapshot.progressGranted, false); assert.equal(snapshot.grantsAcceptance, false);
});
test('cached missing evidence retains absence reasons and never turns reuse into progress or another read', async () => {
  const f = fixture(), first = await f.run();
  assert(first.reused); assert.equal(first.reused.acceptance, false);
  assert.equal(row(first, 'rendering').status, 'absent');
  assert(row(first, 'rendering').reasons.includes('bound-rendering-samples-missing'));
  assert(row(first, 'motion').reasons.includes('motion-observation-unavailable'));
  assert(row(first, 'audio').reasons.includes('audio-reference-missing'));
  const second = await f.run();
  for (const operation of ['rendering', 'motion', 'audio']) {
    assert.equal(row(second, operation).status, 'reused');
    assert.equal(row(second, operation).facts.originalStatus, 'absent');
    assert.deepEqual(row(second, operation).reasons, row(first, operation).reasons);
  }
  assert.equal(f.calls.reuse, 1); assert.equal(f.calls.motion, 0); assert.equal(f.calls.wiring, 0);
  assert.deepEqual(f.calls.rendering, []);
});
test('current imported assets deduplicate within twelve and rendering stays bound to eight archived captures', async () => {
  const f = fixture();
  f.probe.captures = Array.from({ length: 20 }, (_, i) => capture(f.probe, i));
  f.probe.renderingCaptures = f.probe.captures.map((frame: any) => ({ captureId: frame.id }));
  const imports = Array.from({ length: 20 }, (_, i) => ({ path: `image-${i}.png`, sha256: goalDigest(i) }));
  const inventory = { sourceSha256: f.source.sha256, recentImageImports: () => imports,
    loadedReferenceLayerImports: () => imports, runtimeResources: { candidatesWithoutObservedRequest: 0 } } as any;
  const playtests = { ...f.input.playtests, renderingEvidence: async (_: string, __: string, id?: string) => {
    f.calls.rendering.push(id!); return sample(f.probe, f.probe.captures.find((c: any) => c.id === id));
  } };
  const result = await f.run({ inventory, playtests });
  assert.equal(row(result, 'rendering').facts.imports, PLAYTEST_REUSE_IMAGE_LIMIT);
  assert.equal(row(result, 'rendering').facts.renderingReads, 8);
  assert.equal(row(result, 'rendering').facts.renderingSamples, 8);
  assert.equal(result.reused?.drawings?.assets.length, 12);
  assert.equal(result.reused?.drawings?.assets[0].drawCaptures, 0);
  assert.equal(result.reused?.runtimeImages?.visibility, 'unknown');
  assert.equal(result.reused?.acceptance, false);
  await f.run({ inventory, playtests });
  assert.equal(f.calls.rendering.length, 8);
  const staleInventory = await fixture().run({ inventory: { ...inventory, sourceSha256: goalDigest('old-inventory') } });
  assert.equal(row(staleInventory, 'rendering').facts.imports, 0);
});
test('rendering, motion and overview read failures remain optional and retain their original missing facts', async () => {
  const f = fixture();
  f.probe.captures = [capture(f.probe, 0)];
  f.probe.renderingCaptures = [{ captureId: f.probe.captures[0].id }];
  f.probe.motionTimeline = { status: 'recorded', retainedCalls: 3 };
  const audioReference = { id: randomUUID() } as any;
  const result = await f.run({ audioReference,
    references: { placementOverview: async () => { f.calls.overview++; throw Error('optional overview failure'); } },
    playtests: { ...f.input.playtests,
      renderingEvidence: async (_, __, id) => { f.calls.rendering.push(id!); throw Error('optional rendering failure'); },
      motionTimeline: async () => { f.calls.motion++; throw Error('optional motion failure'); },
    },
  });
  assert.equal(row(result, 'rendering').status, 'unavailable');
  assert(row(result, 'rendering').reasons.includes('rendering-reader-unavailable'));
  assert(row(result, 'motion').reasons.includes('motion-reader-unavailable'));
  assert(row(result, 'audio').reasons.includes('audio-overview-unavailable'));
  const repeated = await f.run();
  assert.equal(row(repeated, 'motion').facts.originalStatus, 'unavailable');
  assert.equal(f.calls.motion, 1); assert.equal(f.calls.overview, 1); assert.equal(f.calls.rendering.length, 1);
});
test('a motion clock from another source is excluded and a single recorded call never refreshes', async () => {
  const f = fixture();
  f.probe.motionTimeline = { status: 'recorded', retainedCalls: 3 };
  const result = await f.run({ playtests: { ...f.input.playtests, motionTimeline: async () => ({
    evidenceSha256: goalDigest('motion'), sourceSha256: goalDigest('old'),
    clockWiring: [{ callLine: 1 }], clockWiringReason: 'single-frame', sourceCoverage: {},
  }) as any } });
  assert.equal(result.reused?.motionClock, undefined);
  assert(row(result, 'motion').reasons.includes('motion-source-mismatch'));
  const other = fixture(); other.probe.motionTimeline = { status: 'recorded', retainedCalls: 1 };
  const single = await other.run();
  assert(row(single, 'motion').reasons.includes('single-motion-call-not-refreshed'));
  assert.equal(other.calls.motion, 0);
});
test('audio recipe keeps same-stage provenance and excludes historical recordings', async () => {
  const f = fixture(), referenceId = randomUUID();
  const reference = { id: referenceId, projectId: f.probe.projectId, status: 'ready', sha256: goalDigest('reference'),
    hasAudio: true, audios: [], durationSeconds: 5,
    frames: [0, 2, 4].map((seconds, i) => ({ id: 'frame-' + i, seconds, sha256: goalDigest('frame-' + i) })) } as any;
  const hints = reference.frames.map((frame: any) => ({ frameId: frame.id, stage: 'combat', confidence: 0.95 }));
  f.probe.audioCapture = { status: 'recorded', samples: [{ id: 'audio-0', playtestId: f.probe.id,
    sourceSha256: f.source.sha256, projectId: f.probe.projectId, sessionId: f.probe.sessionId,
    provenance: 'host-webcontents-audio-capture', sha256: goalDigest('audio'), manifestSha256: goalDigest('manifest'),
    durationSeconds: 2, silent: false,
    startObservation: { phase: 'battle', phaseProvenance: 'game-declared-untrusted', observationId: 'begin' },
    endObservation: { phase: 'battle', phaseProvenance: 'game-declared-untrusted', observationId: 'end' } }] };
  const result = await f.run({ audioReference: reference, references: {
    placementOverview: async () => { f.calls.overview++; return { jobId: randomUUID(), hints }; },
  } });
  assert.equal(result.audioComparison?.action, 'compare');
  assert.equal(result.audioComparison?.alignment, 'sampled-stage-only');
  assert.equal(result.audioComparison?.grantsAcceptance, false);
  assert.equal(row(result, 'audio').facts.nonSilentSamples, 1);
  await f.run(); assert.equal(f.calls.overview, 1); assert.equal(f.calls.audio, 1);
  f.input.cache.reuse = undefined;
  f.probe.audioCapture.samples[0].sourceSha256 = goalDigest('historical-audio');
  const historical = await f.run({ audioReference: reference, references: {
    placementOverview: async () => ({ jobId: randomUUID(), hints }),
  } });
  assert.equal(historical.audioComparison, undefined);
  assert.equal(row(historical, 'audio').facts.audioSamples, 0);
});
test('failed rule caching remains scoped, and replay searches only original in-scope recipes once', async () => {
  const f = fixture(); f.probe.status = 'failed';
  const prior = { id: 'prior', runId: f.probe.runId } as any;
  const wrong = { id: 'out-of-scope', runId: 'unrelated' } as any;
  const playtests = { ...f.input.playtests,
    priorRulePass: () => { f.calls.prior++; return { playtestId: prior.id, inputActions: 4 } as any; },
    goalPlaytests: () => [wrong, prior],
    ruleRecipe: (_: string, id: string) => { assert.equal(id, prior.id); f.calls.rules++; return {} as any; },
  };
  const result = await f.run({ playtests });
  assert.deepEqual(result.verifiedReplay, { replayOf: prior.id, expectedSourceSha256: f.source.sha256 });
  assert.equal(result.priorRulePass?.inputActions, 4);
  const repeated = await f.run({ playtests });
  assert.equal(row(repeated, 'replay-rule').status, 'reused');
  assert.equal(f.calls.prior, 1); assert.equal(f.calls.rules, 1);
  assert.equal(f.calls.reuse, 0); assert.deepEqual(f.calls.rendering, []);
});
test('abort and hard wiring reader failures preserve partial diagnostics without committing incomplete observations', async () => {
  const f = fixture(), controller = new AbortController(), reason = Error('abort original observation');
  const retained: any[] = [];
  f.probe.captures = [capture(f.probe, 0)];
  f.probe.renderingCaptures = [{ captureId: f.probe.captures[0].id }];
  await assert.rejects(f.run({ signal: controller.signal, onRecord: r => retained.push(r),
    playtests: { ...f.input.playtests, renderingEvidence: async () => {
      controller.abort(reason); return sample(f.probe, f.probe.captures[0]);
    } } }), e => e === reason);
  assert.equal(f.input.cache.reuse, undefined); assert.equal(f.calls.reuse, 0);
  assert(retained.find(r => r.facts.operation === 'rendering').reasons.includes('observation-refresh-incomplete'));
  verifyMainPreparation(mainPreparationSnapshot('run', retained), 'run');
  const other = fixture(), original = Error('original wiring reader error'), records: any[] = [];
  await assert.rejects(other.run({ inventory: { sourceSha256: other.source.sha256,
    recentImageImports: () => [], loadedReferenceLayerImports: () => [],
    runtimeResources: { candidatesWithoutObservedRequest: 1 } } as any,
    onRecord: r => records.push(r),
    playtests: { ...other.input.playtests, assetWiringEvidence: async () => { throw original; } },
  }), e => e === original);
  assert(other.input.cache.reuse); assert.equal(other.input.cache.wiring, undefined);
  assert.equal(records.at(-1).facts.operation, 'media-wiring');
  assert.deepEqual(records.at(-1).reasons, ['observation-refresh-incomplete']);
});
test('window-local reference frame labels cannot inherit a whole-video stage and a failed crop reader aborts refresh', async () => {
  const f = fixture(), referenceId = randomUUID(), base = { id: randomUUID(), sha256: goalDigest('base') },
    layer = { id: randomUUID(), sha256: goalDigest('layer') }, assetId = randomUUID();
  const reference = { assetId, sha256: goalDigest('crop'), referenceId, frameId: 'frame-0', seconds: 2,
    crop: null, frameSize: { width: 100, height: 100 }, referenceFrameSha256: goalDigest('original-frame') };
  const generation = { id: 'generation', kind: 'image', status: 'completed', asset: base,
    sourceReferenceAssetId: assetId, sourceReferenceSha256: reference.sha256,
    layers: [{ zIndex: 0, size: '100x100', asset: base },
      { zIndex: 1, size: '10x10', asset: layer, boundingBox: { absolute: [10, 10, 20, 20] } }] };
  const receipt = { path: 'sprite.png', sha256: layer.sha256, jobId: generation.id, layerZIndex: 1 };
  const inventory = { sourceSha256: f.source.sha256, recentImageImports: () => [receipt],
    loadedReferenceLayerImports: () => [], scopedGeneration: () => generation,
    runtimeResources: { candidatesWithoutObservedRequest: 0 } } as any;
  f.probe.resourceLoads = { sourceSha256: f.source.sha256, coverage: 'observed',
    entries: [{ path: receipt.path, requests: 1, httpStatus: 200, sha256: layer.sha256 }] };
  const changes = { inventory, selectedReferences: [{ id: referenceId,
    frames: [{ id: reference.frameId, sha256: reference.referenceFrameSha256 }] }] as any,
    references: { placementOverview: async () => { f.calls.overview++; return {
      jobId: 'overview', hints: [{ frameId: reference.frameId, stage: 'combat', confidence: 0.95 }] as any,
    }; } } };
  const whole = await f.run({ ...changes, readHandoffReference: () => reference as any });
  assert.equal(whole.reused?.drawings?.assets[0].referenceOrigin?.stage, 'combat');
  f.input.cache.reuse = undefined;
  const window = await f.run({ ...changes, readHandoffReference: () => ({ ...reference, windowIntentId: 'window' }) as any });
  assert.equal(window.reused?.drawings?.assets[0].referenceOrigin?.stage, undefined);
  assert.equal(f.calls.overview, 1);
  f.input.cache.reuse = undefined;
  const foreignFrame = await f.run({ ...changes,
    readHandoffReference: () => ({ ...reference, referenceFrameSha256: goalDigest('other-frame') }) as any });
  assert.equal(foreignFrame.reused?.drawings?.assets[0].referenceOrigin?.stage, undefined);
  assert.equal(f.calls.overview, 1);
  f.input.cache.reuse = undefined;
  const original = Error('original native crop read failure'), retained: any[] = [];
  await assert.rejects(f.run({ ...changes, onRecord: record => retained.push(record),
    readHandoffReference: () => { throw original; } }), e => e === original);
  assert.equal(f.input.cache.reuse, undefined);
  assert(retained.find(r => r.facts.operation === 'rendering').reasons.includes('observation-refresh-incomplete'));
});
