const { BrowserWindow, screen, shell, systemPreferences, nativeTheme } = require('electron');
const { join } = require('node:path');

const { privacyURL, macPermissions } = require('./system-permissions.cjs');
function permissions() {
  // UIA and AT-SPI enforce access when connecting. There is no macOS settings pane.
  if (process.platform !== 'darwin') return { accessibility: true, screen: true };
  const { accessibility, screen } = macPermissions(systemPreferences);
  return { accessibility: accessibility === 'granted', screen: screen === 'granted' };
}

// The only source of answers is this local, sandboxed window. Neither the
// workbench renderer nor an inspected web page has a channel to approve.
function showRequest(approval, { signal, shortcut, onCreate, fullAccess, mainWindow, interactive } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  const sidebar = approval.kind === 'handoff' && approval.resume === 'panel';
  const area = sidebar && mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds()).workArea
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const maxWidth = sidebar ? Math.max(320, Math.floor(area.width * 0.4)) : 464;
  const width = interactive
    ? Math.min(1140, area.width - 32, Math.max(400, Math.floor((area.height - 385) * 1.6)))
    : Math.min(464, maxWidth, area.width - 32);
  const panel = new BrowserWindow({
    title: 'LightMao · 电脑操作',
    width,
    height: 330,
    x: sidebar ? area.x + 16 : area.x + area.width - width - 16,
    y: area.y + 16,
    show: false,
    alwaysOnTop: true,
    frame: false,
    resizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#232323' : '#ffffff',
    webPreferences: {
      preload: join(__dirname, 'computer-request-preload.cjs'),
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  panel.setContentProtection(true);
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  const guide = approval.kind === 'permissions' || approval.permission;
  return new Promise((resolve) => {
    let settled = false;
    let shown = false;
    let monitor;
    function finish(yes) {
      if (settled) return;
      settled = true;
      clearInterval(monitor);
      signal?.removeEventListener('abort', cancel);
      if (!panel.isDestroyed()) panel.destroy();
      resolve(yes && !signal?.aborted);
    }
    const cancel = () => finish(false);
    signal?.addEventListener('abort', cancel, { once: true });
    panel.once('closed', cancel);
    contents.once('render-process-gone', cancel);
    contents.once('preload-error', cancel);
    const refresh = (failed = false) => {
      if (settled || !guide) return;
      const status = permissions();
      contents.send('computer:permissions', status, failed);
      // Only an existing full-access grant can be resumed automatically.
      // Hand-offs and per-action confirmations still need the user's decision.
      if (shown && fullAccess && approval.permission && status[approval.permission] && approval.kind !== 'handoff')
        finish(true);
    };
    panel.on('focus', () => refresh());
    if (interactive) contents.ipc.handle('computer:interactive', (event, input) => {
      if (!settled && shown && event.senderFrame === contents.mainFrame) return interactive(input);
    });
    contents.ipc.on('computer:request', (event, action, value) => {
      if (settled || event.senderFrame !== contents.mainFrame) return;
      if (action === 'size' && Number.isFinite(value)) {
        panel.setContentSize(width, Math.max(180, Math.min(Math.ceil(value), area.height - 32)));
        if (!shown) {
          shown = true;
          panel.showInactive();
          if (fullAccess && approval.permission && approval.kind !== 'handoff')
            monitor = setInterval(refresh, 750);
        }
        return;
      }
      if (action === 'cancel') return cancel();
      if (action === 'allow' && shown) {
        if (approval.permission && !permissions()[approval.permission]) return refresh();
        finish(true);
      } else if (action === 'refresh') refresh();
      else if (action === 'settings' && guide && ['accessibility', 'screen'].includes(value)) {
        // This fixed link is opened only in response to a local user click.
        void shell
          .openExternal(privacyURL(value))
          .catch(() => refresh(true));
      }
    });
    onCreate?.(panel);
    void panel
      .loadFile(join(__dirname, 'computer-request.html'))
      .then(() => {
        if (settled) return;
        contents.send('computer:show', {
          ...approval,
          fullAccess,
          shortcut,
          permissions: guide ? permissions() : null,
        });
      })
      .catch(cancel);
  });
}

let settings;
function showComputerPermissions() {
  if (settings && !settings.isDestroyed()) return settings.show();
  void showRequest(
    { kind: 'permissions' },
    {
      onCreate(panel) {
        settings = panel;
      },
    },
  ).finally(() => {
    settings = undefined;
  });
}
module.exports = { showRequest, showComputerPermissions, permissions };
