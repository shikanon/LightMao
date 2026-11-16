import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { audiovisualEventOffset, audiovisualEventOffsetContext } from '../apps/agent/audiovisual-event-offset.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function fixture(native = false) {
  const parent = { playtestId: randomUUID(), videoClipId: native ? 'native-video' : 'video-0',
    sourceSha256: sha('project'), containerSha256: sha('original'), parentManifestSha256: sha('video-parent'),
    clock: native ? 'fixed-engine-time' as const : 'source-pts' as const };
  const observation = (kind: string) => ({ evidenceId: 'actual-' + kind, text: 'Synthetic ' + kind + ' event',
    confidence: .5, startSeconds: 10, endSeconds: 11, ...(kind === 'video' ? { timeBasis: 'source-absolute' } : {}) });
  const v = observation('video'), a = observation('audio');
  const video = { version: 'video-observation-times-v1', intentId: sha('intent'), jobId: randomUUID(),
    jobStatus: 'completed', inputSha256: sha('vi'), outputSha256: sha('vo'), evidenceId: 'actual-video',
    sourceSha256: parent.containerSha256, windowManifestSha256: sha('window'), mp4Sha256: sha('mp4'),
    observationIndex: 0, observation: v, observationSha256: sha(v), unknowns: ['Synthetic model time unknown'],
    normalizationNotes: [], modelSamplingFps: 5, modelTimingAccuracy: 'unknown', clock: parent.clock,
    status: 'mapped', timing: { kind: 'interval', startSeconds: 10, endSeconds: 11 },
    offset: 0, total: 2, nextOffset: null, rows: [
      { index: 0, deliveredFrameIndex: 0, deliveredSeconds: 0, sourceSeconds: 10 },
      { index: 1, deliveredFrameIndex: 1, deliveredSeconds: .5, sourceSeconds: 10.5 },
    ], mapping: 'saved-mp4-pts-to-source-frame-pts', observationTimeSource: 'canonical-perception-result',
    semanticSynchronization: 'unverified', acceptance: false, limitation: 'Synthetic timestamps only' };
  const audio = { version: native ? 'godot-audiovisual-observation-times-v1' : 'browser-audiovisual-observation-times-v1',
    playtestId: parent.playtestId, videoClipId: parent.videoClipId, audioClipId: 'audio-0',
    sourceSha256: parent.sourceSha256, parent: native
      ? { movieManifestSha256: parent.parentManifestSha256, container: { sha256: parent.containerSha256 } }
      : { videoManifestSha256: parent.parentManifestSha256, containerSha256: parent.containerSha256 },
    perception: { id: randomUUID(), status: 'completed', inputSha256: sha('ai'), outputSha256: sha('ao') },
    observationIndex: 0, observation: a, observationSha256: sha(a), unknowns: ['Synthetic audio event identity unknown'],
    rawSampleRate: 48000, modelSampleRate: 24000, status: 'mapped',
    timing: { kind: 'interval', startSample: 0, endSample: 24000 },
    rows: [{ index: 0, seconds: 10.6, endSeconds: 10.8 }, { index: 1, seconds: 11, endSeconds: 11.2 }],
    offset: 0, total: 2, nextOffset: null, clock: native ? 'fixed-engine-time' : 'original-container-pts',
    modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false };
  return { parent, video, audio };
}

test('same-parent bounds retain separated audio segments and discrete original video PTS', async () => {
  for (const native of [false, true]) {
    const f = fixture(native), report = await audiovisualEventOffset({
      parent: f.parent, read: async kind => kind === 'video' ? f.video : f.audio,
    });
    assert.equal(report.status, 'bounded');
    assert(Math.abs(report.mappedDeltaRangeSeconds![0] - .1) < 1e-9);
    assert(Math.abs(report.mappedDeltaRangeSeconds![1] - 1.2) < 1e-9);
    assert.equal(report.audio!.segments.length, 2); assert.equal(report.audio!.hasPtsGap, true);
    assert.equal(report.audio!.hasPtsOverlap, false); assert.equal(report.acceptance, false);
    assert.equal(report.semanticSynchronization, 'unverified');
    const context = JSON.parse(audiovisualEventOffsetContext('inspect_playtest_capture', report, 1580)!);
    assert.equal(context.status, 'bounded'); assert.deepEqual(context.mappedDeltaRangeSeconds, report.mappedDeltaRangeSeconds);
    assert.equal(context.video.jobId, f.video.jobId); assert.equal(context.audio.jobId, f.audio.perception.id);
    assert.equal(context.audio.hasPtsGap, true); assert.equal(context.mappingPagesInArchive, true);
  }
});

test('unmapped or noncompleted evidence never acquires inferred event times', async () => {
  const f = fixture();
  for (const kind of ['video', 'audio'] as const) {
    const page: any = { ...(kind === 'video' ? f.video : f.audio), status: 'unmapped',
      reason: 'observation-without-time', rows: [], total: 0, nextOffset: null, timing: undefined,
      observation: undefined, observationSha256: undefined };
    const report = await audiovisualEventOffset({ parent: f.parent,
      read: async k => k === kind ? page : k === 'video' ? f.video : f.audio });
    assert.equal(report.status, 'unavailable'); assert.equal(report.mappedDeltaRangeSeconds, undefined);
    assert.equal(report.video, undefined); assert.equal(report.audio, undefined);
  }
});

test('pagination requires all original rows and immutable original job facts', async () => {
  const f = fixture(), calls: any[] = [];
  const report = await audiovisualEventOffset({ parent: f.parent, read: async (kind, offset) => {
    calls.push([kind, offset]); const p = kind === 'video' ? f.video : f.audio;
    return { ...p, offset, rows: [p.rows[offset]], nextOffset: offset ? null : 1 };
  } });
  assert.equal(report.status, 'bounded'); assert.equal(calls.length, 4);
  for (const mutate of [
    (p: any) => ({ ...p, nextOffset: 0 }),
    (p: any) => ({ ...p, rows: [], nextOffset: 1 }),
    (p: any) => ({ ...p, rows: [{ ...p.rows[0], index: 4 }] }),
    (p: any) => ({ ...p, observation: { ...p.observation, text: 'mutated' } }),
  ]) await assert.rejects(audiovisualEventOffset({ parent: f.parent,
    read: async kind => kind === 'video' ? mutate(f.video) : f.audio }));
  await assert.rejects(audiovisualEventOffset({ parent: f.parent, read: async (kind, offset) => {
    const p: any = kind === 'video' ? f.video : f.audio;
    return { ...p, outputSha256: offset ? sha('changed') : p.outputSha256,
      offset, rows: [p.rows[offset]], nextOffset: offset ? null : 1 };
  } }), /变化/);
});

test('independent references, different parents and different coordinate clocks cannot be subtracted', async () => {
  const f = fixture();
  for (const mutation of [
    { sourceSha256: sha('another-parent') }, { clock: 'fixed-engine-time' },
    { evidenceId: 'reference-video', observation: { ...f.video.observation, evidenceId: 'reference-video' } },
  ]) await assert.rejects(audiovisualEventOffset({ parent: f.parent,
    read: async kind => kind === 'video' ? { ...f.video, ...mutation } : f.audio }));
  for (const mutation of [
    { sourceSha256: sha('another-project') }, { playtestId: randomUUID() },
    { parent: { ...f.audio.parent, containerSha256: sha('different-original') } },
    { observation: { ...f.audio.observation, evidenceId: 'reference-audio' } },
  ]) await assert.rejects(audiovisualEventOffset({ parent: f.parent,
    read: async kind => kind === 'audio' ? { ...f.audio, ...mutation } : f.video }));
});

test('overlaps remain explicit and point audio has inclusive single-coordinate bounds', async () => {
  const f = fixture();
  const report = await audiovisualEventOffset({ parent: f.parent, read: async kind => kind === 'video' ? f.video
    : { ...f.audio, rows: [{ index: 0, seconds: 10.6, endSeconds: 11.1 }, { index: 1, seconds: 11, endSeconds: 11.2 }] } });
  assert.equal(report.audio!.hasPtsOverlap, true); assert.equal(report.audio!.segments.length, 2);
  const point = await audiovisualEventOffset({ parent: f.parent, read: async kind => kind === 'video' ? f.video
    : { ...f.audio, timing: { ...f.audio.timing, kind: 'point', endSample: 0 }, total: 1,
      rows: [{ index: 0, seconds: 10.6, endSeconds: 10.6 }] } });
  assert.equal(point.audio!.endExclusive, false);
  assert.equal(audiovisualEventOffsetContext('inspect_playtest_capture', { ...point, acceptance: true }, 1580), undefined);
  assert.equal(audiovisualEventOffsetContext('inspect_playtest_capture', { version: point.version }, 1580), undefined);
  assert.equal(audiovisualEventOffsetContext('inspect_playtest_capture', { ...point, mappedDeltaRangeSeconds: [99, 100] }, 1580), undefined);
});

test('native selector refuses mixed parameters before GET and rechecks source and playtest after the last GET', async () => {
  for (const mutation of ['source', 'playtest', 'none']) {
    const f = fixture(), project = randomUUID(), session = randomUUID(), run = randomUUID();
    let changed = false, gets = 0;
    const sample = { bytes: Buffer.from('original-parent'), metadata: { id: 'video-0', provenance: 'host-webcontents-video-capture',
      sourceSha256: f.parent.sourceSha256, manifestSha256: f.parent.parentManifestSha256, webm: { sha256: f.parent.containerSha256 },
      audio: { clipId: 'audio-0' } } };
    const playtests = {
      get: () => ({ id: f.parent.playtestId, projectId: project, sessionId: session,
        ...(changed && mutation === 'playtest' ? { altered: true } : {}) }),
      capturedVideoSample: async () => changed && mutation === 'source'
        ? { ...sample, bytes: Buffer.from('different-parent') } : sample,
      videoSample: async () => sample, audioSample: async () => ({ bytes: Buffer.from('pcm'), metadata: {} }),
    };
    const references = {
      playtestVideoObservationTimes: async () => { gets++; return f.video; },
      audioObservationTimes: async () => { gets++; changed = true; return f.audio; },
    };
    const tool = createPerceptionTools({ references: references as any, playtests: playtests as any,
      owner: 'owner', project, session, run, token: 'token', runs: new Set([run]), allowed: ['inspect_playtest_capture'],
    }).find(t => t.name === 'inspect_playtest_capture')!;
    const args = { playtestId: f.parent.playtestId, captureKind: 'audiovisual', videoClipId: 'video-0',
      eventPair: { video: { jobId: f.video.jobId, observationIndex: 0 },
        audio: { jobId: f.audio.perception.id, observationIndex: 0 }, audioClipId: 'audio-0' } };
    const rejected = async (args: any) => {
      const output = await tool.execute('pair', args);
      assert.equal((output.details as any).failed, true);
      const error = JSON.parse((output.content[0] as any).text).error;
      assert.equal(typeof error, 'string'); return error as string;
    };
    assert((await rejected({ ...args, offset: 0 })).includes('offset')); assert.equal(gets, 0);
    if (mutation === 'none') {
      const output = await tool.execute('pair', args);
      assert.equal(JSON.parse((output.content[0] as any).text).status, 'bounded');
    } else assert((await rejected(args)).includes('变化'));
    assert.equal(gets, 2, 'Only original GET readers are reachable');
  }
});
