import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { visualInputDigest } from '../apps/agent/visual-artifacts-render.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { createVisualReviewTools } from '../apps/agent/visual-review-tools.ts';
import { VisualRun, type VisualRunOptions } from '../apps/agent/visual-review.ts';
import { visualHash } from '../apps/agent/visual-review-history.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';

function renderDigest(entry: string, paths: string[]) {
  const files = paths.map((path) => ({ path, bytes: 1, sha256: visualHash(path) }));
  const snapshot: EngineSnapshot = {
    files,
    totalBytes: files.length,
    excluded: [],
    excludedCount: 0,
    sha256: visualHash(files),
  };
  return visualInputDigest(snapshot, entry);
}

test('visual input follows the actual resource allowlist, including new or lazy assets', () => {
  const files = ['index.html', 'title.css', 'logo.svg'];
  const hash = renderDigest('index.html', files);
  assert.ok(hash);
  assert.equal(
    renderDigest('index.html', [...files, 'notes.md', 'private.key', 'tokens.json']),
    hash,
  );
  assert.equal(renderDigest('index.html', files.slice(1)), undefined);
  for (const p of [
    'lazy.JS',
    'page.htm',
    'other.css',
    'scene.glb',
    'page.json',
    'new.woff2',
    'icon.png',
  ])
    assert.notEqual(renderDigest('index.html', [...files, p]), hash, p);
  assert.notEqual(renderDigest('index.html', files.slice(0, 2)), hash);
  assert.equal(renderDigest('logo.svg', files), renderDigest('logo.svg', ['logo.svg']));
});

test('latest resolves only a successful capture in the current run and target; multiple frames require a choice', async () => {
  let objective = '制作网页';
  const signal = new AbortController().signal;
  const id = randomUUID();
  const bytes = encodePng({
    width: 2,
    height: 1,
    data: Uint8Array.from([0, 0, 0, 255, 255, 255, 255, 255]),
  });
  const viewports = [
    { width: 400, height: 300 },
    { width: 800, height: 600 },
  ];
  const art = {
    id,
    kind: 'baseline',
    input: { path: 'index.html', viewports },
    frames: viewports.map((viewport, i) => ({ id: 'frame-' + (i + 1), viewport, errors: [] })),
  };
  let reads = 0;
  const options = {
    ownerId: 'alice',
    sessionId: 'session',
    projectId: 'project',
    runId: 'run',
    signal,
    target: () => ({ objective }),
    referenceIds: new Set<string>(),
    authorize: async () => {},
    canReadPixels: async () => true,
    artifacts: {
      capture: async ({ path }: { path: string }) => {
        if (path !== 'index.html') throw Error('not found');
        return art;
      },
      get: (input: string) => {
        if (input !== id) throw Error('no match');
        return art;
      },
      readFrame: async () => {
        reads++;
        return bytes;
      },
    },
  } as unknown as VisualRunOptions;
  const run = new VisualRun(options);
  const [inspect, review] = createVisualReviewTools(run, [
    'inspect_visual_frame',
    'review_visual_output',
  ]);
  const latest = { artifactId: 'latest' };
  for (const tool of [inspect, review])
    await assert.rejects(tool.execute('none', latest, signal), /尚未成功采集/);
  await run.capture(art.input, signal);
  assert.equal(reads, 2);
  assert.deepEqual(review.prepareArguments!(latest), { artifactId: id });
  for (const frameId of [2, '2', 'frame-2']) {
    const prepared = inspect.prepareArguments!({ ...latest, frameId }) as Record<string, string>;
    assert.deepEqual(
      validateToolArguments(inspect, {
        type: 'toolCall',
        id: 'i',
        name: inspect.name,
        arguments: prepared,
      }),
      { artifactId: id, frameId: 'frame-2' },
    );
  }
  await assert.rejects(inspect.execute('multiple', latest, signal), /frame-1、frame-2/);
  await assert.rejects(
    inspect.execute('missing', { ...latest, frameId: 'frame-3' }, signal),
    /frame-1、frame-2/,
  );
  await assert.rejects(
    inspect.execute('unknown', { artifactId: randomUUID(), frameId: 'frame-1' }, signal),
    /no match/,
  );
  assert.equal(reads, 2);
  assert.equal(new VisualRun(options).latestCapture, undefined);
  objective = '新要求';
  assert.equal(run.latestCapture, undefined);
  await run.capture(art.input, signal);
  await assert.rejects(run.capture({ path: 'other.html' }, signal), /not found/);
  assert.equal(run.latestCapture, undefined);
});
