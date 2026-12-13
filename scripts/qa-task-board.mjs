import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';
import { createMockApi } from './mock-model.ts';

const packaged = process.argv.includes('--packaged');
const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-board-'));
const api = await createMockApi({ dataDir, demo: true });
const output = await qaArtifactDirectory('task-board');
const gate = Promise.withResolvers();
let hold = false;
api.app.addHook('onRequest', async (req) => {
  if (hold && req.url === '/api/v1/chat/completions') await gate.promise;
});
let desktop, page;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const apiUrl = 'http://127.0.0.1:' + api.app.server.address().port;
  const profile = join(dataDir, 'profile');
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key))
      delete env[key];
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
  }
  desktop = await _electron.launch({
    executablePath,
    args: packaged ? [] : ['scripts/qa-desktop-entry.cjs'],
    cwd: packaged ? dataDir : resolve('.'),
    env,
  });
  page = await desktop.firstWindow();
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
  const shot = (name) => page.screenshot({ path: join(output, name + '.png') });
  const dialog = page.getByRole('dialog');
  const enter = async () => {
    await nav.getByRole('button', { name: '任务看板', exact: true }).click();
    await page.locator('.tb-summary').waitFor();
  };
  await button('管理项目').click();
  await page
    .locator('.projects-page')
    .getByRole('button', { name: '新建项目', exact: true })
    .click();
  await dialog.getByLabel('项目名称', { exact: true }).fill('LightMao 桌面端');
  await dialog.getByRole('button', { name: '创建并开始', exact: true }).click();
  await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
  await enter();
  const projects = page.getByLabel('切换项目', { exact: true });
  await projects.selectOption({ label: 'LightMao 桌面端' });
  await page.locator('.tb-start').waitFor();
  await shot('empty');
  const lane = async (name, prompts, existing = false) => {
    await button('新建泳道').click();
    await dialog.getByLabel('泳道名称').fill(name);
    if (existing) {
      await dialog.getByRole('button', { name: '已有会话' }).click();
      const chooser = dialog.getByLabel('选择已有会话');
      await chooser.locator('option').nth(1).waitFor({ state: 'attached' });
      await chooser.selectOption({ index: 1 });
    }
    for (const [i, prompt] of prompts.entries()) {
      if (i) await button('再加一项').click();
      await dialog.getByLabel('任务 ' + (i + 1), { exact: true }).fill(prompt);
      if (!i && !existing) await dialog.getByLabel('任务 1 模型').selectOption({ index: 1 });
    }
    if (prompts.length > 1) await shot('composer');
    await button('创建并分发').click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const first = '检查项目目录，梳理登录模块的依赖';
  await lane('账号与登录', [first], true);
  const finished = page.locator('.tb-card.tb-completed');
  await finished.first().waitFor();
  hold = true;
  await page.locator('.tb-lane header').getByRole('button', { name: '添加任务' }).click();
  await dialog.getByLabel('任务 1', { exact: true }).fill('处理登录过期后的会话恢复');
  await button('再加一项').click();
  await dialog.getByLabel('任务 2', { exact: true }).fill('补齐掉线重连的回归测试');
  await button('分发任务').click();
  await dialog.waitFor({ state: 'hidden' });
  await lane('工作台体验', ['检查窄屏下工具栏的可用性', '优化任务详情里的时间显示']);
  await page.locator('.tb-card.tb-running').nth(1).waitFor();
  assert.equal(await page.locator('.tb-card.tb-pending').count(), 2);
  await shot('board');
  await projects.selectOption({ label: '我的工作区' });
  await page.locator('.tb-start').waitFor();
  assert.equal(await page.locator('.tb-lane').count(), 0);
  await projects.selectOption({ label: 'LightMao 桌面端' });
  await page
    .locator('.tb-card.tb-running')
    .filter({ hasText: '工具栏' })
    .locator('.tb-body')
    .click();
  await dialog.getByRole('button', { name: '打开会话' }).click();
  await page.getByText('检查窄屏下工具栏的可用性', { exact: true }).first().waitFor();
  hold = false;
  gate.resolve();
  // No navigation or manual reload between the two turns.
  await page.getByText('优化任务详情里的时间显示', { exact: true }).first().waitFor();
  await page.locator('.assistant-body').nth(1).waitFor();
  await enter();
  await finished.nth(4).waitFor();
  await page.locator('.tb-activity').click();
  assert.equal(await page.locator('.tb-week strong').count(), 7);
  assert.equal(await page.locator('.tb-week strong').last().textContent(), '5 项');
  await shot('complete');
  await finished.filter({ hasText: first }).locator('.tb-body').click();
  for (const label of ['开始时间', '结束时间', '执行耗时']) {
    assert.notEqual(
      await dialog.locator('dt', { hasText: label }).locator('+ dd').innerText(),
      '—',
    );
  }
  await shot('detail');
  await dialog.getByRole('button', { name: '打开会话' }).click();
  await page.locator('.assistant-body').first().waitFor();
  await enter();
  await finished.nth(4).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Verified two lanes, five completed tasks, project isolation, timing, and chat navigation.',
    output,
  );
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-600),
    );
  }
  throw error;
} finally {
  gate.resolve();
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
