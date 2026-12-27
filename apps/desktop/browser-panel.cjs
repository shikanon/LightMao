const { profileKey } = require('./browser-profiles.cjs');
const { WebContentsView, ipcMain, session } = require('electron');
const { join } = require('node:path');
const { browserMessage } = require('./builtin-browser.cjs');

const channels = new WeakMap();
const projectUrl = /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\//;
function frameForPreview(win, url) {
  const record = [...(channels.get(win)?.values() || [])].find(
    (r) => !r.child && r.url === url && r.view?.webContents.getURL() === url,
  );
  return record?.view.webContents.mainFrame;
}

// Public tabs can share a profile, but each view has its own controller.
function browserPanels(getWindow, trusted, environment) {
  const records = new Map();
  const recorder = require('./browser-recording.cjs').createBrowserRecorder({ send, visible });
  const clearing = new Set();
  let selected;
  const waiting = new Map();
  const scope = target => JSON.stringify([target.owner, target.project, target.session]);
  // Only the active LightMao conversation can mount a visible panel. A delegated
  // run first asks the host to switch chats, then waits for that chat's profile.
  async function activeProfile(target, token) {
    if (target.delegated && (!selected || scope(selected) !== scope(target))) {
      const mounted = Promise.withResolvers();
      waiting.set(token, { scope: scope(target), resolve: mounted.resolve });
      const timer = setTimeout(mounted.resolve, 8000);
      try {
        send({ type: 'activate', token, target });
        await mounted.promise;
        if (waiting.get(token)?.cancelled || !waiting.has(token)) throw Error('网页请求已取消');
      } finally {
        clearTimeout(timer);
        waiting.delete(token);
      }
    }
    if (
      !selected ||
      scope(selected) !== scope(target) ||
      (target.browserMode &&
        (target.browserMode === 'isolated') !== (selected.profile.id === 'isolated'))
    )
      throw Error('请切回当前会话并检查浏览器档案');
    return selected;
  }
  let current;
  function send(message) {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:browser-event', message);
  }
  function visible(record) {
    const win = getWindow();
    return (
      !!record.view &&
      current === record &&
      !!record.rect &&
      !win.isDestroyed() &&
      win.isVisible() &&
      !win.isMinimized() &&
      !record.view.webContents.isDestroyed()
    );
  }
  async function waitForLayout(record) {
    const { promise, resolve } = record.mounted;
    const timer = setTimeout(resolve, 8000);
    await promise;
    clearTimeout(timer);
    if (!visible(record)) throw Error('未显示网页标签');
  }
  function showWindow() {
    const win = getWindow();
    if (!win || win.isDestroyed()) throw Error('窗口已关闭');
    if (win.isMinimized()) win.restore();
    win.show();
  }
  function layout(record, rect) {
    const win = getWindow();
    if (rect) {
      const scale = win.webContents.getZoomFactor();
      const bounds = win.getContentBounds();
      const [x, y, w, h] = ['x', 'y', 'width', 'height'].map((k) => Math.round(rect[k] * scale));
      if (
        ![x, y, w, h].every(Number.isSafeInteger) ||
        x < 0 ||
        y < 40 ||
        w <= 0 ||
        h <= 0 ||
        x + w > bounds.width + 2 ||
        y + h > bounds.height + 2
      )
        rect = null;
      else
        rect = {
          x,
          y,
          width: Math.min(bounds.width - x, w),
          height: Math.min(bounds.height - y, h),
        };
    }
    if (current && current !== record && rect) layout(current, null);
    if (!rect) recorder.stop(record, '网页已隐藏。');
    if (rect) current = record;
    else if (current === record) current = undefined;
    if (JSON.stringify(record.rect) !== JSON.stringify(rect)) record.runtime.invalidate();
    record.rect = rect;
    if (record.view) {
      if (rect) record.view.setBounds(rect);
      if (!record.child || record.detached || record.routing) record.view.webContents.setAudioMuted(!rect);
      record.view.setVisible(!!rect);
      if (rect) record.mounted.resolve();
    }
  }
  function dispose(record) {
    if (records.get(record.token) !== record) return;
    recorder.stop(record, '标签已关闭。');
    records.delete(record.token);
    if (current === record) current = undefined;
    record.mounted.resolve();
    const win = getWindow();
    if (record.view) {
      if (win && !win.isDestroyed()) win.contentView.removeChildView(record.view);
      const wc = record.view.webContents;
      if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
    }
    send({ type: 'closed', token: record.token });
    if (record.child) {
      try {
        record.child.postMessage({ browser: 'closed', token: record.token });
      } catch {}
    }
  }
  function create(token, url, child, account) {
    if (records.has(token) || records.size >= 16) throw Error('请先关闭其他网页标签。');
    const key = account && profileKey(environment, account.owner, account.profile, account);
    if (key && (projectUrl.test(url) || clearing.has(key))) throw Error('当前档案不可用');
    const partition = key && session.fromPartition(key);
    const record = { token, url, child, key, mounted: Promise.withResolvers() };
    records.set(token, record);
    const close = () => dispose(record);
    const runtime = require('./playtest-worker.cjs').createRuntime({
      manual: !child,
      partition,
      detached: () => record.detached === true,
      reportError(error) {
        record.error = error;
        if (records.get(token) === record) send({ type: 'error', token, error });
      },
      async attach(partition) {
        const win = getWindow();
        if (records.get(token) !== record || !win || win.isDestroyed()) throw Error('标签已关闭');
        const view = new WebContentsView({
          webPreferences: {
            session: partition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            devTools: false,
            disableDialogs: true,
            spellcheck: false,
            navigateOnDragDrop: false,
            webSecurity: true,
            backgroundThrottling: false,
            preload: join(__dirname, 'browser-link-preload.cjs'),
          },
        });
        record.view = view;
        const wc = view.webContents;
        recorder.attach(record);
        if (account?.profile.userAgent) wc.setUserAgent(account.profile.userAgent);
        view.setVisible(false);
        win.contentView.addChildView(view);
        wc.once('destroyed', close);
        wc.once('render-process-gone', close);
        const report = () => {
          if (wc.isDestroyed() || !records.has(token)) return;
          const address = wc.getURL();
          const remote = /^https?:/.test(address) && !projectUrl.test(address);
          const history = wc.navigationHistory;
          send({
            type: 'state',
            token,
            address: remote ? address : undefined,
            local: projectUrl.test(address) ? address.replace(projectUrl, '') : undefined,
            loading: wc.isLoadingMainFrame(),
            back: history.canGoBack(),
            forward: history.canGoForward(),
          });
        };
        for (const event of [
          'did-start-loading',
          'did-stop-loading',
          'did-navigate',
          'did-navigate-in-page',
        ])
          wc.on(event, report);
        wc.on('did-fail-load', (_event, code, _description, _url, main) => {
          if (main && code !== -3 && !record.error)
            send({ type: 'error', token, error: '网页加载失败，请检查地址或网络连接。' });
        });
        record.routeLinks = (enabled) => {
          record.routing = enabled;
          if (!wc.isDestroyed()) wc.send('lightmao:route-links', enabled);
        };
        wc.on('dom-ready', () => record.routeLinks(record.routing ?? !child));
        wc.ipc.on('lightmao:follow-link', (event, target) => {
          if (
            !record.routing ||
            !visible(record) ||
            event.senderFrame !== wc.mainFrame ||
            typeof target !== 'string' ||
            target.length > 2048
          )
            return;
          const prefix = url.match(projectUrl)?.[0];
          if (prefix && target.startsWith(prefix))
            send({ type: 'link', token, local: target.slice(prefix.length) });
          else if (/^https?:\/\//i.test(target)) send({ type: 'link', token, address: target });
        });
        if (record.rect) {
          view.setBounds(record.rect);
          view.setVisible(true);
          record.mounted.resolve();
        }
        // Wait for the real layout before measuring controls or claiming visibility.
        if (child) await waitForLayout(record);
        return {
          webContents: wc,
          loadURL: (...args) => wc.loadURL(...args),
          isDestroyed: () => wc.isDestroyed(),
          isVisible: () => visible(record),
          isMinimized: () => win.isMinimized(),
          getContentBounds: () => view.getBounds(),
          getBounds: () => view.getBounds(),
          destroy: close,
          close,
        };
      },
    });
    record.runtime = runtime;
    return record;
  }
  function register() {
    const win = getWindow();
    channels.set(win, records);
    for (const event of ['hide', 'close', 'minimize'])
      win.on(event, () => recorder.stop(undefined, '窗口已隐藏。'));
    const clear = () => {
      selected = undefined;
      for (const pending of waiting.values()) pending.resolve();
      waiting.clear();
      for (const record of records.values()) dispose(record);
    };
    win.on('closed', () => {
      clear();
      ipcMain.removeHandler('lightmao:browser-panel');
    });
    win.webContents.on('render-process-gone', clear);
    win.webContents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) clear();
    });
    ipcMain.handle('lightmao:browser-panel', (event, op, token, value) => {
      trusted(event);
      if (typeof token !== 'string' || !/^[\da-f-]{36}$/.test(token)) throw Error('无效标签');
      if (op === 'profile-select') {
        const key = value && profileKey(environment, value.owner, value.profile, value);
        if (!value && selected?.token !== token) return;
        if (selected && (!value || selected.key !== key || scope(selected) !== scope(value))) {
          recorder.stop(undefined, '会话或浏览器档案已切换。');
          for (const r of records.values())
            if (r.child && !r.detached && r.key === selected.key &&
                scope(r.tab.target) === scope(selected)) dispose(r);
        }
        selected = value ? { ...value, key, token } : undefined;
        if (selected) {
          for (const pending of waiting.values())
            if (pending.scope === scope(selected)) pending.resolve();
        }
        return;
      }
      if (op === 'profile-clear') {
        const key = profileKey(environment, value.owner, value.profile, value);
        if (clearing.has(key) || [...records.values()].some(r => r.key === key))
          throw Error('请先关闭使用此档案的网页标签');
        clearing.add(key);
        return session.fromPartition(key).clearData().finally(() => clearing.delete(key));
      }
      if (op === 'open' || op === 'preview') {
        const account = op === 'open' && value?.profile ? value : undefined;
        if (op === 'open' && !account) throw Error('缺少浏览器档案');
        if (account) value = account.url;
        if (
          typeof value !== 'string' ||
          value.length > 4096 ||
          !/^https?:\/\//.test(value) ||
          projectUrl.test(value) !== (op === 'preview')
        )
          throw Error('仅支持项目网页或公开网址。');
        const record = create(token, value, undefined, account);
        void record.runtime.request({ op: 'init', url: value }).catch((error) => {
          if (records.has(token))
            send({ type: 'error', token, error: browserMessage(error, false) });
        });
        return;
      }
      const r = records.get(token);
      if (typeof op === 'string' && op.startsWith('record-')) return recorder.command(r, op);
      if (!r) return;
      if (op === 'layout') return layout(r, value);
      if (op === 'close') return dispose(r);
      const wc = r.view?.webContents;
      if (!wc || wc.isDestroyed() || !visible(r)) return;
      const history = wc.navigationHistory;
      r.runtime.invalidate();
      if (op === 'back' && history.canGoBack()) history.goBack();
      if (op === 'forward' && history.canGoForward()) history.goForward();
      if (op === 'reload') wc.reload();
    });
  }
  function connect(child) {
    child.once('exit', () => {
      for (const r of records.values()) if (r.child === child) dispose(r);
    });
    child.on('message', async (message) => {
      if (!['command', 'release', 'idle', 'detach'].includes(message?.browser)) return;
      const { token, id, op, target, args } = message;
      let record = records.get(token);
      if (record && (record.child !== child || record.detached)) return;
      if (message.browser === 'detach' || message.browser === 'idle') {
        if (record) {
          record.detached = message.browser === 'detach';
          if (record.view && !projectUrl.test(record.url)) {
            const wc = record.view.webContents;
            wc.setAudioMuted(!visible(record));
            if (wc.debugger.isAttached())
              void wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
          }
          record.routeLinks?.(true);
        }
        return;
      }
      if (message.browser === 'release') {
        const pending = waiting.get(token);
        if (pending) {
          pending.cancelled = true;
          pending.resolve();
        }
        if (record) dispose(record);
        return;
      }
      const reply = (data) => {
        try {
          child.postMessage({ browser: 'reply', token, id, ...data });
        } catch {}
      };
      const input = { ...args, op };
      try {
        if (op === 'init') {
          if (record) throw Error('重复打开');
          if (args.reveal) showWindow();
          const account = target.entry ? undefined : await activeProfile(target, token);
          record = create(token, args.url, child, account);
          record.tab = { type: 'agent', token, target, profile: account?.profile, address: target.entry ? undefined : args.url };
          send(record.tab);
        }
        if (!record) throw Error('标签已关闭');
        if (op === 'reveal') {
          // Re-select this run's live WebContentsView, even if the sidebar was
          // collapsed or another tab was selected. Never reload a login page.
          if (!record.view) throw Error('标签已关闭');
          showWindow();
          record.runtime.invalidate();
          if (!visible(record)) {
            record.mounted = Promise.withResolvers();
            send(record.tab);
            await waitForLayout(record);
          }
          return reply({ ok: true });
        }
        if (record.routing) {
          const wc = record.view.webContents;
          if (!projectUrl.test(record.url)) {
            wc.setAudioMuted(true);
            await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', {
              enabled: true, cancel: true,
            });
          }
          record.routeLinks(false);
        }
        const result = await record.runtime.request(input);
        reply({ ok: true, result });
      } catch (error) {
        reply({
          ok: false,
          error: browserMessage(error, input._acted),
          outcome: input._acted ? 'unknown' : 'not_executed',
        });
        if (op === 'init' && record) dispose(record);
      }
    });
  }
  return { register, connect };
}
module.exports = { browserPanels, frameForPreview };
