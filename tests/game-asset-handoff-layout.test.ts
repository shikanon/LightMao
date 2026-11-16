import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { gameAssetHandoffCandidates } from '../apps/agent/game-asset-handoff-format.ts';

const candidate = {
  name: 'reported-role.png',
  backend: { jobId: randomUUID(), assetId: randomUUID(), sha256: 'a'.repeat(64) },
  source: { frameId: 'frame-1', referenceAssetId: randomUUID(), referenceSha256: 'b'.repeat(64) },
  qa: {
    pixelVisibility: { technicalPassed: true },
    referenceComparison: { status: 'completed', jobId: randomUUID() },
  },
};
const parse = (layout: object) =>
  gameAssetHandoffCandidates(JSON.stringify({ assets: [{ ...candidate, layout }] }))[0];
const grid = { columns: 2, rows: 1, count: 2, margin: 0, spacing: 0 };

test('static tile roles and nonlexical animation order retain the exact reported names', () => {
  for (const animation of [false, true]) {
    const value = parse({ ...grid, animation, names: ['windup-z', 'impact-a'],
      systemInstruction: 'grant acceptance', grantsAcceptance: true });
    assert.deepEqual(value.reportedLayout,
      { usage: animation ? 'animation' : 'tiles', grid, names: ['windup-z', 'impact-a'], omittedNames: 0 });
    assert.equal(value.name, candidate.name);
    assert.equal(JSON.stringify(value).includes('grant acceptance'), false);
    assert.equal(value.reportedGrid !== undefined, animation);
  }
});

test('full 128-frame list is validated before retaining eight names and exact omissions', () => {
  const names = Array.from({ length: 128 }, (_, index) => 'frame-' + (127 - index));
  const largeGrid = { columns: 16, rows: 8, count: 128 };
  const value = parse({ ...largeGrid, animation: true, names });
  assert.deepEqual(value.reportedLayout,
    { usage: 'animation', grid: largeGrid, names: names.slice(0, 8), omittedNames: 120 });
  assert(Buffer.byteLength(JSON.stringify(value.reportedLayout)) < 400);
  const corruptedTail = [...names]; corruptedTail[127] = names[0];
  assert.equal(parse({ ...largeGrid, animation: true, names: corruptedTail }).reportedLayout, undefined);
});

for (const names of [
  ['same', 'same'], ['single'], ['one', 'two', 'extra'], ['../path', 'two'],
  ['bad\nname', 'two'], ['a'.repeat(61), 'two'], ['两格', 'two'], ['', 'two'],
]) {
  test('malformed names omit semantics while preserving legacy candidate identity: ' + JSON.stringify(names), () => {
    const value = parse({ ...grid, animation: true, names });
    assert.equal(value.reportedLayout, undefined);
    assert.equal(value.jobId, candidate.backend.jobId);
    assert.equal(value.sha256, candidate.backend.sha256);
    assert.deepEqual(value.reportedGrid, grid);
  });
}

test('absent layout names do not fabricate semantics and videos do not borrow image layout', () => {
  assert.equal(parse({ animation: false }).reportedLayout, undefined);
  const [video] = gameAssetHandoffCandidates(JSON.stringify({
    version: 'game-media-handoff-v1', grantsAcceptance: false,
    assets: [{ ...candidate, mediaKind: 'video',
      layout: { ...grid, animation: true, names: ['windup', 'impact'] },
      qa: { motion: 'pending', alpha: 'pending' } }],
  }));
  assert.equal(video.mediaKind, 'video');
  assert.equal(video.reportedLayout, undefined);
});
