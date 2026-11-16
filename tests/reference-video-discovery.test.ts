import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { savedVideoObservation } from '../apps/agent/video-observation-times.ts';
import { videoInboxBinding } from '../apps/agent/video-inbox-binding.ts';
import { originalVideoFixture, videoDigest as sha } from './reference-video-discovery-fixture.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';

function reseal(raw: any) {
  const key = { version: raw.version, ownerId: raw.ownerId, backendSha256: raw.backendSha256,
    projectId: raw.projectId, sessionId: raw.sessionId, mode: raw.mode,
    sourceVersion: raw.sourceVersion, originalSha256: raw.originalSha256,
    ...(raw.mode === 'playtest' ? { parentManifestSha256: raw.parentManifestSha256,
      playtestId: raw.playtestId, clipId: raw.clipId } : {}),
    ...(raw.referenceId ? { referenceId: raw.referenceId } : {}), window: raw.window };
  const id = sha(JSON.stringify(key));
  return videoObservationIntentSchema.parse({ ...raw, id, requestId: 'video-observation:' + id });
}

async function fixture() {
  const original = await originalVideoFixture(), root = await mkdtemp('/tmp/lm-video-discovery-boundaries-');
  const store = new Store(join(root, 'local.sqlite'));
  for (const row of original.rows.filter(r => r.kind !== 'perception-job')) store.put(row.kind, row.owner, row.value);
  const referenceFolder = join(root, 'reference-media', sha(original.owner), original.reference.id);
  const folder = join(root, 'video-observations', original.owner);
  await mkdir(referenceFolder, { recursive: true }); await mkdir(folder, { recursive: true });
  await writeFile(join(referenceFolder, 'original'), original.source);
  for (const w of original.windows) {
    await writeFile(join(folder, w.sample.id + '.json'), await readFile(w.receiptPath));
    await writeFile(join(folder, w.sample.id + '.mp4'), w.bytes);
  }
  const gets: string[] = []; let duringGet: () => Promise<void> = async () => {};
  let jobOverride: any;
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: root, closing: false, readiness: Promise.resolve(), binary: original.binary, apiUrl: original.backend,
    projects: { requireAccess: async (project: string, owner: string) => {
      assert.equal(project, original.reference.projectId); assert.equal(owner, original.owner);
    } },
    executor: { spawn: () => assert.fail('No decode in discovery or GET') },
    cloud: async (url: string, _token: string, input: unknown) => {
      assert.equal(input, undefined); gets.push(url); await duringGet();
      return jobOverride ?? original.jobs.find(j => url.endsWith(j.id));
    },
  }) as ReferenceMediaService;
  const selected = new Set([original.reference.id]);
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner: original.owner,
    project: original.reference.projectId, session: randomUUID(), run: randomUUID(), token: 'unused',
    allowed: ['list_references'], runs: new Set(), referenceIds: selected })[0];
  const execute = async (args: any) => {
    const r = await tool.execute('read', args);
    const raw = r.content.filter(c => c.type === 'text').map(c => c.text).join('');
    return { page: JSON.parse(raw), compact: JSON.parse(summarizeToolOutput('list_references', raw, false, 1800)) };
  };
  return { ...original, root, store, folder, referenceFolder, service, gets, selected, execute,
    duringGet: (fn: () => Promise<void>) => { duringGet = fn; },
    jobOverride: (job: any) => { jobOverride = job; },
    close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}
test('selected original discovery and all canonical observations survive a fresh scope without new effects', async () => {
  const f = await fixture();
  try {
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
    const windows: any[] = []; let offset: number | null = 0, identity = '';
    do {
      const { page, compact } = await f.execute({ view: 'video_windows', referenceId: f.reference.id,
        offset, ...(offset ? { inventorySha256: identity } : {}) });
      assert.equal(page.error, undefined, page.error); assert(compact.rows.length > 0);
      assert.deepEqual(compact.rows, page.rows.slice(0, compact.rows.length));
      identity ||= compact.inventorySha256; windows.push(...compact.rows); offset = compact.nextOffset;
    } while (offset !== null);
    assert.equal(windows.length, 3); assert.equal(f.gets.length, 0);
    const observations: any[] = [], unknowns: any[] = [];
    for (const w of windows) {
      let cursor: number | null = 0, inventory = '';
      do {
        const { page, compact } = await f.execute({ ...w.read.parameters, offset: cursor,
          ...(cursor ? { inventorySha256: inventory } : {}) });
        assert.equal(page.error, undefined, page.error); assert(compact.rows.length > 0);
        assert.deepEqual(compact.rows, page.rows.slice(0, compact.rows.length));
        inventory ||= compact.inventorySha256; cursor = compact.nextOffset;
        observations.push(...compact.rows.filter((r: any) => r.kind === 'observation')
          .map((r: any) => ({ jobId: page.jobId, ...r })));
        unknowns.push(...compact.rows.filter((r: any) => r.kind === 'unknown'));
      } while (cursor !== null);
    }
    assert.equal(observations.length, 25);
    assert.equal(unknowns.length, f.jobs.reduce((n, j) => n + j.result.unknowns.length, 0));
    for (const o of observations) {
      assert.deepEqual(o.observation, f.jobs.find(j => j.id === o.jobId).result.observations[o.observationIndex]);
      assert.equal(o.sha256, sha(JSON.stringify(o.observation)));
    }
    const selected = observations.find(o => o.observation.startSeconds === 14.5);
    const { page } = await f.execute({ view: 'video_observation', referenceId: f.reference.id,
      videoObservation: { jobId: selected.jobId, observationIndex: selected.observationIndex }, limit: 16 });
    assert.equal(page.status, 'mapped'); assert.equal(page.rows[0].sourceSeconds, 14.5);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
    assert(f.gets.every(url => url.startsWith('/api/perception/')));
  } finally { await f.close(); }
});
for (const decoder of ['missing', 'changed'] as const) {
  test(`saved original video reads survive ${decoder} current decoder without decoding`, async () => {
    const f = await fixture();
    try {
      const before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
      const args = { view: 'video_windows', referenceId: f.reference.id };
      const baseline = (await f.execute(args)).page;
      assert.equal(baseline.total, 3);
      (f.service as any).binary = decoder === 'missing' ? undefined
        : { path: 'not-executable', sha256: 'a'.repeat(64) };
      assert.deepEqual((await f.execute(args)).page, baseline);
      for (const row of baseline.rows) {
        const { page } = await f.execute(row.read.parameters);
        const job = f.jobs.find(j => j.id === row.jobId);
        assert.equal(page.observationCount, job.result.observations.length);
        assert.deepEqual(page.rows.filter((r: any) => r.kind === 'observation').map((r: any) => r.observation),
          job.result.observations.slice(0, 16));
      }
      const job = f.jobs.find(j => j.result.observations.some((o: any) => o.startSeconds === 14.5));
      const { page } = await f.execute({ view: 'video_observation', referenceId: f.reference.id,
        videoObservation: { jobId: job.id,
          observationIndex: job.result.observations.findIndex((o: any) => o.startSeconds === 14.5) } });
      assert.equal(page.status, 'mapped'); assert.equal(page.rows[0].sourceSeconds, 14.5);
      assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
      for (const [path, digest] of f.files) assert.equal(sha(await readFile(path)), digest);
    } finally { await f.close(); }
  });
}
test('video discovery requires explicit original scope and never widens playtest or inbox session authority', async () => {
  const f = await fixture();
  try {
    const args = { view: 'video_windows', referenceId: f.reference.id };
    f.selected.clear(); assert((await f.execute(args)).page.error);
    assert.equal(f.gets.length, 0); f.selected.add(f.reference.id);
    for (const extra of [{ videoObservation: { jobId: f.jobs[0].id } }, { timelineView: 'frames' },
      { audioObservation: { jobId: f.jobs[0].id, observationIndex: 0 } }, { limit: 17 }])
      assert((await f.execute({ ...args, ...extra })).page.error);
    const intent = f.intents[0];
    assert.throws(() => savedVideoObservation(f.store, { owner: f.owner, backend: f.backend,
      project: f.reference.projectId, session: 'different-session', runs: new Set([intent.runId]), jobId: intent.jobId }));
    assert.equal(videoInboxBinding({ store: f.store, owner: f.owner, project: f.reference.projectId,
      session: 'different-session', selectedReferences: [f.reference.id], raw: intent, boundRun: () => true }), undefined);
    const { page } = await f.execute({ view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: randomUUID() } });
    assert(page.error); assert.equal(f.gets.length, 0);
    assert((await f.execute({ view: 'video_observation', referenceId: f.reference.id,
      videoObservation: { jobId: intent.jobId } })).page.error);
    (f.service as any).apiUrl = 'http://another-backend';
    assert.equal((await f.execute(args)).page.total, 0);
    assert((await f.execute({ view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: intent.jobId } })).page.error);
    assert.equal(f.gets.length, 0);
  } finally { await f.close(); }
});
test('missing or corrupt saved MP4/receipt invalidates continuation without decoding or concealment', async () => {
  const f = await fixture();
  try {
    const args = { view: 'video_windows', referenceId: f.reference.id, limit: 1 };
    const first = (await f.execute(args)).page; assert.equal(first.total, 3);
    const w = f.windows[1], path = join(f.folder, w.sample.id + '.mp4');
    await writeFile(path, Buffer.from('corrupt'));
    assert((await f.execute({ ...args, offset: 1, inventorySha256: first.inventorySha256 })).page.error);
    assert.equal((await f.execute(args)).page.total, 2);
    assert((await f.execute({ view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: w.intent.jobId } })).page.error);
    assert.equal(f.gets.length, 0); await writeFile(path, w.bytes);
    await rm(join(f.folder, w.sample.id + '.json'));
    assert.equal((await f.execute(args)).page.total, 2); assert.equal(f.gets.length, 0);
  } finally { await f.close(); }
});
test('original GET rechecks source, exact intent and receipt, keeping unknown status unobserved', async () => {
  const f = await fixture();
  try {
    const w = f.windows[0], job = f.jobs.find(j => j.id === w.intent.jobId);
    const args = { view: 'video_observations', referenceId: f.reference.id, videoObservation: { jobId: job.id } };
    f.jobOverride({ ...job, sessionId: randomUUID() }); assert((await f.execute(args)).page.error);
    f.jobOverride({ ...job, status: 'unknown', result: undefined });
    const unknown = (await f.execute(args)).page;
    assert.equal(unknown.jobStatus, 'unknown'); assert.equal(unknown.observationCount, 0);
    assert.equal(unknown.unknownCount, 0); assert.equal(unknown.acceptance, false);
    f.jobOverride(undefined);
    f.jobOverride({ ...job, outputSha256: undefined }); assert((await f.execute(args)).page.error);
    f.jobOverride(undefined);
    const first = (await f.execute(args)).page;
    f.jobOverride({ ...job, outputSha256: sha('another result') });
    assert((await f.execute({ ...args, offset: 1, inventorySha256: first.inventorySha256 })).page.error);
    f.jobOverride(undefined); f.duringGet(async () => {
      f.store.put('video-observation-intent', f.owner, { ...w.intent, inputSha256: sha('changed input') });
    });
    assert((await f.execute(args)).page.error);
    f.store.put('video-observation-intent', f.owner, w.intent);
    f.duringGet(async () => { await writeFile(join(f.referenceFolder, 'original'), 'changed'); });
    assert((await f.execute(args)).page.error);
  } finally { await f.close(); }
});
test('valid foreign owner/project/reference/source and actual-playtest intents never enter original discovery', async () => {
  const f = await fixture();
  try {
    const original = f.intents[0], args = { view: 'video_windows', referenceId: f.reference.id };
    const first = (await f.execute(args)).page;
    const { referenceId: _, ...withoutReference } = original;
    const alien = [
      reseal({ ...original, ownerId: randomUUID(), jobId: randomUUID() }),
      reseal({ ...original, projectId: randomUUID(), jobId: randomUUID() }),
      reseal({ ...original, referenceId: randomUUID(), jobId: randomUUID() }),
      reseal({ ...original, sourceVersion: sha('stale source'), originalSha256: sha('stale source'), jobId: randomUUID() }),
      reseal({ ...withoutReference, mode: 'playtest', playtestId: randomUUID(), clipId: 'video-0',
        parentManifestSha256: sha('foreign actual parent'), jobId: randomUUID(),
        expectedManifest: [{ ...original.expectedManifest[0], id: 'actual-video' }] }),
    ];
    for (const intent of alien) f.store.put('video-observation-intent', f.owner, intent);
    assert.deepEqual((await f.execute(args)).page, first); assert.equal(f.gets.length, 0);
    for (const intent of alien) assert((await f.execute({ view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: intent.jobId } })).page.error);
    assert.equal(f.gets.length, 0);
    const page = (await f.execute(args)).page;
    const none = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(page), false, 650));
    assert.equal(none.rows.length, 0); assert.equal(none.nextOffset, 0);
    assert.equal(summarizeToolOutput('list_references', JSON.stringify(page), false, 1800).includes('"acceptance":false'), true);
  } finally { await f.close(); }
});
test('a saved window mutation during local discovery refuses the entire page rather than returning a partial snapshot', async () => {
  const f = await fixture();
  try {
    const originalRead = (f.service as any).savedReferenceVideoInputs.bind(f.service);
    let changed = false;
    (f.service as any).savedReferenceVideoInputs = async (...args: any[]) => {
      const result = await originalRead(...args);
      if (!changed) {
        changed = true;
        const w = f.windows.find(w => w.intent.id === result.intent.id)!;
        await writeFile(join(f.folder, w.sample.id + '.mp4'), 'changed while reading');
      }
      return result;
    };
    const { page } = await f.execute({ view: 'video_windows', referenceId: f.reference.id });
    assert.match(page.error, /读取期间变化/); assert.equal(f.gets.length, 0);
  } finally { await f.close(); }
});
test('decoder-independent discovery rejects renamed, linked, oversized and resealed foreign receipts before GET', async () => {
  const f = await fixture();
  try {
    (f.service as any).binary = undefined;
    const w = f.windows[0], path = join(f.folder, w.sample.id + '.json');
    const mp4 = join(f.folder, w.sample.id + '.mp4'), original = await readFile(path);
    const args = { view: 'video_windows', referenceId: f.reference.id };
    const read = { view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: w.intent.jobId } };
    const refused = async () => {
      assert.equal((await f.execute(args)).page.total, 2);
      assert((await f.execute(read)).page.error);
      assert.equal(f.gets.length, 0);
    };
    const renamed = join(f.folder, 'b'.repeat(64) + '.json');
    await rename(path, renamed); await refused(); await rename(renamed, path);
    await rm(path); await symlink(w.receiptPath, path); await refused();
    await rm(path); await writeFile(path, original);
    await rm(mp4); await symlink(w.mp4Path, mp4); await refused();
    await rm(mp4); await writeFile(mp4, w.bytes);
    await writeFile(path, Buffer.alloc(128001, 32)); await refused(); await writeFile(path, original);
    const duplicate = join(f.folder, 'c'.repeat(64) + '.json');
    await writeFile(duplicate, original); await refused(); await rm(duplicate);
    // Even if a copied local intent points at a newly sealed body, stable ID,
    // original source and complete frame/terminal lineage must still match.
    for (const change of [
      (s: any) => { s.decoderSha256 = 'a'.repeat(64); },
      (s: any) => { s.id = 'a'.repeat(64); },
      (s: any) => { s.sourceSha256 = 'a'.repeat(64); },
      (s: any) => { s.sourceTimeline.maximumObservedGapSeconds += .1; },
      (s: any) => { s.sourceFrameSeconds[1] = s.sourceFrameSeconds[0]; },
      (s: any) => { s.seekFrameSeconds = s.sourceFrameSeconds[0] + .1; },
      (s: any) => { s.terminalDeliveredDurationSeconds += .1; },
      (s: any) => { s.acceptance = true; },
      (s: any) => { s.window.startSeconds += .001; },
    ]) {
      const s = structuredClone(w.sample); change(s);
      const { manifestSha256: _, ...body } = s; s.manifestSha256 = sha(JSON.stringify(body));
      await writeFile(path, JSON.stringify(s));
      await refused();
      f.store.put('video-observation-intent', f.owner, { ...w.intent, windowManifestSha256: s.manifestSha256 });
      await refused();
      f.store.put('video-observation-intent', f.owner, w.intent);
      await writeFile(path, original);
    }
    assert.equal((await f.execute(args)).page.total, 3);
    for (const [path, digest] of f.files) assert.equal(sha(await readFile(path)), digest);
  } finally { await f.close(); }
});
test('decoder-independent original GET refuses changed MP4 and receipt bytes while preserving the original job', async () => {
  const f = await fixture();
  try {
    (f.service as any).binary = { path: 'not-executable', sha256: 'a'.repeat(64) };
    const w = f.windows[0], path = join(f.folder, w.sample.id + '.json'), original = await readFile(path);
    const mp4 = join(f.folder, w.sample.id + '.mp4');
    const args = { view: 'video_observations', referenceId: f.reference.id,
      videoObservation: { jobId: w.intent.jobId } };
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
    f.duringGet(async () => {
      const changed = Buffer.from(w.bytes); changed[changed.length - 1] ^= 1;
      await writeFile(mp4, changed);
    });
    assert((await f.execute(args)).page.error); assert.equal(f.gets.length, 1);
    await writeFile(mp4, w.bytes);
    f.duringGet(async () => {
      const s = structuredClone(w.sample); s.decoderSha256 = 'a'.repeat(64);
      await writeFile(path, JSON.stringify(s));
    });
    assert((await f.execute(args)).page.error); assert.equal(f.gets.length, 2);
    await writeFile(path, original);
    f.duringGet(async () => {}); assert.equal((await f.execute(args)).page.error, undefined);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
  } finally { await f.close(); }
});
