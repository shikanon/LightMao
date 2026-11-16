import assert from 'node:assert/strict';
import test from 'node:test';
import { parseFrozenGameContract } from '../apps/agent/game-collaboration-orchestrator.ts';

const contract = () => ({
  observedFacts: ['Explicit structural fixture; real recording fidelity is not measured.'],
  entry: 'project.godot',
  modules: {
    main: { path: 'project.godot', owner: 'main' },
    gameplay: { path: 'gameplay/sim.gd', owner: 'gameplay' },
    renderer: { path: 'runtime/view.gd', owner: 'framework' },
  },
});
const parse = (value: unknown, engine: 'web' | 'godot' = 'godot') =>
  parseFrozenGameContract(JSON.stringify(value), '制作可直接游玩的游戏', engine);

test('Godot concrete file dispatch detects an omitted startup scene before freezing ownership', () => {
  assert.throws(() => parse(contract()), (error: any) => {
    assert.equal(error.name, 'GameContractFormatError');
    assert.equal(error.issues[0].path, '/modules');
    assert.match(error.issues[0].detail, /启动场景/);
    return true;
  });
  const { entry, modules, ...rest } = contract();
  assert.throws(() => parse({ ...rest, interfaces: modules }), (error: any) => {
    assert.equal(error.issues[0].path, '/interfaces');
    return true;
  });
});

test('Godot startup declarations keep literal paths and actual ownership without requiring a separate script', () => {
  for (const path of ['scenes/Opening.tscn', 'world/Entry.scn'])
    for (const owner of ['main', 'framework']) {
      const value = contract();
      const parsed = parse({ ...value, modules: {
        ...value.modules, startup: { path, owner },
      } });
      assert.equal(parsed.entry, 'project.godot');
      assert.equal(parsed.mainPaths.includes(path), owner === 'main');
      assert.equal(parsed.plan.roles.find(role => role.id === 'framework')!
        .writePaths.includes(path), owner === 'framework');
      assert(!parsed.mainPaths.includes('main.gd'));
      assert(!parsed.mainPaths.includes('main.tscn'));
    }
  const parsed = parse({ ...contract(), modules: {
    ...contract().modules,
    main: { owner: 'main', paths: ['project.godot', 'scenes/Opening.tscn'] },
  } });
  assert.deepEqual(parsed.mainPaths, ['project.godot', 'scenes/Opening.tscn']);
});

test('startup declaration checking preserves semantic and non-Godot contract boundaries', () => {
  assert.doesNotThrow(() => parse({ ...contract(), entry: 'index.html' }, 'web'));
  for (const entry of ['project.godot', undefined])
    assert.doesNotThrow(() => parse({
      observedFacts: contract().observedFacts, entry,
      interfaces: { gameplay: ['step'], renderer: ['paint'] },
    }));
  assert.throws(() => parse({ ...contract(), modules: {
    ...contract().modules, fake: { path: '../Opening.tscn', owner: 'main' },
  } }), /越出目录/);
  assert.throws(() => parse({ ...contract(), modules: {
    ...contract().modules, fake: { path: 'scenes/', owner: 'main' },
  } }), /目录/);
  assert.throws(() => parse({ ...contract(), modules: {
    ...contract().modules, fake: { path: 'scenes/Opening.tscn.backup', owner: 'main' },
  } }), /启动场景/);
});
