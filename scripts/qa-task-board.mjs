import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { glob, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';
import { createMockApi } from './mock-model.ts';

const packaged = process.argv.includes('--packaged');
const require = createRequire(import.meta.url);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-board-'));
const api = await createMockApi({ dataDir, demo: true }, undefined, {
  path: '分镜表.md',
  content: '# 分镜表\n\n01　全景，清晨的码头。\n\n02　近景，一双手拉紧缆绳。\n\n03　远景，小船驶入雾中。',
});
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
  const tasks = nav.getByRole('button', { name: '任务', exact: true });
  const taskTypes = page.getByRole('tablist', { name: '任务类型' });
  const batch = taskTypes.getByRole('tab', { name: '批量任务' });
  const timed = taskTypes.getByRole('tab', { name: '定时任务' });
  const enter = async () => {
    await tasks.click();
    await page.locator('.tb-start, .tb-summary').waitFor();
    assert.equal(await tasks.getAttribute('aria-current'), 'page');
    assert.equal(await batch.getAttribute('aria-selected'), 'true');
  };
  await button('管理项目').click();
  await page
    .locator('.projects-page')
    .getByRole('button', { name: '新建项目', exact: true })
    .click();
  await dialog.getByLabel('项目名称', { exact: true }).fill('LightMao 桌面端');
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '发送消息', exact: true });
  await editor.waitFor();
  await page.locator('.is-start .composer-examples').waitFor();
  const initialY = (await editor.boundingBox()).y;
  assert(initialY < (await page.evaluate(() => innerHeight)) * 0.72);
  await shot('start');
  await editor.fill('保留草稿');
  assert(Math.abs(initialY - (await editor.boundingBox()).y) <= 1);
  await editor.fill('');
  await enter();
  assert.deepEqual(await taskTypes.getByRole('tab').allTextContents(), ['批量任务', '定时任务']);
  assert.equal(await page.locator('.projects-caption [aria-label="定时任务"]').count(), 0);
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
  const answer = finished.filter({ hasText: first }).getByRole('button', { name: '查看回答' });
  await answer.click();
  await dialog.locator('.tb-result-body .md-content').waitFor();
  assert.equal(await dialog.locator('.tb-result-task').innerText(), first);
  await shot('answer');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert(await answer.evaluate(el => document.activeElement === el));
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
  await projects.selectOption({ label: '我的工作区' });
  await page.locator('.tb-start').waitFor();
  await button('新建任务').click();
  const prompt = dialog.getByLabel('任务 1', { exact: true });
  await prompt.waitFor();
  assert(await prompt.evaluate((el) => el === document.activeElement));
  assert(await button('开始执行').isDisabled());
  assert(await dialog.getByLabel('泳道名称').isHidden());
  await prompt.fill('临时待整理');
  await button('再加一项').press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '任务 2');
  await page.keyboard.insertText('整理旅行资料检查清单');
  await dialog.getByText('2 项按顺序执行').waitFor();
  await button('上移任务 2').click();
  assert.equal(await prompt.inputValue(), '整理旅行资料检查清单');
  await button('移除任务 2').click();
  await shot('first-task');
  await button('开始执行').click();
  await finished.first().waitFor();
  assert.equal(await page.locator('.tb-lane-heading strong').innerText(), '整理旅行资料检查清单');

  const selectedProject = await projects.inputValue();
  await batch.press('ArrowRight');
  await page.locator('.schedules-page').waitFor();
  assert.equal(await tasks.getAttribute('aria-current'), 'page');
  assert.equal(await timed.getAttribute('aria-selected'), 'true');
  assert.match(await page.locator('.schedule-scope').innerText(), /全部项目/);
  await shot('schedule-list');
  await button('运行记录').click();
  await button('返回任务列表').click();
  await timed.press('ArrowLeft');
  await finished.first().waitFor();
  assert.equal(await projects.inputValue(), selectedProject);
  assert.equal(await page.locator('.tb-lane').count(), 1);
  await timed.click();
  await page.locator('.schedule-templates button').filter({ hasText: '文件清单整理' }).click();
  assert.equal(await dialog.getByLabel('所属项目', { exact: true }).inputValue(), selectedProject);
  const preview = dialog.locator('.schedule-next');
  assert.match(await preview.innerText(), /09:00.*Asia\/Shanghai/);
  await dialog.getByLabel('时区', { exact: true }).selectOption('America/New_York');
  await dialog.locator('input[name=time]').fill('19:35');
  assert.match(await preview.innerText(), /19:35.*America\/New_York/);
  const checkFooter = async () => {
    assert(
      await dialog.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const next = el.querySelector('.schedule-next').getBoundingClientRect();
        const save = el.querySelector('footer .primary').getBoundingClientRect();
        return (
          next.top >= Math.max(box.top, 0) &&
          next.bottom <= save.top &&
          save.bottom <= Math.min(box.bottom, innerHeight) &&
          el.scrollHeight <= el.clientHeight + 1
        );
      }),
    );
  };
  await checkFooter();
  await shot('schedule');
  const rules = dialog.locator('details.schedule-rules');
  assert(await rules.locator('ul').isHidden());
  await rules.locator('summary').click();
  await page.waitForFunction(() => {
    const rules = document.querySelector('.schedule-rules');
    const area = document.querySelector('.schedule-fields').getBoundingClientRect();
    const box = rules.getBoundingClientRect();
    return box.top >= area.top - 1 && box.bottom <= area.bottom + 1;
  });
  await checkFooter();
  await shot('schedule-rules');
  await dialog.getByLabel('运行频率', { exact: true }).selectOption('interval');
  await dialog.getByLabel('间隔（分钟）', { exact: true }).fill('0');
  assert.match(await preview.innerText(), /整数分钟/);
  await dialog.getByLabel('间隔（分钟）', { exact: true }).fill('60');
  assert.match(await preview.innerText(), /下次运行约在.*America\/New_York/);
  await dialog.getByRole('button', { name: '保存并启用', exact: true }).click();
  await page.locator('.schedule-row h2').filter({ hasText: '文件清单整理' }).waitFor();
  await shot('scheduled');
  await batch.click();
  await finished.first().waitFor();
  await finished.first().getByRole('button', { name: '查看回答' }).click();
  await dialog.getByRole('button', { name: '打开会话' }).click();
  await editor.fill('原有草稿');
  await enter();
  await finished.first().getByRole('button', { name: '查看回答' }).click();
  await dialog.getByRole('button', { name: '继续处理' }).click();
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.value.includes('接着「'));
  assert.match(await editor.inputValue(), /^原有草稿\n接着「整理旅行资料检查清单」/);
  await shot('continue-answer');
  const login = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
  const grant = await api.app.inject({
    method: 'PATCH', url: '/api/plugins/writer',
    headers: { authorization: 'Bearer ' + login.json().token },
    payload: { installed: true, enabled: true },
  });
  assert.equal(grant.statusCode, 200);
  await enter();
  await finished.first().waitFor();
  await lane('内容创作', ['把脚本拆成三个镜头，写入分镜表.md', '只用一句话描述最后一个镜头']);
  const file = finished.getByRole('button', { name: '分镜表.md', exact: true });
  await file.waitFor();
  await finished.filter({ hasText: '只用一句话描述最后一个镜头' }).getByRole('button', { name: '查看回答' }).waitFor();
  await shot('file-card');
  await file.click();
  await dialog.getByText('01　全景，清晨的码头。').waitFor();
  await shot('file-preview');
  await dialog.getByRole('button', { name: '回答' }).click();
  await dialog.locator('.tb-result-body .md-content').waitFor();
  await dialog.getByRole('button', { name: '分镜表.md' }).click();
  await dialog.getByRole('button', { name: '继续处理' }).click();
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.value === '继续处理「分镜表.md」，');
  await page.locator('button.new-chat').click();
  const recent = page.getByRole('button', { name: '继续编辑 分镜表.md' });
  await recent.waitFor();
  await shot('recent');
  await recent.click();
  assert.equal(await editor.inputValue(), '继续编辑「分镜表.md」，');
  const files = await Array.fromAsync(glob('workspaces/*/*/分镜表.md', { cwd: dataDir }));
  assert.equal(files.length, 1);
  await rename(join(dataDir, files[0]), join(dataDir, '已移动.md'));
  await enter();
  await file.click();
  await dialog.getByRole('button', { name: '查看原回答' }).waitFor();
  await shot('file-moved');
  await dialog.getByRole('button', { name: '查看原回答' }).click();
  await dialog.locator('.tb-result-body .md-content').waitFor();
  await dialog.getByRole('button', { name: '打开会话' }).click();
  await page.getByText('把脚本拆成三个镜头，写入分镜表.md', { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Verified start, task queues, project isolation, schedules, answer/file results, draft continuation and moved-file recovery.',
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
