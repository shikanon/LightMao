import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { BillingService } from '../apps/api/billing.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { wechatNotifyPath } from '../apps/api/wechat-pay.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { dayMs } from '../packages/shared/account.ts';
import { wechatFixture } from '../tests/fixtures/wechat-pay.ts';
import { qaArtifactDirectory } from './verification-output.mjs';

const artifacts = await qaArtifactDirectory('qa-billing-ui');
const dir = await mkdtemp(join(tmpdir(), 'lightmao-billing-ui-'));
const wx = wechatFixture();
const email = 'billing-ui@example.test';
const password = 'Billing-browser-fixture-2026';
let api, local, browser, proxy;
try {
  await mkdir(artifacts, { recursive: true });
  api = await createApi({
    dataDir: join(dir, 'api'),
    serveWeb: true,
    adminEmail: email,
    adminPassword: password,
    billing: {
      payment: wx.payment,
      freeMonthlyTokens: 100_000,
    },
  });
  const user = api.store.list('user').find((u) => u.email === email);
  assert(user);
  new BillingService(api.store, { testAccounts: [user.id] });
  const recent = Date.now() - 3600_000;
  for (let i = 0; i < 345; i++) {
    if (i >= 6 && (i % 17 === 8 || (i * 5) % 9 < 4)) continue;
    api.store.put('usage', 'system', {
      id: randomUUID(),
      userId: user.id,
      status: 'completed',
      model: 'fixture',
      at: new Date(recent - i * dayMs).toISOString(),
      durationMs: 2000,
      totalTokens: 19000 + ((i * 36231) % 290000),
      reasoningEffort: ['high', 'none', 'high', 'medium'][i % 4],
    });
  }
  await api.app.listen({ port: 0, host: '127.0.0.1' });
  local = await createLocalAgent({ dataDir: join(dir, 'agent'), apiUrl: api.app.listeningOrigin });
  await local.app.listen({ port: 0, host: '127.0.0.1' });
  const runId = randomUUID();
  local.store.put('run', user.id, {
    id: runId,
    status: 'completed',
    startedAt: new Date(recent - 850000).toISOString(),
    endedAt: new Date(recent).toISOString(),
  });
  for (const [name, count] of [
    ['write_file', 24],
    ['read_file', 10],
    ['inspect_project', 6],
    ['read_skill_resource', 4],
  ]) {
    for (let i = 0; i < count; i++)
      local.store.put('tool-detail', user.id, {
        id: randomUUID(),
        runId,
        name,
        state: 'completed',
        isError: false,
        argsSummary: JSON.stringify({ skillId: `demo-skill-${i}` }),
      });
  }
  proxy = desktop.createDesktopServer({
    webRoot: resolve('dist/web'),
    apiBase: api.app.listeningOrigin,
    agentBase: local.app.listeningOrigin,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch();
  const client = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
  const site = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
  let page = client;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(9000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const title = (name) => page.getByRole('heading', { name, exact: true });
  const settings = async () => {
    await page.locator('.sidebar .account').click();
    await button('设置').click();
  };
  site.on('pageerror', (error) => errors.push(error.message));
  site.setDefaultTimeout(9000);
  const admin = async () => {
    page = site;
    if (site.url() !== 'about:blank') {
      await site.reload();
      return;
    }
    await page.goto(api.app.listeningOrigin + '/admin');
    await page.getByLabel('邮箱', { exact: true }).fill(email);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await button('登录').click();
  };
  const screenshot = async (name, target = page) => {
    await page.mouse.move(4, 16);
    await target.screenshot({ path: join(artifacts, `${name}.png`), animations: 'disabled' });
  };
  await page.goto(`http://127.0.0.1:${proxy.address().port}/`);
  await page.getByLabel('邮箱', { exact: true }).fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await button('登录').click();
  await settings();
  await title('测试账号').waitFor();
  await page.locator('.billing-hero').getByText('100,000 猫粮', { exact: true }).first().waitFor();
  assert.equal(
    await page.getByRole('region', { name: '周套餐' }).locator('.billing-product').count(),
    3,
  );
  assert.equal(
    await page.getByRole('region', { name: '月套餐' }).locator('.billing-product').count(),
    3,
  );
  await page.getByText('¥2.50', { exact: true }).waitFor();
  assert.equal(await page.getByText(/首充 5 折/).count(), 1);
  await page.getByText('¥25,000.00', { exact: true }).waitFor();
  await screenshot('plans');

  await button('购买周套餐 · 100 猫粮').click();
  const dialog = page.getByRole('dialog', { name: '微信支付', exact: true });
  const qr = dialog.getByRole('img', { name: '微信支付二维码', exact: true });
  await qr.waitFor();
  await dialog.getByText('¥2.50', { exact: true }).waitFor();
  assert(
    await qr.evaluate((canvas) =>
      canvas
        .getContext('2d')
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((pixel) => pixel === 17),
    ),
  );
  assert.equal(wx.orders.length, 1);
  await screenshot('checkout');
  await dialog.getByRole('button', { name: '取消订单' }).click();
  await dialog.getByText('订单已关闭', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '完成' }).click();
  await button('购买周套餐 · 100 猫粮').click();
  await qr.waitFor();
  const { id, total } = wx.orders[1];
  assert.equal(total, 250);
  const notice = wx.notice(wx.paid(id, total, '1002999000001'));
  const confirm = await api.app.inject({
    method: 'POST',
    url: wechatNotifyPath,
    payload: notice.body,
    headers: notice.headers,
  });
  assert.equal(confirm.statusCode, 204);
  await dialog.getByText('支付成功 · 套餐已确认').waitFor();
  await dialog.getByRole('button', { name: '完成' }).click();
  await page.getByText('100,100 猫粮', { exact: true }).waitFor();
  await page.getByText('¥5.00', { exact: true }).waitFor();
  await button('我的订单').click();
  await title('最近 12 笔').waitFor();
  await page.getByText('已到账', { exact: true }).waitFor();
  await screenshot('settled');

  await admin();
  await page.getByRole('tab', { name: '折扣活动' }).click();
  const shanghaiInput = (date) => new Date(date + 8 * 3600_000).toISOString().slice(0, 16);
  await page.getByLabel('活动名称').fill('周年猫粮节');
  await page.getByLabel('适用套餐').selectOption('month');
  await page.getByLabel('实付比例（%）').fill('40');
  await page.getByLabel('开始时间（北京时间）').fill(shanghaiInput(Date.now() - 60_000));
  await page.getByLabel('结束时间（北京时间）').fill(shanghaiInput(Date.now() + 86400_000));
  await button('保存活动').click();
  await page.getByText('进行中', { exact: true }).waitFor();
  await screenshot('campaigns');
  page = client;
  await page.reload();

  await settings();
  await button('套餐管理').click();
  await page.getByText('¥10,000.00', { exact: true }).waitFor();
  await button('购买月套餐 · 500K 猫粮').click();
  await qr.waitFor();
  const next = wx.orders[2];
  assert.equal(next.total, 1_000_000);
  await dialog.getByText('¥10,000.00', { exact: true }).waitFor();
  wx.trades.set(next.id, wx.paid(next.id, next.total, '1002999000002'));
  await dialog.getByRole('button', { name: '核对支付状态' }).click();
  await dialog.getByText('支付成功 · 套餐已确认').waitFor();
  await dialog.getByRole('button', { name: '完成' }).click();
  await title('待生效套餐').waitFor();

  await button('使用额度').click();
  await title('Token 活跃度').waitFor();
  await page.getByText('使用详情', { exact: true }).click();
  await page.getByText('14 分 10 秒', { exact: true }).waitFor();
  await page.getByText('4 个', { exact: true }).waitFor();
  const daily = page.locator('.account-heatmap button');
  assert.equal(await daily.count(), 364);
  await daily.last().focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await daily.nth(356).getAttribute('aria-pressed'), 'true');
  await daily.last().focus();
  await screenshot('usage-desktop');
  await button('每周').click();
  assert.equal(await page.locator('.account-bars button').count(), 12);
  await button('累计').click();
  await page.getByRole('group', { name: '最近 12 周累计 Token' }).waitFor();
  await screenshot('usage-cumulative');

  await button('个人空间').click();
  await title('云端素材空间').waitFor();
  await title('本地工作空间').waitFor();
  await screenshot('personal-space');

  await admin();
  await page.getByRole('tab', { name: '折扣活动' }).click();
  await button('停用周年猫粮节').click();
  await page.getByText('已停用', { exact: true }).waitFor();
  await page.getByRole('tab', { name: '充值订单' }).click();
  await page.getByText(id, { exact: true }).waitFor();
  assert.equal(await page.getByRole('cell', { name: '已到账', exact: false }).count(), 2);
  await screenshot('admin-orders');
  page = client;
  await page.reload();

  await page.setViewportSize({ width: 390, height: 844 });
  await button('展开导航').click();
  await settings();
  await button('套餐管理').click();
  await title('购买猫粮').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await screenshot('plans-narrow');
  await button('使用额度').click();
  await title('Token 活跃度').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.equal(
    await page
      .locator('.account-chart-scroll')
      .evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollLeft > 0),
    true,
  );
  await page.locator('.account-settings').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await screenshot('usage-narrow');
  assert.deepEqual(errors, []);
  console.log(
    `Billing UI passed: six plans, first-payment cancellation and settlement, scheduled campaign, order reconciliation, usage, storage and narrow settings. Screenshots: ${artifacts}`,
  );
} finally {
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  await rm(dir, { force: true, recursive: true });
}
