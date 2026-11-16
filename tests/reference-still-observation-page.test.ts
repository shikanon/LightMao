import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { referenceStillObservationPage } from '../apps/agent/reference-still-observation-page.ts';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
async function fixture() {
  const root = await mkdtemp('/tmp/lm-still-observation-boundaries-');
  const owner = randomUUID(), project = randomUUID(), id = randomUUID(), backend = 'http://unpaid-backend.invalid';
  const source = Buffer.from('Authored original container, no game fidelity claims.');
  const folder = join(root, 'reference-media', hash(owner), id); await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), source);
  const ref: any = { id, ownerId: owner, projectId: project, status: 'ready', sha256: hash(source),
    bytes: source.length, mime: 'video/mp4', width: 160, height: 96, durationSeconds: 30, frames: [], audios: [] };
  const rows = new Map<string, any>([['reference-media:' + id, ref]]);
  const window = { startSeconds: 1, durationSeconds: .6, frameCount: 3, focus: '' }, sessionId = randomUUID();
  const intentId = hash(JSON.stringify([owner, backend, project, sessionId, id, ref.sha256, window]));
  const images = Array.from({ length: 3 }, (_, i) => Buffer.from('Authored saved image ' + i));
  const intent: any = { id: intentId, ownerId: owner, projectId: project, sessionId, runId: randomUUID(),
    referenceId: id, sourceVersion: ref.sha256, requestId: 'reference-window:' + intentId, purpose: 'vision',
    jobId: randomUUID(), sample: { pipelineVersion: 'attachment-video-visible-v1', sourceSha256: ref.sha256,
      decoderSha256: hash('saved-decoder'), durationSeconds: 30, width: 160, height: 96,
      samplesOnly: true, audioAnalyzed: false, window, frames: images.map((b, i) => ({
        seconds: 1 + i * .2 + 1 / 24, requestedSeconds: 1 + i * .2, sha256: hash(b), bytes: b.length,
      })) } };
  rows.set('reference-window-observation-intent:' + intentId, intent);
  const imageFolder = join(folder, 'motion-windows', intentId); await mkdir(imageFolder, { recursive: true });
  await writeFile(join(imageFolder, 'video-sample.json'), JSON.stringify(intent.sample));
  for (const [i, b] of images.entries()) await writeFile(join(imageFolder, 'frame-' + i + '.jpg'), b);
  const store: any = {
    get: (kind: string, key: string, account?: string) => account === owner ? rows.get(kind + ':' + key) : undefined,
    list: (kind: string, account?: string) => account === undefined || account === owner
      ? [...rows.entries()].filter(([key]) => key.startsWith(kind + ':')).map(([, v]) => v) : [],
    put: () => assert.fail('Saved still observation reads cannot write'),
  };
  let gets = 0, duringGet = async () => {};
  let job: any = { id: intent.jobId, projectId: project, sessionId, runId: intent.runId, requestId: intent.requestId,
    purpose: 'vision', sourceVersion: ref.sha256, status: 'completed', inputSha256: hash('input'),
    outputSha256: hash('output'), inputManifest: intent.sample.frames.map((f: any, i: number) => ({
      kind: 'image', id: 'reference-motion-' + i, seconds: f.seconds, sha256: f.sha256, bytes: f.bytes,
    })), result: { summary: 'Explicit unpaid fixture', observations: Array.from({ length: 12 }, (_, i) => ({
      evidenceId: i === 11 ? 'unrecognized-frame' : 'reference-motion-' + i % 3,
      text: 'Authored complete observation ' + i, confidence: .5, startSeconds: 20 + i,
    })), unknowns: ['Body occlusion unknown', 'Full motion unknown', 'Sound unknown', 'Synchronization unknown'] },
    normalizationNotes: ['Authored normalization data.'] };
  const service = new ReferenceMediaService(store, root, { requireAccess: async (p: string, o: string) => {
    assert.equal(p, project); assert.equal(o, owner);
  } } as any, { spawn: () => assert.fail('Read must not decode') } as any, backend, {} as any);
  await (service as any).readiness; (service as any).binary = undefined;
  (service as any).cloud = async (url: string, _token: string, body?: unknown) => {
    assert.equal(body, undefined); assert.equal(url, '/api/perception/' + intent.jobId);
    gets++; await duringGet(); return job;
  };
  const selected = new Set([id]);
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner, project,
    session: randomUUID(), run: randomUUID(), token: 'unpaid-historical-adapter', allowed: ['list_references'],
    runs: new Set(), referenceIds: selected }).find(t => t.name === 'list_references')!;
  const args = { view: 'still_observations', referenceId: id, stillObservation: { jobId: intent.jobId } };
  const read = async (parameters: any = args) => {
    const result = await tool.execute('read', parameters);
    return { failed: result.details?.failed, value: JSON.parse((result.content[0] as { text: string }).text) };
  };
  return { root, owner, project, id, ref, source, folder, intent, images, imageFolder, rows, store, service,
    args, selected, read, getCount: () => gets, job: () => job, setJob: (j: any) => { job = j; },
    duringGet: (action: () => Promise<void>) => { duringGet = action; },
    close: async () => { await service.close(); await rm(root, { recursive: true, force: true }); } };
}

test('complete still rows preserve exact evidence frame addresses and displayed continuation at 1580', async () => {
  const f = await fixture();
  try {
    const all: any[] = []; let offset: number | null = 0, inventorySha256: string | undefined;
    do {
      const r = await f.read({ ...f.args, offset, ...(inventorySha256 ? { inventorySha256 } : {}) });
      assert.notEqual(r.failed, true, JSON.stringify(r.value));
      const p = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(r.value), false, 1580));
      assert(p.rows.length > 0); assert.deepEqual(p.rows, r.value.rows.slice(0, p.rows.length));
      assert.equal(p.offset, all.length); all.push(...p.rows);
      assert.equal(p.nextOffset, all.length < r.value.total ? all.length : null);
      inventorySha256 ||= p.inventorySha256; assert.equal(p.inventorySha256, inventorySha256); offset = p.nextOffset;
    } while (offset !== null);
    assert.equal(all.length, 17); assert.equal(all.filter(r => r.kind === 'unknown').length, 4);
    for (const r of all.filter(r => r.kind === 'observation')) {
      assert.deepEqual(r.observation, f.job().result.observations[r.observationIndex]);
      if (r.observationIndex === 11) { assert.equal(r.frame, undefined); continue; }
      const i = r.observationIndex % 3;
      assert.equal(r.frame.seconds, f.intent.sample.frames[i].seconds);
      assert.notEqual(r.frame.seconds, r.observation.startSeconds);
      assert.deepEqual(r.frame.frameSelection, { referenceId: f.id, windowIntentId: f.intent.id, frameId: 'frame-' + i });
      assert.equal(r.frame.sha256, hash(f.images[i]));
    }
    const p = referenceStillObservationPage(f.store, f.owner, f.ref, f.intent, f.job(), {});
    f.setJob({ ...f.job(), result: { ...f.job().result, observations: f.job().result.observations.map((r: any, i: number) =>
      i ? r : { ...r, text: '界'.repeat(1400) }) } });
    const long = (await f.read()).value;
    const compact = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(long), false, 1580));
    assert.equal(compact.rows.length, 0); assert.equal(compact.nextOffset, 0);
    assert.equal(long.rows[0].observation.text.length, 1400);
    assert.notEqual(long.inventorySha256, p.inventorySha256);
    assert.equal((await f.read({ ...f.args, offset: 1, inventorySha256: p.inventorySha256 })).failed, true);
  } finally { await f.close(); }
});

test('still observations reject source/backend/duplicate intent and scope before any GET', async () => {
  const f = await fixture();
  try {
    for (const change of [
      { stillObservation: undefined }, { stillObservation: { jobId: randomUUID() } },
      { stillObservation: { jobId: f.intent.jobId, observationIndex: 0 } },
      { timelineView: 'frames' }, { audioObservation: { jobId: randomUUID() } },
      { videoObservation: { jobId: randomUUID() } }, { view: 'still_frames' },
      { view: undefined }, { referenceId: randomUUID() },
    ]) assert.equal((await f.read({ ...f.args, ...change })).failed, true);
    f.selected.clear(); assert.equal((await f.read()).failed, true); f.selected.add(f.id);
    for (const change of [
      { ownerId: randomUUID() }, { projectId: randomUUID() }, { sourceVersion: hash('changed') },
      { sample: { ...f.intent.sample, window: { ...f.intent.sample.window, focus: 'changed backend identity' } } },
    ]) {
      f.rows.set('reference-window-observation-intent:' + f.intent.id, { ...f.intent, ...change });
      assert.equal((await f.read()).failed, true);
    }
    f.rows.set('reference-window-observation-intent:' + f.intent.id, f.intent);
    const duplicate = { ...f.intent, id: hash('duplicate'), requestId: 'reference-window:' + hash('duplicate') };
    f.rows.set('reference-window-observation-intent:' + duplicate.id, duplicate);
    assert.equal((await f.read()).failed, true); f.rows.delete('reference-window-observation-intent:' + duplicate.id);
    await writeFile(join(f.folder, 'original'), Buffer.from(f.source).fill(0));
    assert.equal((await f.read()).failed, true); await writeFile(join(f.folder, 'original'), f.source);
    await writeFile(join(f.imageFolder, 'frame-2.jpg'), 'corrupt non-observed input image');
    assert.equal((await f.read()).failed, true);
    assert.equal(f.getCount(), 0);
  } finally { await f.close(); }
});

test('still reads authenticate every saved image and source/intent through GET', async () => {
  const f = await fixture();
  try {
    const originalJob = f.job();
    for (const target of ['source', 'image', 'manifest', 'reference', 'intent']) {
      f.duringGet(async () => {
        if (target === 'source') await writeFile(join(f.folder, 'original'), Buffer.from(f.source).fill(0));
        if (target === 'image') await writeFile(join(f.imageFolder, 'frame-2.jpg'), Buffer.from(f.images[2]).fill(0));
        if (target === 'manifest') await writeFile(join(f.imageFolder, 'video-sample.json'), JSON.stringify({
          ...f.intent.sample, decoderSha256: hash('different saved manifest'),
        }));
        if (target === 'reference') f.rows.set('reference-media:' + f.id, { ...f.ref, status: 'failed' });
        if (target === 'intent') f.rows.set('reference-window-observation-intent:' + f.intent.id,
          { ...f.intent, sample: { ...f.intent.sample, decoderSha256: hash('different historical decoder') } });
      });
      assert.equal((await f.read()).failed, true, target);
      f.duringGet(async () => {});
      await writeFile(join(f.folder, 'original'), f.source);
      await writeFile(join(f.imageFolder, 'frame-2.jpg'), f.images[2]);
      await writeFile(join(f.imageFolder, 'video-sample.json'), JSON.stringify(f.intent.sample));
      f.rows.set('reference-media:' + f.id, f.ref); f.rows.set('reference-window-observation-intent:' + f.intent.id, f.intent);
    }
    for (const change of [
      { outputSha256: undefined }, { inputManifest: originalJob.inputManifest.slice(0, 2) },
      { sourceVersion: hash('different source') }, { sessionId: randomUUID() }, { referenceVersion: hash('actual') },
      { visualScore: {} }, { assetPromptReview: {} }, { audioFidelityReview: {} }, { videoMotionReview: {} },
      { result: { ...originalJob.result, scores: [] } },
    ]) { f.setJob({ ...originalJob, ...change }); assert.equal((await f.read()).failed, true); }
    f.setJob({ ...originalJob, status: 'unknown', outputSha256: undefined });
    const pending = await f.read(); assert.notEqual(pending.failed, true);
    assert.equal(pending.value.observationCount, 0); assert.equal(pending.value.unknownCount, 0);
    assert(pending.value.rows.every((r: any) => r.kind === 'normalization'));
    f.setJob(originalJob); assert.notEqual((await f.read()).failed, true);
  } finally { await f.close(); }
});
