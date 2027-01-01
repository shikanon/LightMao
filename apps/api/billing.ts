import { StorageBilling } from './storage-billing.ts';
import { PriceCatalog, bookInput, publishInput } from './pricing.ts';
import { scale, amount, quote } from '../../packages/shared/pricing.ts';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AdminPage, Usage, User } from '../../packages/shared/types.ts';
import {
  billingCampaignScopes,
  billingRefundModes,
  defaultFoodPerYuan,
  dayMs,
  monthWindow,
  type AdminBillingOrder,
  type BillingCampaign,
  type BillingCampaignInput,
  type BillingDiscount,
  type BillingOffer,
  type BillingOrder,
  type BillingOverview,
  type BillingProduct,
  type BillingRefund,
  type BillingRefundMode,
  type TokenPlan,
} from '../../packages/shared/account.ts';
import { WechatPay, wechatNotifyPath, type WechatTrade } from './wechat-pay.ts';

const productId = z.string().regex(/^[a-z0-9_-]{1,32}$/);
const orderId = z.string().regex(/^[a-f0-9]{32}$/);
const amountFen = z.number().int().min(1).max(2_500_000);
const campaignInput = z
  .object({
    name: z.string().trim().min(1).max(32),
    payPercent: z.number().int().min(1).max(99),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
    scope: z.enum(billingCampaignScopes),
  })
  .strict()
  .refine((item) => Date.parse(item.endsAt) > Date.parse(item.startsAt), {
    message: '活动结束时间必须晚于开始时间',
  });
const productsSchema = z
  .array(
    z.discriminatedUnion('kind', [
      z
        .object({
          id: productId,
          name: z.string().trim().min(1).max(36),
          kind: z.literal('plan'),
          priceFen: amountFen,
          tokens: z.number().int().min(1).max(10_000_000_000),
          days: z.number().int().min(1).max(366),
        })
        .strict(),
      z
        .object({
          id: productId,
          name: z.string().trim().min(1).max(36),
          kind: z.literal('recharge'),
          priceFen: amountFen,
          tokens: z.number().int().min(1).max(10_000_000_000),
        })
        .strict(),
    ]),
  )
  .max(20)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length);

const listPrice = (tokens: number) => (tokens * 100) / defaultFoodPerYuan;
const tiers = (
  period: 'week' | 'month',
  days: number,
  label: string,
  counts: number[],
): BillingProduct[] =>
  counts.map((tokens) => ({
    id: `${period}-${tokens}`,
    name: `${label} · ${tokens >= 1000 ? `${tokens / 1000}K` : tokens} 猫粮`,
    kind: 'plan',
    priceFen: listPrice(tokens),
    tokens,
    days,
  }));
const defaultProducts = [
  ...tiers('week', 7, '周套餐', [100, 1000, 50_000]),
  ...tiers('month', 30, '月套餐', [1000, 50_000, 500_000]),
];
const firstDiscount: BillingDiscount = { kind: 'first', name: '首充', payPercent: 50 };

export interface BillingOptions {
  freeMonthlyTokens?: number;
  products?: BillingProduct[];
  payment?: WechatPay;
  refunds?: Pick<WechatPay, 'requestFullRefund' | 'queryFullRefund'>;
  clock?: () => number;
  testAccounts?: string[];
}

export function billingCatalog(env: NodeJS.ProcessEnv, payment?: WechatPay): BillingOptions {
  const raw = env.LIGHTMAO_BILLING_FREE_MONTHLY_TOKENS;
  if (raw && !/^\d{1,11}$/.test(raw)) throw Error('Invalid LIGHTMAO_BILLING_FREE_MONTHLY_TOKENS');
  const freeMonthlyTokens = raw ? Number(raw) : undefined;
  if (freeMonthlyTokens !== undefined && freeMonthlyTokens > 10_000_000_000)
    throw Error('Invalid LIGHTMAO_BILLING_FREE_MONTHLY_TOKENS');
  let products: BillingProduct[];
  try {
    products = env.LIGHTMAO_BILLING_PRODUCTS
      ? productsSchema.parse(JSON.parse(env.LIGHTMAO_BILLING_PRODUCTS))
      : defaultProducts;
    if (products.some((p) => p.priceFen !== listPrice(p.tokens))) throw Error();
  } catch {
    throw Error('Invalid LIGHTMAO_BILLING_PRODUCTS');
  }
  if (payment && (!products.length || freeMonthlyTokens === undefined))
    throw Error('WeChat Pay requires a product catalog and an explicit free monthly quota');
  const testAccounts = (env.LIGHTMAO_BILLING_TEST_ACCOUNT_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!z.array(z.uuid()).max(50).safeParse(testAccounts).success)
    throw Error('Invalid LIGHTMAO_BILLING_TEST_ACCOUNT_IDS');
  return { freeMonthlyTokens, products, payment, testAccounts };
}

interface StoredOrder extends BillingOrder {
  userId: string;
  appId: string;
  merchantId: string;
  lastQueryAt?: number;
  refunded?: true;
  refund?: BillingRefund & { providerId?: string };
}
// Old grants contain whole food. New balances retain their exact fixed-point
// residual; the numeric projection keeps existing clients compatible.
const unitsOf = (n: number, exact?: string) =>
  exact === undefined ? BigInt(n) * scale : BigInt(exact);
interface Grant extends TokenPlan {
  remainingUnits?: string;
  id: string;
  kind: BillingProduct['kind'];
  tokens: number;
  remaining: number;
  startsAt: string;
  source?: 'test';
}
const orderKind = 'billing-order';
const grantKind = 'billing-grant';
const campaignKind = 'billing-campaign';
const testGrantId = (owner: string) => `${owner}:test-credit-v1`;
const testGrantTokens = 100_000;
const demoGrantTokens = 1_000_000;
const fail = (statusCode: number, message: string, code?: string): never => {
  throw Object.assign(new Error(message), { statusCode, code });
};
const publicRefund = ({ providerId: _, ...refund }: NonNullable<StoredOrder['refund']>) => refund;
const publicOrder = (order: StoredOrder, showCode = false): BillingOrder => ({
  id: order.id,
  product: order.product,
  status: order.status,
  createdAt: order.createdAt,
  expiresAt: order.expiresAt,
  paidAt: order.paidAt,
  transactionId: order.transactionId,
  pricing: order.pricing,
  ...(order.refund && { refund: publicRefund(order.refund) }),
  ...(showCode && order.status === 'pending' && { codeUrl: order.codeUrl }),
});
const publicPlan = ({ name, tokens, remaining, startsAt, endsAt }: TokenPlan): TokenPlan => ({
  name,
  tokens,
  remaining,
  startsAt,
  endsAt,
});

export class BillingService {
  readonly prices: PriceCatalog;
  storage?: StorageBilling;
  enableStorage() {
    this.storage = new StorageBilling(
      this.store,
      this.clock,
      (owner) => this.metered(owner),
      () => this.prices.read().foodPerYuan,
      (owner, at, units) => this.debit(owner, at, units),
    );
    this.storage.initialize();
    return this.storage;
  }
  readonly payment?: WechatPay;
  private readonly refunds?: BillingOptions['refunds'];
  private readonly clock: () => number;
  private readonly freeMonthlyTokens?: number;
  private readonly products: BillingProduct[];
  private readonly creating = new Map<string, Promise<BillingOrder>>();
  private readonly closing = new Map<string, Promise<BillingOrder>>();

  constructor(
    private readonly store: Store,
    options: BillingOptions = {},
  ) {
    this.payment = options.payment;
    this.refunds = options.refunds;
    this.clock = options.clock || Date.now;
    this.prices = new PriceCatalog(store, this.clock);
    this.freeMonthlyTokens = options.freeMonthlyTokens;
    this.products = productsSchema.parse(options.products ?? defaultProducts);
    for (const id of options.testAccounts ?? []) {
      if (store.get('user', id, 'system')) this.grantTestCredit(id);
    }
  }

  metered(owner: string) {
    return (
      this.freeMonthlyTokens !== undefined ||
      !!this.store.get<Grant>(grantKind, testGrantId(owner), owner)
    );
  }

  grantTestCredit(owner: string, account: 'test' | 'demo' = 'test') {
    const id = testGrantId(owner);
    const tokens = account === 'demo' ? demoGrantTokens : testGrantTokens;
    this.transaction(() => {
      const grant = this.store.get<Grant>(grantKind, id, owner);
      if (grant) {
        // Upgrade a legacy demo grant once, preserving prior consumption.
        if (account === 'demo' && grant.source === 'test' && grant.tokens === testGrantTokens) {
          this.store.put<Grant>(grantKind, owner, {
            ...grant,
            tokens,
            remaining: grant.remaining + (tokens - grant.tokens),
            remainingUnits: String(
              unitsOf(grant.remaining, grant.remainingUnits) +
                BigInt(tokens - grant.tokens) * scale,
            ),
          });
        }
        return;
      }
      this.store.put<Grant>(grantKind, owner, {
        id,
        source: 'test',
        kind: 'recharge',
        name: '测试赠送猫粮',
        tokens,
        remaining: tokens,
        startsAt: new Date(this.clock()).toISOString(),
      });
      this.storage?.sync(owner);
    });
  }

  private transaction<T>(work: () => T): T {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.store.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.store.db.exec('ROLLBACK');
      throw error;
    }
  }

  private ledger(owner: string, at: number) {
    const date = new Date(at).toISOString();
    const all = this.store.list<Grant>(grantKind, owner);
    const paidPlan = all.find(
      (grant) =>
        grant.kind === 'plan' && grant.startsAt <= date && !!grant.endsAt && grant.endsAt > date,
    );
    const month = monthWindow(at);
    const freeId = `${owner}:${month.start}`;
    const monthRecord = this.store.get<{ used: number; usedUnits?: string }>(
      'billing-month',
      freeId,
      owner,
    );
    const spent = unitsOf(monthRecord?.used ?? 0, monthRecord?.usedUnits);
    const testAccount = all.some((grant) => grant.source === 'test');
    const freeTokens = testAccount ? 0 : (this.freeMonthlyTokens ?? null);
    const current: TokenPlan = paidPlan || {
      name: testAccount
        ? '测试账号'
        : this.freeMonthlyTokens !== undefined
          ? '免费套餐'
          : '基础服务',
      tokens: freeTokens,
      remaining:
        freeTokens === null ? null : Math.max(0, amount(BigInt(freeTokens) * scale - spent)),
      ...(!testAccount && this.freeMonthlyTokens !== undefined && { endsAt: month.renewsAt }),
    };
    const credits = all.filter(
      (grant) => grant.kind === 'recharge' && grant.remaining > 0 && grant.startsAt <= date,
    );
    const testTokens = credits.reduce(
      (sum, grant) => sum + (grant.source === 'test' ? grant.remaining : 0),
      0,
    );
    const rechargeTokens = credits.reduce(
      (sum, grant) => sum + (grant.source === 'test' ? 0 : grant.remaining),
      0,
    );
    const remainingTokens =
      current.remaining === null ? null : current.remaining + rechargeTokens + testTokens;
    return {
      date,
      current,
      all,
      paidPlan,
      freeId,
      spent,
      credits,
      rechargeTokens,
      testTokens,
      remainingTokens,
    };
  }

  overview(owner: string): BillingOverview {
    this.storage?.settle(owner);
    const now = this.clock();
    const { all, date, current, credits, rechargeTokens, testTokens, remainingTokens } =
      this.ledger(owner, now);
    const firstPurchaseAvailable = !this.hasPaid(owner);
    const firstOrder = firstPurchaseAvailable ? this.firstPending(owner) : undefined;
    const campaigns = this.activeCampaigns(now);
    const pricing = this.prices.read();
    const orders = this.store.db
      .prepare(
        `
      SELECT data FROM records WHERE kind='billing-order' AND owner=? ORDER BY rowid DESC LIMIT 12
    `,
      )
      .all(owner) as { data: string }[];
    return {
      wechatEnabled: !!this.payment,
      foodPerYuan: pricing.foodPerYuan,
      priceRevision: pricing.revision,
      products: this.products.map((product) =>
        this.offer(this.reprice(product, pricing.foodPerYuan), firstPurchaseAvailable, campaigns),
      ),
      current: publicPlan(current),
      next: all
        .filter((item) => item.kind === 'plan' && item.startsAt > date)
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
        .map(publicPlan),
      rechargeTokens,
      testTokens,
      firstPurchaseAvailable,
      ...(firstOrder && { firstOrder: publicOrder(firstOrder) }),
      activeFoodTotal:
        current.tokens === null
          ? null
          : current.tokens + credits.reduce((sum, grant) => sum + grant.tokens, 0),
      remainingTokens,
      orders: orders.map(({ data }) => publicOrder(JSON.parse(data))),
    };
  }

  assertQuota(owner: string) {
    if (!this.metered(owner)) return;
    this.storage?.settle(owner);
    if (this.ledger(owner, this.clock()).remainingTokens === 0)
      fail(402, '猫粮已用完，请前往设置购买套餐。', 'TOKEN_QUOTA_EXHAUSTED');
  }

  private reprice(product: BillingProduct, rate: number) {
    if (rate === defaultFoodPerYuan) return product;
    const fen = (product.tokens * 100) / rate;
    if (!Number.isSafeInteger(fen) || fen < 1 || fen > 2500000)
      return fail(
        400,
        '兑换比例无法将套餐 ' + product.name + ' 精确换算为有效的人民币分，请调整比例。',
      );
    return { ...product, priceFen: fen };
  }

  publishPrices(raw: unknown, actor: string) {
    const input = publishInput.parse(raw);
    for (const product of this.products) this.reprice(product, input.book.foodPerYuan);
    this.storage?.settleAll();
    return this.transaction(() => this.prices.publish(input, actor));
  }

  // Pin the revision before submitting to the provider, including async jobs.
  begin(owner: string, model: string) {
    this.assertQuota(owner);
    const book = this.prices.read();
    if (this.payment && this.metered(owner) && !book.models.some((row) => row.model === model))
      return fail(503, '当前模型尚未配置人民币价格，请联系管理员。', 'MODEL_PRICE_MISSING');
    return book.revision;
  }

  private debit(owner: string, at: number, units: bigint) {
    if (!units) return 0n;
    const { current, paidPlan, freeId, spent, credits } = this.ledger(owner, at);
    let left = units;
    const take = (available: bigint) => {
      const n = available > left ? left : available > 0n ? available : 0n;
      left -= n;
      return n;
    };
    const debit = (grant: Grant) => {
      const balance = unitsOf(grant.remaining, grant.remainingUnits);
      const remaining = balance - take(balance);
      this.store.put<Grant>(grantKind, owner, {
        ...grant,
        remaining: amount(remaining),
        remainingUnits: String(remaining),
      });
    };
    if (paidPlan) debit(paidPlan);
    else if (current.tokens) {
      const used = spent + take(BigInt(current.tokens) * scale - spent);
      this.store.put('billing-month', owner, {
        id: freeId,
        used: amount(used),
        usedUnits: String(used),
      });
    }
    for (const grant of credits) {
      if (!left) break;
      debit(grant);
    }
    return units - left;
  }

  /** Persist the provider receipt, immutable price reference and debit atomically. */
  recordUsage(usage: Usage) {
    this.transaction(() => {
      const saved = this.store.get<Usage>('usage', usage.id, 'system');
      if (
        !saved ||
        saved.userId !== usage.userId ||
        saved.model !== usage.model ||
        saved.capability !== usage.capability ||
        saved.charge ||
        !(
          ['running', 'submitted'].includes(saved.status) ||
          (saved.priceRevision &&
            saved.capability === 'image' &&
            usage.layered &&
            ['completed', 'interrupted'].includes(saved.status))
        )
      )
        return;
      const owner = saved.userId;
      const book = this.prices.read(saved.priceRevision);
      const { charge, units } = quote(book, book.revision, { ...usage, at: saved.at });
      if (units > 0n && this.metered(owner) && Number.isFinite(Date.parse(saved.at))) {
        charge.deducted = amount(this.debit(owner, Date.parse(saved.at), units));
      }
      this.store.put('usage', 'system', {
        ...usage,
        at: saved.at,
        priceRevision: book.revision,
        charge,
      });
    });
  }

  private order(id: string, owner?: string) {
    return this.store.get<StoredOrder>(orderKind, id, owner) || fail(404, '充值订单不存在');
  }

  private hasPaid(owner: string) {
    return !!this.store.db
      .prepare(
        `
      SELECT 1 FROM records WHERE kind='billing-order' AND owner=?
        AND (json_extract(data,'$.status')='paid' OR json_extract(data,'$.refunded')=1) LIMIT 1
    `,
      )
      .get(owner);
  }

  private firstPending(owner: string): StoredOrder | undefined {
    // Include orders created before first-purchase pricing was enabled.
    const row = this.store.db
      .prepare(
        `
      SELECT data FROM records WHERE kind='billing-order' AND owner=?
        AND json_extract(data,'$.status')='pending' ORDER BY rowid DESC LIMIT 1
    `,
      )
      .get(owner) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }

  listCampaigns() {
    return this.store.list<BillingCampaign>(campaignKind, 'system').reverse();
  }

  private activeCampaigns(now: number) {
    const stamp = new Date(now).toISOString();
    return this.listCampaigns().filter(
      (c) => !c.disabledAt && c.startsAt <= stamp && stamp < c.endsAt,
    );
  }

  private offer(
    product: BillingProduct,
    isFirst: boolean,
    campaigns: BillingCampaign[],
  ): BillingOffer {
    const scope =
      product.kind !== 'plan'
        ? undefined
        : product.days === 7
          ? 'week'
          : product.days === 30
            ? 'month'
            : undefined;
    let discount = isFirst ? firstDiscount : undefined;
    for (const campaign of campaigns) {
      if (
        (campaign.scope === 'all' || campaign.scope === scope) &&
        (!discount || campaign.payPercent < discount.payPercent)
      )
        discount = {
          kind: 'campaign',
          name: campaign.name,
          payPercent: campaign.payPercent,
          campaignId: campaign.id,
        };
    }
    const payableFen = discount
      ? Math.max(1, Math.floor((product.priceFen * discount.payPercent + 50) / 100))
      : product.priceFen;
    return { ...product, payableFen, ...(discount && { discount }) };
  }

  createCampaign(input: BillingCampaignInput, admin: string) {
    const now = this.clock();
    if (Date.parse(input.endsAt) <= now) fail(400, '活动结束时间必须在未来');
    const campaign: BillingCampaign = {
      ...input,
      id: randomBytes(16).toString('hex'),
      startsAt: new Date(input.startsAt).toISOString(),
      endsAt: new Date(input.endsAt).toISOString(),
    };
    return this.transaction(() => {
      this.store.put(campaignKind, 'system', campaign);
      this.store.put('audit', 'system', {
        id: `billing-campaign:${campaign.id}:create`,
        actor: admin,
        action: 'billing.campaign.created',
        detail: `${campaign.name} · ${campaign.payPercent}%`,
        at: new Date(now).toISOString(),
      });
      return campaign;
    });
  }

  disableCampaign(id: string, admin: string) {
    return this.transaction(() => {
      const campaign =
        this.store.get<BillingCampaign>(campaignKind, id, 'system') || fail(404, '折扣活动不存在');
      if (campaign.disabledAt) return campaign;
      const disabledAt = new Date(this.clock()).toISOString();
      this.store.put('audit', 'system', {
        id: `billing-campaign:${id}:disable`,
        actor: admin,
        action: 'billing.campaign.disabled',
        detail: campaign.name,
        at: disabledAt,
      });
      return this.store.put(campaignKind, 'system', { ...campaign, disabledAt });
    });
  }

  detail(owner: string, id: string): BillingOrder {
    const order = this.order(id, owner);
    return publicOrder(order, Date.parse(order.expiresAt) > this.clock());
  }

  create(owner: string, productKey: string, expectedFen?: number): Promise<BillingOrder> {
    const payment = this.payment || fail(503, '当前服务未开通微信支付');
    const listed = this.products.find((item) => item.id === productKey) || fail(404, '套餐已下架');
    const now = this.clock();
    const order = this.transaction(() => {
      const product = this.reprice(listed, this.prices.read().foodPerYuan);
      const isFirst = !this.hasPaid(owner);
      const first = isFirst ? this.firstPending(owner) : undefined;
      if (
        first &&
        (first.product.id !== productKey ||
          Date.parse(first.expiresAt) - now < 65_000 ||
          first.merchantId !== payment.options.merchantId ||
          first.appId !== payment.options.appId)
      )
        return fail(409, '请先继续支付、核对或取消已有的首充订单。', 'BILLING_FIRST_PENDING');
      const existing =
        first ||
        (this.store.db
          .prepare(
            `
      SELECT data FROM records WHERE kind='billing-order' AND owner=?
        AND json_extract(data,'$.status')='pending'
        AND json_extract(data,'$.product.id')=?
        AND json_extract(data,'$.expiresAt')>?
        AND json_extract(data,'$.merchantId')=? AND json_extract(data,'$.appId')=?
      ORDER BY rowid DESC LIMIT 1
    `,
          )
          .get(
            owner,
            productKey,
            new Date(now).toISOString(),
            payment.options.merchantId,
            payment.options.appId,
          ) as { data: string } | undefined);
      const pending: StoredOrder | undefined =
        existing && ('data' in existing ? JSON.parse(existing.data) : existing);
      const offer = this.offer(product, isFirst, this.activeCampaigns(now));
      if (
        expectedFen !== undefined &&
        expectedFen !== (pending?.product.priceFen ?? offer.payableFen)
      )
        return fail(
          409,
          pending
            ? '已有订单价格与当前报价不同，请到订单记录继续支付或取消。'
            : '价格已更新，请查看最新价格后重试。',
          'BILLING_PRICE_CHANGED',
        );
      if (pending) return pending;
      const recent = this.store.db
        .prepare(
          `
        SELECT count(*) AS n FROM records WHERE kind='billing-order' AND owner=?
          AND json_extract(data,'$.createdAt')>=?
      `,
        )
        .get(owner, new Date(now - 600_000).toISOString()) as { n: number };
      if (recent.n >= 8) fail(429, '下单次数过多，请稍后重试');
      return this.store.put<StoredOrder>(orderKind, owner, {
        id: randomBytes(16).toString('hex'),
        userId: owner,
        appId: payment.options.appId,
        merchantId: payment.options.merchantId,
        product: { ...product, priceFen: offer.payableFen },
        ...(offer.discount && {
          pricing: { listPriceFen: product.priceFen, discount: offer.discount },
        }),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(Math.floor(now / 1000) * 1000 + 900_000).toISOString(),
        status: 'pending',
      });
    });
    if (this.closing.has(order.id)) fail(409, '订单正在取消，请稍后重试');
    if (order.codeUrl || Date.parse(order.expiresAt) - now < 65_000)
      return Promise.resolve(publicOrder(order, true));
    const active = this.creating.get(order.id);
    if (active) return active;
    const promise = payment
      .prepay({
        id: order.id,
        name: order.product.name,
        priceFen: order.product.priceFen,
        expiresAt: order.expiresAt,
      })
      .then((codeUrl) => {
        const current = this.order(order.id, owner);
        return publicOrder(
          current.status === 'pending'
            ? this.store.put(orderKind, owner, { ...current, codeUrl })
            : current,
          true,
        );
      })
      .catch(() => {
        // A timeout can mean WeChat accepted the order. Keep this order ID for retry/query.
        return publicOrder(this.order(order.id, owner));
      })
      .finally(() => this.creating.delete(order.id));
    this.creating.set(order.id, promise);
    return promise;
  }

  accept(trade: WechatTrade) {
    if (
      trade.trade_state !== 'SUCCESS' ||
      trade.trade_type !== 'NATIVE' ||
      !trade.transaction_id ||
      !trade.success_time ||
      trade.amount?.currency !== 'CNY'
    )
      return fail(400, '微信支付交易状态无效');
    const tx = trade.transaction_id;
    const paidAt = new Date(trade.success_time).toISOString();
    this.transaction(() => {
      const order = this.order(trade.out_trade_no);
      if (
        order.merchantId !== trade.mchid ||
        order.appId !== trade.appid ||
        order.product.priceFen !== trade.amount!.total
      )
        return fail(400, '微信支付订单信息不匹配');
      if (order.status === 'paid') {
        if (order.transactionId !== tx) fail(409, '订单已绑定其他支付号');
        return;
      }
      if (order.status === 'closed') fail(409, '微信已关闭此订单');
      if (this.store.get('billing-payment', tx)) fail(409, '支付号已绑定其他订单');
      const now = this.clock();
      const owner = order.userId;
      const { all } = this.ledger(owner, now);
      const lastEnd = all.reduce(
        (latest, grant) => Math.max(latest, grant.endsAt ? Date.parse(grant.endsAt) : 0),
        now,
      );
      const start = order.product.kind === 'plan' ? lastEnd : now;
      this.store.put<Grant>(grantKind, owner, {
        id: order.id,
        name: order.product.name,
        kind: order.product.kind,
        tokens: order.product.tokens,
        remaining: order.product.tokens,
        startsAt: new Date(start).toISOString(),
        ...(order.product.kind === 'plan' && {
          endsAt: new Date(start + order.product.days! * dayMs).toISOString(),
        }),
      });
      this.store.put('billing-payment', owner, { id: tx, orderId: order.id, paidAt });
      this.store.put<StoredOrder>(orderKind, owner, {
        ...order,
        status: 'paid',
        paidAt,
        transactionId: tx,
        codeUrl: undefined,
      });
      this.store.put('audit', 'system', {
        id: `billing:${order.id}`,
        actor: owner,
        action: 'billing.payment.confirmed',
        detail: `${order.id} · ${order.product.priceFen} 分`,
        at: new Date(now).toISOString(),
      });
    });
  }

  async reconcile(id: string, owner?: string) {
    const order = this.order(id, owner);
    if (order.status !== 'pending') return publicOrder(order);
    const payment = this.payment || fail(503, '当前服务未开通微信支付');
    if (order.appId !== payment.options.appId || order.merchantId !== payment.options.merchantId)
      fail(409, '此订单需要原商户核对');
    const now = this.clock();
    if (order.lastQueryAt !== undefined && now - order.lastQueryAt < 6_000)
      return publicOrder(order, Date.parse(order.expiresAt) > now);
    this.store.put(orderKind, order.userId, { ...order, lastQueryAt: now });
    const trade = await payment
      .query(id)
      .catch(() => fail(502, '暂时无法向微信核对订单，请稍后重试；请勿重复付款'));
    if (trade) this.applyTrade(order, trade);
    return this.detail(order.userId, id);
  }

  private applyTrade(order: StoredOrder, trade: WechatTrade) {
    if (
      trade.out_trade_no !== order.id ||
      trade.mchid !== order.merchantId ||
      (trade.appid && trade.appid !== order.appId)
    )
      fail(502, '无法核对支付渠道返回的订单信息');
    if (trade.trade_state === 'SUCCESS') this.accept(trade);
    if (trade.trade_state === 'CLOSED' || trade.trade_state === 'REFUND')
      this.markClosed(order.id, trade.trade_state === 'REFUND');
  }

  private markClosed(id: string, refunded = false) {
    const current = this.order(id);
    if (current.status === 'pending')
      this.store.put<StoredOrder>(orderKind, current.userId, {
        ...current,
        status: 'closed',
        codeUrl: undefined,
        ...(refunded && { refunded: true }),
      });
  }

  cancel(owner: string, id: string): Promise<BillingOrder> {
    const order = this.order(id, owner);
    if (order.status !== 'pending') return Promise.resolve(publicOrder(order));
    const active = this.closing.get(id);
    if (active) return active;
    if (this.creating.has(id)) fail(409, '订单正在准备付款码，请稍后取消');
    const payment = this.payment || fail(503, '当前服务未开通微信支付');
    if (order.appId !== payment.options.appId || order.merchantId !== payment.options.merchantId)
      fail(409, '此订单需要原商户核对');
    const work = (async () => {
      if (
        await payment.close(id).then(
          () => true,
          () => false,
        )
      ) {
        this.markClosed(id);
      } else {
        const trade = await payment
          .query(id)
          .catch(() => fail(502, '微信暂未确认关单，请稍后重试'));
        if (trade) this.applyTrade(order, trade);
        else if (!order.codeUrl && this.clock() >= Date.parse(order.expiresAt)) this.markClosed(id);
        if (this.order(id, owner).status === 'pending')
          fail(409, '微信暂未确认关单，请稍后核对或重试');
      }
      return this.detail(owner, id);
    })().finally(() => this.closing.delete(id));
    this.closing.set(id, work);
    return work;
  }

  private refundAvailable(order: StoredOrder) {
    return !!(
      this.refunds &&
      this.payment &&
      order.status === 'paid' &&
      order.transactionId &&
      order.appId === this.payment.options.appId &&
      order.merchantId === this.payment.options.merchantId
    );
  }

  async requestRefund(id: string, mode: BillingRefundMode, actor: string) {
    const provider = this.refunds || fail(503, '当前服务未启用后台退款');
    const order = this.order(id);
    if (!this.refundAvailable(order)) fail(409, '此订单无法退款，请核对支付状态和原商户');
    const refund = this.transaction(() => {
      const current = this.order(id);
      if (current.refund) {
        if (current.refund.mode !== mode) fail(409, '此订单已选定其他退款方式');
        return current.refund;
      }
      const at = new Date(this.clock()).toISOString();
      const record: BillingRefund = {
        id: `refund_${id}`,
        mode,
        status: 'REQUESTED',
        amountFen: current.product.priceFen,
        requestedAt: at,
        updatedAt: at,
      };
      this.store.put<StoredOrder>(orderKind, current.userId, { ...current, refund: record });
      this.store.put('audit', 'system', {
        id: `billing:refund-request:${id}`,
        actor,
        action: 'billing.refund.requested',
        detail: `${id} · ${record.amountFen} 分 · ${mode}`,
        at,
      });
      return record;
    });
    if (refund.status !== 'REQUESTED') return refund;
    const result = await provider
      .requestFullRefund({
        orderId: id,
        refundId: refund.id,
        totalFen: refund.amountFen,
      })
      .catch(() => fail(502, '暂未确认退款申请，可核对退款或按原方式重试'));
    return this.recordRefund(id, result, actor);
  }

  async reconcileRefund(id: string, actor: string) {
    const provider = this.refunds || fail(503, '当前服务未启用后台退款');
    const order = this.order(id);
    const refund = order.refund || fail(404, '此订单尚未申请退款');
    if (!this.refundAvailable(order)) fail(409, '此订单需要原商户核对退款');
    if (refund.status === 'SUCCESS' || refund.status === 'CLOSED') return refund;
    const result = await provider
      .queryFullRefund({
        orderId: id,
        refundId: refund.id,
        totalFen: refund.amountFen,
      })
      .catch(() => fail(502, '暂未取得退款结果，请稍后核对'));
    return this.recordRefund(id, result, actor);
  }

  private recordRefund(
    id: string,
    result: Awaited<ReturnType<WechatPay['queryFullRefund']>>,
    actor: string,
  ) {
    return this.transaction(() => {
      const order = this.order(id);
      const refund = order.refund || fail(404, '此订单尚未申请退款');
      if (
        result.out_trade_no !== id ||
        result.out_refund_no !== refund.id ||
        result.amount.total !== refund.amountFen ||
        result.amount.refund !== refund.amountFen ||
        result.amount.currency !== 'CNY' ||
        (refund.providerId && result.refund_id !== refund.providerId)
      )
        fail(502, '退款结果与原订单不一致');
      if (
        refund.status === 'SUCCESS' ||
        refund.status === 'CLOSED' ||
        refund.status === result.status ||
        (refund.status === 'ABNORMAL' && result.status === 'PROCESSING')
      )
        return refund;

      const updatedAt = new Date(this.clock()).toISOString();
      const updated = { ...refund, status: result.status, providerId: result.refund_id, updatedAt };
      if (result.status === 'SUCCESS') {
        updated.refundedAt = updatedAt;
        updated.reclaimedTokens = 0;
        if (refund.mode === 'reclaim') {
          const grant = this.store.get<Grant>(grantKind, id, order.userId);
          if (grant && grant.remaining > 0 && (!grant.endsAt || grant.endsAt > updatedAt)) {
            this.store.put<Grant>(grantKind, order.userId, {
              ...grant,
              remaining: 0,
              remainingUnits: '0',
            });
            updated.reclaimedTokens = grant.remaining;
          }
        }
        this.store.put('audit', 'system', {
          id: `billing:refund-success:${id}`,
          actor,
          action: 'billing.refund.confirmed',
          detail: `${id} · ${refund.amountFen} 分 · 扣回 ${updated.reclaimedTokens} 猫粮`,
          at: updatedAt,
        });
      }
      this.store.put<StoredOrder>(orderKind, order.userId, { ...order, refund: updated });
      return updated;
    });
  }

  adminOrders(limit: number, before?: number): AdminPage<AdminBillingOrder> {
    const rows = this.store.db
      .prepare(
        `
      SELECT rowid, data FROM records WHERE kind='billing-order' AND rowid<? ORDER BY rowid DESC LIMIT ?
    `,
      )
      .all(before ?? Number.MAX_SAFE_INTEGER, limit + 1) as { rowid: number; data: string }[];
    const { total } = this.store.db
      .prepare(
        `
      SELECT count(*) AS total FROM records WHERE kind='billing-order'
    `,
      )
      .get() as { total: number };
    const items: AdminBillingOrder[] = rows.slice(0, limit).map(({ data }) => {
      const order: StoredOrder = JSON.parse(data);
      const user = this.store.get<User>('user', order.userId, 'system');
      return {
        ...publicOrder(order),
        userId: order.userId,
        userName: user?.name,
        userEmail: user?.email,
        refundAvailable: this.refundAvailable(order),
      };
    });
    return {
      items,
      total,
      nextCursor: rows.length > limit ? String(rows[limit - 1].rowid) : undefined,
    };
  }
}

export function registerBillingRoutes(
  app: FastifyInstance,
  billing: BillingService,
  actor: (req: FastifyRequest) => User,
) {
  app.get('/api/account/billing', async (req) => billing.overview(actor(req).id));
  app.post('/api/account/billing/orders', async (req, reply) => {
    const { productId: product, expectedFen } = z
      .object({
        productId,
        expectedFen: amountFen.optional(),
      })
      .strict()
      .parse(req.body);
    return reply.code(201).send(await billing.create(actor(req).id, product, expectedFen));
  });
  app.get<{ Params: { id: string } }>('/api/account/billing/orders/:id', async (req) =>
    billing.detail(actor(req).id, orderId.parse(req.params.id)),
  );
  app.post<{ Params: { id: string } }>('/api/account/billing/orders/:id/reconcile', async (req) =>
    billing.reconcile(orderId.parse(req.params.id), actor(req).id),
  );
  app.post<{ Params: { id: string } }>('/api/account/billing/orders/:id/cancel', async (req) =>
    billing.cancel(actor(req).id, orderId.parse(req.params.id)),
  );
  app.get('/api/admin/billing/prices', async () => billing.prices.history());
  app.get<{ Params: { revision: string } }>('/api/admin/billing/prices/:revision', async (req) =>
    billing.prices.read(z.coerce.number().int().positive().parse(req.params.revision)),
  );
  app.post('/api/admin/billing/prices', async (req, reply) =>
    reply.code(201).send(billing.publishPrices(req.body, actor(req).id)),
  );
  app.post('/api/admin/billing/prices/preview', async (req) =>
    billing.prices.preview(bookInput.parse(req.body)),
  );
  app.get('/api/admin/billing/campaigns', async () => billing.listCampaigns());
  app.post('/api/admin/billing/campaigns', async (req, reply) =>
    reply.code(201).send(billing.createCampaign(campaignInput.parse(req.body), actor(req).id)),
  );
  app.post<{ Params: { id: string } }>('/api/admin/billing/campaigns/:id/disable', async (req) =>
    billing.disableCampaign(orderId.parse(req.params.id), actor(req).id),
  );
  app.get('/api/admin/billing/orders', async (req) => {
    const { cursor, limit } = z
      .object({
        cursor: z.coerce.number().int().positive().safe().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(req.query);
    return billing.adminOrders(limit, cursor);
  });
  app.post<{ Params: { id: string } }>('/api/admin/billing/orders/:id/reconcile', async (req) => {
    const { codeUrl: _, ...order } = await billing.reconcile(orderId.parse(req.params.id));
    return order;
  });
  app.post<{ Params: { id: string } }>('/api/admin/billing/orders/:id/refund', async (req) => {
    const { mode } = z
      .object({ mode: z.enum(billingRefundModes) })
      .strict()
      .parse(req.body);
    return billing.requestRefund(orderId.parse(req.params.id), mode, actor(req).id);
  });
  app.post<{ Params: { id: string } }>(
    '/api/admin/billing/orders/:id/refund/reconcile',
    async (req) => billing.reconcileRefund(orderId.parse(req.params.id), actor(req).id),
  );
  app.register(async (hook) => {
    hook.removeContentTypeParser('application/json');
    hook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) =>
      done(null, body),
    );
    hook.post(wechatNotifyPath, { bodyLimit: 65_536 }, async (req, reply) => {
      const payment = billing.payment;
      if (!payment) return reply.code(503).send({ code: 'FAIL', message: '支付未开通' });
      const headers = new Headers();
      for (const key of [
        'wechatpay-serial',
        'wechatpay-signature',
        'wechatpay-timestamp',
        'wechatpay-nonce',
      ]) {
        const value = req.headers[key];
        if (typeof value === 'string') headers.set(key, value);
      }
      let trade: WechatTrade;
      try {
        if (!Buffer.isBuffer(req.body)) throw Error();
        trade = payment.notification(headers, req.body);
      } catch {
        return reply.code(401).send({ code: 'FAIL', message: '通知未通过校验' });
      }
      try {
        billing.accept(trade);
      } catch (error) {
        const code = (error as { statusCode?: number }).statusCode ?? 500;
        return reply.code(code).send({ code: 'FAIL', message: '未能确认订单' });
      }
      return reply.code(204).send();
    });
  });
}
