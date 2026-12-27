// End-to-end desktop smoke for the Android protocol, using only a loopback listener.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, request } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { newVerificationRun } from './verification-output.mjs';

const dataDir = await newVerificationRun('phone');
const api = await createMockApi({ dataDir, demo: true });
let desktop, client;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key))
      delete env[key];
  }
  const profile = join(dataDir, 'profile');
  Object.assign(env, {
    LIGHTMAO_API_URL: 'http://127.0.0.1:' + api.app.server.address().port,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_DATA_DIR: dataDir,
  });
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: ['scripts/qa-desktop-entry.cjs'],
    env,
  });
  const page = await desktop.firstWindow({ timeout: 90_000 });
  const status = () => page.evaluate(() => window.lightmaoDesktop.phone('status'));
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.equal((await status()).address, undefined);
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().getMenuItemById('settings').click(),
  );
  await page.getByText('下载 Android 版', { exact: true }).click();
  const download = page.getByRole('img', { name: '安卓安装包下载二维码' });
  await download.waitFor();
  await download.screenshot({ path: join(dataDir, 'android-download.png') });
  assert.equal((await status()).address, undefined);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => (window.copiedDownload = text) },
    });
  });
  await page.getByRole('button', { name: '复制下载链接' }).click();
  const copied = await page.evaluate(() => {
    delete navigator.clipboard;
    return window.copiedDownload;
  });
  const path = await readFile('.lightmao/android-preview.txt', 'utf8').catch(() => '');
  const preview = /^(\d{1,8}\.\d{1,8}\.\d{1,8})\/[a-f0-9]{32}$/.exec(path.trim());
  const base = 'https://lightmao.tensorbytes.com/downloads/android/';
  assert.ok(copied === base + (preview ? preview[0] + '/' : '') + 'LightMao.apk');
  if (preview) await page.getByText('Android ' + preview[1] + ' 预览版').waitFor();
  await page.getByLabel('电脑网络地址').selectOption('127.0.0.1');
  await page.getByRole('button', { name: '开启配对' }).click();
  await page.getByRole('img', { name: '手机配对二维码' }).waitFor();
  assert.equal(await download.count(), 0);
  const [, address, , invite] = (await status()).code.split('|');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  // The separate desktop-phone unit test verifies the generated certificate fingerprint.
  client = await request.newContext({ baseURL: 'https://' + address, ignoreHTTPSErrors: true });
  let credential = invite;
  async function call(action, data = {}) {
    const response = await client.post('/v1', {
      headers: { Authorization: 'Bearer ' + credential },
      data: { action, ...data },
      maxRedirects: 0,
    });
    assert.equal(response.status(), 200, action);
    return response.json();
  }
  credential = (await call('pair')).token;
  assert.equal((await status()).paired, true);
  const [workspace] = (await call('projects')).projects;
  assert.deepEqual(Object.keys(workspace).sort(), ['id', 'name']);
  const project = workspace.id;
  const session = (await call('create', { project })).id;
  assert((await call('sessions', { project })).sessions.some((s) => s.id === session));
  const prompt = '请检查当前项目';
  await call('send', { session, prompt });
  const deadline = Date.now() + 45000;
  let view;
  do {
    await delay(500);
    view = await call('view', { session });
  } while (view.run && Date.now() < deadline);
  assert.equal(view.status, 'completed');
  assert.equal(view.messages.filter((m) => m.text === prompt).length, 1);
  assert.match(view.messages.at(-1).text, /项目上下文已就绪|检查完成/);
  await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('logout').click());
  await page.waitForFunction(async () => !(await window.lightmaoDesktop.phone('status')).address);
  console.log('Verified Android pairing, project/session scope, Agent round trip and logout');
} finally {
  await client?.dispose();
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
}
