const { BrowserWindow, ipcMain, screen } = require('electron');
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { createVoiceWindow } = require('./pet/voice-window.cjs');

const pagePath = join(__dirname, 'pet', 'index.html');
const pageURL = pathToFileURL(pagePath).href;
const sizes = { small: 120, medium: 160, large: 208 };
const motions = ['heart', 'petting', 'rest'];
const defaults = {
  enabled: false,
  size: 'medium',
  alwaysOnTop: true,
  motion: 'heart',
  reactToActivity: true,
};
const activities = new Set([
  'typing',
  'typing-fast',
  'typing-stop',
  'send',
  'working',
  'idle',
  'complete',
  'confirm',
  'file',
  'land',
]);
const validSize = (size) => typeof size === 'string' && Object.hasOwn(sizes, size);

function createDesktopPet({ profile, openWorkbench, uiSkin, onChange, voice }) {
  const settingsPath = join(profile, 'desktop-pet.json');
  let settings = { ...defaults };
  let motionStartedAt = Date.now();
  let position;
  let pet;
  const panel = createVoiceWindow(voice, () => pet?.getBounds(), () => {
    if (pet && !pet.isDestroyed() && !pet.webContents.isLoadingMainFrame())
      pet.webContents.send('lightmao:pet-voice', panel.visible());
  });
  let moveTimer;
  let working = false;
  let layoutPosition;
  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings = {
      enabled: saved.enabled === true,
      size: validSize(saved.size) ? saved.size : defaults.size,
      alwaysOnTop: saved.alwaysOnTop !== false,
      motion: motions.includes(saved.motion) ? saved.motion : defaults.motion,
      reactToActivity: saved.reactToActivity !== false,
    };
    if (Number.isSafeInteger(saved.position?.x) && Number.isSafeInteger(saved.position?.y))
      position = saved.position;
  } catch {}

  function save(preferences) {
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const temporary = settingsPath + '.tmp';
    writeFileSync(temporary, JSON.stringify({ ...preferences, position }) + '\n', {
      mode: 0o600,
    });
    renameSync(temporary, settingsPath);
  }

  function getPreferences() {
    return { ...settings, motionStartedAt };
  }

  function bounds() {
    const width = sizes[settings.size];
    const height = width + 33;
    const display = position ? screen.getDisplayNearestPoint(position) : screen.getPrimaryDisplay();
    const area = display.workArea;
    return {
      x: Math.max(
        area.x,
        Math.min(position?.x ?? area.x + area.width - width - 24, area.x + area.width - width),
      ),
      y: Math.max(
        area.y,
        Math.min(position?.y ?? area.y + area.height - height - 28, area.y + area.height - height),
      ),
      width,
      height,
    };
  }

  function fitToScreen() {
    if (pet && !pet.isDestroyed()) {
      const next = bounds();
      layoutPosition = `${next.x}:${next.y}`;
      pet.setBounds(next);
    }
    panel.fitToScreen();
  }

  function applyTopMode(window) {
    // Windows can lower floating-level windows when repositioning them behind its taskbar.
    window.setAlwaysOnTop(
      settings.alwaysOnTop,
      process.platform === 'win32' ? 'pop-up-menu' : 'floating',
    );
  }

  function sendMotion(window) {
    window.webContents.send('lightmao:pet-motion', settings.motion, motionStartedAt);
  }

  function sendSkin(window) {
    window.webContents.send('lightmao:pet-skin', uiSkin());
  }

  function applySkin() {
    if (pet && !pet.isDestroyed() && !pet.webContents.isLoadingMainFrame()) sendSkin(pet);
  }

  function sendActivity(activity) {
    if (pet && !pet.isDestroyed() && !pet.webContents.isLoadingMainFrame())
      pet.webContents.send('lightmao:pet-activity', activity);
  }

  function signal(activity) {
    if (!activities.has(activity)) return;
    if (activity === 'working' || activity === 'idle') working = activity === 'working';
    if (settings.reactToActivity) sendActivity(activity);
  }

  function watchPointer(window) {
    let direction = 'center';
    let candidate = direction;
    let candidateSince = 0;
    const timer = setInterval(() => {
      if (window.isDestroyed() || !window.isVisible() || window.webContents.isLoadingMainFrame())
        return;
      let next = 'center';
      let outside = true;
      if (settings.reactToActivity) {
        const { x, y, width } = window.getBounds();
        const cursor = screen.getCursorScreenPoint();
        const dx = cursor.x - x - width / 2;
        const dy = cursor.y - y - width * 0.44;
        outside = Math.hypot(dx, dy) > Math.max(175, width * 1.5);
        if (!outside && Math.max(Math.abs(dx), Math.abs(dy)) > width * 0.14) {
          const horizontal = direction === 'left' || direction === 'right';
          next =
            Math.abs(dx) * (horizontal ? 1.2 : 1) >= Math.abs(dy) * (horizontal ? 1 : 1.15)
              ? dx < 0
                ? 'left'
                : 'right'
              : dy < 0
                ? 'up'
                : 'down';
        }
      }
      if (next !== candidate) {
        candidate = next;
        candidateSince = Date.now();
      } else if (next !== direction && Date.now() - candidateSince >= (outside ? 500 : 130)) {
        direction = next;
        window.webContents.send('lightmao:pet-look', direction);
      }
    }, 70);
    window.once('closed', () => clearInterval(timer));
  }

  function syncWindow(previous) {
    if (!settings.enabled) {
      pet?.destroy();
      return;
    }
    if (pet) {
      if (settings.size !== previous?.size) fitToScreen();
      if (settings.alwaysOnTop !== previous?.alwaysOnTop) applyTopMode(pet);
      if (settings.motion !== previous?.motion && !pet.webContents.isLoadingMainFrame())
        sendMotion(pet);
      return;
    }
    const window = new BrowserWindow({
      ...bounds(),
      title: '轻喵桌面宠物',
      focusable: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      skipTaskbar: true,
      fullscreenable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        preload: join(__dirname, 'pet', 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    pet = window;
    window.setMenu(null);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('did-finish-load', () => {
      sendSkin(window);
      window.webContents.send('lightmao:pet-voice', panel.visible());
      if (settings.reactToActivity && working)
        window.webContents.send('lightmao:pet-activity', 'working');
    });
    let lastPosition = window.getPosition();
    let lastLanding = lastPosition.join(':');
    const land = () => {
      if (window.isDestroyed() || !window.isVisible()) return;
      const location = window.getPosition().join(':');
      if (location !== lastLanding && location !== layoutPosition) signal('land');
      lastLanding = location;
      layoutPosition = undefined;
    };
    if (process.platform === 'win32') window.on('moved', land);
    window.on('move', () => {
      const [x, y] = window.getPosition();
      if (x === lastPosition[0] && y === lastPosition[1]) return;
      lastPosition = [x, y];
      position = { x, y };
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => {
        moveTimer = undefined;
        try {
          save(settings);
        } catch (error) {
          console.error('无法保存桌面宠物的位置', error.message);
        }
        if (process.platform !== 'win32') land();
      }, 250);
    });
    window.on('closed', () => {
      if (pet === window) pet = undefined;
    });
    window.on('close', (event) => {
      event.preventDefault();
      // Wait for the native close callback to return before destroying its window.
      setImmediate(() => {
        if (pet === window) hidePet();
      });
    });
    window.loadFile(pagePath).then(
      () => {
        if (window.isDestroyed()) return;
        window.showInactive();
        applyTopMode(window);
        watchPointer(window);
      },
      () => {
        if (window.isDestroyed()) return;
        console.error('无法打开轻喵桌面宠物');
        window.destroy();
        try {
          update({ enabled: false });
        } catch (error) {
          console.error(error.message);
        }
      },
    );
  }

  function update(change) {
    if (
      !change ||
      typeof change !== 'object' ||
      Array.isArray(change) ||
      Object.keys(change).some((key) => !Object.hasOwn(defaults, key)) ||
      ('enabled' in change && typeof change.enabled !== 'boolean') ||
      ('size' in change && !validSize(change.size)) ||
      ('alwaysOnTop' in change && typeof change.alwaysOnTop !== 'boolean') ||
      ('reactToActivity' in change && typeof change.reactToActivity !== 'boolean') ||
      ('motion' in change && !motions.includes(change.motion))
    )
      throw new Error('桌面宠物设置无效');
    const previous = settings;
    const next = { ...previous, ...change };
    save(next);
    settings = next;
    if (next.motion !== previous.motion) motionStartedAt = Date.now();
    syncWindow(previous);
    if (previous.reactToActivity !== next.reactToActivity)
      sendActivity(next.reactToActivity && working ? 'working' : 'reset');
    onChange(getPreferences());
    return getPreferences();
  }

  function petAction(event, action) {
    if (
      !pet ||
      event.sender !== pet.webContents ||
      event.senderFrame !== pet.webContents.mainFrame ||
      event.senderFrame.url !== pageURL
    )
      return;
    if (action === 'open') openWorkbench();
    if (action === 'voice') {
      if (panel.visible()) panel.close();
      else panel.openVoice('chat');
    }
    if (action === 'hide') hidePet();
  }

  function hidePet() {
    try {
      update({ enabled: false });
    } catch (error) {
      console.error(error.message);
    }
  }

  ipcMain.on('lightmao:pet-action', petAction);
  screen.on('display-removed', fitToScreen);
  screen.on('display-metrics-changed', fitToScreen);
  return {
    getPreferences,
    update,
    signal,
    openVoice: panel.openVoice,
    toggleVoice: panel.toggleVoice,
    applySkin,
    start: syncWindow,
    dispose() {
      if (moveTimer) {
        clearTimeout(moveTimer);
        try {
          save(settings);
        } catch (error) {
          console.error(error.message);
        }
      }
      screen.removeListener('display-removed', fitToScreen);
      screen.removeListener('display-metrics-changed', fitToScreen);
      ipcMain.removeListener('lightmao:pet-action', petAction);
      panel.close();
      pet?.destroy();
    },
  };
}

module.exports = { createDesktopPet };
