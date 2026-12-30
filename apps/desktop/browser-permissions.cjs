// One session can host several tabs. Device grants belong to a site in one
// tab only. Page code never receives the list of available desktop sources.
const names = {
  video: '摄像头',
  audio: '麦克风',
  geolocation: '位置',
  notifications: '通知',
  'clipboard-read': '读取剪贴板',
};
const ordinary = new Set(['fullscreen', 'clipboard-sanitized-write']);
const sessions = new WeakMap();

function webOrigin(value) {
  const url = URL.parse(value ?? '');
  return url && ['http:', 'https:'].includes(url.protocol) ? url.origin : undefined;
}

function installPermissions(session) {
  if (sessions.has(session)) return sessions.get(session);
  const tabs = new Map();
  sessions.set(session, tabs);
  session.setPermissionCheckHandler((wc, permission, origin, details) => {
    const tab = tabs.get(wc?.id);
    if (!tab) return false;
    if (ordinary.has(permission)) return true;
    return tab.check(permission, webOrigin(origin), details?.mediaType);
  });
  session.setPermissionRequestHandler((wc, permission, done, details) => {
    const tab = tabs.get(wc?.id);
    if (!tab) return done(false);
    if (ordinary.has(permission)) return done(true);
    void tab
      .request(permission, details ?? {})
      .then(done, () => done(false))
      .catch(() => {});
  });
  session.setDisplayMediaRequestHandler(
    (request, done) => {
      const tab = [...tabs.values()].find((t) => t.owns(request.frame));
      if (!tab) return done(null);
      void tab
        .display(request)
        .then(done, () => done(null))
        .catch(() => {});
    },
    { useSystemPicker: false },
  );
  return tabs;
}

async function askSite(win, origin, devices, signal) {
  const { dialog, systemPreferences, shell } = require('electron');
  const label = devices.map((d) => names[d]).join('、');
  const result = await dialog.showMessageBox(win, {
    type: 'question',
    title: '轻喵 · 网站权限',
    message: origin + ' 请求使用' + label,
    detail: '仅允许当前网页标签使用。切换站点或关闭标签后需重新授权。',
    buttons: ['允许', '不允许'],
    defaultId: 1,
    cancelId: 1,
    signal,
  });
  if (result.response !== 0 || signal.aborted) return false;
  if (process.platform === 'darwin') {
    for (const device of devices) {
      if (device !== 'video' && device !== 'audio') continue;
      const type = device === 'video' ? 'camera' : 'microphone';
      if (signal.aborted) return false;
      if (await systemPreferences.askForMediaAccess(type)) continue;
      if (signal.aborted) return false;
      const { response } = await dialog.showMessageBox(win, {
        type: 'info',
        message: '系统未允许轻喵使用' + names[device],
        detail: '在「隐私与安全」中开启后会继续原请求。若系统要求重启，请先完成重启。',
        signal,
        buttons: ['打开系统设置', '取消'],
        cancelId: 1,
      });
      if (response || signal.aborted) return false;
      await shell.openExternal(require('./system-permissions.cjs').privacyURL(type));
      const deadline = Date.now() + 120000;
      while (!signal.aborted && systemPreferences.getMediaAccessStatus(type) !== 'granted') {
        if (Date.now() >= deadline) return false;
        await require('node:timers/promises').setTimeout(500, undefined, { signal });
      }
      if (signal.aborted) return false;
    }
  }
  return true;
}

function bindPermissions(
  wc,
  win,
  visible,
  ask = askSite,
  pick = (win, signal, origin) =>
    require('./skill-recording.cjs').chooseSource(win, signal, origin),
  { agentActive, changed } = {},
) {
  const tabs = installPermissions(wc.session);
  const id = wc.id;
  const grants = new Set();
  const pending = new Set();
  const deferred = new Set();
  let controller = new AbortController(),
    note,
    picking = false,
    queue = Promise.resolve();
  const origin = () => !wc.isDestroyed() && webOrigin(wc.getURL());
  const owns = (frame) => !!frame && !wc.isDestroyed() && wc.mainFrame === frame;
  const reset = () => {
    controller.abort();
    controller = new AbortController();
    grants.clear();
    pending.clear();
    note = undefined;
  };
  let committed = origin();
  wc.on('did-navigate', (_event, url) => {
    const site = webOrigin(url);
    if (committed !== site) reset();
    committed = site;
  });
  wc.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument && webOrigin(event.url) !== origin()) reset();
  });
  wc.once('destroyed', () => {
    reset();
    tabs.delete(id);
  });
  const current = (site, signal) => !!site && !signal.aborted && site === origin() && visible();
  const hidden = '网站正在等待设备授权。请双击预览或打开原网页标签进行选择。';
  const canPrompt = (site, signal) => current(site, signal) && (win.isFocused?.() ?? true);
  // Browser code must never raise a window or switch chats. Keep the original
  // Chromium callback alive until the user actually brings this tab forward.
  const ensureVisible = async (site, signal) => {
    if (canPrompt(site, signal)) return true;
    if (signal.aborted || !site || site !== origin() || !agentActive?.()) return false;
    note = hidden;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        deferred.delete(resume);
        const ok = !!agentActive() && canPrompt(site, signal);
        if (!deferred.size && !signal.aborted)
          note = ok ? undefined : '未完成网站权限选择。请在原网页打开时再申请。';
        resolve(ok);
        changed?.();
      };
      const resume = () => {
        if (!agentActive() || canPrompt(site, signal)) finish();
      };
      const timer = setTimeout(finish, 120000);
      signal.addEventListener('abort', finish, { once: true });
      deferred.add(resume);
      changed?.();
    });
  };
  const track = async task => {
    const token = {};
    pending.add(token);
    try { return await task(); }
    finally { pending.delete(token); }
  };
  const tab = {
    owns,
    check(permission, site, mediaType) {
      if (!site || site !== origin() || !visible()) return false;
      if (permission === 'display-capture') return visible();
      if (permission === 'media') return grants.has(mediaType);
      return grants.has(permission);
    },
    request(permission, details) { return track(() => this.ask(permission, details)); },
    async ask(permission, details) {
      const site = webOrigin(details.securityOrigin || details.requestingUrl || wc.getURL());
      const { signal } = controller;
      if (details.isMainFrame === false || !site || site !== origin()) return false;
      if (permission === 'display-capture') return ensureVisible(site, signal); // A picker still has to return a source.
      const devices = permission === 'media' ? details.mediaTypes : [permission];
      if (!devices?.length || devices.some((d) => !Object.hasOwn(names, d))) return false;
      const run = async () => {
        if (!canPrompt(site, signal) && permission !== 'media') return false;
        if (!await ensureVisible(site, signal) || !canPrompt(site, signal)) return false;
        const missing = devices.filter((d) => !grants.has(d));
        if (!missing.length) { note = undefined; return true; }
        const allowed = await ask(win, site, missing, signal);
        if (!current(site, signal)) return false;
        note = allowed
          ? undefined
          : '网站未获得' + missing.map((d) => names[d]).join('、') + '权限，请勿反复申请。';
        if (allowed) for (const device of missing) grants.add(device);
        return allowed;
      };
      const result = queue.then(run);
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    display(request) { return track(() => this.share(request)); },
    async share(request) {
      const { signal } = controller;
      const site = webOrigin(request.securityOrigin);
      if (picking || !request.videoRequested || !request.userGesture || !owns(request.frame))
        return null;
      if (!await ensureVisible(site, signal) || !canPrompt(site, signal) || !owns(request.frame) || picking) return null;
      picking = true;
      try {
        const source = await pick(win, signal, site);
        if (!current(site, signal) || !owns(request.frame)) return null;
        note = source ? undefined : '未选择共享来源，未向网页发送画面。';
        return source ? { video: source } : null;
      } finally {
        picking = false;
      }
    },
  };
  tabs.set(id, tab);
  return Object.assign(() => note, {
    pending: () => pending.size > 0,
    waitingForTab: () => deferred.size > 0,
    visibilityChanged: () => { for (const resume of deferred) resume(); },
  });
}

module.exports = { bindPermissions, installPermissions };
