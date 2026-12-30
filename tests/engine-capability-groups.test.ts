import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';

const pool: AgentTool[] = [
  'read_file', 'run_godot', 'read_engine_log', 'run_godot_playtest',
  'run_browser_playtest', 'read_playtest_log', 'start_game_preview',
  'list_game_asset_slots', 'edit_game_asset_slot',
].map(name => ({
  name, label: name, description: `${name} complete policy`,
  parameters: Type.Object({ requiredEvidence: Type.String() }),
  execute: async () => ({ content: [{ type: 'text', text: '{}' }], details: {} }),
}));
const names = (loader: ReturnType<typeof capabilityLoader>) => loader.select().map(t => t.name);
const native = ['run_godot', 'read_engine_log', 'run_godot_playtest', 'read_playtest_log'];

test('Godot requests retain complete native tools without automatically loading the browser playtest schema', () => {
  for (const [intent, engine] of [
    ['请在 Godot 中运行 tests/smoke.gd，读取实际日志', 'Godot'],
    ['继续复刻参考录屏里的游戏', 'Godot'],
  ]) {
    const loader = capabilityLoader(pool, intent!, false, undefined, { gameTeamActive:true, engine });
    const actual = names(loader);
    assert(!actual.includes('run_browser_playtest'));
    for (const name of native) assert(actual.includes(name), name);
    for (const tool of loader.select().filter(t => t.name !== 'load_capabilities'))
      assert.strictEqual(tool, pool.find(p => p.name === tool.name), 'Full execution and schema objects preserved');
    assert(loader.loadedGroups().includes('godot'));
  }
});

test('browser projects use browser declarations while unknown and explicitly mixed engines retain the broad group', () => {
  for (const engine of ['Web', 'Three.js']) {
    const loader = capabilityLoader(pool, '复刻这个游戏', false, undefined, { gameTeamActive:true, engine });
    assert(names(loader).includes('run_browser_playtest'));
    assert(!names(loader).includes('run_godot'));
    assert(!names(loader).includes('run_godot_playtest'));
    assert(names(loader).includes('read_playtest_log'));
    assert(loader.loadedGroups().includes('browser_playtest'));
  }
  for (const intent of ['制作一个游戏', '用Godot和浏览器游戏分别验证']) {
    const loader = capabilityLoader(pool, intent, false, undefined, {gameTeamActive:true});
    assert(names(loader).includes('run_browser_playtest'));
    for (const name of native) assert(names(loader).includes(name), name);
    assert(loader.loadedGroups().includes('game'));
  }
});

test('an explicit model selection loads another engine without overriding permissions or inferring scope from language', async () => {
  const explicit = capabilityLoader(pool, '用浏览器游戏试玩', false, undefined, { gameTeamActive:true, engine: 'Godot' });
  assert(!names(explicit).includes('run_browser_playtest'));
  assert(names(explicit).includes('run_godot'));
  await explicit.select().find(t=>t.name==='load_capabilities')!.execute('load', {groups:['browser_playtest']});
  assert(names(explicit).includes('run_browser_playtest'));
  const persisted: string[][] = [];
  const loader = capabilityLoader(pool, '运行Godot游戏', false, undefined, {
    gameTeamActive:true, engine: 'Godot', onLoaded: groups => persisted.push(groups),
  });
  const discovery = loader.select().find(t => t.name === 'load_capabilities')!;
  assert(JSON.stringify(discovery.parameters).includes('"browser_playtest"'));
  await discovery.execute('load-browser', { groups: ['browser_playtest'] }, new AbortController().signal);
  assert(names(loader).includes('run_browser_playtest'));
  for (const name of native) assert(names(loader).includes(name));
  assert(persisted.at(-1)?.includes('browser_playtest'));
  for (const loadedGroups of [loader.loadedGroups(), ['game']]) {
    const restored = capabilityLoader(pool, '继续游戏', false, undefined, {
      gameTeamActive:true, engine: 'Godot', loadedGroups,
    });
    assert(names(restored).includes('run_browser_playtest'));
    for (const name of native) assert(names(restored).includes(name));
  }
  const disabled = capabilityLoader(pool.filter(t => t.name !== 'run_browser_playtest'),
    '继续游戏', false, undefined, { gameTeamActive:true, engine: 'Godot', loadedGroups: ['game', 'browser_playtest'] });
  assert(!names(disabled).includes('run_browser_playtest'));
  const projected = capabilityLoader(pool, '继续游戏', false,
    tools => tools.filter(t => t.name !== 'run_godot_playtest'),
    { gameTeamActive:true, engine: 'Godot', loadedGroups: ['game'] });
  assert(!names(projected).includes('run_godot_playtest'));
  const plan = capabilityLoader(pool, 'Godot游戏', true, undefined, {
    gameTeamActive:true, engine: 'Godot', loadedGroups: ['game', 'godot', 'browser_playtest'],
  });
  assert(!names(plan).includes('run_godot'));
  assert(!names(plan).includes('run_browser_playtest'));
  assert(!names(plan).includes('load_capabilities'));
});
