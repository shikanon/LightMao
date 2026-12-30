if (process.argv.includes('--lightmao-playtest-worker')) {
  require('./playtest-worker.cjs');
} else {
  const {
    app,
    BrowserWindow,
    utilityProcess,
    ipcMain,
    clipboard,
    dialog,
    shell,
    Tray,
    Menu,
    nativeImage,
    powerMonitor,
    systemPreferences,
    screen,
  } = require('electron');
  const { resolve, join } = require('node:path');
  const { readFileSync, writeFileSync, renameSync, mkdirSync } = require('node:fs');
  const { installTransport, origin } = require('./transport.cjs');
  const { connectAgent } = require('./agent-rpc.cjs');
  const { registerDesktopActions } = require('./actions.cjs');
  const {
    defaultApiUrl,
    BackendSettings,
    backendURL,
    namespace,
    probeBackend,
  } = require('./backend.cjs');
  const { installApplicationMenu } = require('./menu.cjs');
  const { createDesktopPet } = require('./desktop-pet.cjs');
  const { activeProfile, readAppearance, validateAppearance } = require('./appearance.cjs');
  const { strokeMask, catMark } = require('./cat-mark.cjs');
  const { logoInk, logoInks, skinLogo } = require('./skin-logo.mjs');
  const windowsIcon = process.platform === 'win32' ? require('./windows-icon.cjs') : null;
  const windowColors = require('./window-colors.json');
  // Desktop child processes must not inherit server-only credentials.
  for (const key of Object.keys(process.env))
    if (/^(ARK_|OSS_|DOUBAO_|DASHSCOPE_|LIGHTMAO_ADMIN_|WECHAT_PAY_|LIGHTMAO_BILLING_)/.test(key))
      delete process.env[key];
  const root = resolve(__dirname, '../..');
  const hiddenQA = !app.isPackaged && !!process.env.LIGHTMAO_QA_PROFILE &&
    process.argv.includes('--lightmao-qa-hidden');
  const { androidPreviewArgs, registerPhone } = require('./phone.cjs');
  app.setName('LightMao');
  if (app.isPackaged) app.setPath('userData', join(app.getPath('appData'), 'LightMao Desktop'));
  if (process.env.LIGHTMAO_USER_DATA_DIR)
    app.setPath('userData', resolve(process.env.LIGHTMAO_USER_DATA_DIR));
  const repository = windowsIcon?.repositoryInfo(app);
  if (windowsIcon) app.setAppUserModelId(repository?.appId || windowsIcon.appId);
  const backendSettings = new BackendSettings(app.getPath('userData'));
  let storedBackend = { url: '', revision: 0 },
    configurationError = '';
  try {
    storedBackend = backendSettings.read();
  } catch (error) {
    configurationError = error.message;
  }
  const managedBackend = !!process.env.LIGHTMAO_API_URL;
  const localDeveloper = 'http://127.0.0.1:4318';
  const profiles = !managedBackend && !process.env.LIGHTMAO_DATA_DIR &&
    storedBackend.url !== localDeveloper;
  const developer = profiles && process.argv.includes('--lightmao-developer');
  const apiBase = developer ? localDeveloper : managedBackend
    ? backendURL(process.env.LIGHTMAO_API_URL)
    : storedBackend.url || defaultApiUrl;
  const automatic = app.isPackaged && apiBase === defaultApiUrl && !managedBackend &&
    !developer && !process.env.LIGHTMAO_QA_PROFILE && !process.env.LIGHTMAO_DATA_DIR;
  const portable = automatic && process.platform === 'win32' && process.arch === 'x64'
    ? require('./portable-update.cjs').portableUpdates(
        join(app.getPath('userData'), 'stable-updates'), require('../../package.json').version)
    : undefined;
  let agent;
  let changingBackend = false;
  let win,
    tray,
    desktopPet,
    voice,
    disposeTransport,
    shuttingDown = false,
    quitAllowed = false,
    resumeAt;
  let agentChild;
  const restarts = [];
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
  const uiLogo = (value = desktopSettings.appearance) => {
    const profile = activeProfile(value);
    const logo = skinLogo(profile, value.logoColor);
    return logo === 'lightmao-silhouette'
      ? 'cat-' + logoInk(profile.palette, value.logoColor) : logo;
  };
  const captionStyle = () => ({ height: 30, ...windowColors[uiSkin()] });
  let keepRunning = desktopSettings.keepRunning !== false;
  const dataDir =
    process.env.LIGHTMAO_DATA_DIR ||
    join(app.getPath('userData'), 'workspaces', namespace(apiBase));
  function agentRequest(path, options) {
    if (!agent) throw new Error('本地 Agent 暂时不可用');
    return agent.request(path, options);
  }
  async function control(path, body = {}) {
    const key = readFileSync(join(dataDir, 'desktop-control.key'));
    if (key.length !== 32) throw new Error('Desktop control unavailable');
    const response = await agentRequest(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lightmao-Desktop-Key': key.toString('hex'),
      },
      body: new Response(JSON.stringify(body)).body,
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok) await response.arrayBuffer();
    else {
      const detail = await response.json().catch(() => ({}));
      throw Object.assign(new Error(detail.error || 'Local service control failed'), {
        status: response.status,
      });
    }
  }
  const browserPanels = require('./browser-panel.cjs').browserPanels(() => win, trusted, namespace(apiBase));
  let computerPreview;
  async function startAgent(env) {
    const child = utilityProcess.fork(resolve(root, 'dist/agent/index.js'), [], {
      cwd: root,
      env,
      stdio: 'pipe',
      serviceName: 'LightMao agent',
    });
    agentChild = child;
    browserPanels.connect(child);
    child.stdout.on('data', (data) => process.stdout.write(data));
    child.stderr.on('data', (data) => process.stderr.write(data));
    computerPreview = require('./computer-use.cjs').installComputerUse(child, () => win);
    const rpc = connectAgent(child);
    child.once('exit', () => {
      agentChild = undefined;
      if (agent !== rpc) return;
      agent = undefined;
      if (!shuttingDown) {
        const now = Date.now();
        while (restarts.length && restarts[0] < now - 60000) restarts.shift();
        if (restarts.length >= 3) {
          console.error('本地 Agent 多次异常退出，请重新打开应用');
          return;
        }
        restarts.push(now);
        // Never replay in-flight mutations after an unexpected exit.
        setTimeout(() => {
          if (!shuttingDown && !agentChild)
            startAgent(env).catch((error) => console.error(error.message));
        }, 1000);
      }
    });
    await rpc.ready;
    agent = rpc;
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
    if (hiddenQA || !win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  let completionCount = 0;
  function updateTrayHint() {
    if (!tray || tray.isDestroyed()) return;
    const info = completionCount ? `${completionCount} 个会话已完成，待查看` :
      keepRunning ? '关闭窗口后继续运行' : '关闭窗口后退出';
    tray.setToolTip(`${repository?.label || '轻喵'} · ${info}`);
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
        { label: '打开' + (repository?.label || '轻喵'), click: openWindow },
        { label: '和轻喵聊天', click: () => desktopPet.openVoice('chat') },
        { label: '语音操作电脑', click: () => desktopPet.openVoice('control') },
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
              submenu: [
                ['small', '小'],
                ['medium', '中'],
                ['large', '大'],
              ].map(([size, label]) => ({
                label,
                type: 'radio',
                checked: pet?.size === size,
                click: () => changePet({ size }),
              })),
            },
            {
              label: '始终置顶',
              type: 'checkbox',
              checked: pet?.alwaysOnTop ?? true,
              click: (item) => changePet({ alwaysOnTop: item.checked }),
            },
            {
              label: '互动动作',
              type: 'checkbox',
              checked: pet?.reactToActivity ?? true,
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
    updateTrayHint();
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
    if (windowsIcon) {
      try {
        return windowsIcon.iconPath(app.getPath('userData'), join(root, 'dist/web/assets'), logo);
      } catch (error) {
        if (validate) throw error;
        console.warn('无法加载外观图标，使用默认图标', error.message);
        return join(__dirname, 'icon.ico');
      }
    }
    if (logo.startsWith('cat-')) {
      const source = nativeImage.createFromPath(join(root, 'dist/web/assets/lightmao-silhouette.png'));
      return catMark(strokeMask(source, 4), logoInks[logo.slice(4)]);
    }
    if (logo.startsWith('data:')) {
      const image = nativeImage.createFromDataURL(logo);
      if (!image.isEmpty()) return image;
      if (validate) throw new Error('应用图标无法读取');
      logo = 'lightmao-silhouette';
    }
    if (process.platform === 'darwin' && (logo === 'lightmao' || logo === 'lightmao-coral'))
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
    const agentOnline =
      !!agent &&
      (await agentRequest('/local/health', { signal: AbortSignal.timeout(2500) })
        .then((response) => response.json())
        .then((value) => value.framework?.startsWith('Pi Agent') === true)
        .catch(() => false));
    return {
      keepRunning,
      trayAvailable: !!tray && !tray.isDestroyed(),
      agentOnline,
      ownsAgent: !!agentChild,
      resumeAt,
    };
  }
  function backendStatus() {
    let revision = storedBackend.revision;
    try {
      revision = backendSettings.read().revision;
    } catch {}
    return {
      url: apiBase,
      configured: true,
      revision,
      readOnly: developer || managedBackend || !!process.env.LIGHTMAO_DATA_DIR || !agent,
      managed: managedBackend,
      packaged: app.isPackaged,
      error: configurationError,
    };
  }
  async function switchProfile(profile) {
    if (!profiles || !['developer','personal'].includes(profile) || changingBackend)
      throw Error('当前无法切换环境');
    if ((profile === 'developer') === developer) return;
    changingBackend = true;
    try {
      if (profile === 'developer') {
        const res = await fetch(localDeveloper + '/api/health', {
          redirect: 'error', signal: AbortSignal.timeout(4500),
        }).catch(() => {throw Error('请先启动本机开发环境服务（端口 4318）');});
        const health = await res.json();
        if (!res.ok || health.service !== 'LightMao API' || health.demoAllowed)
          throw Error('请确认开发环境服务正常并关闭免密演示登录');
      }
      await control('/local/native/prepare-shutdown', { requireIdle: true });
      const args = process.argv.slice(1).filter(arg => arg !== '--lightmao-developer');
      if (profile === 'developer') args.push('--lightmao-developer');
      setTimeout(() => { app.relaunch({ args }); app.quit(); }, 100);
    } catch(e) {
      changingBackend = false;
      throw e;
    }
  }
  async function changeBackend(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((key) => !['url', 'revision'].includes(key))
    )
      throw Object.assign(new Error('连接设置参数无效'), { status: 400 });
    if (backendStatus().readOnly)
      throw Object.assign(new Error('当前连接由启动配置管理或本地 Agent 尚未就绪'), {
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
      await control('/local/native/prepare-shutdown', { requireIdle: true });
      prepared = true;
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
    disposeTransport?.();
    win?.destroy();
    tray?.destroy();
    if (agent) await control('/local/native/prepare-shutdown').catch(() => {});
    const child = agentChild;
    if (child) {
      await new Promise((done) => {
        const timer = setTimeout(() => {
          console.error('agent shutdown exceeded its deadline, terminating the owned process');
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
  const { claimInstance } = require('./instance-switch.cjs');
  if (claimInstance({ app, dialog, version: require('../../package.json').version, openWindow })) {
    app.on('activate', openWindow);
    app.on('window-all-closed', () => {
      if (!keepRunning && !shuttingDown) app.quit();
    });
    app.on('before-quit', (event) => {
      if (quitAllowed) return;
      event.preventDefault();
      // Destroying the last window inside drain can synchronously re-enter quit.
      if (shuttingDown) return;
      shuttingDown = true;
      voice?.dispose();
      desktopPet?.dispose();
      void drain()
        .catch((error) => console.error('Desktop shutdown failed', error.message))
        .finally(() => {
          quitAllowed = true;
          app.quit();
        });
    });
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());
    app
      .whenReady()
      .then(async () => {
        if (portable) {
          const next = await portable.boot(process.execPath).catch((error) => {
            console.warn('Starting original version:', error.message);
          });
          if (next) {
            app.relaunch({ execPath: next, args: [] });
            app.quit();
            return;
          }
        }
        const launchIcon = appIcon();
        if (process.platform === 'darwin') app.dock.setIcon(launchIcon);
        const openWorkspacePage = (action) => {
          if (!win || win.isDestroyed() || shuttingDown) return;
          openWindow();
          win.webContents.send('lightmao:file-menu-action', action);
        };
        const setWorkspaceMenuEnabled = installApplicationMenu(openWorkspacePage);
        const localEnv = {
          ...process.env,
          LIGHTMAO_DATA_DIR: dataDir,
          LIGHTMAO_GLOBAL_DIR: join(process.env.LIGHTMAO_DATA_DIR || app.getPath('userData'), 'global'),
          LIGHTMAO_API_URL: apiBase,
          // Launch the browser with this signed application, including from
          // utility processes whose executable can be a platform helper.
          LIGHTMAO_ELECTRON_PATH: app.getPath('exe'),
          LIGHTMAO_SANDBOX_NODE: app.getPath('exe'),
          LIGHTMAO_SANDBOX_NODE_IS_ELECTRON: 'true',
        };
        if (app.isPackaged) delete localEnv.LIGHTMAO_QA_SEED_EXAMPLE;
        if (shuttingDown) return;
        await startAgent(localEnv);
        if (shuttingDown) return;
        const bounds = initialWindowBounds();
        win = new BrowserWindow({
          ...bounds,
          show: !hiddenQA && process.platform !== 'win32',
          minWidth: Math.min(900, bounds.width),
          minHeight: Math.min(640, bounds.height),
          title: 'LightMao',
          icon: launchIcon,
          ...(process.platform === 'win32'
            ? {
                titleBarStyle: 'hidden',
                titleBarOverlay: captionStyle(),
              }
            : {}),
          ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' } : {}),
          ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 10 } } : {}),
          backgroundColor: windowColors[uiSkin()].color,
          webPreferences: {
            preload: resolve(__dirname, 'preload.cjs'),
            additionalArguments: [
              ...androidPreviewArgs(app.isPackaged, root, require('../../package.json').androidPreview),
              ...(profiles ? ['--lightmao-profiles'] : []),
              ...(apiBase === localDeveloper ? ['--lightmao-developer'] : []),
              ...((storedBackend.url || defaultApiUrl) !== defaultApiUrl ? ['--lightmao-custom-backend'] : []),
            ],
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            backgroundThrottling: false,
            partition: 'persist:lightmao-' + namespace(apiBase),
          },
        });
        win.webContents.on('context-menu', (_event, params) => {
          if (params.isEditable || !params.selectionText || !params.editFlags.canCopy) return;
          Menu.buildFromTemplate([{ role: 'copy', label: '复制' }]).popup({ window: win });
        });
        windowsIcon?.syncWindowsIcon(app, win, launchIcon, repository);
        const updater = await require('./update.cjs').registerUpdater({
          app, ipcMain, net: require('electron').net, shell, trusted, win, powerMonitor,
          automatic, portable,
        });
        disposeTransport = installTransport({
          session: win.webContents.session,
          webRoot: resolve(root, 'dist/web'),
          rendererFiles: updater.files,
          apiBase,
          agentRequest,
        });
        if (process.platform === 'win32') {
          // Keep the application menu registered for native accelerators.
          win.setMenuBarVisibility(false);
          // Windows may adjust the frame during creation at fractional display scales.
          win.setBounds(bounds);
          if (!hiddenQA) win.show();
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
        if (['darwin', 'win32'].includes(process.platform)) {
          const { privacyURL, macPermissions, windowsPermissions, createExitGuide } = require('./system-permissions.cjs');
          const locateAndQuit = createExitGuide({
            app, win, dialog, shell,
            busy: () => changingBackend || shuttingDown,
            prepare: () => control('/local/native/prepare-shutdown', { requireIdle: true }),
          });
          ipcMain.handle('lightmao:system-permissions', async (event, action, pane) => {
            trusted(event);
            if (action === 'check')
              return process.platform === 'darwin'
                ? macPermissions(systemPreferences)
                : windowsPermissions(app, agentChild?.pid);
            if (action === 'settings' && process.platform === 'darwin')
              return shell.openExternal(privacyURL(pane));
            if (action === 'locate-and-quit' && process.platform === 'win32' && app.isPackaged)
              return locateAndQuit();
            throw Error('不支持的系统权限操作');
          });
        }
        browserPanels.register();
        ipcMain.handle('lightmao:computer-preview', async (event, op, run, token) => {
          trusted(event);
          return await computerPreview?.(op, run, token) || browserPanels.preview(op, run, token);
        });
        registerDesktopActions({ ipcMain, dialog, shell, clipboard, win, origin, agentRequest, dataDir });
        registerPhone({ ipcMain, win, trusted, apiBase });
        require('./preview-export.cjs').registerPreviewExport(win, trusted);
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
        ipcMain.handle('lightmao:switch-profile', (event, name) =>
          backendResult(event, () => switchProfile(name)),
        );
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
          const nextLogo = uiLogo(appearance);
          const icon = nextLogo !== uiLogo() ? appIcon(nextLogo, true) : undefined;
          saveDesktopSettings({ appearance });
          win.setBackgroundColor(windowColors[uiSkin()].color);
          if (process.platform === 'win32') win.setTitleBarOverlay(captionStyle());
          if (icon) {
            if (process.platform === 'darwin') app.dock.setIcon(icon);
            else win.setIcon(icon);
            tray?.setImage(trayIcon(icon));
            windowsIcon?.syncWindowsIcon(app, win, icon, repository);
            applyCompletionCount();
          }
          desktopPet?.applySkin();
          return appearance;
        });
        voice = require('./voice-session.cjs').installVoice({
          win, trusted, apiBase, ipcMain, powerMonitor,
          globalShortcut: require('electron').globalShortcut,
          open: mode => desktopPet.openVoice(mode),
          toggle: mode => desktopPet.toggleVoice(mode),
          shortcut: desktopSettings.voiceShortcut === true,
          saveShortcut: voiceShortcut => saveDesktopSettings({ voiceShortcut }),
        });
        desktopPet = createDesktopPet({
          voice,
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
        let completionIcon = null;
        function applyCompletionCount() {
          if (!win || win.isDestroyed()) return;
          updateTrayHint();
          if (process.platform === 'win32') {
            win.setOverlayIcon(completionIcon, completionCount ? `${completionCount} 个会话已完成，待查看` : '');
          } else if (process.platform === 'darwin') {
            // macOS can suppress Dock badges in Notification Settings. Keep the tray hint available.
            app.dock?.setBadge(completionCount ? String(completionCount) : '');
          } else app.setBadgeCount(completionCount);
        }
        ipcMain.on('lightmao:completion-count', (event, count, icon) => {
          try { trusted(event); } catch { return; }
          if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000) return;
          let image = null;
          if (process.platform === 'win32' && count) {
            if (typeof icon !== 'string' || icon.length > 32768 || !icon.startsWith('data:image/png;base64,')) return;
            image = nativeImage.createFromDataURL(icon);
            if (image.isEmpty()) return;
          }
          completionCount = count;
          completionIcon = image;
          applyCompletionCount();
        });
        win.on('show', applyCompletionCount);
        win.on('restore', applyCompletionCount);
        // With background throttling disabled a minimized renderer can still report focus.
        function sendWindowActive() {
          if (!win.isDestroyed() && !win.webContents.isDestroyed())
            win.webContents.send('lightmao:window-active', win.isVisible() && !win.isMinimized() && win.isFocused());
        }
        for (const event of ['show', 'hide', 'focus', 'blur', 'minimize', 'restore'])
          win.on(event, sendWindowActive);
        ipcMain.on('lightmao:request-window-active', (event) => {
          try { trusted(event); } catch { return; }
          sendWindowActive();
        });
        // A preview iframe can start loading without the workspace reloading.
        win.webContents.on('did-navigate', () => {
          completionCount = 0;
          completionIcon = null;
          applyCompletionCount();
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
          const target = new URL(url);
          if (target.origin !== origin || target.pathname !== '/')
            event.preventDefault();
        });
        require('./skill-recording.cjs').registerSkillRecording(win, trusted, apiBase);
        try {
          tray = new Tray(trayIcon(launchIcon));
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
