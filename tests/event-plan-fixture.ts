import { randomUUID } from 'node:crypto';
import { goalDigest as sha } from '../apps/agent/long-horizon.ts';
import { pairedEventEvidence } from '../apps/agent/paired-event-evidence.ts';

/** Unpaid transport fixture, with deliberately independent clocks and unknown
 * identity. It never represents the supplied game or semantic correspondence. */
export async function eventPlanFixture() {
  const parent = { playtestId: randomUUID(), videoClipId: 'video-0', sourceSha256: sha('project'),
    containerSha256: sha('movie'), parentManifestSha256: sha('parent'), clock: 'source-pts' as const };
  const reference = { id: randomUUID(), sourceSha256: sha('reference') };
  const selection = { referenceId: reference.id,
    video: { jobId: randomUUID(), actualObservationIndex: 2, referenceObservationIndex: 1 },
    audio: { jobId: randomUUID(), actualObservationIndex: 1, referenceObservationIndex: 3 }, audioClipId: 'audio-0' };
  const pages = Object.fromEntries(['actualVideo', 'referenceVideo', 'actualAudio', 'referenceAudio'].map(kind => {
    const video = kind.endsWith('Video'), actual = kind.startsWith('actual'), start = actual ? 10 : 50;
    const evidenceId = `${actual ? 'actual' : 'reference'}-${video ? 'video' : 'audio'}`;
    const observation = { evidenceId, text: 'Original fixture ' + kind + ' '.repeat(1000), confidence: .5,
      startSeconds: start, endSeconds: start + 1, ...(video ? { timeBasis: 'source-absolute' } : {}) };
    const jobId = (video ? selection.video : selection.audio).jobId;
    const observationIndex = video ? actual ? 2 : 1 : actual ? 1 : 3;
    const common = { observationIndex, observation, observationSha256: sha(JSON.stringify(observation)),
      unknowns: ['Event identity unknown.'], normalizationNotes: ['Keep original independent clocks.'],
      status: 'mapped', offset: 0, total: 2, nextOffset: null, modelTimingAccuracy: 'unknown',
      semanticSynchronization: 'unverified', acceptance: false };
    if (video) return [kind, { ...common, version: 'video-observation-times-v1', intentId: sha('video intent'),
      jobId, jobStatus: 'completed', inputSha256: sha('video input'), outputSha256: sha('video output'),
      evidenceId, sourceSha256: actual ? parent.containerSha256 : reference.sourceSha256,
      windowManifestSha256: sha(kind + ' window'), mp4Sha256: sha(kind + ' mp4'), modelSamplingFps: 5,
      clock: 'source-pts', timing: { kind: 'interval', startSeconds: start, endSeconds: start + 1 },
      rows: [0, 1].map(index => ({ index, deliveredFrameIndex: index, deliveredSeconds: index * .5,
        sourceSeconds: start + index * .5 })), mapping: 'saved-mp4-pts-to-source-frame-pts',
      observationTimeSource: 'canonical-perception-result', limitation: 'Fixture discrete frames only.' }];
    const rows = [0, 1].map(index => ({ index, seconds: start + index * .6, endSeconds: start + index * .6 + .2 }));
    const timing = { kind: 'interval', startSample: 0, endSample: 24000 };
    return [kind, actual ? { ...common, version: 'browser-audiovisual-observation-times-v1',
      playtestId: parent.playtestId, sourceSha256: parent.sourceSha256, videoClipId: parent.videoClipId,
      audioClipId: 'audio-0', parent: { containerSha256: parent.containerSha256, videoManifestSha256: parent.parentManifestSha256 },
      perception: { id: jobId, status: 'completed', inputSha256: sha('audio input'), outputSha256: sha('audio output') },
      clock: 'original-container-pts', rawSampleRate: 48000, modelSampleRate: 24000, timing, rows }
      : { ...common, version: 'reference-audio-observation-times-v1', referenceId: reference.id,
        sourceSha256: reference.sourceSha256, playtest: { id: parent.playtestId, sourceSha256: parent.sourceSha256, audioClipId: 'audio-0' },
        parent: { nativeSampleRate: 48000 }, jobId, jobStatus: 'completed',
        inputSha256: sha('audio input'), outputSha256: sha('audio output'), clock: 'original-container-pts',
        inputClock: 'decoded-frame-order', nativeSampleRate: 48000, modelSampleRate: 24000, timing, rows }];
  })) as Record<string, any>;
  const packet = await pairedEventEvidence({ parent, reference, selection,
    read: async kind => pages[kind] });
  return { parent, reference, selection, pages, packet };
}
