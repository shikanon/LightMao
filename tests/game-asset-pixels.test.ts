import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  encodePng,
  decodePng,
  prepareFrame,
  fitFrameToLimit,
  cropGrid,
  cropGridWithLayout,
  inspectFrameAlpha,
  inspectGridAlpha,
  type RgbaImage,
} from '../apps/agent/game-asset-pixels.ts';
import {
  encodePng as sharedEncode,
  decodePng as sharedDecode,
} from '../packages/shared/rgba-png.ts';
import { motionEdgeReviewWindows } from '../apps/agent/game-asset-qa-summary.ts';

test('edge review separates two real defect intervals and targets their most affected frames', () => {
  const failures = new Map([[23, 37], [24, 599], [25, 511], [26, 247], [27, 57], [39, 43], [40, 48]]);
  const frames = Array.from({ length: 49 }, (_, i) => ({
    edgeTouchPixels: failures.get(i) ?? 0,
    clippedPixels: 0,
  }));
  const windows = motionEdgeReviewWindows(frames, 12, 4.04);
  assert.deepEqual(windows.map(({ firstFrame, lastFrame, peakFrame }) => [firstFrame, lastFrame, peakFrame]),
    [[23, 27, 24], [39, 40, 40]]);
  for (const { candidateWindow, peakFrame } of windows) {
    assert(candidateWindow.startSeconds < peakFrame / 12);
    assert(candidateWindow.startSeconds + candidateWindow.durationSeconds >= peakFrame / 12);
    assert(candidateWindow.startSeconds + candidateWindow.durationSeconds <= 4.04);
    assert.equal(candidateWindow.frameCount, 8);
  }
  assert.deepEqual(motionEdgeReviewWindows(frames.map(() => ({
    edgeTouchPixels: 0, clippedPixels: 0,
  })), 12, 4.04), []);
});

function image(width: number, height: number, color: number[] = [0, 0, 0, 0]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(color, i * 4);
  return { width, height, data };
}
const pixel = (v: RgbaImage, x: number, y: number) => [
  ...v.data.subarray((y * v.width + x) * 4, (y * v.width + x) * 4 + 4),
];
const put = (v: RgbaImage, x: number, y: number, color: number[]) =>
  v.data.set(color, (y * v.width + x) * 4);

test('low-alpha cleanup is opt-in, preserves canvas and stronger RGBA, and records removed edge evidence', () => {
  const source = image(6, 6);
  put(source, 2, 2, [240, 20, 30, 255]);
  put(source, 0, 2, [0, 144, 144, 6]);
  put(source, 3, 3, [30, 80, 100, 5]);
  put(source, 4, 3, [70, 80, 90, 17]);
  const before = new Uint8Array(source.data);
  const retained = prepareFrame(source, { background: 'alpha' });
  assert.deepEqual(retained.image.data, before);
  assert.equal(retained.qa.edgeAlphaMax, 6);
  assert.equal(retained.qa.alphaCleanup, undefined);
  const cleaned = prepareFrame(source, { background: 'alpha', alphaFloor: 6 });
  assert.deepEqual([cleaned.image.width, cleaned.image.height], [6, 6]);
  assert.deepEqual(pixel(cleaned.image, 2, 2), pixel(source, 2, 2));
  assert.deepEqual(pixel(cleaned.image, 4, 3), pixel(source, 4, 3));
  assert.deepEqual(pixel(cleaned.image, 0, 2), [0, 0, 0, 0]);
  assert.deepEqual(pixel(cleaned.image, 3, 3), [0, 0, 0, 0]);
  assert.equal(cleaned.qa.edgeTouchPixels, 0);
  assert.deepEqual(cleaned.qa.translation, { x: 0, y: 0 });
  assert.deepEqual(cleaned.qa.alphaCleanup, {
    floor: 6,
    removedPixels: 2,
    removedEdgePixels: 1,
    maxRemovedAlpha: 6,
    edgeTouchPixelsBefore: 1,
    stage: 'after-matte-and-translation',
  });
  assert.deepEqual(source.data, before);
  for (const alphaFloor of [-1, 0.5, 17, NaN, Infinity])
    assert.throws(() => prepareFrame(source, { background: 'alpha', alphaFloor }), /alphaFloor/);
});

test('low-alpha cleanup cannot erase strong edge contact, alignment clipping, or an all-invisible frame', () => {
  const source = image(6, 6);
  put(source, 0, 2, [200, 100, 30, 255]);
  put(source, 2, 2, [200, 100, 30, 255]);
  const edge = prepareFrame(source, { background: 'alpha', alphaFloor: 16 });
  assert.equal(edge.qa.edgeTouchPixels, 1);
  assert.equal(edge.qa.edgeAlphaMax, 255);
  const moved = prepareFrame(source, {
    background: 'alpha',
    alphaFloor: 16,
    anchor: { x: 0.5, y: 0.5 },
    targetAnchor: { x: 0, y: 0.5 },
  });
  assert.equal(moved.qa.clippedPixels, 2, 'Cleanup must not hide a prior lossy translation');
  assert.equal(moved.qa.empty, true);
  const faint = image(4, 4, [20, 50, 100, 6]);
  const empty = prepareFrame(faint, { background: 'alpha', alphaFloor: 6 });
  assert.equal(empty.qa.empty, true);
  assert.equal(empty.qa.alphaCleanup?.removedPixels, 16);
});

test('whole-cell area downsampling averages premultiplied alpha and does not introduce hidden green', () => {
  const source = image(2, 2, [0, 255, 0, 0]);
  put(source, 0, 0, [255, 0, 0, 255]);
  put(source, 1, 0, [0, 0, 255, 255]);
  const before = new Uint8Array(source.data),
    fitted = fitFrameToLimit(source, 1);
  assert.deepEqual(pixel(fitted, 0, 0), [128, 0, 128, 128]);
  assert.deepEqual(source.data, before);
  assert.equal(fitFrameToLimit(source, 2048), source, 'existing small cells are byte-preserving');
  assert.throws(() => fitFrameToLimit(source, 0));
  assert.throws(() => fitFrameToLimit(source, 2049));
});

test('fractional area coverage keeps both ends and aspect ratio of a portrait without splitting or upscaling', () => {
  const source = image(2, 3, [200, 40, 20, 255]);
  for (let x = 0; x < 2; x++) put(source, x, 2, [20, 40, 200, 255]);
  const fitted = fitFrameToLimit(source, 2);
  assert.deepEqual([fitted.width, fitted.height], [1, 2]);
  assert.deepEqual(pixel(fitted, 0, 0), [200, 40, 20, 255]);
  assert.deepEqual(pixel(fitted, 0, 1), [80, 40, 140, 255]);
});

test('named tile QA distinguishes hidden RGB from actual Alpha and ignores explicitly unused tail cells', () => {
  const source = image(24, 16, [200, 80, 30, 0]);
  for (const index of [0, 3, 4])
    put(source, (index % 3) * 8 + 4, Math.floor(index / 3) * 8 + 4, [20, 190, 240, 255]);
  const before = new Uint8Array(source.data);
  const qa = inspectGridAlpha(source, {
    columns: 3,
    rows: 2,
    count: 5,
    names: ['sword', 'lightning', 'meteor', 'shield', 'heal'],
  });
  assert.equal(qa.visibilityPassed, false);
  assert.deepEqual(
    qa.unexpectedEmptyTiles.map((tile) => [tile.index, tile.cell, tile.name, tile.hiddenRgbPixels]),
    [
      [1, 2, 'lightning', 64],
      [2, 3, 'meteor', 64],
    ],
  );
  assert.deepEqual(qa.tiles[1].sourceRect, { x: 8, y: 0, width: 8, height: 8 });
  assert.deepEqual(qa.tiles[2].visibleBounds, null);
  assert.equal(qa.tiles[1].alphaMax, 0);
  assert.deepEqual(qa.ignoredTrailingIndices, [5]);
  assert.deepEqual(qa.visualAcceptance, 'not_assessed');
  assert.deepEqual(source.data, before, 'Inspection never edits hidden RGB or alpha');
  for (const index of [1, 2]) put(source, index * 8 + 4, 4, [20, 190, 240, 128]);
  const visible = inspectGridAlpha(source, { columns: 3, rows: 2, count: 5 });
  assert.equal(visible.visibilityPassed, true, 'Unused sixth cell remains transparent');
  assert.equal(visible.tiles[1].strongVisiblePixels, 1);
  assert.equal(visible.tiles[1].partialAlphaPixels, 1);
  assert.equal(visible.tiles[1].alphaWeightedCoverage, 128 / (64 * 255));
});

test('animation empty phases require explicit indexed reasons and a genuinely visible phase', () => {
  const source = image(16, 8, [70, 100, 240, 0]);
  put(source, 4, 4, [70, 100, 240, 255]);
  assert.equal(inspectGridAlpha(source, { columns: 2, rows: 1 }).visibilityPassed, false);
  assert.throws(
    () =>
      inspectGridAlpha(source, {
        columns: 2,
        rows: 1,
        allowedEmptyFrames: [{ index: 1, reason: 'recovery' }],
      }),
    /animation/,
  );
  const qa = inspectGridAlpha(source, {
    columns: 2,
    rows: 1,
    usage: 'animation',
    allowedEmptyFrames: [{ index: 1, reason: 'recovery' }],
  });
  assert.equal(qa.visibilityPassed, true);
  assert.equal(qa.tiles[1].empty, true, 'The raw empty fact is never hidden by the allowance');
  assert.deepEqual(qa.allowedEmptyTiles, [{ index: 1, name: 'tile-1', reason: 'recovery' }]);
  assert.throws(
    () =>
      inspectGridAlpha(source, {
        columns: 2,
        rows: 1,
        usage: 'animation',
        allowedEmptyFrames: [{ index: 2, reason: 'outside' }],
      }),
    /index/,
  );
  assert.throws(
    () =>
      inspectGridAlpha(source, {
        columns: 2,
        rows: 1,
        usage: 'animation',
        allowedEmptyFrames: [
          { index: 1, reason: 'one' },
          { index: 1, reason: 'duplicate' },
        ],
      }),
    /index/,
  );
  const empty = image(16, 8, [30, 80, 200, 0]);
  assert.equal(
    inspectGridAlpha(empty, {
      columns: 2,
      rows: 1,
      usage: 'animation',
      allowedEmptyFrames: [
        { index: 0, reason: 'start' },
        { index: 1, reason: 'end' },
      ],
    }).visibilityPassed,
    false,
  );
  assert.equal(inspectFrameAlpha(empty).hiddenRgbPixels, 128);
  assert.equal(inspectFrameAlpha(empty).visiblePixels, 0);
});
function chunk(name: string | Buffer, data = Buffer.alloc(0)) {
  const type = Buffer.isBuffer(name) ? name : Buffer.from(name),
    result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.set(type, 4);
  result.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, data])) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}
function ihdr(width = 1, height = 1, color = 6, depth = 8, interlace = 0) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width);
  data.writeUInt32BE(height, 4);
  data[8] = depth;
  data[9] = color;
  data[12] = interlace;
  return chunk('IHDR', data);
}
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const png = (...chunks: Buffer[]) => Buffer.concat([signature, ...chunks]);
const simplePng = (raw = Buffer.from([0, 20, 30, 40, 255]), header = ihdr()) =>
  png(header, chunk('IDAT', deflateSync(raw)), chunk('IEND'));

test('lossless PNG preserves hidden RGB and fractional alpha; shared exports are the same codec', () => {
  assert.equal(sharedEncode, encodePng);
  assert.equal(sharedDecode, decodePng);
  const source = image(7, 5);
  for (let at = 0; at < source.data.length; at++) source.data[at] = (at * 43) % 256;
  const encoded = encodePng(source),
    decoded = decodePng(encoded);
  assert.deepEqual(decoded, source);
  assert.notEqual(decoded.data, source.data);
  assert.deepEqual([...source.data], [...decoded.data]);
  const largestEdge = image(4096, 1, [9, 13, 17, 71]);
  assert.deepEqual(decodePng(encodePng(largestEdge)), largestEdge);
});

test('PNG accepts independently encoded RGB/RGBA filters 0..4 and RGB tRNS', () => {
  for (const channels of [3, 4]) {
    const width = 4,
      height = 5,
      stride = width * channels,
      values = Buffer.from(Array.from({ length: stride * height }, (_, at) => (at * 31) % 256)),
      raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
      raw[y * (stride + 1)] = y;
      for (let x = 0; x < stride; x++) {
        const at = y * stride + x,
          left = x >= channels ? values[at - channels] : 0,
          up = y ? values[at - stride] : 0,
          ul = y && x >= channels ? values[at - stride - channels] : 0;
        const p = left + up - ul,
          distances = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - ul)],
          paeth =
            distances[0] <= distances[1] && distances[0] <= distances[2]
              ? left
              : distances[1] <= distances[2]
                ? up
                : ul;
        const prediction = [0, left, up, Math.floor((left + up) / 2), paeth][y];
        raw[y * (stride + 1) + x + 1] = (values[at] - prediction) & 255;
      }
    }
    const decoded = decodePng(
      png(
        ihdr(width, height, channels === 4 ? 6 : 2),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND'),
      ),
    );
    for (let i = 0; i < width * height; i++)
      assert.deepEqual(
        [...decoded.data.subarray(i * 4, i * 4 + 4)],
        [
          ...values.subarray(i * channels, i * channels + 3),
          channels === 4 ? values[i * channels + 3] : 255,
        ],
      );
  }
  const key = Buffer.from([0, 20, 0, 30, 0, 40]);
  assert.deepEqual(
    pixel(
      decodePng(
        png(
          ihdr(1, 1, 2),
          chunk('tRNS', key),
          chunk('IDAT', deflateSync(Buffer.from([0, 20, 30, 40]))),
          chunk('IEND'),
        ),
      ),
      0,
      0,
    ),
    [20, 30, 40, 0],
  );
});

test('existing real alpha survives auto/alpha/chroma, even with maximum feather; no content recentring', () => {
  const source = image(5, 5, [11, 255, 22, 0]);
  put(source, 0, 3, [23, 169, 45, 137]);
  put(source, 1, 3, [200, 30, 40, 255]);
  const before = new Uint8Array(source.data);
  for (const background of ['auto', 'alpha', 'chroma'] as const) {
    const result = prepareFrame(source, { background, feather: 2 });
    assert.deepEqual(result.image.data, source.data);
    assert.deepEqual(result.qa.translation, { x: 0, y: 0 });
    assert.equal(result.qa.alphaMin, 0);
    assert.equal(result.qa.alphaMax, 255);
    assert.equal(result.qa.foregroundRatio, 2 / 25);
    assert.equal(result.qa.transparentRatio, 23 / 25);
    assert.equal(result.qa.edgeTouchPixels, 1);
    assert.equal(result.qa.empty, false);
  }
  assert.deepEqual(source.data, before, 'Source bytes remain intact');
  assert.deepEqual(
    prepareFrame(source, { background: 'auto', targetAnchor: { x: 0.5, y: 0.5 } }).image,
    source,
    'A pivot alone never guesses a source anchor',
  );
});

test('green screen creates a smooth matte and removes edge green spill without changing red/blue detail', () => {
  const source = image(7, 7, [0, 255, 0, 255]);
  for (let y = 2; y < 5; y++) for (let x = 2; x < 5; x++) put(source, x, y, [230, 20, 40, 255]);
  put(source, 1, 3, [90, 200, 40, 255]);
  const { image: result, qa } = prepareFrame(source, { background: 'auto', feather: 0 });
  assert.deepEqual(pixel(result, 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(pixel(result, 3, 3), [230, 20, 40, 255]);
  const edge = pixel(result, 1, 3);
  assert(edge[3] > 0 && edge[3] < 255);
  assert(edge[1] <= Math.max(edge[0], edge[2]));
  assert.equal(edge[0], 90);
  assert.equal(edge[2], 40);
  assert.equal(qa.alphaMin, 0);
  assert.equal(qa.alphaMax, 255);
  assert.equal(qa.edgeTouchPixels, 0);
  assert.equal(qa.empty, false);
  assert.equal(source.data[1], 255, 'Keying does not mutate the source');
});

test('normalized chroma keys dark/bright green identically and preserves white clothing, gray, black and dark blue hair', () => {
  const bright = image(7, 7, [0, 255, 0, 255]),
    dark = image(7, 7, [0, 155, 0, 255]);
  const foreground = [
    [255, 255, 255, 255],
    [120, 123, 121, 255],
    [0, 0, 0, 255],
    [2, 7, 3, 255],
    [6, 9, 31, 255],
  ];
  for (let i = 0; i < foreground.length; i++) {
    put(bright, i + 1, 3, foreground[i]);
    put(dark, i + 1, 3, foreground[i]);
  }
  assert.throws(
    () => prepareFrame(dark, { background: 'auto', feather: 0 }),
    /边界/,
    'Default RGB behavior is unchanged',
  );
  const a = prepareFrame(bright, { background: 'auto', keyMetric: 'chroma', feather: 0 }),
    b = prepareFrame(dark, { background: 'auto', keyMetric: 'chroma', feather: 0 });
  assert.deepEqual(a.image, b.image);
  const { matteDiagnostics: brightDiagnostic, ...brightQa } = a.qa,
    { matteDiagnostics: darkDiagnostic, ...darkQa } = b.qa;
  assert.deepEqual(brightQa, darkQa);
  assert.equal(brightDiagnostic?.observedBoundaryColor, '#00ff00');
  assert.equal(darkDiagnostic?.observedBoundaryColor, '#009b00');
  assert.equal(brightDiagnostic?.outcome, 'no_key_residual');
  assert.equal(darkDiagnostic?.outcome, 'no_key_residual');
  assert.deepEqual(pixel(b.image, 0, 0), [0, 0, 0, 0]);
  for (let i = 0; i < foreground.length; i++)
    assert.deepEqual(pixel(b.image, i + 1, 3), foreground[i]);
  // Even permissive key thresholds must not erase neutral foreground colors.
  const neutral = image(5, 5, [0, 155, 0, 255]);
  for (let i = 0; i < 4; i++) put(neutral, i, 2, foreground[i]);
  const guarded = prepareFrame(neutral, {
    background: 'chroma',
    keyMetric: 'chroma',
    similarity: 1,
    feather: 0,
  }).image;
  for (let i = 0; i < 4; i++) assert.deepEqual(pixel(guarded, i, 2), foreground[i]);
});

test('normalized chroma produces equal soft alpha across brightness-scaled green edges and removes green spill', () => {
  const bright = image(5, 5, [0, 255, 0, 255]),
    dark = image(5, 5, [0, 155, 0, 255]);
  put(bright, 2, 2, [40, 160, 20, 255]);
  put(dark, 2, 2, [20, 80, 10, 255]);
  const a = prepareFrame(bright, { background: 'chroma', keyMetric: 'chroma', feather: 0 }).image,
    b = prepareFrame(dark, { background: 'chroma', keyMetric: 'chroma', feather: 0 }).image;
  const edgeA = pixel(a, 2, 2),
    edgeB = pixel(b, 2, 2);
  assert(edgeA[3] > 0 && edgeA[3] < 255);
  assert.equal(edgeA[3], edgeB[3]);
  assert.deepEqual(edgeA.slice(0, 3), [40, 40, 20]);
  assert.deepEqual(edgeB.slice(0, 3), [20, 20, 10]);
  const existing = image(2, 2, [0, 155, 0, 91]);
  assert.deepEqual(
    prepareFrame(existing, { background: 'chroma', keyMetric: 'chroma', feather: 2 }).image,
    existing,
    'Real alpha remains untouched by the new metric',
  );
  assert.throws(
    () => prepareFrame(bright, { background: 'chroma', keyMetric: 'chroma', keyColor: '#000000' }),
    /非近黑/,
  );
});

test('feather acts only on generated alpha and never blurs RGB or adds an exact-key halo', () => {
  const source = image(7, 7, [0, 255, 0, 255]);
  for (let y = 2; y < 5; y++) for (let x = 2; x < 5; x++) put(source, x, y, [230, 20, 40, 255]);
  const sharp = prepareFrame(source, { background: 'chroma', feather: 0 }).image,
    feathered = prepareFrame(source, { background: 'chroma', feather: 1 }).image;
  for (let at = 0; at < source.data.length; at += 4)
    assert.deepEqual(
      [...feathered.data.subarray(at, at + 3)],
      [...sharp.data.subarray(at, at + 3)],
    );
  assert.equal(pixel(feathered, 0, 0)[3], 0);
  assert.equal(pixel(feathered, 3, 3)[3], 255);
  assert(pixel(feathered, 2, 3)[3] > 0 && pixel(feathered, 2, 3)[3] < 255);
});

test('opaque non-key auto is rejected, interior key is insufficient for auto, and empty mattes are reported honestly', () => {
  const opaque = image(5, 5, [230, 20, 40, 255]);
  assert.throws(() => prepareFrame(opaque, { background: 'auto' }), /边界/);
  assert.throws(() => prepareFrame(opaque, { background: 'chroma' }), /没有可确认/);
  assert(
    prepareFrame(opaque, { background: 'alpha' }).qa.warnings.some((v) => v.includes('不透明')),
  );
  put(opaque, 2, 2, [0, 255, 0, 255]);
  assert.throws(() => prepareFrame(opaque, { background: 'auto' }), /边界/);
  assert.equal(pixel(prepareFrame(opaque, { background: 'chroma', feather: 0 }).image, 2, 2)[3], 0);
  const empty = prepareFrame(image(5, 5, [0, 255, 0, 255]), { background: 'auto' });
  assert.equal(empty.qa.empty, true);
  assert.equal(empty.qa.foregroundRatio, 0);
  assert.equal(empty.qa.transparentRatio, 1);
  assert.equal(empty.qa.edgeTouchPixels, 0);
  assert.equal(empty.qa.alphaMax, 0);
});

test('explicit normalized anchors translate by integer canvas pixels and count clipped foreground, not transparent padding', () => {
  const source = image(5, 5);
  put(source, 0, 3, [230, 20, 40, 255]);
  const moved = prepareFrame(source, {
    background: 'alpha',
    anchor: { x: 0, y: 0.6 },
    targetAnchor: { x: 0.4, y: 0.2 },
  });
  assert.deepEqual(moved.qa.translation, { x: 2, y: -2 });
  assert.equal(moved.qa.clippedPixels, 0);
  assert.deepEqual(pixel(moved.image, 2, 1), [230, 20, 40, 255]);
  assert.equal(moved.image.width, 5);
  assert.equal(moved.image.height, 5);
  assert.deepEqual(
    prepareFrame(source, {
      background: 'alpha',
      anchor: { x: 0.5, y: 0.5 },
      targetAnchor: { x: 0.49, y: 0.49 },
    }).qa.translation,
    { x: 0, y: 0 },
  );
  const lost = prepareFrame(source, {
    background: 'alpha',
    anchor: { x: 1, y: 0 },
    targetAnchor: { x: 0, y: 0 },
  });
  assert.deepEqual(lost.qa.translation, { x: -5, y: 0 });
  assert.equal(lost.qa.clippedPixels, 1);
  assert.equal(lost.qa.empty, true);
  assert(lost.qa.warnings.some((v) => v.includes('裁掉')));
  const corner = prepareFrame(image(1, 1, [2, 3, 4, 255]), { background: 'alpha' });
  assert.equal(corner.qa.edgeTouchPixels, 1, 'Corner pixels are counted only once');
});

test('grid crop is row-major, accounts for margin and spacing, permits non-square cells and owns output buffers', () => {
  const source = image(9, 7);
  for (let y = 0; y < 7; y++) for (let x = 0; x < 9; x++) put(source, x, y, [x, y, 99, 255]);
  const frames = cropGrid(source, { columns: 2, rows: 2, count: 3, margin: 1, spacing: 1 });
  assert.equal(frames.length, 3);
  for (const f of frames) assert.deepEqual([f.width, f.height], [3, 2]);
  assert.deepEqual(pixel(frames[0], 0, 0), [1, 1, 99, 255]);
  assert.deepEqual(pixel(frames[1], 0, 0), [5, 1, 99, 255]);
  assert.deepEqual(pixel(frames[2], 2, 1), [3, 5, 99, 255]);
  frames[0].data[0] = 255;
  assert.equal(pixel(source, 1, 1)[0], 1);
  assert.throws(() => cropGrid(source, { columns: 2, rows: 2 }), /严格整除/);
  assert.throws(
    () => cropGrid(source, { columns: 2, rows: 2, count: 5, margin: 1, spacing: 1 }),
    /count/,
  );
  assert.throws(() => cropGrid(source, { columns: 2, rows: 2, count: 0 }), /count/);
  assert.throws(() => cropGrid(source, { columns: 0, rows: 2 }), /columns/);
  assert.throws(() => cropGrid(source, { columns: 2, rows: 2, spacing: -1 }), /spacing/);
  const tiny = image(100, 100);
  assert.throws(() => cropGrid(tiny, { columns: 100, rows: 100 }), /4096帧/);
  assert.equal(cropGrid(tiny, { columns: 100, rows: 100, count: 1 }).length, 1);
});

function assertSourcePixels(source: RgbaImage, frames: RgbaImage[], origins: [number, number][]) {
  assert.equal(frames.length, origins.length);
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index],
      [left, top] = origins[index];
    for (let y = 0; y < frame.height; y++) {
      const start = ((top + y) * source.width + left) * 4;
      assert.deepEqual(
        frame.data.subarray(y * frame.width * 4, (y + 1) * frame.width * 4),
        source.data.subarray(start, start + frame.width * 4),
        'Every retained RGBA byte is copied unchanged from its original coordinates',
      );
    }
  }
}
const visiblePixels = (image: RgbaImage) =>
  image.data.reduce((count, value, at) => count + Number(at % 4 === 3 && value > 0), 0);

test('a 2048px five-column sheet discards only three fully transparent right columns without resampling or losing foreground', () => {
  const source = image(2048, 4, [91, 73, 59, 0]);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 2045; x++) put(source, x, y, [x % 256, y * 37, 93, ((x + y) % 255) + 1]);
  const before = new Uint8Array(source.data),
    { frames, layout } = cropGridWithLayout(source, { columns: 5, rows: 1 });
  assert.deepEqual(layout, {
    sourceSize: { width: 2048, height: 4 },
    effectiveSize: { width: 2045, height: 4 },
    frameSize: { width: 409, height: 4 },
    columns: 5,
    rows: 1,
    count: 5,
    margin: 0,
    spacing: 0,
    trimRight: 3,
    trimBottom: 0,
    trimPolicy: 'zero-alpha-inner-right-bottom',
  });
  assertSourcePixels(source, frames, [
    [0, 0],
    [409, 0],
    [818, 0],
    [1227, 0],
    [1636, 0],
  ]);
  assert.equal(
    frames.reduce((total, frame) => total + visiblePixels(frame), 0),
    visiblePixels(source),
  );
  assert.deepEqual(source.data, before, 'The original source is never cropped or mutated');
  assert.deepEqual(
    cropGrid(source, { columns: 5, rows: 1 }),
    frames,
    'Existing callers keep the array API',
  );
});

test('a bottom remainder is accepted only as zero-alpha padding and preserves row-major source pixels', () => {
  const source = image(6, 8, [33, 77, 99, 0]);
  for (let y = 0; y < 6; y++)
    for (let x = 0; x < 6; x++) put(source, x, y, [x * 31, y * 23, 91, 127 + x]);
  const before = new Uint8Array(source.data),
    { frames, layout } = cropGridWithLayout(source, { columns: 2, rows: 3 });
  assert.deepEqual(layout.frameSize, { width: 3, height: 2 });
  assert.deepEqual(layout.effectiveSize, { width: 6, height: 6 });
  assert.equal(layout.trimRight, 0);
  assert.equal(layout.trimBottom, 2);
  assertSourcePixels(source, frames, [
    [0, 0],
    [3, 0],
    [0, 2],
    [3, 2],
    [0, 4],
    [3, 4],
  ]);
  assert.equal(
    frames.reduce((total, frame) => total + visiblePixels(frame), 0),
    visiblePixels(source),
  );
  assert.deepEqual(source.data, before);
});

test('visible or even alpha=1 pixels anywhere in right/bottom remainders are rejected, including the corner and unrequested rows', () => {
  for (const [x, y] of [
    [8, 4],
    [2, 7],
    [8, 7],
  ])
    for (const alpha of [1, 127, 255]) {
      const source = image(9, 8, [3, 17, 83, 0]);
      put(source, x, y, [10, 30, 60, alpha]);
      assert.throws(
        () => cropGridWithLayout(source, { columns: 2, rows: 3, count: 1 }),
        /严格整除.*Alpha严格为0/,
        `Cannot discard nonzero alpha ${alpha} at ${x},${y}, even outside requested count`,
      );
    }
});

test('transparent remainder handling preserves explicit margin/spacing and checks inside the trailing margin', () => {
  const source = image(20, 18, [30, 70, 99, 255]);
  for (let y = 2; y < 16; y++)
    for (let x = 2; x < 18; x++)
      put(source, x, y, [x * 7, y * 11, 83, x >= 16 || y >= 15 ? 0 : 191]);
  const before = new Uint8Array(source.data),
    { frames, layout } = cropGridWithLayout(source, { columns: 3, rows: 2, margin: 2, spacing: 1 });
  assert.deepEqual(layout.frameSize, { width: 4, height: 6 });
  assert.deepEqual(layout.sourceSize, { width: 20, height: 18 });
  assert.deepEqual(layout.effectiveSize, { width: 18, height: 17 });
  assert.deepEqual(
    [layout.trimRight, layout.trimBottom, layout.margin, layout.spacing],
    [2, 1, 2, 1],
  );
  assertSourcePixels(source, frames, [
    [2, 2],
    [7, 2],
    [12, 2],
    [2, 9],
    [7, 9],
    [12, 9],
  ]);
  assert.deepEqual(source.data, before, 'Colored declared margins/gutters are not rewritten');
  for (let y = 0; y < source.height; y++)
    for (let x = 18; x < source.width; x++) put(source, x, y, [11, 23, 47, 0]);
  put(source, 17, 6, [50, 70, 90, 1]);
  assert.throws(
    () => cropGrid(source, { columns: 3, rows: 2, margin: 2, spacing: 1 }),
    /Alpha严格为0/,
    'Transparent physical outer margin cannot hide a visible inner remainder pixel',
  );
});

test('PNG rejects corrupt CRC, invalid dimensions/formats/chunks, truncation, filter errors and decompression bombs', () => {
  const corrupt = simplePng();
  corrupt[16] ^= 1;
  assert.throws(() => decodePng(corrupt), /CRC/);
  for (const h of [
    ihdr(0),
    ihdr(4097),
    ihdr(1, 4097),
    ihdr(1, 1, 6, 16),
    ihdr(1, 1, 3),
    ihdr(1, 1, 6, 8, 1),
  ])
    assert.throws(() => decodePng(simplePng(undefined, h)), /尺寸|只支持/);
  assert.throws(() => decodePng(simplePng(Buffer.from([5, 20, 30, 40, 255]))), /滤波/);
  assert.throws(() => decodePng(simplePng(Buffer.from([0, 20, 30]))), /解压长度/);
  assert.throws(() => decodePng(simplePng(Buffer.alloc(1024 * 1024))), /解压长度/);
  assert.throws(
    () =>
      decodePng(
        png(
          ihdr(),
          chunk(
            'IDAT',
            Buffer.concat([
              deflateSync(Buffer.from([0, 20, 30, 40, 255])),
              Buffer.from('trailing-zlib-bytes'),
            ]),
          ),
          chunk('IEND'),
        ),
      ),
    /解压长度/,
  );
  assert.throws(() => decodePng(simplePng().subarray(0, -3)), /截断|越界/);
  assert.throws(() => decodePng(Buffer.concat([simplePng(), Buffer.from([0])])), /尾随/);
  const badLength = Buffer.from(simplePng());
  badLength.writeUInt32BE(0xffffffff, 8);
  assert.throws(() => decodePng(badLength), /越界/);
  assert.throws(
    () =>
      decodePng(
        png(
          chunk(Buffer.from([0xc9, 72, 68, 82]), ihdr().subarray(8, -4)),
          chunk('IDAT', deflateSync(Buffer.alloc(5))),
          chunk('IEND'),
        ),
      ),
    /分块类型/,
  );
  const compressed = deflateSync(Buffer.alloc(5));
  assert.throws(
    () =>
      decodePng(
        png(
          ihdr(),
          chunk('IDAT', compressed.subarray(0, 2)),
          chunk('zzZz'),
          chunk('IDAT', compressed.subarray(2)),
          chunk('IEND'),
        ),
      ),
    /顺序/,
  );
  assert.throws(
    () =>
      decodePng(
        png(ihdr(), chunk('ZZZZ'), chunk('IDAT', deflateSync(Buffer.alloc(5))), chunk('IEND')),
      ),
    /关键分块/,
  );
  assert.throws(
    () =>
      decodePng(
        png(ihdr(), chunk('acTL'), chunk('IDAT', deflateSync(Buffer.alloc(5))), chunk('IEND')),
      ),
    /动画/,
  );
  assert.throws(
    () =>
      decodePng(
        png(
          ihdr(),
          ...Array.from({ length: 4096 }, () => chunk('zzZz')),
          chunk('IDAT', deflateSync(Buffer.alloc(5))),
          chunk('IEND'),
        ),
      ),
    /分块数量/,
  );
  assert.throws(() => encodePng({ width: 4097, height: 1, data: new Uint8Array() }), /尺寸/);
  assert.throws(() => encodePng({ width: 1, height: 1, data: new Uint8Array(3) }), /长度/);
});

test('pixel options reject nonfinite/out-of-range inputs before processing', () => {
  const source = image(2, 2);
  for (const bad of [
    { similarity: NaN },
    { similarity: -1 },
    { blend: 2 },
    { feather: 3 },
    { keyColor: 'green' },
    { keyMetric: 'unknown' },
    { anchor: { x: 2, y: 0 } },
    { targetAnchor: { x: Infinity, y: 0 } },
    { similarity: null },
    { feather: null },
  ])
    assert.throws(() => prepareFrame(source, { background: 'alpha', ...bad } as any));
});

test('codec interoperates with actual local FFmpeg RGB/RGBA PNG and raw RGBA decoding', (t) => {
  const binary = [
    process.env.LIGHTMAO_FFMPEG_PATH,
    join(homedir(), '.local/pylibs/imageio_ffmpeg/binaries/ffmpeg-macos-aarch64-v7.1'),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
  ].find((v): v is string => !!v && existsSync(v));
  if (!binary) {
    t.skip('No installed FFmpeg; no download requested');
    return;
  }
  for (const format of ['rgb24', 'rgba']) {
    const bytes = execFileSync(
      binary,
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=4x4:d=0.04',
        '-frames:v',
        '1',
        '-pix_fmt',
        format,
        '-f',
        'image2pipe',
        '-c:v',
        'png',
        'pipe:1',
      ],
      { maxBuffer: 1024 * 1024 },
    );
    const decoded = decodePng(bytes);
    assert.deepEqual([decoded.width, decoded.height], [4, 4]);
    const p = pixel(decoded, 0, 0);
    assert(p[0] > 240 && p[1] < 5 && p[2] < 5);
    assert.equal(p[3], 255);
  }
  const source = image(3, 2, [31, 63, 127, 119]);
  put(source, 0, 0, [255, 0, 100, 0]);
  const raw = execFileSync(
    binary,
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { input: encodePng(source), maxBuffer: 1024 * 1024 },
  );
  assert.deepEqual([...raw], [...source.data]);
});
