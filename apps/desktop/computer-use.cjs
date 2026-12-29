const { app, BrowserWindow, dialog, globalShortcut, nativeImage, screen, shell } = require('electron');
const { showRequest, permissions } = require('./computer-request.cjs');
const { join, basename, parse } = require('node:path');
const { existsSync } = require('node:fs');
const { randomUUID } = require('node:crypto');

const shortcut = 'CommandOrControl+Shift+Escape';
function preview(bytes, clip, maxEdge = 1280) {
  let image = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (image.isEmpty()) return;
  // The private driver reports the page in fractions of the window so Retina
  // and non-Retina captures use the same coordinate space.
  if (clip) {
    const { width, height } = image.getSize();
    const x = Math.round(clip.x * width);
    const y = Math.round(clip.y * height);
    const w = Math.round(clip.width * width);
    const h = Math.round(clip.height * height);
    if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width && y + h <= height)) return;
    image = image.crop({ x, y, width: w, height: h });
    if (image.isEmpty()) return;
  }
  for (let edge = maxEdge; edge >= 400; edge -= 160) {
    const { width, height } = image.getSize();
    if (Math.max(width, height) > edge)
      image = image.resize(width >= height ? { width: edge } : { height: edge });
    const jpg = image.toJPEG(76);
    if (jpg.length <= 96000) return { ...image.getSize(), data: jpg.toString('base64') };
  }
}

function installComputerUse(child, getWindow) {
  let active;
  const pending = new Map();
  function changed(a, target) {
    if (!a.target && !target) return;
    a.target = target;
    const win = getWindow?.();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('lightmao:computer-preview-changed', a.run, target?.token);
  }
  function query(a, op, input) {
    const id = randomUUID();
    return new Promise((resolve) => {
      function finish(result) {
        clearTimeout(timer);
        pending.delete(id);
        resolve(result);
      }
      const timer = setTimeout(finish, 8000);
      pending.set(id, finish);
      try {
        child.postMessage({ computer: op, id, run: a.run, token: a.target.token, ...(input && { input }) });
      } catch {
        finish();
      }
    });
  }
  function end(cancel) {
    const a = active;
    if (!a) return;
    active = undefined;
    changed(a, undefined);
    for (const finish of pending.values()) finish();
    a.controller.abort();
    if (a.registered) globalShortcut.unregister(shortcut);
    if (a.bar && !a.bar.isDestroyed()) a.bar.destroy();
    if (cancel) child.postMessage({ computer: 'stop', run: a.run });
  }
  function indicator(a) {
    if (a.bar) return a.bar.showInactive();
    const area = screen.getPrimaryDisplay().workArea;
    const bar = (a.bar = new BrowserWindow({
      width: 288,
      height: 48,
      x: area.x + area.width - 304,
      y: area.y + 16,
      show: false,
      alwaysOnTop: true,
      frame: false,
      resizable: false,
      skipTaskbar: true,
      focusable: false,
      backgroundColor: '#172234',
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
    }));
    bar.setContentProtection(true);
    bar.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    bar.webContents.on('will-navigate', (e) => {
      e.preventDefault();
      if (active === a) end(true);
    });
    bar.on('closed', () => {
      if (active === a) end(true);
    });
    void bar
      .loadFile(join(__dirname, 'computer-use.html'), {
        hash: a.registered ? (process.platform === 'darwin' ? 'shortcut' : 'ctrl') : 'button',
      })
      .then(() => {
        if (active === a && !a.waiting) bar.showInactive();
      })
      .catch(() => {
        if (active === a) end(true);
      });
  }
  async function selectFile(a, file) {
    if (!a.nextFile || a.nextFile.mode !== file.mode || a.busy) return false;
    const { automatic } = a.nextFile;
    a.nextFile = undefined;
    a.busy = true;
    try {
      if (file.mode === 'save') {
        const directory = app.getPath('downloads');
        const name = basename(file.name);
        if (automatic) {
          // The agent validates the extension and publishes via a no-clobber
          // hard link. Only test exact candidate names, never list Downloads.
          const parts = parse(name);
          for (let i = 0; i <= 100; i++) {
            const candidate = i ? parts.name + ' (' + i + ')' + parts.ext : name;
            if (Buffer.byteLength(candidate) > 240) break;
            const path = join(directory, candidate);
            if (!existsSync(path)) return path;
          }
        }
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: '保存浏览器下载',
          message: '选择新文件名。LightMao 不会替换已有文件。',
          defaultPath: join(directory, name),
          buttonLabel: '保存',
        });
        return active === a && !canceled ? filePath : null;
      }
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: '核对 Chrome 下载结果',
        buttonLabel: '核对所选文件',
        message: '请等 Chrome 完成下载，再选择刚保存的文件。仅核对所选文件，不会扫描下载目录。',
        defaultPath: app.getPath('downloads'),
        properties: ['openFile', 'dontAddToRecent'],
      });
      return active === a && !canceled ? filePaths[0] : null;
    } finally {
      a.busy = false;
    }
  }
  async function request(message) {
    const { run, approval, png, file } = message;
    if (active && active.run !== run) return false;
    if (typeof message.openWebUrl === 'string') {
      if (!active || active.busy || active.webTarget === undefined) return false;
      const expected = active.webTarget;
      active.webTarget = undefined;
      const url = new URL(message.openWebUrl);
      if (!['http:', 'https:'].includes(url.protocol) || url.href.length > 2048 ||
          url.username || url.password || url.origin !== expected) return false;
      // Agent dispatch only. Links the user clicks use the normal desktop handler.
      await shell.openExternal(url.href, { activate: false });
      // Resolve the OS handler without sending a private URL over a second channel.
      try {
        const name = app.getApplicationNameForProtocol(url.protocol);
        const known = { 'Google Chrome': 'chrome', 'Microsoft Edge': 'msedge', Firefox: 'firefox',
          'Mozilla Firefox': 'firefox', 'Brave Browser': 'brave', Chromium: 'chromium' };
        const handler = process.platform === 'darwin' ? name : known[name] || name;
        if (handler) return { app: handler };
      } catch {}
      return true;
    }
    if (png) return active?.bar && !active.busy ? preview(png, message.clip) : false;
    if (file) return active ? selectFile(active, file) : false;
    if (
      !approval ||
      active?.busy ||
      !['open', 'action', 'screenshot', 'handoff', 'download'].includes(approval.kind)
    )
      return false;
    const pause = approval.kind === 'handoff';
    if (!active) {
      if (approval.kind !== 'open' && !pause) return false;
      active = {
        run,
        controller: new AbortController(),
        registered: globalShortcut.register(shortcut, () => end(true)),
      };
    }
    const a = active;
    // Only the agent utility process supplies the account policy. Keep ownership,
    // the stop shortcut and the file request sequence identical in both modes.
    const automatic =
      message.fullAccess === true &&
      !pause &&
      (!approval.permission || permissions()[approval.permission] === true);
    a.busy = true;
    const source = a.target;
    a.waiting = !automatic;
    if (!automatic) a.bar?.hide();
    a.nextFile = undefined;
    a.webTarget = undefined;
    try {
      const yes =
        automatic ||
        (await showRequest(approval, {
          mainWindow: getWindow?.(),
          interactive: approval.resume === 'interactive' && source
            ? input => active === a && a.waiting && a.target === source && query(a, 'handoff-input', input)
            : undefined,
          signal: a.controller.signal,
          shortcut: a.registered,
          fullAccess: message.fullAccess === true,
        }));
      if (!yes || active !== a) {
        if (pause && active === a) end(true);
        return false;
      }
      if (approval.kind === 'open' && approval.externalWeb === true)
        a.webTarget = approval.target;
      if (approval.kind === 'download')
        a.nextFile = { mode: approval.native ? 'verify' : 'save', automatic };
      if ((!automatic || !a.bar) && (!pause || ['window', 'panel', 'interactive'].includes(approval.resume))) indicator(a);
      return true;
    } finally {
      a.busy = a.waiting = false;
    }
  }
  child.on('message', (message) => {
    if (active && message?.run === active.run) {
      if (message.computer === 'preview') changed(active, message.target);
      if (message.computer === 'preview-result') pending.get(message.id)?.(message.result);
    }
    if (message?.computer === 'end' && message.run === active?.run) end(false);
    if (message?.computer !== 'request') return;
    void request(message)
      .catch(() => false)
      .then((result) => {
        if (result === false && active?.run === message.run) end(false);
        child.postMessage({ computer: 'reply', id: message.id, result });
      })
      .catch(() => {
        if (active?.run === message.run) end(true);
      });
  });
  child.once('exit', () => end(false));
  // Workbench requests cannot answer an approval or choose a different OS
  // window. A new open rotates the token even within the same run.
  return async (op, run, token) => {
    const a = active;
    const target = a?.target;
    if (!target || a.run !== run) return;
    if (op === 'focus') {
      if (!target.native || target.token !== token || a.focusing) return false;
      a.focusing = true;
      try {
        const result = await query(a, 'focus');
        return active === a && a.target?.token === token && result?.focused === true;
      } finally {
        a.focusing = false;
      }
    }
    if (op !== 'read' || target.token === token) return;
    // Coalesce a mount and a simultaneous refresh into one scoped capture.
    if (a.reading?.target !== target) {
      const frame = query(a, 'frame').then((result) => {
        if (active !== a || a.target !== target) return;
        const data = result?.png
          ? preview(result.png, undefined, target.native ? 720 : 1280)?.data
          : result?.data;
        return { ...target, data };
      }).finally(() => {
        if (a.reading?.target === target) a.reading = undefined;
      });
      a.reading = { target, frame };
    }
    return a.reading.frame;
  };
}
module.exports = { installComputerUse, preview };
