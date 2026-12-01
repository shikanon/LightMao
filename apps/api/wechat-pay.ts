import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';

export const wechatNotifyPath = '/api/payments/wechat/notify';
const merchantOrigin = 'https://api.mch.weixin.qq.com';
const json = (text: string): unknown => JSON.parse(text);
const trade = z.object({
  appid: z.string().optional(),
  mchid: z.string(),
  out_trade_no: z.string().regex(/^[a-f0-9]{32}$/),
  transaction_id: z
    .string()
    .regex(/^\d{6,32}$/)
    .optional(),
  trade_type: z.string().optional(),
  trade_state: z.string().max(32),
  success_time: z.iso.datetime({ offset: true }).optional(),
  amount: z
    .object({ total: z.number().int().positive(), currency: z.string().optional() })
    .optional(),
});
export type WechatTrade = z.infer<typeof trade>;
const notification = z.object({
  event_type: z.literal('TRANSACTION.SUCCESS'),
  resource_type: z.literal('encrypt-resource'),
  resource: z.object({
    algorithm: z.literal('AEAD_AES_256_GCM'),
    original_type: z.literal('transaction'),
    ciphertext: z.string().min(24).max(64_000),
    nonce: z.string().refine((v) => Buffer.byteLength(v) === 12),
    associated_data: z.string().max(32).optional(),
  }),
});

export interface WechatOptions {
  appId: string;
  merchantId: string;
  merchantSerial: string;
  privateKey: KeyObject;
  publicKeyId: string;
  publicKey: KeyObject;
  apiV3Key: Buffer;
  notifyUrl: string;
}

export function wechatOptions(env: NodeJS.ProcessEnv): WechatOptions | undefined {
  const keys = [
    'WECHAT_PAY_APP_ID',
    'WECHAT_PAY_MERCHANT_ID',
    'WECHAT_PAY_MERCHANT_SERIAL',
    'WECHAT_PAY_PRIVATE_KEY_FILE',
    'WECHAT_PAY_PUBLIC_KEY_ID',
    'WECHAT_PAY_PUBLIC_KEY_FILE',
    'WECHAT_PAY_API_V3_KEY',
    'WECHAT_PAY_NOTIFY_URL',
  ] as const;
  if (!keys.some((key) => env[key])) return;
  const [
    appId,
    merchantId,
    merchantSerial,
    privatePath,
    publicKeyId,
    publicPath,
    apiKey,
    notifyUrl,
  ] = keys.map((key) => env[key] || '');
  try {
    const url = new URL(notifyUrl);
    if (
      !/^wx[a-z0-9]{16}$/i.test(appId) ||
      !/^\d{6,32}$/.test(merchantId) ||
      !/^[a-f0-9]{8,64}$/i.test(merchantSerial) ||
      !/^PUB_KEY_ID_\d+$/.test(publicKeyId) ||
      !isAbsolute(privatePath) ||
      !isAbsolute(publicPath) ||
      Buffer.byteLength(apiKey) !== 32 ||
      url.protocol !== 'https:' ||
      url.pathname !== wechatNotifyPath ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      notifyUrl.length > 255
    )
      throw Error();
    const privateKey = createPrivateKey(readFileSync(privatePath));
    const publicKey = createPublicKey(readFileSync(publicPath));
    if (
      [privateKey, publicKey].some(
        (key) =>
          key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength || 0) < 2048,
      )
    )
      throw Error();
    return {
      appId,
      merchantId,
      merchantSerial,
      privateKey,
      publicKeyId,
      publicKey,
      apiV3Key: Buffer.from(apiKey),
      notifyUrl: url.href,
    };
  } catch {
    throw Error(
      'Invalid WeChat Pay configuration: verify server-only credentials and HTTPS notification URL',
    );
  }
}

export class WechatPay {
  constructor(
    readonly options: WechatOptions,
    private readonly send: typeof fetch = fetch,
    private readonly clock = Date.now,
  ) {}

  private verifyMessage(headers: Headers, body: Buffer) {
    const timestamp = headers.get('wechatpay-timestamp') || '';
    const nonce = headers.get('wechatpay-nonce') || '';
    const signature = headers.get('wechatpay-signature') || '';
    return (
      headers.get('wechatpay-serial') === this.options.publicKeyId &&
      /^\d{10}$/.test(timestamp) &&
      Math.abs(Math.floor(this.clock() / 1000) - Number(timestamp)) <= 300 &&
      /^[\w-]{1,128}$/.test(nonce) &&
      /^[A-Za-z0-9+/]{342,684}={0,2}$/.test(signature) &&
      !signature.startsWith('WECHATPAY/SIGNTEST/') &&
      verify(
        'RSA-SHA256',
        Buffer.concat([Buffer.from(`${timestamp}\n${nonce}\n`), body, Buffer.from('\n')]),
        this.options.publicKey,
        Buffer.from(signature, 'base64'),
      )
    );
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    payload?: object,
    allowMissing = false,
  ) {
    const body = payload ? JSON.stringify(payload) : '';
    const timestamp = Math.floor(this.clock() / 1000);
    const nonce = randomBytes(16).toString('hex');
    const { merchantId, merchantSerial, publicKeyId, privateKey } = this.options;
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(`${method}\n${path}\n${timestamp}\n${nonce}\n${body}\n`),
      privateKey,
    ).toString('base64');
    const response = await this.send(`${merchantOrigin}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'LightMao-Billing/1.0',
        'Wechatpay-Serial': publicKeyId,
        Authorization: `WECHATPAY2-SHA256-RSA2048 mchid="${merchantId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${merchantSerial}",signature="${signature}"`,
        ...(payload && { 'Content-Type': 'application/json' }),
      },
      ...(payload && { body }),
    });
    if (!response.ok) {
      if (allowMissing && response.status === 404) {
        // This ancillary result only comes from the fixed TLS-authenticated
        // query endpoint, and cannot confirm a payment or mutate an active code.
        const error = z.object({ code: z.string() }).parse(await response.json());
        if (error.code === 'ORDER_NOT_EXIST') return null;
        throw Error('Unrecognized WeChat Pay query result');
      }
      await response.body?.cancel();
      throw Error('WeChat Pay rejected the request');
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!this.verifyMessage(response.headers, bytes))
      throw Error('Invalid WeChat Pay response signature');
    if (response.status === 204) return undefined;
    return json(bytes.toString('utf8'));
  }

  async prepay(input: { id: string; name: string; priceFen: number; expiresAt: string }) {
    const { appId, merchantId, notifyUrl } = this.options;
    const timeExpire = new Date(Date.parse(input.expiresAt) + 8 * 3600_000)
      .toISOString()
      .replace(/\.\d{3}Z$/, '+08:00');
    const result = await this.request('POST', '/v3/pay/transactions/native', {
      appid: appId,
      mchid: merchantId,
      description: `LightMao · ${input.name}`,
      out_trade_no: input.id,
      time_expire: timeExpire,
      notify_url: notifyUrl,
      amount: { total: input.priceFen, currency: 'CNY' },
    });
    return z
      .object({
        code_url: z
          .string()
          .regex(
            /^weixin:\/\/(?:wxpay\/bizpayurl|pay\.weixin\.qq\.com\/bizpayurl\/up)\?[!-~]{1,450}$/,
          ),
      })
      .parse(result).code_url;
  }

  async query(orderId: string) {
    const result = await this.request(
      'GET',
      `/v3/pay/transactions/out-trade-no/${orderId}?mchid=${this.options.merchantId}`,
      undefined,
      true,
    );
    return result === null ? null : trade.parse(result);
  }

  async close(orderId: string) {
    const result = await this.request(
      'POST',
      `/v3/pay/transactions/out-trade-no/${orderId}/close`,
      {
        mchid: this.options.merchantId,
      },
    );
    if (result !== undefined) throw Error('Unexpected WeChat Pay close response');
  }

  notification(headers: Headers, bytes: Buffer): WechatTrade {
    if (!this.verifyMessage(headers, bytes))
      throw Error('Invalid WeChat Pay notification signature');
    const { resource } = notification.parse(json(bytes.toString('utf8')));
    const encrypted = Buffer.from(resource.ciphertext, 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.options.apiV3Key,
      Buffer.from(resource.nonce),
      { authTagLength: 16 },
    );
    decipher.setAuthTag(encrypted.subarray(-16));
    decipher.setAAD(Buffer.from(resource.associated_data || ''));
    const decoded = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
    return trade.parse(json(decoded.toString('utf8')));
  }
}
