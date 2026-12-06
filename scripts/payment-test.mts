import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { RequestListener, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Fastify from 'fastify';
import { z } from 'zod';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { wechatNotifyPath } from '../apps/api/wechat-pay.ts';
import {
  billingRefundModes,
  type BillingOrder,
  type BillingOverview,
  type BillingRefund,
} from '../packages/shared/account.ts';
import { wechatFixture } from '../tests/fixtures/wechat-pay.ts';

const page = await readFile(new URL('./payment-test.html', import.meta.url), 'utf8');
const adminMode = process.argv.includes('--admin');
if (adminMode) await access('dist/web/index.html');
const temp = await realpath(tmpdir());
const prefix = 'lightmao-payment-test-';
const accountName = (process.env.LIGHTMAO_PAYMENT_TEST_ACCOUNT_NAME?.trim() || '支付测试').slice(
  0,
  60,
);
const dataDir = await mkdtemp(join(temp, prefix));
const fixture = wechatFixture();
const refunds = {
  requestFullRefund: fixture.payment.requestFullRefund.bind(fixture.payment),
  async queryFullRefund(input: Parameters<typeof fixture.payment.queryFullRefund>[0]) {
    if (adminMode && fixture.refunds.get(input.refundId)?.status === 'PROCESSING')
      fixture.completeRefund(input.refundId);
    return fixture.payment.queryFullRefund(input);
  },
};
const app = Fastify({ bodyLimit: 1024 });
let api: Awaited<ReturnType<typeof createApi>> | undefined;
let agent: Awaited<ReturnType<typeof createLocalAgent>> | undefined;
let buyerProxy: Server | undefined;

app.addHook('onClose', async () => {
  if (buyerProxy?.listening)
    await new Promise<void>((resolve, reject) =>
      buyerProxy?.close((error) => (error ? reject(error) : resolve())),
    );
  await agent?.app.close();
  await api?.app.close();
  if (dirname(dataDir) === temp && basename(dataDir).startsWith(prefix))
    await rm(dataDir, { recursive: true, force: true });
});

try {
  const buyerProduct = {
    id: 'test-recharge',
    name: '测试充值 · 100 猫粮',
    kind: 'recharge' as const,
    tokens: 100,
    priceFen: 500,
  };
  api = await createApi({
    dataDir,
    demo: true,
    serveWeb: adminMode,
    billing: {
      payment: fixture.payment,
      freeMonthlyTokens: 0,
      refunds,
      ...(adminMode && { products: [buyerProduct] }),
    },
  });
  const service = api.app;
  const path = '/api/account/billing';
  const productId = adminMode ? buyerProduct.id : 'week-100';
  let current: { token: string; order?: BillingOrder; refund?: BillingRefund } | undefined;
  let busy = false;
  let origin = '';

  async function request<T>(url: string, payload?: object, token = current?.token) {
    const response = await service.inject({
      url,
      method: payload ? 'POST' : 'GET',
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      payload,
    });
    if (response.statusCode >= 400) {
      const { error } = response.json<{ error?: string }>();
      throw new Error(error || '测试请求失败');
    }
    return response.json<T>();
  }

  const admin = await request<{ token: string }>('/api/auth/demo', {});

  async function startAccount(name: string) {
    const credentials = {
      email: `payment-test-${randomUUID()}@example.test`,
      password: randomBytes(24).toString('hex'),
    };
    const { token } = await request<{ token: string }>('/api/auth/register', {
      ...credentials,
      name,
    });
    return { token, credentials };
  }

  async function payTestOrder(order: BillingOrder) {
    const trade = fixture.paid(
      order.id,
      order.product.priceFen,
      String(fixture.orders.length).padStart(28, '0'),
    );
    fixture.trades.set(order.id, trade);
    const notice = fixture.notice(trade);
    const response = await service.inject({
      method: 'POST',
      url: wechatNotifyPath,
      headers: notice.headers,
      payload: notice.body,
    });
    if (response.statusCode !== 204) throw new Error('模拟支付通知未通过 LightMao 校验。');
    return request<BillingOrder>(`${path}/orders/${order.id}`);
  }

  async function state() {
    const order = current?.order;
    const refund = current?.refund;
    const expired = order?.status === 'pending' && Date.parse(order.expiresAt) <= Date.now();
    const overview = current && (await request<BillingOverview>(path));
    return {
      accountName,
      orderId: order?.id,
      amountFen: order?.product.priceFen,
      codeGenerated: Boolean(order?.codeUrl || order?.paidAt),
      payment: expired ? 'expired' : order?.status,
      credited: overview?.remainingTokens ?? 0,
      refundId: refund?.id,
      refundedFen: refund?.status === 'SUCCESS' ? refund.amountFen : undefined,
      refund: refund?.status,
      refundMode: refund?.mode,
      reclaimedTokens: refund?.reclaimedTokens,
    };
  }

  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    if (
      `http://${req.headers.host}` !== origin ||
      (req.method === 'POST' && req.headers.origin !== origin)
    )
      return reply.code(403).send({ error: '请在本机测试页面操作。' });
  });
  app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(page));
  app.get('/api/payment-test', state);

  const actionInput = z.discriminatedUnion('action', [
    z.object({ action: z.enum(['create', 'pay', 'settle', 'query']) }).strict(),
    z.object({ action: z.literal('refund'), mode: z.enum(billingRefundModes) }).strict(),
  ]);
  app.post('/api/payment-test', async (req, reply) => {
    const parsed = actionInput.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: '无效的测试操作。' });
    if (busy) return reply.code(409).send({ error: '上一个测试操作正在进行。' });
    busy = true;
    try {
      const input = parsed.data;
      const existing = current?.order;
      if (input.action === 'create') {
        const expired =
          existing?.status === 'pending' && Date.parse(existing.expiresAt) <= Date.now();
        const finished = current?.refund?.status === 'SUCCESS';
        if (
          existing &&
          !finished &&
          !expired &&
          (existing.status !== 'pending' || existing.codeUrl)
        )
          throw new Error('请先完成当前测试订单。');
        if (!current || finished || expired) current = await startAccount(accountName);
        current.order = await request<BillingOrder>(path + '/orders', { productId });
        if (!current.order.codeUrl) throw new Error('测试付款码未生成，请重新获取。');
      } else {
        if (!current || !existing) throw new Error('请先创建测试订单。');
        if (input.action === 'pay') {
          if (
            existing.status !== 'pending' ||
            !existing.codeUrl ||
            Date.parse(existing.expiresAt) <= Date.now()
          )
            throw new Error('当前订单无法模拟付款。');
          current.order = await payTestOrder(existing);
        } else {
          if (existing.status !== 'paid') throw new Error('付款成功后才可以测试退款。');
          const refundPath = `/api/admin/billing/orders/${existing.id}/refund`;
          if (input.action === 'refund') {
            current.refund = await request<BillingRefund>(
              refundPath,
              { mode: input.mode },
              admin.token,
            );
          } else {
            const refund = current.refund;
            if (!refund) throw new Error('请先发起模拟退款。');
            if (input.action === 'settle') {
              if (refund.status !== 'PROCESSING') throw new Error('当前退款不在处理中。');
              fixture.completeRefund(refund.id);
            }
            current.refund = await request<BillingRefund>(
              refundPath + '/reconcile',
              {},
              admin.token,
            );
          }
        }
      }
      return await state();
    } catch (error) {
      const message = error instanceof Error ? error.message : '测试操作失败。';
      return reply.code(409).send({ error: message });
    } finally {
      busy = false;
    }
  });

  if (adminMode) {
    const buyer = (current = await startAccount(accountName));
    for (let run = 0; run < 2; run++) {
      const order = await request<BillingOrder>(path + '/orders', { productId });
      await payTestOrder(order);
    }
    current = undefined;
    const adminOrigin = await service.listen({ host: '127.0.0.1', port: 0 });
    console.log(`LightMao 管理后台测试：${adminOrigin}/admin`);
    agent = await createLocalAgent({ dataDir: join(dataDir, 'agent'), apiUrl: adminOrigin });
    const agentOrigin = await agent.app.listen({ host: '127.0.0.1', port: 0 });
    const { createDesktopServer } = createRequire(import.meta.url)('../apps/desktop/proxy.cjs') as {
      createDesktopServer(options: {
        webRoot: string;
        apiBase: string;
        agentBase: string;
        hostname: string;
      }): Server;
    };
    // A separate loopback hostname keeps the buyer and administrator cookies independent.
    const preview = (buyerProxy = createDesktopServer({
      webRoot: 'dist/web',
      apiBase: adminOrigin,
      agentBase: agentOrigin,
      hostname: 'localhost',
    }));
    const serve = preview.listeners('request')[0] as RequestListener;
    preview.removeListener('request', serve);
    let buyerHost = '';
    preview.on('request', (req, reply) => {
      if (req.method !== 'GET' || req.url !== '/buyer' || req.headers.host !== buyerHost)
        return serve(req, reply);
      void service
        .inject({ method: 'POST', url: '/api/auth/login', payload: buyer.credentials })
        .then((result) => {
          if (result.statusCode !== 200 || !result.headers['set-cookie'])
            throw new Error('无法启动测试买家会话');
          reply
            .writeHead(302, {
              Location: '/',
              'Cache-Control': 'no-store',
              'Set-Cookie': result.headers['set-cookie'],
            })
            .end();
        })
        .catch(() => reply.writeHead(503).end());
    });
    await new Promise<void>((resolve, reject) => {
      preview.once('error', reject);
      preview.listen(0, '127.0.0.1', resolve);
    });
    const address = preview.address();
    if (!address || typeof address === 'string') throw new Error('缺少测试买家入口');
    buyerHost = `localhost:${address.port}`;
    console.log(`LightMao 测试买家：http://${buyerHost}/buyer`);
  }
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
  console.log(`LightMao 支付测试：${origin}/`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(
      signal,
      () =>
        void app.close().catch(() => {
          process.exitCode = 1;
        }),
    );
} catch (error) {
  await app.close();
  throw error;
}
