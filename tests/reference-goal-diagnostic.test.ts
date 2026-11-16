import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { diagnoseReferenceGoal } from '../scripts/diagnose-reference-goal.ts';

test('trace diagnosis stays owner-scoped, read-only and omits private bodies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-trace-diagnostic-'));
  const localDb = join(dir, 'local.sqlite'), apiDb = join(dir, 'server.sqlite');
  const local = new Store(localDb), cloud = new Store(apiDb);
  try {
    local.put('agent-goal', 'owner', { id: 'goal', sessionId: 'session', projectId: 'project',
      status: 'active', rounds: 20, evidencePolicy: 'playtest',
      runtime: { sourceVersion: 'current', action: 'continue', noProgressCheckpoints: 0, verifiedEvidence: [] },
      prompt: 'PRIVATE_PROMPT' });
    local.put('run', 'owner', { id: 'run', goalId: 'goal', prompt: 'PRIVATE_PROMPT', text: 'PRIVATE_REASONING' });
    local.put('trace-head', 'owner', { id: 'run', goalId: 'goal' });
    local.put('trace-event', 'owner', { id: 'event', traceId: 'run', kind: 'model.request', summary: 'PRIVATE_REASONING' });
    local.put('trace-payload', 'owner', { id: 'payload', text: 'PRIVATE_REASONING' });
    local.put('playtest', 'owner', { id: 'play', projectId: 'project', runId: 'run', sourceSha256: 'current', status: 'passed' });
    const child = { id: 'art-child', projectId: 'project', sessionId: 'session',
      goalBinding: { goalId: 'goal' }, role: { id: 'assets' }, status: 'running', turns: 3,
      runtimeAttempt: { number: 1 }, changes: [{ path: 'PRIVATE_PATH', after: 'PRIVATE_CODE' }],
      objective: 'PRIVATE_CHILD', summary: 'PRIVATE_CHILD' };
    local.put('subagent-task', 'owner', child);
    local.put('subagent-task', 'other', { ...child, id: 'OTHER_OWNER' });
    local.put('subagent-task', 'owner', { ...child, id: 'OTHER_GOAL', goalBinding: { goalId: 'other-goal' } });
    for (const [id, sourceVersion, status] of [
      ['old-score', 'old', 'completed'], ['pending-score', 'current', 'unknown'],
    ]) cloud.put('perception-job', 'owner', { id, projectId: 'project', purpose: 'score',
      sourceVersion, status, visualScore: status === 'completed' ? 95 : undefined,
      result: { summary: 'PRIVATE_PROMPT' } });
    cloud.put('perception-job', 'other', { id: 'OTHER_OWNER', projectId: 'project', purpose: 'score', status: 'completed' });
    cloud.put('perception-job', 'owner', { id: 'audio-observation', projectId: 'project',
      purpose: 'audio', status: 'queued', model: 'audio-model', sourceVersion: 'reference',
      result: { summary: 'PRIVATE_AUDIO' } });
    cloud.put('perception-job', 'owner', { id: 'vision-observation', projectId: 'project',
      purpose: 'vision', status: 'completed', model: 'vision-model', sourceVersion: 'reference',
      result: { summary: 'PRIVATE_VISION' } });
    const before = local.db.prepare('SELECT count(*) AS n FROM records').get()!.n;
    const result = diagnoseReferenceGoal({ localDb, apiDb, owner: 'owner', goalId: 'goal' });
    assert.equal(result.readOnly, true);
    assert.deepEqual(result.traceCounts, [{ kind: 'model.request', count: 1 }]);
    assert.equal(result.playtests[0].relation, 'current');
    assert.equal(result.assessments.find((job) => job.id === 'old-score')!.relation, 'stale');
    assert.deepEqual(result.unknownOperations.map((job) => job.id).sort(),
      ['audio-observation', 'pending-score']);
    assert.equal(result.unknownOperations.find((job) => job.id === 'audio-observation')!.capability, 'audio');
    assert.equal(result.perceptions.find((job) => job.id === 'vision-observation')!.model, 'vision-model');
    assert.equal(result.perceptions.length, 4);
    assert.equal(result.assessments.length, 2);
    assert.equal(result.subagents.length, 1);
    assert.equal(result.subagents[0].roleId, 'assets');
    assert.equal(result.subagents[0].changedFiles, 1);
    assert.equal(result.subagents[0].attemptNumber, 1);
    assert(!/PRIVATE_|OTHER_OWNER|OTHER_GOAL/.test(JSON.stringify(result)));
    assert.equal(local.db.prepare('SELECT count(*) AS n FROM records').get()!.n, before);
    assert.throws(() => diagnoseReferenceGoal({ localDb, owner: 'other', goalId: 'goal' }), /not found/);
  } finally {
    local.close(); cloud.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('diagnosis distinguishes recorded output, paired audio inputs and absent motion without granting acceptance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-output-diagnostic-'));
  const localDb = join(dir, 'local.sqlite'), apiDb = join(dir, 'server.sqlite');
  const local = new Store(localDb), cloud = new Store(apiDb);
  try {
    local.put('agent-goal', 'owner', { id: 'goal', sessionId: 'session', projectId: 'project',
      status: 'active', runtime: { sourceVersion: 'current' } });
    const sample = { id: 'audio-0', playtestId: 'play', projectId: 'project', sessionId: 'session',
      sourceSha256: 'current', provenance: 'host-webcontents-audio-capture', silent: false,
      path: 'PRIVATE_PATH', transcript: 'PRIVATE_AUDIO' };
    local.put('playtest', 'owner', { id: 'play', projectId: 'project', sessionId: 'session',
      goalId: 'goal', sourceSha256: 'current', status: 'passed', screenshotSha256: 'final',
      captures: [{ id: 'capture-0', sourceSha256: 'current', sha256: 'frame', phase: 'PRIVATE_PHASE' }],
      audioCapture: { status: 'available', samples: [sample, { ...sample, id: 'audio-1', silent: true },
        { ...sample, id: 'audio-2', sourceSha256: 'stale' }] },
      motionTimeline: { status: 'recorded', observedCalls: 0, retainedCalls: 0 } });
    local.put('playtest', 'owner', { id: 'old-play', projectId: 'project', sessionId: 'session',
      goalId: 'goal', sourceSha256: 'old', status: 'failed',
      audioCapture: { status: 'unavailable', reason: 'PRIVATE_ERROR', samples: [] },
      motionTimeline: { status: 'unavailable', reason: 'PRIVATE_ERROR' } });
    for (const [id, sourceVersion, ids] of [
      ['reference-only', 'reference', ['reference-audio']],
      ['output-only', 'current', ['actual-audio']],
      ['paired', 'current', ['actual-audio', 'reference-audio']],
      ['old-paired', 'old', ['actual-audio', 'reference-audio']],
    ] as const) cloud.put('perception-job', 'owner', { id, projectId: 'project', purpose: 'audio',
      status: 'completed', sourceVersion, referenceVersion: 'reference',
      inputManifest: ids.map((id) => ({ id, kind: 'audio', sha256: id })),
      result: { summary: 'PRIVATE_SUMMARY', transcript: 'PRIVATE_TRANSCRIPT' } });
    const snapshot = () => JSON.stringify([local, cloud].map((db) =>
      db.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all()));
    const before = snapshot();
    const result = diagnoseReferenceGoal({ localDb, apiDb, owner: 'owner', goalId: 'goal' });
    const current = result.playtests.find((job) => job.id === 'play')!;
    assert.deepEqual(current.outputCoverage, {
      grantsAcceptance: false,
      finalScreenshot: true, sampledFrames: 1,
      audio: { status: 'available', boundSamples: 2, nonSilentSamples: 1, unboundSamples: 1 },
      motion: { status: 'recorded', observedCalls: 0, retainedCalls: 0 },
    });
    const old = result.playtests.find((job) => job.id === 'old-play')!;
    assert.equal(old.relation, 'stale');
    assert.deepEqual(old.outputCoverage.motion, { status: 'unavailable' });
    assert.equal(old.outputCoverage.audio.nonSilentSamples, 0);
    assert.deepEqual(result.audioObservations.find((job) => job.id === 'reference-only')!.inputCoverage,
      { actualOutput: 0, reference: 1, other: 0 });
    assert.deepEqual(result.audioObservations.find((job) => job.id === 'output-only')!.inputCoverage,
      { actualOutput: 1, reference: 0, other: 0 });
    assert.deepEqual(result.audioObservations.find((job) => job.id === 'paired')!.inputCoverage,
      { actualOutput: 1, reference: 1, other: 0 });
    assert.equal(result.audioObservations.find((job) => job.id === 'old-paired')!.relation, 'stale');
    assert.equal(result.audioObservations[0].grantsAcceptance, false);
    assert(!JSON.stringify(result).includes('PRIVATE_'));
    assert.equal(snapshot(), before);
  } finally {
    local.close(); cloud.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('diagnosis separates generated bytes, HTTP service and bounded draw samples without exporting paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-consumer-diagnostic-'));
  const localDb = join(dir, 'local.sqlite'), apiDb = join(dir, 'server.sqlite');
  const local = new Store(localDb), cloud = new Store(apiDb);
  const source = 'a'.repeat(64), image = 'b'.repeat(64), pixels = 'c'.repeat(64),
    evidence = 'd'.repeat(64), path = 'assets/PRIVATE_IMAGE.png';
  const resource = { path, httpStatus: 200, requests: 1, sha256: image, bytes: 12 };
  const loads = (entries: unknown[]) => ({ sourceSha256: source, coverage: 'observed',
    pendingRequests: 0, omittedRequests: 0, totalRequests: entries.length, entries,
    mediaWithoutObservedRequest: { count: 0, examples: [] } });
  const summary = (drawn: boolean) => ({
    captureId: 'final', sourceSha256: source, pixelsSha256: pixels,
    evidenceRef: 'rendering-final-' + evidence.slice(0, 16) + '.json', evidenceSha256: evidence,
    canvasCount: 1, retainedDrawCalls: drawn ? 1 : 0, totalObservedDrawCalls: drawn ? 1 : 0,
    truncated: false, assets: drawn ? [{ path, sha256: image, drawCalls: 1 }] : [],
    canvasCrops: [], representativePolicy: 'last-distinct-sources', representativeDraws: [],
    visibility: 'unknown', acceptance: false,
  });
  const play = (id: string, entries: unknown[], drawn: boolean) => {
    const s = summary(drawn);
    return { id, projectId: 'project', sessionId: 'session', goalId: 'goal',
      sourceSha256: source, status: 'passed', rendering: 'browser-window',
      screenshotSha256: pixels, captures: [], resourceLoads: loads(entries),
      renderingCaptures: [{ captureId: 'final', pixelsSha256: pixels,
        evidenceRef: s.evidenceRef, evidenceSha256: evidence, evidenceBytes: 20,
        capturedAt: '2026-11-11T05:36:09.882Z', summary: s }] };
  };
  try {
    local.put('agent-goal', 'owner', { id: 'goal', sessionId: 'session', projectId: 'project',
      status: 'active', runtime: { sourceVersion: source } });
    local.put('playtest', 'owner', play('missing', [
      { path: 'assets/PRIVATE_MISSING.png', httpStatus: 404, requests: 1 },
    ], false));
    local.put('playtest', 'owner', play('loaded', [resource], false));
    local.put('playtest', 'owner', play('drawn', [resource], true));
    const generation = { id: 'image-job', projectId: 'project', sessionId: 'session',
      kind: 'image', status: 'completed', asset: { id: 'generated-image', sha256: image },
      input: { prompt: 'PRIVATE_PROMPT' } };
    cloud.put('generation', 'owner', generation);
    cloud.put('generation', 'owner', { ...generation, id: 'OTHER_SESSION', sessionId: 'other' });
    cloud.put('generation', 'other', { ...generation, id: 'OTHER_OWNER' });
    local.put('agent-goal', 'owner', { id: 'goal', sessionId: 'session', projectId: 'project',
      contractHash: source, status: 'active', runtime: { sourceVersion: source } });
    local.put('subagent-task', 'owner', { id: 'artist', agentId: 'artist', projectId: 'project',
      sessionId: 'session', goalBinding: { goalId: 'goal', contractHash: source } });
    cloud.put('generation', 'owner', { ...generation, id: 'child-image-job', sessionId: 'artist' });
    local.put('subagent-task', 'owner', { id: 'other-child', agentId: 'other-child', projectId: 'project',
      sessionId: 'session', goalBinding: { goalId: 'OTHER_GOAL', contractHash: source } });
    cloud.put('generation', 'owner', { ...generation, id: 'OTHER_CHILD', sessionId: 'other-child' });
    const snapshot = () => JSON.stringify([local, cloud].map((db) =>
      db.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY rowid').all()));
    const before = snapshot();
    const result = diagnoseReferenceGoal({ localDb, apiDb, owner: 'owner', goalId: 'goal' });
    const missing = result.playtests.find((p) => p.id === 'missing')!.mediaConsumption;
    assert.equal(missing.resources.failedMediaPaths, 1);
    assert.equal(missing.resources.servedMediaPaths, 0);
    assert.equal(missing.drawing.capturesWithoutImageDraws, 1);
    assert.equal(result.playtests.find((p) => p.id === 'loaded')!.mediaConsumption
      .drawing.representativeImageSources, 0);
    assert.equal(result.playtests.find((p) => p.id === 'drawn')!.mediaConsumption
      .drawing.representativeImageSources, 1);
    assert.equal(result.generations.length, 2);
    assert.equal(result.generations.find((g) => g.id === 'child-image-job')!.producer, 'subagent-session');
    const consumers = result.generations.find((g) => g.id === 'image-job')!.consumerCoverage;
    assert.equal(consumers.find((p) => p.playtestId === 'missing')!.matchedHttpAssets, 0);
    assert.equal(consumers.find((p) => p.playtestId === 'loaded')!.matchedHttpAssets, 1);
    assert.equal(consumers.find((p) => p.playtestId === 'loaded')!.matchedRepresentativeDrawAssets, 0);
    assert.equal(consumers.find((p) => p.playtestId === 'drawn')!.matchedRepresentativeDrawAssets, 1);
    assert.equal(result.generations[0].grantsAcceptance, false);
    assert(!/PRIVATE_|OTHER_SESSION|OTHER_OWNER|OTHER_CHILD|OTHER_GOAL/.test(JSON.stringify(result)));
    assert.equal(snapshot(), before);
    cloud.put('generation', 'owner', { ...generation, id: 'unknown-job', status: 'unknown' });
    cloud.put('generation', 'owner', { ...generation, id: 'many-layers', asset: undefined,
      layers: Array.from({ length: 20 }, (_, zIndex) => ({ zIndex,
        asset: { id: 'layer-' + zIndex, sha256: zIndex.toString(16).padStart(64, '0') } })) });
    const bounded = diagnoseReferenceGoal({ localDb, apiDb, owner: 'owner', goalId: 'goal' });
    assert.equal(bounded.generations.find((g) => g.id === 'unknown-job')!.outputAssetCount, 0);
    assert.equal(bounded.generations.find((g) => g.id === 'many-layers')!.outputs.length, 16);
    assert.equal(bounded.generations.find((g) => g.id === 'many-layers')!.omittedOutputAssets, 4);
    assert(bounded.unknownOperations.some((g) => g.id === 'unknown-job'));
  } finally {
    local.close(); cloud.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('diagnosis rejects mismatched rendering and resource identities and preserves old-source relation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-consumer-binding-'));
  const localDb = join(dir, 'local.sqlite'), apiDb = join(dir, 'server.sqlite');
  const local = new Store(localDb), cloud = new Store(apiDb);
  const source = 'a'.repeat(64), old = 'e'.repeat(64), image = 'b'.repeat(64),
    pixels = 'c'.repeat(64), evidence = 'd'.repeat(64), path = 'assets/PRIVATE_IMAGE.png';
  try {
    local.put('agent-goal', 'owner', { id: 'goal', sessionId: 'session', projectId: 'project',
      status: 'active', runtime: { sourceVersion: source } });
    const s = { captureId: 'final', sourceSha256: old, pixelsSha256: pixels,
      evidenceRef: 'rendering-final-' + evidence.slice(0, 16) + '.json', evidenceSha256: evidence,
      canvasCount: 1, retainedDrawCalls: 1, totalObservedDrawCalls: 1, truncated: false,
      assets: [{ path, sha256: image, drawCalls: 1 }], canvasCrops: [],
      representativePolicy: 'last-distinct-sources', representativeDraws: [],
      visibility: 'unknown', acceptance: false };
    const play = { id: 'old-play', projectId: 'project', sessionId: 'session', goalId: 'goal',
      sourceSha256: old, status: 'passed', rendering: 'browser-window', screenshotSha256: pixels,
      resourceLoads: { sourceSha256: old, coverage: 'observed', pendingRequests: 0,
        omittedRequests: 0, entries: [{ path, httpStatus: 200, requests: 1, sha256: image, bytes: 12 }],
        mediaWithoutObservedRequest: { count: 0, examples: [] } },
      renderingCaptures: [{ captureId: 'final', pixelsSha256: pixels, evidenceRef: s.evidenceRef,
        evidenceSha256: evidence, evidenceBytes: 20, capturedAt: '2026-11-11T05:36:09.882Z', summary: s }] };
    local.put('playtest', 'owner', play);
    local.put('playtest', 'owner', { ...play, id: 'wrong-capture',
      renderingCaptures: [{ ...play.renderingCaptures[0], pixelsSha256: source }] });
    local.put('playtest', 'owner', { ...play, id: 'wrong-resource',
      resourceLoads: { ...play.resourceLoads, sourceSha256: source } });
    cloud.put('generation', 'owner', { id: 'image-job', projectId: 'project', sessionId: 'session',
      kind: 'image', status: 'completed', asset: { id: 'image', sha256: image } });
    const result = diagnoseReferenceGoal({ localDb, apiDb, owner: 'owner', goalId: 'goal' });
    assert.equal(result.playtests.find((p) => p.id === 'old-play')!.relation, 'stale');
    assert.equal(result.playtests.find((p) => p.id === 'wrong-capture')!.mediaConsumption
      .drawing.unboundCaptures, 1);
    assert.equal(result.playtests.find((p) => p.id === 'wrong-resource')!.mediaConsumption
      .resources.status, 'source-mismatch');
    const consumers = result.generations[0].consumerCoverage;
    assert.equal(consumers.find((p) => p.playtestId === 'old-play')!.relation, 'stale');
    assert.equal(consumers.find((p) => p.playtestId === 'wrong-capture')!.matchedRepresentativeDrawAssets, 0);
    assert.equal(consumers.find((p) => p.playtestId === 'wrong-resource')!.matchedHttpAssets, 0);
    assert.equal(consumers.find((p) => p.playtestId === 'wrong-resource')!.matchedRepresentativeDrawAssets, 0);
  } finally {
    local.close(); cloud.close();
    await rm(dir, { recursive: true, force: true });
  }
});
