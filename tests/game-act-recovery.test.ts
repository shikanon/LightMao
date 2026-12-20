import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { GameActRecovery } from '../apps/agent/game-act-recovery.ts';
import { inspectFrames } from '../apps/agent/game-visual-probe.ts';
import { checkGameSyntax } from '../apps/agent/game-source-check.ts';

const directory = { name: 'list_files', stamp: { tool: 'list_files', sha256: 'a' } };
const plan = { name: 'update_plan', failed: true };

test('mixed plan retries and repeated reads trigger feedback before stopping', () => {
  const recovery = new GameActRecovery();
  recovery.observe([directory, directory]);
  assert.equal(recovery.hint, '');
  recovery.observe([plan]);
  const warning = recovery.observe([directory, plan]);
  assert.equal(recovery.skipPlan, true);
  assert.equal(warning?.decision, 'continue');
  assert.match(recovery.hint, /重复操作/);
  recovery.observe([{ name: 'prepare_frontend_engine', reused: true }]);
  recovery.observe([directory]);
  recovery.observe([{ name: 'update_plan' }]);
  assert.equal(recovery.observe([directory])?.decision, 'stop');
});

test('fresh reads and real mutations invalidate a stall, polling is never a stall', () => {
  const recovery = new GameActRecovery();
  for (let i = 0; i < 10; i++) {
    assert.equal(recovery.observe([directory]), undefined);
    assert.equal(recovery.observe([{ name: 'edit_file' }]), undefined);
    assert.equal(recovery.observe([directory]), undefined);
    assert.equal(
      recovery.observe([{ name: 'read_file', stamp: { tool: 'read_file', sha256: String(i) } }]),
      undefined,
    );
    assert.equal(recovery.observe([{ name: 'get_media_job' }]), undefined);
  }
  assert.equal(recovery.hint, '');
});

test('a failed visual check survives premature completion, with bounded repair attempts', () => {
  const recovery = new GameActRecovery();
  recovery.report('black');
  assert.equal(recovery.finish(false), undefined);
  assert.equal(recovery.finish(true), 'retry');
  assert.equal(recovery.finish(true), 'retry');
  assert.match(recovery.finish(true)!, /black/);
  recovery.report();
  assert.equal(recovery.finish(true), undefined);
  assert.equal(recovery.hint, '');
  for (let i = 0; i < 5; i++) recovery.report('stuck');
  assert.match(recovery.finish(false)!, /stuck/);
});

function frame(z: number, shift = 0, blackRows = 0) {
  const bytes = Buffer.alloc(96 * 54 * 4);
  for (let i = 0; i < 96 * 54; i++) {
    const shade = i < 96 * blackRows ? 0 : (i + shift) % 32;
    bytes.set([shade, shade, shade, 255], i * 4);
  }
  return {
    state: { phase: 'playing', x: 0, z },
    pixels: bytes.toString('base64'),
    errors: [] as string[],
  };
}

test('independent frames reject black, frozen, occluded and blocked gameplay despite self-reported success', () => {
  const dark = frame(0),
    black = frame(0, 0, 54);
  assert.equal(inspectFrames([black, dark]).status, 'passed');
  assert.equal(inspectFrames([black, black]).status, 'failed');
  assert.match(inspectFrames([dark, frame(1)], true).issues.join(), /视野几乎不动/);
  assert.match(inspectFrames([dark, frame(1, 10, 18)], true).issues.join(), /遮挡/);
  assert.match(inspectFrames([dark, frame(1, 10), frame(1, 20)], true).issues.join(), /坐标停滞/);
  const clear = inspectFrames([dark, frame(1, 10), frame(2, 20)], true);
  assert.equal(clear.status, 'passed');
  assert.equal(clear.grantsAcceptance, false);
  assert.equal(inspectFrames([dark, { ...dark, errors: ['SyntaxError'] }]).status, 'failed');
  assert.throws(() => inspectFrames([dark, { ...dark, pixels: '' }]), /尺寸/);
});

test('source fallback parses scripts without executing code or treating shaders as JS', () => {
  checkGameSyntax(
    'index.html',
    '<script type="application/json">{}</script><script type="x-shader/x-fragment">void main(){}</script>',
  );
  checkGameSyntax('index.html', '<script>throw Error("must never execute")</script>');
  assert.throws(
    () => checkGameSyntax('index.html', '<script type="module">\nconst = 1</script>'),
    /index.html:2:/,
  );
  assert.throws(() => checkGameSyntax('main.mjs', 'const a = ('), /未写入/);
});

test('offline library exports water, tile maps and a directional shadow-aware bounce bake', async () => {
  const T = await import(resolve('dist/runtime/frontend/threejs/three.mjs'));
  const geometry = new T.PlaneGeometry(2, 2);
  const water = T.createReflectiveWater(geometry);
  assert.ok(water.isWater && water.material.uniforms.normalSampler.value.isDataTexture);
  const tiles = T.createTileMaterial({ repeat: 4 });
  assert.ok(tiles.isMeshStandardMaterial && tiles.normalMap && tiles.roughnessMap);
  assert.equal(tiles.map.repeat.x, 4);
  const plane = new T.Mesh(geometry, tiles);
  const patch = { position: [0, 0, 2], normal: [0, 0, -1], color: 0xff0000 };
  const bake = (source: unknown, occluders: unknown[] = []) =>
    T.bakeBounceLight(plane, [source], { size: 3, occluders }).image.data;
  const lit = bake(patch);
  assert.ok(lit[16] > lit[0] && lit[17] === 0);
  assert.equal(bake({ ...patch, normal: [0, 0, 1] })[16], 0);
  const wall = new T.Mesh(geometry, new T.MeshBasicMaterial({ side: T.DoubleSide }));
  wall.position.z = 1;
  assert.equal(bake(patch, [wall])[16], 0);
  assert.throws(() => T.bakeBounceLight(plane, [patch], { size: 1024 }));
});
