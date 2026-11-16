import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { videoObservationTimesPage, videoObservationTimesContext } from '../apps/agent/video-observation-times.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import type { Skill } from '../packages/shared/types.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');

test('original reference and actual video observation selectors reach only their read-only services', async () => {
  const referenceId = randomUUID(), playtestId = randomUUID(), jobId = randomUUID();
  const calls: unknown[] = [];
  const sample = { bytes: Buffer.from('sealed-test-parent'), metadata: { id: 'video-0' } };
  const page = { version: 'selector-protocol-only', acceptance: false };
  const references = {
    referenceVideoObservationTimes: async (...args: unknown[]) => { calls.push(['reference', ...args]); return page; },
    playtestVideoObservationTimes: async (...args: unknown[]) => { calls.push(['actual', ...args]); return page; },
  };
  const playtests = {
    get: () => ({ id: playtestId, projectId: 'project', sessionId: 'session' }),
    capturedVideoSample: async () => sample,
  };
  const tools = createPerceptionTools({ references: references as any, playtests: playtests as any,
    owner: 'owner', project: 'project', session: 'session', run: 'run', token: 'token',
    runs: new Set(['run']), allowed: ['list_references', 'inspect_playtest_capture'],
    referenceIds: new Set([referenceId]),
  });
  const reference = await tools.find(t => t.name === 'list_references')!.execute('ref', {
    view: 'video_observation', referenceId, videoObservation: { jobId, observationIndex: 1 }, offset: 0, limit: 16,
  });
  assert.deepEqual(JSON.parse((reference.content[0] as any).text), page);
  const actual = await tools.find(t => t.name === 'inspect_playtest_capture')!.execute('actual', {
    playtestId, captureKind: 'audiovisual', videoClipId: 'video-0', timelineView: 'video',
    videoObservation: { jobId, observationIndex: 0 }, offset: 0, limit: 16,
  });
  assert.deepEqual(JSON.parse((actual.content[0] as any).text), page);
  assert.equal(calls.length, 2);
});

// Deliberately synthetic tables test arithmetic only. Native tests separately
// bind real MP4/container bytes and GET requests to these same boundaries.
function fixture() {
  const bytes = Buffer.from('synthetic-packet-table-fixture');
  const times = [0, .05, .3, .6], source = times.map(t => t + 10), clipSha = sha(bytes);
  const manifest = { id: 'actual-video', kind: 'video', sha256: clipSha, bytes: bytes.length,
    seconds: 10, durationSeconds: .7, video: { codec: 'h264', width: 64, height: 64, frameCount: 4,
      modelSamplingFps: 5, timelineSha256: sha(JSON.stringify(times)), audioCaptured: false } };
  const body = { version: 'video-observation-v1', ownerId: 'owner', backendSha256: sha('backend'),
    projectId: 'project', sessionId: 'session', mode: 'playtest', sourceVersion: sha('project'),
    originalSha256: sha('original'), parentManifestSha256: sha('parent'), playtestId: randomUUID(), clipId: 'video-0',
    window: { startSeconds: 10, durationSeconds: .7, fps: 5 } };
  const id = sha(JSON.stringify(body));
  const intent = { ...body, id, requestId: 'video-observation:' + id, runId: 'run', purpose: 'vision',
    inputSha256: sha('input'), windowManifestSha256: sha('window'), expectedManifest: [manifest], jobId: randomUUID() } as any;
  const observation = { evidenceId: 'actual-video', text: 'Synthetic variable PTS fixture', confidence: .5,
    timeBasis: 'source-absolute', startSeconds: 10.05, endSeconds: 10.6 };
  const job = { id: intent.jobId, projectId: 'project', sessionId: 'session', runId: 'run',
    requestId: intent.requestId, purpose: 'vision', sourceVersion: intent.sourceVersion,
    inputSha256: intent.inputSha256, inputManifest: [manifest], status: 'completed',
    result: { summary: 'No semantic assertion', observations: [observation], unknowns: ['Unknown model fidelity'] },
    normalizationNotes: ['Fixture time basis only'] } as any;
  const prepared = { bytes, sample: { manifestSha256: intent.windowManifestSha256,
    sourceSha256: intent.originalSha256, offsetSeconds: 10, sourceFrameSeconds: source,
    modelSamplingFps: 5, mp4: { sha256: clipSha, frameSeconds: times, durationSeconds: .7 } } } as any;
  return { intent, job, prepared, evidenceId: 'actual-video' as const, observationIndex: 0, offset: 0, limit: 16,
    parentFrameSeconds: source };
}

test('mapping preserves real variable PTS positions without filling gaps, rounding points or extending ends', () => {
  const f = fixture(), map = (observation: object) => videoObservationTimesPage({ ...f,
    job: { ...f.job, result: { ...f.job.result, observations: [{ ...f.job.result.observations[0],
      startSeconds: undefined, endSeconds: undefined, ...observation }] } },
  });
  const page = videoObservationTimesPage(f);
  assert.deepEqual(page.rows.map(r => r.deliveredFrameIndex), [1, 2]);
  assert.deepEqual(page.rows.map(r => r.sourceFrameIndex), [1, 2]);
  assert.deepEqual(page.rows.map(r => r.sourceSeconds), [10.05, 10.3]);
  assert.equal(page.acceptance, false);
  assert.equal(page.modelTimingAccuracy, 'unknown');
  assert.equal(map({ startSeconds: 10.3 }).rows[0].deliveredFrameIndex, 2);
  assert.equal(map({ endSeconds: 10.3 }).rows[0].deliveredFrameIndex, 2);
  assert.equal(map({ startSeconds: 10.31 }).reason, 'no-frame-pts-at-point');
  assert.equal(map({ startSeconds: 10.7 }).reason, 'point-at-exclusive-window-end');
  assert.equal(map({ startSeconds: 10.05, endSeconds: 10.05 }).rows.length, 1);
  assert.equal(map({}).reason, 'observation-without-time');
  assert.equal(map({ timeBasis: undefined, startSeconds: 10.05 }).reason, 'noncanonical-video-time');
  assert.equal(map({ evidenceId: 'reference-video', startSeconds: 10.05 }).reason, 'different-evidence');
  assert.equal(map({ startSeconds: 10.06, endSeconds: 10.29 }).reason, 'no-frame-pts-in-interval');
  assert.throws(() => videoObservationTimesPage({ ...f, parentFrameSeconds: [10] }), /原父影片PTS/);
  assert.throws(() => videoObservationTimesPage({ ...f, nativeFrames: [] }), /原AVI块/);
  assert.throws(() => videoObservationTimesPage({ ...f, offset: 3 }), /offset/);
  for (const status of ['queued', 'running', 'unknown', 'failed', 'interrupted'])
    assert.equal(videoObservationTimesPage({ ...f, job: { ...f.job, status } }).reason, 'job-not-completed');
});

test('video PTS summary paginates from the last actually displayed row and rejects forged pages', () => {
  const f = fixture(), p = videoObservationTimesPage(f);
  const context = JSON.parse(videoObservationTimesContext('inspect_playtest_capture', p, 1580)!);
  assert(context.rows.length > 0); assert.equal(context.nextOffset,
    context.rows.length < p.total ? context.rows.length : null);
  assert.equal(context.observationSha256, p.observationSha256);
  assert(!context.observation); assert.equal(context.semanticSynchronization, 'unverified');
  const one = videoObservationTimesPage({ ...f, limit: 1 });
  const next = videoObservationTimesPage({ ...f, offset: one.nextOffset! });
  assert.equal(next.rows[0].index, 1); assert.equal(next.rows[0].sourceSeconds, 10.3);
  for (const forged of [
    { ...p, acceptance: true }, { ...p, nextOffset: 0 }, { ...p, rows: [{ ...p.rows[0], index: 99 }] },
  ]) assert.equal(videoObservationTimesContext('inspect_playtest_capture', forged, 1580), undefined);
});

test('video observation guidance upgrades exact old stock once and preserves user choices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-video-times-stock-'));
  const api = await createApi({ dataDir: root, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await readFile(new URL('./fixtures/game-player-testing-pre-motion-review.md', import.meta.url), 'utf8')).trimEnd();
    const oldBody = previous.split('\n').filter(line => !line.startsWith('已有视频观测用videoObservation')).join('\n');
    assert.equal(sha(oldBody), 'dc0092e3bc28599ec07b009d9bd83f8453f532a714e679255522d1b8032200ef');
    assert(stock.content.length <= 4000, String(stock.content.length));
    const old = { ...stock, content: oldBody, enabled: false, installed: false, category: 'custom', revision: 41 };
    const custom = { ...old, id: randomUUID(), content: oldBody + '\nUser customized timing policy' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-video-observation-times-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const actual = api.store.get<Skill>('skill', old.id, owner)!;
    assert.equal(actual.content, gameDevelopmentSkills.find(s => s.id === 'game-player-testing')!.content);
    assert.equal(actual.revision, 42); assert.equal(actual.enabled, false);
    assert.equal((actual as Skill & { installed: boolean }).installed, false);
    assert.equal(actual.category, 'custom'); assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', actual.id, owner), actual);
  } finally { await api.app.close(); await rm(root, { recursive: true, force: true }); }
});
