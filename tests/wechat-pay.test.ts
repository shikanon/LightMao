import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { WechatPay } from '../apps/api/wechat-pay.ts';
import { wechatFixture } from './fixtures/wechat-pay.ts';

test('WeChat Pay verifies both trusted signer types and rejects mismatched or expired certificates', async () => {
  const at = Date.UTC(2026, 0, 15);
  const clock = () => at;
  const wx = wechatFixture(clock);
  const platform = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platformSerial = 'ABCDEF12345678';
  const expiredSerial = 'ABCDEF12345679';
  const platformCertificates = new Map([
    [
      platformSerial,
      { key: platform.publicKey, validFrom: at - 86_400_000, validTo: at + 86_400_000 },
    ],
    [expiredSerial, { key: platform.publicKey, validFrom: at - 86_400_000, validTo: at - 1_000 }],
  ]);
  const signWithPlatform = (body: string, serial: string) => {
    const timestamp = String(at / 1000);
    const nonce = 'fixture-nonce';
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(`${timestamp}\n${nonce}\n${body}\n`),
      platform.privateKey,
    );
    return new Headers({
      'wechatpay-timestamp': timestamp,
      'wechatpay-nonce': nonce,
      'wechatpay-serial': serial,
      'wechatpay-signature': signature.toString('base64'),
    });
  };
  const id = '0123456789abcdef0123456789abcdef';
  const trade = wx.paid(id, 500, '0112345678901234567890');
  const notice = wx.notice(trade);
  const body = Buffer.from(notice.body);
  const { publicKeyId, publicKey, ...merchant } = wx.payment.options;
  const response = JSON.stringify(trade);
  const dual = new WechatPay(
    { ...merchant, publicKeyId, publicKey, platformCertificates },
    async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('wechatpay-serial'), publicKeyId);
      return new Response(response, { headers: signWithPlatform(response, platformSerial) });
    },
    clock,
  );
  assert.deepEqual(await dual.query(id), trade);
  assert.deepEqual(dual.notification(new Headers(notice.headers), body), trade);
  assert.deepEqual(
    dual.notification(signWithPlatform(notice.body, platformSerial.toLowerCase()), body),
    trade,
  );
  for (const serial of [publicKeyId!, expiredSerial, 'ABCDEF12345680']) {
    assert.throws(
      () => dual.notification(signWithPlatform(notice.body, serial), body),
      /invalid.*signature/i,
    );
  }

  const platformOnly = new WechatPay(
    { ...merchant, platformCertificates },
    async (_url, init) => {
      assert.equal(new Headers(init?.headers).has('wechatpay-serial'), false);
      return new Response(response, { headers: signWithPlatform(response, platformSerial) });
    },
    clock,
  );
  assert.deepEqual(await platformOnly.query(id), trade);
  assert.throws(
    () => platformOnly.notification(new Headers(notice.headers), body),
    /invalid.*signature/i,
  );
});

test('full refund reuses its request ID and validates signed status, original order and amount', async () => {
  const wx = wechatFixture();
  const input = {
    orderId: '0123456789abcdef0123456789abcdef',
    refundId: 'refund-0123456789abcdef',
    totalFen: 250,
  };
  const paid = wx.paid(input.orderId, input.totalFen, '0112345678901234567890');
  wx.trades.set(input.orderId, paid);

  const accepted = await wx.payment.requestFullRefund(input);
  assert.equal(accepted.status, 'PROCESSING');
  assert.deepEqual(await wx.payment.requestFullRefund(input), accepted);
  assert.equal(wx.refunds.size, 1);
  assert.equal((await wx.payment.queryFullRefund(input)).status, 'PROCESSING');

  wx.completeRefund(input.refundId);
  assert.equal((await wx.payment.queryFullRefund(input)).status, 'SUCCESS');
  await assert.rejects(
    wx.payment.queryFullRefund({ ...input, totalFen: input.totalFen + 1 }),
    /does not match the original order/,
  );
  await assert.rejects(
    wx.payment.queryFullRefund({ ...input, orderId: 'f'.repeat(32) }),
    /does not match the original order/,
  );
  wx.invalidResponses = true;
  await assert.rejects(wx.payment.queryFullRefund(input), /invalid.*signature/i);
});
