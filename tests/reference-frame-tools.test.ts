import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createApi } from '../apps/api/server.ts';
import type { ObjectStorage } from '../apps/api/object-storage.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import {
  createReferenceFrameTools,
  isReferenceDerivedAsset,
  listExportedReferenceFrames,
  readNativeReferenceCrop,
  readReferenceForegroundAnchor,
  readReferenceFrameOrigin,
} from '../apps/agent/reference-frame-tools.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import type { PlaytestService } from '../apps/agent/playtests.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import { Store } from '../packages/shared/store.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { TraceService } from '../apps/agent/trace.ts';

class FixtureStorage implements ObjectStorage {
  readonly driver = 'oss';
  objects = new Map<string, Buffer>();
  writes = 0;
  uncertain: 'none' | 'committed' | 'missing' = 'none';
  async put(key: string, bytes: Buffer) {
    this.writes++;
    if (this.uncertain !== 'missing') this.objects.set(key, Buffer.from(bytes));
    if (this.uncertain !== 'none') throw Error('fixture storage outcome unknown');
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) throw Object.assign(Error('missing'), { code: 'NoSuchKey', status: 404 });
    return bytes;
  }
  async stream(key: string) {
    return Readable.from(await this.get(key));
  }
  async remove(key: string) {
    this.objects.delete(key);
  }
}
const unpack = (value: any) => JSON.parse(value.content.find((c: any) => c.type === 'text').text);

test('continuous clip selectors stay unexportable and return the valid saved-still route before any effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-clip-frame-guidance-'));
  const store = new Store(join(root, 'local.sqlite'));
  try {
    const owner = randomUUID(), project = randomUUID(), referenceId = randomUUID(), jobId = randomUUID();
    const sourceVersion = 'a'.repeat(64);
    const reference = { id: referenceId, projectId: project, status: 'ready', sha256: sourceVersion };
    const job = { id: jobId, projectId: project, purpose: 'vision', sourceVersion,
      requestId: 'video-observation:' + 'b'.repeat(64),
      inputManifest: [{ id: 'reference-video', kind: 'video', sha256: 'c'.repeat(64),
        bytes: 1000, seconds: 8, durationSeconds: 6 }] };
    let perceptionReads = 0, effects = 0;
    const original = JSON.stringify({ reference, job });
    const forbidden = () => { effects++; throw Error('unexpected export effect'); };
    const references = {
      get: () => reference,
      perception: async () => { perceptionReads++; return job; },
      selectedFrame: forbidden, verifyFrameSource: forbidden,
      exportFramePng: forbidden, exportNativeFramePng: forbidden,
    } as unknown as ReferenceMediaService;
    const tools = createReferenceFrameTools({
      references, store, executor: { run: forbidden } as unknown as IsolatedExecutor,
      apiUrl: 'http://127.0.0.1:9', owner, project, session: randomUUID(),
      run: randomUUID(), root, token: 'fixture', referenceIds: new Set([referenceId]),
    });
    for (const name of ['export_reference_frame', 'import_reference_frame']) {
      const tool = tools.find(t => t.name === name)!;
      const result = await tool.execute('clip-selector', {
        referenceId, observation: { jobId, evidenceId: 'reference-video' }, resolution: 'native',
        ...(name === 'import_reference_frame' ? { path: 'public/clip.png' } : {}),
      });
      assert.equal((result.details as any).failed, true);
      assert.equal(effects, 0);
      assert.equal(store.list('reference-frame-export-intent', owner).length, 0);
      assert.equal(store.list('reference-derived-asset-grant', owner).length, 0);
      assert.equal(JSON.stringify({ reference, job }), original);
      assert.match(unpack(result).error, /reference-video/);
      assert.match(unpack(result).error, /analyze_reference.*window/);
      assert(tool.description.includes('reference-video'));
    }
    assert.equal(perceptionReads, 2, 'read known jobs only; never submit another observation');
    await assert.rejects(access(join(root, 'public/clip.png')), { code: 'ENOENT' });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'real reference PNG/crop exports preserve pixels and source evidence, enforce selection, and reconcile unknown upload without resubmission',
  { skip: process.platform !== 'darwin', timeout: 60000 },
  async (t) => {
    const binary = await detectFfmpeg();
    if (!binary) {
      t.skip('FFmpeg unavailable');
      return;
    }
    const root = await mkdtemp(join(tmpdir(), 'lm-reference-frame-tools-')),
      store = new Store(join(root, 'local.sqlite')),
      executor = new IsolatedExecutor(join(root, 'runtime')),
      storage = new FixtureStorage();
    await executor.ready();
    const api = await createApi({ dataDir: root, demo: true, objectStorage: storage });
    let uploads = 0;
    api.app.addHook('onRequest', async (req) => {
      if (req.method === 'POST' && req.url === '/api/assets') uploads++;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = api.app.listeningOrigin,
      login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json(),
      owner = login.user.id,
      project = randomUUID(),
      session = randomUUID(),
      run = randomUUID();
    const deviceResponse = await api.app.inject({
      method: 'POST',
      url: '/api/auth/device',
      headers: { authorization: 'Bearer ' + login.token },
      payload: { deviceId: randomUUID(), label: 'Reference frame desktop fixture' },
    });
    assert.equal(deviceResponse.statusCode, 200);
    const device = deviceResponse.json<{ token: string }>();
    const bob = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Reference Bob',
          email: 'reference-bob@example.test',
          password: 'Reference-fixture-pass-2026',
        },
      })
    ).json();
    const bobDevice = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/device',
        headers: { authorization: 'Bearer ' + bob.token },
        payload: { deviceId: randomUUID(), label: 'Other desktop fixture' },
      })
    ).json<{ token: string }>();
    const references = new ReferenceMediaService(
      store,
      root,
      { requireAccess: async () => {} } as unknown as ProjectService,
      executor,
      apiUrl,
      {} as TraceService,
      binary.path,
    );
    try {
      await runMediaProcess(executor, binary, root, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=160x96:r=8:d=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'source.mp4',
      ]);
      const original = await readFile(join(root, 'source.mp4'));
      const uploaded = await references.upload(
        owner,
        project,
        'source.mp4',
        'video/mp4',
        (async function* () {
          yield original;
        })(),
      );
      const reference = await references.wait(owner, uploaded.id);
      assert.equal(reference.status, 'ready', reference.error);
      const frame = reference.frames[0],
        referenceIds = new Set([reference.id]);
      const options = {
        references,
        store,
        executor,
        apiUrl,
        owner,
        project,
        session,
        run,
        token: device.token,
        referenceIds,
      };
      const tool = createReferenceFrameTools(options)[0],
        input = { referenceId: reference.id, frameId: frame.id };
      assert(
        !createReferenceFrameTools(options).some((t) => t.name === 'import_reference_frame'),
        'reference-only and child factories do not acquire project write tools',
      );
      const projectRoot = join(root, 'project');
      await mkdir(projectRoot);
      const importer = createReferenceFrameTools({ ...options, root: projectRoot }).find(
        (t) => t.name === 'import_reference_frame',
      )!;
      const originalImport = unpack(
        await importer.execute('original-native', { ...input, path: 'assets/original.png' }),
      );
      assert.equal(originalImport.reference.kind, 'original-video-frame', originalImport.error);
      assert.equal(originalImport.reference.generated, false);
      assert.equal(originalImport.reference.resolution, 'native');
      assert.equal(originalImport.reference.sourceSha256, reference.sha256);
      const originalBytes = await readFile(join(projectRoot, 'assets/original.png'));
      assert.equal(createHash('sha256').update(originalBytes).digest('hex'), originalImport.sha256);
      assert.equal(decodePng(originalBytes).width, 160);
      assert.equal(decodePng(originalBytes).height, 96);
      assert.equal(uploads, 0, 'local original-frame import neither uploads nor calls a model');
      const sameImport = unpack(
        await importer.execute('same-original', { ...input, path: 'assets/original.png' }),
      );
      assert.equal(sameImport.reused, true);
      await writeFile(join(projectRoot, 'existing.png'), 'preserve this existing file');
      await symlink(join(root, 'source.mp4'), join(projectRoot, 'linked.png'));
      for (const target of ['../escape.png', '.env', 'existing.png', 'linked.png']) {
        assert.equal(
          (await importer.execute('bad-target', { ...input, path: target })).details?.failed,
          true,
        );
      }
      assert.equal(
        await readFile(join(projectRoot, 'existing.png'), 'utf8'),
        'preserve this existing file',
      );
      for (const overrides of [
        { referenceIds: new Set<string>() },
        { owner: randomUUID() },
        { project: randomUUID() },
      ]) {
        const denied = createReferenceFrameTools({
          ...options,
          ...overrides,
          root: projectRoot,
        }).find((t) => t.name === 'import_reference_frame')!;
        assert.equal(
          (await denied.execute('scope-denied', { ...input, path: 'denied.png' })).details?.failed,
          true,
        );
      }
      await assert.rejects(access(join(projectRoot, 'denied.png')));
      const full = unpack(await tool.execute('full', input));
      assert.equal(full.status, 'completed', full.error);
      assert.equal(full.manifest.sourceSha256, createHash('sha256').update(original).digest('hex'));
      assert.equal(full.manifest.frameSha256, frame.sha256);
      assert.equal(full.manifest.seconds, frame.seconds);
      assert.equal(full.manifest.width, 480);
      assert.equal(full.manifest.height, 288);
      assert.equal(full.manifest.crop, null);
      const fullBytes = await storage.get(owner + '/' + full.asset.id),
        fullPixels = decodePng(fullBytes);
      assert.equal(
        createHash('sha256').update(fullBytes).digest('hex'),
        full.manifest.outputSha256,
      );
      assert.equal(
        isReferenceDerivedAsset(store, owner, project, referenceIds, full.asset.id),
        true,
      );
      assert.equal(
        isReferenceDerivedAsset(store, randomUUID(), project, referenceIds, full.asset.id),
        false,
      );
      assert.equal(
        isReferenceDerivedAsset(store, owner, randomUUID(), referenceIds, full.asset.id),
        false,
      );
      assert.equal(isReferenceDerivedAsset(store, owner, project, new Set(), full.asset.id), false);
      assert.equal(full.scope, 'model-reference-only');
      assert.equal(
        (
          await api.app.inject({
            url: '/api/assets/' + full.asset.id + '/download',
            headers: { authorization: 'Bearer ' + bobDevice.token },
          })
        ).statusCode,
        404,
      );
      const grant = store.get('reference-derived-asset-grant', full.asset.id, owner),
        priorUploads = uploads,
        priorWrites = storage.writes;
      const childTool = createReferenceFrameTools({ ...options, run: randomUUID() })[0];
      const repeated = await Promise.all([
        tool.execute('same1', input),
        childTool.execute('same2', input),
      ]);
      assert(repeated.every((result) => unpack(result).asset.id === full.asset.id));
      assert.equal(uploads, priorUploads);
      assert.equal(storage.writes, priorWrites);
      assert.deepEqual(
        store.get('reference-derived-asset-grant', full.asset.id, owner),
        grant,
        'provenance grant is immutable across reuse and sub-agent runs',
      );
      const crop = { x: 31, y: 17, width: 63, height: 47 };
      const cropped = unpack(await tool.execute('crop', { ...input, crop }));
      assert.equal(cropped.status, 'completed', cropped.error);
      assert.notEqual(cropped.asset.id, full.asset.id);
      assert.deepEqual(cropped.manifest.crop, crop);
      const listTool = createPerceptionTools({
        references,
        playtests: {} as PlaytestService,
        owner,
        project: randomUUID(),
        referenceProject: project,
        session: randomUUID(),
        run: randomUUID(),
        token: device.token,
        allowed: ['list_references'],
        runs: new Set(),
        referenceIds,
        exportedReferenceFrames: (referenceId) =>
          listExportedReferenceFrames(store, owner, project, referenceIds, referenceId),
      })[0];
      const result = await listTool.execute('child-list', {
        view: 'exported_frames',
        referenceId: input.referenceId,
      });
      const index = unpack(result);
      assert.deepEqual(
        index.frames.map((f: { assetId: string }) => f.assetId),
        [cropped.asset.id, full.asset.id],
      );
      assert.deepEqual(index.frames[0].crop, crop);
      assert.equal(index.frames[0].sha256, cropped.asset.sha256);
      assert.equal(index.frames[0].seconds, frame.seconds);
      const compact = JSON.parse(
        summarizeToolOutput('list_references', JSON.stringify(index), false, 500),
      );
      assert.equal(compact.omitted, 1);
      assert.deepEqual(compact.frames, [index.frames[0]]);
      assert.equal(
        listExportedReferenceFrames(store, owner, randomUUID(), referenceIds).frames.length,
        0,
      );
      assert.equal(listExportedReferenceFrames(store, owner, project, new Set()).frames.length, 0);
      assert.equal(
        listExportedReferenceFrames(store, randomUUID(), project, referenceIds).frames.length,
        0,
      );
      assert.equal(
        (
          await listTool.execute('outside-selection', {
            view: 'exported_frames',
            referenceId: randomUUID(),
          })
        ).details?.failed,
        true,
      );
      const cropPixels = decodePng(await storage.get(owner + '/' + cropped.asset.id));
      assert.equal(cropPixels.width, crop.width);
      assert.equal(cropPixels.height, crop.height);
      for (let y = 0; y < crop.height; y++)
        assert.deepEqual(
          cropPixels.data.subarray(y * crop.width * 4, (y + 1) * crop.width * 4),
          fullPixels.data.subarray(
            ((y + crop.y) * fullPixels.width + crop.x) * 4,
            ((y + crop.y) * fullPixels.width + crop.x + crop.width) * 4,
          ),
        );
      const beforeDenied = uploads;
      for (const denied of [
        { ...input, frameId: '../original' },
        { ...input, frameId: 'invented-frame' },
        { ...input, path: '/etc/passwd' },
        { ...input, crop: { x: 470, y: 0, width: 30, height: 30 } },
        { ...input, crop: { x: 0.5, y: 0, width: 10, height: 10 } },
      ]) {
        const result = await tool.execute(randomUUID(), denied);
        assert.equal(result.details.failed, true);
      }
      for (const overrides of [
        { referenceIds: new Set<string>() },
        { project: randomUUID() },
        { owner: randomUUID() },
      ]) {
        const denied = createReferenceFrameTools({ ...options, ...overrides })[0];
        assert.equal((await denied.execute(randomUUID(), input)).details.failed, true);
      }
      assert.equal(uploads, beforeDenied, 'unselected sources and malformed crop never upload');
      storage.uncertain = 'committed';
      const unknownInput = { ...input, crop: { x: 0, y: 0, width: 80, height: 50 } },
        unknown = unpack(await tool.execute('uncertain', unknownInput));
      assert.equal(unknown.status, 'unknown');
      assert.equal(
        isReferenceDerivedAsset(store, owner, project, referenceIds, unknown.uploadIntentId),
        false,
      );
      const unknownWrites = storage.writes,
        unknownPosts = uploads;
      const bobTransfers = await api.app.inject({
        url: '/api/assets/transfers',
        headers: { authorization: 'Bearer ' + bobDevice.token },
      });
      assert.equal(bobTransfers.statusCode, 200);
      assert(!bobTransfers.body.includes(unknown.uploadIntentId));
      const bobReconcile = await api.app.inject({
        method: 'POST',
        url: '/api/assets/reconcile',
        headers: { authorization: 'Bearer ' + bobDevice.token },
      });
      assert.equal(bobReconcile.statusCode, 200);
      assert.equal(
        api.store.get('asset', unknown.uploadIntentId, owner),
        undefined,
        'other-owner reconcile cannot promote the pending upload',
      );
      storage.uncertain = 'none';
      const recovered = unpack(await childTool.execute('reconcile', unknownInput));
      assert.equal(recovered.status, 'completed', recovered.error);
      assert.equal(recovered.asset.id, unknown.uploadIntentId);
      assert.equal(storage.writes, unknownWrites);
      assert.equal(uploads, unknownPosts);
      assert.equal(
        isReferenceDerivedAsset(store, owner, project, referenceIds, recovered.asset.id),
        true,
      );
      storage.uncertain = 'missing';
      const absentInput = { ...input, crop: { x: 8, y: 8, width: 81, height: 51 } },
        absent = unpack(await tool.execute('absent', absentInput));
      assert.equal(absent.status, 'unknown');
      const absentPosts = uploads,
        absentWrites = storage.writes;
      storage.uncertain = 'none';
      for (let n = 0; n < 2; n++) {
        const retry = unpack(await tool.execute('check-absent-' + n, absentInput));
        assert.equal(retry.status, 'completed', retry.error);
        assert.equal(retry.asset.id, absent.uploadIntentId);
        assert.equal(retry.asset.sha256, absent.manifest.outputSha256);
      }
      assert.equal(uploads, absentPosts + 1);
      assert.equal(storage.writes, absentWrites + 1);
      assert.equal(
        isReferenceDerivedAsset(store, owner, project, referenceIds, absent.uploadIntentId),
        true,
      );
      const folder = join(
          root,
          'reference-media',
          createHash('sha256').update(owner).digest('hex'),
          reference.id,
        ),
        sourcePath = join(folder, 'original');
      await writeFile(sourcePath, Buffer.concat([original, Buffer.from('changed')]));
      assert.match(unpack(await tool.execute('source-changed', input)).error, /哈希/);
      assert.equal(uploads, absentPosts + 1);
      await writeFile(sourcePath, original);
      const framePath = join(folder, frame.id + '.jpg'),
        frameBytes = await readFile(framePath);
      await writeFile(framePath, Buffer.concat([frameBytes, Buffer.from('changed')]));
      assert.match(unpack(await tool.execute('frame-changed', input)).error, /哈希/);
      assert.equal(
        (await importer.execute('changed-source', { ...input, path: 'changed-source.png' })).details
          ?.failed,
        true,
      );
      await assert.rejects(access(join(projectRoot, 'changed-source.png')));
      assert.equal(uploads, absentPosts + 1);
      assert.equal(
        api.store.list('usage').length,
        0,
        'no paid image, video or perception model is called',
      );
    } finally {
      await references.close();
      await executor.close();
      await api.app.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'native resolution decodes selected original-video PTS at actual pixels, keeps sample intents/crop semantics and recovers old unknown exports without another decode or upload',
  { skip: process.platform !== 'darwin', timeout: 60000 },
  async (t) => {
    const binary = await detectFfmpeg();
    if (!binary) {
      t.skip('FFmpeg unavailable');
      return;
    }
    const root = await mkdtemp(join(tmpdir(), 'lm-reference-native-')),
      store = new Store(join(root, 'local.sqlite')),
      executor = new IsolatedExecutor(join(root, 'runtime')),
      storage = new FixtureStorage();
    await executor.ready();
    const api = await createApi({ dataDir: root, demo: true, objectStorage: storage });
    let uploads = 0;
    api.app.addHook('onRequest', async (req) => {
      if (req.method === 'POST' && req.url === '/api/assets') uploads++;
    });
    await api.app.listen({ host: '127.0.0.1', port: 0 });
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const device = (
      await api.app.inject({
        method: 'POST',
        url: '/api/auth/device',
        headers: { authorization: 'Bearer ' + login.token },
        payload: { deviceId: randomUUID(), label: 'Native frame desktop fixture' },
      })
    ).json<{ token: string }>();
    const owner = login.user.id,
      project = randomUUID(),
      session = randomUUID(),
      apiUrl = api.app.listeningOrigin;
    const references = new ReferenceMediaService(
      store,
      root,
      { requireAccess: async () => {} } as unknown as ProjectService,
      executor,
      apiUrl,
      {} as TraceService,
      binary.path,
    );
    const originalExport = references.exportFramePng.bind(references);
    let decodes = 0;
    references.exportFramePng = async (...args: Parameters<typeof originalExport>) => {
      decodes++;
      return originalExport(...args);
    };
    try {
      for (const [width, height] of [
        [960, 540],
        [720, 1558],
      ]) {
        const file = `original-${width}.mp4`;
        await runMediaProcess(executor, binary, root, [
          '-y',
          '-f',
          'lavfi',
          '-i',
          `testsrc2=s=${width}x${height}:r=8:d=1`,
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          file,
        ]);
        const original = await readFile(join(root, file)),
          uploaded = await references.upload(
            owner,
            project,
            file,
            'video/mp4',
            (async function* () {
              yield original;
            })(),
          ),
          reference = await references.wait(owner, uploaded.id);
        assert.equal(reference.status, 'ready', reference.error);
        const frame = reference.frames[1];
        assert.equal(frame.seconds, 0.5, 'tail recovery records the selected actual PTS');
        const sampledBefore = await references.bytes(owner, reference.id, 'frame', frame.id),
          sourceSha = createHash('sha256').update(original).digest('hex');
        const options = {
            references,
            store,
            executor,
            apiUrl,
            owner,
            project,
            session,
            run: randomUUID(),
            token: device.token,
            referenceIds: new Set([reference.id]),
          },
          tool = createReferenceFrameTools(options)[0],
          input = { referenceId: reference.id, frameId: frame.id };
        const sample = unpack(await tool.execute('sample', input));
        assert.equal(sample.status, 'completed', sample.error);
        assert.equal(sample.resolution, 'sample');
        assert.equal(sample.manifest.version, 'reference-frame-png-v2');
        assert.equal(sample.manifest.width, 480);
        assert.equal(sample.manifest.encoding, 'sample-keyframe-jpeg-rgba-png');
        assert.equal(sample.manifest.sampleFrameDimensions.width, 480);
        assert.equal(
          unpack(await tool.execute('explicit-sample', { ...input, resolution: 'sample' })).asset
            .id,
          sample.asset.id,
        );
        const native = unpack(await tool.execute('native', { ...input, resolution: 'native' }));
        assert.equal(native.status, 'completed', native.error);
        assert.notEqual(native.asset.id, sample.asset.id);
        assert.equal(native.resolution, 'native');
        assert.equal(native.manifest.resolution, 'native');
        assert.equal(native.manifest.width, width);
        assert.equal(native.manifest.height, height);
        assert.equal(native.manifest.sourceFrameDimensions.width, width);
        assert.equal(native.manifest.sampleFrameDimensions.width, 480);
        assert.equal(native.manifest.sourceSha256, sourceSha);
        assert.equal(native.manifest.frameSha256, frame.sha256);
        assert.equal(native.manifest.frameId, frame.id);
        assert.equal(native.manifest.seconds, 0.5);
        assert.equal(native.manifest.nativeFrame.requestedSeconds, 0.5);
        assert.equal(native.manifest.nativeFrame.observedSeconds, 0.5);
        assert.equal(native.manifest.nativeFrame.width, width);
        assert.equal(native.manifest.nativeFrame.height, height);
        assert.equal(native.manifest.outputSha256, native.manifest.nativeFrame.decodedPngSha256);
        const nativeOrigin = readReferenceFrameOrigin(store, owner, project, options.referenceIds, native.asset.id)!;
        assert.equal(nativeOrigin.sourceSha256, sourceSha);
        assert.equal(nativeOrigin.frameSha256, frame.sha256);
        assert.equal(nativeOrigin.sampledSeconds, 0.5);
        assert.equal(nativeOrigin.decodedSeconds, 0.5);
        assert.equal(nativeOrigin.resolution, 'native');
        assert.equal(nativeOrigin.stageFit, 'not-verified');
        assert.deepEqual(nativeOrigin.sourceFrameDimensions, { width, height });
        assert.deepEqual(nativeOrigin.frameSelection, { referenceId: reference.id, frameId: frame.id });
        // Independent frame-index extraction confirms a genuine original frame, not a resized JPEG.
        const expectedFile = `expected-${width}.png`;
        await runMediaProcess(executor, binary, root, [
          '-i',
          file,
          '-an',
          '-sn',
          '-dn',
          '-vf',
          'select=eq(n\\,4),format=rgba',
          '-vsync',
          '0',
          '-frames:v',
          '1',
          '-threads',
          '1',
          expectedFile,
        ]);
        const expected = decodePng(await readFile(join(root, expectedFile))),
          actual = decodePng(await storage.get(owner + '/' + native.asset.id));
        assert.equal(actual.width, expected.width);
        assert.equal(actual.height, expected.height);
        assert.deepEqual(actual.data, expected.data);
        const crop = { x: width - 80, y: height - 90, width: 70, height: 80 };
        const cropped = unpack(
          await tool.execute('native-crop', { ...input, resolution: 'native', crop }),
        );
        assert.equal(cropped.status, 'completed', cropped.error);
        assert.equal(cropped.manifest.sourceFrameDimensions.width, width);
        assert.deepEqual(cropped.manifest.crop, crop);
        assert.deepEqual(readReferenceFrameOrigin(store, owner, project, options.referenceIds,
          cropped.asset.id)?.crop, crop);
        assert.equal(readReferenceFrameOrigin(store, randomUUID(), project, options.referenceIds,
          cropped.asset.id), undefined);
        assert.equal(readReferenceFrameOrigin(store, owner, project, new Set(),
          cropped.asset.id), undefined);
        const cropImage = decodePng(await storage.get(owner + '/' + cropped.asset.id));
        for (let y = 0; y < crop.height; y++)
          assert.deepEqual(
            cropImage.data.subarray(y * crop.width * 4, (y + 1) * crop.width * 4),
            actual.data.subarray(
              ((y + crop.y) * width + crop.x) * 4,
              ((y + crop.y) * width + crop.x + crop.width) * 4,
            ),
          );
        assert.equal(
          (await tool.execute('same-coordinates-invalid-for-sample', { ...input, crop })).details
            .failed,
          true,
        );
        assert.equal(
          (
            await tool.execute('native-outside', {
              ...input,
              resolution: 'native',
              crop: { x: width - 20, y: 0, width: 30, height: 20 },
            })
          ).details.failed,
          true,
        );
        assert.equal(
          (
            await tool.execute('arbitrary-timestamp', {
              ...input,
              resolution: 'native',
              seconds: 0,
            })
          ).details.failed,
          true,
        );
        storage.uncertain = 'committed';
        const legacyInput = { ...input, crop: { x: 3, y: 4, width: 61, height: 49 } },
          unknown = unpack(await tool.execute('legacy-unknown', legacyInput));
        assert.equal(unknown.status, 'unknown');
        const intent = store.get<any>(
          'reference-frame-export-intent',
          unknown.uploadIntentId,
          owner,
        );
        const {
          resolution: discardResolution,
          encoding: discardEncoding,
          sampleFrameDimensions: discardDimensions,
          nativeFrame: discardNative,
          ...legacyManifest
        } = intent.manifest;
        legacyManifest.version = 'reference-frame-png-v1';
        store.put('reference-frame-export-intent', owner, { ...intent, manifest: legacyManifest });
        const beforePosts = uploads,
          beforeDecodes = decodes;
        storage.uncertain = 'none';
        const recovered = unpack(await tool.execute('old-unknown-readback', legacyInput));
        assert.equal(recovered.status, 'completed', recovered.error);
        assert.equal(recovered.asset.id, unknown.uploadIntentId);
        assert.equal(recovered.manifest.version, 'reference-frame-png-v1');
        assert.equal(recovered.resolution, 'sample');
        const legacyOrigin = readReferenceFrameOrigin(store, owner, project, options.referenceIds,
          recovered.asset.id)!;
        assert.equal(legacyOrigin.resolution, 'sample');
        assert.equal(legacyOrigin.decodedSeconds, undefined);
        assert.equal(legacyOrigin.sourceSha256, sourceSha);
        assert.equal(
          decodes,
          beforeDecodes,
          'old unknown intents only read/reconcile their original asset ID, without re-decoding',
        );
        assert.equal(uploads, beforePosts);
        assert.equal(
          isReferenceDerivedAsset(store, owner, project, options.referenceIds, recovered.asset.id),
          true,
        );
        assert.equal(
          isReferenceDerivedAsset(store, owner, project, options.referenceIds, native.asset.id),
          true,
        );
        assert.deepEqual(
          await references.bytes(owner, reference.id, 'frame', frame.id),
          sampledBefore,
          'sampled keyframe bytes remain immutable',
        );
        const originalPath = join(
          root,
          'reference-media',
          createHash('sha256').update(owner).digest('hex'),
          reference.id,
          'original',
        );
        assert.deepEqual(
          await readFile(originalPath),
          original,
          'native decoding never writes to the original video',
        );
      }
      const matteSource = 'matte.mp4';
      await runMediaProcess(executor, binary, root, [
        '-f', 'lavfi', '-i', 'color=c=0x20374B:s=64x64:r=8:d=1',
        '-vf', "drawbox=x=26:y=26:w=12:h=12:color=white:t=fill:enable='gte(t,0.5)'",
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', matteSource,
      ]);
      const uploaded = await references.upload(
        owner, project, matteSource, 'video/mp4',
        Readable.from(await readFile(join(root, matteSource))),
      );
      const reference = await references.wait(owner, uploaded.id);
      assert.equal(reference.status, 'ready', reference.error);
      const referenceIds = new Set([reference.id]);
      const [exportFrame, exportForeground] = createReferenceFrameTools({
        references, store, executor, apiUrl, owner, project, session,
        run: randomUUID(), token: device.token, referenceIds,
      });
      assert.equal(exportForeground.name, 'export_reference_foreground');
      const crop = { x: 8, y: 8, width: 48, height: 48 };
      const selection = { referenceId: reference.id, resolution: 'native', crop };
      const background = unpack(await exportFrame.execute('background', { ...selection, frameId: reference.frames[0].id }));
      const subject = unpack(await exportFrame.execute('subject', { ...selection, frameId: reference.frames[1].id }));
      assert.equal(background.status, 'completed', background.error);
      assert.equal(subject.status, 'completed', subject.error);
      const beforeMattes = uploads;
      const pair = { subjectAssetId: subject.asset.id, backgroundAssetId: background.asset.id, profile: 'neutral' };
      const result = unpack(await exportForeground.execute('matte', pair));
      assert.equal(result.status, 'completed', result.error);
      assert.equal(result.encoding, 'native-reference-foreground-rgba-png');
      assert.equal(result.manifest.foreground.qa.technicalPassed, true);
      assert.equal(result.manifest.foreground.qa.borderChangedPixels, 0);
      assert.equal(result.manifest.foreground.qa.compositeMaxError, 0);
      assert.equal(result.manifest.foreground.subject.sha256, subject.asset.sha256);
      assert.equal(result.manifest.foreground.background.sha256, background.asset.sha256);
      const matte = decodePng(await storage.get(owner + '/' + result.asset.id));
      assert.deepEqual([matte.width, matte.height, matte.data[3]], [48, 48, 0]);
      assert(matte.data[(24 * 48 + 24) * 4 + 3] >= 240);
      assert.equal(unpack(await exportForeground.execute('matte-retry', pair)).asset.id, result.asset.id);
      assert.equal(uploads, beforeMattes + 1);
      assert.equal(readReferenceForegroundAnchor(store, owner, project, referenceIds, result.asset.id)?.id, result.asset.id);
      assert.equal(readNativeReferenceCrop(store, owner, project, referenceIds, result.asset.id), undefined);
      assert.equal(isReferenceDerivedAsset(store, owner, project, new Set(), result.asset.id), false);

      const backgroundKey = owner + '/' + background.asset.id;
      storage.objects.set(backgroundKey, await storage.get(owner + '/' + subject.asset.id));
      const corrupt = await exportForeground.execute('matte-corrupt-background', pair);
      assert.equal(corrupt.details.failed, true);
      assert.equal(uploads, beforeMattes + 1, 'failed readback cannot publish another foreground');
      store.remove('reference-derived-asset-grant', background.asset.id, owner);
      assert.equal(readReferenceForegroundAnchor(store, owner, project, referenceIds, result.asset.id), undefined);
      assert.equal(
        api.store.list('usage').length,
        0,
        'native/sample export does not call a paid model',
      );
    } finally {
      await references.close();
      await executor.close();
      await api.app.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
