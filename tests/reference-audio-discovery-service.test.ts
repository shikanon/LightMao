import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
test('legacy discovery authenticates backend, scope and source before/after original receipt without reinterpreting WAV', async () => {
  const root = await mkdtemp('/tmp/lm-audio-legacy-discovery-');
  const owner = randomUUID(), project = randomUUID(), id = randomUUID(), backend = 'http://immutable-loopback.invalid';
  const source = Buffer.from('Authored original container bytes; no decoded audio claims.');
  const folder = join(root, 'reference-media', hash(owner), id); await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), source);
  const ref = { id, ownerId: owner, projectId: project, status: 'ready', sha256: hash(source),
    bytes: source.length, mime: 'video/mp4', frames: [], audios: [] };
  const rows = new Map<string, any>([['reference-media:' + id, ref]]);
  const makeIntent = (startSeconds: number, api = backend) => {
    const sessionId = randomUUID(), window = { startSeconds, durationSeconds: .1 };
    const intentId = hash(JSON.stringify([owner, api, project, sessionId, id, ref.sha256, window, 'audio-v1']));
    return { id: intentId, ownerId: owner, projectId: project, sessionId, runId: randomUUID(),
      referenceId: id, sourceVersion: ref.sha256, requestId: 'reference-window:' + intentId,
      purpose: 'audio', jobId: randomUUID(), sample: { pipelineVersion: 'reference-audio-window-v1',
        sourceSha256: ref.sha256, decoderSha256: hash('saved-decoder'), window,
        audio: { id: 'reference-audio', offsetSeconds: startSeconds, durationSeconds: .1,
          sha256: hash('deleted-temporary-wav'), bytes: 4844, sampleRate: 24000, channels: 1,
          frameCount: 2400, rms: .1, peak: .5, silent: false } } };
  };
  const valid = makeIntent(.2), later = makeIntent(.5), incompatible = makeIntent(.7, 'http://other.invalid');
  for (const row of [valid, later, incompatible]) rows.set('reference-window-observation-intent:' + row.id, row);
  const store: any = {
    get: (kind: string, key: string, account?: string) => account === owner ? rows.get(kind + ':' + key) : undefined,
    list: (kind: string, account?: string) => account === undefined || account === owner
      ? [...rows.entries()].filter(([key]) => key.startsWith(kind + ':')).map(([, v]) => v) : [],
    put: () => assert.fail('Discovery must not write'),
  };
  let gets = 0; const mutations: string[] = [], executor: any = { spawn: () => assert.fail('Discovery must not decode') };
  const service = new ReferenceMediaService(store, root, { requireAccess: async () => {} } as any,
    executor, backend, {} as any);
  const job = (intent: any) => ({ id: intent.jobId, projectId: project, sessionId: intent.sessionId,
    runId: intent.runId, requestId: intent.requestId, purpose: 'audio', sourceVersion: ref.sha256,
    inputSha256: hash('input'), outputSha256: hash('output'), status: 'completed',
    inputManifest: [{ kind: 'audio', id: 'reference-audio', sha256: intent.sample.audio.sha256,
      bytes: 4844, seconds: intent.sample.audio.offsetSeconds, durationSeconds: .1 }],
    result: { summary: 'Historical authored data', observations: [{ evidenceId: 'reference-audio',
      text: 'Sound source unknown.', confidence: .5 }], unknowns: ['No original PTS mapping'] } });
  let duringGet: () => Promise<void> = async () => {};
  (service as any).cloud = async (url: string, _token: string, body?: unknown) => {
    assert.equal(body, undefined); gets++;
    const intent = [valid, later, incompatible].find(i => url.endsWith(i.jobId)); assert(intent);
    await duringGet(); return job(intent);
  };
  const tools = (selected = true, p = project) => createPerceptionTools({
    references: service, playtests: {} as any, owner, project: p, session: randomUUID(), run: randomUUID(),
    token: 'authored-receipt-adapter', allowed: ['list_references'], runs: new Set(),
    referenceIds: new Set(selected ? [id] : []),
  }).find(t => t.name === 'list_references')!;
  const args = { view: 'audio_observations', referenceId: id, audioObservation: { jobId: valid.jobId } };
  try {
    await (service as any).readiness; (service as any).binary = undefined;
    const page = await service.audioWindowPage(owner, project, id, {});
    assert.equal(gets, 0); assert.deepEqual(page.rows.map(r => r.jobId), [valid.jobId, later.jobId]);
    assert(page.rows.every(r => !r.nativePtsAvailable));
    assert.equal((await tools(false).execute('unselected', args)).details?.failed, true);
    assert.equal((await tools(true, randomUUID()).execute('wrong-project', args)).details?.failed, true);
    for (const mixed of [{ ...args, timelineView: 'segments' },
      { ...args, audioObservation: { jobId: valid.jobId, observationIndex: 0 } },
      { ...args, videoObservation: { jobId: randomUUID() } },
      { ...args, view: 'audio_timeline' }])
      assert.equal((await tools().execute('mixed', mixed)).details?.failed, true);
    assert.equal(gets, 0);
    const read = await tools().execute('original', args);
    assert.notEqual(read.details?.failed, true);
    assert.equal(gets, 1);
    const observationPage = JSON.parse((read.content[0] as { text: string }).text);
    assert.equal(observationPage.observationCount, 1); assert.equal(observationPage.nativePtsAvailable, false);
    rows.set('reference-window-observation-intent:' + later.id, { ...later, sample: { ...later.sample, decoderSha256: '' } });
    assert.equal((await service.audioWindowPage(owner, project, id, {})).rows.length, 1);
    await assert.rejects(service.audioWindowPage(owner, project, id, { offset: 1, inventorySha256: page.inventorySha256 }), /inventory变化/);
    rows.set('reference-window-observation-intent:' + later.id, later);
    await writeFile(join(folder, 'original'), Buffer.from(source).fill(0));
    assert.equal((await tools().execute('corrupt-before-get', args)).details?.failed, true);
    assert.equal(gets, 1); await writeFile(join(folder, 'original'), source);
    for (const target of ['source', 'reference', 'intent']) {
      duringGet = async () => {
        mutations.push(target);
        if (target === 'source') await writeFile(join(folder, 'original'), Buffer.from(source).fill(0));
        if (target === 'reference') rows.set('reference-media:' + id, { ...ref, status: 'failed' });
        if (target === 'intent') rows.set('reference-window-observation-intent:' + valid.id,
          { ...valid, sample: { ...valid.sample, decoderSha256: hash('changed-decoder') } });
      };
      assert.equal((await tools().execute('corrupt-after-get', args)).details?.failed, true, target);
      duringGet = async () => {}; rows.set('reference-media:' + id, ref);
      rows.set('reference-window-observation-intent:' + valid.id, valid); await writeFile(join(folder, 'original'), source);
    }
    assert.deepEqual(mutations, ['source', 'reference', 'intent']);
    const beforeMapping = gets;
    assert.equal((await tools().execute('legacy-mapping', { ...args, view: 'audio_timeline',
      audioObservation: { jobId: valid.jobId, observationIndex: 0 } })).details?.failed, true);
    assert.equal(gets, beforeMapping);
  } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
});
