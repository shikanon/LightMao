import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
const pool = [
  'read_file',
  'write_file',
  'generate_image',
  'generate_video',
  'prepare_game_asset',
  'analyze_reference',
  'run_browser_playtest',
].map((name) => ({ name })) as AgentTool[];
test('undeclared project writers recover on the next request even after loading code', async () => {
  const saved: string[][] = [];
  const loader = capabilityLoader(pool, '你可以把网页地址发给我', false, undefined, {
    onLoaded: groups => saved.push(groups),
  });
  const load = loader.select().find(tool => tool.name === 'load_capabilities')!;
  assert.match(load.description, /project .*write_file/);
  await load.execute('code-only', { groups: ['code'] }, new AbortController().signal);
  assert(!loader.select().some(tool => tool.name === 'write_file'));
  assert.equal(loader.recoverMissingTool('write_file'), 'project');
  assert(saved.at(-1)?.includes('project'));
  assert(loader.select().some(tool => tool.name === 'write_file'));
  assert.equal(loader.recoverMissingTool('write_file'), undefined);
  assert.equal(loader.recoverMissingTool('invented_tool'), undefined);
});

test('undeclared calls cannot recover denied, withheld, planning or read-only writes', () => {
  for (const loader of [
    capabilityLoader(pool.filter(t => t.name !== 'write_file'), '查看', false),
    capabilityLoader(pool, '查看', false, tools => tools.filter(t => t.name !== 'write_file')),
    capabilityLoader(pool, '创建项目', true),
    capabilityLoader(pool, '只读，不要写入文件', false),
  ]) {
    const before = loader.loadedGroups();
    assert.equal(loader.recoverMissingTool('write_file'), undefined);
    assert.deepEqual(loader.loadedGroups(), before);
    assert(!loader.select().some(tool => tool.name === 'write_file'));
  }
});
test('ordinary reference-game instructions expose authorized creation, vision, playtest and image skills without mistaking reference video for a video-generation request', () => {
  const names = capabilityLoader(pool, '复刻参考录屏里的游戏，保留角色与战斗风格', false)
    .select()
    .map((t) => t.name);
  for (const name of ['write_file', 'generate_image', 'analyze_reference', 'run_browser_playtest'])
    assert(names.includes(name));
  assert(!names.includes('generate_video'));
  assert(
    capabilityLoader(pool, '为角色生成大招动画和过场CG视频', false)
      .select()
      .some((t) => t.name === 'generate_video'),
  );
  const plan = capabilityLoader(pool, '复刻参考录屏里的游戏', true)
    .select()
    .map((t) => t.name);
  assert(
    !plan.includes('write_file') &&
      !plan.includes('generate_image') &&
      !plan.includes('generate_video'),
  );
  assert(
    capabilityLoader(pool, '保存当前产物', false)
      .select()
      .some((t) => t.name === 'write_file'),
  );
  for (const intent of ['制作角色走路序列帧', '生成一组游戏图标', '将大招动画抠成透明背景']) {
    const tools = capabilityLoader(pool, intent, false)
      .select()
      .map((t) => t.name);
    assert(tools.includes('prepare_game_asset'), intent);
  }
  assert(
    !capabilityLoader(pool, '生成透明角色序列帧', true)
      .select()
      .some((t) => t.name === 'prepare_game_asset'),
  );
});

test('manually loaded groups persist across requests while current authorization and Plan projection remain restrictive', async () => {
  const calls: string[][] = [];
  const first = capabilityLoader(pool, '整理项目', false, undefined, {
    onLoaded: (groups) => calls.push(groups),
  });
  assert(!first.select().some((tool) => tool.name === 'generate_video'));
  const loader = first.select().find((tool) => tool.name === 'load_capabilities')!;
  await loader.execute('load-video', { groups: ['video'] }, new AbortController().signal);
  assert(first.loadedGroups().includes('video'));
  assert(calls.at(-1)?.includes('video'));
  const restored = capabilityLoader(pool, '继续项目', false, undefined, {
    loadedGroups: first.loadedGroups(),
  });
  assert(restored.select().some((tool) => tool.name === 'generate_video'));
  const pluginDisabled = capabilityLoader(
    pool.filter((tool) => tool.name !== 'generate_video'),
    '继续项目',
    false,
    undefined,
    { loadedGroups: first.loadedGroups() },
  );
  assert(
    pluginDisabled.loadedGroups().includes('video'),
    'declaration memory is independent of a temporarily disabled plugin',
  );
  assert(
    !pluginDisabled.select().some((tool) => tool.name === 'generate_video'),
    'restoring groups cannot restore unauthorized tools',
  );
  let projected = true;
  const projection = capabilityLoader(
    pool,
    '继续项目',
    false,
    (tools) => (projected ? tools.filter((tool) => tool.name !== 'generate_video') : tools),
    { loadedGroups: first.loadedGroups() },
  );
  assert(!projection.select().some((tool) => tool.name === 'generate_video'));
  assert(projection.loadedGroups().includes('video'));
  projected = false;
  assert(projection.select().some((tool) => tool.name === 'generate_video'));
  let planPersistCalls = 0;
  const plan = capabilityLoader(pool, '生成视频', true, undefined, {
    loadedGroups: first.loadedGroups(),
    onLoaded: () => planPersistCalls++,
  });
  assert.deepEqual(plan.loadedGroups(), []);
  assert(
    !plan
      .select()
      .some((tool) => tool.name === 'generate_video' || tool.name === 'load_capabilities'),
  );
  assert.equal(
    planPersistCalls,
    0,
    'a read-only Plan must not erase the durable execution capability state',
  );
});

test('private progress notes stay deferred in plain chat, load naturally for development or Goal, and remain unavailable in Plan or when absent from the authorized pool', async () => {
  const withNotes = [...pool, { name: 'record_progress' } as AgentTool];
  const ordinary = capabilityLoader(withNotes, '检查完整历史', false);
  assert(!ordinary.select().some((tool) => tool.name === 'record_progress'));
  for (const [intent, goal] of [
    ['开发一个游戏', false],
    ['继续当前目标', true],
  ] as const)
    assert(
      capabilityLoader(withNotes, intent, false, undefined, { goal })
        .select()
        .some((tool) => tool.name === 'record_progress'),
    );
  await ordinary
    .select()
    .find((tool) => tool.name === 'load_capabilities')!
    .execute('load-notes', { groups: ['progress'] }, new AbortController().signal);
  assert(ordinary.select().some((tool) => tool.name === 'record_progress'));
  assert(
    !capabilityLoader(withNotes, '开发一个游戏', true, undefined, { goal: true })
      .select()
      .some((tool) => tool.name === 'record_progress'),
  );
  assert(
    !capabilityLoader(pool, '开发一个游戏', false, undefined, { goal: true })
      .select()
      .some((tool) => tool.name === 'record_progress'),
  );
});
