import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { referenceStillFrameInventory, referenceStillFramePage } from '../apps/agent/reference-still-window-page.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
async function fixture() {
  const root = await mkdtemp('/tmp/lm-still-frame-boundaries-');
  const store = new Store(join(root, 'local.sqlite'));
  const owner = randomUUID(), project = randomUUID(), source = Buffer.from('local saved original bytes');
  const reference: ReferenceMedia = { id: randomUUID(), projectId: project, name: 'Original', mime: 'video/mp4',
    bytes: source.length, sha256: sha(source), status: 'ready', createdAt: new Date().toISOString(),
    width: 160, height: 96, durationSeconds: 30, frames: [], audios: [], analyses: [] };
  store.put('reference-media', owner, { ...reference, ownerId: owner });
  const folder = join(root, 'reference-media', sha(owner), reference.id);
  await mkdir(folder, { recursive: true }); await writeFile(join(folder, 'original'), source);
  const intents: any[] = [], images = new Map<string, Buffer>(); let accessCalls = 0;
  async function window(n: number, job = true) {
    const id = sha('saved still window ' + n), frames = Array.from({ length: 3 }, (_, i) => {
      const bytes = Buffer.from('saved pixels ' + n + ' ' + i); images.set(id + '/' + i, bytes);
      return { seconds: n + i / 4 + 1 / 24, requestedSeconds: n + i / 4, sha256: sha(bytes), bytes: bytes.length };
    });
    const intent = { id, ownerId: owner, projectId: project, sessionId: randomUUID(), runId: randomUUID(),
      referenceId: reference.id, sourceVersion: reference.sha256, requestId: 'reference-window:' + id,
      purpose: 'vision', ...(job ? { jobId: randomUUID() } : {}),
      sample: { pipelineVersion: 'attachment-video-visible-v1', sourceSha256: reference.sha256,
        decoderSha256: sha('saved decoder'), durationSeconds: 30, width: 160, height: 96,
        samplesOnly: true, audioAnalyzed: false, window: { startSeconds: n, durationSeconds: .7, frameCount: 3 },
        frames } };
    store.put('reference-window-observation-intent', owner, intent); intents.push(intent);
    await mkdir(join(folder, 'motion-windows', id), { recursive: true });
    for (let i = 0; i < frames.length; i++)
      await writeFile(join(folder, 'motion-windows', id, 'frame-' + i + '.jpg'), images.get(id + '/' + i)!);
    return intent;
  }
  for (let i = 0; i < 8; i++) await window(i, i !== 0);
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: root, closing: false,
    projects: { requireAccess: async (p: string, actor: string) => {
      assert.equal(p, project); assert.equal(actor, owner); accessCalls++;
    } },
    executor: { execute: () => assert.fail('Discovery must not decode') },
    cloud: () => assert.fail('Discovery must not call provider or backend'),
  }) as ReferenceMediaService;
  const selected = new Set([reference.id]);
  const tool = createPerceptionTools({ references: service, playtests: {} as any, owner, project,
    session: randomUUID(), run: randomUUID(), token: 'unused', allowed: ['list_references'], runs: new Set(), referenceIds: selected })
    .find(t => t.name === 'list_references')!;
  const execute = async (args: any) => JSON.parse((await tool.execute('read', args)).content
    .filter(c => c.type === 'text').map(c => c.text).join(''));
  return { root, store, owner, project, reference, folder, service, intents, window, selected, execute,
    accessCalls: () => accessCalls, close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}

test('Main discovers all saved still namespaces, including no-job frames, without old archives or new effects', async () => {
  const f = await fixture();
  try {
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
    const first = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
    assert.equal(first.error, undefined, first.error);
    assert.equal(first.protocol, 'lightmao-reference-still-frame-page-v1');
    assert.equal(first.frames.length, 16); assert.equal(first.total, 24); assert.equal(first.nextOffset, 16);
    const last = await f.execute({ view: 'still_frames', referenceId: f.reference.id,
      offset: first.nextOffset, inventorySha256: first.inventorySha256 });
    assert.equal(last.frames.length, 8); assert.equal(last.nextOffset, null);
    const frames = [...first.frames, ...last.frames];
    assert.equal(new Set(frames.map(r => r.frameSelection.windowIntentId + '/' + r.frameSelection.frameId)).size, 24);
    assert.equal(frames[0].observationRead, undefined);
    assert.equal(frames[3].observationRead.parameters.stillObservation.jobId, f.intents[1].jobId);
    assert.equal(frames[1].seconds, f.intents[0].sample.frames[1].seconds);
    assert.equal(frames[1].requestedSeconds, .25); assert.equal(first.acceptance, false);
    assert(f.accessCalls() > 0);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
  } finally { await f.close(); }
});

test('still page context retains complete selectors and continues from displayed rows only', async () => {
  const f = await fixture();
  try {
    const rows = referenceStillFrameInventory(f.store, f.owner, f.reference);
    assert.equal(rows.length, 24);
    const all: any[] = []; let cursor = 0, identity = '', omitted = 0;
    do {
      const page = referenceStillFramePage(f.reference, rows, { offset: cursor, inventorySha256: identity || undefined });
      identity ||= page.inventorySha256;
      const original = JSON.stringify(page), summary = summarizeToolOutput('list_references', original, false, 1800);
      assert(summary.length <= 1800);
      const compact = JSON.parse(summary); assert(compact.frames.length > 0);
      assert.deepEqual(compact.frames, page.frames.slice(0, compact.frames.length));
      omitted += compact.contextOmittedRows; all.push(...compact.frames);
      assert.equal(compact.nextOffset, all.length < rows.length ? all.length : null);
      assert.equal(JSON.stringify(page), original); cursor = compact.nextOffset;
    } while (cursor !== null);
    assert.equal(all.length, 24); assert(omitted > 0);
    const page = referenceStillFramePage(f.reference, rows, {});
    const none = JSON.parse(summarizeToolOutput('list_references', JSON.stringify(page), false, 650));
    assert.equal(none.frames.length, 0); assert.equal(none.nextOffset, 0);
  } finally { await f.close(); }
});

test('wrong source/project/owner/namespace and corrupt rows do not conceal older saved frames', async () => {
  const f = await fixture();
  try {
    const first = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
    assert.equal(first.error, undefined, first.error);
    const original = f.intents[7];
    for (const change of [
      { ownerId: randomUUID() }, { projectId: randomUUID() }, { referenceId: randomUUID() },
      { sourceVersion: sha('stale') }, { purpose: 'audio' },
      { sample: { ...original.sample, width: 0 } },
    ]) {
      const id = digest(change);
      f.store.put('reference-window-observation-intent', f.owner, {
        ...original, ...change, id, requestId: 'reference-window:' + id,
      });
    }
    assert.equal(referenceStillFrameInventory(f.store, f.owner, f.reference).length, 24);
    f.store.put('video-observation-intent', f.owner, { ...original, id: sha('continuous clip') });
    const unchanged = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
    assert.deepEqual(unchanged, first);
    const path = join(f.folder, 'motion-windows', original.id, 'frame-1.jpg');
    const image = await readFile(path); await writeFile(path, 'changed');
    const changed = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
    assert.equal(changed.total, 23); assert.notEqual(changed.inventorySha256, first.inventorySha256);
    assert(changed.frames.some((r: any) => r.frameSelection.windowIntentId === f.intents[0].id));
    const rejected = await f.execute({ view: 'still_frames', referenceId: f.reference.id,
      offset: first.nextOffset, inventorySha256: first.inventorySha256 });
    assert.match(rejected.error, /inventory/); await writeFile(path, image);
    assert.deepEqual(await f.execute({ view: 'still_frames', referenceId: f.reference.id }), first);
  } finally { await f.close(); }
});

test('same-count crop or requested-time changes invalidate a cursor; mutation during reading is refused', async () => {
  const f = await fixture();
  try {
    const first = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
    const original = f.intents[0];
    for (const sample of [
      { ...original.sample, window: { ...original.sample.window, crop: { x: 1, y: 1, width: 80, height: 64 } } },
      { ...original.sample, frames: original.sample.frames.map((row: any, i: number) =>
        i === 1 ? { ...row, requestedSeconds: row.requestedSeconds + .001 } : row) },
    ]) {
      f.store.put('reference-window-observation-intent', f.owner, { ...original, sample });
      const changed = await f.execute({ view: 'still_frames', referenceId: f.reference.id });
      assert.equal(changed.total, first.total); assert.notEqual(changed.inventorySha256, first.inventorySha256);
      assert.match((await f.execute({ view: 'still_frames', referenceId: f.reference.id,
        offset: 1, inventorySha256: first.inventorySha256 })).error, /inventory/);
    }
    f.store.put('reference-window-observation-intent', f.owner, original);
    const read = f.service.selectedFrameBytes.bind(f.service); let once = true;
    f.service.selectedFrameBytes = async (...args) => {
      const b = await read(...args);
      if (once) {
        once = false; f.store.put('reference-window-observation-intent', f.owner, {
          ...original, jobId: randomUUID(),
        });
      } return b;
    };
    assert.match((await f.execute({ view: 'still_frames', referenceId: f.reference.id })).error, /读取中变化/);
  } finally { await f.close(); }
});

test('still discovery requires explicit current selection and refuses changed original before reads', async () => {
  const f = await fixture();
  try {
    for (const args of [
      { view: 'still_frames' }, { view: 'still_frames', referenceId: randomUUID() },
      { view: 'still_frames', referenceId: f.reference.id, timelineView: 'frames' },
      { view: 'still_frames', referenceId: f.reference.id, audioObservation: { jobId: randomUUID(), observationIndex: 0 } },
      { view: 'still_frames', referenceId: f.reference.id, videoObservation: { jobId: randomUUID(), observationIndex: 0 } },
      { view: 'still_frames', referenceId: f.reference.id, offset: 1 },
    ]) assert((await f.execute(args)).error);
    const path = join(f.folder, 'original'), original = await readFile(path);
    await writeFile(path, 'changed original');
    assert.match((await f.execute({ view: 'still_frames', referenceId: f.reference.id })).error, /原片|源文件|原始/);
    await writeFile(path, original);
    f.selected.clear(); assert((await f.execute({ view: 'still_frames', referenceId: f.reference.id })).error);
  } finally { await f.close(); }
});
