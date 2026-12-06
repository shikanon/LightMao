import assert from 'node:assert/strict';
import { createCipheriv, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { WechatPay, type WechatTrade } from '../../apps/api/wechat-pay.ts';
import type { BillingProduct } from '../../packages/shared/account.ts';

export const recharge: BillingProduct = {
  id: 'credit',
  name: '额度补充包',
  kind: 'recharge',
  priceFen: 900,
  tokens: 1000,
};
export const plus: BillingProduct = {
  id: 'plus',
  name: '进阶套餐',
  kind: 'plan',
  priceFen: 2900,
  tokens: 5000,
  days: 30,
};
export function wechatFixture(clock = Date.now) {
  const merchant = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wechat = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const options = {
    appId: 'wx9876543210abcdef',
    merchantId: '1234567890',
    merchantSerial: 'FABC01234567',
    privateKey: merchant.privateKey,
    publicKeyId: 'PUB_KEY_ID_0123456789',
    publicKey: wechat.publicKey,
    apiV3Key: randomBytes(32),
    notifyUrl: 'https://lightmao.example.test/api/payments/wechat/notify',
  };
  function headers(body: string, at = clock()) {
    const timestamp = String(Math.floor(at / 1000));
    const nonce = randomBytes(12).toString('hex');
    return {
      'wechatpay-timestamp': timestamp,
      'wechatpay-nonce': nonce,
      'wechatpay-serial': options.publicKeyId,
      'wechatpay-signature': sign(
        'RSA-SHA256',
        Buffer.from(`${timestamp}\n${nonce}\n${body}\n`),
        wechat.privateKey,
      ).toString('base64'),
      'content-type': 'application/json',
    };
  }
  const trades = new Map<string, WechatTrade>();
  const refundPath = '/v3/refund/domestic/refunds';
  const refunds = new Map<string, Awaited<ReturnType<WechatPay['queryFullRefund']>>>();
  const orders: { id: string; total: number }[] = [];
  const closedOrders: string[] = [];
  let queries = 0;
  let rejectSignature = false;
  let rejectPrepay = false;
  const payment = new WechatPay(
    options,
    async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://api.mch.weixin.qq.com');
      const requestHeaders = new Headers(init?.headers);
      assert.equal(requestHeaders.get('wechatpay-serial'), options.publicKeyId);
      assert.equal(requestHeaders.get('accept-language'), 'zh-CN');
      const auth = requestHeaders.get('authorization')!;
      assert.match(auth, /^WECHATPAY2-SHA256-RSA2048 /);
      const fields = Object.fromEntries(
        [...auth.matchAll(/(\w+)="([^"]+)"/g)].map((m) => [m[1], m[2]]),
      );
      assert.equal(fields.mchid, options.merchantId);
      assert.equal(fields.serial_no, options.merchantSerial);
      assert(
        verify(
          'RSA-SHA256',
          Buffer.from(
            `${init?.method}\n${url.pathname}${url.search}\n${fields.timestamp}\n${fields.nonce_str}\n${init?.body || ''}\n`,
          ),
          merchant.publicKey,
          Buffer.from(fields.signature, 'base64'),
        ),
      );
      let body: string;
      if (init?.method === 'POST' && url.pathname === refundPath) {
        const input = JSON.parse(String(init.body));
        const trade = trades.get(input.out_trade_no);
        const existing = refunds.get(input.out_refund_no);
        assert.deepEqual(input.amount, {
          total: trade?.amount?.total,
          refund: trade?.amount?.total,
          currency: 'CNY',
        });
        if (existing) {
          assert.equal(existing.out_trade_no, input.out_trade_no);
          body = JSON.stringify(existing);
        } else {
          assert(trade?.trade_state === 'SUCCESS');
          const refund = {
            out_trade_no: input.out_trade_no,
            out_refund_no: input.out_refund_no,
            refund_id: String(refunds.size + 1).padStart(28, '0'),
            status: 'PROCESSING' as const,
            amount: input.amount,
          };
          refunds.set(refund.out_refund_no, refund);
          trades.set(input.out_trade_no, { ...trade, trade_state: 'REFUND' });
          body = JSON.stringify(refund);
        }
        return new Response(body, { headers: headers(rejectSignature ? `${body} ` : body) });
      }
      if (init?.method === 'GET' && url.pathname.startsWith(refundPath + '/')) {
        const id = decodeURIComponent(url.pathname.slice(refundPath.length + 1));
        const refund = refunds.get(id);
        if (!refund) return Response.json({ code: 'RESOURCE_NOT_EXISTS' }, { status: 404 });
        body = JSON.stringify(refund);
        return new Response(body, { headers: headers(rejectSignature ? `${body} ` : body) });
      }
      if (init?.method === 'POST' && url.pathname.endsWith('/close')) {
        const id = url.pathname.split('/').at(-2)!;
        assert.equal(url.pathname, `/v3/pay/transactions/out-trade-no/${id}/close`);
        assert.deepEqual(JSON.parse(String(init.body)), { mchid: options.merchantId });
        if (!orders.some((order) => order.id === id) || trades.get(id)?.trade_state === 'SUCCESS')
          return new Response('{}', { status: 403 });
        if (!rejectSignature) {
          closedOrders.push(id);
          trades.set(id, { out_trade_no: id, mchid: options.merchantId, trade_state: 'CLOSED' });
        }
        return new Response(null, {
          status: 204,
          headers: headers(rejectSignature ? 'wrong' : ''),
        });
      }
      if (init?.method === 'POST') {
        assert.equal(url.pathname, '/v3/pay/transactions/native');
        const p = JSON.parse(String(init.body));
        assert.equal(p.appid, options.appId);
        assert.equal(p.mchid, options.merchantId);
        assert.equal(p.notify_url, options.notifyUrl);
        assert.equal(p.amount.currency, 'CNY');
        assert(Date.parse(p.time_expire) > clock());
        if (rejectPrepay) return new Response('{}', { status: 500 });
        orders.push({ id: p.out_trade_no, total: p.amount.total });
        body = JSON.stringify({ code_url: `weixin://wxpay/bizpayurl?pr=${p.out_trade_no}` });
      } else {
        queries++;
        assert.equal(url.searchParams.get('mchid'), options.merchantId);
        const id = url.pathname.split('/').at(-1)!;
        assert.equal(url.pathname, `/v3/pay/transactions/out-trade-no/${id}`);
        if (!orders.some((order) => order.id === id))
          return Response.json({ code: 'ORDER_NOT_EXIST' }, { status: 404 });
        body = JSON.stringify(
          trades.get(id) || { out_trade_no: id, mchid: options.merchantId, trade_state: 'NOTPAY' },
        );
      }
      return new Response(body, { headers: headers(rejectSignature ? `${body} ` : body) });
    },
    clock,
  );

  function paid(id: string, total: number, tx: string): WechatTrade {
    return {
      appid: options.appId,
      mchid: options.merchantId,
      out_trade_no: id,
      transaction_id: tx,
      trade_state: 'SUCCESS',
      trade_type: 'NATIVE',
      success_time: new Date(clock()).toISOString(),
      amount: { total, currency: 'CNY' },
    };
  }
  function notice(trade: WechatTrade, settings: { at?: number; invalidTag?: boolean } = {}) {
    const nonce = randomBytes(6).toString('hex');
    const aad = 'transaction';
    const cipher = createCipheriv('aes-256-gcm', options.apiV3Key, nonce);
    cipher.setAAD(Buffer.from(aad));
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(trade)),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    if (settings.invalidTag) encrypted[encrypted.length - 1] ^= 1;
    const body = JSON.stringify(
      {
        event_type: 'TRANSACTION.SUCCESS',
        resource_type: 'encrypt-resource',
        resource: {
          algorithm: 'AEAD_AES_256_GCM',
          original_type: 'transaction',
          ciphertext: encrypted.toString('base64'),
          nonce,
          associated_data: aad,
        },
      },
      null,
      2,
    );
    return { body, headers: headers(body, settings.at) };
  }
  return {
    payment,
    orders,
    closedOrders,
    trades,
    refunds,
    completeRefund(id: string) {
      const refund = refunds.get(id);
      assert(refund);
      refunds.set(id, { ...refund, status: 'SUCCESS' });
    },
    paid,
    notice,
    get queries() {
      return queries;
    },
    set invalidResponses(value: boolean) {
      rejectSignature = value;
    },
    set prepayUnavailable(value: boolean) {
      rejectPrepay = value;
    },
  };
}
