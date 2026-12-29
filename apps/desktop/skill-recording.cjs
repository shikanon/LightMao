const { BrowserWindow, desktopCapturer, screen, shell, systemPreferences } = require('electron');
const { join } = require('node:path');
const { origin } = require('./transport.cjs');
const { privacyURL } = require('./system-permissions.cjs');

const page = join(__dirname, 'skill-recording.html');
function createPanel(kind, options) {
  const panel = new BrowserWindow({
    show: false,
    resizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    useContentSize: true,
    ...options,
    webPreferences: {
      partition: 'skill-recording-' + kind,
      preload: join(__dirname, 'skill-recording-preload.cjs'),
      additionalArguments: ['--skill-recording-' + kind],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      ...(kind === 'bar' ? { autoplayPolicy: 'no-user-gesture-required' } : {}),
    },
  });
  panel.setMenu(null);
  panel.setContentProtection(true);
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.session.setPermissionRequestHandler((_wc, _permission, decide) => decide(false));
  contents.session.setDisplayMediaRequestHandler((_request, decide) => decide(null));
  return panel;
}

// The workbench never receives a source ID or a list of the user's other windows.
async function chooseSource(win, signal, shareOrigin) {
  const sources = await desktopCapturer
    .getSources({
      types: ['window', 'screen'],
      thumbnailSize: { width: 0, height: 0 },
      fetchWindowIcons: true,
    })
    .catch(() => []);
  if (signal.aborted) return;
  const denied =
    process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied';
  if (!sources.length && !denied) return;
  const panel = createPanel('picker', {
    title: shareOrigin ? '轻喵 · 共享给 ' + shareOrigin : '轻喵 · 技能录制',
    parent: win,
    modal: true,
    width: 480,
    height: 444,
  });
  const contents = panel.webContents;
  let cancel;
  try {
    const selected = new Promise((resolve) => {
      cancel = () => resolve(null);
      signal.addEventListener('abort', cancel, { once: true });
      panel.once('closed', cancel);
      contents.once('render-process-gone', cancel);
      contents.once('preload-error', cancel);
      contents.ipc.on('skill-recording:select', (event, index) => {
        if (signal.aborted || event.senderFrame !== contents.mainFrame || !panel.isVisible())
          return;
        if (index === 'settings' && denied) {
          void shell.openExternal(privacyURL('screen')).catch(() => {});
          return cancel();
        }
        resolve(Number.isSafeInteger(index) ? sources[index] : null);
      });
      void panel
        .loadFile(page)
        .then(() => {
          if (signal.aborted || panel.isDestroyed()) return;
          contents.send(
            'skill-recording:choices',
            sources.map((source) => ({
              name: source.name,
              screen: source.id.startsWith('screen:'),
              icon:
                source.appIcon?.isEmpty() === false
                  ? source.appIcon.resize({ width: 32 }).toDataURL()
                  : undefined,
            })),
            denied,
            shareOrigin,
          );
          panel.show();
        })
        .catch(cancel);
    });
    return await selected;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!panel.isDestroyed()) panel.destroy();
  }
}

function registerSkillRecording(win, trusted, apiBase) {
  const wc = win.webContents;
  const session = wc.session;
  let picking,
    granted = false,
    bar,
    closing;
  const visible = () => !win.isDestroyed() && !wc.isDestroyed() && win.isVisible();
  const action = (value) => wc.send('skill-recording:action', value);

  async function finish(discard) {
    picking?.abort();
    picking = undefined;
    granted = false;
    if (closing) {
      if (discard) closing.narration.cancel();
      return closing.done;
    }
    if (!bar) return;
    const { panel, narration, returnToWorkbench } = bar;
    bar = undefined;
    // Only raise the workbench once the renderer has taken its final snapshot
    // and stopped the track. Otherwise it could appear in a full-display capture.
    if (returnToWorkbench && !discard && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    const done = (async () => {
      try {
        if (discard) narration.cancel();
        else await narration.stop();
      } finally {
        if (!panel.isDestroyed()) panel.destroy();
      }
    })();
    closing = { narration, done };
    try {
      await done;
    } finally {
      closing = undefined;
    }
  }

  function interrupt() {
    if (granted && !wc.isDestroyed()) action('stop');
    void finish(true).catch(() => {});
  }
  win.on('close', interrupt);
  win.on('hide', interrupt);
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) interrupt();
  });
  wc.on('render-process-gone', interrupt);
  wc.once('destroyed', interrupt);

  // Keep all other permissions denied. In particular microphone access belongs
  // only to the isolated, opt-in narration panel.
  session.setPermissionRequestHandler((sender, permission, decide, details) => {
    decide(
      sender === wc &&
        permission === 'display-capture' &&
        visible() &&
        details.isMainFrame &&
        !details.mediaTypes?.includes('audio') &&
        wc.getURL().startsWith(origin + '/'),
    );
  });
  session.setDisplayMediaRequestHandler(
    (request, done) => {
      const allowed = () =>
        visible() &&
        request.frame &&
        request.frame === wc.mainFrame &&
        request.frame.url.startsWith(origin + '/') &&
        (request.securityOrigin === origin || request.securityOrigin === origin + '/');
      if (
        picking ||
        granted ||
        closing ||
        !request.userGesture ||
        !request.videoRequested ||
        request.audioRequested ||
        !allowed()
      )
        return done(null);
      const controller = (picking = new AbortController());
      void chooseSource(win, controller.signal)
        .catch(() => null)
        .then((source) => {
          if (picking === controller) picking = undefined;
          if (!source || controller.signal.aborted || !allowed()) return done(null);
          granted = true;
          done({ video: source });
        })
        .catch(() => {
          // The requesting frame may have disappeared while the picker was open.
          if (!controller.signal.aborted) interrupt();
        });
    },
    { useSystemPicker: false },
  );

  wc.ipc.handle('skill-recording:hide', (event, discard) => {
    trusted(event);
    return finish(discard === true);
  });
  wc.ipc.handle('skill-recording:show', async (event, paused) => {
    trusted(event);
    if (typeof paused !== 'boolean' || !granted) throw Error('请先选择录制窗口');
    if (!bar) {
      const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const width = 366;
      const panel = createPanel('bar', {
        title: '轻喵 · 录制中',
        width,
        height: 48,
        x: area.x + Math.round((area.width - width) / 2),
        y: area.y + 16,
        frame: false,
        acceptFirstMouse: true,
        alwaysOnTop: true,
        backgroundColor: '#202329',
      });
      panel.setAlwaysOnTop(true, 'floating');
      if (process.platform === 'darwin')
        panel.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      const stopIfCurrent = () => {
        if (bar?.panel === panel) interrupt();
      };
      const contents = panel.webContents;
      panel.once('closed', stopIfCurrent);
      panel.once('hide', stopIfCurrent);
      contents.once('render-process-gone', stopIfCurrent);
      contents.once('preload-error', stopIfCurrent);
      contents.ipc.on('skill-recording:control', (ev, value) => {
        if (
          ev.senderFrame !== contents.mainFrame ||
          bar?.panel !== panel ||
          !['pause', 'resume', 'mark', 'stop'].includes(value)
        )
          return;
        if (value === 'stop') bar.returnToWorkbench = true;
        action(value);
      });
      try {
        const narration = require('./skill-narration.cjs').configureNarration(
          panel,
          win,
          apiBase,
          trusted,
        );
        bar = { panel, narration, ready: panel.loadFile(page) };
      } catch (error) {
        if (!panel.isDestroyed()) panel.destroy();
        throw error;
      }
    }
    const current = bar;
    try {
      await current.ready;
      if (bar !== current) return;
      const { panel, narration } = current;
      if (paused) narration.pause();
      else narration.resume();
      panel.webContents.send('skill-recording:state', paused);
      if (!panel.isVisible()) panel.showInactive();
    } catch (error) {
      if (bar === current) interrupt();
      throw error;
    }
  });
}

module.exports = { registerSkillRecording, chooseSource };
