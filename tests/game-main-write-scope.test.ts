import test from 'node:test';
import assert from 'node:assert/strict';
import {
  freezeGameMainWriteScope,
  gameMainImplementationPath,
  gameMainPathIsDeclared,
  gameMainScopeSummary,
  verifyGameMainWriteScope,
} from '../apps/agent/game-main-write-scope.ts';

const scope = () =>
  freezeGameMainWriteScope({
    contractSha256: 'a'.repeat(64),
    sourceSha256: 'b'.repeat(64),
    mainPaths: ['index.html', 'main.js'],
    baselinePaths: ['README.md', 'docs/game-contract.json', 'legacy/util.js', 'runtime/render.js'],
    rolePaths: ['gameplay/state.js', 'runtime/', 'handoffs/assets/'],
  });

test('frozen ownership permits the Main entry and existing helpers but cannot be bypassed with a new replacement directory', () => {
  const value = scope();
  for (const path of ['index.html', 'main.js', 'legacy/util.js'])
    assert.equal(gameMainPathIsDeclared(value, path), true, path);
  for (const path of [
    'src/state.js',
    'src/render.js',
    'new-game.html',
    'gameplay/state.js',
    'runtime/render.js',
  ])
    assert.equal(gameMainPathIsDeclared(value, path), false, path);
  assert(verifyGameMainWriteScope(value));
  const summary = gameMainScopeSummary(value);
  assert.equal(summary.preservedFileCount, 4);
  assert(
    !JSON.stringify(summary).includes('legacy/util.js'),
    'baseline names stay out of the prompt',
  );
  assert.equal(summary.appliesWhile, 'host_roles_unsettled');
});

test('ownership covers browser and Godot implementation writes without restricting reads, CSS, documents or media tools', () => {
  for (const path of [
    'src/state.js',
    './src/state.ts',
    'src/../src/render.jsx',
    'scripts/hero.gd',
    'scenes/main.tscn',
    'project.godot',
    'assets/procedural-hero.svg',
  ])
    for (const name of ['write_file', 'edit_file', 'delete_file'])
      assert(gameMainImplementationPath({ name, arguments: { path } }), `${name} ${path}`);
  for (const path of [
    'styles.css',
    'docs/findings.md',
    'assets/manifest.json',
    'assets/generated/hero.png',
  ])
    assert.equal(
      gameMainImplementationPath({ name: 'write_file', arguments: { path } }),
      undefined,
    );
  for (const name of [
    'read_file',
    'analyze_reference',
    'generate_image',
    'generate_video',
    'prepare_game_asset',
    'run_browser_playtest',
  ])
    assert.equal(
      gameMainImplementationPath({ name, arguments: { path: 'src/state.js' } }),
      undefined,
    );
});

test('modified host scope and noncanonical file names grant no new Main paths', () => {
  const value = scope();
  const changed = { ...value, mainPaths: [...value.mainPaths, 'src/state.js'] };
  assert.equal(verifyGameMainWriteScope(changed), false);
  assert.equal(gameMainPathIsDeclared(changed, 'src/state.js'), false);
  for (const path of ['/tmp/escape.js', '../escape.js', './main.js', 'runtime/../main.js'])
    assert.throws(
      () => freezeGameMainWriteScope({ ...value, mainPaths: [path] }),
      { name: 'Error' },
      path,
    );
});
