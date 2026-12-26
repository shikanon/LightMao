import { silentWav } from './qa-audio-sample.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { Store } from '../packages/shared/store.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import { TaskJournal } from '../apps/agent/task-journal.ts';
import { qaArtifactDirectory } from './verification-output.mjs';
// Browser plugin not available. Native Electron uses its isolated QA profile;
// no installed Chrome profile, OS sleep, or login startup setting is changed.
const require = createRequire(import.meta.url);
const { readAppearance, validateAppearance } = require('../apps/desktop/appearance.cjs');
const checkAppearance = process.argv.includes('--appearance');
const moonlitPreset = 'moonlit-swordswoman';
if (checkAppearance) {
  const fonts = { heading: '#171717', text: '#305070', muted: '#666666' };
  const styled = { selected: 'default', fontColors: { default: fonts } };
  assert.deepEqual(readAppearance({ appearance: styled }), styled);
  for (const logoColor of ['orange', 'blue']) {
    const value = { ...styled, logoColor };
    assert.deepEqual(readAppearance({ appearance: value }), value);
  }
  assert.deepEqual(validateAppearance({ ...styled, logoColor: 'auto' }), styled);
  assert.throws(() => validateAppearance({ ...styled, logoColor: 'other' }), /Logo 颜色/);
  assert.throws(() => validateAppearance({
    ...styled, fontColors: { default: { ...fonts, text: 'url(example)' } },
  }), /字体颜色/);
  const duplicate = {
    name: '月下剑影 · 原有配色',
    palette: 'snow-garden',
    artwork: moonlitPreset,
    opacity: 24,
  };
  assert.deepEqual(readAppearance({ appearance: { selected: 'custom', custom: duplicate } }), {
    selected: moonlitPreset,
  });
  assert.deepEqual(readAppearance({ appearance: { selected: 'peach-light', custom: duplicate } }), {
    selected: 'peach-light',
  });
  const edited = { selected: 'custom', custom: { ...duplicate, opacity: 21 } };
  assert.deepEqual(readAppearance({ appearance: edited }), edited);
}
const dir = await mkdtemp(join(tmpdir(), 'lm-background-'));
const artifacts = await qaArtifactDirectory(checkAppearance ? 'qa-appearance' : 'qa-background-runtime');
await mkdir(artifacts, { recursive: true });
const api = await createMockApi({ dataDir: dir, demo: true });
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
const env = {
  ...process.env,
  LIGHTMAO_API_URL: apiBase,
  LIGHTMAO_DATA_DIR: dir,
  LIGHTMAO_QA_SEED_EXAMPLE: '1',
  LIGHTMAO_QA_PROFILE: join(dir, 'profile'),
  LIGHTMAO_USER_DATA_DIR: join(dir, 'profile'),
};
const settingsPath = join(env.LIGHTMAO_QA_PROFILE, 'desktop-settings.json');
await mkdir(env.LIGHTMAO_QA_PROFILE);
await writeFile(
  settingsPath,
  JSON.stringify({ skin: 'snow-garden', workspaceBackground: 'moonlit-swordswoman' }),
);
for (const key of Object.keys(env))
  if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_)/.test(key)) delete env[key];
delete env.ELECTRON_RUN_AS_NODE;
let app, window, db, owner;
const errors = [],
  failures = [],
  completed = [];
const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
const blueLogo = '/assets/lightmao.png';
const silhouetteLogo = '/assets/lightmao-silhouette.png';
const coralLogo = '/assets/lightmao-coral.png';
const brandMark =
  process.platform === 'win32' ? '.windows-caption > .logo-mark' : '.sidebar-brand .logo-mark';
async function checkMark(selector, path) {
  const marks = window.locator(selector);
  await marks.first().waitFor();
  for (const mark of await marks.all()) {
    const url = await mark.evaluate(async (image) => {
      await image.decode();
      return image.currentSrc;
    });
    assert.equal(url, new URL(path, window.url()).href, selector);
  }
}
async function checkLogo(path, ...selectors) {
  const favicon = await window.locator('link[rel="icon"]').evaluate((link) => link.href);
  assert.equal(favicon, new URL(path, window.url()).href, 'favicon');
  for (const selector of selectors) await checkMark(selector, path);
}
async function launch() {
  app = await electron.launch({
    executablePath: require('electron'),
    // Compare PNG samples to the sRGB CSS palette even on wide-gamut displays.
    args: ['--force-color-profile=srgb', 'scripts/qa-desktop-entry.cjs'],
    cwd: resolve('.'),
    env,
    timeout: 30000,
  });
  window = await app.firstWindow();
  window.setDefaultTimeout(12000);
  window.on('pageerror', (e) => errors.push(e.message));
  window.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    const status = response.status();
    if (status < 400 || (status === 401 && path === '/api/auth/refresh')) return;
    failures.push({ path, status });
  });
  await window.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.equal(await window.title(), 'LightMao · Agent 工作台');
  assert.equal(await window.locator('vite-error-overlay').count(), 0);
  await window.getByRole('button', { name: '打开命令面板', exact: true }).waitFor();
  if (checkAppearance) await checkLogo(blueLogo, brandMark);
  if (checkAppearance && process.platform === 'win32') {
    const { bounds, area, maximized } = await app.evaluate(({ BrowserWindow, screen }) => {
      const main = BrowserWindow.getAllWindows().find((w) => w.getTitle().includes('工作台'));
      const bounds = main.getBounds();
      return { bounds, area: screen.getDisplayMatching(bounds).workArea, maximized: main.isMaximized() };
    });
    assert.equal(maximized, false);
    assert(bounds.width <= area.width && bounds.height <= area.height);
    if (area.width >= 1248) assert(Math.abs(bounds.width - 1200) <= 1, JSON.stringify(bounds));
    if (area.height >= 848) assert(Math.abs(bounds.height - 800) <= 1, JSON.stringify(bounds));
    assert(Math.abs(bounds.x - area.x - (area.width - bounds.width) / 2) <= 2);
    assert(Math.abs(bounds.y - area.y - (area.height - bounds.height) / 2) <= 2);
    await button('收起侧边栏').waitFor();
    await button('切换预览面板').waitFor();
    const brand = window.locator('.sidebar-brand .logo');
    assert.equal(await brand.innerText(), 'LightMao');
    assert.equal(await brand.locator('.logo-mark').isVisible(), false);
    assert.equal(await button('切换预览面板').getAttribute('aria-expanded'), 'false');
    assert.equal(await window.locator('.preview-panel').isVisible(), false);
    await window.screenshot({ path: join(artifacts, 'startup.png'), scale: 'css' });
    record(`Centered ${bounds.width}x${bounds.height} window starts with sidebar visible and preview closed`);
  }
  owner = await window.evaluate(() => sessionStorage.getItem('lightmao.user'));
  assert(owner);
}
async function request(path, body) {
  return window.evaluate(async ({ path, body }) => {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token'),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error);
    return value;
  }, { path, body });
}
async function verifyShutdown() {
  const local = new Store(join(dir, 'local.sqlite'));
  try {
    await until(() => !local.get('runtime-lease', 'agent', 'system'), 'Agent did not release its runtime lease');
  } finally { local.close(); }
}
async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}
async function setting() {
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings').click());
  await window.getByRole('switch', { name: '关闭窗口后继续运行' }).waitFor();
}
const appearance = () => window.getByRole('button', { name: '界面皮肤', exact: true }).click();
const option = (name) => window.getByRole('radio', { name, exact: true });
const activeSkin = 'html[data-lightmao-skin="snow-garden"]';
const personal = '[data-lightmao-artwork="personal"]';
const button = (name) => window.getByRole('button', { name, exact: true });
const paint = (element, property) =>
  element.evaluate((node, key) => getComputedStyle(node)[key], property);
async function prepareAudioPreview(projectId, wav) {
  return window.evaluate(async ({ projectId, samples }) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(samples)], { type: 'audio/wav' }), 'sample.wav');
    const response = await fetch('/local/projects/' + projectId + '/references', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token') },
      body: form,
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error);
    return value.id;
  }, { projectId, samples: [...wav] });
}
async function checkAudioSkin(id) {
  const wav = silentWav();
  const project = (await request('/local/bootstrap')).projects.find((p) => p.name === '星露秘境');
  const reference = await prepareAudioPreview(project.id, wav);
  try {
    await until(async () => {
      const item = await request('/local/references/' + reference);
      if (item.status === 'failed' || item.status === 'interrupted') throw Error(item.error);
      if (item.status !== 'ready') return false;
      assert.equal(item.mime, 'audio/mpeg');
      assert.equal(item.audios.length, 1);
      assert.equal(item.audios[0].durationSeconds, 1);
      return true;
    }, 'Audio upload did not finish');
    await button('素材').click();
    const audio = window.locator('.reference-panel audio[controls]');
    await audio.waitFor();
    await until(() => audio.evaluate((el) => Math.abs(el.duration - 1) < 0.1), 'Audio metadata unavailable');
    const shot = await audio.screenshot({ path: join(artifacts, id + '-audio.png'), scale: 'css' });
    const { width, data } = decodePng(shot);
    const offset = (width * 8 + Math.floor(width / 2)) * 4;
    const surface = await audio.evaluate((el) => getComputedStyle(el).getPropertyValue('--page-subtle').trim());
    const expected = surface.slice(1).match(/../g).map((value) => parseInt(value, 16));
    const actual = [...data.subarray(offset, offset + 3)];
    assert(actual.every((v, i) => Math.abs(v - expected[i]) < 4), id + ' audio ' + actual + ' vs ' + surface);
    await audio.evaluate(async (el) => {
      await el.play();
      el.pause();
      el.currentTime = 0.5;
    });
    assert(await audio.evaluate((el) => el.paused && el.currentTime === 0.5));
    record(id + ' audio surface, playback, pause and seek');
  } finally {
    const local = new Store(join(dir, 'local.sqlite'));
    try {
      local.remove('reference-media', reference, owner);
    } finally {
      local.close();
    }
  }
}
async function checkWindowColors(palette, workspace) {
  const { color, symbolColor } = require('../apps/desktop/window-colors.json')[palette];
  const ink = await window.locator('html').evaluate((root) => {
    const style = getComputedStyle(root);
    return ['heading', 'text', 'accent', 'muted'].map((key) =>
      style.getPropertyValue('--' + key).trim().replace(/^#([a-f\d])([a-f\d])([a-f\d])$/i, '#$1$1$2$2$3$3'),
    );
  });
  for (const value of ink) {
    assert.match(value, /^#[\da-f]{6}$/i, palette);
    assert.doesNotMatch(value, /^#(000000|ffffff)$/i, palette);
  }
  assert.equal(ink[1].toLowerCase(), symbolColor, palette);
  if (process.platform !== 'win32') return;
  const rgb = (hex) => `rgb(${hex.slice(1).match(/../g).map((v) => parseInt(v, 16)).join(', ')})`;
  for (const part of ['.windows-caption', '.sidebar-holder', '.sidebar']) {
    assert.equal(await paint(window.locator(part), 'backgroundColor'), rgb(color), palette + part);
    assert.equal(await paint(window.locator(part), 'backgroundImage'), 'none');
  }
  assert.equal(await paint(window.locator('.windows-caption'), 'color'), rgb(symbolColor));
  assert.notEqual(rgb(color), workspace);
  const header = window.locator('.conversation-header');
  if (await header.isVisible()) {
    const brand = window.locator('.sidebar-brand');
    if (await brand.isVisible() && await window.evaluate(() => innerWidth > 720)) {
      const { y, height } = await header.boundingBox();
      for (const part of ['.sidebar-brand .logo', '.sidebar-brand .icon-button', '.breadcrumb', '.conversation-header .icon-button']) {
        for (const item of await window.locator(part).all()) {
          const box = await item.boundingBox();
          if (box) assert(Math.abs(box.y + box.height / 2 - (y + height / 2)) <= 1, part + ' is off center');
        }
      }
    }
    const panel = window.locator('.main-area');
    assert.equal(await paint(panel, 'borderRadius'), '16px');
    assert.equal(await paint(panel, 'overflow'), 'clip');
    assert.equal(await paint(window.locator('.app-body'), 'backgroundColor'), rgb(color));
    assert.equal(await paint(header, 'backgroundColor'), await paint(window.locator('.messages'), 'backgroundColor'));
  }
  const settingsList = window.locator('.settings-sidebar > nav');
  if (await settingsList.isVisible()) {
    assert.match(await paint(settingsList, 'maskImage'), /linear-gradient/);
    assert.equal(await paint(settingsList, 'overflowY'), 'auto');
  }
  for (const divider of [header, window.locator('.settings-return')]) {
    if (!(await divider.isVisible())) continue;
    assert.equal(await paint(divider, 'borderBottomWidth'), '0px');
    const edge = await divider.evaluate((node) => {
      const style = getComputedStyle(node, '::after');
      return [style.backdropFilter, style.maskImage, style.pointerEvents];
    });
    assert.match(edge[0], /blur\(/);
    assert.match(edge[1], /linear-gradient/);
    assert.equal(edge[2], 'none');
  }
  for (const part of ['.main-area', '.page-scroll', '.workbench', '.composer', '.preview-tabs']) {
    for (const node of await window.locator(part).all()) {
      if (await node.isVisible())
        assert.equal(await paint(node, 'backgroundColor'), workspace, palette + part);
    }
  }
}
async function quitByWindow() {
  const closed = app.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await closed;
  app = undefined;
  await verifyShutdown();
}
async function checkWorkspace() {
  assert.equal(await window.locator('.model-choice option[value="demo"]').count(), 0);
  if (process.platform === 'win32') {
    const bar = window.getByRole('menubar', { name: '应用菜单' });
    const labels = ['文件', '编辑', '视图', '窗口'];
    assert.deepEqual(await bar.getByRole('menuitem').allTextContents(), labels);
    assert.equal(await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isMenuBarVisible()), false);
    await button('打开命令面板').waitFor();
    if (checkAppearance) {
      assert((await bar.boundingBox()).y < 10);
      const searchButton = button('打开命令面板');
      const trigger = await searchButton.boundingBox();
      const logo = await window.locator('.sidebar-brand .logo').boundingBox();
      const rail = await button('收起侧边栏').boundingBox();
      assert(rail.x >= logo.x + logo.width && trigger.x >= rail.x + rail.width);
      assert(Math.abs(rail.y + rail.height / 2 - trigger.y - trigger.height / 2) < 1);
      assert.equal(await window.locator('.windows-caption').getByRole('button', { name: '收起侧边栏' }).count(), 0);
      assert(Math.abs(trigger.y + trigger.height / 2 - logo.y - logo.height / 2) < 1);
      assert.equal(await searchButton.innerText(), '');
      await searchButton.locator('svg').waitFor();
      assert.equal(await window.locator('.windows-caption').getByRole('button', { name: '打开命令面板' }).count(), 0);
      assert.equal(await window.locator('.traffic-lights, .titlebar').count(), 0);
      assert((await window.locator('.app-body').boundingBox()).y <= 34);
      assert(await window.evaluate(() => document.documentElement.scrollHeight === innerHeight));
      await window.screenshot({
        path: join(artifacts, 'window-menu.png'),
        clip: { x: 0, y: 0, width: 870, height: 132 },
      });
    }
    for (const label of labels) {
      await app.evaluate(({ Menu }, name) => {
        const menu = Menu.getApplicationMenu().items.find((item) => item.label === name).submenu;
        menu.once('menu-will-show', () => setTimeout(() => menu.closePopup(), 150));
      }, label);
      const item = bar.getByRole('menuitem', { name: label });
      await item.click();
      await bar.locator('[aria-expanded="true"]').waitFor();
      await bar.locator('[aria-expanded="true"]').waitFor({ state: 'hidden' });
    }
    record('Windows caption exposes four native menus with no second menu row');
  }
  assert.equal(await button('筛选侧边栏').count(), 0);
  assert.equal((await button('管理项目').innerText()).trim(), '项目');
  await button('项目操作：星露秘境').click();
  const projectMenu = window.getByRole('menu', { name: '星露秘境的项目操作' });
  await projectMenu.getByRole('menuitem', { name: '配置' }).waitFor();
  await projectMenu.getByRole('menuitem', { name: '新建会话' }).waitFor();
  await window.keyboard.press('Escape');
  await button('打开命令面板').click();
  const search = window.getByRole('combobox', { name: '搜索命令、会话或页面' });
  await search.fill('角色移动');
  await window.getByRole('option', { name: /角色移动与交互/ }).waitFor();
  await search.press('Enter');
  await window.locator('.breadcrumb strong').filter({ hasText: '角色移动与交互' }).waitFor();
  if (process.platform === 'win32') {
    assert.equal(await button('项目配置').count(), 0);
    assert.equal(await button('会话操作').count(), 0);
    const dialog = window.getByRole('dialog');
    await button('项目操作：星露秘境').click();
    await projectMenu.getByRole('menuitem', { name: '配置' }).click();
    await dialog.getByText('项目目录', { exact: true }).waitFor();
    await dialog.getByLabel(/默认工作台/).waitFor();
    assert.equal(await dialog.locator('.project-settings-facts code').isVisible(), false);
    await dialog.screenshot({ path: join(artifacts, 'settings-compact.png'), scale: 'css', animations: 'disabled' });
    await dialog.locator('summary').first().click();
    await dialog.locator('.project-settings-facts code').waitFor();
    for (const label of ['技能与工具', '项目经验']) {
      await dialog.getByRole('tab', { name: label }).click();
      await dialog.screenshot({ path: join(artifacts, label + '.png'), scale: 'css', animations: 'disabled' });
    }
    await button('关闭对话框').click();
    await button('快速管理会话 角色移动与交互').click();
    assert.equal(await button('分叉会话').count(), 0);
    await button('关闭对话框').click();
    await button('快速管理会话 第一关 · 森林入口').click();
    assert.equal(await dialog.getByLabel('会话名称').inputValue(), '第一关 · 森林入口');
    await dialog.screenshot({ path: join(artifacts, 'session-compact.png'), scale: 'css', animations: 'disabled' });
    await button('分叉会话').click();
    await dialog.getByLabel('分叉位置').waitFor();
    await button('关闭对话框').click();
    assert.equal(await window.locator('.breadcrumb strong').innerText(), '角色移动与交互');
    await button('打开命令面板').click();
    await search.fill('森林入口');
    await window.getByRole('option', { name: /第一关 · 森林入口/ }).waitFor();
    await search.press('Escape');
    assert.equal(await window.locator('.breadcrumb strong').innerText(), '角色移动与交互');
    await button('收起侧边栏').click();
    await button('打开命令面板').click();
    await search.waitFor();
    await search.press('Escape');
    await search.waitFor({ state: 'hidden' });
    await button('项目配置').click();
    assert.equal(await dialog.getByLabel('项目名称').inputValue(), '星露秘境');
    await button('关闭对话框').click();
    await button('会话操作').click();
    assert.equal(await dialog.getByLabel('会话名称').inputValue(), '角色移动与交互');
    await button('关闭对话框').click();
    await button('展开侧边栏').click();
    record('Sidebar actions target the right session and project, with header access when hidden');
  }
  await window.keyboard.press('ControlOrMeta+k');
  await search.waitFor();
  await window.locator('.command-palette').screenshot({ path: join(artifacts, 'commands.png'), scale: 'css' });
  await search.press('Escape');
  await search.waitFor({ state: 'hidden' });
  record('Brand search switches sessions, remains available with sidebar collapsed and supports Ctrl+K');
  {
    const editor = window.getByRole('textbox', { name: '发送消息', exact: true });
    const hint = window.locator('.has-task-hint textarea');
    await hint.waitFor();
    assert.equal(await window.locator('.suggestions, .task-hint-key').count(), 0);
    const initialHint = await editor.getAttribute('placeholder');
    await until(async () => (await editor.getAttribute('placeholder')) !== initialHint, 'Empty draft did not rotate');
    const placeholder = await editor.getAttribute('placeholder');
    const suggested = placeholder.replace(/（按\sTab\s填\u2060?入）$/, '');
    assert.notEqual(suggested, placeholder);
    assert([
      '阅读项目说明和目录，概括项目目标、结构和下一步。',
      '按主题整理现有资料，列出要点和对应的来源文件。',
      '根据项目现状，拟一份包含步骤和验收标准的工作计划。',
    ].includes(suggested));
    assert(await editor.evaluate((node) => Number(getComputedStyle(node, '::placeholder').opacity) < 1));
    assert.equal(await editor.inputValue(), '');
    await editor.press('Tab');
    assert.equal(await editor.inputValue(), suggested);
    assert(await hint.isHidden());
    assert(await editor.evaluate((node) => node === document.activeElement && node.selectionStart === node.value.length));
    await delay(5200);
    assert.equal(await editor.inputValue(), suggested);
    await editor.fill('');
    await hint.waitFor();
    assert.equal(await editor.getAttribute('placeholder'), placeholder);
    await editor.press('Escape');
    await hint.waitFor({ state: 'hidden' });
    await editor.press('Tab');
    assert.equal(await editor.inputValue(), '');
    await editor.fill('第一行');
    await editor.press('Shift+Enter');
    await editor.pressSequentially('2');
    assert.equal(await editor.inputValue(), '第一行\n2');
    await editor.fill('');
    assert.equal(await editor.inputValue(), '');
    assert.equal(await window.getByRole('combobox', { name: '工作台', exact: true }).count(), 0);
    await window.getByRole('button', { name: /^选择模型/ }).waitFor();
    assert.equal(await window.getByRole('slider', { name: '思考深度' }).isVisible(), false);
    record('Quick tasks and multiline input work; team selection stays in project settings');
  }
  const openHistory = async () => {
    await button('打开命令面板').click();
    await button('查看全部会话').click();
    await window.locator('.session-history-page').waitFor();
  };
  await openHistory();
  await button('收起侧边栏').click();
  await setting();
  const settingsNav = window.getByRole('navigation', { name: '设置分类' });
  assert.deepEqual(await settingsNav.getByRole('button').allTextContents(), [
    '常规', '套餐管理', '我的订单', '使用额度', '个人空间', '桌面宠物', '界面皮肤',
  ]);
  const back = button('返回应用');
  assert.equal(await window.locator('.account-settings').count(), 0);
  await window.getByText('高级设置', { exact: true }).click();
  await window.getByLabel('后端服务地址', { exact: true }).waitFor();
  await window.getByText('高级设置', { exact: true }).click();
  await window.screenshot({ path: join(artifacts, 'general.png') });
  for (const [label, content] of [
    ['套餐管理', '购买猫粮'],
    ['我的订单', '暂无订单'],
    ['使用额度', '剩余猫粮'],
    ['个人空间', '云端素材空间'],
  ]) {
    await settingsNav.getByRole('button', { name: label, exact: true }).click();
    await window.getByRole('heading', { name: label, level: 1, exact: true }).waitFor();
    await window.getByText(content, { exact: true }).waitFor();
    assert.equal(await settingsNav.locator('[aria-current="page"]').innerText(), label);
    assert.equal(await window.locator('.account-nav').count(), 0);
    await button('刷新账号数据').waitFor();
    if (label === '使用额度') await window.locator('.account-heatmap').waitFor();
    if (label === '我的订单') assert.equal(await window.locator('.billing-hero').count(), 0);
    await window.screenshot({ path: join(artifacts, label + '.png') });
  }
  record('All four account pages open from the settings sidebar with their own refresh action');
  await button('桌面宠物').click();
  await window.locator('.desktop-pet-settings').waitFor();
  assert.equal(await button('桌面宠物').getAttribute('aria-current'), 'page');
  await back.click();
  await button('展开侧边栏').click();
  assert(await window.locator('.session-history-page').isVisible());
  const mainNav = window.getByRole('navigation', { name: '主导航' });
  const destinations = ['任务看板', '工具', '资源'];
  assert.deepEqual(await mainNav.getByRole('button').allTextContents(), destinations);
  const sessionEntry = window.locator('.project-tree .session-item').filter({ hasText: '角色移动与交互' });
  for (const label of ['历史会话', ...destinations, '定时任务']) {
    if (label !== '历史会话') {
      const container = label === '定时任务' ? window.locator('.projects-caption') : mainNav;
      const entry = container.getByRole('button', { name: label, exact: true });
      await entry.click();
      assert.equal(await entry.getAttribute('aria-current'), 'page');
      assert.equal(await mainNav.locator('[aria-current]').count(), label === '定时任务' ? 0 : 1);
      assert.equal(await window.getByRole('tablist', { name: '工具分类' }).count(), label === '工具' ? 1 : 0);
    }
    await sessionEntry.click();
    await window.locator('.breadcrumb strong').filter({ hasText: '角色移动与交互' }).waitFor();
    assert.equal(await sessionEntry.getAttribute('aria-current'), 'true');
    assert.equal(await mainNav.locator('[aria-current]').count(), 0);
  }
  record('Project sessions reopen directly from history, tools and resources without a workspace button');
  record('The settings sidebar opens independently and Back restores the last page and sidebar');
  await setting();
  const runtime = await window.evaluate(() => window.lightmaoDesktop.runtimeStatus());
  assert(runtime.trayAvailable && runtime.keepRunning && runtime.ownsAgent && runtime.agentOnline);
  assert.equal(await window.evaluate(() => typeof window.require), 'undefined');
  record('Actual native tray, isolated renderer, owned Agent and background preference are ready');
  const pet = await window.evaluate(() =>
    window.lightmaoDesktop.updateDesktopPet({ size: 'large' }),
  );
  return { mainNav, openHistory, pet };
}

const currentMark = '.skin-option[data-active="true"] .logo-mark';
async function checkAppliedLogo(path) {
  await checkLogo(path, currentMark);
  // Settings replaces the macOS workspace sidebar with its own navigation.
  await button('返回应用').click();
  await checkLogo(path, brandMark);
  await setting();
  await appearance();
  await checkMark(currentMark, path);
}
const selectPreset = async (id, name) => {
  await option(name).click();
  await window.locator(`html[data-lightmao-preset="${id}"]`).waitFor();
};
const previewMark = '.skin-editor-preview .logo-mark';

async function checkFontSettings() {
  await appearance();
  const fonts = window.getByRole('region', { name: '界面字体' });
  await fonts.getByRole('heading', { name: '字体', exact: true, level: 2 }).waitFor();
  await fonts.getByRole('heading', { name: '字体颜色', level: 3 }).waitFor();
  assert(await option('系统默认').isChecked());
  await option('轻喵手写').check();
  const sample = window.getByRole('textbox', { name: '试写' });
  assert.match(await paint(sample, 'fontFamily'), /Mao Hand/);
  assert(await window.evaluate(async () => {
    const loaded = await document.fonts.load('24px "Mao Hand"', '轻喵');
    return loaded.length === 1 && loaded[0].status === 'loaded';
  }));
  await sample.fill('新建会话');
  await window.getByRole('slider', { name: '预览字号' }).fill('32');
  assert.equal(await paint(sample, 'fontSize'), '32px');
  await button('重置示例').click();
  assert.match(await sample.inputValue(), /轻喵/);
  assert.equal(await paint(sample, 'fontSize'), '24px');
  await window.screenshot({ path: join(artifacts, 'font-settings.png'), scale: 'css' });
  await button('常规').click();
  await appearance();
  assert(await option('轻喵手写').isChecked());
  await option('系统默认').check();
  assert.doesNotMatch(await paint(sample, 'fontFamily'), /Mao Hand/);
  record('Interface font loads, previews, survives settings navigation and resets to system');
}

async function checkSkins({ mainNav, openHistory, pet }) {
  await checkFontSettings();
  await appearance();
  assert(await option('月下剑影').isChecked());
  assert.equal(await window.getByRole('radio', { name: /月下剑影/ }).count(), 1);
  assert.equal(await window.locator('.skin-editor').count(), 0);
  await checkMark(currentMark, blueLogo);
  for (const [name, expected] of [
    ['默认外观', silhouetteLogo],
    ['黑底白字', silhouetteLogo],
    ['蜜桃微光', coralLogo],
    ['蓝脉冲', coralLogo],
    ['雪庭', blueLogo],
    ['月下剑影', blueLogo],
  ]) {
    const mark = window.locator('.skin-option').filter({ has: option(name) }).locator('.logo-mark');
    await mark.waitFor();
    assert.equal(await mark.getAttribute('src'), expected);
  }
  const image = await window
    .locator('.skin-option')
    .filter({ has: option('月下剑影') })
    .locator('img.skin-thumbnail')
    .evaluate((img) => img.src);
  const artwork = await window.evaluate(async url => {
    const response = await fetch(url);
    const reader = new FileReader();
    return new Promise(resolve => {
      reader.onload = () => resolve(reader.result);
      response.blob().then(blob => reader.readAsDataURL(blob));
    });
  }, image);
  assert.match(artwork, /^data:image\/png;base64,/);
  const png = Buffer.from(artwork.split(',')[1], 'base64');
  const { width, data } = decodePng(png);
  assert.equal(data[(100 * width + 100) * 4 + 3], 0);
  assert(data[(223 * width + 1060) * 4 + 3] >= 240);
  assert.deepEqual(await window.evaluate(() => window.lightmaoDesktop.desktopPetStatus()), pet);
  await window.screenshot({ path: join(artifacts, 'skin-settings.png') });
  const workbench = window.locator('.workbench');
  const session = (title) => window.locator('.session-item').filter({ hasText: title });
  const startTime = await window.evaluate(() => performance.timeOrigin);
  const themes = [
    ['peach-light', '蜜桃微光', 'peach-light', 'rgb(255, 250, 245)', coralLogo],
    ['blue-pulse', '蓝脉冲', 'blue-pulse-city', 'rgb(9, 15, 28)', coralLogo],
    ['snow-garden', '雪庭', 'snow-garden', 'rgb(247, 248, 245)', blueLogo],
    [moonlitPreset, '月下剑影', moonlitPreset, 'rgb(239, 247, 255)', blueLogo],
  ];
  for (const [id, name, artworkId, pageColor, logo] of themes) {
    await selectPreset(id, name);
    await button('常规').click();
    assert.equal(await paint(window.locator('.page-scroll'), 'backgroundColor'), pageColor);
    await checkWindowColors(id, pageColor);
    await button('返回应用').click();
    const newChat = window.locator('button.new-chat');
    assert.equal(await newChat.locator('span').innerText(), '新会话');
    for (const property of ['backgroundColor', 'backgroundImage', 'color', 'boxShadow']) {
      assert.equal(await paint(newChat, property), await paint(button('工具'), property), id + ' ' + property);
    }
    if (process.platform === 'win32') {
      for (const [name, selector] of [
        ['工具', '.tool-center'],
        ['资源', '.library-page:visible'],
        ['历史会话', '.session-history-page'],
      ]) {
        if (name === '历史会话') await openHistory();
        else await button(name).click();
        await window.locator(selector).waitFor();
        await checkWindowColors(id, pageColor);
        if (name === '工具' && id === 'snow-garden') {
          for (const [tab, search, category] of [
            ['插件', '搜索插件…', '素材制作'],
            ['技能', '搜索技能…', '程序开发'],
          ]) {
            await window.getByRole('tab', { name: tab, exact: true }).click();
            if (tab === '技能') await button('我的技能').click();
            const groups = window.locator('.capability-group');
            const heading = groups.locator('summary').filter({ hasText: category });
            await heading.waitFor();
            assert(await groups.count() > 1);
            for (const group of await groups.all()) {
              const count = await group.locator('.capability-card').count();
              assert(count > 0);
              assert.equal(await group.locator('summary span').innerText(), String(count));
            }
            await window.screenshot({ path: join(artifacts, tab + '-groups.png'), scale: 'css' });
            await heading.click();
            assert.equal(await groups.locator('summary').filter({ hasText: category }).evaluate((el) => el.parentElement.open), false);
            const input = window.getByPlaceholder(search);
            await input.fill(category);
            await groups.filter({ has: window.locator('summary', { hasText: category }) }).locator('.capability-card').first().waitFor();
            await input.clear();
          }
          record('Plugin and skill categories show counts, collapse and reopen on search');
        }
      }
    }
    await session('角色移动与交互').click();
    await window.locator('.workbench[data-skin-view="welcome"]').waitFor();
    await checkLogo(logo, brandMark);
    assert.equal(await window.locator('.welcome-mark').count(), 0);
    // The previous skin may have left this session's preview open on either platform.
    if (await workbench.locator('.preview-panel').isVisible()) await button('关闭预览面板').click();
    if (process.platform === 'win32') {
      await checkWindowColors(id, pageColor);
      await window.screenshot({ path: join(artifacts, id + '-frame.png'), scale: 'css' });
      const picker = workbench.getByRole('button', { name: /^选择模型/ });
      await picker.click();
      const model = workbench.getByRole('combobox', { name: '模型模式' });
      const modelLabel = workbench.locator('.current-model .selection-label');
      const accountName = window.locator('.sidebar-account-text');
      const addHint = workbench.locator('.composer-add-hint');
      assert.equal(await paint(modelLabel, 'fontSize'), '13px');
      assert.equal(await paint(accountName, 'fontSize'), await paint(modelLabel, 'fontSize'));
      assert.equal(await paint(accountName, 'fontWeight'), await paint(modelLabel, 'fontWeight'));
      assert.equal(await paint(addHint, 'fontSize'), '12px');
      assert.equal(await paint(addHint, 'fontWeight'), '400');
      assert.equal(await paint(workbench.locator('.composer textarea'), 'fontSize'), '14px');
      const before = await model.inputValue();
      const hoverMenu = workbench.getByRole('listbox', { name: '选择模型' });
      const editor = workbench.locator('.composer textarea').first();
      assert.equal(await workbench.locator('.current-model > svg').count(), 0);
      await editor.focus();
      await model.hover();
      await hoverMenu.waitFor();
      assert(await editor.evaluate((node) => node === document.activeElement));
      assert.deepEqual(
        await hoverMenu.getByRole('option').allTextContents(),
        await model.locator('option').allTextContents(),
      );
      const box = await model.boundingBox();
      await window.mouse.move(box.x + box.width / 2, box.y - 3);
      assert(await hoverMenu.isVisible());
      await hoverMenu.getByRole('option').first().hover();
      await window.mouse.move(box.x - 12, box.y + box.height / 2);
      await hoverMenu.waitFor({ state: 'hidden' });
      assert.equal(await model.inputValue(), before);
      await model.click();
      await workbench.locator('.model-choice select:open').waitFor();
      assert.equal(await paint(model, 'appearance'), 'base-select');
      const options = model.locator('option');
      await options.first().waitFor();
      const labels = await options.allTextContents();
      assert.deepEqual(labels, ['DeepSeek V4.1 Flash · 261017', 'Kimi K3.1 Pro', 'Doubao Seed Evolving', 'GLM 5.4', 'Coze 2.2 Turbo', 'DeepSeek V4.1 Flash · 261214']);
      assert.equal(await model.locator('optgroup').count(), 0);
      const first = await options.first().boundingBox();
      const last = await options.last().boundingBox();
      const trigger = await model.boundingBox();
      assert(first && last && first.y >= 0 && last.y + last.height <= trigger.y, id + ' picker must open above the input');
      const selected = model.locator('option:checked');
      assert.notEqual(await paint(selected, 'backgroundColor'), 'rgba(0, 0, 0, 0)');
      await window.screenshot({ path: join(artifacts, id + '-model.png'), scale: 'css',
        clip: { x: Math.max(0, first.x - 25), y: first.y - 20, width: 315, height: trigger.y - first.y + 65 } });
      await window.keyboard.press('ArrowDown');
      await window.keyboard.press('Escape');
      await workbench.locator('.model-choice select:open').waitFor({ state: 'hidden' });
      assert.equal(await model.inputValue(), before);
      if (id === moonlitPreset) {
        const second = await options.nth(1).getAttribute('value');
        await model.click();
        await window.keyboard.press('Home');
        await window.keyboard.press('ArrowDown');
        await window.keyboard.press('Enter');
        await until(async () => (await model.inputValue()) === second && await model.isEnabled(), 'Keyboard model selection failed');
        assert.equal(await workbench.locator('.current-model .selection-label').innerText(), labels[1]);
        await model.click();
        await options.first().waitFor();
        await window.screenshot({ path: join(artifacts, 'selected-model.png'), scale: 'css',
          clip: { x: Math.max(0, first.x - 34), y: first.y - 28, width: 320, height: trigger.y - first.y + 77 } });
        await window.keyboard.press('Home');
        await window.keyboard.press('Enter');
        await until(async () => (await model.inputValue()) === before && await model.isEnabled(), 'Initial model did not restore');
        record('Only model names appear in the picker and keyboard selection updates the checked model');
      }
      await picker.click();
      await model.waitFor({ state: 'hidden' });
    }
    if (!(await workbench.locator('.preview-panel').isVisible()))
      await button('切换预览面板').click();
    {
      const start = workbench.locator('.workspace-start');
      await start.waitFor();
      assert.equal(await button('切换预览面板').count(), 0);
      assert.equal(await button('关闭预览面板').count(), 1);
      const lookup = start.getByRole('combobox');
      const open = start.getByRole('button', { name: '打开', exact: true });
      const choices = start.getByRole('group', { name: '打开方式' });
      await open.waitFor();
      assert.equal(await choices.count(), 0);
      if (id === 'peach-light')
        await start.screenshot({ path: join(artifacts, 'workspace-closed.png') });
      assert.equal(await open.locator('svg').count(), 1);
      await open.hover();
      await choices.waitFor();
      const triggerBox = await open.boundingBox();
      await window.mouse.move(triggerBox.x + triggerBox.width / 2, triggerBox.y + triggerBox.height + 2);
      assert(await choices.isVisible());
      await choices.getByRole('button').first().hover();
      await lookup.hover();
      await choices.waitFor({ state: 'hidden' });
      await open.hover();
      await choices.waitFor();
      const names = await choices.getByRole('button').allTextContents();
      assert.equal(await choices.locator('svg').count(), 0);
      for (const label of ['画布', '运行', '素材', '文件', '预览', '活动记录', '生成素材'])
        assert(names.some((name) => name.includes(label)), label);
      assert.equal(names.filter((name) => name.includes('活动记录')).length, 1);
      if (id === 'peach-light')
        await start.screenshot({ path: join(artifacts, 'workspace-open.png') });
      await open.press('ArrowDown');
      await choices.locator('button:focus').waitFor();
      await window.keyboard.press('Escape');
      assert.equal(await choices.count(), 0);
      assert(await open.evaluate((button) => button === document.activeElement));
      await open.click();
      await lookup.click();
      assert.equal(await choices.count(), 0);
      await start.getByRole('listbox').waitFor();
      if (id === 'peach-light') {
        await lookup.press('Escape');
        await open.hover();
        await choices.getByRole('button', { name: '画布', exact: true }).click();
      } else {
        await lookup.fill('画布');
        await lookup.press('Enter');
      }
      const emptyCanvas = workbench.locator('.canvas-empty');
      await emptyCanvas.getByRole('heading', { name: '拖入图片或视频' }).waitFor();
      assert.equal(await emptyCanvas.locator('svg:not(button svg)').count(), 0);
      await emptyCanvas.getByRole('button', { name: '导入素材' }).waitFor();
      const canvasTab = workbench.getByRole('tab', { name: '画布', exact: true });
      assert.equal(await canvasTab.locator('svg').count(), 0);
      const canvasInk = await paint(canvasTab, 'color');
      const activeTab = workbench.locator('.artifact-tab.active');
      const selectedTool = workbench.locator('.canvas-icon[aria-pressed="true"]').first();
      const accent = await workbench.evaluate((node) => {
        const swatch = document.createElement('span');
        swatch.style.color = 'var(--accent)';
        node.append(swatch);
        const ink = getComputedStyle(swatch).color;
        swatch.remove();
        return ink;
      });
      assert.equal(canvasInk, accent, id);
      assert.equal(await paint(selectedTool, 'color'), accent, id);
      assert.equal(await paint(workbench.locator('.canvas-primary'), 'backgroundColor'), canvasInk, id);
      assert.equal(await paint(activeTab, 'backgroundColor'), await paint(selectedTool, 'backgroundColor'), id);
      assert((await paint(activeTab, 'boxShadow')).includes(canvasInk), id);
      await button('新标签页').click();
      await button('展开新标签页').click();
      await button('恢复分栏').click();
      await button('关闭新标签页').click();
      await workbench.locator('.canvas-empty').waitFor();
      await checkAudioSkin(id);
    }
    await workbench
      .locator('.preview-tabs')
      .getByRole('button', { name: '预览', exact: true })
      .click();
    await workbench.locator('.preview-empty').waitFor();
    const background = await paint(workbench, 'backgroundImage');
    const conversation = workbench.locator('.conversation');
    const welcomeColor = await paint(conversation, 'backgroundColor');
    assert.match(background, new RegExp(`linear-gradient.*${artworkId}`));
    assert.equal(welcomeColor, 'rgba(0, 0, 0, 0)');
    await checkWindowColors(id, pageColor);
    if (id === 'peach-light') {
      const previewColor = await window.evaluate(() => {
        const sample = document.createElement('span');
        sample.style.backgroundColor = 'color-mix(in srgb, #fffaf5 12.5%, transparent)';
        document.body.append(sample);
        const color = getComputedStyle(sample).backgroundColor;
        sample.remove();
        return color;
      });
      assert.equal(
        await paint(workbench.locator('.preview-panel'), 'backgroundColor'),
        previewColor,
      );
    }
    if (id === 'blue-pulse') {
      assert.match(
        await paint(workbench.locator('.preview-scroll'), 'backgroundImage'),
        /blue-pulse-qingmiao/,
      );
      await button('关闭预览面板').click();
      await window.locator('.workbench:not(.with-preview)').waitFor();
      await button('切换预览面板').waitFor();
      assert.match(
        await paint(workbench, 'backgroundImage'),
        /blue-pulse-qingmiao.*blue-pulse-city/,
      );
      await button('切换预览面板').click();
      await window.locator('.workbench.with-preview').waitFor();
      await button('关闭新标签页').click();
    }
    await window.screenshot({ path: join(artifacts, `${id}-home.png`) });
    if (id === moonlitPreset) {
      const originalBounds = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getBounds(),
      );
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 740));
      await until(
        async () => (await window.evaluate(() => window.innerWidth)) < 1000,
        'Window did not resize',
      );
      assert.match(await paint(workbench, 'backgroundImage'), /moonlit-swordswoman/);
      await window.screenshot({ path: join(artifacts, 'moonlit-narrow.png') });
      await app.evaluate(({ BrowserWindow }, bounds) =>
        BrowserWindow.getAllWindows()[0].setBounds(bounds), originalBounds);
    }
    await session('第一关 · 森林入口').click();
    await window
      .locator('.workbench[data-skin-view="conversation"] .assistant-body')
      .first()
      .waitFor();
    const chatBackground = await paint(workbench, 'backgroundImage');
    const chatColor = await paint(conversation, 'backgroundColor');
    await checkMark('.agent-avatar .logo-mark', logo);
    assert.match(chatBackground, new RegExp(artworkId));
    assert(background !== chatBackground || welcomeColor !== chatColor, `${name} chat overlay`);
    await checkWindowColors(id, pageColor);
    await window.screenshot({ path: join(artifacts, `${id}-chat.png`) });
    if (id === 'peach-light' && process.platform === 'win32') {
      const panel = workbench.locator('.preview-panel');
      if (!(await panel.isVisible())) await button('切换预览面板').click();
      // A running desktop window can outlive a rebuild that removes its old canvas chunk.
      const staleChunk = '**/MediaCanvas-*.js';
      await window.route(staleChunk, (route) => route.fulfill({ status: 404, body: 'Not found' }));
      await panel.getByRole('button', { name: '打开', exact: true }).click();
      await panel.getByRole('group', { name: '打开方式' }).getByRole('button', { name: '画布' }).click();
      const forest = panel.locator('[data-canvas-item="builtin:forest"] img');
      await forest.waitFor();
      await forest.evaluate((image) => image.decode());
      assert.equal(await panel.getByRole('button', { name: /导入素材/ }).count(), 1);
      assert.equal(await panel.getByRole('button', { name: '浏览项目文件' }).count(), 0);
      assert(await conversation.isVisible());
      await window.unroute(staleChunk);
      await button('展开画布').click();
      await button('关闭预览面板').waitFor();
      await button('恢复分栏').click();
      await button('素材').click();
      const analysis = panel.locator('.reference-panel');
      assert.equal(await button('参考分析').getAttribute('aria-pressed'), 'true');
      await analysis.getByText('从输入框「＋」添加录屏或音频').waitFor();
      assert.equal(await analysis.locator('input[type=file]').count(), 0);
      const add = button('添加技能或资料');
      const picker = window.getByRole('dialog', { name: '添加', exact: true });
      const draft = window.getByRole('textbox', { name: '发送消息', exact: true });
      await draft.fill('保留未发送的草稿');
      await add.click();
      await button('添加本机图片、文件、录屏或音频').waitFor();
      const box = await picker.boundingBox();
      const composer = await window.locator('.composer').boundingBox();
      assert(box && composer && Math.abs(box.x - composer.x) < 1 && box.y > 0);
      assert(box.width <= composer.width + 1 && box.y + box.height <= composer.y);
      await window.screenshot({ path: join(artifacts, 'composer-add.png'), scale: 'css' });
      await window.keyboard.press('ArrowDown');
      await window.keyboard.press('Enter');
      await button('移除Goal模式').waitFor();
      assert.equal(await draft.inputValue(), '保留未发送的草稿');
      assert.equal(await picker.count(), 0);
      await add.click();
      await picker.getByRole('button', { name: /计划模式/ }).click();
      await button('移除Plan模式').click();
      assert.equal(await draft.inputValue(), '保留未发送的草稿');
      await draft.fill('');
      await add.click();
      const skillGroup = picker.getByRole('group', { name: '技能', exact: true });
      const listed = await skillGroup.locator('button span').allTextContents();
      for (const skill of api.store.list('skill', owner)) assert(listed.includes(skill.name), skill.name);
      const choices = picker.getByRole('checkbox', { disabled: false });
      const chips = workbench.locator('.context-chips button');
      await choices.first().check();
      await choices.last().check();
      assert.equal(await chips.count(), 2);
      await picker.screenshot({ path: join(artifacts, 'composer-selected.png'), scale: 'device' });
      await draft.click();
      assert.equal(await picker.count(), 0);
      await add.click();
      await choices.first().uncheck();
      await choices.last().uncheck();
      assert.equal(await chips.count(), 0);
      const chooser = window.waitForEvent('filechooser');
      await window.keyboard.press('Control+u');
      await (await chooser).setFiles([]);
      assert.equal(await picker.count(), 0);
      await add.click();
      await window.keyboard.press('Escape');
      assert.equal(await picker.count(), 0);
      record('Add menu preserves the draft across modes, toggles skill and asset, and opens the file picker');
      record('Reference analysis points to the composer as the sole upload control');
      await button('生成素材').click();
      await panel.locator('.media-job-list').waitFor();
      await button('运行').click();
      await panel.locator('.activity-panel').waitFor();
      await button('运行轨迹').click();
      await panel.locator('.trace-panel').waitFor();
      await button('协作任务').click();
      await panel.locator('.subagents-panel').waitFor();
      await button('预览').click();
      await panel.getByText('森林入口', { exact: true }).waitFor();
      await window.locator('.document-link').click();
      const design = panel.getByRole('tabpanel', { name: '关卡设计.md' });
      await design.getByRole('heading', { name: '验收清单' }).waitFor();
      const cover = design.getByRole('button', { name: '在画布中打开森林入口概念图' });
      await cover.locator('img').evaluate((image) => image.decode());
      await cover.click();
      await forest.waitFor();
      assert.equal(await panel.locator('[data-canvas-item]').count(), 1);
      await panel.getByRole('tab', { name: '关卡设计.md' }).click();
      await design.getByRole('heading', { name: '验收清单' }).waitFor();
      record('The design cover opens the original forest image in the canvas without duplicates');
      await button('新标签页').click();
      await panel.locator('.workspace-recent').click();
      await design.getByRole('heading', { name: '森林入口' }).waitFor();
      await button('关闭 关卡设计.md').click();
      await button('新标签页').click();
      const searchFile = panel.getByRole('combobox', { name: '搜索文件或输入 URL' });
      await searchFile.fill('关卡设计');
      await searchFile.press('Enter');
      await design.getByRole('heading', { name: '验收清单' }).waitFor();
      assert.equal(await panel.getByRole('tab', { name: '关卡设计.md' }).count(), 1);
      await button('关闭 关卡设计.md').click();
      record('Markdown opens from the conversation, recommended item and file search');
      await button('关闭预览面板').click();
      record('Canvas import, media and run sections share a single set of controls');
      record('Opening the canvas after a desktop rebuild preserves chat and the sample preview');
    }
    await setting();
    await appearance();
  }
  assert.equal(await window.evaluate(() => performance.timeOrigin), startTime);
  record('Skin changes update the workspace logos and favicon without reloading');
  record(
    'The legacy wallpaper becomes one Moonlit preset; all four presets have distinct welcome and conversation art',
  );
  await selectPreset('snow-garden', '雪庭');
  await button('我的皮肤').click();
  const draftBeforeSave = await window.evaluate(() => window.lightmaoDesktop.appearance());
  assert.deepEqual(draftBeforeSave, { selected: 'snow-garden' });
  const sample = window.locator('.skin-sample-stage');
  const material = window.getByLabel('背景素材', { exact: true });
  const palette = window.getByLabel('界面配色', { exact: true });
  assert.equal(await window.locator(previewMark).count(), 1);
  await material.selectOption('peach-light');
  await checkMark(previewMark, coralLogo);
  await checkLogo(blueLogo, currentMark);
  await option('月弧').check();
  await checkMark(previewMark, silhouetteLogo);
    await option('剪影猫').check();
    await checkMark(previewMark, '/assets/lightmao-orange.png');
  await option('浅蓝轻喵').check();
  await checkMark(previewMark, blueLogo);
  await window.locator('.skin-editor').getByRole('radio', { name: '跟随皮肤', exact: true }).check();
  await checkMark(previewMark, coralLogo);
  await palette.selectOption('blue-pulse');
  await material.selectOption(moonlitPreset);
  await checkMark(previewMark, blueLogo);
  await material.selectOption('none');
  await checkMark(previewMark, coralLogo);
  await material.selectOption(moonlitPreset);
  await palette.selectOption(moonlitPreset);
  const homePreview = await paint(sample, 'backgroundImage');
  assert.match(homePreview, /moonlit-swordswoman/);
  const editor = window.getByRole('form', { name: '专属皮肤', exact: true });
  assert.deepEqual(await editor.locator('button').allTextContents(), ['取消', '保存并应用']);
  assert.equal(await editor.getByLabel('选择本地图片', { exact: true }).count(), 1);
  const strength = editor.getByRole('slider', { name: '首页背景强度', exact: true });
  await strength.fill('100');
  assert.notEqual(await paint(sample, 'backgroundImage'), homePreview);
  await strength.fill('76');
  assert.equal(await paint(sample, 'backgroundImage'), homePreview);
  await editor.screenshot({ path: join(artifacts, 'personal-skin-editor.png') });
  await palette.selectOption('snow-garden');
  await window.getByLabel('皮肤名称', { exact: true }).fill('我的雪夜');
  await window
    .getByLabel('选择本地图片', { exact: true })
    .setInputFiles('apps/web/src/assets/themes/moonlit-swordswoman.png');
  await window.locator('.skin-sample-stage[data-artwork="personal"]').waitFor();
  await palette.selectOption('peach-light');
  await checkMark(previewMark, coralLogo);
  await palette.selectOption('snow-garden');
  await checkMark(previewMark, blueLogo);
  record('Draft logos follow built-in artwork, or the palette for solid and personal backgrounds');
  await window.getByRole('slider', { name: /首页背景强度/ }).fill('76');
  await button('保存并应用').click();
  await window.getByText('专属皮肤已保存并应用。', { exact: true }).waitFor();
  await window.locator(activeSkin + personal).waitFor();
  assert.equal(await window.locator('.skin-editor').count(), 0);
  await window.screenshot({ path: join(artifacts, 'desktop-personal-skin.jpg'), type: 'jpeg' });
  await assert.rejects(
    window.evaluate(async () => {
      const value = await window.lightmaoDesktop.appearance();
      return window.lightmaoDesktop.setAppearance({
        ...value,
        custom: { ...value.custom, opacity: 101 },
      });
    }),
    /专属皮肤配置无效/,
  );
  assert.equal(
    await window.evaluate(() =>
      document.documentElement.style.getPropertyValue('--skin-art-opacity'),
    ),
    '76%',
  );
  await button('返回应用').click();
  await window.locator('button.new-chat').click();
  const customWorkbench = window.locator(`${activeSkin}${personal} .workbench`);
  await customWorkbench.waitFor();
  await checkLogo(blueLogo, brandMark);
  await checkWindowColors('snow-garden', 'rgb(247, 248, 245)');
  const renderedImage = await customWorkbench.evaluate(async (node) => {
    const background = getComputedStyle(node).backgroundImage;
    const url = /url\("(blob:[^"]+)"\)/.exec(background)?.[1];
    if (!url) return null;
    const blob = await fetch(url).then((response) => response.blob());
    return { type: blob.type, size: blob.size };
  });
  assert.deepEqual(renderedImage, { type: 'image/png', size: png.length });
  const customWelcome = await paint(customWorkbench, 'backgroundImage');
  await session('第一关 · 森林入口').click();
  await window
    .locator('.workbench[data-skin-view="conversation"] .assistant-body')
    .first()
    .waitFor();
  assert.notEqual(await paint(customWorkbench, 'backgroundImage'), customWelcome);
  record('Personal art, name, palette and opacity are saved together; unsafe opacity is rejected');
}

async function checkBackgroundTasks() {
  const project = (await request('/local/bootstrap')).projects[0];
  const task = await request('/local/schedules', {
    name: '后台项目检查',
    prompt: '检查当前项目结构',
    projectId: project.id,
    frequency: 'interval',
    intervalMinutes: 60,
    time: '09:00',
    timezone: 'Asia/Shanghai',
    mode: 'ark',
    enabled: true,
  });
  db = new Store(join(dir, 'local.sqlite'));
  const beforeHide = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    false,
  );
  db.put('schedule', owner, {
    ...db.get('schedule', task.id, owner),
    nextRunAt: new Date(0).toISOString(),
  });
  await until(
    () =>
      db
        .list('task-occurrence', owner)
        .some((o) => o.taskId === task.id && o.status === 'completed'),
    'Timer did not execute while window was hidden',
  );
  assert.equal(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    false,
  );
  const occurrence = db.list('task-occurrence', owner)[0];
  assert.equal(db.get('run', occurrence.runId, owner).status, 'completed');
  assert(
    db.list('event', owner).some((e) => e.runId === occurrence.runId && e.type === 'tool.finished'),
  );
  record(
    'Closing the native window hides it; the live scheduler completes a real Pi tool run without a renderer',
  );
  const second = spawn(require('electron'), ['scripts/qa-desktop-entry.cjs'], {
    cwd: resolve('.'),
    env,
    stdio: 'ignore',
  });
  const [exit] = await Promise.race([
    once(second, 'exit'),
    delay(8000).then(() => {
      second.kill();
      throw new Error('Second instance did not exit');
    }),
  ]);
  assert.equal(exit, 0);
  await until(
    () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
    'Second launch did not restore the original window',
  );
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds()),
    beforeHide,
  );
  assert.equal(db.list('task-occurrence', owner).length, 1);
  record(
    'Second launch exits and restores the existing window without starting a duplicate scheduler',
  );
  const journal = new TaskJournal(db);
  const due = { ...db.get('schedule', task.id, owner), nextRunAt: new Date(1).toISOString() };
  db.put('schedule', owner, due);
  await app.evaluate(({ powerMonitor }) => powerMonitor.emit('resume'));
  await until(
    () => db.list('task-occurrence', owner).filter((o) => o.status === 'completed').length === 2,
    'Resume event did not dispatch the due task',
  );
  assert((await window.evaluate(() => window.lightmaoDesktop.runtimeStatus())).resumeAt);
  record(
    'A simulated Electron resume event invokes the authenticated wake path and coalesces overdue work once',
  );
  for (let i = 0; i < 29; i++) {
    const o = journal.enqueue(owner, task.id, 'manual');
    journal.failed(owner, o.id, { statusCode: 400, message: `QA 触发失败 ${i + 1}：运行尚未创建` });
  }
  await window.locator('.projects-caption').getByRole('button', { name: '定时任务', exact: true }).click();
  await window.getByRole('button', { name: /运行记录/ }).click();
  await window.getByText('QA 触发失败 29：运行尚未创建', { exact: true }).waitFor();
  assert.equal(await window.locator('tbody tr').count(), 25);
  await window.getByRole('button', { name: '加载更早记录', exact: true }).click();
  await until(
    async () => (await window.locator('tbody tr').count()) === 31,
    'History did not load the next page',
  );
  assert.equal(await window.getByRole('button', { name: '查看会话', exact: true }).count(), 2);
  await window.locator('.page-scroll').evaluate((node) => (node.scrollTop = 0));
  await window.screenshot({
    path: join(artifacts, 'task-occurrence-history.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  record(
    'History displays pre-run failures and paginates all 31 receipts; only actual runs link to a session',
  );
  await setting();
  const toggle = window.getByRole('switch', { name: '关闭窗口后继续运行', exact: true });
  await toggle.click();
  await until(
    async () => (await toggle.getAttribute('aria-checked')) === 'false',
    'Background preference did not update',
  );
  const preferences = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(preferences.keepRunning, false);
  if (checkAppearance) {
    assert.equal(preferences.appearance.selected, 'custom');
    assert.equal(preferences.appearance.custom.name, '我的雪夜');
    assert.equal(preferences.appearance.custom.opacity, 76);
  }
  assert(!('skin' in preferences) && !('workspaceBackground' in preferences));
  await toggle.scrollIntoViewIfNeeded();
  await window.screenshot({
    path: join(artifacts, 'desktop-background-settings.jpg'),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
  db.close();
  db = undefined;
  await quitByWindow();
  assert((await fetch(apiBase + '/api/health')).ok, 'External API must remain running');
  record(
    'Disabling background persists to disk; closing the window gracefully stops only the owned Agent',
  );
}

async function checkRestoredSkin() {
  await appearance();
  await window.locator(activeSkin + personal).waitFor();
  assert.equal(await window.locator('.skin-editor').count(), 0);
  assert.equal(
    await window.getByRole('button', { name: /我的雪夜/ }).getAttribute('data-active'),
    'true',
  );
  await button('编辑专属皮肤').click();
  await checkMark(previewMark, blueLogo);
  assert.equal(await window.getByRole('slider', { name: /首页背景强度/ }).inputValue(), '76');
  await window.getByLabel('皮肤名称', { exact: true }).fill('未保存的名称');
  await window.keyboard.press('Escape');
  await window.locator('.skin-editor').waitFor({ state: 'detached' });
  await selectPreset('peach-light', '蜜桃微光');
  await checkLogo(coralLogo, currentMark);
  await checkMark('.skin-custom-option .logo-mark', blueLogo);
  await option('默认外观').click();
  await window.locator('html:not([data-lightmao-skin]):not([data-lightmao-artwork])').waitFor();
  await checkAppliedLogo(silhouetteLogo);
  await checkWindowColors('default', 'rgb(255, 255, 255)');
  const logoInk = async (ink) => {
    await window.waitForFunction((value) => {
      const logo = document.querySelector('.skin-option[data-active="true"] .logo-mark');
      return logo && getComputedStyle(logo).filter.includes('#cat-' + value);
    }, ink);
  };
  await logoInk('black');
  for (const [label, ink] of [['官方橙', 'orange'], ['蓝色', 'blue'], ['跟随皮肤', 'black']]) {
    await option(label).click();
    await logoInk(ink);
  }
  const fontField = (key) => window.locator('#font-' + key);
  for (const [key, hex] of Object.entries({ heading: '#343434', text: '#414141', muted: '#666666' }))
    assert.equal(await fontField(key).inputValue(), hex);
  await option('黑底白字').click();
  await window.locator('html[data-lightmao-skin="monochrome-dark"]:not([data-lightmao-artwork])').waitFor();
  assert.equal(await paint(window.locator('.page-scroll'), 'backgroundColor'), 'rgb(0, 0, 0)');
  assert.equal(await fontField('text').inputValue(), '#CECECE');
  await checkWindowColors('monochrome-dark', 'rgb(0, 0, 0)');
  await logoInk('white');
  await option('默认外观').click();
  await window.locator('html:not([data-lightmao-skin])').waitFor();
  await fontField('text').fill('#FFF');
  assert(await button('应用字体颜色').isDisabled());
  await fontField('text').fill('#FFFFFF');
  assert(await button('应用字体颜色').isDisabled());
  await fontField('text').fill('123456');
  assert.deepEqual(await window.locator('.font-sample').allTextContents(), Array(3).fill('预览文字效果'));
  assert.equal(await paint(window.locator('#font-text + .font-sample'), 'color'), 'rgb(18, 52, 86)');
  await button('应用字体颜色').click();
  await window.getByText('字体颜色已保存并应用。').waitFor();
  assert.equal(await paint(window.locator('html'), 'color'), 'rgb(18, 52, 86)');
  await option('蓝脉冲').click();
  await window.locator('html[data-lightmao-skin="blue-pulse"]').waitFor();
  assert.equal(await fontField('text').inputValue(), '#BFCFDF');
  await option('默认外观').click();
  await window.locator('html:not([data-lightmao-skin])').waitFor();
  assert.equal(await fontField('text').inputValue(), '#123456');
  await button('恢复默认').click();
  await window.getByText('已恢复当前皮肤的默认字体颜色。').waitFor();
  assert.equal(await fontField('text').inputValue(), '#414141');
  record('Neutral palette, font color validation, preview, per-skin persistence and reset');
  await window.getByRole('button', { name: /我的雪夜/ }).click();
  await window.locator(activeSkin + personal).waitFor();
  await button('编辑专属皮肤').click();
  assert.equal(await window.getByLabel('皮肤名称', { exact: true }).inputValue(), '我的雪夜');
  await window.getByLabel('上传 Logo', { exact: true }).setInputFiles(
    'apps/web/public/assets/lightmao-silhouette.png',
  );
  await option('我的图标').waitFor();
  const uploaded = await window.locator(previewMark).first().getAttribute('src');
  assert.match(uploaded, /^data:image\/png;base64,/);
  await checkMark(previewMark, uploaded);
  await checkLogo(blueLogo, currentMark);
  await button('保存并应用').click();
  await window.locator('.skin-saved').waitFor();
  await checkAppliedLogo(uploaded);
  await checkMark('.skin-custom-option .logo-mark', uploaded);
  const storedSkin = JSON.parse(await readFile(settingsPath, 'utf8')).appearance.custom;
  assert.equal(storedSkin.logoImage, uploaded);
  assert.equal(storedSkin.artwork, 'personal');
  assert.notEqual(storedSkin.image, uploaded);
  record('Uploaded logos preview independently and persist alongside personal wallpaper');
  await window.getByRole('button', { name: '常规', exact: true }).click();
}

try {
  await launch();
  const workspace = await checkWorkspace();
  if (checkAppearance) await checkSkins(workspace);
  else await button('返回应用').click();
  await checkBackgroundTasks();
  await launch();
  await setting();
  assert.equal(await window.evaluate(async () => (await window.lightmaoDesktop.desktopPetStatus()).size), 'large');
  if (checkAppearance) await checkRestoredSkin();
  const restored = window.getByRole('switch', { name: '关闭窗口后继续运行', exact: true });
  assert.equal(await restored.getAttribute('aria-checked'), 'false');
  await restored.click();
  await until(
    async () => (await restored.getAttribute('aria-checked')) === 'true',
    'Preference was not re-enabled',
  );
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('logout').click());
  await window.getByRole('button', { name: '登录', exact: true }).waitFor();
  await until(
    () => app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu();
      return !menu.getMenuItemById('settings').enabled && !menu.getMenuItemById('logout').enabled;
    }),
    'Workspace menu items stayed enabled after logout',
  );
  record('File menu sign out returns to login and disables workspace commands');
  const closed = app.waitForEvent('close');
  await app.evaluate(({ Menu }) => {
    const file = Menu.getApplicationMenu().items.find((item) => item.label === '文件');
    const quit = file.submenu.items.find((item) => item.role === 'quit');
    if (!quit?.enabled) throw Error('Quit command unavailable');
    // macOS dispatches native menu roles through the responder chain.
    if (process.platform === 'darwin') Menu.sendActionToFirstResponder('terminate:');
    else quit.click();
  });
  await closed;
  app = undefined;
  await verifyShutdown();
  record(
    'Relaunch restores preferences and history; explicit quit exits even with background enabled',
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
} catch (error) {
  process.exitCode = 1;
  console.error(error);
  await window?.screenshot({ path: join(artifacts, 'failure.jpg'), type: 'jpeg' }).catch(() => {});
} finally {
  db?.close();
  if (app) await app.close().catch(() => {});
  api.app.server.closeAllConnections();
  await api.app.close();
  await writeFile(
    join(artifacts, 'receipt.json'),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        passed: !process.exitCode,
        browser: 'Browser plugin not available; native Electron/Playwright with isolated profile',
        completed,
        errors,
        failures,
        artifacts,
        scope:
          'Loopback model endpoint with the real API gateway and Pi tools. Native tray and close/quit exercised; OS resume event simulated. Physical sleep, login startup and native menu clicks not automated.',
      },
      null,
      2,
    ),
  );
  await rm(dir, { recursive: true, force: true });
}
