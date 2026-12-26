import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createApi, type ApiOptions } from '../apps/api/server.ts';
import { BillingService, billingCatalog } from '../apps/api/billing.ts';
import { bookInput, initialPrices } from '../apps/api/pricing.ts';
import { quote, type PriceVersion, type PriceSummary } from '../packages/shared/pricing.ts';
import { selectableAgentModelIds } from '../packages/shared/agent-model-routing.ts';
import { arkImageModels, DEEPSEEK_FLASH_261214 } from '../packages/shared/model-budget.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { wechatNotifyPath } from '../apps/api/wechat-pay.ts';
import { catalog } from '../packages/shared/catalog.ts';
import type {
  AccountUsage,
  AdminBillingOrder,
  BillingCampaign,
  BillingOrder,
  BillingOverview,
  BillingRefund,
  DeviceActivity,
  PersonalSpace,
} from '../packages/shared/account.ts';
import type { AdminPage, Usage, User } from '../packages/shared/types.ts';
import { plus, recharge, wechatFixture } from './fixtures/wechat-pay.ts';

const password = 'Billing-fixture-local-2026';
const adminEmail = 'billing-admin@example.test';
const billingPath = '/api/account/billing';
type Login = { user: User; token: string };

async function fixture(t: TestContext, options: Partial<ApiOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-billing-'));
  let local: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
  let api: Awaited<ReturnType<typeof createApi>> | undefined;
  t.after(async () => {
    await local?.app.close();
    await api?.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const backend = (api = await createApi({
    dataDir: join(dir, 'api'),
    adminEmail,
    adminPassword: password,
    ...options,
  }));
  const id = (email: string) => ({ email, password });
  const adminResponse = await api.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: id(adminEmail),
  });
  assert.equal(adminResponse.statusCode, 200, adminResponse.body);
  const admin = adminResponse.json<Login>();
  const register = async (name: string) => {
    const response = await backend.app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { name, ...id(`${name}@example.test`) },
    });
    assert.equal(response.statusCode, 200);
    return response.json<Login>();
  };
  const member = await register('member');
  const other = await register('other');
  const call = (url: string, token?: string, payload?: object) =>
    backend.app.inject({
      method: payload === undefined ? 'GET' : 'POST',
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload,
    });
  const overview = async (owner = member) =>
    (await call(billingPath, owner.token)).json<BillingOverview>();
  const create = async (owner: Login, key: string) => {
    const response = await call(`${billingPath}/orders`, owner.token, { productId: key });
    assert.equal(response.statusCode, 201, response.body);
    return response.json<BillingOrder>();
  };
  const startLocal = async () => {
    await backend.app.listen({ port: 0, host: '127.0.0.1' });
    return (local = await createLocalAgent({
      dataDir: join(dir, 'agent'),
      apiUrl: backend.app.listeningOrigin,
    }));
  };
  return { ...backend, admin, member, other, call, overview, create, startLocal };
}

test('personal space, cloud usage and device activity preserve owner and authentication scope', async (t) => {
  const f = await fixture(t);
  const device = f.auth.device(
    f.auth.authenticate(`Bearer ${f.member.token}`),
    randomUUID(),
    'Fixture Device',
  );
  for (const path of [
    billingPath,
    '/api/account/space',
    '/api/account/usage',
    '/api/admin/billing/orders',
  ]) {
    assert.equal((await f.call(path)).statusCode, 401, path);
    assert.equal((await f.call(path, device.token)).statusCode, 403, path);
  }
  assert.equal((await f.call('/api/admin/billing/orders', f.member.token)).statusCode, 403);
  assert.equal(
    (
      await f.call(`/api/admin/billing/orders/${'a'.repeat(32)}/refund`, f.admin.token, {
        mode: 'keep',
      })
    ).statusCode,
    503,
  );
  assert.equal(
    (await f.call(`${billingPath}/orders`, f.member.token, { productId: recharge.id })).statusCode,
    503,
  );
  assert.equal((await f.overview()).remainingTokens, null);

  for (const [owner, size] of [
    [f.member, 123],
    [f.other, 456],
  ] as const)
    f.store.put('asset', owner.user.id, { id: randomUUID(), size });
  const space = await f.call(`/api/account/space?userId=${f.other.user.id}`, f.member.token);
  assert.equal(space.statusCode, 200);
  assert.equal(space.headers['cache-control'], 'no-store');
  assert.equal(space.json<PersonalSpace>().user.id, f.member.user.id);
  assert.equal(space.json<PersonalSpace>().storage.usedBytes, 123);

  const today = new Date();
  today.setUTCHours(10, 0, 0, 0);
  if (+today > Date.now()) today.setUTCDate(today.getUTCDate() - 1);
  const receipt = (owner: Login, sinceDays: number, other: Partial<Usage>) => {
    f.store.put<Usage>('usage', 'system', {
      id: randomUUID(),
      userId: owner.user.id,
      at: new Date(+today - sinceDays * 86400000).toISOString(),
      status: 'completed',
      durationMs: 11,
      model: 'fixture',
      ...other,
    });
  };
  receipt(f.member, 0, { totalTokens: 300, reasoningEffort: 'none' });
  receipt(f.member, 0, { reasoningEffort: 'high' });
  receipt(f.member, 1, { totalTokens: 100, reasoningEffort: 'high' });
  receipt(f.member, 400, { totalTokens: 49 });
  receipt(f.other, 0, { totalTokens: 50000 });
  const usage = (await f.call('/api/account/usage', f.member.token)).json<AccountUsage>();
  assert.equal(usage.totalTokens, 449);
  assert.equal(usage.tokensBeforeWindow, 49);
  assert.equal(usage.peakTokens, 300);
  assert.equal(usage.days.length, 364);
  assert.equal(usage.days.find((d) => d.tokens === 300)?.requests, 2);
  assert.deepEqual(
    [usage.longestStreak, usage.currentStreak, usage.measured, usage.requests],
    [2, 2, 3, 4],
  );
  assert.deepEqual(usage.fast, { count: 1, samples: 3 });
  assert.deepEqual(usage.reasoning, { level: 'high', count: 2, samples: 2 });

  const local = await f.startLocal();
  const localCall = (token?: string) =>
    local.app.inject({
      url: `/local/account/activity?userId=${f.other.user.id}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  const run = (owner: Login, minutes: number) =>
    local.store.put('run', owner.user.id, {
      id: randomUUID(),
      status: 'completed',
      startedAt: '2026-11-29T01:00:00Z',
      endedAt: `2026-11-29T01:${minutes}:00Z`,
    }).id;
  const first = run(f.member, 12);
  const second = run(f.member, 15);
  const foreign = run(f.other, 45);
  const detail = (owner: Login, runId: string, name: string, skillId?: string, isError = false) =>
    local.store.put('tool-detail', owner.user.id, {
      id: randomUUID(),
      runId,
      name,
      argsSummary: JSON.stringify({ skillId }),
      state: 'completed',
      isError,
    });
  detail(f.member, first, 'read_skill_resource', 'creative');
  detail(f.member, first, 'read_skill_resource', 'creative');
  detail(f.member, second, 'read_skill_resource', 'creative');
  detail(f.member, second, 'read_skill_resource', 'testing');
  detail(f.member, second, 'read_skill_resource', 'missing', true);
  detail(f.other, foreign, 'read_skill_resource', 'private');
  const plugin = catalog.find((p) => p.tools.includes('write_file'))!;
  detail(f.member, first, 'write_file');
  detail(f.other, foreign, 'write_file');
  assert.equal((await localCall()).statusCode, 401);
  assert.equal((await localCall(device.token)).statusCode, 403);
  const own = await localCall(f.member.token);
  assert.equal(own.statusCode, 200, own.body);
  assert.equal(own.headers['cache-control'], 'no-store');
  const localUsage = own.json<DeviceActivity>();
  assert.equal(localUsage.longestRunMs, 15 * 60_000);
  assert.deepEqual([localUsage.exploredSkills, localUsage.skillUses], [2, 3]);
  assert.equal(localUsage.plugins.find((p) => p.id === plugin.id)?.count, 1);
});

test('admin refunds preserve the selected credit policy and apply it once after confirmation', async (t) => {
  const wx = wechatFixture();
  const f = await fixture(t, {
    billing: {
      payment: wx.payment,
      refunds: wx.payment,
      freeMonthlyTokens: 0,
      products: [recharge],
    },
  });
  const memberOrder = await f.create(f.member, recharge.id);
  const otherOrder = await f.create(f.other, recharge.id);
  const refundPath = (order: BillingOrder) => `/api/admin/billing/orders/${order.id}/refund`;
  assert.equal(
    (await f.call(refundPath(memberOrder), f.member.token, { mode: 'keep' })).statusCode,
    403,
  );
  assert.equal(
    (await f.call(refundPath(memberOrder), f.admin.token, { mode: 'keep' })).statusCode,
    409,
  );
  for (const [index, order] of [memberOrder, otherOrder].entries()) {
    const trade = wx.paid(order.id, order.product.priceFen, String(100099920000 + index));
    wx.trades.set(order.id, trade);
    const notice = wx.notice(trade);
    assert.equal(
      (
        await f.app.inject({
          method: 'POST',
          url: wechatNotifyPath,
          payload: notice.body,
          headers: notice.headers,
        })
      ).statusCode,
      204,
    );
  }

  const ledger = new BillingService(f.store, { freeMonthlyTokens: 0 });
  const usage: Usage = {
    id: randomUUID(),
    userId: f.member.user.id,
    model: 'deepseek-v4-1-flash-261214',
    status: 'running',
    durationMs: 0,
    at: new Date().toISOString(),
  };
  f.store.put('usage', 'system', usage);
  ledger.recordUsage({
    ...usage,
    status: 'completed',
    promptTokens: 10_000_000,
    completionTokens: 0,
    totalTokens: 10_000_000,
  });
  ledger.grantTestCredit(f.member.user.id);
  assert.equal((await f.overview()).remainingTokens, 100_600);

  wx.invalidResponses = true;
  assert.equal(
    (await f.call(refundPath(memberOrder), f.admin.token, { mode: 'reclaim' })).statusCode,
    502,
  );
  wx.invalidResponses = false;
  const pendingList = (await f.call('/api/admin/billing/orders', f.admin.token)).json<
    AdminPage<AdminBillingOrder>
  >();
  assert.equal(
    pendingList.items.find(({ id }) => id === memberOrder.id)?.refund?.status,
    'REQUESTED',
  );
  assert.equal(
    (await f.call(refundPath(memberOrder), f.admin.token, { mode: 'keep' })).statusCode,
    409,
  );
  const retry = await f.call(refundPath(memberOrder), f.admin.token, { mode: 'reclaim' });
  assert.equal(retry.statusCode, 200, retry.body);
  const first = retry.json<BillingRefund>();
  assert.equal(first.status, 'PROCESSING');
  assert.equal(first.amountFen, 450);
  assert.equal((await f.overview()).remainingTokens, 100_600);
  assert.equal(wx.refunds.size, 1);
  wx.completeRefund(first.id);
  const confirmed = await Promise.all(
    [1, 2].map(async () =>
      (
        await f.call(refundPath(memberOrder) + '/reconcile', f.admin.token, {})
      ).json<BillingRefund>(),
    ),
  );
  assert.deepEqual(
    confirmed.map(({ status, reclaimedTokens }) => [status, reclaimedTokens]),
    [
      ['SUCCESS', 600],
      ['SUCCESS', 600],
    ],
  );
  assert.equal((await f.overview()).remainingTokens, 100_000);
  const userOrder = (
    await f.call(`${billingPath}/orders/${memberOrder.id}`, f.member.token)
  ).json<BillingOrder>();
  assert.equal(userOrder.refund?.status, 'SUCCESS');
  assert.equal(userOrder.refund?.reclaimedTokens, 600);
  assert.equal('providerId' in (userOrder.refund ?? {}), false);
  assert.equal(
    (await f.call(`${billingPath}/orders/${memberOrder.id}`, f.other.token)).statusCode,
    404,
  );
  assert.equal(
    f.store
      .list<{ action: string }>('audit')
      .filter((record) => record.action === 'billing.refund.confirmed').length,
    1,
  );

  const second = (
    await f.call(refundPath(otherOrder), f.admin.token, { mode: 'keep' })
  ).json<BillingRefund>();
  wx.completeRefund(second.id);
  const kept = (
    await f.call(refundPath(otherOrder) + '/reconcile', f.admin.token, {})
  ).json<BillingRefund>();
  assert.deepEqual([kept.status, kept.amountFen, kept.reclaimedTokens], ['SUCCESS', 450, 0]);
  assert.equal((await f.overview(f.other)).remainingTokens, 1000);
  assert.equal((await f.overview()).remainingTokens, 100_000);
});

test('signed Native payments match the saved amount and settle orders once through callbacks or reconciliation', async (t) => {
  let at = Date.now();
  const wx = wechatFixture(() => at);
  const f = await fixture(t, {
    billing: {
      payment: wx.payment,
      clock: () => at,
      freeMonthlyTokens: 100,
      products: [plus, recharge],
    },
  });
  const send = async (notice: ReturnType<typeof wx.notice>) =>
    f.app.inject({
      method: 'POST',
      url: wechatNotifyPath,
      payload: notice.body,
      headers: notice.headers,
    });
  const [order, duplicate] = await Promise.all([
    f.create(f.member, recharge.id),
    f.create(f.member, recharge.id),
  ]);
  assert.equal(order.id, duplicate.id);
  assert.equal(order.codeUrl, duplicate.codeUrl);
  assert.deepEqual(wx.orders, [{ id: order.id, total: recharge.priceFen / 2 }]);
  const path = `${billingPath}/orders/${order.id}`;
  assert.equal((await f.call(path, f.other.token)).statusCode, 404);
  assert.equal((await f.call(`${path}/reconcile`, f.other.token, {})).statusCode, 404);
  assert.equal(
    (await f.call(`${billingPath}/orders`, f.member.token, { productId: recharge.id, priceFen: 1 }))
      .statusCode,
    400,
  );
  assert.equal(wx.queries, 0);

  const trade = wx.paid(order.id, recharge.priceFen / 2, '100099900001');
  const valid = wx.notice(trade);
  for (const notice of [
    { ...valid, body: `${valid.body} ` },
    wx.notice(trade, { at: at - 360_000 }),
    wx.notice(trade, { invalidTag: true }),
  ])
    assert.equal((await send(notice)).statusCode, 401);
  assert.equal((await send(wx.notice({ ...trade, mchid: '1234567891' }))).statusCode, 400);
  assert.equal(
    (await send(wx.notice({ ...trade, amount: { total: 1, currency: 'CNY' } }))).statusCode,
    400,
  );
  assert.equal((await f.overview()).remainingTokens, 100);
  assert.deepEqual(
    (await Promise.all([send(valid), send(valid)])).map((r) => r.statusCode),
    [204, 204],
  );
  assert.equal((await f.overview()).remainingTokens, 1100);
  assert.equal((await f.call(path, f.member.token)).json<BillingOrder>().codeUrl, undefined);
  assert.equal(f.store.list('billing-payment').length, 1);

  const plan = await f.create(f.member, plus.id);
  const planPath = `${billingPath}/orders/${plan.id}/reconcile`;
  wx.trades.set(plan.id, wx.paid(plan.id, plus.priceFen, '100099900002'));
  wx.invalidResponses = true;
  assert.equal((await f.call(planPath, f.member.token, {})).statusCode, 502);
  assert.equal((await f.overview()).current.tokens, 100);
  wx.invalidResponses = false;
  at += 6001;
  assert.equal((await f.call(planPath, f.member.token, {})).json<BillingOrder>().status, 'paid');
  const renewed = await f.create(f.member, plus.id);
  assert.equal(
    (await send(wx.notice(wx.paid(renewed.id, plus.priceFen, '100099900002')))).statusCode,
    409,
  );
  wx.trades.set(renewed.id, wx.paid(renewed.id, plus.priceFen, '100099900003'));
  const adminOrder = await f.call(
    `/api/admin/billing/orders/${renewed.id}/reconcile`,
    f.admin.token,
    {},
  );
  assert.equal(adminOrder.json<BillingOrder>().status, 'paid');
  const account = await f.overview();
  assert.equal(account.remainingTokens, 6000);
  assert.equal(account.activeFoodTotal, 6000); // Excludes the queued renewal.
  assert.equal(account.current.endsAt, account.next[0].startsAt);
  assert.equal((await f.overview(f.other)).rechargeTokens, 0);
  assert.equal((await f.overview(f.other)).orders.length, 0);
  const page = await f.call('/api/admin/billing/orders?limit=2', f.admin.token);
  assert.equal(page.headers['cache-control'], 'no-store');
  const first = page.json<AdminPage<AdminBillingOrder>>();
  assert.equal(first.total, 3);
  assert.deepEqual(
    first.items.map((o) => o.id),
    [renewed.id, plan.id],
  );
  assert.equal(first.items[0].userEmail, f.member.user.email);
  assert(!page.body.includes('codeUrl'));
  assert.deepEqual(
    (await f.call(`/api/admin/billing/orders?limit=2&cursor=${first.nextCursor}`, f.admin.token))
      .json<AdminPage<AdminBillingOrder>>()
      .items.map((o) => o.id),
    [order.id],
  );
  at = Date.parse(account.current.endsAt!);
  assert.equal((await f.overview()).current.startsAt, account.next[0].startsAt);

  const closed = await f.create(f.member, recharge.id);
  at += 16 * 60_000;
  const closedPath = `${billingPath}/orders/${closed.id}`;
  assert.equal((await f.call(closedPath, f.member.token)).json<BillingOrder>().codeUrl, undefined);
  const late = wx.paid(closed.id, recharge.priceFen, '100099900005');
  wx.trades.set(closed.id, { ...late, trade_state: 'CLOSED' });
  assert.equal(
    (await f.call(`${closedPath}/reconcile`, f.member.token, {})).json<BillingOrder>().status,
    'closed',
  );
  assert.equal((await send(wx.notice(late))).statusCode, 409);
  assert.equal((await f.overview()).rechargeTokens, 1000);
});

test('six plans share a rate, demo receives 1M once and other test accounts receive 100K', async (t) => {
  const f = await fixture(t, { demo: true, billing: { freeMonthlyTokens: 50 } });
  const prices = (await f.overview()).products.map(({ id, tokens, days, priceFen, payableFen }) => [
    id,
    tokens,
    days,
    priceFen,
    payableFen,
  ]);
  assert.deepEqual(prices, [
    ['week-100', 100, 7, 500, 250],
    ['week-1000', 1000, 7, 5000, 2500],
    ['week-50000', 50000, 7, 250_000, 125_000],
    ['month-1000', 1000, 30, 5000, 2500],
    ['month-50000', 50000, 30, 250_000, 125_000],
    ['month-500000', 500000, 30, 2_500_000, 1_250_000],
  ]);
  assert.deepEqual(
    billingCatalog({}).products?.map((product) => product.id),
    prices.map(([id]) => id),
  );
  assert.throws(
    () => billingCatalog({ LIGHTMAO_BILLING_PRODUCTS: JSON.stringify([plus]) }),
    /Invalid LIGHTMAO_BILLING_PRODUCTS/,
  );
  assert.equal(
    (
      await f.call('/api/auth/register', undefined, {
        name: 'Duplicate',
        email: 'demo@lightmao.local',
        password,
      })
    ).statusCode,
    400,
  );
  const login = async () => (await f.call('/api/auth/demo', undefined, {})).json<Login>();
  const demo = await login();
  assert.equal((await f.overview(demo)).remainingTokens, 1_000_000);
  assert.equal((await f.overview(demo)).testTokens, 1_000_000);
  assert.equal((await f.overview(f.member)).remainingTokens, 50);
  const accounting = new BillingService(f.store, { testAccounts: [f.other.user.id] });
  const usage: Usage = {
    id: randomUUID(),
    at: new Date().toISOString(),
    userId: demo.user.id,
    model: 'deepseek-v4-1-flash-261214',
    status: 'running',
    durationMs: 1,
  };
  f.store.put('usage', 'system', usage);
  accounting.recordUsage({
    ...usage,
    status: 'completed',
    promptTokens: 127,
    completionTokens: 0,
    totalTokens: 127,
  });
  const afterDebit = await f.overview(await login());
  assert.equal(afterDebit.testTokens, 999_999.99492);
  assert.equal(afterDebit.activeFoodTotal, 1_000_000);
  assert.equal((await f.overview(f.other)).remainingTokens, 100_000);
  assert.equal((await f.overview(demo)).firstPurchaseAvailable, true);
});

test('legacy demo grants retain spending across upgrade and repeated logins', async (t) => {
  const f = await fixture(t, { demo: true });
  const login = async () => (await f.call('/api/auth/demo', undefined, {})).json<Login>();
  const demo = await login();
  const owner = demo.user.id;
  const [grant] = f.store.list<{ id: string }>('billing-grant', owner);
  for (const remaining of [0, 25_000]) {
    f.store.put('billing-grant', owner, { ...grant, tokens: 100_000, remaining });
    for (let i = 0; i < 2; i++) {
      assert.equal((await f.overview(await login())).testTokens, 900_000 + remaining);
    }
  }
});

test('first checkout is exclusive, active discounts use the lowest price, and pending prices survive changes', async (t) => {
  let at = Date.now();
  const wx = wechatFixture(() => at);
  const f = await fixture(t, {
    billing: { freeMonthlyTokens: 0, clock: () => at, payment: wx.payment },
  });
  const campaigns = '/api/admin/billing/campaigns';
  const create = (user: Login, productId: string, expectedFen?: number) =>
    f.call(`${billingPath}/orders`, user.token, { productId, expectedFen });
  const cancel = (user: Login, id: string) =>
    f.call(`${billingPath}/orders/${id}/cancel`, user.token, {});
  const campaign = {
    name: '月度活动',
    scope: 'month',
    payPercent: 30,
    startsAt: new Date(at + 5000).toISOString(),
    endsAt: new Date(at + 15000).toISOString(),
  };
  assert.equal((await f.call(campaigns, f.member.token)).statusCode, 403);
  assert.equal((await f.call(campaigns, f.member.token, campaign)).statusCode, 403);
  const created = await f.call(campaigns, f.admin.token, campaign);
  assert.equal(created.statusCode, 201);
  assert.equal(
    (await f.call(campaigns, f.admin.token)).json<BillingCampaign[]>()[0].name,
    campaign.name,
  );
  assert.equal(
    (await f.call(campaigns, f.admin.token, { ...campaign, endsAt: campaign.startsAt })).statusCode,
    400,
  );
  assert.equal(
    (await f.overview()).products.find((offer) => offer.id === 'month-1000')?.payableFen,
    2500,
  );
  at = Date.parse(campaign.startsAt);
  const offer = (id: string, owner = f.member) =>
    f.overview(owner).then((account) => account.products.find((p) => p.id === id)!);
  assert.equal((await offer('month-1000')).payableFen, 1500);
  assert.equal((await offer('week-100')).payableFen, 250);
  assert.equal((await create(f.member, 'month-1000', 25)).json().code, 'BILLING_PRICE_CHANGED');
  const createdTogether = await Promise.all([
    create(f.member, 'month-1000', 1500),
    create(f.member, 'week-100', 250),
  ]);
  assert.deepEqual(
    createdTogether.map((r) => r.statusCode),
    [201, 409],
  );
  assert.equal(createdTogether[1].json().code, 'BILLING_FIRST_PENDING');
  const held = createdTogether[0].json<BillingOrder>();
  assert.equal(held.pricing?.discount.kind, 'campaign');
  assert.equal(wx.orders.length, 1);
  assert.equal((await cancel(f.other, held.id)).statusCode, 404);
  wx.invalidResponses = true;
  assert.equal((await cancel(f.member, held.id)).statusCode, 502);
  assert.equal((await f.overview()).firstOrder?.id, held.id);
  wx.invalidResponses = false;
  assert.equal((await cancel(f.member, held.id)).json<BillingOrder>().status, 'closed');
  assert.deepEqual(wx.closedOrders, [held.id]);
  assert.equal((await f.overview()).firstPurchaseAvailable, true);

  const paid = (await create(f.member, 'month-1000', 1500)).json<BillingOrder>();
  at = Date.parse(campaign.endsAt);
  assert.equal((await offer('month-1000')).payableFen, 2500);
  assert.equal(
    (await f.call(`${billingPath}/orders/${paid.id}`, f.member.token)).json<BillingOrder>().product
      .priceFen,
    1500,
  );
  wx.trades.set(paid.id, wx.paid(paid.id, 1500, '100099900009'));
  // A payment won the race with cancel; accept and consume the first purchase.
  assert.equal((await cancel(f.member, paid.id)).json<BillingOrder>().status, 'paid');
  assert.equal((await f.overview()).firstPurchaseAvailable, false);
  assert.equal((await offer('week-100')).payableFen, 500);
  assert.equal((await offer('week-100', f.other)).payableFen, 250);
  const otherCampaign = await f.call(campaigns, f.admin.token, {
    ...campaign,
    scope: 'week',
    payPercent: 80,
    startsAt: new Date(at).toISOString(),
    endsAt: new Date(at + 15000).toISOString(),
  });
  assert.equal(otherCampaign.statusCode, 201);
  assert.equal((await offer('week-100')).payableFen, 400);
  assert.equal((await offer('week-100', f.other)).payableFen, 250);
  const campaignId = otherCampaign.json<BillingCampaign>().id;
  assert.equal(
    (await f.call(`${campaigns}/${campaignId}/disable`, f.admin.token, {})).statusCode,
    200,
  );
  assert.equal((await offer('week-100')).payableFen, 500);
  assert.equal((await create(f.member, 'week-100', 500)).json<BillingOrder>().pricing, undefined);
  const largest = await create(f.member, 'month-500000', 2_500_000);
  assert.equal(largest.statusCode, 201);
  assert.deepEqual(wx.orders.at(-1), { id: largest.json<BillingOrder>().id, total: 2_500_000 });

  wx.prepayUnavailable = true;
  const missing = (await create(f.other, 'week-100', 250)).json<BillingOrder>();
  assert(!missing.codeUrl);
  assert.equal((await cancel(f.other, missing.id)).statusCode, 409);
  at += 16 * 60_000;
  assert.equal((await cancel(f.other, missing.id)).json<BillingOrder>().status, 'closed');
  assert.equal((await f.overview(f.other)).firstPurchaseAvailable, true);
  wx.prepayUnavailable = false;
  assert.equal((await create(f.other, 'week-1000', 2500)).statusCode, 201);
});

test('chat debits the RMB price of metered usage from the plan then recharge, and stops new work at zero', async (t) => {
  const totals = [undefined, 2_250_000, 900_000, 25_000_000];
  const wx = wechatFixture();
  let callCount = 0;
  let requestedUsage = false;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const total = totals[callCount++];
    if (input.stream) {
      requestedUsage = input.stream_options?.include_usage === true;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 800_000,
            completion_tokens: 100_000,
            total_tokens: total,
            prompt_tokens_details: { cached_tokens: 640_000 },
          },
        })}\n\ndata: [DONE]\n\n`,
      );
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [],
          usage:
            total === undefined
              ? {}
              : { total_tokens: total, prompt_tokens: total, completion_tokens: 0 },
        }),
      );
    }
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => upstream.close(() => done())));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const f = await fixture(t, {
    arkKey: 'fixture-chat',
    arkBase: `http://127.0.0.1:${address.port}`,
    billing: { payment: wx.payment, freeMonthlyTokens: 100, products: [recharge] },
  });
  const order = await f.create(f.member, recharge.id);
  const notice = wx.notice(wx.paid(order.id, order.product.priceFen, '100099900004'));
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: wechatNotifyPath,
        payload: notice.body,
        headers: notice.headers,
      })
    ).statusCode,
    204,
  );

  const chat = (stream: boolean) =>
    f.call('/api/v1/chat/completions', f.member.token, {
      model: 'doubao',
      messages: [{ role: 'user', content: 'Fixture' }],
      reasoning_effort: 'none',
      stream,
      ...(stream && { stream_options: { include_usage: false } }),
    });
  for (const [i, [plan, credit]] of [
    [100, 1000],
    [10, 1000],
    [0, 987.088],
    [0, 0],
  ].entries()) {
    const response = await chat(i === 2);
    assert.equal(response.statusCode, 200, response.body);
    const account = await f.overview();
    assert.deepEqual([account.current.remaining, account.rechargeTokens], [plan, credit]);
    assert.equal(account.activeFoodTotal, credit > 0 ? 1100 : 100);
  }
  assert(requestedUsage);
  assert.equal(
    f.store.list<Usage>('usage').find((u) => u.totalTokens === 900_000)?.cachedPromptTokens,
    640_000,
  );
  const blocked = await chat(false);
  assert.equal(blocked.statusCode, 402, blocked.body);
  assert.equal(blocked.json().code, 'TOKEN_QUOTA_EXHAUSTED');
  assert.equal(callCount, 4);
  assert.equal((await f.overview(f.other)).remainingTokens, 100);
  const receipt = (await f.call('/api/account/usage', f.member.token)).json<AccountUsage>();
  assert.deepEqual([receipt.totalTokens, receipt.requests, receipt.measured], [28_150_000, 4, 3]);
});

test('unmetered chat preserves explicit cache misses and omits absent or invalid cache counts', async (t) => {
  const samples = [0, undefined, 85, 101, '80'];
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    const usage = {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: samples.shift() },
    };
    if (input.stream) {
      if (input.stream_options?.include_usage !== true) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const json = JSON.stringify(usage);
      res.write(`data: {"choices":[],"usage":${json.slice(0, 32)}`);
      res.end(`${json.slice(32)}}\r\n\r\ndata: [DONE]\r\n\r\n`);
    } else
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ usage }));
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => upstream.close(() => done())));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const f = await fixture(t, {
    arkKey: 'fixture-chat',
    arkBase: `http://127.0.0.1:${address.port}`,
  });

  for (const [stream, expected] of [
    [true, 0],
    [true, undefined],
    [false, 85],
    [false, undefined],
    [false, undefined],
  ] as const) {
    const response = await f.call('/api/v1/chat/completions', f.member.token, {
      model: 'doubao',
      messages: [{ role: 'user', content: 'Fixture' }],
      stream,
    });
    assert.equal(response.statusCode, 200, response.body);
    const id = response.headers['x-request-id'];
    const detail = await f.call(`/api/admin/usage/${id}`, f.admin.token);
    assert.equal(detail.statusCode, 200, detail.body);
    const receipt = detail.json<Usage>();
    assert.deepEqual(
      [receipt.promptTokens, receipt.cachedPromptTokens, receipt.totalTokens],
      [100, expected, 105],
    );
    assert.equal(Object.hasOwn(receipt, 'cachedPromptTokens'), expected !== undefined);
  }
});

test('CNY rates cover every built-in route and charge cached prompt tokens only once', () => {
  const at = '2026-12-01T15:00:00Z';
  const prices = initialPrices(at);
  const book = bookInput.parse({
    models: prices.models,
    foodPerYuan: prices.foodPerYuan,
    multiplier: prices.multiplier,
  });
  for (const model of new Set([...selectableAgentModelIds, ...arkImageModels])) {
    const { charge } = quote(book, 1, { model, at, promptTokens: 1000, completionTokens: 120 });
    assert.ok(charge.food && charge.food > 0, model);
  }
  const model = DEEPSEEK_FLASH_261214;
  const run = {
    at,
    model,
    promptTokens: 393318,
    cachedPromptTokens: 122368,
    completionTokens: 9457,
  };
  const { charge } = quote(book, 1, run);
  assert.equal(charge.costYuan, 0.62245072);
  assert.equal(charge.food, 12.4490144);
  const overridden = {
    ...book,
    multiplier: 3,
    models: book.models.map((row) => (row.model === model ? { ...row, multiplier: 0.5 } : row)),
  };
  assert.equal(quote(overridden, 1, run).charge.food, 6.2245072);
  assert.equal(
    quote(book, 1, { ...run, cachedPromptTokens: 400000 }).charge.issue,
    'missing-usage',
  );
  assert.equal(quote(book, 1, { at, model, totalTokens: 10000 }).charge.issue, 'missing-usage');
  assert.equal(quote(book, 1, { ...run, model: 'unlisted' }).charge.issue, 'unknown-model');
  assert.equal(quote(book, 1, { ...run, capability: 'image' }).charge.issue, 'unit-mismatch');
  const schedule = { ...book, quiet: { start: '23:00', end: '06:00' } };
  assert.equal(quote(schedule, 1, run).charge.food, 6.2245072);
  assert.equal(quote(schedule, 1, { ...run, at: '2026-12-01T21:59:59Z' }).charge.offPeak, true);
  assert.equal(quote(schedule, 1, { ...run, at: '2026-12-01T22:00:00Z' }).charge.offPeak, false);
});

test('tier boundaries, mixed cached audio, image layers and video or audio generation use distinct units', () => {
  const at = '2026-12-01T15:00:00Z',
    book = initialPrices(at);
  const cost = (promptTokens: number) =>
    quote(book, 1, { model: 'doubao-seed-2-0-pro-260215', at, promptTokens, completionTokens: 0 })
      .charge.costYuan;
  assert.equal(cost(32000), 0.1024);
  assert.equal(cost(32001), 0.1536048);
  assert.equal(cost(128001), 1.2288096);
  const audio = quote(book, 1, {
    model: 'coze-2-2-turbo-261215',
    at,
    promptTokens: 1000,
    completionTokens: 10,
    cachedPromptTokens: 300,
    audioTokens: 400,
    cachedAudioTokens: 100,
  });
  // 400 ordinary, 200 cached, 300 audio, 100 cached audio and 10 output
  assert.equal(audio.charge.costYuan, 0.015105);
  const image = {
    model: 'doubao-seedream-5-0-pro-260628',
    capability: 'image' as const,
    at,
    imagePixels: [2610000, 2610001],
    referenceCount: 3,
  };
  assert.equal(quote(book, 1, image).charge.food, 18.8);
  assert.equal(quote(book, 1, { ...image, layered: true }).charge.food, 9.8);
  assert.equal(
    quote(book, 1, {
      model: 'doubao-seedance-2-5-260628',
      capability: 'video',
      at,
      completionTokens: 10000,
    }).charge.food,
    14,
  );
  assert.equal(
    quote(book, 1, {
      model: 'seed-audio-1.0',
      capability: 'audio-generation',
      at,
      audioSeconds: 30,
    }).charge.food,
    10,
  );
});

test('only admins publish validated prices, version pinning and replay preserve immutable debits', async (t) => {
  const f = await fixture(t, { billing: { freeMonthlyTokens: 100 } });
  const path = '/api/admin/billing/prices',
    token = f.admin.token;
  const ledger = new BillingService(f.store, { freeMonthlyTokens: 100 });
  const userId = f.member.user.id,
    model = DEEPSEEK_FLASH_261214;
  assert.equal((await f.call(path, f.member.token)).statusCode, 403);
  const { current } = (await f.call(path, token)).json<{ current: PriceVersion }>();
  const models = current.models.map((row) =>
    row.model === model ? { ...row, rates: [{ input: 3, cached: 0.04, output: 10 }] } : row,
  );
  const book = { foodPerYuan: 40, multiplier: 1.5, models };
  const draft = { book, revision: 1, note: '调价' };
  assert.equal((await f.call(path, f.member.token, draft)).statusCode, 403);
  for (const invalid of [
    { multiplier: 0 },
    { foodPerYuan: 0 },
    { foodPerYuan: 3 },
    { models: [] },
    { models: book.models.slice(1) },
    { models: [...book.models, book.models[0]] },
    { quiet: { start: '23:00', end: '23:00' } },
  ]) {
    assert.equal(
      (await f.call(path, token, { ...draft, book: { ...book, ...invalid } })).statusCode,
      400,
    );
  }
  const start = () => {
    const u: Usage = {
      id: randomUUID(),
      userId,
      model,
      capability: 'chat',
      at: new Date().toISOString(),
      durationMs: 0,
      status: 'running',
      priceRevision: ledger.begin(userId, model),
    };
    f.store.put('usage', 'system', u);
    return u;
  };
  const first = start();
  assert.equal(first.priceRevision, 1);
  const pub = await f.call(path, token, draft);
  assert.equal(pub.statusCode, 201, pub.body);
  assert.equal((await f.call(path, token, draft)).statusCode, 409);
  const pinned = {
    ...first,
    status: 'completed' as const,
    promptTokens: 1000000,
    completionTokens: 0,
  };
  ledger.recordUsage(pinned);
  ledger.recordUsage(pinned);
  const read = (id: string) => f.store.get<Usage>('usage', id, 'system')?.charge;
  assert.equal(read(first.id)?.deducted, 40);
  const second = start();
  assert.equal(second.priceRevision, 2);
  ledger.recordUsage({
    ...second,
    status: 'completed',
    promptTokens: 1,
    cachedPromptTokens: 1,
    completionTokens: 0,
  });
  assert.equal(read(second.id)?.deducted, 0.0000024);
  const prev = (await f.call(path + '/preview', token, book)).json<PriceSummary[]>();
  assert.equal(prev[0].requests, 2);
  assert.equal(prev[0].food, 180.0000024);
  const result = await f.overview();
  assert.equal(result.products[0].priceFen, 250);
  assert.equal(result.remainingTokens, 59.9999976);
  const old = (await f.call(path + '/1', token)).json<PriceVersion>();
  assert.equal(old.foodPerYuan, 20);
  const restore = await f.call(path, token, {
    book: { models: old.models, multiplier: old.multiplier, foodPerYuan: old.foodPerYuan },
    revision: 2,
    note: '恢复初始价',
  });
  assert.equal(restore.statusCode, 201);
  assert.equal(new BillingService(f.store, {}).prices.read().revision, 3);
  assert.equal((await f.overview()).remainingTokens, result.remainingTokens);
  assert.deepEqual((await f.call(path + '/1', token)).json(), old);
});
