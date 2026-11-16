import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { modelImageToolPayload } from '../apps/agent/model-image-tools.ts';
import { directImageReadResult, readArchivedDirectImage } from '../apps/agent/direct-image-read.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { referenceWindowIntentSchema } from '../apps/agent/reference-window-contract.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';

const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const digest = (v: unknown) => sha(JSON.stringify(v));
const binary = await detectFfmpeg();
const options = { skip: !binary, timeout: 30000 };
async function fixture() {
  const root = await mkdtemp('/tmp/lm-reference-pixel-boundaries-');
  const store = new Store(join(root, 'local.sqlite')), owner = randomUUID(), project = randomUUID();
  const original = Buffer.from('saved source, no video decoding during reads');
  const width = 64, height = 40, data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = i % 4 === 3 ? 255 : i * 37 % 256;
  const jpeg = execFileSync(binary!.path, ['-nostdin', '-v', 'error', '-i', 'pipe:0',
    '-frames:v', '1', '-threads', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
  { input: encodePng({ width, height, data }), maxBuffer: 1024 * 1024 });
  const reference: ReferenceMedia = { id: randomUUID(), projectId: project, name: 'Original',
    mime: 'video/mp4', bytes: original.length, sha256: sha(original), status: 'ready',
    createdAt: new Date().toISOString(), width: 640, height: 400, durationSeconds: 30,
    frames: [{ id: 'frame-0', seconds: .041667, sha256: sha(jpeg), bytes: jpeg.length }],
    audios: [], analyses: [] };
  const folder = join(root, 'reference-media', sha(owner), reference.id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'original'), original); await writeFile(join(folder, 'frame-0.jpg'), jpeg);
  store.put('reference-media', owner, { ...reference, ownerId: owner });
  const apiUrl = 'http://127.0.0.1:12345', sessionId = randomUUID();
  const window = { startSeconds: 12, durationSeconds: .6, frameCount: 3,
    crop: { x: 100, y: 20, width: 200, height: 300 }, focus: '' };
  const id = digest([owner, apiUrl, project, sessionId, reference.id, reference.sha256, window]);
  const intent = { id, ownerId: owner, projectId: project, sessionId, runId: randomUUID(),
    referenceId: reference.id, sourceVersion: reference.sha256, requestId: 'reference-window:' + id,
    purpose: 'vision', sample: { pipelineVersion: 'attachment-video-visible-v1',
      sourceSha256: reference.sha256, decoderSha256: sha('saved decoder'),
      width: 640, height: 400, durationSeconds: 30, samplesOnly: true, audioAnalyzed: false, window,
      frames: [0, 1, 2].map(i => ({ seconds: 12 + i / 4 + 1 / 24, requestedSeconds: 12 + i / 4,
        sha256: sha(jpeg), bytes: jpeg.length })) } };
  store.put('reference-window-observation-intent', owner, intent);
  const windowFolder = join(folder, 'motion-windows', id);
  await mkdir(windowFolder, { recursive: true });
  await writeFile(join(windowFolder, 'video-sample.json'), JSON.stringify(intent.sample));
  for (let i = 0; i < 3; i++) await writeFile(join(windowFolder, 'frame-' + i + '.jpg'), jpeg);
  let accessCalls = 0, pixelReads = 0, samples = 0, capable = true, revoked = false;
  let normalizeHook: () => Promise<void> = async () => {};
  const service = Object.assign(Object.create(ReferenceMediaService.prototype), {
    store, dataDir: root, apiUrl, closing: false, binary: undefined,
    projects: { requireAccess: async (p: string, actor: string) => {
      assert.equal(p, project); assert.equal(actor, owner); accessCalls++;
      if (revoked) throw Error('access revoked');
    } },
    cloud: () => assert.fail('No backend calls'), executor: { execute: () => assert.fail('No reference decoder') },
  }) as ReferenceMediaService;
  const read = service.framePixels.bind(service);
  service.framePixels = (...args) => { pixelReads++; return read(...args); };
  const selected = new Set([reference.id]), scope = { ownerId: owner, projectId: project,
    sessionId: randomUUID(), runId: randomUUID() };
  const tools = createPerceptionTools({ references: service, playtests: {} as any, owner, project,
    referenceProject: project, session: scope.sessionId, run: scope.runId, token: 'no-provider',
    allowed: ['inspect_reference_frame'], runs: new Set(), referenceIds: selected,
    canReadPixels: () => capable, samplePixels: async bytes => {
      samples++; await normalizeHook();
      return { bytes, sample: { pipelineVersion: 'attachment-visible-v2', sourceSha256: sha(bytes),
        sampleSha256: sha(bytes), width, height, mime: 'image/jpeg', bytes: bytes.length,
        firstFrameOnly: true, decoderSha256: sha('local image normalizer') } } as any;
    } });
  const tool = tools[0], selector = { referenceId: reference.id, frameId: 'frame-1', windowIntentId: id };
  return { root, store, owner, project, folder, windowFolder, jpeg, original, reference, intent, selector,
    service, selected, scope, tool, read: (a = selector) => tool.execute(randomUUID(), a),
    counts: () => ({ accessCalls, pixelReads, samples }),
    capability: (value: boolean) => { capable = value; },
    hook: (fn: typeof normalizeHook) => { normalizeHook = fn; },
    revoke: () => { revoked = true; },
    close: async () => { store.close(); await rm(root, { recursive: true, force: true }); } };
}
const errorText = (r: any) => r.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');
test('exact saved no-job window pixels and overview keep separate coordinates, time evidence and hashes', options, async () => {
  const f = await fixture();
  try {
    const before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
    for (const a of [f.selector, { referenceId: f.reference.id, frameId: 'frame-0' }]) {
      const r = await f.tool.execute(randomUUID(), a), d = readArchivedDirectImage('inspect_reference_frame', a, r);
      assert(d, errorText(r)); assert.equal(d.image.data, f.jpeg.toString('base64'));
      const source = d.receipt.source;
      assert.equal(source.kind, 'reference-frame');
      assert.deepEqual(source.sourceDimensions, { width: 640, height: 400 });
      assert.deepEqual(source.savedDimensions, { width: 64, height: 40 });
      assert.equal(source.sourceSha256, sha(f.original));
      assert.equal(source.pixelsSha256, sha(f.jpeg));
      if ('windowIntentId' in a) {
        assert(source.window); assert.equal(source.requestedSeconds, 12.25);
        assert.equal(source.seconds, 12.25 + 1 / 24);
        assert.equal(source.window.sampleSha256, digest(referenceWindowIntentSchema.parse(f.intent).sample));
        assert.deepEqual(source.window.crop, f.intent.sample.window.crop);
      } else { assert.equal(source.window, null); assert.equal(source.requestedSeconds, null); }
      assert.equal(d.receipt.perceptionSubmitted, false); assert.equal(d.receipt.understanding, 'not-verified');
    }
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
    assert.equal(f.counts().samples, 2); assert.equal(f.counts().pixelReads, 4);
  } finally { await f.close(); }
});
test('text model projection removes only the exact builtin and stale calls cannot read saved inputs', options, async () => {
  const f = await fixture();
  try {
    const declaration = { type: 'function', function: {
      name: f.tool.name, description: f.tool.description, parameters: f.tool.parameters } };
    const original = { tools: [declaration], messages: [] };
    assert.equal(modelImageToolPayload(original, { provider: 'lightmao:ark', input: ['image', 'text'] }), original);
    const text = modelImageToolPayload(original, { provider: 'lightmao:ark', input: ['text'] });
    assert.equal(text.tools.length, 0); assert.equal(original.tools.length, 1);
    assert.equal(modelImageToolPayload(text, { provider: 'lightmao:ark', input: ['text'] }), text);
    for (const change of [{ name: 'plugin_reference' }, { description: 'custom' }]) {
      const custom = { tools: [{ ...declaration, function: { ...declaration.function, ...change } }] };
      assert.equal(modelImageToolPayload(custom, { provider: 'lightmao:ark', input: ['text'] }), custom);
    }
    f.capability(false);
    assert.match(errorText(await f.read()), /未声明图像输入/);
    assert.equal(f.counts().pixelReads, 0); assert.equal(f.counts().samples, 0);
  } finally { await f.close(); }
});
test('reject missing selection, arbitrary paths/seeks/crops, continuous IDs and wrong project before delivery', options, async () => {
  const f = await fixture();
  try {
    for (const a of [
      { ...f.selector, frameId: '../original' }, { ...f.selector, frameId: 'frame-01' },
      { ...f.selector, frameId: 'reference-video' }, { ...f.selector, seconds: 12.25 },
      { ...f.selector, crop: { x: 0, y: 0, width: 1, height: 1 } }, { ...f.selector, path: 'original' },
      { ...f.selector, windowIntentId: sha('continuous-video') }, { ...f.selector, referenceId: randomUUID() },
    ]) {
      const r = await f.tool.execute(randomUUID(), a);
      assert(r.details.failed, errorText(r)); assert(!r.content.some(p => p.type === 'image'));
    }
    assert.equal(f.counts().samples, 0);
    f.store.put('reference-media', f.owner, { ...f.reference, ownerId: f.owner, projectId: randomUUID() });
    assert.match(errorText(await f.read()), /项目/);
    f.selected.clear(); const previous = f.counts().pixelReads;
    assert.match(errorText(await f.read()), /明确选定/); assert.equal(f.counts().pixelReads, previous);
  } finally { await f.close(); }
});
for (const mutation of ['source', 'image', 'manifest', 'intent', 'metadata', 'capability', 'selection', 'access', 'normalizer'] as const)
  test('changing ' + mutation + ' during local normalization fails closed', options, async () => {
    const f = await fixture();
    try {
      f.hook(async () => {
        if (mutation === 'source') await writeFile(join(f.folder, 'original'), Buffer.from('changed'));
        if (mutation === 'image') await writeFile(join(f.windowFolder, 'frame-1.jpg'), Buffer.from('changed'));
        if (mutation === 'manifest') await writeFile(join(f.windowFolder, 'video-sample.json'), JSON.stringify({
          ...f.intent.sample, decoderSha256: sha('changed decoder') }));
        if (mutation === 'intent') f.store.put('reference-window-observation-intent', f.owner, { ...f.intent, runId: randomUUID() });
        if (mutation === 'metadata') f.store.put('reference-media', f.owner, { ...f.reference, name: 'changed', ownerId: f.owner });
        if (mutation === 'capability') f.capability(false);
        if (mutation === 'selection') f.selected.clear();
        if (mutation === 'access') f.revoke();
        if (mutation === 'normalizer') throw Error('local JPEG normalizer unavailable');
      });
      const r = await f.read(); assert(r.details.failed, errorText(r)); assert(!r.content.some(p => p.type === 'image'));
      assert.equal(f.counts().samples, 1, 'mutation must happen after an authenticated successful saved read');
    } finally { await f.close(); }
  });
test('only exact builtin selectors replay authenticated archived JPEGs; full receipt survives normalization', options, async () => {
  const f = await fixture();
  try {
    const r = await f.read(), direct = readArchivedDirectImage(f.tool.name, f.selector, r);
    assert(direct, errorText(r));
    for (const [name, a] of [['plugin_pixels', f.selector], [f.tool.name, { ...f.selector, frameId: 'frame-0' }],
      [f.tool.name, { ...f.selector, crop: {} }], [f.tool.name, { referenceId: f.reference.id, frameId: 'frame-1' }]] as const)
      assert.equal(readArchivedDirectImage(name, a, r), undefined);
    const broken = structuredClone(r); broken.content.find(p => p.type === 'image')!.data = f.jpeg.subarray(1).toString('base64');
    assert.equal(readArchivedDirectImage(f.tool.name, f.selector, broken), undefined);
    const archive = new ToolContextArchive(f.store);
    const messages: any = [{ role: 'assistant', content: [{ type: 'toolCall', id: 'read-1',
      name: f.tool.name, arguments: f.selector }] }, { role: 'toolResult', toolCallId: 'read-1',
      toolName: f.tool.name, content: r.content, details: r.details, timestamp: Date.now() }];
    const normalized: any = archive.normalize(messages, f.scope, new Set([f.scope.runId]));
    assert.equal(normalized[1].content.find((p: any) => p.type === 'image').data, direct.image.data);
    assert.deepEqual(normalized[1].details.directImageRead, direct.receipt);
    const bad = structuredClone(direct.receipt.sample); bad.sourceSha256 = sha('different');
    assert.throws(() => directImageReadResult(direct.receipt.source, bad, f.jpeg));
  } finally { await f.close(); }
});
