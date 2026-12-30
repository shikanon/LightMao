const { profileKey } = require('./browser-profiles.cjs');
const { WebContentsView, ipcMain, session } = require('electron');
const { join } = require('node:path');
const { BrowserError, browserMessage } = require('./builtin-browser.cjs');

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
  const permissions = new WeakMap();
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
    const current = selected && scope(selected) === scope(target) ? selected : undefined;
    const profile = current?.profile ?? target.profile ?? (target.browserMode === 'isolated'
      ? { id: 'isolated', name: '隔离', userAgent: '' }
      : { id: 'shared', name: '共享', userAgent: '' });
    if ((target.delegated && !current) ||
        (target.browserMode && (target.browserMode === 'isolated') !== (profile.id === 'isolated')))
      throw new BrowserError('请切回当前会话并检查浏览器档案。');
    return { ...target, profile };
  }
  let current;
  function send(message) {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:browser-event', message);
  }
  // A hidden application can keep its active agent tab laid out. Switching
  // conversations, collapsing the panel or covering it with a modal still
  // invalidates that layout and its controls.
  function mounted(record) {
    const win = getWindow();
    return (
      !!record.view &&
      current === record &&
      !!record.rect &&
      !!win && !win.isDestroyed() &&
      !record.view.webContents.isDestroyed()
    );
  }
  function visible(record) {
    return mounted(record) && getWindow().isVisible() && !getWindow().isMinimized();
  }
  function usable(record) {
    return visible(record) || (!!record.child && !record.detached && (mounted(record) ||
      (record.background && !!record.view && !record.view.webContents.isDestroyed())));
  }
  async function waitForLayout(record) {
    const { promise, resolve } = record.mounted;
    // Re-send a lost mount event once while preserving the original page.
    const retry = setTimeout(() => {
      if (record.tab && !mounted(record) && records.has(record.token) &&
          selected && scope(selected) === scope(record.tab.target)) send(record.tab);
    }, 1500);
    const timer = setTimeout(resolve, 8000);
    await promise;
    clearTimeout(retry);
    clearTimeout(timer);
    if (!usable(record))
      throw new BrowserError('网页面板未挂载。请核对当前会话及选中的网页标签是否已关闭或被弹窗遮挡。');
  }
  function showWindow() {
    const win = getWindow();
    if (!win || win.isDestroyed()) throw Error('窗口已关闭');
    if (win.isMinimized()) win.restore();
    win.show();
  }
  function previewChanged(record) {
    const win = getWindow();
    if (record.tab && win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:computer-preview-changed', record.tab.target.run,
        record.background && !record.detached && !record.routing && records.has(record.token) ? record.token : undefined);
  }
  function bindPermissions(record, view) {
    const win = getWindow();
    const notice = require('./browser-permissions.cjs').bindPermissions(
      view.webContents, win, () => record.view === view && visible(record), undefined, undefined,
      {
        agentActive: () => !!record.child && !record.detached && !record.routing &&
          records.get(record.token) === record && record.view === view,
        changed: () => previewChanged(record),
      },
    );
    permissions.set(view, notice);
    return notice;
  }
  // A human double-click or login handoff is the only way a hidden task may
  // select another chat. Reattach the existing WebContents, never navigate.
  async function reveal(record) {
    if (!record.view || record.detached || !records.has(record.token)) throw Error('标签已关闭');
    const { target } = record.tab;
    if (!selected || scope(selected) !== scope(target))
      await activeProfile({ ...target, delegated: true }, record.token);
    if (!records.has(record.token) || (record.key && selected?.key !== record.key))
      throw new BrowserError('浏览器档案已变化，请重新核对。');
    showWindow();
    if (!mounted(record)) {
      record.mounted = Promise.withResolvers();
      send(record.tab);
      await waitForLayout(record);
    }
    if (!mounted(record)) throw new BrowserError('未能显示原网页，请检查会话。');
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
    if (!rect) {
      recorder.stop(record, '网页已隐藏。');
      if (record.child && !record.detached) record.background = true;
    } else record.background = false;
    if (rect) current = record;
    else if (current === record) current = undefined;
    if (JSON.stringify(record.rect) !== JSON.stringify(rect)) record.runtime.invalidate();
    record.rect = rect;
    if (record.view) {
      if (rect) record.view.setBounds(rect);
      if (!record.child || record.detached || record.routing) record.view.webContents.setAudioMuted(!rect);
      record.view.setVisible(!!rect);
      if (rect) record.mounted.resolve();
      permissions.get(record.view)?.visibilityChanged();
      previewChanged(record);
    }
  }
  function dispose(record) {
    if (records.get(record.token) !== record) return;
    recorder.stop(record, '标签已关闭。');
    records.delete(record.token);
    previewChanged(record);
    if (current === record) current = undefined;
    record.mounted.resolve();
    const win = getWindow();
    for (const view of record.parents || []) {
      if (win && !win.isDestroyed()) win.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    }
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
    // Idle background tabs have no user interface to close. Under pressure
    // reclaim an idle one, never a running, visible or manually opened tab.
    if (records.size >= 16) {
      const idle = [...records.values()].find(r => r.background && r.routing && !r.rect);
      if (idle) dispose(idle);
    }
    if (records.has(token) || records.size >= 16) throw new BrowserError('请先关闭其他网页标签。');
    const key = account && profileKey(environment, account.owner, account.profile, account);
    if (key && (projectUrl.test(url) || clearing.has(key))) throw new BrowserError('当前档案不可用。请检查所选浏览器档案。');
    const partition = key && session.fromPartition(key);
    const record = { token, url, child, key, mounted: Promise.withResolvers() };
    records.set(token, record);
    const close = () => dispose(record);
    const runtime = require('./playtest-worker.cjs').createRuntime({
      manual: !child,
      partition,
      detached: () => record.detached === true,
      agentActive: () => !!child && !record.detached && !record.routing,
      reportError(error) {
        record.error = error;
        if (records.get(token) === record) send({ type: 'error', token, error });
      },
      popup(options, restore) {
        const win = getWindow();
        const parent = record.view;
        const view = new WebContentsView(options);
        const wc = view.webContents;
        const parents = record.parents ??= new Set();
        parents.add(parent);
        parent.setVisible(false);
        record.view = view;
        view.setBounds(parent.getBounds());
        view.setVisible(!!record.rect);
        win.contentView.addChildView(view);
        if (account?.profile.userAgent) wc.setUserAgent(account.profile.userAgent);
        const permissionNotice = bindPermissions(record, view);
        permissions.get(parent)?.visibilityChanged();
        const report = () => {
          if (records.get(token) !== record || record.view !== view || wc.isDestroyed()) return;
          const address = wc.getURL();
          send({ type: 'state', token, address: /^https?:/.test(address) ? address : undefined,
            loading: wc.isLoadingMainFrame(), back: wc.navigationHistory.canGoBack(),
            forward: wc.navigationHistory.canGoForward() });
        };
        for (const name of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page'])
          wc.on(name, report);
        const dismiss = () => { if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false }); };
        wc.once('close', dismiss);
        wc.once('render-process-gone', dismiss);
        wc.once('destroyed', () => {
          parents.delete(view);
          if (records.get(token) !== record) return;
          if (!win.isDestroyed()) win.contentView.removeChildView(view);
          if (record.view !== view) return;
          const previous = [...parents].reverse().find(item => !item.webContents.isDestroyed());
          if (!previous) return close();
          parents.delete(previous);
          record.view = previous;
          if (record.rect) previous.setBounds(record.rect);
          previous.setVisible(!!record.rect);
          restore(previous.webContents);
          permissions.get(previous)?.visibilityChanged();
          previous.webContents.emit('did-stop-loading');
        });
        return {
          webContents: wc, permissionNotice, close: dismiss, destroy: dismiss,
          getContentBounds: () => view.getBounds(), getBounds: () => view.getBounds(),
          isDestroyed: () => wc.isDestroyed(), isVisible: () => record.view === view && visible(record),
          canOperate: () => record.view === view && usable(record),
          canFocus: () => record.view === view && visible(record) && win.isFocused(),
          isMinimized: () => win.isMinimized(),
        };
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
        const permissionNotice = bindPermissions(record, view);
        recorder.attach(record);
        if (account?.profile.userAgent) wc.setUserAgent(account.profile.userAgent);
        view.setVisible(false);
        if (record.background) view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
        win.contentView.addChildView(view);
        wc.once('destroyed', close);
        wc.once('render-process-gone', close);
        const report = () => {
          if (wc.isDestroyed() || record.view !== view || !records.has(token)) return;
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
        if (child && !record.background) await waitForLayout(record);
        return {
          webContents: wc,
          permissionNotice,
          loadURL: (...args) => wc.loadURL(...args),
          isDestroyed: () => wc.isDestroyed(),
          isVisible: () => visible(record),
          canOperate: () => usable(record),
          canFocus: () => visible(record) && win.isFocused(),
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
    for (const event of ['show', 'restore', 'focus'])
      win.on(event, () => permissions.get(current?.view)?.visibilityChanged());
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
            if (r.child && !r.detached && scope(r.tab.target) === scope(selected))
              layout(r, null);
        }
        selected = value ? { ...value, key, token } : undefined;
        if (selected) {
          for (const r of records.values())
            if (r.child && !r.detached && r.key && scope(r.tab.target) === scope(selected) &&
                r.key !== selected.key) dispose(r);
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
      if (op === 'leave' && r.child) return r.detached ? dispose(r) : layout(r, null);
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
          }
          record.routeLinks?.(true);
          permissions.get(record.view)?.visibilityChanged();
          previewChanged(record);
          if (record.detached && !record.rect) dispose(record);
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
          const account = target.entry ? undefined : await activeProfile(target, token);
          record = create(token, args.url, child, account);
          record.background = !!target.background || !selected || scope(selected) !== scope(target);
          record.tab = { type: 'agent', token, target, profile: account?.profile, address: target.entry ? undefined : args.url };
          if (!record.background) send(record.tab);
        }
        if (!record) throw Error('标签已关闭');
        if (op === 'reveal') {
          // Re-select this run's live WebContentsView, even if the sidebar was
          // collapsed or another tab was selected. Never reload a login page.
          if (!record.view) throw Error('标签已关闭');
          if (args.run && args.run !== record.tab.target.run) {
            record.tab.target = { ...record.tab.target, run: args.run, background: args.background };
          }
          record.runtime.invalidate();
          if (args.handoff || !usable(record)) await reveal(record);
          previewChanged(record);
          return reply({ ok: true });
        }
        if (record.routing) {
          const wc = record.view.webContents;
          if (!projectUrl.test(record.url)) wc.setAudioMuted(true);
          record.routeLinks(false);
        }
        const result = await record.runtime.request(input);
        if (record.background && !input.visibilityOnly) previewChanged(record);
        reply({ ok: true, result });
      } catch (error) {
        reply({
          ok: false,
          error: browserMessage(error, input._acted),
          reason: error.browserReason ?? 'panel-operation-failed',
          stage: error.browserStage ?? op,
          filesDispatched: input._filesDispatched,
          outcome: input._acted ? 'unknown' : 'not_executed',
        });
        if (op === 'init' && record) dispose(record);
      }
    });
  }
  async function preview(op, run, token) {
    const record = [...records.values()].find(r => r.background && !r.routing && !r.detached &&
      r.tab?.target.run === run && r.view && !r.view.webContents.isDestroyed());
    if (!record) return;
    if (op === 'focus') {
      if (token !== record.token || waiting.has(token)) return false;
      return reveal(record).then(() => true, () => false);
    }
    if (op !== 'read' || token === record.token) return;
    const frame = await record.view.webContents.capturePage().catch(() => undefined);
    if (!records.has(record.token) || record.tab.target.run !== run || record.routing || !record.background) return;
    const data = frame && !frame.isEmpty()
      ? frame.resize({ width: 680 }).toJPEG(68).toString('base64') : undefined;
    return { name: '内置浏览器', token: record.token, native: true, data,
      ...(permissions.get(record.view)?.waitingForTab() && { permissionPending: true }) };
  }
  return { register, connect, preview };
}
module.exports = { browserPanels, frameForPreview };
