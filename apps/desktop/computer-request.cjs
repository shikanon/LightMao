const { BrowserWindow, screen, shell, systemPreferences, nativeTheme } = require('electron');
const { join } = require('node:path');

const panes = {
  accessibility: 'Privacy_Accessibility',
  screen: 'Privacy_ScreenCapture',
};
function permissions() {
  return {
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screen: systemPreferences.getMediaAccessStatus('screen') === 'granted',
  };
}

// The only source of answers is this local, sandboxed window. Neither the
// workbench renderer nor an inspected web page has a channel to approve.
function showRequest(approval, { signal, shortcut, onCreate, fullAccess } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(464, area.width - 32);
  const panel = new BrowserWindow({
    title: 'LightMao · 电脑操作',
    width,
    height: 330,
    x: area.x + area.width - width - 16,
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
    function finish(yes) {
      if (settled) return;
      settled = true;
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
      if (!settled && guide) contents.send('computer:permissions', permissions(), failed);
    };
    panel.on('focus', () => refresh());
    contents.ipc.on('computer:request', (event, action, value) => {
      if (settled || event.senderFrame !== contents.mainFrame) return;
      if (action === 'size' && Number.isFinite(value)) {
        panel.setContentSize(width, Math.max(180, Math.min(Math.ceil(value), area.height - 32)));
        if (!shown) {
          shown = true;
          panel.showInactive();
        }
        return;
      }
      if (action === 'cancel') return cancel();
      if (action === 'allow' && shown) {
        if (approval.permission && !permissions()[approval.permission]) return refresh();
        finish(true);
      } else if (action === 'refresh') refresh();
      else if (action === 'settings' && guide && Object.hasOwn(panes, value)) {
        // This fixed link is opened only in response to a local user click.
        void shell
          .openExternal('x-apple.systempreferences:com.apple.preference.security?' + panes[value])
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
