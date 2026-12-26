import { silentWav } from './qa-audio-sample.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { createMockApi } from './mock-model.ts';

const packaged = process.argv.includes('--packaged');
const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-layout-'));
const api = await createMockApi({ dataDir, demo: true });
let desktop;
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
    executablePath = process.platform === 'win32' ? receipt.exe : join(receipt.app, 'Contents/MacOS/LightMao');
  } else {
    executablePath = require('electron');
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
  assert.equal(new URL(page.url()).origin, 'https://desktop.lightmao.invalid');
  const status = await page.evaluate(() => window.lightmaoDesktop.runtimeStatus());
  assert(status.agentOnline && status.ownsAgent);
  const sound = await page.evaluate(async () => {
    const response = await fetch('/assets/session-complete.wav');
    const decoder = new OfflineAudioContext(1, 1, 48000);
    const clip = await decoder.decodeAudioData(await response.arrayBuffer());
    return { type: response.headers.get('content-type'), duration: clip.duration,
      audible: clip.getChannelData(0).some(sample => Math.abs(sample) > 0.01) };
  });
  assert.equal(sound.type, 'audio/wav');
  assert(sound.audible && sound.duration > 0 && sound.duration < 2);
  await desktop.evaluate(({ ipcMain }) => {
    globalThis.qaBadgeChanges = [];
    ipcMain.on('lightmao:completion-count', (_event, count, icon) => {
      globalThis.qaBadgeChanges.push([count, !!icon]);
    });
  });
  await page.evaluate(() => {
    window.lightmaoDesktop.setCompletionCount(2);
    window.lightmaoDesktop.setCompletionCount(0);
  });
  // Wait for the preceding IPC messages to reach the main process.
  await page.evaluate(() => window.lightmaoDesktop.runtimeStatus());
  const badges = await desktop.evaluate(() => globalThis.qaBadgeChanges);
  assert.deepEqual(badges.slice(-2), [[2, process.platform === 'win32'], [0, false]]);
  console.log('Verified completion sound and badge IPC on', process.platform);
  assert.deepEqual(await nav.getByRole('button').allTextContents(), [
    '任务', '工具', '资源',
  ]);
  // Exercise the native taskbar/Dock and tray icon paths in the packaged app.
  const original = await page.evaluate(() => window.lightmaoDesktop.appearance());
  const brand = page.locator(process.platform === 'win32'
    ? '.windows-caption > .logo-mark' : '.sidebar-brand .logo-mark');
  for (const [selected, logoColor, ink] of [
    ['default', 'auto', 'black'],
    ['monochrome-dark', 'auto', 'white'],
    ['monochrome-dark', 'orange', 'orange'],
    ['default', 'blue', 'blue'],
  ]) {
    await page.evaluate((value) => window.lightmaoDesktop.setAppearance(value), { selected, logoColor });
    await page.reload();
    await brand.waitFor();
    const filter = await brand.evaluate(async (image) => {
      await image.decode();
      return getComputedStyle(image).filter;
    });
    assert(filter.includes('#cat-' + ink), filter);
  }
  await page.evaluate((value) => window.lightmaoDesktop.setAppearance(value), original);
  await page.reload();
  await nav.waitFor();
  const composer = page.getByRole('textbox', { name: '发送消息', exact: true });
  if (process.platform === 'win32') {
    const input = page.getByLabel('添加对话附件', { exact: true });
    const attachment = page.locator('.conversation-attachment');
    await input.setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: silentWav() });
    await attachment.getByText('本机引用', { exact: true }).waitFor();
    await button('移除附件 sample.wav').click();
    await attachment.waitFor({ state: 'detached' });
    console.log('Verified Windows composer upload and audio processing without external FFmpeg');
  }
  const draft = '请检查项目目录并概括当前进度。';
  await composer.fill(draft);
  await button('切换预览面板').click();
  await page.locator('.workspace-start').waitFor();
  await button('关闭预览面板').click();
  assert.equal(await composer.inputValue(), draft);
  await button('发送消息').click();
  const reply = page.locator('.assistant-body').filter({ hasText: /收到 [1-9]\d* 条工具结果/ });
  await reply.waitFor();
  assert.equal(await composer.inputValue(), '');
  if (process.platform === 'win32') {
    // A scrolled message with no-drag can mask the native caption outside its scrollport.
    for (const selector of ['.messages .user-bubble', '.messages .assistant-body']) {
      const style = await page.locator(selector).first().evaluate((node) => {
        const css = getComputedStyle(node);
        return [css.userSelect, css.getPropertyValue('-webkit-app-region')];
      });
      assert.deepEqual(style, ['text', 'none'], selector);
    }
  }
  await page.reload();
  await reply.waitFor();
  assert.equal(await reply.count(), 1);
  for (const [name, selector] of [
    ['插件', '.capability-card'],
    ['技能', '.skills-page'],
    ['工作台', '.workbench-card'],
    ['定时任务', '.schedules-page'],
    ['资源', '.library-page'],
  ]) {
    const tool = ['插件', '技能', '工作台'].includes(name);
    const label = tool ? '工具' : name === '定时任务' ? '任务' : name;
    const entry = nav.getByRole('button', { name: label, exact: true });
    await entry.click();
    if (name === '定时任务') await page.getByRole('tab', { name, exact: true }).click();
    if (tool) {
      assert.equal(await page.locator('.tool-hub > h1').count(), 0);
      const tabs = page.getByRole('tablist', { name: '工具分类' });
      assert.deepEqual(await tabs.getByRole('tab').allTextContents(), ['插件', '技能', '工作台']);
      await tabs.getByRole('tab', { name, exact: true }).click();
    }
    await page.locator(selector).first().waitFor();
    assert.equal(await entry.getAttribute('aria-current'), 'page');
  }
  assert.deepEqual(errors, []);
  console.log('Verified Agent replies, history, preview and tool navigation on', process.platform);
} finally {
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
