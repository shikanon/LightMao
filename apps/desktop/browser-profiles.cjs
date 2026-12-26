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
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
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
    session.on('will-download', (event) => event.preventDefault());
    session.setPermissionRequestHandler((_w, _p, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.setDevicePermissionHandler(() => false);
    session.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    session.webRequest.onBeforeRequest((details, callback) => {
      const check = views.get(details.webContentsId);
      if (!check) return callback({ cancel: true });
      check(details, (decision) => {
        if (decision.cancel) return callback(decision);
        publicRequest(session, details.url).then(
          (ok) => callback({ cancel: !ok || views.get(details.webContentsId) !== check }),
          () => callback({ cancel: true }),
        );
      });
    });
    sessions.set(session, { views, ready: session.setProxy({ mode: 'direct' }) });
  }
  const { views, ready } = sessions.get(session);
  await ready;
  return (contents, check) => {
    const id = contents.id;
    views.set(id, check);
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
