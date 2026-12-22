import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { browserIntent, continueBrowserIntent } from '../apps/agent/browser-intent.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { catalog } from '../packages/shared/catalog.ts';
import { pluginsInExpertScope } from '../packages/shared/expert-teams.ts';
import { browserNames } from '../packages/shared/builtin-browser.ts';
import { computerNames } from '../packages/shared/computer-use.ts';
import { archivedComputerArgs } from '../apps/agent/computer/tools.ts';
import { browserWorkerEntrypoint } from '../apps/agent/browser-runtime.ts';
import { resolve } from 'node:path';
const prompt = '用网页渲染出一个可交互的小游戏demo，什么小游戏你自己设计，在内置浏览器中操作给我看';
const names = (list: AgentTool[]) => list.map((t) => t.name);
const pool = [
  ...browserNames,
  ...computerNames,
  'read_file',
  'write_file',
  ...Array.from({ length: 90 }, (_, i) => 'mcp_x_' + i),
].map((name) => ({ name })) as AgentTool[];

test('a local demonstration stays in the visible renderer through loading and tool budget changes', async () => {
  let open = false;
  const loader = capabilityLoader(pool, prompt, false, undefined, {
    gameTeamActive: false,
    ready: (n) => open || !browserNames.slice(1).includes(n),
  });
  assert(browserIntent(prompt).interact);
  assert.equal(loader.select().length, 64);
  assert(names(loader.select()).includes('browser_open'));
  assert(!names(loader.select()).includes('browser_action'));
  const load = loader.select().find((t) => t.name === 'load_capabilities')!;
  const blocked = await load.execute('load', { groups: ['computer'] });
  assert(JSON.parse((blocked.content[0] as { text: string }).text).unavailable.computer);
  assert(!loader.recoverMissingTool('computer_session'));
  open = true;
  assert(browserNames.every((n) => names(loader.select()).includes(n)));
  assert(!names(loader.select()).some((n) => computerNames.includes(n)));
  assert(!names(loader.select()).some((n) => n === 'run_browser_playtest'));
  assert.deepEqual(load.prepareArguments?.({ groups: ['builtin_browser'] }), {
    groups: ['browser'],
  });
});
test('explicit system browser, informational request, prohibition and local execution are distinct', () => {
  assert.equal(browserIntent('打开默认浏览器，在系统浏览器上操作给我看').scoped, false);
  assert(browserIntent(continueBrowserIntent('继续', prompt)).scoped);
  assert(!browserIntent(continueBrowserIntent('继续，请改用系统浏览器', prompt)).scoped);
  assert.equal(browserIntent('怎么打开内置浏览器？').required, false);
  assert.equal(browserIntent('不要打开内置浏览器，仅生成 HTML').required, false);
  assert.equal(browserIntent('用内置浏览器打开项目页面').interact, false);
  assert.equal(browserIntent('本地网页实际操作一遍给我看').interact, true);
  assert.equal(
    browserIntent('Open index.html in the built-in browser and click start').interact,
    true,
  );
  const external = capabilityLoader(pool, '用系统 Chrome 浏览器打开网页', false, undefined, {
    gameTeamActive: false,
  });
  assert(names(external.select()).includes('computer_session'));
  assert(!names(external.select()).includes('browser_open'));
});
test('a professional playtest requires a visible demo only when requested', () => {
  const route = { professionalPlaytest: true };
  const testOnly = browserIntent('制作可玩的游戏，再实际试玩。', route);
  assert(testOnly.scoped);
  assert(!testOnly.requested && !testOnly.required);
  for (const text of ['制作游戏，在内置浏览器里试玩。', '制作游戏，实际试玩给我看。']) {
    const demo = browserIntent(text, route);
    assert(demo.required && demo.interact);
  }
});
test('general browser remains available as professional playtests enter, exit and restore', () => {
  for (const team of [
    null,
    'game-canvas-2d',
    'game-godot',
    'game-development',
    null,
    'game-canvas-2d',
  ] as const) {
    const available = pluginsInExpertScope(catalog, team).flatMap((p) => p.tools);
    assert(browserNames.every((name) => available.includes(name)));
    assert.equal(available.includes('run_browser_playtest'), !!team && team !== 'game-godot');
    assert.equal(
      available.includes('run_godot_playtest'),
      team === 'game-development' || team === 'game-godot',
    );
    if (!team) assert(!available.includes('evaluate_game_visuals'));
  }
  assert.match(browserWorkerEntrypoint(resolve('apps/agent')), /main\.cjs$/);
});
test('browser inputs never persist URLs or typed values, even for a malformed call', () => {
  for (const tool of browserNames) {
    const result = archivedComputerArgs(tool, {
      action: 'fill',
      text: 'private-text',
      key: 'private-key',
      url: 'https://example.org/?q=secret',
      extra: 'sensitive',
    });
    assert(!/private|secret|sensitive|example/.test(JSON.stringify(result)));
  }
});
