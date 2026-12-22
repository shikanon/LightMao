import type { BrowserChannel } from './platform.ts';
import { request } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Download, Page, Route } from 'playwright-core';
import {
  type Target,
  type Action,
  type Snapshot,
  ComputerError,
  digest,
  stale,
  safeLine,
} from './target.ts';

export function webAddress(raw: string) {
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    isIP(url.hostname) ||
    !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname) ||
    /\.(?:internal|localhost|local)$/.test(url.hostname)
  )
    throw new ComputerError('独立网页只接受公开 HTTPS 域名。');
  return url;
}
export function publicAddress(ip: string) {
  return (
    isIP(ip) === 4 &&
    !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.(?:0|168|88\.99)|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.(?:1[89]|51\.100)|203\.0\.113|22[4-9]|2[3-5]\d)\./.test(
      ip,
    )
  );
}

// Pin DNS through the TLS connection, including redirected requests. Never pass a
// renderer-provided Host header or use ambient proxy or login credentials.
async function serveRoute(
  route: Route,
  origin: string,
  ip: string,
  signal: AbortSignal,
  downloading: boolean,
) {
  const source = route.request();
  const url = new URL(source.url());
  if (url.origin !== origin || url.username || url.password || url.protocol !== 'https:')
    return route.abort();
  const headers = await source.allHeaders();
  for (const k of [
    'host',
    'connection',
    'proxy-authorization',
    'transfer-encoding',
    'content-length',
  ])
    delete headers[k];
  headers['accept-encoding'] = 'identity';
  const body = source.postDataBuffer();
  if (body && body.length > 4 * 1024 * 1024) return route.abort();
  const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request(
      url,
      {
        method: source.method(),
        signal,
        headers,
        agent: false,
        family: 4,
        lookup: (_host, _options, done) => done(null, ip, 4),
      },
      resolve,
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('network timeout')));
    req.end(body || undefined);
  });
  const attachment = /^attachment(?:;|$)/i.test(res.headers['content-disposition'] || '');
  const maxBytes =
    (downloading && (source.isNavigationRequest() || attachment) ? 64 : 12) * 1024 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('oversize');
    chunks.push(chunk);
  }
  const response: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.headers)) {
    if (value && !['transfer-encoding', 'connection', 'content-length', 'alt-svc'].includes(name))
      response[name] = Array.isArray(value) ? value.join('\n') : value;
  }
  if (response.location && new URL(response.location, url).origin !== origin) return route.abort();
  await route.fulfill({ status: res.statusCode, headers: response, body: Buffer.concat(chunks) });
}

export function browserEnvironment(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const keys = [
      'SystemRoot',
      'WINDIR',
      'TEMP',
      'TMP',
      'LOCALAPPDATA',
      'APPDATA',
      'USERPROFILE',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramData',
      'SystemDrive',
    ];
    return Object.fromEntries(keys.flatMap((key) => (env[key] ? [[key, env[key]]] : [])));
  }
  return { HOME: env.HOME, PATH: '/usr/bin:/bin', TMPDIR: env.TMPDIR };
}

export async function browserTarget(
  url: URL,
  signal: AbortSignal,
  channel: BrowserChannel = 'chrome',
) {
  const addresses = await lookup(url.hostname, { family: 4, all: true }).catch(() => {
    throw new ComputerError('独立浏览器无法解析站点域名，请核对网址和网络。');
  });
  if (!addresses.length || !addresses.every((a) => publicAddress(a.address)))
    throw new ComputerError('禁止访问本机或专用网络。');
  const { chromium } = await import('playwright-core');
  signal.throwIfAborted();
  const browser = await chromium
    .launch({
      channel,
      headless: true,
      chromiumSandbox: true,
      timeout: 15000,
      env: browserEnvironment(),
      args: [
        '--no-proxy-server',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--host-resolver-rules=MAP ' +
          url.hostname +
          ' ' +
          addresses[0].address +
          ', MAP * ~NOTFOUND',
      ],
    })
    .catch(() => {
      throw new ComputerError(
        '无法启动独立 ' + (channel === 'msedge' ? 'Edge' : 'Chrome') + '，请检查安装与系统策略。',
      );
    });
  const abort = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      serviceWorkers: 'block',
      permissions: [],
    });
    context.setDefaultTimeout(5000);
    await context.routeWebSocket(/.*/, (socket) => socket.close());
    const page = await context.newPage();
    const target = new BrowserPage(page, url.origin, () => browser.close());
    await context.route('**/*', (route) =>
      serveRoute(route, url.origin, addresses[0].address, signal, target.downloading).catch(() =>
        route.abort().catch(() => {}),
      ),
    );
    context.on('page', (p) => {
      if (p !== page) void p.close().catch(() => {});
    });
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 18000 }).catch(() => {
      signal.throwIfAborted();
      // Playwright exceptions may contain the full URL, including sign-in parameters.
      throw new ComputerError(
        '独立网页加载失败。只允许同源访问，不共享登录态。用 status 查看可用模式，必要时请求用户协助，不要重复打开同一网址。',
      );
    });
    signal.throwIfAborted();
    return target;
  } catch (error) {
    await browser.close();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class BrowserPage implements Target {
  private pending?: (download: Download) => void;
  get downloading() {
    return !!this.pending;
  }
  constructor(
    private page: Page,
    readonly label: string,
    readonly close: () => Promise<void>,
  ) {
    page.on('download', (download) => {
      const receive = this.pending;
      if (!receive) {
        void download
          .cancel()
          .then(() => download.delete())
          .catch(() => {});
        return;
      }
      this.pending = undefined;
      receive(download);
    });
  }
  async download(ref: string, signal: AbortSignal) {
    this.check(signal);
    if (this.pending) throw new ComputerError('已在等待浏览器下载。');
    let resolve!: (download: Download | undefined) => void;
    const event = new Promise<Download | undefined>((done) => {
      resolve = done;
    });
    const stop = () => {
      this.pending = undefined;
      resolve(undefined);
    };
    const timer = setTimeout(stop, 15000);
    signal.addEventListener('abort', stop, { once: true });
    this.pending = resolve;
    try {
      await this.act({ action: 'click', ref }, signal);
      const file = await event;
      signal.throwIfAborted();
      if (!file) throw new ComputerError('未收到浏览器下载事件。请检查页面，不要重复提交。');
      this.check(signal);
      const source = new URL(file.url());
      if (
        source.origin !== this.label ||
        !['https:', 'blob:'].includes(source.protocol) ||
        source.username ||
        source.password
      ) {
        await file.cancel().catch(() => {});
        throw new ComputerError('下载来源不在已授权站点内。');
      }
      return file;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      this.pending = undefined;
    }
  }
  private check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (new URL(this.page.url()).origin !== this.label) throw stale();
  }
  async snapshot(signal: AbortSignal): Promise<Snapshot> {
    this.check(signal);
    const tree = await this.page.locator('body').ariaSnapshot({ mode: 'ai', timeout: 5000 });
    this.check(signal);
    const refs = new Map<string, string>();
    for (const line of tree.split('\n')) {
      const ref = line.match(/\[ref=(e\d+)\]/)?.[1];
      if (ref && !/password|passcode|密码|验证码/i.test(line)) refs.set(ref, safeLine(line.trim()));
    }
    return { tree, refs, identity: digest(this.page.url() + '\n' + tree) };
  }
  async capture(signal: AbortSignal) {
    this.check(signal);
    const png = await this.page.screenshot({ type: 'png', timeout: 5000 });
    this.check(signal);
    return { png, ...this.page.viewportSize()! };
  }
  async act(a: Action, signal: AbortSignal) {
    this.check(signal);
    if (a.foreground) throw new ComputerError('独立网页无需前台模式。');
    if (a.action === 'click' && !a.ref) return this.page.mouse.click(a.x!, a.y!);
    const element = this.page.locator('aria-ref=' + a.ref);
    if ((await element.count()) !== 1) throw stale();
    if (
      await element.evaluate((node) =>
        node.matches('input[type=password],input[type=file],input[autocomplete=one-time-code]'),
      )
    )
      throw new ComputerError('请由用户处理敏感字段。');
    switch (a.action) {
      case 'click':
        return element.click();
      case 'fill':
        return element.fill(a.text!);
      case 'press':
        return element.press(a.key!);
      case 'drag':
        return element.dragTo(this.page.locator('aria-ref=' + a.toRef));
      case 'scroll':
        await element.hover();
        signal.throwIfAborted();
        return this.page.mouse.wheel(
          a.direction === 'left' ? -450 : a.direction === 'right' ? 450 : 0,
          a.direction === 'up' ? -450 : a.direction === 'down' ? 450 : 0,
        );
    }
  }
}
