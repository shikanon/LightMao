// A profile is local to one backend and one LightMao account. Neither the
// website nor browser_open arguments can supply a Chromium partition name.
const { createHash } = require('node:crypto');
const { isIP } = require('node:net');
const { publicAddress } = require('./builtin-browser.cjs');

function profileKey(environment, owner, profile, scope) {
  if (
    !owner ||
    typeof owner !== 'string' ||
    owner.length > 200 ||
    !profile ||
    typeof profile.id !== 'string' ||
    !/^(?:shared|isolated|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(profile.id) ||
    typeof profile.name !== 'string' ||
    !profile.name.trim() ||
    profile.name.length > 32 ||
    typeof profile.userAgent !== 'string' ||
    !/^[ -~]{0,512}$/.test(profile.userAgent)
  )
    throw Error('浏览器档案无效');
  // Keep the original key for every shared (including named) profile.
  const identity = [environment, owner, profile.id];
  if (profile.id === 'isolated') {
    if (![scope?.project, scope?.session].every(id =>
      typeof id === 'string' && id.trim() && id.length <= 128))
      throw Error('隔离档案需要有效的项目和会话');
    identity.push(scope.project, scope.session);
  }
  return (
    'persist:lightmao-web-' +
    createHash('sha256')
      .update(JSON.stringify(identity))
      .digest('hex')
  );
}

function publicEndpoint(address) {
  if (isIP(address) !== 6) return publicAddress(address);
  // Only global unicast, excluding documentation and transition addresses.
  return (
    /^[23][0-9a-f]{3}:/i.test(address) && !/^(?:2001:(?:0|db8|2|10|20):|2002:|3fff:)/i.test(address)
  );
}

async function publicRequest(session, href) {
  if (href === 'about:blank' || /^(?:blob|data):/.test(href)) return true;
  const url = new URL(href);
  if (!['https:', 'http:', 'wss:', 'ws:'].includes(url.protocol) || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return publicEndpoint(host);
  if (!host.includes('.') || /(?:^|\.)(?:internal|local|localhost)\.?$/i.test(host)) return false;
  const { endpoints } = await session.resolveHost(host);
  return endpoints.length > 0 && endpoints.every(({ address }) => publicEndpoint(address));
}

// Electron only supports a single onBeforeRequest listener per session.
// Keep the network gate per view, even when two tabs use the same cookies.
const sessions = new WeakMap();
async function prepareProfile(session) {
  if (!sessions.has(session)) {
    const views = new Map();
    // Chromium handles ordinary user downloads. An Agent click can supply a
    // destination without opening a blocking Save dialog in another window.
    session.on('will-download', (_event, item, contents) => {
      views.get(contents?.id)?.download?.(item, contents);
    });
    require('./browser-permissions.cjs').installPermissions(session);
    session.setDevicePermissionHandler(() => false);
    session.webRequest.onBeforeRequest((details, callback) => {
      const view = views.get(details.webContentsId);
      if (!view) return callback({ cancel: true });
      view.check(details, (decision) => {
        if (decision.cancel) return callback(decision);
        // Keep additional dependencies local to this tab. A page cannot
        // expand this set by issuing redirects or opening new frames.
        if (view.directOrigin) {
          const target = URL.parse(details.url.replace(/^ws(s?):/, 'http$1:'));
          if (target && ['http:', 'https:'].includes(target.protocol) && !target.username && !target.password &&
              (target.origin === view.directOrigin ||
                (view.sameHost && target.hostname === new URL(view.directOrigin).hostname) ||
                view.origins?.has(target.origin))) return callback({ cancel: false });
        }
        const finish = ok => {
          if (!ok) view.rejected?.(details, 'ORIGIN_BLOCKED');
          callback({ cancel: !ok || views.get(details.webContentsId) !== view });
        };
        publicRequest(session, details.url).then(finish, () => finish(false));
      });
    });
    session.webRequest.onCompleted?.(details => {
      if (details.statusCode >= 400 && ['mainFrame', 'subFrame', 'xhr', 'webSocket'].includes(details.resourceType))
        views.get(details.webContentsId)?.rejected?.(details, 'HTTP_' + details.statusCode);
    });
    session.webRequest.onErrorOccurred?.(details => {
      if (details.error !== 'net::ERR_ABORTED')
        views.get(details.webContentsId)?.rejected?.(details, details.error);
    });
    // Inherit the system proxy/PAC configuration, including corporate networks.
    sessions.set(session, views);
  }
  const views = sessions.get(session);
  return (contents, check, { download, directOrigin, sameHost, origins, rejected } = {}) => {
    const id = contents.id;
    views.set(id, { check, download, directOrigin, sameHost, origins, rejected });
    contents.once('destroyed', () => {
      views.delete(id);
      if (!views.size) {
        session.flushStorageData();
        void session.cookies.flushStore().catch(() => {});
      }
    });
  };
}
module.exports = { profileKey, prepareProfile, publicRequest };
