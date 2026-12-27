const { BrowserWindow, screen } = require('electron');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const voiceURL = pathToFileURL(join(__dirname, 'voice.html')).href;

function panelBounds(pet, previous) {
  const area = (previous || pet
    ? screen.getDisplayMatching(previous || pet)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea;
  const width = Math.min(332, area.width);
  const height = Math.min(224, area.height);
  const right = area.x + area.width - width;
  const bottom = area.y + area.height - height;
  let x = right - 24;
  let y = bottom - 28;
  if (pet) {
    x = pet.x + (pet.width - width) / 2;
    y = pet.y - height - 8;
    if (y < area.y) y = pet.y + pet.height + 8;
  }
  return {
    x: Math.round(Math.max(area.x, Math.min(previous?.x ?? x, right))),
    y: Math.round(Math.max(area.y, Math.min(previous?.y ?? y, bottom))),
    width,
    height,
  };
}

function createVoiceWindow(voice, petBounds, onVisibilityChange) {
  let panel;
  let pending;

  function show(mode, toggle) {
    if (!voice || (mode !== 'chat' && mode !== 'control')) return;
    if (panel) {
      if (pending) {
        if (toggle && pending === mode) panel.destroy();
        else pending = mode;
      } else {
        panel.showInactive();
        panel.webContents.send('lightmao:voice-open', mode, toggle);
      }
      return;
    }
    pending = mode;
    const window = new BrowserWindow({
      ...panelBounds(petBounds()),
      title: '轻喵语音',
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      webPreferences: {
        preload: join(__dirname, 'voice-preload.cjs'),
        partition: 'lightmao-pet-voice',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    panel = window;
    window.setMenu(null);
    window.setAlwaysOnTop(true, process.platform === 'win32' ? 'pop-up-menu' : 'floating');
    const contents = window.webContents;
    const partition = contents.session;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());

    // This nonpersistent partition belongs to the voice page only. Never grant
    // camera, screen, or generic media permissions to the workbench or browser.
    const ownPage = (sender, details) =>
      panel === window && !window.isDestroyed() && window.isVisible() &&
      sender === contents && contents.getURL() === voiceURL && details.isMainFrame &&
      (!details.requestingUrl || details.requestingUrl === voiceURL);
    partition.setPermissionCheckHandler((sender, permission, _, details) =>
      permission === 'media' && details.mediaType === 'audio' && ownPage(sender, details));
    partition.setPermissionRequestHandler((sender, permission, callback, details) => {
      callback(permission === 'media' && details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === 'audio' && ownPage(sender, details));
    });

    const close = () => {
      if (panel === window && !window.isDestroyed()) window.destroy();
    };
    contents.once('render-process-gone', close);
    window.on('hide', () => setImmediate(close));
    window.on('closed', () => {
      if (panel === window) {
        pending = undefined;
        panel = undefined;
        partition.setPermissionCheckHandler(null);
        partition.setPermissionRequestHandler(null);
        onVisibilityChange();
      }
      voice.detach(window);
    });
    voice.attach(window);
    window.loadURL(voiceURL).then(() => {
      if (panel !== window || window.isDestroyed()) return;
      window.showInactive();
      onVisibilityChange();
      contents.send('lightmao:voice-open', pending, false);
      pending = undefined;
    }, close);
  }
  return {
    openVoice: (mode = 'chat') => show(mode, false),
    toggleVoice: (mode = 'chat') => show(mode, true),
    fitToScreen() {
      if (panel && !panel.isDestroyed()) panel.setBounds(panelBounds(petBounds(), panel.getBounds()));
    },
    visible: () => !!panel && !panel.isDestroyed() && panel.isVisible(),
    close() {
      panel?.destroy();
    },
  };
}

module.exports = { createVoiceWindow };
