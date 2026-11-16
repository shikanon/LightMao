import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { listExportedReferenceFrames, listExportedReferenceFramePage } from '../apps/agent/reference-frame-tools.ts';
import { referenceFramePageContext } from '../apps/agent/reference-frame-page.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import type { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';

const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'lm-reference-frame-page-boundaries-'));
  const store = new Store(join(root, 'local.sqlite'));
  const owner = randomUUID(), project = randomUUID(), referenceId = randomUUID(), sha = 'a'.repeat(64);
  const reference = { id: referenceId, projectId: project, status: 'ready', sha256: sha,
    frames: [{ id: 'frame-0', sha256: 'b'.repeat(64), seconds: 0 }] };
  store.put('reference-media', owner, reference);
  const grants: any[] = [];
  function grant(index: number) {
    const manifest = { version: 'reference-frame-png-v1', referenceId, sourceSha256: sha,
      frameId: 'frame-0', frameSha256: 'b'.repeat(64), seconds: 0,
      sourceFrameDimensions: { width: 96, height: 64 }, crop: { x: index, y: 0, width: 32, height: 32 },
      outputSha256: digest(index), outputBytes: 128, width: 32, height: 32, ffmpegSha256: 'c'.repeat(64) };
    const g = { id: randomUUID(), ownerId: owner, projectId: project, sessionId: randomUUID(), runId: randomUUID(),
      scope: 'model-reference-only', manifest, manifestSha256: digest(manifest), createdAt: new Date().toISOString() };
    store.put('reference-derived-asset-grant', owner, g); grants.push(g); return g;
  }
  for (let i = 0; i < 23; i++) grant(i);
  const selected = new Set([referenceId]);
  const page = (offset = 0, inventorySha256?: string, limit = 16) =>
    listExportedReferenceFramePage(store, owner, project, selected, referenceId, { offset, limit, inventorySha256 });
  return { store, owner, project, referenceId, reference, grants, selected, page, grant,
    close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}

test('valid selected grants are counted before slicing; damaged and foreign metadata cannot hide older originals', async () => {
  const f = await fixture();
  try {
    const original = f.page();
    const latest = f.grants.at(-1);
    f.store.put('reference-derived-asset-grant', f.owner, { ...latest, id: randomUUID(), manifestSha256: 'd'.repeat(64) });
    f.store.put('reference-derived-asset-grant', f.owner, { ...latest, id: randomUUID(),
      manifest: { ...latest.manifest, sourceSha256: 'e'.repeat(64) },
      manifestSha256: digest({ ...latest.manifest, sourceSha256: 'e'.repeat(64) }) });
    f.store.put('reference-derived-asset-grant', f.owner, { ...latest, id: randomUUID(), ownerId: randomUUID() });
    f.store.put('reference-derived-asset-grant', f.owner, { ...latest, id: randomUUID(), projectId: randomUUID() });
    const malformed = { ...latest.manifest, width: 0 };
    f.store.put('reference-derived-asset-grant', f.owner, { ...latest, id: randomUUID(),
      manifest: malformed, manifestSha256: digest(malformed) });
    assert.deepEqual(f.page(), original);
    const second = f.page(16, original.inventorySha256);
    assert.equal(second.nextOffset, null); assert.equal(second.total, 23);
    assert.deepEqual([...original.frames, ...second.frames].map(r => r.assetId), f.grants.map(g => g.id).reverse());
    assert.equal(listExportedReferenceFrames(f.store, f.owner, f.project, f.selected).frames.length <= 8, true);
    assert.equal(listExportedReferenceFramePage(f.store, randomUUID(), f.project, f.selected, f.referenceId, {}).total, 0);
    assert.equal(listExportedReferenceFramePage(f.store, f.owner, randomUUID(), f.selected, f.referenceId, {}).total, 0);
    assert.equal(listExportedReferenceFramePage(f.store, f.owner, f.project, new Set(), undefined, {}).total, 0);
    assert.throws(() => listExportedReferenceFramePage(f.store, f.owner, f.project, new Set(), f.referenceId, {}));
  } finally { await f.close(); }
});

test('continuations reject missing identity, new exports, source withdrawal and changes to an existing same-count crop', async () => {
  const f = await fixture();
  try {
    const original = f.page();
    assert.throws(() => f.page(1), /inventory/);
    assert.throws(() => f.page(1, 'f'.repeat(64)), /inventory/);
    assert.throws(() => f.page(24, original.inventorySha256), /offset/);
    const g = f.grants[0], m = { ...g.manifest, crop: { ...g.manifest.crop, y: 1 } };
    f.store.put('reference-derived-asset-grant', f.owner, { ...g, manifest: m, manifestSha256: digest(m) });
    assert.equal(f.page().total, original.total);
    assert.throws(() => f.page(1, original.inventorySha256), /inventory/);
    const changed = f.page(); f.grant(30);
    assert.throws(() => f.page(1, changed.inventorySha256), /inventory/);
    const newer = f.page();
    f.store.put('reference-media', f.owner, { ...f.reference, sha256: 'e'.repeat(64) });
    assert.equal(f.page().total, 0);
    assert.throws(() => f.page(1, newer.inventorySha256), /inventory/);
  } finally { await f.close(); }
});

test('bounded Main context advances only through complete displayed rows and preserves original page archives', async () => {
  const f = await fixture();
  try {
    let cursor = 0, identity = '', pages = 0, omitted = 0; const all: any[] = [];
    do {
      const p = f.page(cursor, identity || undefined); identity ||= p.inventorySha256;
      const before = JSON.stringify(p), compact = summarizeToolOutput('list_references', before, false, 1300);
      assert(compact.length <= 1300); const c = JSON.parse(compact);
      assert(c.frames.length > 0); omitted += c.contextOmittedRows;
      assert.deepEqual(c.frames, p.frames.slice(0, c.frames.length));
      assert.equal(c.nextOffset, p.offset + c.frames.length < p.total ? p.offset + c.frames.length : null);
      assert.equal(c.inventorySha256, identity); assert.equal(c.acceptance, false);
      assert.equal(JSON.stringify(p), before); all.push(...c.frames); cursor = c.nextOffset;
      assert(++pages <= 23);
    } while (cursor !== null);
    assert(omitted > 0); assert.equal(all.length, 23);
    assert.deepEqual(all.map((v, i) => v.index === i), Array(23).fill(true));
    const p = f.page(), tiny = JSON.parse(referenceFramePageContext('list_references', p, 500)!);
    assert.equal(tiny.frames.length, 0); assert.equal(tiny.nextOffset, 0); assert.equal(tiny.acceptance, false);
    assert.equal(referenceFramePageContext('other_tool', p, 1300), undefined);
    assert.equal(referenceFramePageContext('list_references', { ...p, nextOffset: null }, 1300), undefined);
  } finally { await f.close(); }
});

test('inventory identity is isolated from existing video, audio and default reference views', async () => {
  const f = await fixture();
  try {
    let reads = 0;
    const tool = createPerceptionTools({
      references: {} as ReferenceMediaService, playtests: {} as PlaytestService,
      owner: f.owner, project: f.project, session: randomUUID(), run: randomUUID(), token: 'unpaid',
      allowed: ['list_references'], runs: new Set(), referenceIds: f.selected,
      exportedReferenceFrames: (_id, p) => { reads++; return f.page(p?.offset, p?.inventorySha256, p?.limit); },
    })[0];
    for (const view of [undefined, 'audio_timeline', 'audio_fidelity', 'video_observation']) {
      const r = await tool.execute('wrong-view', { view, inventorySha256: 'a'.repeat(64) });
      assert.equal(r.details?.failed, true);
    }
    const first = await tool.execute('first', { view: 'exported_frames', referenceId: f.referenceId });
    const p = JSON.parse((first.content[0] as any).text); assert.equal(p.frames.length, 16);
    const next = await tool.execute('next', { view: 'exported_frames', referenceId: f.referenceId,
      offset: 16, inventorySha256: p.inventorySha256 });
    assert.equal(JSON.parse((next.content[0] as any).text).frames.length, 7); assert.equal(reads, 2);
    assert(tool.description.includes('inventorySha256'));
  } finally { await f.close(); }
});
