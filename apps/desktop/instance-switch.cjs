const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { newer } = require('./site-updater.cjs');

// The existing instance can only consent to quitting. It never executes a path
// or command supplied by the second process. Each process relaunches only itself.
function claimInstance({ app, dialog, version, openWindow, legacyTimeout = 3000 }) {
  const ticket = randomUUID();
  const pathFor = (id) => join(app.getPath('userData'), 'switch-' + id + '.reply');
  const request = app.isPackaged ? { ticket, version } : {};
  if (!app.requestSingleInstanceLock(request)) {
    if (!app.isPackaged) app.quit();
    else {
      // Chromium must not open the running workbench's disk cache while waiting.
      const cache = join(app.getPath('userData'), 'launcher-cache');
      mkdirSync(cache, { recursive: true });
      app.setPath('sessionData', cache);
      void waitForOwner(pathFor(ticket), version, app, dialog, legacyTimeout)
        .catch((e) => console.warn('Version switch:', e.message))
        .finally(() => app.quit());
    }
    return false;
  }

  let prompting = false;
  app.on('second-instance', async (_event, _args, _cwd, data) => {
    openWindow();
    if (
      !app.isPackaged ||
      typeof data?.ticket !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(data.ticket)
    )
      return;
    const file = pathFor(data.ticket);
    const reply = (state) =>
      writeFileSync(file, state, {
        mode: 0o600,
        flag: state === 'switch' || state === 'cancel' ? 'w' : 'wx',
      });
    try {
      if (prompting || typeof data.version !== 'string' || !newer(data.version, version))
        return reply('keep');
      reply('waiting');
      prompting = true;
      try {
        const { response } = await dialog.showMessageBox({
          type: 'question',
          title: '切换轻喵版本',
          message: `退出 v${version} 并切换到 v${data.version}？`,
          detail: '退出会停止本地任务。请先保存未提交的内容，或等任务完成后再切换。',
          buttons: ['退出并切换', '继续使用当前版本'],
          defaultId: 1,
          cancelId: 1,
        });
        if (readFileSync(file, 'utf8') !== 'waiting') return;
        if (response !== 0) return reply('cancel');
        // before-quit drains the running agent before Electron reaches will-quit.
        app.once('will-quit', () => {
          app.releaseSingleInstanceLock();
          try {
            reply('switch');
          } catch {
            /* The launcher may have been closed. */
          }
        });
        app.quit();
      } finally {
        prompting = false;
      }
    } catch (e) {
      console.warn('Version switch:', e.message);
    }
  });
  return true;
}

async function waitForOwner(file, version, app, dialog, legacyTimeout) {
  let acknowledged = false;
  const start = Date.now();
  try {
    while (Date.now() - start < (acknowledged ? 300000 : legacyTimeout)) {
      let state;
      try {
        state = readFileSync(file, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (state === 'keep' || state === 'cancel') return;
      if (state === 'switch') return app.relaunch();
      if (state === 'waiting') acknowledged = true;
      await delay(150);
    }
    if (acknowledged) return;
    // 0.2.0 and 0.2.1 only focus their window and cannot acknowledge a switch.
    await app.whenReady();
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: '轻喵已在运行',
      message: `尚未切换到你刚打开的 v${version}`,
      detail:
        '请保存工作，在原窗口选择「文件 → 退出轻喵」，再点击「启动此版本」。仅关闭窗口可能仍会在后台运行。',
      buttons: ['启动此版本', '取消'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response === 0) app.relaunch();
  } finally {
    try {
      unlinkSync(file);
    } catch {
      /* Legacy builds do not write a reply. */
    }
  }
}

module.exports = { claimInstance };
