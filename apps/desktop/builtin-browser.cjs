// Internal Electron worker only. A site is isolated from both LightMao and
// every other browser window. Never forward exception or URL text into logs.
const { lookup } = require('node:dns/promises');
const { request } = require('node:https');
const { isIP } = require('node:net');
const { setTimeout: wait } = require('node:timers/promises');

class BrowserError extends Error {}
class BlockedNavigation extends BrowserError {
  browserReason = 'navigation-outside-preview';
}
const messages = {
  'stale-observation': '页面或当前视图已变化，请重新观察，使用最新控件。',
  'unobserved-action': '当前页面没有该控件，请观察后选择当前可用的操作。',
  'stale-target': '控件已变化，请重新观察。',
  'stale-target-label': '控件文字已变化，请重新观察。',
  'occluded-target': '控件被遮挡，请先观察当前窗口。',
  'window-closed': '内置浏览器窗口已关闭，请重新打开。',
  'preview-load-failed': '内置浏览器加载失败，请核对项目入口或站点可达性。仅允许同源资源。',
  'navigation-outside-preview': '已阻止跳出当前来源的导航或弹窗。请留在当前页面，或单独授权新的入口。',
};
function browserMessage(error, acted) {
  if (error instanceof BlockedNavigation)
    return '操作已发出，内置浏览器阻止了跨站导航或弹窗。请观察当前页面，不要重复执行。';
  if (acted) return '操作已经发出，未能确认结果。请先观察当前页面，不要重复操作。';
  if (error instanceof BrowserError) return error.message;
  return messages[error.browserReason] || '当前操作无法完成，请重新观察并核对可用的操作。';
}

function publicAddress(ip) {
  return isIP(ip) === 4 &&
    !/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.(?:0|168|88\.99)|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.(?:1[89]|51\.100)|203\.0\.113|22[4-9]|2[3-5]\d)\./.test(ip);
}

async function boundedBytes(stream, limit) {
  if (!stream) return;
  let length = 0;
  const chunks = [];
  for await (const chunk of stream) {
    if ((length += chunk.length) > limit) throw Error('Oversized request or response');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Chromium's resolver is disabled. This handler rechecks even redirected
// requests, pins a single public IP and keeps the original TLS name and Host.
async function fetchPinned(source, origin, address, manual = false) {
  const url = new URL(source.url);
  if ((url.protocol !== 'https:' && !(manual && url.protocol === 'http:')) || url.origin !== origin || url.username || url.password ||
      !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(source.method))
    return Response.error();
  const headers = Object.fromEntries(source.headers);
  for (const key of ['host', 'connection', 'proxy-authorization', 'transfer-encoding',
    'content-length', 'upgrade', 'expect']) delete headers[key];
  headers['accept-encoding'] = 'identity';
  const body = await boundedBytes(source.body, 4 * 1024 * 1024);
  const response = await new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? request : require('node:http').request;
    const req = send(url, {
      method: source.method, headers, agent: false, family: 4,
      lookup: (_host, _options, callback) => callback(null, address, 4),
      signal: AbortSignal.any([source.signal, AbortSignal.timeout(14000)]),
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  const bytes = await boundedBytes(response, 12 * 1024 * 1024);
  const target = response.headers.location && new URL(response.headers.location, url);
  if (target && (target.origin !== origin || target.protocol !== url.protocol ||
      target.username || target.password)) return Response.error();
  const result = new Headers();
  for (const [key, value] of Object.entries(response.headers)) {
    if (!value || ['connection', 'transfer-encoding', 'content-length', 'alt-svc',
      'proxy-authenticate', 'www-authenticate', 'upgrade', 'report-to', 'nel'].includes(key)) continue;
    for (const v of Array.isArray(value) ? value : [value]) result.append(key, v);
  }
  result.append('Content-Security-Policy', "worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'self'; base-uri 'self'");
  const status = response.statusCode;
  return new Response(source.method === 'HEAD' || [204, 205, 304].includes(status) ? null : bytes,
    { status, headers: result });
}

async function secureBrowser(partition, url, resourceScope, manual = false) {
  partition.setDevicePermissionHandler(() => false);
  partition.setDisplayMediaRequestHandler((_request, callback) => callback(null));
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
      !url.username && !url.password && /^\/[a-f0-9]{48}\//.test(url.pathname) &&
      (manual || (typeof resourceScope === 'string' && /^[a-f0-9]{48}$/.test(resourceScope)))) return;
  if (resourceScope !== undefined || (url.protocol !== 'https:' && !(manual && url.protocol === 'http:')))
    throw new BrowserError('内置浏览器仅允许项目预览或公开网址。');
  const address = await publicHost(url);
  // Manual pages can load HTTPS assets from CDNs. Every new origin must
  // independently pass the same public-address check as the main document.
  partition.protocol.handle('https', async (source) => {
    try {
      const target = new URL(source.url);
      if (manual && target.origin !== url.origin)
        return await fetchPinned(source, target.origin, await publicHost(target), true);
      return await fetchPinned(source, url.origin, address);
    } catch { return Response.error(); }
  });
  if (manual && url.protocol === 'http:')
    partition.protocol.handle('http', source =>
      fetchPinned(source, url.origin, address, true).catch(() => Response.error()));
}

async function publicHost(url) {
  if (url.port ||
      url.username || url.password || isIP(url.hostname) ||
      !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname) ||
      /\.(?:internal|localhost|local)$/.test(url.hostname))
    throw new BrowserError('内置浏览器仅允许项目预览或公开 HTTPS 域名。');
  const addresses = await lookup(url.hostname, { family: 4, all: true }).catch(() => []);
  if (!addresses.length || !addresses.every(({ address }) => publicAddress(address)))
    throw new BrowserError('站点无法解析为公开地址，不能访问本机或专用网络。');
  return addresses[0].address;
}

async function configureWindow(win, url) {
  const contents = win.webContents;
  // Local root-relative paths are rewritten under the scoped directory by
  // onBeforeRequest. Every readback still requires the scoped URL prefix.
  const prefix = url.origin + '/';
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  // A site can invoke a hidden file input from an ordinary button. A DOM
  // filter alone does not prevent a native chooser. Keep this host-only
  // interception active across navigations; no debugging port is exposed.
  await contents.loadURL('about:blank');
  contents.debugger.attach('1.3');
  await contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', {
    enabled: true, cancel: true,
  });
  contents.debugger.on('detach', () => {
    if (!win.isDestroyed() && !contents.isDestroyed()) win.destroy();
  });
  // Keep the site identity in trusted native chrome, not in the page's title.
  const title = 'LightMao · 内置浏览器 · ' + (url.protocol === 'https:' ? url.hostname : '项目预览');
  if (win.setTitle) {
    win.setTitle(title);
    win.on('page-title-updated', (event) => event.preventDefault());
  }
  let rejected = 0;
  contents.setWindowOpenHandler(() => {
    rejected++;
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) event.preventDefault();
    else if (!event.url.startsWith(prefix)) {
      rejected++;
      event.preventDefault();
    }
  });
  contents.on('will-redirect', (event, target) => {
    if (!target.startsWith(prefix)) {
      if (event.isMainFrame) rejected++;
      event.preventDefault();
    }
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.on('login', (event) => event.preventDefault());
  contents.on('select-client-certificate', (event, _url, _list, callback) => {
    event.preventDefault();
    callback();
  });
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing) return;
    const key = input.key.toLowerCase();
    const modifier = process.platform === 'darwin' ? input.meta : input.control;
    const history = contents.navigationHistory;
    // These shortcuts are for a person at this window. Agent inputs have no
    // modifier keys and are always bound to the latest observation.
    const back = input.alt && key === 'arrowleft' || modifier && key === '[';
    const forward = input.alt && key === 'arrowright' || modifier && key === ']';
    const reload = key === 'f5' || modifier && key === 'r';
    const close = modifier && key === 'w';
    if (back || forward || reload || close || key === 'f12' ||
        (modifier && ['l', 'n', 'o', 's', 'p', 't', 'u', '+', '=', '-', '0'].includes(key))) {
      event.preventDefault();
      if (input.isAutoRepeat) return;
      if (close) win.close();
      else if (reload) contents.reload();
      else if (back && history.canGoBack()) history.goBack();
      else if (forward && history.canGoForward()) history.goForward();
    }
  });
  return () => rejected;
}

const keys = new Map([
  ['UP', 'Up'], ['DOWN', 'Down'], ['LEFT', 'Left'], ['RIGHT', 'Right'], ['SPACE', 'Space'],
  ['ENTER', 'Return'], ['RETURN', 'Return'], ['ESCAPE', 'Escape'], ['ESC', 'Escape'],
  ['SHIFT', 'Shift'], ['TAB', 'Tab'], ['BACKSPACE', 'Backspace'], ['HOME', 'Home'], ['END', 'End'],
  ['PAGEUP', 'PageUp'], ['PAGEDOWN', 'PageDown'],
]);
function directCommand(input, { width, height }, history) {
  switch (input.action) {
    case 'click':
      if (!Number.isInteger(input.x) || !Number.isInteger(input.y) ||
          input.x < 0 || input.x >= width || input.y < 0 || input.y >= height)
        throw new BrowserError('点击坐标超出当前页面，请按最新视口的 CSS 像素定位。');
      return { operation: 'CLICK', x: input.x, y: input.y };
    case 'press': {
      const raw = input.key === ' ' ? 'SPACE' : String(input.key).toUpperCase().replace(/^ARROW/, '');
      const key = /^[A-Z0-9]$/.test(raw) ? raw : keys.get(raw);
      const holdMs = input.durationMs ?? 120;
      if (!key || !Number.isInteger(holdMs) || holdMs < 20 || holdMs > 2000)
        throw new BrowserError('请使用单个方向键、字母、数字或常用导航键，按住 20 至 2000 毫秒。');
      return { operation: 'PRESS_KEY', key, holdMs };
    }
    case 'scroll':
      if (!Number.isInteger(input.deltaY) || !input.deltaY || Math.abs(input.deltaY) > 4000)
        throw new BrowserError('请按视口滚动 1 至 4000 像素，正数向下，负数向上。');
      return { operation: 'SCROLL_DOWN', x: Math.floor(width / 2), y: Math.floor(height / 2),
        deltaY: -input.deltaY, deltaX: 0 };
    case 'back':
    case 'forward':
      if (input.action === 'back' ? !history.canGoBack() : !history.canGoForward())
        throw new BrowserError('该方向没有可访问的浏览历史，请观察当前页面。');
      return { operation: input.action };
    case 'reload':
      return { operation: 'reload' };
    default:
      throw new BrowserError('请使用当前页面的可用操作。');
  }
}

async function settle(contents, navigationBlocks, before) {
  // Give input dispatch a chance to start navigation before probing the page.
  await wait(120);
  const deadline = Date.now() + 12000;
  while (contents.isLoadingMainFrame() && Date.now() < deadline) await wait(50);
  if (navigationBlocks() !== before) throw new BlockedNavigation();
  if (contents.isLoadingMainFrame()) throw new BrowserError('页面仍在加载，请稍后重新观察。');
}

module.exports = { browserMessage, secureBrowser, configureWindow, directCommand, settle };
