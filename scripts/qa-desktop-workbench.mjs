import { checkHidden, desktopEntry, hidden } from './qa-desktop-launch.mjs';
import { silentWav } from './qa-audio-sample.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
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
    args: packaged ? [] : desktopEntry,
    cwd: packaged ? dataDir : resolve('.'),
    env,
  });
  const page = await desktop.firstWindow();
  page.setDefaultTimeout(25000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const composer = page.getByRole('textbox', { name: '发送消息', exact: true });
  await composer.waitFor();
  const checkWindow = () => desktop.evaluate(({ BrowserWindow }) => {
    const [win] = BrowserWindow.getAllWindows();
    const { sandbox, contextIsolation, nodeIntegration, webSecurity } = win.webContents.getLastWebPreferences();
    return { sandbox, contextIsolation, nodeIntegration, webSecurity };
  });
  const state = await checkWindow();
  assert(state.sandbox && state.contextIsolation && state.webSecurity && !state.nodeIntegration);
  await checkHidden(desktop);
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
  if (process.platform === 'win32') {
    const input = page.getByLabel('添加对话附件', { exact: true });
    const attachment = page.locator('.conversation-attachment');
    await input.setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: silentWav() });
    await attachment.getByText('本机引用', { exact: true }).waitFor();
    await page.getByRole('button', { name: '移除附件 sample.wav' }).click();
    await attachment.waitFor({ state: 'detached' });
    console.log('Verified Windows composer upload and audio processing without external FFmpeg');
  }
  if (process.argv.includes('--large-attachment')) {
    const file = join(dataDir, 'oversized-fixture.mp4');
    const size = 257 * 1024 * 1024;
    await writeFile(file, 'LightMao local attachment fixture');
    await truncate(file, size);
    const uploaded = page.waitForResponse(r =>
      r.request().method() === 'POST' && r.url().endsWith('/attachments'));
    await page.getByLabel('添加对话附件', { exact: true }).setInputFiles(file);
    const response = await uploaded;
    assert.equal(response.status(), 200);
    const asset = await response.json();
    assert.equal(asset.size, size);
    assert.equal(asset.name, 'oversized-fixture.mp4');
    await page.locator('.attachment-ready').getByText('本机引用', { exact: true }).waitFor();
    console.log('PASS desktop composer staged 257 MiB video without reference decoding');
  }
  await composer.fill('请检查项目目录并概括当前进度。');
  await composer.press('Enter');
  const reply = page.getByText(/收到 [1-9]\d* 条工具结果/);
  await reply.waitFor();
  await page.waitForFunction(async () => {
    const headers = { Authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token') };
    const response = await fetch('/local/history', { headers });
    if (!response.ok) throw Error('History query failed');
    const [run] = await response.json();
    if (!run || run.status === 'running') return false;
    if (run.status !== 'completed') throw Error('Agent stopped with ' + run.status);
    const events = await fetch('/local/runs/' + run.id + '/events', { headers });
    return (await events.json()).some(event => event.type === 'tool.finished');
  }, undefined, { polling: 150, timeout: 25000 });
  assert.equal(await composer.inputValue(), '');
  await page.reload();
  await reply.waitFor();
  assert.equal(await reply.count(), 1);
  await checkHidden(desktop);
  assert.deepEqual(errors, []);
  console.log('Verified sandbox, Agent tool execution, reply and restored history.', { hidden, packaged });
} finally {
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
