import test from 'node:test';
import assert from 'node:assert/strict';
import {
  freezeGameVisualProductionScope, verifyGameVisualProductionScope,
  gameVisualProductionAnchors, gameVisualProductionTask,
} from '../apps/agent/game-visual-production-scope.ts';

const id = '95b6a49b-7552-47cf-8f8e-bf7f7a4e7332';
const value = () => freezeGameVisualProductionScope({
  contractSha256: 'a'.repeat(64), sourceSha256: 'b'.repeat(64),
  references: [{ id, sha256: 'c'.repeat(64) }], writePaths: ['handoffs/assets/'],
});
test('initial visual ownership authenticates the source and cannot extend to another role, state or motion follow-up', () => {
  const scope = value();
  assert(verifyGameVisualProductionScope(scope));
  assert(!verifyGameVisualProductionScope({ ...scope, sourceSha256: 'd'.repeat(64) }));
  const task: any = { role: { id: 'assets' }, status: 'running',
    sourceBinding: { contractSha256: scope.contractSha256, sourceSha256: scope.sourceSha256 },
    writePaths: ['handoffs/assets/'] };
  assert(gameVisualProductionTask(scope, task));
  assert(gameVisualProductionTask(scope, { ...task, status: 'queued' }));
  for (const patch of [
    { status: 'interrupted' }, { status: 'failed' }, { status: 'reported' }, { status: 'cancelled' },
    { cancellation: { origin: 'host' } }, { assetHandoffRequirement: 'motion' },
    { role: { id: 'gameplay' } }, { writePaths: ['other/'] },
    { sourceBinding: { ...task.sourceBinding, sourceSha256: 'd'.repeat(64) } },
  ]) assert(!gameVisualProductionTask(scope, { ...task, ...patch }));
  assert.throws(() => freezeGameVisualProductionScope({ ...scope, writePaths: ['../escape/'] }));
});
test('only actual visual submission anchor arguments enter ownership checks', () => {
  for (const name of ['generate_image', 'generate_video', 'decompose_reference_image'])
    assert.deepEqual(gameVisualProductionAnchors({ name, arguments: { referenceAssetId: id } }), [id]);
  assert.deepEqual(gameVisualProductionAnchors({
    name: 'generate_image', arguments: { additionalReferenceAssetIds: [id, id] },
  }), [id]);
  assert.deepEqual(gameVisualProductionAnchors({
    name: 'generate_video', arguments: { lastFrameAssetId: id },
  }), [id]);
  for (const name of ['generate_audio', 'get_media_job', 'wait_media_job', 'get_perception_result',
    'get_subagent_result', 'import_generated_asset', 'prepare_game_asset', 'write_file',
    'run_browser_playtest', 'analyze_reference'])
    assert.deepEqual(gameVisualProductionAnchors({ name, arguments: { referenceAssetId: id } }), []);
  assert.deepEqual(gameVisualProductionAnchors({
    name: 'generate_image', arguments: { name: id, prompt: id, referenceAssetId: 'unknown' },
  }), []);
});
