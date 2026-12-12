import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { Store } from '../packages/shared/store.ts';
import { decodePng } from '../packages/shared/rgba-png.ts';
import { TaskJournal } from '../apps/agent/task-journal.ts';
import { qaArtifactDirectory } from './verification-output.mjs';
// Browser plugin not available. Native Electron uses its isolated QA profile;
// no installed Chrome profile, OS sleep, or login startup setting is changed.
const require = createRequire(import.meta.url);
const { readAppearance } = require('../apps/desktop/appearance.cjs');
const moonlitPreset = 'moonlit-swordswoman';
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
const dir = await mkdtemp(join(tmpdir(), 'lm-background-'));
const artifacts = await qaArtifactDirectory('qa-background-runtime');
await mkdir(artifacts, { recursive: true });
const api = await createApi({ dataDir: dir, demo: true });
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
const reservation = createServer();
await new Promise((done) => reservation.listen(0, '127.0.0.1', done));
const port = reservation.address().port;
await new Promise((done) => reservation.close(done));
const env = {
  ...process.env,
  LIGHTMAO_API_URL: apiBase,
  LIGHTMAO_DATA_DIR: dir,
  AGENT_PORT: String(port),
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
let app, window, db, agentBase, token, owner;
let projectListingsUnavailableOnWindows = 0;
const errors = [],
  failures = [],
  projectListings = [],
  completed = [];
const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
async function launch() {
  app = await electron.launch({
    executablePath: require('electron'),
    args: ['scripts/qa-desktop-entry.cjs'],
    cwd: resolve('.'),
    env,
    timeout: 30000,
  });
  // A packaged Electron chooses a private port rather than the requested dev port.
  const stdout = app.process().stdout;
  assert(stdout);
  const lines = createInterface({ input: stdout });
  let listening;
  lines.on('line', (line) => {
    listening ??= /^LightMao Agent: (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
  });
  try {
    await until(() => listening, 'Owned Agent did not report its loopback address');
    agentBase = listening;
  } finally {
    lines.close();
  }
  window = await app.firstWindow();
  window.setDefaultTimeout(12000);
  window.on('pageerror', (e) => errors.push(e.message));
  window.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    const status = response.status();
    if (status < 400 || (status === 401 && path === '/api/auth/refresh')) return;
    if (
      process.platform === 'win32' &&
      status === 503 &&
      /^\/local\/projects\/[^/]+\/files$/.test(path)
    ) {
      projectListings.push(
        response
          .json()
          .catch(() => null)
          .then((body) => {
            // The desktop artwork can be tested even when this platform has no file isolation runtime.
            if (
              body?.code === 'SANDBOX_UNAVAILABLE' &&
              body.error === '当前隔离运行器已验证 macOS；此平台的隔离执行尚未开放'
            )
              projectListingsUnavailableOnWindows++;
            else failures.push({ path, status });
          }),
      );
    } else {
      failures.push({ path, status });
    }
  });
  await window.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.equal(await window.title(), 'LightMao · Agent 工作台');
  assert.equal(await window.locator('vite-error-overlay').count(), 0);
  assert((await window.locator('body').innerText()).length > 100);
  const login = await fetch(apiBase + '/api/auth/demo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).then((r) => r.json());
  token = login.token;
  owner = login.user.id;
}
async function request(path, body) {
  const response = await fetch(agentBase + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const value = await response.json();
  assert(response.ok, `${path}: ${value.error}`);
  return value;
}
async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}
async function setting() {
  await window.getByRole('button', { name: '设置', exact: true }).click();
  await window.getByRole('heading', { name: '桌面后台运行' }).waitFor();
}
const appearance = () => window.getByRole('button', { name: '界面皮肤', exact: true }).click();
const option = (name) => window.getByRole('radio', { name, exact: true });
const activeSkin = 'html[data-lightmao-skin="snow-garden"]';
const personal = '[data-lightmao-artwork="personal"]';
const button = (name) => window.getByRole('button', { name, exact: true });
const paint = (element, property) =>
  element.evaluate((node, key) => getComputedStyle(node)[key], property);
async function quitByWindow() {
  const closed = app.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await closed;
  app = undefined;
  await until(async () => {
    try {
      await fetch(agentBase + '/local/health');
      return false;
    } catch {
      return true;
    }
  }, 'Owned Agent must exit with explicit application quit');
}
try {
  await launch();
  await setting();
  const runtime = await window.evaluate(() => window.lightmaoDesktop.runtimeStatus());
  assert(runtime.trayAvailable && runtime.keepRunning && runtime.ownsAgent && runtime.agentOnline);
  assert.equal(await window.evaluate(() => typeof window.require), 'undefined');
  record('Actual native tray, isolated renderer, owned Agent and background preference are ready');
  const pet = await window.evaluate(() =>
    window.lightmaoDesktop.updateDesktopPet({ size: 'large' }),
  );
  await appearance();
  assert(await option('月下剑影').isChecked());
  assert.equal(await window.getByRole('radio', { name: /月下剑影/ }).count(), 1);
  const selectPreset = async (id, name) => {
    await option(name).click();
    await window.locator(`html[data-lightmao-preset="${id}"]`).waitFor();
  };
  const image = await window
    .locator('.skin-option')
    .filter({ has: option('月下剑影') })
    .locator('img')
    .evaluate((img) => img.src);
  const artwork = await window.request.get(image);
  assert.equal(artwork.headers()['content-type'], 'image/png');
  const { width, data } = decodePng(await artwork.body());
  assert.equal(data[(100 * width + 100) * 4 + 3], 0);
  assert(data[(223 * width + 1060) * 4 + 3] >= 240);
  assert.deepEqual(await window.evaluate(() => window.lightmaoDesktop.desktopPetStatus()), pet);
  await window.screenshot({ path: join(artifacts, 'skin-settings.png') });
  const workbench = window.locator('.workbench');
  const session = (title) => window.locator('.session-item').filter({ hasText: title });
  const themes = [
    ['peach-light', '蜜桃微光', 'peach-light', 'rgb(255, 250, 245)'],
    ['blue-pulse', '蓝脉冲', 'blue-pulse-city', 'rgb(9, 15, 28)'],
    ['snow-garden', '雪庭', 'snow-garden', 'rgb(247, 248, 245)'],
    [moonlitPreset, '月下剑影', moonlitPreset, 'rgb(239, 247, 255)'],
  ];
  for (const [id, name, artworkId, pageColor] of themes) {
    await selectPreset(id, name);
    await button('常规').click();
    assert.equal(await paint(window.locator('.page-scroll'), 'backgroundColor'), pageColor);
    await button('工作台').click();
    await session('角色移动与交互').click();
    await window.locator('.workbench[data-skin-view="welcome"]').waitFor();
    if (!(await workbench.locator('.preview-panel').isVisible()))
      await button('切换预览面板').click();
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
    if (id === 'peach-light')
      assert.equal(
        await paint(workbench.locator('.preview-panel'), 'backgroundColor'),
        'rgba(255, 247, 237, 0.125)',
      );
    if (id === 'blue-pulse') {
      assert.match(
        await paint(workbench.locator('.preview-scroll'), 'backgroundImage'),
        /blue-pulse-qingmiao/,
      );
      await button('切换预览面板').click();
      await window.locator('.workbench:not(.with-preview)').waitFor();
      assert.match(
        await paint(workbench, 'backgroundImage'),
        /blue-pulse-qingmiao.*blue-pulse-city/,
      );
      await button('切换预览面板').click();
      await window.locator('.workbench.with-preview').waitFor();
    }
    await window.screenshot({ path: join(artifacts, `${id}-home.png`) });
    if (id === moonlitPreset) {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 740));
      await until(
        async () => (await window.evaluate(() => window.innerWidth)) < 1000,
        'Window did not resize',
      );
      assert.match(await paint(workbench, 'backgroundImage'), /moonlit-swordswoman/);
      await window.screenshot({ path: join(artifacts, 'moonlit-narrow.png') });
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setSize(1500, 980),
      );
    }
    await session('第一关 · 森林入口').click();
    await window
      .locator('.workbench[data-skin-view="conversation"] .assistant-body')
      .first()
      .waitFor();
    const chatBackground = await paint(workbench, 'backgroundImage');
    const chatColor = await paint(conversation, 'backgroundColor');
    assert.match(chatBackground, new RegExp(artworkId));
    assert(background !== chatBackground || welcomeColor !== chatColor, `${name} chat overlay`);
    await window.screenshot({ path: join(artifacts, `${id}-chat.png`) });
    await setting();
    await appearance();
  }
  record(
    'The legacy wallpaper becomes one Moonlit preset; all four presets have distinct welcome and conversation art',
  );
  await selectPreset('snow-garden', '雪庭');
  await button('我的皮肤').click();
  const draftBeforeSave = await window.evaluate(() => window.lightmaoDesktop.appearance());
  assert.deepEqual(draftBeforeSave, { selected: 'snow-garden' });
  const sample = window.locator('.skin-sample-stage');
  await window.getByLabel('背景素材', { exact: true }).selectOption(moonlitPreset);
  await window.getByLabel('界面配色', { exact: true }).selectOption(moonlitPreset);
  const homePreview = await paint(sample, 'backgroundImage');
  assert.match(homePreview, /moonlit-swordswoman/);
  const editor = window.getByRole('form', { name: '专属皮肤', exact: true });
  assert.deepEqual(await editor.locator('button').allTextContents(), ['保存专属皮肤']);
  assert.equal(await editor.getByLabel('选择本地图片', { exact: true }).count(), 1);
  const strength = editor.getByRole('slider', { name: '首页背景强度', exact: true });
  await strength.fill('100');
  assert.notEqual(await paint(sample, 'backgroundImage'), homePreview);
  await strength.fill('76');
  assert.equal(await paint(sample, 'backgroundImage'), homePreview);
  await editor.screenshot({ path: join(artifacts, 'personal-skin-editor.png') });
  await window.getByLabel('界面配色', { exact: true }).selectOption('snow-garden');
  await window.getByLabel('皮肤名称', { exact: true }).fill('我的雪夜');
  await window
    .getByLabel('选择本地图片', { exact: true })
    .setInputFiles('apps/web/src/assets/themes/moonlit-swordswoman.png');
  await window.getByRole('slider', { name: /首页背景强度/ }).fill('76');
  await window.getByRole('button', { name: '保存专属皮肤', exact: true }).click();
  await window.getByText('专属皮肤已保存并应用。', { exact: true }).waitFor();
  await window.locator(activeSkin + personal).waitFor();
  await window.getByRole('heading', { name: '专属皮肤', exact: true }).scrollIntoViewIfNeeded();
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
  await window.getByRole('button', { name: /^新建会话/ }).click();
  const customWorkbench = window.locator(`${activeSkin}${personal} .workbench`);
  await customWorkbench.waitFor();
  const renderedImage = await customWorkbench.evaluate(async (node) => {
    const background = getComputedStyle(node).backgroundImage;
    const url = /url\("(blob:[^"]+)"\)/.exec(background)?.[1];
    if (!url) return null;
    const blob = await fetch(url).then((response) => response.blob());
    return { type: blob.type, size: blob.size };
  });
  assert.deepEqual(renderedImage, { type: 'image/png', size: (await artwork.body()).length });
  const customWelcome = await paint(customWorkbench, 'backgroundImage');
  await session('第一关 · 森林入口').click();
  await window
    .locator('.workbench[data-skin-view="conversation"] .assistant-body')
    .first()
    .waitFor();
  assert.notEqual(await paint(customWorkbench, 'backgroundImage'), customWelcome);
  record('Personal art, name, palette and opacity are saved together; unsafe opacity is rejected');
  const project = (await request('/local/bootstrap')).projects[0];
  const task = await request('/local/schedules', {
    name: '后台项目检查',
    prompt: '检查当前项目结构',
    projectId: project.id,
    frequency: 'interval',
    intervalMinutes: 60,
    time: '09:00',
    timezone: 'Asia/Shanghai',
    mode: 'demo',
    enabled: true,
  });
  db = new Store(join(dir, 'local.sqlite'));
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
  await window.getByRole('button', { name: '工具', exact: true }).click();
  await window.getByRole('tab', { name: '定时任务', exact: true }).click();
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
  assert.equal(preferences.appearance.selected, 'custom');
  assert.equal(preferences.appearance.custom.name, '我的雪夜');
  assert.equal(preferences.appearance.custom.opacity, 76);
  assert(!('skin' in preferences) && !('workspaceBackground' in preferences));
  await window.getByRole('heading', { name: '桌面后台运行' }).scrollIntoViewIfNeeded();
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
  await launch();
  await setting();
  await appearance();
  await window.locator(activeSkin + personal).waitFor();
  assert.equal(
    await window.getByRole('button', { name: /我的雪夜/ }).getAttribute('data-active'),
    'true',
  );
  assert.equal(await window.getByRole('slider', { name: /首页背景强度/ }).inputValue(), '76');
  assert.equal(
    await window.evaluate(async () => (await window.lightmaoDesktop.desktopPetStatus()).size),
    'large',
  );
  await option('默认外观').click();
  await window.locator('html:not([data-lightmao-skin]):not([data-lightmao-artwork])').waitFor();
  await window.getByRole('button', { name: /我的雪夜/ }).click();
  await window.locator(activeSkin + personal).waitFor();
  assert.equal(await window.getByLabel('皮肤名称', { exact: true }).inputValue(), '我的雪夜');
  await window.getByRole('button', { name: '常规', exact: true }).click();
  const restored = window.getByRole('switch', { name: '关闭窗口后继续运行', exact: true });
  assert.equal(await restored.getAttribute('aria-checked'), 'false');
  await restored.click();
  await until(
    async () => (await restored.getAttribute('aria-checked')) === 'true',
    'Preference was not re-enabled',
  );
  const closed = app.waitForEvent('close');
  await app.evaluate(({ app }) => app.quit());
  await closed;
  app = undefined;
  await until(async () => {
    try {
      await fetch(agentBase + '/local/health');
      return false;
    } catch {
      return true;
    }
  }, 'Explicit quit must close owned runtime');
  record(
    'Relaunch restores preferences and history; explicit quit exits even with background enabled',
  );
  assert.deepEqual(errors, []);
  await Promise.all(projectListings);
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
        projectListingsUnavailableOnWindows,
        artifacts,
        scope:
          'Demo model with real Pi tools. Native tray and close/quit exercised; OS resume event simulated. Physical sleep, login startup and native menu clicks not automated.',
      },
      null,
      2,
    ),
  );
  await rm(dir, { recursive: true, force: true });
}
