import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareFrame, type RgbaImage } from '../apps/agent/game-asset-pixels.ts';

function fixture(background: number[]) {
  const image: RgbaImage = { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4) };
  for (let i = 0; i < 32 * 32; i++) image.data.set([...background, 255], i * 4);
  for (let y = 10; y < 22; y++)
    for (let x = 10; x < 22; x++) image.data.set([240, 200, 220, 255], (y * 32 + x) * 4);
  return image;
}
test('matte diagnostics distinguish coherent wrong-key residue, preserve original pixels, and do not auto-accept or re-key', () => {
  const source = fixture([3, 193, 65]);
  source.data.set([0, 255, 0, 255], 0); // One exact-key pixel allows the requested processing.
  const original = new Uint8Array(source.data);
  const result = prepareFrame(source, { background: 'chroma', feather: 0 });
  assert.equal(result.qa.matteDiagnostics?.suggestedKeyColor, '#03c141');
  assert.equal(result.qa.matteDiagnostics?.outcome, 'possible_key_mismatch');
  assert(result.qa.edgeTouchPixels > 100, 'diagnosis must not make the failing matte pass');
  assert.equal(result.qa.matteDiagnostics?.semanticAcceptance, 'not_assessed');
  assert.match(result.qa.warnings.join('\n'), /margin.*不是增加留白/);
  assert.deepEqual(source.data, original);
  const explicit = prepareFrame(source, { background: 'chroma', keyColor: '#03c141', feather: 0 });
  assert(explicit.qa.edgeTouchPixels < result.qa.edgeTouchPixels);
  assert(explicit.qa.strongVisiblePixels >= 144, 'the non-key subject survives');
});
test('a completely mismatched key fails with a diagnostic instead of fabricating alpha', () => {
  assert.throws(
    () => prepareFrame(fixture([3, 193, 65]), { background: 'chroma' }),
    /keyColor:#03c141/,
  );
});
test('mixed boundary colors, neutral edges and true transparent inputs do not get an automatic key recommendation', () => {
  for (const color of [
    [120, 120, 120],
    [210, 20, 20],
  ]) {
    const source = fixture(color);
    source.data.set([0, 255, 0, 255], 0);
    assert.equal(
      prepareFrame(source, { background: 'chroma' }).qa.matteDiagnostics?.suggestedKeyColor,
      undefined,
    );
  }
  const mixed = fixture([3, 193, 65]);
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 16; x++) mixed.data.set([20, 20, 220, 255], (y * 32 + x) * 4);
  mixed.data.set([0, 255, 0, 255], 0);
  assert.equal(
    prepareFrame(mixed, { background: 'chroma' }).qa.matteDiagnostics?.suggestedKeyColor,
    undefined,
  );
  mixed.data[3] = 0;
  const preserved = prepareFrame(mixed, { background: 'chroma' });
  assert.equal(preserved.qa.matteDiagnostics, undefined);
  assert.deepEqual(preserved.image.data, mixed.data);
});
test('a correctly keyed subject touching the edge still reports its real crop risk', () => {
  const source = fixture([0, 255, 0]);
  for (let x = 0; x < 32; x++) source.data.set([255, 0, 0, 255], x * 4);
  const result = prepareFrame(source, { background: 'chroma', feather: 0 });
  assert.equal(result.qa.edgeTouchPixels, 32);
  assert.equal(result.qa.matteDiagnostics?.suggestedKeyColor, undefined);
  assert.match(result.qa.warnings.join('\n'), /裁边/);
});

test('static matte cleanup removes only bounded isolated partial components', () => {
  const source = fixture([0, 255, 0]);
  const at = (x: number, y: number) => (y * source.width + x) * 4;
  const partial = [36, 219, 36, 255];
  for (const [x, y] of [[0, 4], [4, 8], [5, 9], [9, 9]]) {
    source.data.set(partial, at(x, y));
  }
  source.data.set([255, 250, 245, 255], at(2, 27));
  const options = { background: 'chroma', similarity: 0.1, blend: 0.12, feather: 0 } as const;
  const before = prepareFrame(source, options);
  const after = prepareFrame(source, { ...options, matteSpeckMaxPixels: 1 });
  const alpha = (v: typeof after, x: number, y: number) => v.image.data[at(x, y) + 3];
  assert(alpha(before, 0, 4) > 0 && alpha(before, 0, 4) < 255);
  assert.equal(alpha(after, 0, 4), 0);
  assert.equal(alpha(after, 4, 8), alpha(before, 4, 8), 'diagonal pixels share one component');
  assert.equal(alpha(after, 9, 9), alpha(before, 9, 9), 'diagonally attached to opaque foreground');
  assert.equal(alpha(after, 2, 27), 255);
  assert.deepEqual(after.qa.matteDiagnostics?.speckCleanup, {
    maxPixels: 1,
    removedComponents: 1,
    removedPixels: 1,
  });
});

test('explicit green-screen calibration requires consistent corners and preserves true Alpha', () => {
  const source = fixture([26, 226, 69]);
  const interior = (16 * source.width + 16) * 4;
  source.data.set([26, 226, 69, 255], interior);
  const original = new Uint8Array(source.data);
  const calibrated = prepareFrame(source, {
    background: 'chroma',
    keyColor: 'sample-green',
    feather: 0,
  });
  assert.equal(calibrated.qa.edgeTouchPixels, 0);
  assert.equal(calibrated.qa.strongVisiblePixels, 144);
  assert.deepEqual(calibrated.qa.matteDiagnostics?.calibration, {
    mode: 'sample-green',
    keyColor: '#1ae245',
    sampledBoundaryPixels: 124,
    coherentBoundaryFraction: 1,
    protectedInteriorPixels: 1,
  });
  assert.deepEqual([...calibrated.image.data.slice(interior, interior + 4)], [26, 226, 69, 255]);
  assert.equal(calibrated.qa.matteDiagnostics?.semanticAcceptance, 'not_assessed');
  assert.deepEqual(source.data, original);

  const mixed = fixture([26, 226, 69]);
  mixed.data.set([250, 90, 70, 255], 0);
  assert.throws(
    () => prepareFrame(mixed, { background: 'chroma', keyColor: 'sample-green' }),
    /边界未确认一致绿幕/,
  );
  assert.throws(
    () => prepareFrame(source, { background: 'auto', keyColor: 'sample-green' }),
    /明确声明background:chroma/,
  );
  mixed.data[3] = 0;
  const preserved = prepareFrame(mixed, { background: 'chroma', keyColor: 'sample-green' });
  assert.deepEqual(preserved.image.data, mixed.data);
  assert.equal(preserved.qa.matteDiagnostics, undefined);

  const touching = fixture([26, 226, 69]);
  for (let x = 12; x < 20; x++) touching.data.set([255, 20, 30, 255], x * 4);
  const checked = prepareFrame(touching, {
    background: 'chroma',
    keyColor: 'sample-green',
    feather: 0,
  });
  assert.equal(checked.qa.edgeTouchPixels, 8);
  assert.equal(checked.qa.edgeAlphaMax, 255);
});
