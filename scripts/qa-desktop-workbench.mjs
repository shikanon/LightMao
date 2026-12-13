import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';

const packaged = process.argv.includes('--packaged');
const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-layout-'));
const api = await createMockApi({ dataDir, demo: true });
let desktop, agent;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiUrl = 'http://127.0.0.1:' + api.app.server.address().port;
  const profile = join(dataDir, 'profile');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete env[key];
  }
  Object.assign(env, {
    LIGHTMAO_API_URL: apiUrl,
    LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_DATA_DIR: dataDir,
  });
  let executablePath;
  if (packaged) {
    const receipt = JSON.parse(await readFile('release/latest-desktop.json', 'utf8'));
    executablePath = join(receipt.app, 'Contents/MacOS/LightMao');
  } else {
    executablePath = require('electron');
    agent = await createLocalAgent({ dataDir, apiUrl, tickMs: 3600000 });
    await agent.app.listen({ host: '127.0.0.1', port: 0 });
    env.AGENT_PORT = String(agent.app.server.address().port);
  }
  desktop = await _electron.launch({
    executablePath,
    args: packaged ? [] : ['scripts/qa-desktop-entry.cjs'],
    cwd: packaged ? dataDir : resolve('.'),
    env,
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(25000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const nav = page.getByRole('navigation', { name: '主导航' });
  await nav.waitFor();
  assert.equal(await desktop.evaluate(({ app }) => app.isPackaged), packaged);
  if (packaged) {
    const status = await page.evaluate(() => window.lightmaoDesktop.runtimeStatus());
    assert(status.agentOnline && status.ownsAgent);
  }
  if (process.platform === 'darwin') {
    assert.equal(await page.locator('.windows-caption').count(), 0);
    const bar = page.locator('.native-mac .titlebar');
    await bar.waitFor();
    assert((await button('收起侧边栏').boundingBox()).x >= 80);
  }
  assert.deepEqual(await nav.getByRole('button').allTextContents(), [
    '插件', '技能', '专家团', '运行与验证', '定时任务', '资源',
  ]);
  await page.getByRole('group', { name: '快捷任务' }).waitFor();
  assert.equal(await page.locator('.welcome-mark, .composer-caption, .preview-panel:visible').count(), 0);
  assert.equal(await page.locator('.composer textarea').getAttribute('rows'), '1');
  assert((await page.locator('.composer').boundingBox()).height <= 86);
  await button('切换预览面板').click();
  await page.locator('.workspace-start').waitFor();
  await button('关闭预览面板').click();
  for (const [name, selector] of [
    ['插件', '.capability-card'],
    ['技能', '.skills-page'],
    ['专家团', '.expert-team-card'],
    ['运行与验证', '.game-studio'],
    ['定时任务', '.schedules-page'],
    ['资源', '.library-page'],
  ]) {
    const entry = nav.getByRole('button', { name, exact: true });
    await entry.click();
    await page.locator(selector).first().waitFor();
    assert.equal(await entry.getAttribute('aria-current'), 'page');
    assert.equal(await page.locator('.tool-center > .tool-tabs').count(), 0);
  }
  assert.deepEqual(errors, []);
  console.log('Verified the desktop workbench, preview and sidebar on', process.platform);
} finally {
  await desktop?.close();
  await agent?.app.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
