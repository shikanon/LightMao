import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { pairedEventEvidence, pairedEventEvidenceContext } from '../apps/agent/paired-event-evidence.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function fixture(native = false) {
  const parent = { playtestId: randomUUID(), videoClipId: native ? 'native-video' : 'video-0',
    sourceSha256: sha('project'), containerSha256: sha('actual movie'), parentManifestSha256: sha('parent'),
    clock: native ? 'fixed-engine-time' as const : 'source-pts' as const };
  const reference = { id: randomUUID(), sourceSha256: sha('original reference') };
  const selection = { referenceId: reference.id, video: { jobId: randomUUID(), actualObservationIndex: 2, referenceObservationIndex: 1 },
    audio: { jobId: randomUUID(), actualObservationIndex: 1, referenceObservationIndex: 3 }, audioClipId: 'audio-0' };
  const pages = Object.fromEntries(['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio'].map(kind => {
    const video = kind.endsWith('Video'), actual = kind.startsWith('actual');
    const evidenceId = `${actual ? 'actual' : 'reference'}-${video ? 'video' : 'audio'}`;
    const observation = { evidenceId, text: 'Unpaid selected ' + kind, confidence: .5,
      startSeconds: actual ? 10 : 50, endSeconds: actual ? 11 : 51,
      ...(video ? { timeBasis: 'source-absolute' } : {}) };
    const jobId = video ? selection.video.jobId : selection.audio.jobId;
    const observationIndex = video ? actual ? 2 : 1 : actual ? 1 : 3;
    const common = { observationIndex, observation, observationSha256: sha(observation),
      unknowns: ['Event identity unknown.'], normalizationNotes: ['Original normalization.'],
      status: 'mapped', offset: 0, total: 2, nextOffset: null,
      modelTimingAccuracy: 'unknown', semanticSynchronization: 'unverified', acceptance: false };
    if (video) return [kind, { ...common, version: 'video-observation-times-v1', intentId: sha('video intent'),
      jobId, jobStatus: 'completed', inputSha256: sha('video input'), outputSha256: sha('video reply'),
      evidenceId, sourceSha256: actual ? parent.containerSha256 : reference.sourceSha256,
      windowManifestSha256: sha(kind + ' window'), mp4Sha256: sha(kind + ' mp4'),
      modelSamplingFps: 5, clock: actual ? parent.clock : 'source-pts',
      timing: { kind: 'interval', startSeconds: actual ? 10 : 50, endSeconds: actual ? 11 : 51 },
      rows: [0, 1].map(index => ({ index, deliveredFrameIndex: index, deliveredSeconds: index * .5,
        sourceSeconds: (actual ? 10 : 50) + index * .5 })),
      mapping: 'saved-mp4-pts-to-source-frame-pts', observationTimeSource: 'canonical-perception-result',
      limitation: 'Only explicit fixture frames.' }];
    const timing = { kind: 'interval', startSample: 0, endSample: 24000 };
    const rows = [0, 1].map(index => ({ index, seconds: (actual ? 10 : 50) + index * .6,
      endSeconds: (actual ? 10 : 50) + index * .6 + .2 }));
    return [kind, actual ? { ...common, version: native ? 'godot-audiovisual-observation-times-v1' : 'browser-audiovisual-observation-times-v1',
      playtestId: parent.playtestId, sourceSha256: parent.sourceSha256, videoClipId: parent.videoClipId,
      audioClipId: 'audio-0', parent: native
        ? { container: { sha256: parent.containerSha256 }, movieManifestSha256: parent.parentManifestSha256 }
        : { containerSha256: parent.containerSha256, videoManifestSha256: parent.parentManifestSha256 },
      perception: { id: jobId, status: 'completed', inputSha256: sha('audio input'), outputSha256: sha('audio reply') },
      clock: native ? 'fixed-engine-time' : 'original-container-pts', rawSampleRate: 48000,
      modelSampleRate: 24000, timing, rows } : { ...common, version: 'reference-audio-observation-times-v1',
      referenceId: reference.id, sourceSha256: reference.sourceSha256,
      playtest: { id: parent.playtestId, sourceSha256: parent.sourceSha256, audioClipId: 'audio-0' },
      parent: { nativeSampleRate: 48000 }, jobId, jobStatus: 'completed',
      inputSha256: sha('audio input'), outputSha256: sha('audio reply'), clock: 'original-container-pts',
      inputClock: 'decoded-frame-order', nativeSampleRate: 48000, modelSampleRate: 24000, timing, rows }];
  })) as Record<string, any>;
  const read = async (kind: string, offset: number) => {
    const page = pages[kind]; return { ...page, offset, rows: [page.rows[offset]], nextOffset: offset === 0 ? 1 : null };
  };
  return { parent, reference, selection, pages, read };
}

test('four-side saved evidence retains nonzero indices, independent clocks, every page and original uncertainty', async () => {
  for (const native of [false, true]) {
    const f = fixture(native), reads: any[] = [];
    const packet = await pairedEventEvidence({ ...f, read: async (kind, offset) => {
      reads.push([kind, offset]); return f.read(kind, offset);
    } });
    assert.equal(packet.status, 'mapped'); assert.equal(packet.acceptance, false);
    assert.equal(packet.eventIdentity, 'unknown'); assert.equal(packet.clockAlignment, 'unverified');
    assert.equal(packet.semanticSynchronization, 'unverified'); assert.equal(reads.length, 8);
    assert.equal('mappedDeltaRangeSeconds' in packet, false);
    for (const [kind, binding] of Object.entries(packet.observations)) {
      assert.equal(binding.observationIndex, f.pages[kind].observationIndex);
      assert.deepEqual(binding.observation, f.pages[kind].observation);
      assert.deepEqual(binding.unknowns, f.pages[kind].unknowns);
      assert.deepEqual(binding.normalizationNotes, f.pages[kind].normalizationNotes);
      assert.equal(binding.mappingPagesSha256, sha(packet.mappingPages[kind as keyof typeof packet.mappingPages]));
      assert.equal(binding.rowCount, 2);
    }
    const text = pairedEventEvidenceContext('inspect_playtest_capture', packet, 1580)!;
    assert(text.length <= 1580);
    const context = JSON.parse(text); assert.equal(context.inventorySha256, packet.inventorySha256);
    assert.equal(context.observationsInArchive, true); assert.equal(context.acceptance, false);
    assert.equal(JSON.parse(summarizeToolOutput('inspect_playtest_capture', JSON.stringify(packet), false)).version, packet.version);
  }
});

test('unknown original job suppresses old facts while other mapped sides remain readable', async () => {
  const f = fixture();
  for (const kind of ['actualAudio', 'referenceAudio']) {
    const p = f.pages[kind]; p.status = 'unmapped'; p.reason = 'job-not-completed';
    p.observation = undefined; p.observationSha256 = undefined; p.unknowns = []; p.normalizationNotes = [];
    p.total = 0; p.rows = []; p.timing = undefined;
    if (p.perception) p.perception.status = 'unknown'; else p.jobStatus = 'unknown';
  }
  const report = await pairedEventEvidence({ ...f, read: async (kind, offset) => {
    const p = f.pages[kind]; return p.status === 'unmapped' ? { ...p, offset, nextOffset: null } : f.read(kind, offset);
  } });
  assert.equal(report.status, 'unavailable');
  assert.equal(report.observations.actualVideo.status, 'mapped');
  assert.equal(report.observations.actualAudio.observation, undefined);
  assert.deepEqual(report.observations.referenceAudio.unknowns, []);
});

test('four-side evidence refuses mixed job, evidence, source, parent, clock and incomplete mapping pages', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.pages.referenceVideo.sourceSha256 = sha('other original'); },
    (f: ReturnType<typeof fixture>) => { f.pages.referenceAudio.referenceId = randomUUID(); },
    (f: ReturnType<typeof fixture>) => { f.pages.actualAudio.parent.containerSha256 = sha('other movie'); },
    (f: ReturnType<typeof fixture>) => { f.pages.actualVideo.clock = 'fixed-engine-time'; },
    (f: ReturnType<typeof fixture>) => { f.pages.referenceAudio.jobId = randomUUID(); },
    (f: ReturnType<typeof fixture>) => { f.pages.referenceVideo.observation.evidenceId = 'actual-video'; },
    (f: ReturnType<typeof fixture>) => { f.pages.referenceAudio.inputSha256 = sha('other audio request'); },
    (f: ReturnType<typeof fixture>) => { f.selection.video.referenceObservationIndex = f.selection.video.actualObservationIndex; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(pairedEventEvidence(f));
  }
  for (const mutate of [
    (p: any) => ({ ...p, nextOffset: 0 }),
    (p: any) => ({ ...p, rows: [] }),
    (p: any) => ({ ...p, rows: [{ ...p.rows[0], index: 7 }] }),
    (p: any) => ({ ...p, outputSha256: sha('changed') }),
  ]) {
    const f = fixture();
    await assert.rejects(pairedEventEvidence({ ...f, read: async (kind, offset) => {
      const p = await f.read(kind, offset); return kind === 'referenceVideo' && offset === 1 ? mutate(p) : p;
    } }));
  }
});

test('long observations remain complete in the packet; compact context requires archive reads', async () => {
  const f = fixture();
  f.pages.referenceVideo.observation.text = 'Uncertainty '.repeat(100);
  f.pages.referenceVideo.observationSha256 = sha(f.pages.referenceVideo.observation);
  const report = await pairedEventEvidence(f);
  assert.equal(report.observations.referenceVideo.observation?.text, f.pages.referenceVideo.observation.text);
  const context = JSON.parse(pairedEventEvidenceContext('inspect_playtest_capture', report, 1580)!);
  assert.equal(context.observationsInArchive, true);
  assert.equal(context.eventIdentity, 'unknown'); assert.equal(context.clockAlignment, 'unverified');
});

test('native tool declares explicit eventEvidence and rejects mixed options before touching services', async () => {
  const inspect = createPerceptionTools({ references: {} as any, playtests: {} as any,
    owner: randomUUID(), project: randomUUID(), session: randomUUID(), run: randomUUID(), token: 'unpaid',
    allowed: ['inspect_playtest_capture'], runs: new Set() })[0];
  const properties = (inspect.parameters as any).properties;
  assert(properties.eventEvidence);
  const f = fixture();
  for (const option of [{ timelineView: 'audio' }, { offset: 0 }, { audioObservation: { jobId: randomUUID(), observationIndex: 0 } },
    { eventPair: { video: { jobId: randomUUID(), observationIndex: 0 }, audio: { jobId: randomUUID(), observationIndex: 0 } } }]) {
    const output = await inspect.execute('mixed', { playtestId: f.parent.playtestId,
      captureKind: 'audiovisual', eventEvidence: f.selection, ...option } as any);
    assert.equal((output.details as any).failed, true);
    const text = output.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    assert.match(text, /Unrecognized|无效|混用/);
  }
});
