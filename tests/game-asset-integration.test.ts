import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
  access,
  realpath,
  symlink,
  link,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { detectFfmpeg, runMediaProcess } from '../apps/agent/media-runtime.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import { createGameAssetHandoffTool } from '../apps/agent/game-asset-handoff-tool.ts';
import { gameAssetHandoffCandidates } from '../apps/agent/game-asset-handoff-format.ts';
import {
  bindGameAssetHandoffCandidate,
  claimGameAssetHandoffFocus,
  gameAssetHandoffAllows,
  gameAssetHandoffFocus,
  gameAssetAssemblyPlanArguments,
  gameAssetMotionPrepareArguments,
  gameAssetMotionPrepareFocus,
  gameAssetMotionPrepareWireParameters,
  gameAssetMotionRuntimeFocus,
  gameAssetMotionWiring,
  retainGameAssetAssemblySteps,
} from '../apps/agent/game-asset-handoff-focus.ts';
import { goalDigest } from '../apps/agent/long-horizon.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { preparedMotionProtocol } from '../apps/agent/playtest-motion.ts';
import type { SubagentSourceDeliveryContext } from '../apps/agent/subagent-source-delivery-context.ts';
import type { AgentPlan, GenerationJob, PlaytestJob } from '../packages/shared/types.ts';
import {
  prepareGameAsset,
  createGameAssetInspectionTools,
  createGameAssetTools,
} from '../apps/agent/game-asset-tools.ts';

const binary = await detectFfmpeg();
const enabled = process.platform === 'darwin' && !!binary;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Pixel = readonly [number, number, number, number];
/** Independent code-native PNG fixture encoder, with no production pixel helper in the test. */
function rgbaPng(width: number, height: number, paint: (x: number, y: number) => Pixel) {
  const rgba = Buffer.alloc(width * height * 4),
    rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const pixel = paint(x, y);
      rgba.set(pixel, (y * width + x) * 4);
      rows.set(pixel, y * (width * 4 + 1) + 1 + x * 4);
    }
  const chunk = (name: string, bytes: Buffer) => {
    const data = Buffer.concat([Buffer.from(name), bytes]);
    let crc = 0xffffffff;
    for (const value of data) {
      crc ^= value;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const size = Buffer.alloc(4),
      checksum = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return {
    rgba,
    png: Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]),
  };
}
const cell = (color: Pixel) =>
  rgbaPng(16, 16, (x, y) =>
    x >= 5 && x <= 10 && y >= 4 && y <= 11
      ? color
      : x === 4 && y === 7
        ? [color[0], color[1], color[2], 128]
        : [0, 0, 0, 0],
  );
async function tree(root: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory())
      for (const item of await tree(join(root, entry.name))) result.push(entry.name + '/' + item);
    else result.push(entry.name + ':' + sha(await readFile(join(root, entry.name))));
  }
  return result.sort();
}
async function fixture(
  t: TestContext,
  fn: (context: {
    root: string;
    executor: IsolatedExecutor;
    raw: (path: string) => Promise<Buffer>;
    sourceSheet: () => Promise<Buffer[]>;
  }) => Promise<void>,
) {
  if (!enabled) {
    t.skip('Requires the existing macOS isolated runner and FFmpeg; no install is attempted');
    return;
  }
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lm-assets-integration-'))),
    root = join(directory, 'project');
  await mkdir(root);
  const executor = new IsolatedExecutor(join(directory, 'runtime'));
  let sequence = 0;
  try {
    const status = await executor.ready();
    assert.equal(status.available, true, status.error);
    await fn({
      root,
      executor,
      raw: async (path) => {
        const output = 'verified-' + ++sequence + '.rgba';
        await runMediaProcess(executor, binary!, root, [
          '-v',
          'error',
          '-i',
          path,
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgba',
          '-threads',
          '1',
          output,
        ]);
        return readFile(join(root, output));
      },
      sourceSheet: async () => {
        const red = cell([240, 20, 30, 255]),
          blue = cell([30, 70, 230, 255]);
        const sheet = rgbaPng(32, 16, (x, y) => {
          const pixels = x < 16 ? red.rgba : blue.rgba;
          return [
            ...pixels.subarray((y * 16 + (x % 16)) * 4, (y * 16 + (x % 16)) * 4 + 4),
          ] as unknown as Pixel;
        });
        await writeFile(join(root, 'source.png'), sheet.png);
        return [red.rgba, blue.rgba];
      },
    });
  } finally {
    await executor.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const options = { skip: !enabled, timeout: 120000 };

test(
  'a named static PNG inspection controls preparation and the ready loader mapping across runs',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const make = (color: number) =>
        rgbaPng(34, 18, (x, y) =>
          x >= 8 && x <= 12 && y >= 5 && y <= 10 ? [color, 50, 100, 255] : [0, 0, 0, 0],
        ).png;
      await writeFile(join(root, 'raw.png'), make(210));
      const store = new Store(join(root, '..', 'inspections.sqlite'));
      try {
        const archive = new ToolContextArchive(store);
        const originalScope = {
          ownerId: 'owner',
          projectId: 'project',
          sessionId: 'session',
          runId: 'read-run',
        };
        const scope = { ...originalScope, runId: 'prepare-run' };
        const [inspect] = createGameAssetInspectionTools({
          root,
          executor,
          apiUrl: 'http://127.0.0.1:1',
          token: 'local-test',
          projectId: scope.projectId,
          sessionId: scope.sessionId,
          runIds: new Set(),
          assetIds: new Set(),
          allowed: ['inspect_game_asset_pixels'],
        });
        const names = ['orange-fish-wave', 'clock'];
        const inspectArgs = {
          path: 'raw.png',
          usage: 'tiles',
          columns: 2,
          rows: 1,
          names,
          sourceCrop: { x: 1, y: 1, width: 32, height: 16 },
        };
        const observation = await inspect.execute('original', inspectArgs);
        assert.equal(JSON.parse((observation.content[0] as { text: string }).text).inspected, true);
        const detail = archive.save(
          originalScope,
          { id: 'original', name: inspect.name, arguments: inspectArgs },
          observation,
          true,
          new Date().toISOString(),
        );
        assert.equal(detail.state, 'failed', 'a visible defect leaves usable raw grid evidence');
        assert.throws(() =>
          archive.assetTileInspection(
            { ...scope, sessionId: 'elsewhere' },
            detail.id,
            new Set(['read-run']),
          ),
        );
        assert.throws(() => archive.assetTileInspection(scope, detail.id, new Set()));
        const readTileInspection = (ref: string) =>
          archive.assetTileInspection(scope, ref, new Set(['read-run']));
        const [prepare] = createGameAssetTools({
          root,
          executor,
          allowed: ['prepare_game_asset'],
          readTileInspection,
        });
        const input = {
          sourcePath: 'raw.png',
          outputDir: 'prepared',
          kind: 'icon_sheet',
          background: 'alpha',
          inspectionRef: detail.id,
        };
        const reply = await prepare.execute('prepare', input);
        const result = JSON.parse((reply.content[0] as { text: string }).text);
        assert.equal(result.technicalPassed, false, result.error);
        assert.equal(result.tileBinding.readyCount, 1);
        assert.deepEqual(result.tileBinding.names, names);
        assert.equal(result.tileBinding.inspectionArchiveSha256, detail.sha256);
        const manifest = JSON.parse(
          await readFile(join(root, 'prepared', 'manifest.json'), 'utf8'),
        );
        const readyFile = await readFile(join(root, 'prepared', 'orange-fish-wave.png'));
        assert.deepEqual(manifest.tileBinding, {
          inspectionRef: detail.id,
          inspectionArchiveSha256: detail.sha256,
          ready: [{ index: 0, name: names[0], file: names[0] + '.png', sha256: sha(readyFile) }],
          failed: [1],
        });
        assert.deepEqual(manifest.grid.sourceCrop, inspectArgs.sourceCrop);
        const wrongNames = await prepare.execute('conflict', {
          ...input,
          outputDir: 'conflict',
          names: ['blade', 'clock'],
        });
        assert.match((wrongNames.content[0] as { text: string }).text, /names与像素检查回执不一致/);
        await assert.rejects(access(join(root, 'conflict')));
        await writeFile(join(root, 'raw.png'), make(211));
        const stale = await prepare.execute('stale', { ...input, outputDir: 'stale' });
        assert.match((stale.content[0] as { text: string }).text, /源文件字节与像素检查回执不一致/);
        await assert.rejects(access(join(root, 'stale')));
      } finally {
        store.close();
      }
    }),
);

test(
  'a named PNG animation inspection preserves phase order and approved empty frames through preparation',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const source = (red: number) =>
        rgbaPng(48, 16, (x, y) =>
          ((x >= 5 && x <= 8) || (x >= 39 && x <= 42)) && y >= 5 && y <= 10
            ? [red, 80, 200, 255]
            : [0, 0, 0, 0],
        ).png;
      await writeFile(join(root, 'attack.png'), source(180));
      const store = new Store(join(root, '..', 'inspections.sqlite'));
      try {
        const archive = new ToolContextArchive(store);
        const scope = {
          ownerId: 'owner',
          projectId: 'project',
          sessionId: 'session',
          runId: 'run',
        };
        const [inspect] = createGameAssetInspectionTools({
          root,
          executor,
          apiUrl: 'http://127.0.0.1:1',
          token: 'local-test',
          projectId: scope.projectId,
          sessionId: scope.sessionId,
          runIds: new Set(),
          assetIds: new Set(),
        });
        const names = ['attack-windup', 'attack-hidden', 'attack-impact'];
        const allowedEmptyFrames = [{ index: 1, reason: 'Original pose is hidden in this phase' }];
        const inspectArgs = {
          path: 'attack.png',
          usage: 'animation',
          columns: 3,
          rows: 1,
          names,
          allowedEmptyFrames,
        };
        const observation = await inspect.execute('inspect', inspectArgs);
        const detail = archive.save(
          scope,
          { id: 'inspect', name: inspect.name, arguments: inspectArgs },
          observation,
          false,
          new Date().toISOString(),
        );
        const [prepare] = createGameAssetTools({
          root,
          executor,
          allowed: ['prepare_game_asset'],
          readTileInspection: (ref) => archive.assetTileInspection(scope, ref),
        });
        const input = {
          sourcePath: 'attack.png',
          outputDir: 'attack',
          kind: 'sprite_sheet',
          background: 'alpha',
          inspectionRef: detail.id,
          fps: 9,
          pivot: { x: 0.5, y: 0.75 },
          frameAnchors: [
            { x: 0.5, y: 0.75 },
            { x: 0.5, y: 0.75 },
            { x: 0.625, y: 0.75 },
          ],
        };
        const reply = await prepare.execute('prepare', input);
        const result = JSON.parse((reply.content[0] as { text: string }).text);
        assert.equal(result.technicalPassed, true, result.error);
        assert.deepEqual(result.frameBinding, {
          inspectionRef: detail.id,
          inspectionArchiveSha256: detail.sha256,
          names,
        });
        assert.equal(result.tileBinding, undefined);
        assert.deepEqual(result.qaSummary.allowedEmptyFrames, [
          { ...allowedEmptyFrames[0], name: names[1] },
        ]);
        const manifest = JSON.parse(await readFile(join(root, 'attack', 'manifest.json'), 'utf8'));
        assert.deepEqual(manifest.frameBinding, result.frameBinding);
        assert.equal(manifest.fps, input.fps);
        assert.deepEqual(manifest.pivot.normalized, input.pivot);
        assert.deepEqual(
          manifest.frames.map((frame: { name: string }) => frame.name),
          names,
        );
        assert.deepEqual(manifest.frames[2].offset, { x: -2, y: 0 });
        for (const [overrides, error] of [
          [
            { usage: 'animation', allowedEmptyFrames: [] },
            /allowedEmptyFrames与像素检查回执不一致/,
          ],
          [{ kind: 'icon_sheet' }, /只用于sprite_sheet/],
          [{ background: 'chroma', keyColor: 'sample-green' }, /sample-green只用于/],
        ] as const) {
          const rejected = await prepare.execute('conflict', {
            ...input,
            ...overrides,
            outputDir: 'invalid',
          });
          assert.match((rejected.content[0] as { text: string }).text, error);
          await assert.rejects(access(join(root, 'invalid')));
        }
        await writeFile(join(root, 'attack.png'), source(181));
        const stale = await prepare.execute('stale', { ...input, outputDir: 'stale' });
        assert.match((stale.content[0] as { text: string }).text, /源文件字节与像素检查回执不一致/);
        await assert.rejects(access(join(root, 'stale')));
      } finally {
        store.close();
      }
    }),
);

test(
  'explicit low-alpha cleanup persists the recipe and actual removed pixels without cropping, shifting, or overwriting source',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(16, 16, (x, y) =>
        x === 0 && y === 7
          ? [0, 144, 144, 6]
          : x >= 5 && x <= 10 && y >= 4 && y <= 11
            ? [240, 20, 30, 255]
            : [0, 0, 0, 0],
      );
      await writeFile(join(root, 'edge.png'), source.png);
      const input = {
        sourcePath: 'edge.png',
        kind: 'sprite_sheet' as const,
        background: 'alpha' as const,
        names: ['hero'],
        pivot: { x: 0.5, y: 0.9 },
      };
      const original = await prepareGameAsset({
        root,
        executor,
        input: { ...input, outputDir: 'retained' },
      });
      assert.equal(original.technicalPassed, false);
      assert.equal(original.qaSummary.failedTiles[0].edgeAlphaMax, 6);
      assert.deepEqual(await raw('retained/hero.png'), source.rgba);
      const processed = await prepareGameAsset({
        root,
        executor,
        input: { ...input, outputDir: 'cleaned', alphaFloor: 6 },
      });
      assert.equal(processed.technicalPassed, true);
      assert.equal(processed.qaSummary.alphaCleanups?.[0].removedEdgePixels, 1);
      assert.equal(processed.qaSummary.alphaCleanups?.[0].edgeTouchPixelsBefore, 1);
      const expected = Buffer.from(source.rgba);
      expected.fill(0, 7 * 16 * 4, 7 * 16 * 4 + 4);
      assert.deepEqual(await raw('cleaned/hero.png'), expected);
      const manifest = JSON.parse(await readFile(join(root, 'cleaned/manifest.json'), 'utf8'));
      assert.equal(manifest.source.sha256, sha(source.png));
      assert.deepEqual(manifest.frameSize, { width: 16, height: 16 });
      assert.deepEqual(manifest.pivot.pixels, { x: 8, y: 14.4 });
      assert.equal(manifest.qa.frames[0].alphaCleanup.floor, 6);
      assert.equal(manifest.qa.alignment.characterRootVerified, false);
      assert.equal(manifest.qa.visualAcceptance, 'pending');
      const expectedQa = {
        technicalPassed: true,
        frameCount: 1,
        emptyFrames: [],
        edgeTouchFrames: [],
        clippedFrames: [],
        opaqueFrames: [],
      };
      assert.deepEqual(manifest.qaSummary, expectedQa);
      assert.deepEqual(manifest.qa.qaSummary, expectedQa);
      const manifestText = await readFile(join(root, 'cleaned/manifest.json'), 'utf8');
      assert(
        manifestText.indexOf('"opaqueFrames"') < 1000,
        'all four QA aggregates fit the first file page',
      );
      assert.equal(sha(Buffer.from(manifestText)), processed.manifestSha256);
      const failedManifest = JSON.parse(
        await readFile(join(root, 'retained/manifest.json'), 'utf8'),
      );
      assert.equal(failedManifest.qaSummary.technicalPassed, false);
      assert.deepEqual(failedManifest.qaSummary.edgeTouchFrames, [0]);
      assert.equal(sha(await readFile(join(root, 'edge.png'))), sha(source.png));
    }),
);

test(
  'processed local PNG inspection reads fresh sandboxed bytes without upload and keeps alpha QA separate from fidelity',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const png = cell([240, 20, 30, 255]).png;
      await mkdir(join(root, 'assets'));
      await writeFile(join(root, 'assets', 'processed.png'), png);
      const before = await tree(root);
      const tool = createGameAssetInspectionTools({
        root,
        executor,
        apiUrl: 'http://127.0.0.1:1',
        token: '',
        projectId: 'local-fixture',
        sessionId: 'local-session',
        runIds: new Set(),
        assetIds: new Set(),
      })[0];
      const inspect = async (path: string) =>
        JSON.parse(
          (await tool.execute('fixture', { path } as never)).content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join(''),
        );
      const result = await inspect('assets/processed.png');
      assert.equal(result.inspected, true);
      assert.equal(result.source.sha256, sha(png));
      assert.equal(result.source.bytes, png.length);
      assert.equal(result.source.path, 'assets/processed.png');
      assert.equal(result.source.assetId, undefined);
      assert.deepEqual(result.source.binding, {
        kind: 'sandbox-project-snapshot',
        projectId: 'local-fixture',
      });
      assert.equal(result.qa.visibilityPassed, true);
      assert.equal(result.qa.visualAcceptance, 'not_assessed');
      assert.equal(result.qa.engineAcceptance, 'not_run');
      assert.deepEqual(
        await tree(root),
        before,
        'Read-only inspection must not write into the project',
      );
      const invisible = rgbaPng(16, 16, () => [20, 200, 90, 0]).png;
      await writeFile(join(root, 'assets', 'processed.png'), invisible);
      const changed = await inspect('assets/processed.png');
      assert.equal(changed.source.sha256, sha(invisible));
      assert.notEqual(changed.source.sha256, result.source.sha256);
      assert.equal(changed.qa.visibilityPassed, false, 'Same path must not reuse stale QA');
    }),
);

test(
  'local PNG inspection rejects traversal, links, sensitive paths, mixed identities and non-PNG content',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      const png = cell([240, 20, 30, 255]).png;
      await writeFile(join(root, 'original.png'), png);
      await writeFile(join(root, 'fake.png'), 'not a PNG');
      await writeFile(join(root, 'password.png'), png);
      await symlink(join(root, 'original.png'), join(root, 'symbolic.png'));
      await link(join(root, 'original.png'), join(root, 'hard.png'));
      const tool = createGameAssetInspectionTools({
        root,
        executor,
        apiUrl: 'http://127.0.0.1:1',
        token: '',
        projectId: 'local-fixture',
        sessionId: 'local-session',
        runIds: new Set(),
        assetIds: new Set(),
      })[0];
      for (const input of [
        { path: '../original.png' },
        { path: join(root, 'original.png') },
        { path: 'symbolic.png' },
        { path: 'hard.png' },
        { path: 'password.png' },
        { path: 'fake.png' },
        { path: 'original.jpg' },
        {},
        { assetId: '0640bcbb-c3f5-40ad-9aef-65f3564dfeba', path: 'original.png' },
      ]) {
        const result = await tool.execute('fixture', input as never);
        const value = JSON.parse(
          result.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join(''),
        );
        assert.equal(value.inspected, false, JSON.stringify(input));
        assert.equal(result.details.failed, true);
      }
    }),
);

test(
  'a provider-sized 1664x2496 whole character is keyed and fitted as one intact frame with source evidence',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(1664, 2496, (x, y) =>
        x < 500 || x >= 1164 || y < 200 || y >= 2296
          ? [0, 255, 0, 255]
          : y < 800
            ? [220, 30, 50, 255]
            : y > 1800
              ? [40, 60, 210, 255]
              : [240, 230, 200, 255],
      );
      await writeFile(join(root, 'whole.png'), source.png);
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'whole.png',
          outputDir: 'whole-prepared',
          kind: 'sprite_sheet',
          background: 'chroma',
          feather: 0,
          pivot: { x: 0.5, y: 0.9 },
          names: ['whole-character'],
        },
      });
      const manifest = JSON.parse(
        await readFile(join(root, 'whole-prepared/manifest.json'), 'utf8'),
      );
      assert.equal(result.frameCount, 1);
      assert.equal(result.technicalPassed, true);
      assert.deepEqual(manifest.frameSize, { width: 1365, height: 2048 });
      assert.deepEqual(manifest.grid.frameSize, { width: 1664, height: 2496 });
      assert.equal(manifest.source.sha256, sha(source.png));
      assert.equal(manifest.frames[0].resize.crop, false);
      assert.equal(manifest.frames[0].resize.upscaled, false);
      assert.deepEqual(manifest.pivot.pixels, { x: 682.5, y: 1843.2 });
      assert.deepEqual(manifest.qa.frames[0].sourceRect, { x: 0, y: 0, width: 1664, height: 2496 });
      const rgba = await raw('whole-prepared/whole-character.png');
      const at = (x: number, y: number) => [
        ...rgba.subarray((y * 1365 + x) * 4, (y * 1365 + x) * 4 + 4),
      ];
      assert.deepEqual(at(682, 300), [220, 30, 50, 255], 'head retained');
      assert.deepEqual(at(682, 1700), [40, 60, 210, 255], 'feet retained');
      assert.deepEqual(at(0, 0), [0, 0, 0, 0], 'keyed pixels stay clear after resampling');
      assert.equal(sha(await readFile(join(root, 'whole.png'))), sha(source.png));
      assert.equal(manifest.qa.alignment.characterRootVerified, false);
    }),
);

test(
  'the original-grid atlas keeps the consumer layout, calibrated transparency and unused tail',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(64, 48, (x, y) => {
        const index = Math.floor(y / 16) * 4 + Math.floor(x / 16);
        if (x % 16 >= 6 && x % 16 <= 9 && y % 16 >= 6 && y % 16 <= 9)
          return [110 + index * 10, 40, 220, 255];
        return [26, 226, 69, 255];
      });
      await writeFile(join(root, 'icons.png'), source.png);
      const [prepare] = createGameAssetTools({
        root,
        executor,
        allowed: ['prepare_game_asset'],
      });
      const response = await prepare.execute('grid-atlas', {
        sourcePath: 'icons.png',
        outputDir: 'icons',
        kind: 'icon_sheet',
        columns: 4,
        rows: 3,
        count: 11,
        atlasLayout: 'source_grid',
        background: 'chroma',
        keyColor: 'sample-green',
        feather: 0,
      });
      assert.equal(response.content[0].type, 'text');
      const result = JSON.parse(response.content[0].text);
      assert.equal(result.technicalPassed, true, response.content[0].text);
      assert.equal(result.sheetPath, 'icons/atlas-000.png');
      const manifest = JSON.parse(await readFile(join(root, result.manifestPath), 'utf8'));
      assert.deepEqual(manifest.atlasLayout, { mode: 'source_grid', columns: 4, rows: 3 });
      assert.equal(manifest.source.sha256, sha(source.png));
      assert.equal(manifest.qa.visualAcceptance, 'pending');
      assert.equal(manifest.atlases.length, 1);
      assert.equal(manifest.atlases[0].width, 64);
      assert.equal(manifest.atlases[0].height, 48);
      assert.equal(sha(await readFile(join(root, result.sheetPath))), manifest.atlases[0].sha256);
      const sheet = await raw(result.sheetPath);
      const pixel = (x: number, y: number) => [
        ...sheet.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4),
      ];
      for (let index = 0; index < 11; index++) {
        const x = (index % 4) * 16,
          y = Math.floor(index / 4) * 16;
        assert.deepEqual(manifest.frames[index].rect, { x, y, width: 16, height: 16 });
        assert.deepEqual(pixel(x + 7, y + 7), [110 + index * 10, 40, 220, 255]);
        assert.deepEqual(pixel(x, y), [0, 0, 0, 0]);
        assert.equal(manifest.qa.frames[index].matteDiagnostics.calibration.keyColor, '#1ae245');
      }
      assert.deepEqual(pixel(55, 39), [0, 0, 0, 0]);
      assert.equal(sha(await readFile(join(root, 'icons.png'))), sha(source.png));
    }),
);

test(
  'explicit static key fallback preserves enclosed green artwork after sampled key refusal',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(32, 32, (x, y) => {
        if (x === 0 && y === 0) return [26, 167, 69, 255];
        if (x >= 10 && x < 22 && y >= 10 && y < 22 && !(x === 16 && y === 16))
          return [240, 200, 220, 255];
        return [26, 226, 69, 255];
      });
      await writeFile(join(root, 'character.png'), source.png);
      const [prepare] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
      const input = {
        sourcePath: 'character.png',
        kind: 'sprite_sheet',
        background: 'chroma',
        feather: 0,
        names: ['character'],
      };
      const refused = await prepare.execute('sample', {
        ...input, keyColor: 'sample-green', outputDir: 'sampled',
      });
      assert.match(refused.content[0].type === 'text' ? refused.content[0].text : '', /边界未确认一致绿幕/);
      for (const [outputDir, extra] of [
        ['color-only', {}],
        ['boundary', { keyConnectivity: 'boundary' }],
      ] as const) {
        const result = await prepare.execute(outputDir, { ...input, keyColor: '#1ae245', outputDir, ...extra });
        assert.equal(result.content[0].type, 'text');
        assert.equal(JSON.parse(result.content[0].text).technicalPassed, true);
      }
      const interior = (16 * 32 + 16) * 4;
      const before = await raw('color-only/character.png'), after = await raw('boundary/character.png');
      assert.equal(before[interior + 3], 0);
      assert.deepEqual([...after.subarray(interior, interior + 4)], [26, 226, 69, 255]);
      assert.equal(after[3], 0);
      const manifest = JSON.parse(await readFile(join(root, 'boundary/manifest.json'), 'utf8'));
      assert.deepEqual(manifest.qa.frames[0].matteDiagnostics.boundaryProtection, { protectedInteriorPixels: 1 });
      assert.equal(manifest.qa.frames[0].matteDiagnostics.semanticAcceptance, 'not_assessed');
      assert.equal(sha(await readFile(join(root, 'character.png'))), sha(source.png));
    }),
);

test(
  'a non-square still character survives static matte processing without becoming an animation',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(24, 40, (x, y) =>
        x >= 6 && x <= 18 && y >= 8 && y <= 33 && !(x === 12 && y === 20)
          ? [220, 100, 80, 255] : [255, 255, 255, 255],
      );
      await writeFile(join(root, 'character.png'), source.png);
      const [prepare] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
      const common = {
        sourcePath: 'character.png', expectedSourceSha256: sha(source.png),
        columns: 1, rows: 1, count: 1, names: ['character'],
        background: 'chroma', keyColor: '#ffffff', keyConnectivity: 'boundary', feather: 0,
      };
      const icon = await prepare.execute('icon', {
        ...common, kind: 'icon_sheet', usage: 'tiles', outputDir: 'icon',
      });
      assert.equal(icon.content[0].type, 'text');
      assert.match(JSON.parse(icon.content[0].text).error, /24×40/);
      assert.match(JSON.parse(icon.content[0].text).error, /kind:sprite_sheet、usage:tiles/);
      await assert.rejects(access(join(root, 'icon')));
      const animation = await prepare.execute('animation', {
        ...common, kind: 'sprite_sheet', usage: 'animation', outputDir: 'animation',
      });
      assert.equal(animation.content[0].type, 'text');
      assert.match(JSON.parse(animation.content[0].text).error, /真实动画不能/);
      await assert.rejects(access(join(root, 'animation')));
      const result = await prepare.execute('static', {
        ...common, kind: 'sprite_sheet', usage: 'tiles', outputDir: 'static',
      });
      assert.equal(result.content[0].type, 'text');
      assert.equal(JSON.parse(result.content[0].text).technicalPassed, true);
      const image = await raw('static/character.png');
      assert.equal(image.length, 24 * 40 * 4);
      assert.equal(image[3], 0, 'connected white background becomes transparent');
      const interior = (20 * 24 + 12) * 4;
      assert.deepEqual([...image.subarray(interior, interior + 4)], [255, 255, 255, 255]);
      assert.equal(sha(await readFile(join(root, 'character.png'))), sha(source.png));
      const bytes = await readFile(join(root, 'static/manifest.json'));
      const manifest = JSON.parse(bytes.toString());
      assert.equal(manifest.config.usage, 'tiles');
      const runtime = await prepare.execute('canvas', {
        mode: 'canvas-runtime', sourcePath: 'static/manifest.json',
        expectedSourceSha256: sha(bytes), outputDir: 'canvas',
      });
      assert.equal(runtime.content[0].type, 'text');
      assert.match(JSON.parse(runtime.content[0].text).error, /"frames"/);
      assert.match(JSON.parse(runtime.content[0].text).error, />=2 items/);
      await assert.rejects(access(join(root, 'canvas')));
    }),
);

test(
  'the native image tools prepare an irregular sprite from its exact original-pixel rectangle',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const source = rgbaPng(24, 14, (x, y) => {
        if (y >= 3 && y <= 10) {
          if (x >= 2 && x <= 8) return [240, 20, 30, 255];
          if (x >= 10 && x <= 19) return [30, 70, 230, 255];
        }
        return [0, 255, 0, 255];
      });
      await writeFile(join(root, 'irregular.png'), source.png);
      const sourceCrop = { x: 9, y: 1, width: 13, height: 12 };
      const [inspect] = createGameAssetInspectionTools({
        apiUrl: 'http://127.0.0.1:1',
        token: 'offline',
        projectId: 'fixture-project',
        sessionId: 'fixture-session',
        runIds: new Set(),
        assetIds: new Set(),
        root,
        executor,
      });
      const pixels = await inspect.execute('inspect-crop', { path: 'irregular.png', sourceCrop });
      assert.equal(pixels.content[0].type, 'text');
      const observed = JSON.parse(pixels.content[0].text);
      assert.deepEqual(observed.qa.layout.sourceSize, { width: 24, height: 14 });
      assert.deepEqual(observed.qa.tiles[0].sourceRect, sourceCrop);

      const [prepare] = createGameAssetTools({
        root,
        executor,
        allowed: ['prepare_game_asset'],
      });
      const args = {
        sourcePath: 'irregular.png',
        outputDir: 'cropped',
        kind: 'sprite_sheet',
        sourceCrop,
        background: 'chroma',
        names: ['right-character'],
        feather: 0,
      };
      const made = await prepare.execute('prepare-crop', args);
      assert.equal(made.content[0].type, 'text');
      const result = JSON.parse(made.content[0].text);
      assert.equal(result.technicalPassed, true, made.content[0].text);
      const manifest = JSON.parse(await readFile(join(root, 'cropped/manifest.json'), 'utf8'));
      assert.equal(manifest.source.sha256, sha(source.png));
      assert.deepEqual(manifest.grid.sourceCrop, sourceCrop);
      assert.deepEqual(manifest.qa.frames[0].sourceRect, sourceCrop);
      const rendered = await raw('cropped/right-character.png');
      assert.equal(rendered.length, 13 * 12 * 4);
      for (let y = 0; y < 12; y++)
        for (let x = 0; x < 13; x++) {
          const index = (y * 13 + x) * 4;
          assert.deepEqual(
            [...rendered.subarray(index, index + 4)],
            x >= 1 && x <= 10 && y >= 2 && y <= 9 ? [30, 70, 230, 255] : [0, 0, 0, 0],
          );
        }
      const rejected = await prepare.execute('bad-crop', {
        ...args,
        outputDir: 'out-of-range',
        sourceCrop: { ...sourceCrop, x: 20 },
      });
      assert.equal(rejected.details.failed, true);
      await assert.rejects(access(join(root, 'out-of-range')), { code: 'ENOENT' });
      assert.equal(sha(await readFile(join(root, 'irregular.png'))), sha(source.png));
    }),
);

test(
  'per-cell fitting preserves original sheet crop coordinates and never accepts source clipping hidden by reduction',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, sourceSheet }) => {
      await sourceSheet();
      await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'source.png',
          outputDir: 'small',
          kind: 'sprite_sheet',
          columns: 2,
          background: 'alpha',
          maxFrameSize: 8,
          names: ['left', 'right'],
        },
      });
      const manifest = JSON.parse(await readFile(join(root, 'small/manifest.json'), 'utf8'));
      assert.deepEqual(manifest.frameSize, { width: 8, height: 8 });
      assert.deepEqual(manifest.qa.frames[1].sourceRect, { x: 16, y: 0, width: 16, height: 16 });
      const clipped = rgbaPng(64, 64, (x, y) =>
        (x >= 16 && x < 48 && y >= 16 && y < 48) || (x === 0 && y === 0)
          ? [200, 50, 30, 255]
          : [0, 0, 0, 0],
      );
      await writeFile(join(root, 'edge.png'), clipped.png);
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'edge.png',
          outputDir: 'edge-small',
          kind: 'sprite_sheet',
          background: 'alpha',
          maxFrameSize: 2,
        },
      });
      assert.equal(result.technicalPassed, false, 'reduction cannot erase a source-edge defect');
      const qa = JSON.parse(await readFile(join(root, 'edge-small/qa.json'), 'utf8'));
      assert(qa.frames[0].resize.sourceQa.edgeTouchPixels > 0);
    }),
);

test(
  'real preparation reports exact named transparent tiles even when their hidden RGB contains art',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const input = rgbaPng(32, 32, (x, y) => {
        const index = Math.floor(y / 16) * 2 + Math.floor(x / 16),
          localX = x % 16,
          localY = y % 16;
        return index === 0 || index === 3
          ? localX >= 5 && localX <= 10 && localY >= 4 && localY <= 11
            ? [80, 170, 240, 255]
            : [10, 40, 70, 0]
          : [220, 180, 40, 0];
      });
      await writeFile(join(root, 'hidden-vfx.png'), input.png);
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'hidden-vfx.png',
          outputDir: 'vfx',
          kind: 'sprite_sheet',
          usage: 'tiles',
          columns: 2,
          rows: 2,
          background: 'alpha',
          names: ['sword', 'lightning', 'meteor', 'shield'],
        },
      });
      assert.equal(result.technicalPassed, false);
      assert(result.committedFiles.some((file) => file.path === 'vfx/manifest.json'));
      assert(result.committedFiles.some((file) => file.path === 'vfx/lightning.png'));
      for (const file of result.committedFiles) {
        const bytes = await readFile(join(root, file.path));
        assert.equal(sha(bytes), file.sha256, 'handoff receipt binds actual committed bytes');
        assert.equal(bytes.length, file.bytes);
      }
      assert.deepEqual(result.partialTiles, {
        passing: [
          [0, 'sword'],
          [3, 'shield'],
        ].map(([index, name]) => ({
          index,
          name,
          path: 'vfx/' + name + '.png',
          sha256: result.committedFiles.find((file) => file.path === 'vfx/' + name + '.png')!
            .sha256,
        })),
        failed: [1, 2],
      });
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'vfx/sword.png',
            outputDir: 'only-lightning',
            replaces: 'vfx',
            kind: 'sprite_sheet',
            usage: 'tiles',
            names: ['lightning'],
            background: 'alpha',
          },
        }),
        /完整替代静态素材包须覆盖原有全部格/,
      );
      await assert.rejects(access(join(root, 'only-lightning')));
      assert.deepEqual(result.qaSummary.emptyFrames, [1, 2]);
      assert.deepEqual(
        result.qaSummary.emptyTiles.map((tile) => [tile.index, tile.name, tile.hiddenRgbPixels]),
        [
          [1, 'lightning', 256],
          [2, 'meteor', 256],
        ],
      );
      assert.deepEqual(result.qaSummary.emptyTiles[1].sourceRect, {
        x: 0,
        y: 16,
        width: 16,
        height: 16,
      });
      const report = JSON.parse(await readFile(join(root, 'vfx/qa.json'), 'utf8'));
      assert.equal(report.frames[1].name, 'lightning');
      assert.equal(report.frames[1].visiblePixels, 0);
      const frame = await raw('vfx/lightning.png');
      assert.equal(frame[0], 220, 'No automatic opaque repair alters the source art');
      assert.equal(
        frame.filter((_, i) => i % 4 === 3).some((alpha) => alpha > 0),
        false,
      );
    }),
);

test(
  'real preparation permits declared blank animation phases but cannot excuse icon blanks or an entirely empty animation',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const input = rgbaPng(32, 16, (x, y) =>
        x < 16 && x >= 5 && x <= 10 && y >= 4 && y <= 11 ? [230, 60, 140, 255] : [20, 40, 70, 0],
      );
      await writeFile(join(root, 'animation.png'), input.png);
      const common = {
        sourcePath: 'animation.png',
        kind: 'sprite_sheet' as const,
        columns: 2,
        rows: 1,
        background: 'alpha' as const,
        names: ['active', 'recovery'],
      };
      const required = await prepareGameAsset({
        root,
        executor,
        input: { ...common, outputDir: 'required', usage: 'animation' },
      });
      assert.equal(required.technicalPassed, false);
      assert.equal(required.partialTiles, undefined);
      const allowed = await prepareGameAsset({
        root,
        executor,
        input: {
          ...common,
          outputDir: 'allowed',
          usage: 'animation',
          allowedEmptyFrames: [{ index: 1, reason: 'intentional invisible recovery phase' }],
        },
      });
      assert.equal(allowed.technicalPassed, true);
      assert.deepEqual(allowed.qaSummary.emptyFrames, []);
      assert.deepEqual(allowed.qaSummary.allEmptyFrames, [1]);
      assert.equal(allowed.qaSummary.allowedEmptyFrames[0].name, 'recovery');
      const retained = await raw('allowed/recovery.png');
      assert.equal(
        retained.some((alpha, index) => index % 4 === 3 && alpha > 0),
        false,
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            ...common,
            kind: 'icon_sheet',
            outputDir: 'icons',
            usage: 'animation',
            allowedEmptyFrames: [{ index: 1, reason: 'cannot excuse icons' }],
          },
        }),
        /图标/,
      );
      await assert.rejects(access(join(root, 'icons')));
      const empty = rgbaPng(32, 16, () => [40, 60, 80, 0]);
      await writeFile(join(root, 'empty.png'), empty.png);
      const allEmpty = await prepareGameAsset({
        root,
        executor,
        input: {
          ...common,
          sourcePath: 'empty.png',
          outputDir: 'empty',
          usage: 'animation',
          allowedEmptyFrames: [
            { index: 0, reason: 'start' },
            { index: 1, reason: 'end' },
          ],
        },
      });
      assert.equal(allEmpty.technicalPassed, false);
      assert.equal(allEmpty.qaSummary.hasAnyVisibleFrame, false);
    }),
);

test(
  'real FFmpeg preserves RGBA sprite cells and every atlas rect matches the independently decoded PNG and hash',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw, sourceSheet }) => {
      const expected = await sourceSheet();
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'source.png',
          outputDir: 'sprites',
          kind: 'sprite_sheet',
          columns: 2,
          rows: 1,
          fps: 8,
          background: 'alpha',
          feather: 1.5,
          names: ['walk_00', 'walk_01'],
        },
      });
      assert.equal(result.frameCount, 2);
      assert.equal(result.technicalPassed, true);
      const manifest = JSON.parse(await readFile(join(root, 'sprites/manifest.json'), 'utf8'));
      assert.equal(manifest.alphaMode, 'straight');
      assert.deepEqual(manifest.frameSize, { width: 16, height: 16 });
      assert.equal(manifest.qa.visualAcceptance, 'pending');
      assert.equal(manifest.qa.engineAcceptance, 'not_run');
      const atlas = await raw('sprites/' + manifest.atlases[0].file);
      assert.equal(
        sha(await readFile(join(root, 'sprites', manifest.atlases[0].file))),
        manifest.atlases[0].sha256,
      );
      for (let index = 0; index < manifest.frames.length; index++) {
        const frame = manifest.frames[index],
          decoded = await raw('sprites/' + frame.file);
        assert.equal(sha(await readFile(join(root, 'sprites', frame.file))), frame.sha256);
        assert.deepEqual(
          decoded,
          expected[index],
          'alpha, partial alpha and RGB are unchanged by the complete FFmpeg/pixel/PNG pipeline',
        );
        const extracted = Buffer.alloc(16 * 16 * 4);
        for (let y = 0; y < 16; y++)
          atlas.copy(
            extracted,
            y * 16 * 4,
            ((frame.rect.y + y) * manifest.atlases[0].width + frame.rect.x) * 4,
            ((frame.rect.y + y) * manifest.atlases[0].width + frame.rect.x + 16) * 4,
          );
        assert.equal(
          sha(extracted),
          sha(decoded),
          'every atlas rectangle contains its declared frame pixels',
        );
        assert.equal(frame.durationMs, 125);
        assert(
          decoded.some((value, at) => at % 4 === 3 && value === 128),
          'real fractional alpha survives',
        );
      }
    }),
);

test(
  'transparent right/bottom padding is recorded without changing source hash or any retained RGBA pixel through the real pipeline',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      const colors: Pixel[] = [
        [240, 20, 30, 255],
        [30, 70, 230, 255],
        [90, 200, 40, 255],
        [180, 40, 220, 255],
      ];
      const source = rgbaPng(35, 35, (x, y) => {
        if (x >= 34 || y >= 34) return [31, 47, 83, 0];
        const localX = x % 17,
          localY = y % 17,
          color = colors[Math.floor(y / 17) * 2 + Math.floor(x / 17)];
        if (localX >= 5 && localX <= 11 && localY >= 4 && localY <= 12) return color;
        if (localX === 4 && localY === 7) return [color[0], color[1], color[2], 128];
        return [7, 13, 23, 0];
      });
      await writeFile(join(root, 'padded.png'), source.png);
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'padded.png',
          outputDir: 'padded-icons',
          kind: 'icon_sheet',
          columns: 2,
          rows: 2,
          background: 'alpha',
          names: ['red', 'blue', 'green', 'purple'],
        },
      });
      assert.equal(result.technicalPassed, true);
      assert.equal(result.frameCount, 4);
      const manifest = JSON.parse(await readFile(join(root, 'padded-icons/manifest.json'), 'utf8'));
      assert.equal(manifest.source.sha256, sha(source.png));
      assert.equal(manifest.source.bytes, source.png.length);
      assert.equal(manifest.source.path, 'padded.png');
      assert.deepEqual(await readFile(join(root, 'padded.png')), source.png);
      assert.deepEqual(manifest.frameSize, { width: 17, height: 17 });
      assert.deepEqual(manifest.grid, {
        sourceSize: { width: 35, height: 35 },
        effectiveSize: { width: 34, height: 34 },
        frameSize: { width: 17, height: 17 },
        columns: 2,
        rows: 2,
        count: 4,
        margin: 0,
        spacing: 0,
        trimRight: 1,
        trimBottom: 1,
        trimPolicy: 'zero-alpha-inner-right-bottom',
      });
      let retainedVisible = 0;
      const origins = [
        [0, 0],
        [17, 0],
        [0, 17],
        [17, 17],
      ];
      for (let index = 0; index < 4; index++) {
        const decoded = await raw('padded-icons/' + manifest.frames[index].file),
          [left, top] = origins[index];
        assert.equal(decoded.length, 17 * 17 * 4);
        for (let y = 0; y < 17; y++) {
          const start = ((top + y) * 35 + left) * 4;
          assert.deepEqual(
            decoded.subarray(y * 17 * 4, (y + 1) * 17 * 4),
            source.rgba.subarray(start, start + 17 * 4),
          );
        }
        for (let at = 3; at < decoded.length; at += 4) if (decoded[at] > 0) retainedVisible++;
      }
      let originalVisible = 0;
      for (let at = 3; at < source.rgba.length; at += 4) if (source.rgba[at] > 0) originalVisible++;
      assert.equal(
        retainedVisible,
        originalVisible,
        'No visible or half-transparent source pixel was discarded',
      );
      assert.equal(manifest.qa.visualAcceptance, 'pending');
    }),
);

test(
  'same outputDir is idempotent only for exactly identical bundles and never overwrites a different request',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, sourceSheet }) => {
      await sourceSheet();
      const input = {
        sourcePath: 'source.png',
        outputDir: 'icons',
        kind: 'icon_sheet' as const,
        columns: 2,
        rows: 1,
        background: 'alpha' as const,
        feather: 0,
      };
      await prepareGameAsset({ root, executor, input });
      const before = await tree(join(root, 'icons'));
      const reused = await prepareGameAsset({ root, executor, input });
      assert.equal((reused as { reused?: boolean }).reused, true);
      await assert.rejects(
        prepareGameAsset({ root, executor, input: { ...input, fps: 5 } }),
        /不同|新的outputDir/,
      );
      assert.deepEqual(await tree(join(root, 'icons')), before);
    }),
);

test(
  'rectangular icons and grids with fractional cells are rejected before any output directory is committed',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      await writeFile(
        join(root, 'rectangle.png'),
        rgbaPng(32, 18, (x, y) =>
          x % 16 > 3 && x % 16 < 12 && y > 3 && y < 14 ? [255, 0, 0, 255] : [0, 0, 0, 0],
        ).png,
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'rectangle.png',
            outputDir: 'invalid-icons',
            kind: 'icon_sheet',
            columns: 2,
            rows: 1,
          },
        }),
        /正方形/,
      );
      await assert.rejects(access(join(root, 'invalid-icons')));
      await writeFile(
        join(root, 'fractional.png'),
        rgbaPng(31, 16, (x, y) => (x === 30 && y === 8 ? [90, 70, 50, 1] : [0, 0, 0, 0])).png,
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'fractional.png',
            outputDir: 'fractional-icons',
            kind: 'icon_sheet',
            columns: 2,
            rows: 1,
          },
        }),
        /整除|网格/,
      );
      await assert.rejects(access(join(root, 'fractional-icons')));
    }),
);

test(
  'anchor translation that clips visible pixels produces a failed technical receipt instead of a successful alignment claim',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      await writeFile(join(root, 'actor.png'), cell([240, 20, 30, 255]).png);
      const result = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'actor.png',
          outputDir: 'clipped',
          kind: 'sprite_sheet',
          background: 'alpha',
          feather: 0,
          pivot: { x: 0.05, y: 0.05 },
          frameAnchors: [{ x: 0.5, y: 0.5 }],
        },
      });
      assert.equal(result.technicalPassed, false);
      const qa = JSON.parse(await readFile(join(root, 'clipped/qa.json'), 'utf8'));
      assert.equal(qa.technicalPassed, false);
      assert(qa.frames[0].clippedPixels > 0);
      assert(qa.warnings.some((value: string) => /裁掉|裁边/.test(value)));
      assert.equal(qa.visualAcceptance, 'pending');
      const fixed = await prepareGameAsset({
        root,
        executor,
        input: {
          sourcePath: 'actor.png',
          outputDir: 'fixed',
          replaces: 'clipped',
          kind: 'sprite_sheet',
          background: 'alpha',
          feather: 0,
        },
      });
      assert.equal(fixed.technicalPassed, true);
      assert.equal(fixed.supersedes, 'clipped');
      assert.equal(fixed.qualityKey, 'fixed');
      assert.equal(
        JSON.parse(await readFile(join(root, 'clipped/qa.json'), 'utf8')).technicalPassed,
        false,
        'failed old bundle is retained',
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'actor.png',
            outputDir: 'wrong-kind',
            replaces: 'clipped',
            kind: 'icon_sheet',
          },
        }),
        /同类型/,
      );
      await assert.rejects(access(join(root, 'wrong-kind')));
    }),
);

test(
  'a completed video handoff imports exact bytes and extracts real transparent motion at the requested FPS',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, raw }) => {
      await writeFile(join(root, 'opaque.png'), rgbaPng(32, 32, () => [80, 20, 100, 255]).png);
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'opaque.png',
            outputDir: 'false-alpha',
            kind: 'sprite_sheet',
            background: 'auto',
          },
        }),
        /不透明|背景|keyColor/,
      );
      await assert.rejects(access(join(root, 'false-alpha')));
      for (let frame = 0; frame < 8; frame++)
        await writeFile(
          join(root, 'video-' + String(frame).padStart(2, '0') + '.png'),
          rgbaPng(32, 32, (x, y) =>
            x >= 6 + frame && x < 14 + frame && y >= 6 && y < 24
              ? [255, 0, 0, 255]
              : [0, 255, 0, 255],
          ).png,
        );
      await runMediaProcess(executor, binary!, root, [
        '-v',
        'error',
        '-framerate',
        '8',
        '-i',
        'video-%02d.png',
        '-frames:v',
        '8',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'green.mp4',
      ]);
      const video = await readFile(join(root, 'green.mp4'));
      const projectId = randomUUID(),
        sessionId = randomUUID(),
        childRun = randomUUID();
      const createdAt = new Date().toISOString();
      const job: GenerationJob = {
        id: randomUUID(),
        projectId,
        sessionId,
        kind: 'video',
        status: 'completed',
        name: 'Attack motion',
        model: 'local-ffmpeg-fixture',
        requestId: childRun + ':video',
        createdAt,
        updatedAt: createdAt,
        sourceReferenceAssetId: randomUUID(),
        sourceReferenceSha256: sha(Buffer.from('head')),
        lastFrameAssetId: randomUUID(),
        lastFrameSha256: sha(Buffer.from('tail')),
        asset: {
          id: randomUUID(),
          name: 'green.mp4',
          mime: 'video/mp4',
          size: video.length,
          sha256: sha(video),
          createdAt,
        },
      };
      const branch = join(root, 'art-branch');
      await mkdir(branch);
      let backendJob = { ...job, status: 'unknown' as GenerationJob['status'] };
      const handoff = createGameAssetHandoffTool({
        root: branch,
        projectId,
        executor,
        imageEnabled: false,
        videoScope: { sessionId, runs: new Set([childRun]) },
        requiresVideoDelivery: true,
        readInspection: () => {
          throw Error('unexpected image inspection');
        },
        readReview: () => {
          throw Error('unexpected image review');
        },
        readGeneration: async () => backendJob,
        readReference: () => undefined,
        beforeCommit: async (_path, kinds) => {
          assert.deepEqual([...kinds], ['video']);
        },
      });
      const handoffArgs = { pack: 'attack', entries: [{ videoJobId: job.id }] };
      const reject = async () => {
        const reply = await handoff.execute('reject', handoffArgs);
        assert.equal(reply.details.failed, true);
        await assert.rejects(access(join(branch, 'handoffs/assets/attack/manifest.json')));
      };
      await reject();
      backendJob = { ...job, sessionId: randomUUID() };
      await reject();
      backendJob = { ...job, requestId: randomUUID() + ':foreign-attempt' };
      await reject();
      backendJob = job;
      const delivered = await handoff.execute('deliver', handoffArgs);
      assert.notEqual(delivered.details.failed, true, JSON.stringify(delivered.content));
      assert.equal(delivered.details.readyToYield, true, 'the video permits handoff to Main');
      const contents = await readFile(join(branch, delivered.details.path as string), 'utf8');
      const [candidate] = gameAssetHandoffCandidates(contents);
      assert.equal(candidate.mediaKind, 'video');
      assert.deepEqual(JSON.parse(contents).assets[0].qa, { motion: 'pending', alpha: 'pending' });
      assert.equal(JSON.parse(contents).grantsAcceptance, false);
      const bound = bindGameAssetHandoffCandidate(candidate, job, () => undefined);
      assert.equal(bound?.asset.sha256, sha(video));
      assert.equal(
        bindGameAssetHandoffCandidate(
          candidate,
          { ...job, lastFrameSha256: sha(Buffer.from('wrong tail')) },
          () => undefined,
        ),
        undefined,
      );

      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        if (req.method !== 'GET' || req.headers.authorization !== 'Bearer test-token')
          return res.writeHead(403).end();
        if (req.url === '/api/generations/' + job.id)
          return res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(JSON.stringify(job));
        if (req.url === '/api/assets/' + job.asset!.id + '/download')
          return res.writeHead(200, { 'content-type': 'video/mp4' }).end(video);
        res.writeHead(404).end();
      });
      const sourcePath = `assets/generated/handoff/${candidate.sha256}.mp4`;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const [importVideo] = createMediaTools({
          apiUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
          token: 'test-token',
          projectId,
          sessionId: randomUUID(),
          runId: randomUUID(),
          allowed: ['import_generated_asset'],
          runIds: new Set([childRun]),
          assetIds: new Set(),
          report: () => {},
          root,
          executor,
        });
        const imported = await importVideo.execute('import', {
          jobId: candidate.jobId,
          path: sourcePath,
          expectedSha256: candidate.sha256,
        });
        assert.notEqual(imported.details.failed, true, JSON.stringify(imported.content));
        assert.deepEqual(await readFile(join(root, sourcePath)), video);
        assert.deepEqual(requests, [
          'GET /api/generations/' + job.id,
          'GET /api/assets/' + job.asset!.id + '/download',
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      const source = await snapshotEngineProject(root, false, false);
      const goalId = randomUUID(), taskId = randomUUID(), contractHash = sha(Buffer.from('contract'));
      const manifestPath = delivered.details.path as string;
      const manifestSha = sha(Buffer.from(contents));
      const delivery: SubagentSourceDeliveryContext = {
        version: 'subagent-source-delivery-context-v1',
        status: 'available', taskStatus: 'reported', taskId, taskSha256: sha(Buffer.from('sealed task')),
        goalId, contractHash,
        files: [{ path: manifestPath, kind: 'added', beforeSha256: null, beforeBytes: null,
          afterSha256: manifestSha, afterBytes: Buffer.byteLength(contents), mainSha256: null,
          mainRelation: 'matches_before' }],
        gameAssetHandoffs: [{ path: manifestPath, sha256: manifestSha, candidates: [candidate], omitted: 0 }],
        relationCounts: { matches_before: 1, matches_after: 0, conflict: 0 },
        coverage: 'changed-path-source-comparison-only', referenceOnly: true, grantsProgress: false,
        grantsPermissions: false, grantsAcceptance: false, taskStatusChanged: false,
      };
      const input = {
        store: { get: () => undefined }, owner: 'main', goalId, contractHash, source,
        inventory: { sourceSha256: source.sha256, scopedGeneration: (id: string) => id === job.id ? job : undefined },
        deliveries: [delivery], tools: ['prepare_game_asset'], readReference: () => undefined,
        canImport: () => false, canPrepare: () => true, readPreparation: () => undefined,
        readImport: (path: string) => path === sourcePath
          ? { path, sha256: candidate.sha256, jobId: job.id, ref: sha(Buffer.from('import receipt')) }
          : undefined,
      };
      assert.equal(gameAssetMotionPrepareFocus({ ...input, readImport: () => undefined }), undefined);
      assert.equal(gameAssetMotionPrepareFocus({ ...input, readPreparation: () => ({ sha256: candidate.sha256 }) }), undefined);
      assert.equal(gameAssetMotionPrepareFocus({ ...input, canPrepare: () => false }), undefined);
      const deferredDisposition = { decision: 'defer', receiptRef: sha(Buffer.from('defer receipt')),
        sha256: sha(Buffer.from('missing motion and alpha evidence')) };
      const deferred = { ...delivery, previousDisposition: deferredDisposition };
      const unimportedFiles = source.files.filter(({ sha256 }) => sha256 !== candidate.sha256);
      const unimportedSource = { ...source, files: unimportedFiles,
        sha256: sha(Buffer.from(JSON.stringify(unimportedFiles))),
        totalBytes: unimportedFiles.reduce((bytes, file) => bytes + file.bytes, 0) };
      const importInput = { ...input, source: unimportedSource,
        inventory: { ...input.inventory, sourceSha256: unimportedSource.sha256 },
        tools: ['import_generated_asset'], canImport: () => true };
      assert(gameAssetHandoffFocus(importInput));
      assert.equal(gameAssetHandoffFocus({ ...importInput, deliveries: [deferred] }), undefined);
      const focus = gameAssetMotionPrepareFocus({ ...input, deliveries: [deferred] });
      assert(focus);
      assert.deepEqual(focus.motion.deferredDisposition, deferredDisposition);
      assert.equal(focus.motion.prepareArgs.sourcePath, sourcePath);
      const [prepareTool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
      const wire = gameAssetMotionPrepareWireParameters(prepareTool.parameters);
      assert.deepEqual(Object.keys(wire.properties).sort(), ['effectFadeOut', 'fps', 'keyColor', 'pivot']);
      assert.throws(() => gameAssetMotionPrepareArguments(focus, { outputDir: 'elsewhere' }), /宿主绑定/);
      assert.throws(() => gameAssetMotionPrepareArguments(focus, { keyColor: 'sample-green' }), /宿主绑定/);
      assert.throws(() => gameAssetMotionPrepareArguments(focus, { background: 'alpha' }), /宿主绑定/);
      assert.equal(JSON.parse(focus.text).prepareArgs, undefined);
      const initial = gameAssetMotionPrepareArguments(focus, { fps: 4 });
      assert('background' in initial);
      assert.equal(initial.background, 'auto');
      const failed = await prepareTool.execute('legacy-alpha', { ...initial, background: 'alpha' });
      assert.equal(failed.details.failed, undefined, JSON.stringify(failed.content));
      const prior = JSON.parse((failed.content[0] as { text: string }).text);
      assert.equal(prior.technicalPassed, false);
      assert.deepEqual(prior.qaSummary.opaqueFrames, [0, 1, 2, 3]);
      // Full 97-frame manifests can exceed the ordinary text tool limit.
      const priorPath = join(root, prior.manifestPath);
      const largeManifest = Buffer.concat([await readFile(priorPath), Buffer.alloc(132_000, ' ')]);
      await writeFile(priorPath, largeManifest);
      const priorSha = sha(largeManifest);
      const retrySource = await snapshotEngineProject(root, false, false);
      const retryInput = {
        ...input, source: retrySource, inventory: { ...input.inventory, sourceSha256: retrySource.sha256 },
        readPreparation: () => ({ sha256: candidate.sha256, opaqueAlpha: {
          outputDir: initial.outputDir, manifestSha256: priorSha,
        } }),
      };
      const retry = gameAssetMotionPrepareFocus(retryInput);
      assert(retry);
      assert.notEqual(retry.key, focus.key);
      const preparation = gameAssetMotionPrepareArguments(retry, { fps: 4 });
      assert('replaces' in preparation);
      assert.equal(preparation.replaces, initial.outputDir);
      assert.equal(preparation.outputDir, initial.outputDir + '-auto-matte');
      assert.deepEqual(gameAssetMotionPrepareArguments(retry, { ...retry.motion.prepareArgs, fps: 4 }), preparation);
      assert.throws(() => gameAssetMotionPrepareArguments(retry, { ...retry.motion.prepareArgs, replaces: 'unrelated' }), /宿主绑定/);
      assert(gameAssetHandoffAllows(retry, 'prepare_game_asset', preparation));
      assert(!gameAssetHandoffAllows(retry, 'prepare_game_asset', { ...preparation, replaces: undefined }));
      assert(!gameAssetHandoffAllows(retry, 'prepare_game_asset', { ...preparation, expectedReplacementManifestSha256: prior.manifestSha256 }));
      assert(!gameAssetHandoffAllows(retry, 'prepare_game_asset', { ...preparation, outputDir: 'unrelated' }));
      assert(!gameAssetHandoffAllows(retry, 'prepare_game_asset', { ...preparation, expectedSourceSha256: sha(Buffer.from('changed video')) }));
      assert(!gameAssetHandoffAllows(retry, 'generate_video', {}));
      const stale = await prepareTool.execute('stale-manifest', {
        ...preparation, expectedReplacementManifestSha256: prior.manifestSha256,
      });
      assert.equal(stale.details.failed, true);
      assert.match((stale.content[0] as { text: string }).text, /清单SHA不匹配/);
      await assert.rejects(access(join(root, preparation.outputDir)));
      const prepared = await prepareTool.execute('bound', preparation);
      assert.equal(prepared.details.failed, undefined, JSON.stringify(prepared.content));
      const result = JSON.parse((prepared.content[0] as { text: string }).text);
      assert.equal(result.frameCount, 4);
      assert.equal(result.technicalPassed, true);
      assert.equal(result.supersedes, initial.outputDir);
      assert.equal(sha(await readFile(priorPath)), priorSha);
      const manifest = JSON.parse(await readFile(join(root, result.manifestPath), 'utf8'));
      assert.equal(manifest.fps, 4);
      assert.equal(manifest.frames.length, 4);
      const centers: number[] = [];
      for (const frame of manifest.frames) {
        assert.equal(frame.durationMs, 250);
        const decoded = await raw(preparation.outputDir + '/' + frame.file);
        assert.equal(
          decoded[3],
          0,
          'green corner is actually transparent, rather than just labeled transparent',
        );
        const opaqueX: number[] = [];
        for (let x = 0; x < 32; x++) if (decoded[(12 * 32 + x) * 4 + 3] >= 200) opaqueX.push(x);
        assert(opaqueX.length > 0, 'the non-key foreground remains visible');
        centers.push(opaqueX[0]);
      }
      assert(
        new Set(centers).size > 1,
        'the output frames follow the actual moving source instead of repeating one generated image',
      );
      const store = new Store(join(root, '..', 'motion-runtime-test.sqlite'));
      try {
        const sessionId = randomUUID();
        const scope = { goalId, contractHash, projectId, sessionId };
        const step: AgentPlan['steps'][number] = {
          id: 'motion-assembly-test', status: 'pending', text: 'Integrate the verified animation',
          editTarget: { path: 'src/game.js', contextPaths: [result.manifestPath] },
          acceptance: 'Trigger it using real browser input.',
        };
        const plan: AgentPlan = {
          ...scope, id: sessionId, objective: 'Replay the effect', revision: 3, updatedAt: new Date().toISOString(),
          steps: [step, { ...step, id: 'current-edit', status: 'in_progress' }],
        };
        store.put('game-asset-motion-plan', input.owner, {
          id: step.id, taskId, manifestSha256: manifestSha, goalId, contractHash,
          stepDefinition: goalDigest([step.id, step.text, step.acceptance, step.editTarget?.path,
            step.editTarget?.symbol, step.editTarget?.contextPaths]),
        });
        const currentSource = await snapshotEngineProject(root, false, false);
        const runtimeInput = {
          ...input, store, plan, scope, source: currentSource, deliveries: [deferred],
          readPrepared: () => ({
            jobId: job.id, ref: sha(Buffer.from('prepare receipt')), sourcePath, sourceSha256: result.sourceSha256,
            manifestPath: result.manifestPath, manifestSha256: result.manifestSha256, fps: result.fps,
            frameCount: result.frameCount, firstVisibleFrame: result.qaSummary.firstVisibleFrame,
            atlasPaths: result.committedFiles.filter(({ path }: { path: string }) => path.includes('/atlas-'))
              .map(({ path }: { path: string }) => path),
          }),
          canInstall: () => true,
        };
        assert.equal(gameAssetMotionRuntimeFocus({ ...runtimeInput, plan: { ...plan, steps: [step] } }), undefined);
        assert.equal(gameAssetMotionRuntimeFocus({ ...runtimeInput, canInstall: () => false }), undefined);
        assert.equal(gameAssetMotionRuntimeFocus({ ...runtimeInput, deliveries: [] }), undefined);
        const threeFocus = gameAssetMotionRuntimeFocus({ ...runtimeInput, engine: 'Three.js' });
        assert(threeFocus);
        const threeArgs = gameAssetMotionPrepareArguments(threeFocus, {});
        assert('mode' in threeArgs);
        assert.equal(threeArgs.mode, 'three-runtime');
        assert(threeFocus.runtime.path.endsWith('/three-atlas.mjs'));
        assert(gameAssetHandoffAllows(threeFocus, 'prepare_game_asset', threeArgs));
        assert(!gameAssetHandoffAllows(threeFocus, 'prepare_game_asset', { ...threeArgs, mode: 'canvas-runtime' }));
        assert(!gameAssetHandoffAllows(threeFocus, 'prepare_game_asset', { ...threeArgs, expectedSourceSha256: '0'.repeat(64) }));
        assert.notEqual(threeFocus.key, gameAssetMotionRuntimeFocus(runtimeInput)?.key);
        assert.equal(gameAssetMotionRuntimeFocus({ ...runtimeInput, engine: 'Three.js', canInstall: () => false }), undefined);
        const runtimeFocus = gameAssetMotionRuntimeFocus(runtimeInput);
        assert(runtimeFocus);
        assert.throws(() => gameAssetMotionPrepareArguments(runtimeFocus, { outputDir: 'somewhere' }), /宿主绑定/u);
        const args = gameAssetMotionPrepareArguments(runtimeFocus, {});
        assert(gameAssetHandoffAllows(runtimeFocus, 'prepare_game_asset', args));
        assert(!gameAssetHandoffAllows(runtimeFocus, 'prepare_game_asset', { ...args, outputDir: 'elsewhere' }));
        assert(claimGameAssetHandoffFocus(store, input.owner, 'native-run', runtimeFocus));
        assert.equal(gameAssetMotionRuntimeFocus(runtimeInput), undefined);
        const installed = await prepareTool.execute('install-bound-runtime', args);
        assert.equal(installed.details.failed, undefined, JSON.stringify(installed.content));
        const module = JSON.parse((installed.content[0] as { text: string }).text);
        assert.equal(module.path, runtimeFocus.runtime.path);
        await mkdir(join(root, 'src'), { recursive: true });
        await writeFile(join(root, 'src/game.js'), 'export function draw() {}');
        const wiringSource = await snapshotEngineProject(root, false, false);
        const drawFile = wiringSource.files.find((file) => file.path === 'src/game.js');
        assert(drawFile);
        const runId = randomUUID();
        store.put('run', input.owner, { id: runId, goalId, projectId, sessionId });
        const zeroProbe: PlaytestJob = {
          id: randomUUID(), runId, projectId, sessionId, goal: 'Exercise attack', requestId: 'real-input-fixture',
          status: 'passed', startedAt: createdAt, endedAt: createdAt, previewId: randomUUID(),
          sourceSha256: wiringSource.sha256, rendering: 'browser-window', steps: 1, inputActions: 1, requestIds: [],
          assertions: [{ field: 'phase', op: 'eq', value: 'battle', observed: 'battle', passed: true }],
          motionProbe: { manifestPath: result.manifestPath, manifestSha256: result.manifestSha256 },
          motionTimeline: { status: 'recorded', observedCalls: 0, retainedCalls: 0, bytes: 1,
            sha256: sha(Buffer.from('zero draws')), bindingProtocol: preparedMotionProtocol },
          resourceLoads: { sourceSha256: wiringSource.sha256, observedFrom: createdAt, observedUntil: createdAt,
            coverage: 'observed', totalRequests: 1, pendingRequests: 0, omittedRequests: 0,
            entries: [{ path: drawFile.path, sha256: drawFile.sha256, httpStatus: 200, requests: 1 }],
            mediaWithoutObservedRequest: { count: 0, examples: [] } },
        };
        const wiringInput = {
          ...runtimeInput, source: wiringSource, tools: ['edit_file', 'update_plan'],
          readRuntime: () => ({ ...module, ref: sha(Buffer.from('actual installation')) }),
          readProbe: () => zeroProbe,
          canEdit: () => true,
        };
        assert.equal(gameAssetMotionWiring({ ...wiringInput, readRuntime: () => undefined }), undefined);
        assert.equal(gameAssetMotionWiring({ ...wiringInput, canEdit: () => false }), undefined);
        assert.equal(gameAssetMotionWiring({ ...wiringInput, readProbe: () => ({ ...zeroProbe, status: 'failed' }) })?.resume, undefined);
        assert.equal(gameAssetMotionWiring({ ...wiringInput, tools: ['update_plan'] }), undefined);
        const whilePlanning = gameAssetMotionWiring({ ...wiringInput, tools: ['update_plan'], planningForAuthorizedWriter: true });
        assert(whilePlanning?.resume);
        const wiring = gameAssetMotionWiring(wiringInput);
        assert(wiring?.resume);
        assert.equal(wiring.work.importSpecifier, '../' + module.path);
        assert.equal(wiring.work.probe?.observedCalls, 0);
        const restored = gameAssetAssemblyPlanArguments(wiring.resume, { assemblyPlanKey: wiring.resume.key });
        assert.deepEqual(restored.steps, [{ ...step, status: 'in_progress' }, { ...plan.steps[1], status: 'pending' }]);
        const activePlan = { ...plan, steps: restored.steps };
        const ordinaryRefresh = { steps: [plan.steps[1]] };
        const rollover = { stepId: step.id, planRevision: plan.revision };
        assert.deepEqual(retainGameAssetAssemblySteps(store, input.owner, scope, activePlan, ordinaryRefresh, rollover), {
          steps: [{ ...plan.steps[1], status: 'pending' }, { ...step, status: 'in_progress' }],
        });
        assert.deepEqual(retainGameAssetAssemblySteps(store, input.owner, scope, activePlan, ordinaryRefresh, {
          ...rollover, planRevision: plan.revision - 1,
        }), { steps: [plan.steps[1], step] });
        const priorClaim = store.get('game-asset-motion-plan', step.id, input.owner);
        assert(claimGameAssetHandoffFocus(store, input.owner, runId, wiring.resume));
        assert.deepEqual(store.get('game-asset-motion-plan', step.id, input.owner), priorClaim);
        assert.equal(gameAssetMotionWiring(wiringInput)?.resume, undefined);
        const newSource = sha(Buffer.from('changed unrelated content'));
        const repeatProbe = { ...zeroProbe, id: randomUUID(), sourceSha256: newSource,
          resourceLoads: { ...zeroProbe.resourceLoads!, sourceSha256: newSource } };
        assert.equal(gameAssetMotionWiring({ ...wiringInput, readProbe: () => repeatProbe })?.resume, undefined);
      } finally {
        store.close();
      }
    }),
);

test('Canvas runtime compiles both verified atlas pages and refuses stale bytes or overwrites', options,
  async (t) => fixture(t, async ({ root, executor }) => {
    const directory = 'prepared motion';
    await mkdir(join(root, directory));
    const atlases = [];
    for (const [index, color] of [[230, 0, 0, 255], [0, 0, 230, 255]].entries()) {
      const png = cell(color as unknown as Pixel).png;
      const file = 'atlas-' + index + '.png';
      await writeFile(join(root, directory, file), png);
      atlases.push({ file, sha256: sha(png), width: 16, height: 16 });
    }
    const sourcePath = directory + '/manifest.json';
    const manifest = Buffer.from(JSON.stringify({
      version: 1, pipelineVersion: 'game-assets-v1', kind: 'ultimate_video', fps: 10,
      atlases,
      frames: atlases.map(({ file }, index) => ({
        index, name: 'frame-' + index, atlas: file, durationMs: 100 + index * 50,
        rect: { x: 0, y: 0, width: 16, height: 16 }, pivot: { x: 8, y: 12 },
      })),
    }));
    await writeFile(join(root, sourcePath), manifest);
    const [tool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
    const args = { mode: 'canvas-runtime', sourcePath, expectedSourceSha256: sha(manifest), outputDir: 'runtime/web' };
    const execute = async (input = args) => {
      const result = await tool.execute('canvas', input);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const installed = await execute();
    assert.equal(installed.protocol, 'lightmao-canvas-animation-v1');
    assert.equal(installed.atlasPages, 2);
    assert.equal(installed.sourceDurationMs, 250);
    const output = join(root, installed.path);
    assert.equal(sha(await readFile(output)), installed.sha256);
    assert.match(await readFile(output, 'utf8'), /prepared%20motion\/atlas-1\.png/u);
    assert.deepEqual(await execute(), installed);
    assert.match((await execute({ ...args, expectedSourceSha256: '0'.repeat(64) })).error, /清单SHA不匹配/u);
    await writeFile(output, 'existing module');
    assert.match((await execute()).error, /已有不同内容/u);
    assert.equal(await readFile(output, 'utf8'), 'existing module');
    await writeFile(join(root, directory, atlases[1].file), 'changed atlas');
    assert.match((await execute({ ...args, outputDir: 'runtime/changed' })).error, /图集SHA不匹配/u);
    await assert.rejects(access(join(root, 'runtime/changed')), { code: 'ENOENT' });
  }),
);

test('pixel-space frame anchors return one normalization hint before writing any assets', options, async (t) =>
  fixture(t, async ({ root, executor }) => {
    const [tool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
    const result = await tool.execute('pixel-anchors', {
      kind: 'sprite_sheet',
      sourcePath: 'sprite.png',
      outputDir: 'assets/animation',
      usage: 'animation',
      frameAnchors: Array.from({ length: 8 }, () => ({ x: 256, y: 448 })),
    });
    const value = JSON.parse((result.content[0] as { text: string }).text);
    assert.deepEqual(result.details, { failed: true });
    assert.equal(value.complete, false);
    assert.match(value.error, /0–1比例.*除以该帧宽和高/u);
    assert(value.error.length < 100);
    await assert.rejects(access(join(root, 'assets')), { code: 'ENOENT' });
  }),
);

test('event audio trims real stereo PCM and keeps the source and conflicting output intact', options, async (t) =>
  fixture(t, async ({ root, executor }) => {
    const sampleRate = 8000;
    const source = Buffer.alloc(44 + sampleRate * 4);
    source.write('RIFF', 0);
    source.writeUInt32LE(source.length - 8, 4);
    source.write('WAVEfmt ', 8);
    source.writeUInt32LE(16, 16);
    source.writeUInt16LE(1, 20);
    source.writeUInt16LE(2, 22);
    source.writeUInt32LE(sampleRate, 24);
    source.writeUInt32LE(sampleRate * 4, 28);
    source.writeUInt16LE(4, 32);
    source.writeUInt16LE(16, 34);
    source.write('data', 36);
    source.writeUInt32LE(source.length - 44, 40);
    for (let i = 44; i < source.length; i += 4) {
      source.writeInt16LE(8192, i);
      source.writeInt16LE(-4096, i + 2);
    }
    await writeFile(join(root, 'source.wav'), source);
    const committed: string[] = [];
    const [tool] = createGameAssetTools({
      root, executor, allowed: ['prepare_game_asset'],
      beforeCommit: async (dir) => { committed.push(dir); },
    });
    const args = {
      mode: 'event-audio', sourcePath: 'source.wav', expectedSourceSha256: sha(source),
      outputDir: 'assets/hit', startMs: 200, durationMs: 300, fadeOutMs: 10,
    };
    const execute = async (overrides: Partial<typeof args> = {}) => {
      const result = await tool.execute('event-audio', { ...args, ...overrides });
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const result = await execute();
    assert.equal(result.path, 'assets/hit/event.wav');
    assert.equal(result.sourceSha256, sha(source));
    assert.equal(result.sourceDurationSeconds, 1);
    assert.equal(result.audio.durationSeconds, 0.3);
    assert.equal(result.audio.frameCount, 2400);
    assert.equal(result.audio.channels, 2);
    assert.deepEqual(committed, ['assets/hit']);
    const outputPath = join(root, result.path);
    const output = await readFile(outputPath);
    assert.equal(result.sha256, sha(output));
    assert.deepEqual(output.subarray(44, 44 + 2320 * 4), source.subarray(44 + 1600 * 4, 44 + 3920 * 4));
    assert.deepEqual(output.subarray(-4), Buffer.alloc(4));
    assert.equal((await execute()).reused, true);
    assert.match((await execute({ expectedSourceSha256: '0'.repeat(64) })).error, /SHA不匹配/u);
    assert.match((await execute({ startMs: 950 })).error, /超出源采样范围/u);
    assert.match((await execute({ durationMs: 310 })).error, /已存在且内容不同/u);
    assert.deepEqual(await readFile(outputPath), output);
    assert.deepEqual(await readFile(join(root, 'source.wav')), source);
  }),
);

test('Web Audio runtime installs through the game asset tool without clobbering files', options, async (t) =>
  fixture(t, async ({ root, executor }) => {
    const [tool] = createGameAssetTools({ root, executor, allowed: ['prepare_game_asset'] });
    const args = { mode: 'web-audio-runtime', outputDir: 'runtime/audio' };
    const execute = async (input = args) => {
      const result = await tool.execute('web-audio-runtime', input);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const installed = await execute();
    assert.equal(installed.protocol, 'lightmao-web-audio-v1');
    assert.equal(installed.path, 'runtime/audio/web-audio.mjs');
    const output = join(root, installed.path);
    const bytes = await readFile(output);
    assert.equal(bytes.length, installed.bytes);
    assert.equal(sha(bytes), installed.sha256);
    assert.deepEqual(await execute(), installed);
    assert.match((await execute({ ...args, outputDir: '../outside' })).error, /资源路径/u);
    await writeFile(output, 'existing module');
    assert.match((await execute()).error, /已有不同内容/u);
    assert.equal(await readFile(output, 'utf8'), 'existing module');
  }),
);

test(
  'an opted-in one-shot fade retains real faint and blank tail frames, but rejects renewed foreground and wrong source bytes',
  options,
  async (t) => fixture(t, async ({ root, executor, raw }) => {
    for (const [name, sequence] of [['fade', [255, 175, 65, 0, 0]], ['reappear', [255, 60, 0, 30, 0]]] as const) {
      for (const [index, alpha] of sequence.entries())
        await writeFile(join(root, `${name}-${index}.png`), rgbaPng(32, 32, (x, y) =>
          x >= 8 && x < 22 && y >= 8 && y < 22 ? [255, 240, 250, alpha] : [0, 0, 0, 0],
        ).png);
      await runMediaProcess(executor, binary!, root, [
        '-v', 'error', '-framerate', '5', '-i', `${name}-%d.png`, '-frames:v', '5',
        '-c:v', 'png', '-pix_fmt', 'rgba', '-threads', '1', `${name}.mov`,
      ]);
    }
    const expectedSourceSha256 = sha(await readFile(join(root, 'fade.mov')));
    const common = {
      sourcePath: 'fade.mov', expectedSourceSha256, kind: 'ultimate_video' as const,
      usage: 'animation' as const, background: 'alpha' as const, fps: 5,
    };
    await assert.rejects(prepareGameAsset({ root, executor, input: {
      ...common, expectedSourceSha256: sha(Buffer.from('changed')), outputDir: 'wrong-source',
    } }), /与本次交接的SHA不符/);
    await assert.rejects(access(join(root, 'wrong-source')));
    const strict = await prepareGameAsset({ root, executor, input: { ...common, outputDir: 'strict' } });
    assert.equal(strict.technicalPassed, false);
    assert.deepEqual(strict.qaSummary.effectFadeOut, {
      firstFrame: 2, lastFrame: 4, faintFrames: [2], emptyFrames: [3, 4], status: 'candidate',
    });
    const allowed = await prepareGameAsset({ root, executor, input: {
      ...common, outputDir: 'approved-fade', effectFadeOut: true, replaces: 'strict',
    } });
    assert.equal(allowed.technicalPassed, true);
    assert.equal(allowed.supersedes, 'strict');
    assert.equal(allowed.qaSummary.effectFadeOut?.status, 'applied');
    assert.deepEqual(allowed.qaSummary.firstVisibleFrame?.bounds, { x: 8, y: 8, width: 14, height: 14 });
    assert.deepEqual(allowed.qaSummary.emptyFrames, []);
    assert.deepEqual(allowed.qaSummary.allEmptyFrames, [3, 4]);
    const manifest = JSON.parse(await readFile(join(root, allowed.manifestPath), 'utf8'));
    assert.equal(manifest.qa.visualAcceptance, 'pending');
    assert.equal(manifest.qa.engineAcceptance, 'not_run');
    assert.equal(manifest.frames.length, 5);
    assert.equal(allowed.qaSummary.firstVisibleFrame?.sha256, manifest.frames[0].sha256);
    assert.equal((await raw('approved-fade/frame-002.png'))[(12 * 32 + 12) * 4 + 3], 65);
    const appeared = await prepareGameAsset({ root, executor, input: {
      ...common, sourcePath: 'reappear.mov', expectedSourceSha256: undefined,
      outputDir: 'reappeared', effectFadeOut: true,
    } });
    assert.equal(appeared.technicalPassed, false);
    assert.equal(appeared.qaSummary.effectFadeOut?.status, 'unverified');
  }),
);

test(
  'a video longer than 128 real output frames is rejected without silent truncation or an output commit',
  options,
  async (t) =>
    fixture(t, async ({ root, executor }) => {
      await runMediaProcess(executor, binary!, root, [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=green:s=32x32:r=1:d=130',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        'long.mp4',
      ]);
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: { sourcePath: 'long.mp4', outputDir: 'too-long', kind: 'ultimate_video', fps: 1 },
        }),
        /128帧|超过128/,
      );
      await assert.rejects(access(join(root, 'too-long')));
    }),
);

test(
  'revocation and cancellation at the final commit boundary leave the project byte-for-byte unchanged',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, sourceSheet }) => {
      await sourceSheet();
      const before = await tree(root);
      let checked = 0;
      const input = {
        sourcePath: 'source.png',
        outputDir: 'denied',
        kind: 'sprite_sheet' as const,
        columns: 2,
        rows: 1,
        background: 'alpha' as const,
      };
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input,
          beforeCommit: async () => {
            checked++;
            throw Error('project permission revoked before commit');
          },
        }),
        /permission revoked/,
      );
      assert.equal(checked, 1);
      assert.deepEqual(await tree(root), before);
      const controller = new AbortController();
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: { ...input, outputDir: 'cancelled' },
          signal: controller.signal,
          beforeCommit: async () => {
            controller.abort(Error('cancelled at final boundary'));
          },
        }),
        /cancelled/,
      );
      assert.deepEqual(
        await tree(root),
        before,
        'cancelled processing cannot return a success receipt or leave a bundle',
      );
    }),
);

test(
  'source/output traversal and reserved output names do not produce a committed bundle',
  options,
  async (t) =>
    fixture(t, async ({ root, executor, sourceSheet }) => {
      await sourceSheet();
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: { sourcePath: '../source.png', outputDir: 'escape', kind: 'sprite_sheet' },
        }),
        /路径/,
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: { sourcePath: 'source.png', outputDir: '../escape', kind: 'sprite_sheet' },
        }),
        /路径/,
      );
      await assert.rejects(
        prepareGameAsset({
          root,
          executor,
          input: {
            sourcePath: 'source.png',
            outputDir: 'reserved',
            kind: 'sprite_sheet',
            names: ['atlas-000'],
          },
        }),
        /保留名称/,
      );
      await assert.rejects(access(join(root, 'reserved')));
    }),
);
