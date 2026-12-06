import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleHelp, CreditCard, PackagePlus, ScanLine, Wallet } from 'lucide-react';
import qrcode from 'qrcode-generator';
import {
  catFoodUnitPriceFen,
  type BillingOffer,
  type BillingOrder,
  type BillingOverview,
} from '../../../../packages/shared/account';
import { api, ApiError, post } from '../api';
import { formatTime, Modal, Spinner, Status } from '../components/UI';
import {
  AccountLoad,
  discountRate,
  money,
  number,
  orderStatus,
  PlanBalance,
  refundModeLabels,
  refundStatus,
  useAccountResource,
} from './account-view';

const ordersPath = '/api/account/billing/orders';

function PaymentCode({ code }: { code: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const qr = qrcode(0, 'M');
    qr.addData(code);
    qr.make();
    const size = qr.getModuleCount();
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!element || !context) return;
    const scale = Math.max(4, Math.floor(220 / (size + 8)));
    const pixels = scale * (size + 8);
    element.width = element.height = pixels;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, pixels, pixels);
    context.fillStyle = '#111';
    for (let row = 0; row < size; row++)
      for (let col = 0; col < size; col++)
        if (qr.isDark(row, col))
          context.fillRect((col + 4) * scale, (row + 4) * scale, scale, scale);
  }, [code]);
  return <canvas className="billing-qr" ref={canvas} role="img" aria-label="微信支付二维码" />;
}

function Checkout({
  initial,
  close,
  updated,
}: {
  initial: BillingOrder;
  close: () => void;
  updated: () => void;
}) {
  const [order, setOrder] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const expires = Date.parse(order.expiresAt);
  const expired = now >= expires;
  const path = `${ordersPath}/${order.id}`;
  const pending = order.status === 'pending';
  const refund = order.refund;

  useEffect(() => {
    if (!pending || expired || busy) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      setNow(Date.now());
      try {
        if (!document.hidden) {
          const fresh = await api<BillingOrder>(path, {
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(6000)]),
          });
          if (!stop.signal.aborted) {
            setOrder(fresh);
            if (fresh.status !== 'pending') {
              updated();
              return;
            }
          }
        }
      } catch {
        // The payment is still pending; the user can also ask WeChat to check it.
      }
      if (!stop.signal.aborted) timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 3000);
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [busy, expired, path, pending, updated]);

  async function check(operation: 'retry' | 'reconcile' | 'cancel') {
    setBusy(true);
    setError('');
    try {
      const fresh =
        operation === 'retry'
          ? await post<BillingOrder>(ordersPath, {
              productId: order.product.id,
              expectedFen: order.product.priceFen,
            })
          : await post<BillingOrder>(`${path}/${operation}`);
      setOrder(fresh);
      setNow(Date.now());
      if (fresh.status !== 'pending' || fresh.id !== order.id) updated();
      if (operation === 'retry' && !fresh.codeUrl && fresh.status === 'pending')
        setError('暂时无法取得付款码，请稍后重试。');
      if (operation === 'reconcile' && fresh.status === 'pending')
        setError('微信暂未确认付款。如已付款，请稍后再次查询。');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={refund ? '订单详情' : '微信支付'}
      description={order.product.name}
      onClose={close}
    >
      <div className="billing-checkout">
        <strong className="billing-price">{money(order.product.priceFen)}</strong>
        {order.pricing && (
          <small>
            原价 <del>{money(order.pricing.listPriceFen)}</del> · {order.pricing.discount.name}{' '}
            {discountRate(order.pricing.discount.payPercent)}
          </small>
        )}
        {pending && !expired && order.codeUrl ? (
          <>
            <PaymentCode code={order.codeUrl} />
            <p>打开微信扫一扫。支付成功后，余额会自动更新。</p>
            <small>付款码有效至 {formatTime(order.expiresAt)}（北京时间）</small>
          </>
        ) : (
          <div className="billing-payment-state" role="status">
            {order.status === 'paid' ? <CheckCircle2 size={29} /> : <CircleHelp size={27} />}
            <strong>
              {refund
                ? refundStatus[refund.status]
                : order.status === 'paid'
                  ? order.product.kind === 'plan'
                    ? '支付成功 · 套餐已确认'
                    : '支付成功 · 额度已到账'
                  : order.status === 'closed'
                    ? '订单已关闭'
                    : expired
                      ? '付款码已过期'
                      : '暂时没有付款码'}
            </strong>
            {pending && <p>如果已经付款，请先核对订单状态。</p>}
            {refund && (
              <p>
                {refundModeLabels[refund.mode]} · {money(refund.amountFen)}
                {refund.reclaimedTokens !== undefined &&
                  ` · 扣回 ${number(refund.reclaimedTokens)} 猫粮`}
              </p>
            )}
            {!refund && order.status === 'paid' && order.product.kind === 'plan' && (
              <p>如有生效中的付费套餐，新套餐会在当前周期结束后生效。</p>
            )}
          </div>
        )}
        <small className="billing-order-id">订单号 {order.id}</small>
        {error && pending && (
          <p role="status" className="account-inline-error">
            {error}
          </p>
        )}
        <div className="billing-actions">
          {pending ? (
            <>
              {!expired && !order.codeUrl && (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void check('retry')}
                >
                  重新获取付款码
                </button>
              )}
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void check('cancel')}
              >
                取消订单
              </button>
              <button
                className="button primary"
                disabled={busy}
                onClick={() => void check('reconcile')}
              >
                {busy ? '正在核对…' : '核对支付状态'}
              </button>
            </>
          ) : (
            <button className="button primary" onClick={close}>
              完成
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}

export function BillingSettings({ version, view }: { version: number; view: 'plan' | 'orders' }) {
  const [revision, setRevision] = useState(0);
  const [checkout, setCheckout] = useState<BillingOrder>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  const close = useCallback(() => setCheckout(undefined), []);
  const result = useAccountResource<BillingOverview>('/api/account/billing', version + revision);
  const data = result?.data;

  async function openOrder(key: string, offer?: BillingOffer) {
    setBusy(key);
    setError('');
    try {
      const fresh = offer
        ? await post<BillingOrder>(ordersPath, {
            productId: key,
            expectedFen: offer.payableFen ?? offer.priceFen,
          })
        : await api<BillingOrder>(`${ordersPath}/${key}`);
      setCheckout(fresh);
      refresh();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) refresh();
    } finally {
      setBusy('');
    }
  }

  const groups = [
    {
      label: '周套餐',
      detail: '7 天有效',
      includes: (p: BillingOffer) => p.kind === 'plan' && p.days === 7,
    },
    {
      label: '月套餐',
      detail: '30 天有效',
      includes: (p: BillingOffer) => p.kind === 'plan' && p.days === 30,
    },
    {
      label: '其他额度',
      detail: '',
      includes: (p: BillingOffer) => p.kind !== 'plan' || (p.days !== 7 && p.days !== 30),
    },
  ];

  return (
    <>
      {!data ? (
        <AccountLoad error={result?.error} />
      ) : (
        <div className="account-content">
          <div className="account-card billing-hero">
            <div>
              <div className="account-kicker">
                <Wallet size={16} /> 当前套餐
              </div>
              <h3>{data.current.name}</h3>
              <PlanBalance
                remaining={data.current.remaining}
                total={data.current.tokens}
                end={data.current.endsAt}
              />
            </div>
            <div className="billing-balances">
              <div>
                <span>当前可用总额度</span>
                <strong>
                  {data.remainingTokens === null
                    ? '不限量'
                    : `${number(data.remainingTokens)} 猫粮`}
                </strong>
              </div>
              <div>
                <span>充值余额</span>
                <strong>{number(data.rechargeTokens)} 猫粮</strong>
              </div>
              {data.testTokens > 0 && (
                <div>
                  <span>测试赠送余额</span>
                  <strong>{number(data.testTokens)} 猫粮</strong>
                </div>
              )}
            </div>
          </div>
          {view === 'plan' && data.next.length > 0 && (
            <article className="account-card">
              <h3>待生效套餐</h3>
              <ul className="account-list">
                {data.next.map((plan) => (
                  <li key={plan.startsAt}>
                    <strong>{plan.name}</strong>
                    <span>
                      {formatTime(plan.startsAt!)} 生效 · {number(plan.tokens ?? 0)} 猫粮
                    </span>
                  </li>
                ))}
              </ul>
            </article>
          )}
          {view === 'plan' && (
            <article className="account-card">
              <div className="account-card-heading">
                <div>
                  <h3>购买猫粮</h3>
                  <p>1 猫粮 = {money(catFoodUnitPriceFen)}。优惠取最低价，实付金额按分四舍五入。</p>
                </div>
                <span className="billing-method">
                  <ScanLine size={15} /> 微信支付
                </span>
              </div>
              {!data.wechatEnabled && <p className="account-hint">当前服务未开通微信支付。</p>}
              {data.wechatEnabled && data.firstPurchaseAvailable && (
                <div className="billing-first-note">
                  <span>
                    {data.firstOrder
                      ? '有一笔首充订单待确认。可以继续支付，或取消后换购。'
                      : '首次充值 5 折 · 遇到更低的活动价时自动应用。'}
                  </span>
                  {data.firstOrder && (
                    <button
                      className="button secondary small-button"
                      onClick={() => void openOrder(data.firstOrder!.id)}
                      disabled={!!busy}
                    >
                      打开首充订单
                    </button>
                  )}
                </div>
              )}
              {groups.map(({ label, detail, includes }) => {
                const offers = data.products.filter(includes);
                if (!offers.length) return null;
                return (
                  <section className="billing-offer-group" key={label} aria-label={label}>
                    <h4>
                      {label} {detail && <small>{detail}</small>}
                    </h4>
                    {offers.map((product) => (
                      <div className="billing-product" key={product.id}>
                        <div className="account-icon">
                          {product.kind === 'plan' ? (
                            <CreditCard size={18} />
                          ) : (
                            <PackagePlus size={18} />
                          )}
                        </div>
                        <div>
                          <strong>
                            {detail ? `${number(product.tokens)} 猫粮` : product.name}
                          </strong>
                          <p>
                            {product.discount
                              ? `${product.discount.name} ${discountRate(product.discount.payPercent)}`
                              : detail
                                ? '标准价'
                                : `${number(product.tokens)} 猫粮 · ${product.kind === 'plan' ? `${product.days} 天有效` : '可长期使用'}`}
                          </p>
                        </div>
                        <div className="billing-offer-price">
                          <strong>{money(product.payableFen ?? product.priceFen)}</strong>
                          {product.discount && product.payableFen < product.priceFen && (
                            <del>{money(product.priceFen)}</del>
                          )}
                        </div>
                        <button
                          className="button secondary small-button"
                          aria-label={`购买${product.name}`}
                          disabled={!data.wechatEnabled || !!busy || !!data.firstOrder}
                          onClick={() => void openOrder(product.id, product)}
                        >
                          {busy === product.id ? <Spinner /> : '购买'}
                        </button>
                      </div>
                    ))}
                  </section>
                );
              })}
            </article>
          )}
          {view === 'orders' && (
            <article className="account-card">
              <div className="account-card-heading">
                <div>
                  <h3>我的订单</h3>
                  <p>查看最近 12 笔购买及退款记录。</p>
                </div>
              </div>
              {!data.orders.length && <p className="account-hint">还没有购买或充值记录。</p>}
              {data.orders.map((order) => (
                <div className="billing-history-row" key={order.id}>
                  <div>
                    <strong>{order.product.name}</strong>
                    <p>
                      {formatTime(order.createdAt)} · {money(order.product.priceFen)}
                    </p>
                    {order.refund?.status === 'SUCCESS' && (
                      <p>
                        退款 {money(order.refund.amountFen)}
                        {order.refund.reclaimedTokens !== undefined &&
                          ` · 扣回 ${number(order.refund.reclaimedTokens)} 猫粮`}
                      </p>
                    )}
                  </div>
                  <Status
                    tone={
                      order.refund && order.refund.status !== 'SUCCESS'
                        ? 'orange'
                        : order.status === 'paid'
                          ? 'green'
                          : order.status === 'pending'
                            ? 'orange'
                            : 'neutral'
                    }
                  >
                    {order.refund ? refundStatus[order.refund.status] : orderStatus[order.status]}
                  </Status>
                  <button
                    className="button secondary small-button"
                    disabled={!!busy}
                    onClick={() => void openOrder(order.id)}
                  >
                    {order.status === 'pending' ? '查看支付' : '订单详情'}
                  </button>
                </div>
              ))}
            </article>
          )}
          {error && (
            <p className="account-inline-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
      {checkout && (
        <Checkout key={checkout.id} initial={checkout} close={close} updated={refresh} />
      )}
    </>
  );
}
