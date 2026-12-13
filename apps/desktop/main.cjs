if (process.argv.includes('--lightmao-playtest-worker')) {
  require('./playtest-worker.cjs');
} else {
  const {
    app,
    BrowserWindow,
    utilityProcess,
    ipcMain,
    dialog,
    shell,
    Tray,
    Menu,
    nativeImage,
    powerMonitor,
    screen,
  } = require('electron');
  const { resolve, join } = require('node:path');
  const { readFileSync, writeFileSync, renameSync, mkdirSync } = require('node:fs');
  const { createDesktopServer } = require('./proxy.cjs');
  const { registerDesktopActions } = require('./actions.cjs');
  const { BackendSettings, backendURL, namespace, probeBackend } = require('./backend.cjs');
  const { installApplicationMenu } = require('./menu.cjs');
  const { createDesktopPet } = require('./desktop-pet.cjs');
  const { activeProfile, readAppearance, validateAppearance } = require('./appearance.cjs');
  const { skinLogo } = require('./skin-logo.mjs');
  const windowColors = require('./window-colors.json');
  // Desktop child processes must not inherit server-only credentials.
  for (const key of Object.keys(process.env))
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_|WECHAT_PAY_|LIGHTMAO_BILLING_)/.test(key))
      delete process.env[key];
  const root = resolve(__dirname, '../..');
  app.setName('LightMao');
  if (process.platform === 'win32') app.setAppUserModelId('dev.lightmao.desktop');
  if (app.isPackaged) app.setPath('userData', join(app.getPath('appData'), 'LightMao Desktop'));
  if (process.env.LIGHTMAO_USER_DATA_DIR)
    app.setPath('userData', resolve(process.env.LIGHTMAO_USER_DATA_DIR));
  const backendSettings = new BackendSettings(app.getPath('userData'));
  let storedBackend = { url: '', revision: 0 },
    configurationError = '';
  try {
    storedBackend = backendSettings.read();
  } catch (error) {
    configurationError = error.message;
  }
  const managedBackend = !!process.env.LIGHTMAO_API_URL;
  const apiBase = managedBackend
    ? backendURL(process.env.LIGHTMAO_API_URL)
    : storedBackend.url ||
      (app.isPackaged ? undefined : `http://127.0.0.1:${process.env.API_PORT || 4318}`);
  const scopedBackend = app.isPackaged || !!storedBackend.url;
  let agentBase = app.isPackaged ? undefined : `http://127.0.0.1:${process.env.AGENT_PORT || 4319}`;
  let changingBackend = false;
  let win,
    tray,
    desktopPet,
    server,
    origin,
    shutdown,
    shuttingDown = false,
    quitAllowed = false,
    resumeAt;
  const children = new Map();
  const settingsPath = join(app.getPath('userData'), 'desktop-settings.json');
  let desktopSettings = {};
  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) desktopSettings = saved;
  } catch {}
  const appearance = readAppearance(desktopSettings);
  delete desktopSettings.skin;
  delete desktopSettings.workspaceBackground;
  desktopSettings.appearance = appearance;
  const uiSkin = () => activeProfile(desktopSettings.appearance).palette;
  const uiLogo = () => skinLogo(activeProfile(desktopSettings.appearance));
  const captionStyle = () => ({ height: 30, ...windowColors[uiSkin()] });
  let keepRunning = desktopSettings.keepRunning !== false;
  const dataDir =
    process.env.LIGHTMAO_DATA_DIR ||
    (scopedBackend
      ? join(app.getPath('userData'), 'workspaces', apiBase ? namespace(apiBase) : 'pending')
      : resolve(root, '.lightmao'));
  async function ready(url, name) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (!response.ok) return false;
      const value = await response.json();
      return name === 'api'
        ? value.service === 'LightMao API'
        : value.framework?.startsWith('Pi Agent');
    } catch {
      return false;
    }
  }
  async function control(path, body = {}) {
    const key = readFileSync(join(dataDir, 'desktop-control.key'));
    if (key.length !== 32) throw new Error('Desktop control unavailable');
    const response = await fetch(`${agentBase}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lightmao-Desktop-Key': key.toString('hex'),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw Object.assign(new Error(detail.error || 'Local service control failed'), {
        status: response.status,
      });
    }
  }
  async function startPackagedAgent(env) {
    const child = utilityProcess.fork(resolve(root, 'dist/agent/index.js'), [], {
      cwd: root,
      env: { ...env, AGENT_PORT: '0' },
      stdio: 'pipe',
      serviceName: 'LightMao agent',
    });
    children.set('agent', child);
    child.stdout.on('data', (data) => process.stdout.write(data));
    child.stderr.on('data', (data) => process.stderr.write(data));
    child.on('exit', () => {
      if (children.get('agent') === child) children.delete('agent');
    });
    return new Promise((done, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('本地 Agent 启动超时'));
      }, 15000);
      const exit = () => {
        clearTimeout(timer);
        reject(new Error('本地 Agent 启动失败'));
      };
      child.once('exit', exit);
      child.on('message', (value) => {
        if (
          value?.type !== 'lightmao:ready' ||
          value.service !== 'agent' ||
          !Number.isInteger(value.port) ||
          value.port < 1 ||
          value.port > 65535
        )
          return;
        clearTimeout(timer);
        child.removeListener('exit', exit);
        done(`http://127.0.0.1:${value.port}`);
      });
    });
  }
  async function ensureService(name, url, env) {
    if (shuttingDown) throw new Error('桌面正在退出');
    if (await ready(url, name)) return;
    if (shuttingDown) throw new Error('桌面正在退出');
    const child = utilityProcess.fork(resolve(root, `dist/${name}/index.js`), [], {
      cwd: root,
      env,
      stdio: 'pipe',
      serviceName: `LightMao ${name}`,
    });
    children.set(name, child);
    child.stdout.on('data', (data) => process.stdout.write(data));
    child.stderr.on('data', (data) => process.stderr.write(data));
    child.on('exit', () => {
      if (children.get(name) === child) children.delete(name);
    });
    const attempts = process.platform === 'win32' ? 240 : 80;
    for (let i = 0; i < attempts; i++) {
      if (shuttingDown) throw new Error('桌面正在退出');
      if (await ready(url, name)) return;
      if (!children.has(name)) throw new Error(`${name} exited during startup`);
      await new Promise((done) => setTimeout(done, 150));
    }
    throw new Error(`${name} failed to start`);
  }
  function initialWindowBounds() {
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    // Leave 24 logical pixels on each side when the minimum size permits.
    const width = Math.min(1200, Math.max(900, area.width - 48), area.width);
    const height = Math.min(800, Math.max(640, area.height - 48), area.height);
    return {
      width,
      height,
      x: area.x + Math.floor((area.width - width) / 2),
      y: area.y + Math.floor((area.height - height) / 2),
    };
  }
  function openWindow() {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function updateMenu() {
    if (!tray) return;
    const pet = desktopPet?.getPreferences();
    function changePet(change) {
      try {
        desktopPet.update(change);
      } catch (error) {
        console.error(error.message);
        updateMenu();
      }
    }
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开轻喵', click: openWindow },
        {
          label: '显示桌面宠物',
          type: 'checkbox',
          checked: pet?.enabled ?? false,
          click: (item) => changePet({ enabled: item.checked }),
        },
        {
          label: '桌宠选项',
          enabled: !!pet,
          submenu: [
            {
              label: '大小',
              submenu: [['small', '小'], ['medium', '中'], ['large', '大']].map(([size, label]) => ({
                label,
                type: 'radio',
                checked: pet?.size === size,
                click: () => changePet({ size }),
              })),
            },
            {
              label: '始终置顶', type: 'checkbox', checked: pet?.alwaysOnTop ?? true,
              click: (item) => changePet({ alwaysOnTop: item.checked }),
            },
            {
              label: '互动动作', type: 'checkbox', checked: pet?.reactToActivity ?? true,
              click: (item) => changePet({ reactToActivity: item.checked }),
            },
          ],
        },
        {
          label: '关闭窗口后继续运行',
          type: 'checkbox',
          checked: keepRunning,
          click: (item) => setKeepRunning(item.checked),
        },
        { type: 'separator' },
        { label: '退出轻喵（停止本地任务）', click: () => app.quit() },
      ]),
    );
    tray.setToolTip(`轻喵 · ${keepRunning ? '关闭窗口后继续运行' : '关闭窗口后退出'}`);
  }
  function saveDesktopSettings(changes) {
    const next = { ...desktopSettings, ...changes };
    mkdirSync(app.getPath('userData'), { recursive: true, mode: 0o700 });
    const temporary = settingsPath + '.tmp';
    writeFileSync(temporary, JSON.stringify(next) + '\n', { mode: 0o600 });
    renameSync(temporary, settingsPath);
    desktopSettings = next;
  }
  function setKeepRunning(value) {
    if (typeof value !== 'boolean') throw new Error('Invalid background setting');
    if (value && !tray) throw new Error('系统托盘不可用，无法开启后台运行');
    saveDesktopSettings({ keepRunning: value });
    keepRunning = value;
    updateMenu();
  }
  function appIcon(logo = uiLogo(), validate = false) {
    if (logo.startsWith('data:')) {
      const image = nativeImage.createFromDataURL(logo);
      if (!image.isEmpty()) return image;
      if (validate) throw new Error('应用图标无法读取');
      logo = 'lightmao-silhouette';
    }
    if (process.platform === 'win32') {
      const icons = {
        'lightmao-silhouette': 'icon.ico',
        lightmao: 'icon-blue.ico',
        'lightmao-coral': 'icon-coral.ico',
      };
      return join(__dirname, icons[logo]);
    }
    if (process.platform === 'darwin' && logo !== 'lightmao-silhouette')
      return join(
        app.isPackaged ? process.resourcesPath : join(root, 'apps/web/src/assets'),
        logo === 'lightmao-coral' ? 'lightmao-logo-coral.png' : 'lightmao-logo-45.png',
      );
    return join(root, 'dist/web/assets', `${logo}.png`);
  }
  function trayIcon(path) {
    if (process.platform !== 'darwin') return path;
    const logo = typeof path === 'string' ? nativeImage.createFromPath(path) : path;
    const icon = logo.resize({ width: 18, quality: 'best' });
    icon.addRepresentation({
      scaleFactor: 2,
      buffer: logo.resize({ width: 36, quality: 'best' }).toPNG(),
    });
    return icon;
  }
  function trusted(event) {
    if (
      !win ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      new URL(event.senderFrame.url).origin !== origin
    )
      throw new Error('Untrusted desktop caller');
  }
  async function status() {
    const agentOnline = !!agentBase && !!(await ready(`${agentBase}/local/health`, 'agent'));
    return {
      keepRunning,
      trayAvailable: !!tray && !tray.isDestroyed(),
      agentOnline,
      ownsAgent: children.has('agent'),
      resumeAt,
    };
  }
  function backendStatus() {
    let revision = storedBackend.revision;
    try {
      revision = backendSettings.read().revision;
    } catch {}
    return {
      url: apiBase || '',
      configured: !!apiBase,
      revision,
      readOnly:
        managedBackend || !!process.env.LIGHTMAO_DATA_DIR || (!!apiBase && !children.has('agent')),
      managed: managedBackend,
      packaged: app.isPackaged,
      error: configurationError,
    };
  }
  async function changeBackend(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((key) => !['url', 'revision'].includes(key))
    )
      throw Object.assign(new Error('连接设置参数无效'), { status: 400 });
    if (backendStatus().readOnly)
      throw Object.assign(new Error('当前连接由启动配置或独立服务管理，请调整启动配置后重新打开'), {
        status: 409,
      });
    if (changingBackend) throw Object.assign(new Error('应用正在切换连接'), { status: 409 });
    changingBackend = true;
    let prepared = false;
    try {
      const probe = await probeBackend(input.url);
      if (probe.url === apiBase) {
        changingBackend = false;
        return { changed: false, restart: false };
      }
      if (children.has('agent')) {
        await control('/local/native/prepare-shutdown', { requireIdle: true });
        prepared = true;
      }
      const saved = backendSettings.save(probe.url, input.revision);
      if (saved.changed)
        setTimeout(() => {
          app.relaunch();
          app.quit();
        }, 100);
      else changingBackend = false;
      return { ...saved, restart: saved.changed };
    } catch (error) {
      changingBackend = false;
      if (prepared)
        setTimeout(() => {
          app.relaunch();
          app.quit();
        }, 100);
      throw error;
    }
  }
  function resume() {
    resumeAt = new Date().toISOString();
    void control('/local/native/wake').catch(() => {});
  }
  async function drain() {
    // Stop renderer polling and upstream proxy streams before waiting for Fastify
    // to drain. Leaving those clients alive can keep app.close() pending.
    server?.closeAllConnections();
    server?.close();
    win?.destroy();
    tray?.destroy();
    if (children.has('agent')) await control('/local/native/prepare-shutdown').catch(() => {});
    for (const name of ['agent', 'api']) {
      const child = children.get(name);
      if (!child) continue;
      await new Promise((done) => {
        const timer = setTimeout(() => {
          console.error(`${name} shutdown exceeded its deadline; terminating the owned process`);
          child.kill();
        }, 5000);
        const force = setTimeout(() => {
          if (child.pid)
            try {
              process.kill(child.pid, 'SIGKILL');
            } catch {}
        }, 10000);
        child.once('exit', () => {
          clearTimeout(timer);
          clearTimeout(force);
          done();
        });
        try {
          child.postMessage({ type: 'lightmao:shutdown' });
        } catch {
          child.kill();
        }
      });
    }
  }
  module.exports.runtime = { status, setKeepRunning, openWindow, resume };
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('second-instance', openWindow);
    app.on('activate', openWindow);
    app.on('window-all-closed', () => {
      if (!keepRunning) app.quit();
    });
    app.on('before-quit', (event) => {
      if (quitAllowed) return;
      event.preventDefault();
      shuttingDown = true;
      if (!shutdown) {
        desktopPet?.dispose();
        shutdown = drain().finally(() => {
          quitAllowed = true;
          app.quit();
        });
      }
    });
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());
    app
      .whenReady()
      .then(async () => {
        if (process.platform === 'darwin') app.dock.setIcon(appIcon());
        const setWorkspaceMenuEnabled = installApplicationMenu((action) => {
          if (!win || win.isDestroyed() || shuttingDown) return;
          openWindow();
          win.webContents.send('lightmao:file-menu-action', action);
        });
        const env = { ...process.env, LIGHTMAO_DATA_DIR: dataDir };
        if (apiBase && !managedBackend && !storedBackend.url && !app.isPackaged)
          await ensureService('api', `${apiBase}/api/health`, env);
        const localEnv = {
          ...env,
          LIGHTMAO_API_URL: apiBase,
          LIGHTMAO_SANDBOX_NODE: app.getPath('exe'),
          LIGHTMAO_SANDBOX_NODE_IS_ELECTRON: 'true',
        };
        for (const key of Object.keys(localEnv))
          if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_|WECHAT_PAY_|LIGHTMAO_BILLING_)/.test(key))
            delete localEnv[key];
        if (apiBase) {
          if (app.isPackaged) agentBase = await startPackagedAgent(localEnv);
          else await ensureService('agent', `${agentBase}/local/health`, localEnv);
        }
        if (shuttingDown) return;
        server = createDesktopServer({ webRoot: resolve(root, 'dist/web'), apiBase, agentBase });
        await new Promise((done) => server.listen(0, '127.0.0.1', done));
        origin = `http://127.0.0.1:${server.address().port}`;
        const bounds = initialWindowBounds();
        win = new BrowserWindow({
          ...bounds,
          minWidth: Math.min(900, bounds.width),
          minHeight: Math.min(640, bounds.height),
          title: 'LightMao',
          icon: appIcon(),
          ...(process.platform === 'win32'
            ? {
                show: false,
                titleBarStyle: 'hidden',
                titleBarOverlay: captionStyle(),
              }
            : {}),
          ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' } : {}),
          ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 10 } } : {}),
          backgroundColor: windowColors[uiSkin()].color,
          webPreferences: {
            preload: resolve(__dirname, 'preload.cjs'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
            ...(scopedBackend
              ? { partition: 'persist:lightmao-' + (apiBase ? namespace(apiBase) : 'setup') }
              : {}),
          },
        });
        if (process.platform === 'win32') {
          // Keep the application menu registered for native accelerators.
          win.setMenuBarVisibility(false);
          // Windows may adjust the frame during creation at fractional display scales.
          win.setBounds(bounds);
          win.show();
          ipcMain.handle('lightmao:show-window-menu', (event, label, left, bottom) => {
            trusted(event);
            const menu = Menu.getApplicationMenu()?.items.find((item) => item.label === label);
            if (!menu?.submenu || !Number.isFinite(left) || !Number.isFinite(bottom)) return;
            const zoom = win.webContents.getZoomFactor();
            const x = Math.round(left * zoom);
            const y = Math.round(bottom * zoom);
            const [width, height] = win.getContentSize();
            if (x < 0 || x >= width || y < 0 || y >= height) return;
            return new Promise((resolve) => {
              menu.submenu.popup({ window: win, x, y, callback: resolve });
            });
          });
        }
        if (agentBase && apiBase)
          registerDesktopActions({ ipcMain, dialog, shell, win, origin, agentBase, dataDir });
        const backendResult = async (event, work) => {
          trusted(event);
          try {
            return { ok: true, value: await work() };
          } catch (error) {
            return {
              ok: false,
              status: error.status || 500,
              error: error.message || '后端连接操作失败',
            };
          }
        };
        ipcMain.handle('lightmao:backend-status', (event) =>
          backendResult(event, () => backendStatus()),
        );
        ipcMain.handle('lightmao:probe-backend', (event, url) =>
          backendResult(event, () => probeBackend(url)),
        );
        ipcMain.handle('lightmao:set-backend', (event, value) =>
          backendResult(event, () => changeBackend(value)),
        );
        ipcMain.handle('lightmao:runtime-status', async (event) => {
          trusted(event);
          return status();
        });
        ipcMain.handle('lightmao:open-web-url', async (event, value) => {
          trusted(event);
          if (typeof value !== 'string' || value.length > 2048 || !/^https?:\/\//i.test(value))
            throw new Error('Invalid web address');
          const url = new URL(value);
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
            throw new Error('Invalid web address');
          await shell.openExternal(url.href);
        });
        ipcMain.handle('lightmao:set-background', async (event, value) => {
          trusted(event);
          setKeepRunning(value);
          return status();
        });
        ipcMain.on('lightmao:workspace-menu-ready', (event, ready) => {
          try {
            trusted(event);
          } catch {
            return;
          }
          setWorkspaceMenuEnabled(ready === true);
        });
        win.webContents.on('did-start-navigation', (details) => {
          if (details.isMainFrame && !details.isSameDocument) setWorkspaceMenuEnabled(false);
        });
        ipcMain.handle('lightmao:appearance', (event) => {
          trusted(event);
          return desktopSettings.appearance;
        });
        ipcMain.handle('lightmao:set-appearance', (event, value) => {
          trusted(event);
          const appearance = validateAppearance(value);
          const nextLogo = skinLogo(activeProfile(appearance));
          const icon = nextLogo !== uiLogo() ? appIcon(nextLogo, true) : undefined;
          saveDesktopSettings({ appearance });
          win.setBackgroundColor(windowColors[uiSkin()].color);
          if (process.platform === 'win32') win.setTitleBarOverlay(captionStyle());
          if (icon) {
            if (process.platform === 'darwin') app.dock.setIcon(icon);
            else win.setIcon(icon);
            tray?.setImage(trayIcon(icon));
          }
          desktopPet?.applySkin();
          return appearance;
        });
        desktopPet = createDesktopPet({
          profile: app.getPath('userData'),
          openWorkbench: openWindow,
          uiSkin,
          onChange(preferences) {
            if (tray) updateMenu();
            if (!win.isDestroyed())
              win.webContents.send('lightmao:desktop-pet-changed', preferences);
          },
        });
        ipcMain.handle('lightmao:desktop-pet-status', (event) => {
          trusted(event);
          return desktopPet.getPreferences();
        });
        ipcMain.handle('lightmao:update-desktop-pet', (event, change) => {
          trusted(event);
          return desktopPet.update(change);
        });
        ipcMain.on('lightmao:desktop-pet-activity', (event, activity) => {
          try {
            trusted(event);
          } catch {
            return;
          }
          desktopPet.signal(activity);
        });
        win.webContents.on('did-start-loading', () => {
          desktopPet.signal('typing-stop');
          desktopPet.signal('idle');
        });
        win.on('close', (event) => {
          if (quitAllowed) return;
          event.preventDefault();
          if (keepRunning && tray) win.hide();
          else app.quit();
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        require('./shortcuts.cjs').registerDesktopShortcuts(win, origin);
        win.webContents.on('will-navigate', (event, url) => {
          if (new URL(url).origin !== origin) event.preventDefault();
        });
        win.webContents.session.setPermissionRequestHandler((_, __, callback) => callback(false));
        try {
          tray = new Tray(trayIcon(appIcon()));
          tray.on('double-click', openWindow);
          updateMenu();
        } catch {
          keepRunning = false;
        }
        powerMonitor.on('resume', resume);
        await win.loadURL(origin + '/');
        if (!shuttingDown) desktopPet.start();
        console.log(`LightMao desktop ready: ${origin}`);
        const preferences = win.webContents.getLastWebPreferences();
        console.log(
          JSON.stringify({
            electron: process.versions.electron,
            node: process.versions.node,
            contextIsolation: preferences.contextIsolation,
            nodeIntegration: preferences.nodeIntegration,
            sandbox: preferences.sandbox,
            trayAvailable: !!tray,
            keepRunning,
          }),
        );
      })
      .catch((error) => {
        if (!shuttingDown) console.error(error.message);
        app.quit();
      });
  }
}
