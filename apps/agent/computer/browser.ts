import type { BrowserChannel } from './platform.ts';
import { request } from 'node:https';
import { DownloadBatches, type DownloadIdentity } from '../../desktop/browser-downloads.mjs';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Download, Page, Route, Frame, Locator } from 'playwright-core';
import {
  type Target,
  type Dispatch,
  driverFailure,
  type Action,
  type Snapshot,
  ComputerError,
  digest,
  stale,
  safeLine,
} from './target.ts';

export function webAddress(raw: string, fullAccess = false) {
  const url = URL.parse(raw);
  if (fullAccess) {
    if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
      return url;
    throw new ComputerError('请传完整 HTTP(S) 地址，登录凭据请通过网站登录。');
  }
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
  fullAccess = false,
) {
  webAddress(url.href, fullAccess);
  const addresses = fullAccess
    ? undefined
    : await lookup(url.hostname, { family: 4, all: true }).catch(() => {
        throw new ComputerError('独立浏览器无法解析站点域名，请核对网址和网络。');
      });
  if (addresses && (!addresses.length || !addresses.every((a) => publicAddress(a.address))))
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
      args: addresses
        ? [
            '--no-proxy-server',
            '--disable-quic',
            '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
            '--host-resolver-rules=MAP ' +
              url.hostname +
              ' ' +
              addresses[0].address +
              ', MAP * ~NOTFOUND',
          ]
        : [],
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
      serviceWorkers: fullAccess ? 'allow' : 'block',
      permissions: [],
    });
    context.setDefaultTimeout(5000);
    const page = await context.newPage();
    const target = new BrowserPage(page, url.origin, () => browser.close(), fullAccess);
    if (addresses) {
      await context.routeWebSocket(/.*/, (socket) => socket.close());
      await context.route('**/*', (route) =>
        serveRoute(route, url.origin, addresses[0].address, signal, target.downloading).catch(() =>
          route.abort().catch(() => {}),
        ),
      );
      context.on('page', (p) => {
        if (p !== page) void p.close().catch(() => {});
      });
    } else {
      // Native Chromium streams uploads and downloads, uses the OS proxy,
      // and handles SSO, redirects, cross-site assets and sockets itself.
      context.on('page', (p) => target.follow(p));
    }
    await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 18000 }).catch((error) => {
      signal.throwIfAborted();
      // Playwright exceptions may contain the full URL, including sign-in parameters.
      throw driverFailure(error,
        fullAccess
          ? '独立网页加载失败，请检查地址、网络或代理。需要本人登录时可接管内置浏览器。'
          : '独立网页加载失败。只允许同源访问，不共享登录态。用 status 查看可用模式，必要时请求用户协助，不要重复打开同一网址。',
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
  readonly tracksDispatch = true;
  handoffUrl() {
    const url = URL.parse(this.page.url());
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        (!this.fullAccess && url.origin !== this.origin)) return;
    return url.href;
  }
  async handoffPage(url: URL, signal: AbortSignal) {
    this.check(signal);
    if (!this.fullAccess)
      throw new ComputerError('请在当前独立网页中完成接管，省略额外网址。', 'HANDOFF_TARGET');
    const original = this.page;
    const login = await original.context().newPage();
    const restore = async () => {
      if (!original.isClosed()) this.page = original;
      if (!login.isClosed()) await login.close().catch(() => {});
    };
    try {
      signal.throwIfAborted();
      await login.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 18000 });
      signal.throwIfAborted();
      return restore;
    } catch {
      await restore();
      signal.throwIfAborted();
      throw new ComputerError('无法显示另外的登录网址，保留原页。省略 url 后重试接管。', 'HANDOFF_TARGET');
    }
  }
  async handoffInput(input: import('./target.ts').HandoffInput, signal: AbortSignal) {
    this.check(signal);
    const page = this.page;
    if (input.type === 'frame') {
      const origin = this.label;
      const data = await page.screenshot({ type: 'jpeg', quality: 78, timeout: 3000 });
      if (!signal.aborted && page === this.page && origin === this.label)
        return { data: data.toString('base64'), origin };
      return;
    }
    if (input.type === 'pointer') {
      const size = page.viewportSize()!;
      await page.mouse.move(size.width * input.x, size.height * input.y);
      if (page !== this.page || signal.aborted) return;
      if (input.event === 'down') await page.mouse.down();
      if (input.event === 'up') await page.mouse.up();
    } else if (input.type === 'scroll') await page.mouse.wheel(input.x, input.y);
    else if (input.type === 'key') await page.keyboard.press(input.value);
    else if (input.type === 'text') await page.keyboard.insertText(input.value);
  }
  private uploadFields: Locator[] = [];
  private readonly frameIds = new WeakMap<Frame | Page, number>();
  private frameSerial = 0;
  private readonly batches = new DownloadBatches();
  private readonly identities = new WeakMap<Download, DownloadIdentity>();
  private lastBatch?: string;
  private transfers: Download[] = [];
  private wake?: (identity: DownloadIdentity) => void;
  get downloading() {
    return this.batches.pending();
  }
  downloadBatches() {
    return this.batches.status();
  }
  downloadIdentity(file: Download) {
    return this.identities.get(file);
  }
  downloadStatus() {
    const jobs = this.downloadBatches();
    const job = jobs.find(j => j.missing) ?? jobs.at(-1);
    const batch = job?.batch ?? this.identities.get(this.transfers[0])?.batch;
    if (!batch) return;
    return { batch, expected: job?.expected ?? 0, missing: job?.missing ?? 0, queued: this.transfers.length };
  }
  constructor(
    private page: Page,
    private readonly origin: string,
    readonly close: () => Promise<void>,
    private readonly fullAccess = false,
  ) {
    this.listen(page);
  }
  get label() {
    return this.fullAccess ? (URL.parse(this.page.url())?.origin ?? this.origin) : this.origin;
  }
  follow(page: Page) {
    if (!this.fullAccess || page === this.page) return;
    const previous = this.page;
    let parent = previous;
    void page.opener?.().then(opener => { if (opener) parent = opener; }).catch(() => {});
    this.listen(page, () => parent);
    this.page = page;
    page.once('close', () => {
      if (page === this.page) this.page = !parent.isClosed() ? parent : page.context().pages().at(-1) ?? page;
    });
  }
  private failures = new Map<string, string>();
  private listen(page: Page, opener?: () => Page) {
    const report = (url: string, resource: string, raw = '') => {
      const origin = URL.parse(url)?.origin;
      if (!origin || origin === 'null' || raw === 'net::ERR_ABORTED') return;
      const code = /^(?:net::)?[A-Z_0-9]+$/.test(raw) ? raw : 'REQUEST_FAILED';
      this.failures.set(origin, resource + ' ' + origin + ' ' + code);
      if (this.failures.size > 24) this.failures.delete(this.failures.keys().next().value!);
    };
    page.on('requestfailed', request => report(request.url(), request.resourceType(), request.failure()?.errorText));
    page.on('response', response => {
      const kind = response.request().resourceType();
      if (response.status() >= 400 && ['document', 'fetch', 'xhr'].includes(kind))
        report(response.url(), kind, 'HTTP_' + response.status());
    });
    page.on('websocket', socket => socket.on('socketerror', () => report(socket.url(), 'websocket')));
    page.on('download', (download) => {
      if (!this.batches.started(page, opener?.())) {
        void download.cancel().then(() => download.delete()).catch(() => {});
        return;
      }
      const identity = this.batches.receive(page, [download.url()], download.suggestedFilename?.(), opener?.());
      this.identities.set(download, identity);
      this.transfers.push(download);
      this.wake?.(identity);
    });
  }
  async download(ref: string, signal: AbortSignal, dispatch?: Dispatch,
      options: { expectedDownloads?: number; downloadWaitMs?: number } = {}) {
    this.check(signal);
    await this.act({ action: 'click', ref, expectedDownloads: options.expectedDownloads ?? 1 }, signal, dispatch);
    const file = await this.takeDownload(signal, options.downloadWaitMs ?? 30000, this.lastBatch);
    if (!file) throw new ComputerError('仍在等待文件生成。用 computer_observe 传 downloads=true 和 downloadWaitMs 等待，不要重复提交。', 'DOWNLOAD_PENDING');
    return file;
  }
  async takeDownload(signal: AbortSignal, waitMs: number, batch?: string) {
    this.check(signal);
    const matches = (identity?: DownloadIdentity) =>
      !batch || identity?.batch === batch || !!identity?.candidateBatches?.includes(batch);
    const index = () => this.transfers.findIndex(file => matches(this.identities.get(file)));
    if (index() < 0 && (this.downloading || this.batches.started(this.page)) && waitMs > 0) {
      await new Promise<void>(resolve => {
        const stop = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
          this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(stop, waitMs);
        this.wake = identity => { if (matches(identity)) stop(); };
        signal.addEventListener('abort', stop, { once: true });
      });
    }
    this.check(signal);
    const found = index();
    if (found < 0) return;
    const [file] = this.transfers.splice(found, 1);
    const source = new URL(file.url());
    if ((!this.fullAccess && source.origin !== this.label) ||
        !['https:', 'blob:', ...(this.fullAccess ? ['http:', 'data:'] : [])].includes(source.protocol) ||
        source.username || source.password) {
      await file.cancel().catch(() => {});
      throw new ComputerError('下载来源不在已授权站点内。');
    }
    return file;
  }
  private check(signal: AbortSignal) {
    signal.throwIfAborted();
    const url = URL.parse(this.page.url());
    if (
      !url ||
      this.page.isClosed() ||
      (!this.fullAccess && url.origin !== this.origin) ||
      (!['http:', 'https:', 'blob:'].includes(url.protocol) && url.href !== 'about:blank')
    )
      throw stale();
  }
  async snapshot(signal: AbortSignal): Promise<Snapshot> {
    // A click may open its popup while the previous document is being read.
    // Repeat only the observation, never the click.
    for (let attempt = 0; ; attempt++) {
      const page = this.page;
      const url = page.url();
      try {
        return await this.readPage(signal);
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 2 || (page === this.page && url === page.url())) throw error;
      }
    }
  }
  private async readPage(signal: AbortSignal): Promise<Snapshot> {
    this.check(signal);
    const page = this.page;
    const url = page.url();
    let tree = await page.locator('body').ariaSnapshot({ mode: 'ai', timeout: 5000 });
    const fields: string[] = [];
    const controls: Locator[] = [];
    const identities: string[] = [];
    let partial = false;
    // Playwright locators pierce open shadow roots. Frame-local locators must
    // never be resolved as an index into a different document after navigation.
    for (const frame of page.frames?.() ?? [page]) {
      if (!this.frameIds.has(frame)) this.frameIds.set(frame, ++this.frameSerial);
      const id = this.frameIds.get(frame)!;
      const source = frame.url();
      const matches = frame.locator('input[type=file]:not(:disabled)');
      const labels = await matches.evaluateAll(nodes => nodes.map(node => {
        const field = node as HTMLInputElement;
        return [field.getAttribute('aria-label') || field.name || '选择文件',
          field.accept, field.webkitdirectory ? '目录（传 directory）' : field.multiple ? '多选' : '单选']
          .filter(Boolean).join(' ');
      })).catch(() => undefined);
      if (!labels || source !== frame.url()) { partial = true; continue; }
      for (const [index, label] of labels.entries()) {
        controls.push(matches.nth(index));
        fields.push((id === 1 ? '' : '框架 ' + id + ' ') + label);
        identities.push(id + ':' + index + ':' + source);
      }
    }
    if (page !== this.page || url !== page.url()) throw stale();
    this.check(signal);
    if (fields.length)
      tree =
        fields.map((text, i) => '- UPLOAD [ref=u' + (i + 1) + '] ' + safeLine(text, text.length)).join('\n') +
        '\n' +
        tree;
    const refs = new Map<string, string>();
    for (const line of tree.split('\n')) {
      const ref = line.match(/\[ref=([eu]\d+)\]/)?.[1];
      if (ref && !/password|passcode|密码|验证码/i.test(line)) refs.set(ref, safeLine(line.trim()));
    }
    if (this.failures.size)
      tree += '\n近期失败的网络依赖（请核对重试结果）\n' + [...this.failures.values()].join('\n');
    this.uploadFields = controls;
    return { tree, refs, identity: digest(JSON.stringify([this.page.url(), tree, identities])),
      ...(partial && { truncated: true, sourceTruncationReasons: ['unavailable-frame'] }) };

  }
  async capture(signal: AbortSignal) {
    this.check(signal);
    const png = await this.page.screenshot({ type: 'png', timeout: 5000 });
    this.check(signal);
    return { png, ...this.page.viewportSize()! };
  }
  async upload(ref: string, files: string[], signal: AbortSignal, dispatch?: Dispatch,
      options: { directory?: boolean; chooserWaitMs?: number } = {}) {
    this.check(signal);
    const page = this.page,
      url = page.url();
    const field = ref.startsWith('u')
      ? this.uploadFields[Number(ref.slice(1)) - 1]
      : page.locator('aria-ref=' + ref);
    if (!field) throw stale();
    const direct = await field.evaluate((node) =>
      node.matches('input[type=file]') ? {
        multiple: (node as HTMLInputElement).multiple, directory: (node as HTMLInputElement).webkitdirectory,
      } : null,
    ).catch(error => {
      signal.throwIfAborted();
      throw driverFailure(error, '未找到文件控件，未发送文件。请重新观察并选择上传控件。');
    });
    this.check(signal);
    if (page !== this.page || page.url() !== url) throw stale();
    const requireMatchingType = (directory?: boolean) => {
      if (!!options.directory !== !!directory)
        throw new ComputerError('目录控件需要 directory，普通文件控件需要 path 或 paths。未发送。', 'UPLOAD_DIRECTORY');
    };
    if (direct) {
      requireMatchingType(direct.directory);
      if (files.length > 1 && !direct.multiple) throw new ComputerError('该控件仅支持单选，未发送文件。请重新观察后选择一个文件。', 'UPLOAD_SINGLE_ONLY');
      dispatch?.('files');
      await field.setInputFiles(files, { timeout: 120000 });
    } else {
      dispatch?.('chooser');
      // A delayed chooser still needs transient user activation in Chromium.
      // Use a read-only evaluation on the same page while waiting, never a second click.
      const activation = setInterval(() => {
        if (!signal.aborted && page === this.page && page.url() === url)
          void page.evaluate(() => document.visibilityState).catch(() => {});
      }, 2500);
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: options.chooserWaitMs ?? 30000 }).catch(() => undefined),
        field.click(),
      ]).finally(() => clearInterval(activation));
      if (!chooser) throw new ComputerError('按钮未打开文件选择框，未发送文件。请观察页面上的 UPLOAD 控件。', 'UPLOAD_NO_CHOOSER');
      this.check(signal);
      if (page !== this.page || page.url() !== url) throw stale();
      if (chooser.element)
        requireMatchingType(await chooser.element().evaluate(node => (node as HTMLInputElement).webkitdirectory));
      this.check(signal);
      if (page !== this.page || page.url() !== url) throw stale();
      if (files.length > 1 && !chooser.isMultiple()) throw new ComputerError('该控件仅支持单选，未发送文件。请重新观察后选择一个文件。', 'UPLOAD_SINGLE_ONLY');
      dispatch?.('files');
      await chooser.setFiles(files, { timeout: 120000 });
    }
    signal.throwIfAborted();
  }
  async act(a: Action, signal: AbortSignal, dispatch?: Dispatch) {
    if (a.ref?.startsWith('u')) throw new ComputerError('选择文件请使用 upload。');
    this.check(signal);
    if (a.action === 'click' && !a.ref) {
      if (this.fullAccess) this.lastBatch = this.batches.start(this.page, a.expectedDownloads);
      dispatch?.('input');
      return this.page.mouse.click(a.x!, a.y!);
    }
    const element = this.page.locator('aria-ref=' + a.ref);
    if ((await element.count()) !== 1) throw stale();
    const link = await element.evaluate(node => {
      if (node.matches('input[type=password],input[type=file],input[autocomplete=one-time-code]')) return true;
      const anchor = node.closest<HTMLAnchorElement>('a[href]');
      return anchor ? { href: anchor.href, name: anchor.download } : undefined;
    });
    if (link === true)
      throw new ComputerError('请由用户处理敏感字段。');
    this.check(signal);
    if ((this.fullAccess || a.expectedDownloads) && ['click', 'press'].includes(a.action)) {
      if (a.expectedDownloads && this.batches.outstanding(this.page, a.ref, link))
        throw new ComputerError('此下载仍在等待。用 computer_observe 的 downloads=true 收取，不要重复触发。', 'DOWNLOAD_PENDING');
      this.lastBatch = this.batches.start(this.page, a.expectedDownloads, link, a.ref);
    }
    dispatch?.('input');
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
