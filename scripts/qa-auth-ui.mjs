import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { TaskJournal } from '../apps/agent/task-journal.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { qaArtifactDirectory } from './verification-output.mjs';

// Exercise cookie and device transitions through a real browser. Resource,
// project and MCP lifecycles are covered separately by the core API suites.
const verificationId = randomUUID();
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-auth-ui-'));
const artifacts = await qaArtifactDirectory('qa-auth-ui');
await mkdir(artifacts, { recursive: true });
let time = Date.now();
const api = await createMockApi({
  dataDir,
  secureCookies: true,
  auth: { now: () => time, accessTtlMs: 1000 },
});
await api.app.listen({ host: '127.0.0.1', port: 0 });
const apiBase = `http://127.0.0.1:${api.app.server.address().port}`;
const local = await createLocalAgent({ dataDir, apiUrl: apiBase, tickMs: 3600000 });
await local.app.listen({ host: '127.0.0.1', port: 0 });
const agentBase = `http://127.0.0.1:${local.app.server.address().port}`;
const proxy = desktop.createDesktopServer({ webRoot: resolve('dist/web'), apiBase, agentBase });
await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${proxy.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const errors = [],
  unexpectedResponses = [],
  completed = [];
let refreshRequests = 0,
  permitExpiry = false;
context.on('page', (target) => {
  target.on('pageerror', (e) => errors.push(e.message));
  target.on('response', (response) => {
    const url = new URL(response.url());
    if (!['http:', 'https:'].includes(url.protocol) || response.status() < 400) return;
    if (response.status() === 401 && (permitExpiry || url.pathname === '/api/auth/refresh')) return;
    unexpectedResponses.push({ status: response.status(), path: url.pathname });
  });
});
const page = await context.newPage();
page.setDefaultTimeout(12000);
context.on('request', (request) => {
  if (new URL(request.url()).pathname === '/api/auth/refresh') refreshRequests++;
});
const email = 'browser-qa@example.test',
  password = 'Browser-QA-fixture-2026';
let userId, taskId;
const record = (name) => {
  completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
async function settings(target = page) {
  if (await target.getByRole('button', { name: '展开导航', exact: true }).isVisible())
    await target.getByRole('button', { name: '展开导航', exact: true }).click();
  await target.getByRole('button', { name: /账户菜单$/ }).click();
  await target.getByRole('button', { name: '设置', exact: true }).click();
  await target.getByRole('heading', { name: '账号与安全', exact: true }).waitFor();
}
async function openSchedules() {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '任务', exact: true }).click();
  await page.getByRole('tab', { name: '定时任务', exact: true }).click();
}
async function login() {
  await page.getByLabel('邮箱', { exact: true }).fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
}
async function until(check, message) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}
let dueSequence = 0;
async function runDue() {
  const task = local.store.get('schedule', taskId, userId);
  assert(task.enabled);
  local.store.put('schedule', userId, {
    ...task,
    nextRunAt: new Date(++dueSequence).toISOString(),
  });
  const previous = local.store.list('run', userId).filter((r) => r.taskId === taskId).length;
  await local.tick();
  await until(
    () =>
      local.store.list('run', userId).filter((r) => r.taskId === taskId && r.status === 'completed')
        .length > previous,
    'Scheduled Agent did not complete',
  );
}
async function screenshot(name) {
  await page.screenshot({
    path: join(artifacts, `${name}.jpg`),
    type: 'jpeg',
    quality: 85,
    animations: 'disabled',
  });
}
try {
  assert.equal(
    (await fetch(`${base}/api/health`, { headers: { Origin: 'https://untrusted.example' } }))
      .status,
    403,
  );
  const foreignHost = await new Promise((done, reject) => {
    const request = httpRequest(
      `${base}/api/health`,
      { headers: { Host: 'untrusted.example' } },
      (response) => {
        response.resume();
        done(response.statusCode);
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.equal(foreignHost, 403, 'proxy rejects a foreign Host header');
  await page.goto(base);
  await page.getByRole('button', { name: '还没有账号？注册', exact: true }).click();
  await page.getByLabel('称呼', { exact: true }).fill('界面联调');
  await page.getByLabel('邮箱', { exact: true }).fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '创建账号', exact: true }).click();
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  userId = api.store.list('user').find((u) => u.email === email).id;
  const cookie = (await context.cookies(`${base}/api/auth/refresh`)).find(
    (c) => c.name === 'lightmao_refresh',
  );
  assert(
    cookie?.httpOnly && !cookie.secure && cookie.sameSite === 'Strict',
    'the loopback cookie preserves HttpOnly/SameSite without an HTTPS-only flag',
  );
  assert(!(await page.evaluate(() => document.cookie)).includes('lightmao_refresh'));
  record('UI registration and HttpOnly loopback cookie through the actual desktop proxy');
  await settings();
  permitExpiry = true;
  const before = refreshRequests;
  time += 1100;
  await page.getByRole('button', { name: '刷新状态', exact: true }).click();
  await page.getByText('授权状态已更新', { exact: true }).waitFor();
  assert.equal(refreshRequests - before, 1, 'parallel requests must share one refresh');
  record('Expired access token renews once while the settings page remains usable');

  const other = await context.newPage();
  await other.goto(base);
  await settings(other);
  assert.equal(api.store.list('auth-session', userId).filter((s) => !s.revokedAt).length, 1);
  await Promise.all([
    page.getByRole('button', { name: '刷新状态', exact: true }).click(),
    other.getByRole('button', { name: '刷新状态', exact: true }).click(),
  ]);
  await other.close();
  await page.reload();
  await settings();
  record('Cookie-only new window and reload restore the same login session');

  await page.getByRole('button', { name: '授权本机', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '授权本机', exact: true }).click();
  await page.getByRole('button', { name: '更新授权', exact: true }).waitFor();
  await openSchedules();
  await page.getByRole('button', { name: '新建定时任务', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('任务名称', { exact: true }).fill('授权续期联调');
  await dialog.getByLabel('交给 Agent 的任务', { exact: true }).fill('检查项目目录并汇总结果。');
  await dialog.getByLabel('运行频率', { exact: true }).selectOption('interval');
  await dialog.getByLabel('间隔（分钟）', { exact: true }).fill('60');
  await dialog.getByRole('button', { name: '保存并启用', exact: true }).click();
  await page.getByRole('heading', { name: '授权续期联调', exact: true }).waitFor();
  taskId = local.store.list('schedule', userId)[0].id;
  await page.getByRole('button', { name: /账户菜单$/ }).click();
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await page.getByRole('heading', { name: '欢迎回到 LightMao' }).waitFor();
  time += 1100;
  await runDue();
  record('UI-created scheduled Agent completes after access expiry and explicit web logout');

  await login();
  await settings();
  await page.getByText('设备与登录', { exact: true }).click();
  await page.getByRole('button', { name: /^撤销设备/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '撤销授权', exact: true }).click();
  await until(
    () => api.store.list('auth-device', userId).some((d) => d.revokedAt),
    'Device was not revoked',
  );
  const task = local.store.get('schedule', taskId, userId);
  local.store.put('schedule', userId, { ...task, nextRunAt: new Date(0).toISOString() });
  await local.tick();
  assert.equal(local.store.get('schedule', taskId, userId).authorization, 'required');
  await openSchedules();
  await page.getByRole('button', { name: '重新授权', exact: true }).waitFor();
  await page.getByRole('button', { name: '重新授权', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '授权并启用', exact: true }).click();
  await until(() => local.store.get('schedule', taskId, userId).enabled, 'Task did not resume');
  await runDue();
  await page.getByRole('heading', { name: '授权续期联调' }).waitFor();
  record('Device revocation pauses the task and explicit UI reauthorization restores execution');
  const lastResult = page.getByRole('button', { name: '上次结果：授权续期联调', exact: true });
  await lastResult.waitFor();
  await lastResult.click();
  await page.locator('.assistant-body').first().waitFor();
  record('The scheduled task links directly to its completed conversation');

  // Native folder selection must not be exposed to a browser. Keep this
  // targeted check available for changes to the project authorization flow.
  if (process.argv.includes('--projects')) {
    await page.getByRole('button', { name: '管理项目', exact: true }).click();
    const manager = page.locator('.projects-page');
    await manager.getByRole('button', { name: '新建项目', exact: true }).click();
    await page.getByRole('dialog').getByLabel('项目名称', { exact: true }).fill('晨光山谷');
    await page.getByRole('dialog').getByRole('button', { name: '创建项目', exact: true }).click();
    await page.getByRole('textbox', { name: '发送消息', exact: true }).waitFor();
    await page.getByRole('button', { name: '管理项目', exact: true }).click();
    await manager.getByRole('button', { name: '项目配置：晨光山谷', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByLabel('项目简介', { exact: true })
      .fill('验证项目生命周期的独立工程。');
    await page.getByRole('dialog').getByLabel('项目名称', { exact: true }).fill('晨光山谷 · 编辑版');
    await page.getByRole('dialog').getByRole('button', { name: '保存修改', exact: true }).click();
    await manager.getByRole('heading', { name: '晨光山谷 · 编辑版', exact: true }).waitFor();
    const more = manager.getByRole('button', { name: '更多操作：晨光山谷 · 编辑版' });
    const menu = page.getByRole('menu', { name: '晨光山谷 · 编辑版的项目操作' });
    const action = (name) => menu.getByRole('menuitem', { name, exact: true });
    await more.click();
    assert(await action('在文件管理器中显示').isDisabled());
    await action('目录授权').click();
    const directoryPermission = page.getByRole('dialog', { name: '项目目录授权' });
    await directoryPermission.locator('.project-selected-directory code').waitFor();
    assert.equal(await directoryPermission.getByRole('button', { name: /选择.*文件夹|更换目录/ }).count(), 0);
    assert(await directoryPermission.getByRole('button', { name: '确认授权' }).isDisabled());
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click();
    record('Browser cannot grant native directory access');
  }
  const journal = new TaskJournal(local.store);
  const originalTask = local.store.get('schedule', taskId, userId);
  const queueTask = { ...originalTask, id: randomUUID(), name: '等待状态更新验证', enabled: false };
  local.store.put('schedule', userId, queueTask);
  const pendingOlder = journal.enqueue(userId, queueTask.id, 'manual');
  for (let i = 0; i < 29; i++) {
    const receipt = journal.enqueue(userId, taskId, 'manual');
    journal.failed(userId, receipt.id, {
      statusCode: 400,
      message: `浏览器联调失败 ${i + 1}：尚未开始执行`,
    });
  }
  const history = async (path) => page.evaluate(async path => {
    const response = await fetch('/local/task-occurrences' + path, {
      headers: { Authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token') },
    });
    if (!response.ok) throw Error('Task history query failed');
    return response.json();
  }, path);
  const first = await history('?limit=25');
  assert.equal(first.items.length, 25);
  assert(first.nextCursor);
  const older = await history('?limit=25&before=' + encodeURIComponent(first.nextCursor));
  assert(older.items.some(row => row.id === pendingOlder.id && row.status === 'queued'));
  const rows = first.items.concat(older.items);
  assert.equal(new Set(rows.map(row => row.id)).size, local.store.list('task-occurrence', userId).length);
  journal.failed(userId, pendingOlder.id, { statusCode: 400, message: '较早队列已失败，状态已刷新' });
  assert.equal((await history('/' + pendingOlder.id)).status, 'failed');
  record('Older queued receipts remain accessible across pages and reflect later failure');
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpectedResponses, []);
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  record('No JavaScript errors, unexpected HTTP failures or framework overlay');
} catch (error) {
  await screenshot('failure').catch(() => {});
  process.exitCode = 1;
  console.error(error.message);
} finally {
  const receipt = {
    verificationId,
    at: new Date().toISOString(),
    passed: !process.exitCode,
    completed,
    errors,
    unexpectedResponses,
    artifacts,
  };
  await writeFile(join(artifacts, 'receipt.json'), JSON.stringify(receipt, null, 2));
  await browser.close();
  await new Promise((done) => proxy.close(done));
  await local.app.close();
  await api.app.close();
  await rm(dataDir, { recursive: true, force: true });
  console.log(JSON.stringify(receipt));
}
