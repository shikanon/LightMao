import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { detectFfmpeg } from '../apps/agent/media-runtime.ts';
import {
  probeVideoMaterial,
  videoMaterialClip,
  videoMaterialContactSheet,
} from '../apps/agent/video-material-clips.ts';

const run = promisify(execFile);

async function fixture(t: TestContext, long = false) {
  const binary = await detectFfmpeg();
  assert(binary, 'FFmpeg required for material selection tests');
  const root = await mkdtemp(join(tmpdir(), 'lm-clips-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputPath = join(root, '素材 input.mp4');
  const outputDir = join(root, 'output');
  const video = long
    ? 'color=red:size=128x72:rate=1/10:duration=2400'
    : 'color=red:size=640x360:rate=25:duration=3,drawbox=x=320:y=0:w=320:h=360:c=blue:t=fill';
  await run(binary.path, [
    '-v',
    'error',
    '-nostdin',
    '-f',
    'lavfi',
    '-i',
    video,
    ...(long ? [] : ['-f', 'lavfi', '-i', 'anullsrc=d=3', '-c:a', 'aac']),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-g',
    '25',
    inputPath,
  ]);
  return { inputPath, ffmpegPath: binary.path, outputDir };
}

test('long silent material supports overview, precise decoded frame times and labeled JPEG', async (t) => {
  const source = await fixture(t, true);
  const sheet = await videoMaterialContactSheet(source);
  assert.deepEqual(sheet.source, {
    width: 128,
    height: 72,
    hasAudio: false,
    durationSeconds: 2400,
  });
  assert.equal(sheet.samples.length, 9);
  assert.equal(sheet.columns, 3);
  assert.equal(sheet.rows, 3);
  assert(sheet.samples.some((s) => s.seconds > 1800));
  assert.equal(sheet.samples[0].seconds, 140);
  for (const s of sheet.samples) {
    assert.equal(s.seconds % 10, 0);
    assert(s.seconds >= s.requestedSeconds && s.seconds < s.requestedSeconds + 10);
  }
  const image = await sharp(sheet.path).metadata();
  assert.equal(image.format, 'jpeg');
  assert.equal(image.width, sheet.width);
  assert.equal(image.height, sheet.height);
  const window = await videoMaterialContactSheet({
    ...source,
    startSeconds: 1850,
    endSeconds: 1889,
    count: 2,
  });
  assert.deepEqual(
    window.samples.map((s) => s.seconds),
    [1860, 1880],
  );
  assert.notEqual(sheet.path, window.path);
});

test('preview and muted clips share a focused 9:16 crop with zoom, original framing stays available', async (t) => {
  const source = await fixture(t);
  const original = await probeVideoMaterial(source);
  assert.deepEqual(original, { width: 640, height: 360, durationSeconds: 3, hasAudio: true });
  const selection = {
    ...source,
    startSeconds: 0.4,
    endSeconds: 2.4,
    aspect: '9:16' as const,
    zoom: 1.22,
    focusX: 1,
    focusY: 0.8,
  };
  const sheet = await videoMaterialContactSheet({ ...selection, count: 4 });
  assert.equal(sheet.samples.length, 4);
  assert.deepEqual(
    sheet.samples.map((s) => s.seconds),
    [0.68, 1.16, 1.68, 2.16],
  );
  const clip = await videoMaterialClip(selection);
  assert.equal(clip.muted, true);
  assert.equal(clip.zoom, 1.22);
  assert.equal(clip.crop.x + clip.crop.width, original.width);
  assert.equal(clip.crop.y + clip.crop.height, original.height);
  assert(clip.crop.width < 202 && clip.crop.height < 360);
  assert.equal(clip.width * 16, clip.height * 9);
  assert.deepEqual(clip.crop, sheet.crop);
  assert.equal(clip.durationSeconds, 2);
  assert.equal(clip.bytes, (await stat(clip.path)).size);
  assert.deepEqual(await probeVideoMaterial({ ...source, inputPath: clip.path }), {
    width: clip.width,
    height: clip.height,
    durationSeconds: 2,
    hasAudio: false,
  });
  const pixels = await sharp(sheet.path)
    .extract({ left: 40, top: 40, width: 1, height: 1 })
    .raw()
    .toBuffer();
  assert(pixels[2] > 220 && pixels[0] < 20, 'thumbnail must show the right blue half');
  const { stdout } = await run(
    source.ffmpegPath,
    [
      '-v',
      'error',
      '-i',
      clip.path,
      '-vf',
      'scale=2:2',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-',
    ],
    { encoding: 'buffer' },
  );
  assert(stdout[2] > 220 && stdout[0] < 20, 'clip must show the right blue half');
  const full = await videoMaterialClip({ ...source, startSeconds: 0, endSeconds: 1 });
  assert.deepEqual(full.crop, { x: 0, y: 0, width: 640, height: 360 });
  assert.notEqual(full.path, clip.path);
});

test('unindexed transport stream retains first GOP and respects non-square pixels', async (t) => {
  const source = await fixture(t);
  const inputPath = source.inputPath + '.ts';
  await run(source.ffmpegPath, [
    '-v',
    'error',
    '-i',
    source.inputPath,
    '-vf',
    'setsar=3/2',
    '-c:v',
    'libx264',
    '-an',
    '-g',
    '25',
    inputPath,
  ]);
  const opts = { ...source, inputPath, startSeconds: 0.2, endSeconds: 2.2 };
  const sheet = await videoMaterialContactSheet({ ...opts, count: 4 });
  assert.equal(sheet.samples.length, 4);
  assert(sheet.samples[0].seconds < 0.5);
  const clip = await videoMaterialClip(opts);
  assert.equal(clip.width, 640);
  assert.equal(clip.height, 240);
  assert.equal(clip.durationSeconds, 2);
});

test('selection rejects lists, invalid intervals, cancellation and clipped output with no leftover files', async (t) => {
  const source = await fixture(t);
  const selection = { ...source, startSeconds: 0, endSeconds: 2 };
  const list = join(source.outputDir, '..', 'playlist.mp4');
  await writeFile(list, "ffconcat version 1.0\nfile '素材 input.mp4'\n");
  await assert.rejects(probeVideoMaterial({ ...source, inputPath: list }), /FFmpeg/);
  await assert.rejects(videoMaterialClip({ ...selection, startSeconds: 2 }), /选段长度/);
  await assert.rejects(videoMaterialClip({ ...selection, endSeconds: 4 }), /入点与出点/);
  await assert.rejects(videoMaterialContactSheet({ ...selection, count: 17 }), /1–16/);
  await assert.rejects(videoMaterialClip({ ...selection, focusX: NaN }), /焦点/);
  await assert.rejects(videoMaterialClip({ ...selection, zoom: 0 }), /倍率/);
  await assert.rejects(videoMaterialClip({ ...selection, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(videoMaterialClip({ ...selection, maxOutputBytes: 1000 }), /缩短片段/);
  assert.deepEqual(await readdir(source.outputDir), []);
});
