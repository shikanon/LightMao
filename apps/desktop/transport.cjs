const { readFile } = require('node:fs/promises');
const { resolve, extname, sep } = require('node:path');

// A reserved, non-routable origin in the window's isolated Electron session.
// Never navigate to the remote backend or serve its HTML as a desktop page.
const origin = 'https://desktop.lightmao.invalid';
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
};
const csp =
  "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' blob: data:; object-src 'none'; frame-src http://127.0.0.1:*; base-uri 'self'";
function error(status, message) {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } });
}
function installTransport({ session, webRoot, apiBase, agentRequest, rendererFiles, login }) {
  const root = resolve(webRoot);
  const shutdown = new AbortController();
  session.protocol.handle('https', async (request) => {
    const url = new URL(request.url);
    if (
      url.origin !== origin ||
      (request.headers.has('origin') && request.headers.get('origin') !== origin)
    )
      return error(403, 'Origin is not allowed');
    const path = url.pathname;
    if (/^\/api\/admin(?:\/|$)/i.test(decodeURIComponent(path))) return error(403, 'Forbidden');
    if (!path.startsWith('/api/') && !path.startsWith('/local/')) {
      try {
        const file = resolve(
          root,
          path === '/' ? 'index.html' : '.' + decodeURIComponent(path),
        );
        if (!file.startsWith(root + sep)) return error(403, 'Path is not allowed');
        const overlay = rendererFiles?.();
        const data = overlay ? overlay.get(path === '/' ? 'index.html' : decodeURIComponent(path.slice(1))) : await readFile(file);
        if (!data) return error(404, 'Not found');
        return new Response(data, {
          headers: {
            'cache-control': 'no-store',
            'content-type': types[extname(file)] || 'application/octet-stream',
            'x-content-type-options': 'nosniff',
            'content-security-policy': csp,
          },
        });
      } catch {
        return error(404, 'Not found');
      }
    }
    // Renderer requests must never carry native grants or impersonate a proxy.
    const headers = new Headers();
    for (const key of [
      'authorization',
      'content-type',
      'accept',
      'range',
      'x-lightmao-upload-intent',
    ]) {
      if (request.headers.has(key)) headers.set(key, request.headers.get(key));
    }
    const options = {
      method: request.method,
      headers,
      body: request.body,
      signal: AbortSignal.any([request.signal, shutdown.signal]),
    };
    const local = path.startsWith('/local/');
    try {
      const route = path + url.search;
      const send = (target, init) => session.fetch(apiBase + target, {
        credentials: 'include',
        ...init,
        duplex: 'half',
        redirect: 'error',
        bypassCustomProtocolHandlers: true,
      });
      const response = local
        ? await agentRequest(route, options)
        : login ? await login.request(route, options, send) : await send(route, options);
      const result = new Headers(response.headers);
      for (const key of [
        'set-cookie',
        'x-lightmao-login-session',
        'connection',
        'transfer-encoding',
        'content-encoding',
        'content-length',
      ])
        result.delete(key);
      result.set('content-security-policy', "default-src 'none'; sandbox");
      result.set('x-content-type-options', 'nosniff');
      return new Response(response.body, { status: response.status, headers: result });
    } catch (cause) {
      if (!local && cause.message?.includes('ERR_CERT_COMMON_NAME_INVALID'))
        return error(502, '服务证书与环境地址不匹配，请核对地址或联系管理员。');
      return error(502, local ? '本地 Agent 暂时不可用' : '无法连接当前环境，请检查网络或切换环境。');
    }
  });
  return () => {
    shutdown.abort();
    session.protocol.unhandle('https');
  };
}
module.exports = { installTransport, origin };
