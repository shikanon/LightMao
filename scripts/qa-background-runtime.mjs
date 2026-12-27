import { checkHidden, desktopEntry, hidden } from './qa-desktop-launch.mjs';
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
import { TaskJournal } from '../apps/agent/task-journal.ts';
import { qaArtifactDirectory } from './verification-output.mjs';
// Real IPC, owned Agent and timer. Only an explicit --headed run restores
// the OS window on second launch. The default asserts that it stays hidden.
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
async function launch() {
  app = await electron.launch({
    executablePath: require('electron'),
    args: desktopEntry,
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
  await window.waitForFunction(() => sessionStorage.getItem('lightmao.user'));
  await until(() => app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().getMenuItemById('logout').enabled), 'Workspace did not finish loading');
  await checkHidden(app);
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
async function checkAudioUpload() {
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
    record('Native audio reference upload and processing');
  } finally {
    const local = new Store(join(dir, 'local.sqlite'));
    try {
      local.remove('reference-media', reference, owner);
    } finally {
      local.close();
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
  const runtime = await window.evaluate(() => window.lightmaoDesktop.runtimeStatus());
  assert(runtime.trayAvailable && runtime.keepRunning && runtime.ownsAgent && runtime.agentOnline);
  assert.equal(await window.evaluate(() => typeof window.require), 'undefined');
  record('Actual native tray, isolated renderer, owned Agent and background preference are ready');
  await window.evaluate(() => window.lightmaoDesktop.updateDesktopPet({ size: 'large' }));
  if (process.platform === 'win32' && process.argv.includes('--projects')) {
    await window.getByRole('button', { name: '项目操作：星露秘境' }).click();
    await window.getByRole('menuitem', { name: '配置' }).click();
    const dialog = window.getByRole('dialog');
    const directory = dialog.locator('.project-directory-field');
    await directory.getByRole('button', { name: '复制星露秘境路径', exact: true }).waitFor();
    assert.equal(await directory.locator('button, input').count(), 1);
    await window.keyboard.press('Escape');
  }
}

const custom = { name: '我的雪夜', palette: 'snow-garden', artwork: moonlitPreset, opacity: 76 };
async function checkSkins() {
  const apply = value => window.evaluate(value => window.lightmaoDesktop.setAppearance(value), value);
  const selected = { selected: 'custom', custom };
  await apply(selected);
  await assert.rejects(apply({ selected: 'custom', custom: { ...custom, opacity: 101 } }), /专属皮肤配置无效/);
  assert.deepEqual(await window.evaluate(() => window.lightmaoDesktop.appearance()), selected);
  record('Native appearance validation rejects invalid replacements and preserves the saved choice');
  await checkAudioUpload();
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
    'The live scheduler completes a real Pi tool run with the window hidden',
  );
  await app.evaluate(({ app }) => {
    globalThis.secondLaunch = false;
    app.once('second-instance', () => { globalThis.secondLaunch = true; });
  });
  const second = spawn(require('electron'), desktopEntry, {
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
    () => app.evaluate(({ BrowserWindow }, hidden) =>
      globalThis.secondLaunch && BrowserWindow.getAllWindows()[0].isVisible() === !hidden, hidden),
    'Second launch did not reach the original instance with the expected visibility',
  );
  await checkHidden(app);
  assert.equal(db.list('task-occurrence', owner).length, 1);
  record(
    'Second launch exits and reuses the existing instance without starting a duplicate scheduler',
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
  const first = await request('/local/task-occurrences?limit=25');
  assert.equal(first.items.length, 25);
  assert(first.nextCursor);
  const secondPage = await request('/local/task-occurrences?limit=25&before=' + encodeURIComponent(first.nextCursor));
  const occurrences = first.items.concat(secondPage.items);
  assert.equal(new Set(occurrences.map(item => item.id)).size, 31);
  assert.equal(occurrences.filter(item => item.status === 'failed' && !item.runId).length, 29);
  assert.equal(occurrences.filter(item => item.runId && item.sessionId).length, 2);
  record('Task history preserves failures and run links across pages');
  const changed = await window.evaluate(() => window.lightmaoDesktop.setBackground(false));
  assert.equal(changed.keepRunning, false);
  const preferences = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(preferences.keepRunning, false);
  if (checkAppearance) {
    assert.equal(preferences.appearance.selected, 'custom');
    assert.equal(preferences.appearance.custom.name, '我的雪夜');
    assert.equal(preferences.appearance.custom.opacity, 76);
  }
  assert(!('skin' in preferences) && !('workspaceBackground' in preferences));
  db.close();
  db = undefined;
  await quitByWindow();
  assert((await fetch(apiBase + '/api/health')).ok, 'External API must remain running');
  record(
    'Disabling background persists to disk; closing the window gracefully stops only the owned Agent',
  );
}

try {
  await launch();
  await checkWorkspace();
  if (checkAppearance) await checkSkins();
  await checkBackgroundTasks();
  await launch();
  assert.equal(await window.evaluate(async () => (await window.lightmaoDesktop.desktopPetStatus()).size), 'large');
  if (checkAppearance) {
    assert.deepEqual(await window.evaluate(() => window.lightmaoDesktop.appearance()), { selected: 'custom', custom });
  }
  const history = await request('/local/task-occurrences?limit=25');
  assert.equal(history.items.length, 25);
  assert(history.nextCursor);
  assert.equal(await window.evaluate(async () => (await window.lightmaoDesktop.runtimeStatus()).keepRunning), false);
  assert.equal(await window.evaluate(async () => (await window.lightmaoDesktop.setBackground(true)).keepRunning), true);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('logout').click());
  await window.waitForFunction(() => !sessionStorage.getItem('lightmao.user'));
  await until(
    () => app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu();
      return !menu.getMenuItemById('settings').enabled && !menu.getMenuItemById('logout').enabled;
    }),
    'Workspace menu items stayed enabled after logout',
  );
  record('Sign out clears the active user and disables workspace commands');
  const closed = app.waitForEvent('close');
  if (hidden) await app.evaluate(({ app }) => app.quit());
  else await app.evaluate(({ Menu }) => {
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
  record('Relaunch restores preferences and explicit quit exits even with background enabled');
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
        hidden,
        browser: 'Native Electron/Playwright with isolated profile',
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
