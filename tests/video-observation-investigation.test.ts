import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { videoObservationInvestigation } from '../apps/agent/video-observation-investigation.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { videoObservationTimesPageSchema } from '../apps/agent/video-observation-times.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type { Store } from '../packages/shared/store.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
// Protocol-only fixture. These tests cover host attribution and what Main
// reads, not MP4 timing or model fidelity; native audits cover media bytes.
function fixture(mode: 'reference' | 'playtest', paired = false) {
  const referenceId = randomUUID(), playtestId = randomUUID(), jobId = randomUUID();
  const window = { startSeconds: 10, durationSeconds: .8, fps: 5 };
  const body = {
    version: 'video-observation-v1' as const, ownerId: 'owner', backendSha256: sha('backend'),
    projectId: 'project', sessionId: 'session', mode, sourceVersion: sha('source-version'),
    originalSha256: sha('original'),
    ...(mode === 'playtest' ? {
      parentManifestSha256: sha('parent'), playtestId, clipId: 'video-0' as const,
    } : {}),
    ...(mode === 'reference' || paired ? {
      referenceId, ...(paired ? { referenceVersion: sha('reference'), referenceWindow: window } : {}),
    } : {}),
    window,
  };
  const manifest = (id: 'actual-video' | 'reference-video') => ({
    id, kind: 'video' as const, sha256: sha(id), bytes: 1024, seconds: 10, durationSeconds: .8,
    video: { codec: 'h264' as const, width: 64, height: 64, frameCount: 24, modelSamplingFps: 5,
      timelineSha256: sha('timeline'), audioCaptured: false as const },
  });
  const id = sha(JSON.stringify(body));
  const intent = videoObservationIntentSchema.parse({
    ...body, id, runId: 'run', requestId: 'video-observation:' + id, purpose: 'vision',
    windowManifestSha256: sha('window'), inputSha256: sha('input'), jobId,
    ...(paired ? { referenceWindowManifestSha256: sha('reference-window') } : {}),
    expectedManifest: mode === 'reference' ? [manifest('reference-video')]
      : [manifest('actual-video'), ...(paired ? [manifest('reference-video')] : [])],
  });
  const evidenceId = mode === 'reference' || paired ? 'reference-video' : 'actual-video';
  const page = videoObservationTimesPageSchema.parse({
    version: 'video-observation-times-v1', intentId: id, jobId, jobStatus: 'completed',
    inputSha256: intent.inputSha256, outputSha256: sha('output'), evidenceId,
    sourceSha256: paired ? intent.referenceVersion : intent.originalSha256,
    windowManifestSha256: paired ? intent.referenceWindowManifestSha256 : intent.windowManifestSha256,
    mp4Sha256: sha(evidenceId), observationIndex: 0, observationSha256: sha('observation'),
    unknowns: [], normalizationNotes: [], modelSamplingFps: 5, modelTimingAccuracy: 'unknown',
    clock: 'source-pts', status: 'mapped',
    timing: { kind: 'interval', startSeconds: 10, endSeconds: 10.8 },
    offset: 0, total: 24, nextOffset: 16,
    rows: Array.from({ length: 16 }, (_, i) => ({
      index: i, deliveredFrameIndex: i, deliveredSeconds: i / 30, sourceSeconds: 10 + i / 30,
    })),
    mapping: 'saved-mp4-pts-to-source-frame-pts', observationTimeSource: 'canonical-perception-result',
    semanticSynchronization: 'unverified', acceptance: false, limitation: 'Protocol-only host attribution.',
  });
  const name = mode === 'reference' ? 'list_references' : 'inspect_playtest_capture';
  const args = {
    ...(mode === 'reference' ? { view: 'video_observation', referenceId }
      : { playtestId, captureKind: 'audiovisual', timelineView: 'video' }),
    videoObservation: { jobId, observationIndex: 0 }, offset: 0, limit: 16,
  };
  const scope = { owner: 'owner', backend: 'backend', project: 'project', session: 'session',
    runs: new Set(['run']), referenceIds: new Set([referenceId]),
    store: { list: (kind: string, owner: string) => kind === 'video-observation-intent' && owner === 'owner'
      ? [intent] : [] } as unknown as Pick<Store, 'list'>,
  };
  return { intent, page, name, args, scope };
}

test('host counts only bounded Main-visible rows for original, actual and paired-reference reads', () => {
  for (const f of [fixture('reference'), fixture('playtest'), fixture('playtest', true)]) {
    const displayed = JSON.parse(summarizeToolOutput(f.name, JSON.stringify(f.page), false));
    assert(displayed.rows.length > 0 && displayed.rows.length < f.page.rows.length);
    const result = videoObservationInvestigation(f.name, f.args, f.page, f.scope);
    assert.deepEqual(result, {
      kind: 'video-observation-read', jobId: f.page.jobId, sourceSha256: f.page.sourceSha256,
      frameSeconds: displayed.rows.map((r: { sourceSeconds: number }) => r.sourceSeconds),
    });
    assert.equal('acceptance' in result!, false);
    assert.equal('progress' in result!, false);
  }
});

test('foreign owner/backend/project/session/runs and ambiguous durable intents grant no frame investigation', () => {
  const f = fixture('reference');
  const variants = [
    { owner: 'foreign' }, { backend: 'foreign' }, { project: 'foreign' }, { session: 'foreign' },
    { runs: new Set(['foreign']) }, { referenceIds: new Set<string>() },
    { store: { list: () => [] } as unknown as Pick<Store, 'list'> },
    { store: { list: () => [f.intent, f.intent] } as unknown as Pick<Store, 'list'> },
    { store: { list: () => [{ ...f.intent, originalSha256: sha('changed') }] } as unknown as Pick<Store, 'list'> },
  ];
  for (const change of variants)
    assert.equal(videoObservationInvestigation(f.name, f.args, f.page, { ...f.scope, ...change }), undefined);
});

test('wrong selectors, input/window/source identities and invalid summaries do not grant frame investigation', () => {
  for (const f of [fixture('reference'), fixture('playtest'), fixture('playtest', true)]) {
    for (const change of [
      { videoObservation: { jobId: randomUUID(), observationIndex: 0 } },
      { videoObservation: { jobId: f.page.jobId, observationIndex: 1 } },
      { offset: 1 }, { limit: 1 },
      ...(f.name === 'list_references' ? [{ view: 'video' }, { referenceId: randomUUID() }]
        : [{ captureKind: 'video' }, { timelineView: 'audio' }, { playtestId: randomUUID() }]),
    ])
      assert.equal(videoObservationInvestigation(f.name, { ...f.args, ...change }, f.page, f.scope), undefined);
    for (const change of [
      { jobId: randomUUID() }, { intentId: sha('changed') }, { inputSha256: sha('changed') },
      { sourceSha256: sha('changed') }, { windowManifestSha256: sha('changed') },
      { mp4Sha256: sha('changed') }, { jobStatus: 'unknown' }, { status: 'unmapped' },
      { acceptance: true }, { semanticSynchronization: 'verified' },
      { rows: [] }, { rows: f.page.rows.map(r => ({ ...r, sourceSeconds: 10 })) },
    ])
      assert.equal(videoObservationInvestigation(f.name, f.args, { ...f.page, ...change }, f.scope), undefined);
    assert.equal(videoObservationInvestigation('get_perception_result', f.args, f.page, f.scope), undefined);
  }
});
