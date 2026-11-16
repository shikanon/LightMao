import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { PlaytestAudioSample, PlaytestJob } from '../packages/shared/types.ts';
import type { PlaytestVideoSample } from '../packages/shared/playtest-video.ts';
import type { PerceptionJob } from '../packages/shared/perception.ts';
import { inspectCapturedWav } from '../apps/agent/playtest-audio.ts';
import { audiovisualAudioParent } from '../apps/agent/playtest-video-audio.ts';
import { selectPlaytestAudioWindow, matchesPlaytestAudioWindowParent } from '../apps/agent/playtest-audio-window.ts';
import { savedAudiovisualAudioObservation, audiovisualAudioObservationPage } from '../apps/agent/playtest-audio-observation-times.ts';
import { audiovisualObservationTimesContext } from '../apps/agent/playtest-audiovisual-context.ts';

const hash = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const unmappedReason = (page: ReturnType<typeof audiovisualAudioObservationPage>) =>
  page.status === 'unmapped' ? page.reason : undefined;
function fixture() {
  const bytes = Buffer.alloc(44 + 1440 * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(24000, 24); bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36);
  bytes.writeUInt32LE(2880, 40);
  const pcm = inspectCapturedWav(bytes), project = randomUUID(), session = randomUUID(), playId = randomUUID();
  const source = hash('controlled-source'), frames = [
    { firstSample: 0, ptsSamples: 2400, frameCount: 960 },
    { firstSample: 960, ptsSamples: 3408, frameCount: 960 }, // 48-sample gap
    { firstSample: 1920, ptsSamples: 4344, frameCount: 960 }, // 24-sample overlap
  ];
  const videoBody = {
    id: 'video-0', playtestId: playId, projectId: project, sessionId: session, sourceSha256: source,
    source: { captureId: randomUUID(), sourceWebContentsId: 11, sourceURL: 'http://127.0.0.1/fixture',
      sourceFrameProcessId: 1, sourceFrameRoutingId: 1, hostAudioMuted: true,
      startedAt: '2026-11-14T00:00:00.000Z', startedMonotonicNs: '1000000',
      captureReadyAt: '2026-11-14T00:00:02.000Z', captureReadyMonotonicNs: '2000000000' },
    endedAt: '2026-11-14T00:00:03.000Z', endedMonotonicNs: '3000000000',
    stopReason: 'finish', offsetSeconds: 2, webm: { mime: 'video/webm', bytes: 1000, sha256: hash('container') },
    settings: { width: 320, height: 240, frameRate: 30, displaySurface: 'browser' },
    timeline: { frameSeconds: [.02, .05, .08], frameCount: 3, firstSeconds: .02, lastSeconds: .08,
      maximumObservedGapSeconds: .03, coverage: 'all-decoded-frames', droppedFrames: 'unknown' },
    decoderSha256: hash('decoder'), startObservation: {
      observationId: randomUUID(), observedAt: '2026-11-14T00:00:02.000Z',
      step: 1, phaseProvenance: 'game-declared-untrusted',
    },
    provenance: 'host-webcontents-video-capture', audioCaptured: true, acceptance: false,
    audio: { clipId: 'audio-0', frames, timelineSha256: hash(JSON.stringify(frames)),
      firstSeconds: .05, lastEndSeconds: 5304 / 48000,
      rawPcm: { sha256: hash('raw'), bytes: 44 + 2880 * 4, ...pcm,
        sampleRate: 48000, channels: 2, frameCount: 2880 },
      modelWav: { sha256: hash(bytes), bytes: bytes.length, ...pcm },
      audioWebm: { sha256: hash('audio-webm'), bytes: 200 },
      conversion: 'ffmpeg-mono-24000-pcm16', semanticSynchronization: 'unverified' },
  } as Omit<PlaytestVideoSample, 'manifestSha256'>;
  const video: PlaytestVideoSample = { ...videoBody, manifestSha256: hash(JSON.stringify(videoBody)) };
  const audioBody: Omit<PlaytestAudioSample, 'manifestSha256'> = {
    id: 'audio-0', playtestId: playId, projectId: project, sessionId: session, sourceSha256: source,
    captureSessionId: video.source.captureId, sourceWebContentsId: 11, sourceURL: video.source.sourceURL,
    startedAt: video.source.startedAt, captureReadyAt: video.source.captureReadyAt, endedAt: video.endedAt,
    observationTiming: 'request-and-collection', offsetSeconds: 2.05,
    ...pcm, mime: 'audio/wav', sha256: hash(bytes), bytes: bytes.length,
    webm: { mime: 'audio/webm', ...video.audio!.audioWebm }, startObservation: video.startObservation,
    provenance: 'host-webcontents-audio-capture', audiovisualParent: audiovisualAudioParent(video),
    playbackMuted: true, acceptance: false,
  };
  const audio = { ...audioBody, manifestSha256: hash(JSON.stringify(audioBody)) };
  const playtest = { id: playId, projectId: project, sessionId: session, sourceSha256: source,
    videoSample: { includeAudio: true }, videoCapture: { samples: [video] }, audioCapture: { samples: [audio] },
  } as PlaytestJob;
  const window = { startSample: 100, endSample: 1300, offsetSeconds: audio.offsetSeconds + 100 / 24000 };
  const job = {
    id: randomUUID(), purpose: 'audio', projectId: project, sessionId: session, runId: randomUUID(),
    requestId: 'fixture', status: 'completed', sourceVersion: source,
    inputSha256: hash('input'), outputSha256: hash('output'),
    result: { summary: 'Explicit timing fixture', observations: [], unknowns: ['Event identity and precision unknown.'] },
  } as unknown as PerceptionJob;
  const observation = (startSample?: number, endSample?: number) => ({
    evidenceId: 'actual-audio', text: 'Controlled interval, not a model measurement', confidence: .5,
    ...(startSample === undefined ? {} : { startSeconds: audio.offsetSeconds + startSample / 24000 }),
    ...(endSample === undefined ? {} : { endSeconds: audio.offsetSeconds + endSample / 24000 }),
  });
  const page = (obs = observation(200, 1100), offset = 0, limit = 32) => {
    job.result!.observations = [obs];
    return audiovisualAudioObservationPage(video, audio, job, window, 0, offset, limit);
  };
  return { bytes, video, audio, playtest, window, job, observation, page };
}

test('selected WAV intervals map to separate original PTS segments with explicit gap and overlap', () => {
  const f = fixture(), page = f.page();
  assert.equal(page.status, 'mapped');
  assert.deepEqual(page.rows.map((r: any) => [r.frameIndex, r.modelStartSample, r.modelEndSample,
    r.ptsStartSample, r.ptsEndSample, r.deltaFromPreviousFrameSamples]), [
    [0, 200, 480, 2800, 3360, null],
    [1, 480, 960, 3408, 4368, 48],
    [2, 960, 1100, 4344, 4624, -24],
  ]);
  assert.equal(page.rows[0].seconds, 2800 / 48000);
  assert.equal(page.semanticSynchronization, 'unverified'); assert.equal(page.modelTimingAccuracy, 'unknown');
  assert.equal(page.acceptance, false);
  const first = f.page(undefined, 0, 1), second = f.page(undefined, first.nextOffset!, 1);
  assert.equal(second.rows[0].frameIndex, 1); assert.equal(second.nextOffset, 2);
  assert.equal(second.rows[0].deltaFromPreviousFrameSamples, 48);
});

test('points use one frame at shared boundaries and never read a sample at the exclusive end', () => {
  const f = fixture();
  for (const obs of [f.observation(480), f.observation(undefined, 480), f.observation(480, 480)]) {
    const p = f.page(obs);
    assert.equal(p.status, 'mapped'); assert.equal(p.rows.length, 1);
    assert.equal(p.rows[0].frameIndex, 1); assert.equal(p.rows[0].ptsStartSample, 3408);
    assert.equal(p.rows[0].ptsStartSample, p.rows[0].ptsEndSample);
  }
  assert.equal(unmappedReason(f.page(f.observation(1300))), 'point-at-exclusive-window-end');
  assert.equal(unmappedReason(f.page(f.observation(1300 - .1))), 'point-rounds-to-exclusive-window-end');
  assert.equal(f.page(f.observation(100, 480)).rows.length, 1, 'End must not include next frame');
  assert.equal(f.page(f.observation(100.2, 100.3)).rows[0].ptsEndSample, 2602);
});

test('nonintegral 44.1kHz resampling retains conservative integer raw bounds and original frame discontinuities', () => {
  const f = fixture();
  f.video.audio!.rawPcm.sampleRate = 44100;
  f.video.audio!.rawPcm.frameCount = 2646;
  f.video.audio!.frames = [
    { firstSample: 0, ptsSamples: 2205, frameCount: 441 },
    { firstSample: 441, ptsSamples: 2690, frameCount: 441 },
    { firstSample: 882, ptsSamples: 3109, frameCount: 1764 },
  ];
  const p = f.page();
  assert.deepEqual(p.rows.map(r => [r.modelStartSample, r.modelEndSample,
    r.ptsStartSample, r.ptsEndSample, r.deltaFromPreviousFrameSamples]), [
    [200, 240, 2572, 2646, null], [240, 480, 2690, 3131, 44], [480, 1100, 3109, 4249, -22],
  ]);
  assert.equal(p.rows[0].seconds, 2572 / 44100);
  const point = f.page(f.observation(400));
  assert.equal(point.rows[0].ptsStartSample, 2984);
  const interval = f.page(f.observation(400.1, 400.2));
  assert.equal(interval.rows[0].ptsStartSample, 2984);
  assert.equal(interval.rows[0].ptsEndSample, 2986);
  assert.equal(p.maximumModelSampleRoundingSeconds, 1 / 24000);
  assert.equal(p.modelTimingAccuracy, 'unknown');
});

test('missing times, other evidence, invalid ranges and unknown jobs do not become zero-time events', () => {
  const f = fixture();
  assert.equal(unmappedReason(f.page(f.observation())), 'observation-without-time');
  assert.equal(unmappedReason(f.page({ ...f.observation(200), evidenceId: 'reference-audio' })), 'different-evidence');
  assert.equal(unmappedReason(f.page(f.observation(99, 200))), 'observation-outside-model-window');
  assert.equal(unmappedReason(f.page(f.observation(400, 200))), 'observation-outside-model-window');
  f.job.status = 'unknown';
  const p = f.page(f.observation(200));
  assert.equal(unmappedReason(p), 'job-not-completed'); assert.equal(p.rows.length, 0);
  assert(!('observation' in p), 'Unknown job cannot acquire fixture result authority');
});

test('bounded context preserves actual segment continuation and original observation identity', () => {
  const f = fixture(), p = f.page();
  const text = audiovisualObservationTimesContext('inspect_playtest_capture', p, 1580)!;
  assert(text && text.length <= 1580);
  const c = JSON.parse(text);
  assert(c.rows.length >= 1 && c.rows.length < p.rows.length);
  assert.equal(c.nextOffset, c.offset + c.rows.length);
  assert.equal(c.observationSha256, p.observationSha256);
  assert.equal(c.parent.containerSha256, p.parent.containerSha256);
  assert.equal(c.modelTimingAccuracy, 'unknown');
  const tiny = JSON.parse(audiovisualObservationTimesContext('inspect_playtest_capture', p, 700)!);
  assert.equal(tiny.nextOffset, 0); assert.equal(tiny.contextOmittedRows, 3);
});

test('joint audio parent comparison preserves all fields across canonical parsing without changing original identities', () => {
  const f = fixture(), before = JSON.stringify(f.audio);
  const selected = selectPlaytestAudioWindow(f.audio, f.bytes, { startSample: 100, endSample: 1300 });
  assert.equal(matchesPlaytestAudioWindowParent(f.audio, selected.binding), true);
  const reordered = structuredClone(selected.binding);
  reordered.parent = Object.fromEntries(Object.entries(reordered.parent).reverse()) as typeof reordered.parent;
  assert.equal(matchesPlaytestAudioWindowParent(f.audio, reordered), true);
  assert.equal(JSON.stringify(f.audio), before);
  const changed = structuredClone(selected.binding);
  assert('audiovisualParent' in changed.parent && changed.parent.audiovisualParent);
  changed.parent.audiovisualParent.containerSha256 = hash('different-original-container');
  assert.equal(matchesPlaytestAudioWindowParent(f.audio, changed), false);
  assert.equal(matchesPlaytestAudioWindowParent(f.audio, {
    ...selected.binding, parent: { ...selected.binding.parent, inventedIdentity: true },
  } as any), false);
});

test('whole and selected original intents remain read-only and reject changed receipts or parents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-audio-times-unit-')), store = new Store(join(root, 'local.sqlite'));
  try {
    for (const selected of [false, true]) {
      const f = fixture(), owner = randomUUID(), backend = 'http://127.0.0.1:9';
      const selection = selected ? selectPlaytestAudioWindow(f.audio, f.bytes, { startSample: 100, endSample: 1300 }) : undefined;
      const actual = selection?.binding.actual ?? f.audio;
      const parentIdentity = JSON.stringify(['browser-audiovisual-audio-v1',
        [owner, backend, f.audio.projectId, f.playtest.id, f.audio.id, f.audio.sourceSha256].join('\0'),
        f.audio.manifestSha256, f.audio.audiovisualParent]);
      const id = hash(selection ? JSON.stringify([selection.binding.version, parentIdentity, selection.binding]) : parentIdentity);
      const intent = { id, ownerId: owner, projectId: f.audio.projectId, sessionId: f.job.sessionId,
        runId: f.job.runId, jobId: f.job.id, requestId: 'playtest-audio-observation:' + id,
        purpose: 'audio', sha256: actual.sha256, sourceVersion: f.audio.sourceSha256,
        audio: { id: 'actual-audio', sha256: actual.sha256, bytes: actual.bytes, mime: 'audio/wav',
          offsetSeconds: actual.offsetSeconds, durationSeconds: actual.durationSeconds,
          playtestId: f.playtest.id, clipId: f.audio.id, manifestSha256: f.audio.manifestSha256 },
        ...(selection ? { actualAudioWindow: selection.binding } : {}),
      };
      store.put('playtest', owner, f.playtest); store.put('playtest-audio-observation-intent', owner, intent);
      f.job.requestId = intent.requestId;
      f.job.inputManifest = [{ id: 'actual-audio', kind: 'audio', sha256: actual.sha256, bytes: actual.bytes,
        seconds: actual.offsetSeconds, durationSeconds: actual.durationSeconds }];
      const args = { store, owner, backend, project: f.audio.projectId, playtest: f.playtest,
        sample: f.audio, bytes: f.bytes, jobId: f.job.id };
      const before = store.list('playtest-audio-observation-intent', owner);
      const saved = savedAudiovisualAudioObservation(args);
      saved.assertReceipt(f.job); f.job.status = 'unknown'; saved.assertReceipt(f.job);
      assert.deepEqual(store.list('playtest-audio-observation-intent', owner), before);
      assert.throws(() => saved.assertReceipt({ ...f.job, id: randomUUID() }), /回执/);
      assert.throws(() => saved.assertReceipt({ ...f.job, inputManifest: [] }), /回执/);
      assert.throws(() => savedAudiovisualAudioObservation({ ...args, backend: backend + '/other' }), /意图/);
      assert.throws(() => savedAudiovisualAudioObservation({ ...args, jobId: randomUUID() }), /原音频任务/);
      const changed = Buffer.from(f.bytes); changed[100] ^= 1;
      assert.throws(() => savedAudiovisualAudioObservation({ ...args, bytes: changed }), /PCM/);
      store.put('playtest', owner, { ...f.playtest, sourceSha256: hash('changed-source') });
      assert.throws(() => saved.assertReceipt(f.job), /父记录/);
    }
  } finally { store.db.close(); await rm(root, { recursive: true, force: true }); }
});
