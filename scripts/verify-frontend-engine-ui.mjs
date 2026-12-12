import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { newVerificationRun } from './verification-output.mjs';

// Isolated Chromium and new local demo data, never the user's browser/profile.
// Exercise the rendered creation flow; no game or provider requests are made.
const { values } = parseArgs({ options: { output: { type: 'string' } } });
const root = await newVerificationRun('frontend-engine-ui');
const output = values.output ? resolve(values.output) : join(root, 'evidence');
await mkdir(output, { recursive: true, mode: 0o700 });
const receipt = { protocol: 'lightmao-frontend-engine-ui-v1', root,
  startedAt: new Date().toISOString(), checks: [], errors: [], httpErrors: [], passed: false };
let api, local, proxy, browser, page;
const record = check => receipt.checks.push(check);
try {
  api = await createApi({ dataDir: join(root, 'api'), demo: true });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
  local = await createLocalAgent({ dataDir: join(root, 'agent'), apiUrl: apiBase });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  proxy = desktop.createDesktopServer({ webRoot: resolve('dist/web'), apiBase,
    agentBase: `http://127.0.0.1:${local.app.server.address().port}` });
  await new Promise(done => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => receipt.errors.push(error.message));
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (response.status() >= 400 && !(response.status() === 401 && path === '/api/auth/refresh'))
      receipt.httpErrors.push({ path, status: response.status() });
  });
  await page.goto(`http://127.0.0.1:${proxy.address().port}`);
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  for (const [engine, label] of [
    ['Web', '纯前端 · HTML / Canvas 2D'],
    ['Three.js', '纯前端 · Three.js 3D'],
    ['Godot', 'Godot'],
  ]) {
    const name = `引擎选择验证 ${engine}`;
    await page.getByRole('button', { name: '新建项目', exact: true }).click();
    const modal = page.getByRole('dialog');
    await modal.getByRole('heading', { name: '创建项目', exact: true }).waitFor();
    const select = modal.getByRole('combobox', { name: '游戏引擎', exact: true });
    assert.equal(await select.inputValue(), 'Web', 'Existing Web default is preserved');
    assert.deepEqual(await select.locator('option').evaluateAll(options => options.map(option =>
      ({ value: option.value, label: option.label }))), [
      { value: 'Web', label: '纯前端 · HTML / Canvas 2D' },
      { value: 'Three.js', label: '纯前端 · Three.js 3D' },
      { value: 'Godot', label: 'Godot' },
      { value: 'Unity', label: 'Unity' },
      { value: 'Unreal', label: 'Unreal' },
      { value: '通用', label: '通用' },
    ]);
    await modal.getByRole('textbox', { name: '项目名称', exact: true }).fill(name);
    await select.selectOption({ label });
    assert.equal(await select.inputValue(), engine);
    const created = page.waitForResponse(response => new URL(response.url()).pathname ===
      '/local/projects' && response.request().method() === 'POST');
    await modal.getByRole('button', { name: '创建并开始', exact: true }).click();
    const response = await created;
    assert.equal(response.status(), 200);
    const project = await response.json();
    assert.equal(project.engine, engine, 'Selected engine reaches the real local service');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
    await page.reload();
    await page.getByRole('navigation', { name: '主导航' }).waitFor();
    await page.getByRole('button', { name: '管理项目', exact: true }).click();
    const card = page.locator('.project-card').filter({
      has: page.getByRole('heading', { name, exact: true }),
    });
    await card.waitFor();
    assert.equal(await card.locator('.project-card-meta span').first().textContent(), engine);
    await card.getByRole('button', { name: '打开项目', exact: true }).click();
    await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
    record({ engine, projectId: project.id, createdThroughUI: true, persistedAfterReload: true });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '展开导航', exact: true }).click();
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  const modal = page.getByRole('dialog');
  const select = modal.getByRole('combobox', { name: '游戏引擎', exact: true });
  await select.selectOption('Three.js');
  assert.equal(await select.inputValue(), 'Three.js');
  const bounds = await select.boundingBox();
  assert.ok(bounds && bounds.width > 0 && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  const dialogBounds = await modal.boundingBox();
  assert.ok(dialogBounds && dialogBounds.width >= 350 &&
    Math.abs(dialogBounds.x + dialogBounds.width / 2 - 195) <= 1,
  'Dialog uses the viewport, not the transformed 228px sidebar');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 2), false);
  await page.screenshot({ path: join(output, 'engine-selector-mobile.png'), animations: 'disabled' });
  await modal.getByRole('button', { name: '创建并开始', exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await modal.getByRole('button', { name: '关闭对话框' })
    .evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await modal.getByRole('button', { name: '创建并开始', exact: true })
    .evaluate(element => element === document.activeElement), true);
  // The existing app shell declares a 360px minimum; do not claim smaller support.
  await page.setViewportSize({ width: 360, height: 640 });
  const narrow = await modal.boundingBox();
  assert.ok(narrow && narrow.width >= 320 && narrow.x >= 0 && narrow.x + narrow.width <= 360);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 2), false);
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('button', { name: '新建项目', exact: true })
    .evaluate(element => element === document.activeElement), true);
  record({ mobile: ['390x844', '360x640'], viewportCenteredDialog: true,
    noHorizontalOverflow: true, keyboardFocusTrapAndRestore: true });
  assert.deepEqual(receipt.errors, []);
  assert.deepEqual(receipt.httpErrors, []);
  assert.equal(local.store.list('run').length, 0, 'UI check never submits a model run');
  receipt.passed = true;
} catch (error) {
  receipt.error = error.message;
  await page?.screenshot({ path: join(output, 'failure.png'), animations: 'disabled' }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (proxy) await new Promise(done => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  receipt.endedAt = new Date().toISOString();
  await writeFile(join(output, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify({ output, ...receipt }));
}
