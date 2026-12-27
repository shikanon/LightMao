const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { connectVoice, voiceFailure } = require('./voice-realtime.cjs');
const { createVoiceControl } = require('./voice-control.cjs');

const page = pathToFileURL(join(__dirname, 'pet', 'voice.html')).href;
const accelerator = 'CommandOrControl+Shift+Space';

function voiceCommands({ execute, dispatch, emit }) {
  let current;
  const show = (text, final = true) => emit({ type: 'action', text, final });
  const speak = text => emit({ type: 'speak', text });
  function cancel() {
    if (!current) return;
    const task = current;
    current = undefined;
    clearTimeout(task.timer);
    task.abort.abort();
    if (task.forwarded) dispatch({ id: task.id, cancel: true, command: '' });
  }
  function update({ id, status, text } = {}) {
    if (!current || current.id !== id || typeof text !== 'string') return;
    clearTimeout(current.timer);
    show(text.slice(0, 400), status !== 'running');
    if (status !== 'running') {
      current = undefined;
      speak(status === 'completed' ? '请查看结果' : '请查看提示');
    }
  }
  async function command(text) {
    const clean = text.replace(/[。.!！?？,，\s]/g, '');
    if (!clean || /^(嗯+|啊+|好的?|那个|呃+|喂|谢谢)$/u.test(clean)) {
      emit({ type: 'status', text: current ? '操作中' : '等待指令' });
      return;
    }
    if (/^(?:[轻清青]喵)?(?:请)?(?:停|停止|停下|打断|取消|停止操作|取消任务|停止任务|stop)$/i.test(clean)) {
      cancel();
      show('已请求停止');
      return;
    }
    if (current) return show('上一项仍在执行，可说「停止」', false);
    const task = { id: randomUUID(), abort: new AbortController() };
    current = task;
    show('正在操作…', false);
    try {
      const result = await execute(text, task.abort.signal);
      if (current !== task) return;
      if (result !== null) {
        current = undefined;
        show(result);
        speak(result);
        return;
      }
      task.forwarded = true;
      task.timer = setTimeout(() => {
        if (current !== task) return;
        cancel();
        show('工作台未响应，请检查 LightMao 会话');
      }, 10000);
      dispatch({ id: task.id, command: text });
    } catch (error) {
      if (current !== task) return;
      clearTimeout(task.timer);
      current = undefined;
      show(error.message || '请检查目标窗口');
      speak('请查看提示');
    }
  }
  return { command, update, cancel };
}

function installVoice({ win, trusted, apiBase, open, toggle, shortcut, saveShortcut,
  ipcMain, globalShortcut, powerMonitor, authorize, connect = connectVoice, driver = createVoiceControl() }) {
  let pending;
  function requestSession(mode) {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) throw Error('请先登录 LightMao。');
    const id = randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => finish({ status: 0 }), 18000);
    function finish(result) {
      if (pending?.id !== id) return;
      clearTimeout(timer);
      pending = undefined;
      if (typeof result?.ticket === 'string' && /^[\w-]{43}$/.test(result.ticket)) resolve(result.ticket);
      else reject(Error(result ? voiceFailure(result.status) : '已结束语音'));
    }
    pending = { id, finish };
    win.webContents.send('lightmao:voice-session', id, mode);
    return promise;
  }
  let panel, stream, commands, version = 0, registered = false;
  const valid = event => panel && !panel.isDestroyed() && event.sender === panel.webContents &&
    event.senderFrame === panel.webContents.mainFrame && event.senderFrame?.url === page;
  function stop() {
    version++;
    pending?.finish();
    stream?.close();
    stream = undefined;
    commands?.cancel();
    commands = undefined;
  }
  function dismiss() {
    stop();
    if (panel && !panel.isDestroyed()) panel.destroy();
  }
  function emit(payload) {
    if (panel && !panel.isDestroyed()) panel.webContents.send('lightmao:voice-event', payload);
  }
  function dispatch(message) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) {
      if (!message.cancel) throw Error('请打开 LightMao 工作台');
      return;
    }
    win.webContents.send('lightmao:voice-task', message);
  }
  const listeners = [];
  function on(channel, listener) {
    ipcMain.on(channel, listener);
    listeners.push([channel, listener]);
  }
  ipcMain.handle('lightmao:voice-start', async (event, mode) => {
    if (!valid(event) || !panel.isVisible() || !['chat', 'control'].includes(mode))
      throw Error('请重新打开语音窗口');
    stop();
    const own = version;
    const ticket = await (authorize ?? requestSession)(mode);
    if (own !== version || !valid(event)) throw Error('已结束语音');
    if (mode === 'control') commands = voiceCommands({
      execute: (text, signal) => driver.execute(text, signal), dispatch, emit,
    });
    const connection = connect({
      mode, apiBase, ticket,
      onCommand: text => { if (own === version) void commands?.command(text); },
      emit: payload => {
        if (own !== version) return;
        if (payload.type === 'error') stop();
        emit(payload);
      },
    });
    stream = connection;
    try {
      await connection.ready;
    } catch (error) {
      if (own === version) stop();
      throw error;
    }
  });
  on('lightmao:voice-audio', (event, bytes) => { if (valid(event)) stream?.audio(bytes); });
  on('lightmao:voice-mute', (event, muted) => {
    if (valid(event) && typeof muted === 'boolean') stream?.mute(muted);
  });
  on('lightmao:voice-stop', event => { if (valid(event)) stop(); });
  on('lightmao:voice-session-result', (event, id, result) => {
    try { trusted(event); } catch { return; }
    if (pending && pending.id === id) pending.finish(result);
  });
  on('lightmao:voice-end-session', event => {
    try { trusted(event); } catch { return; }
    dismiss();
  });
  on('lightmao:voice-cancel', event => {
    if (!valid(event)) return;
    stream?.cancel();
    commands?.cancel();
  });
  on('lightmao:voice-task-update', (event, value) => {
    try { trusted(event); } catch { return; }
    if (value && ['running', 'completed', 'error'].includes(value.status)) commands?.update(value);
  });
  function register(enable) {
    if (enable && !registered) {
      try { registered = globalShortcut.register(accelerator, () => toggle('control')); }
      catch { registered = false; }
    } else if (!enable && registered) {
      globalShortcut.unregister(accelerator);
      registered = false;
    }
  }
  if (shortcut) register(true);
  ipcMain.handle('lightmao:voice-settings', async (event, change = {}) => {
    trusted(event);
    if (typeof change.shortcut === 'boolean') {
      register(change.shortcut);
      if (change.shortcut && !registered) throw Error('快捷键不可用，请检查是否被其他应用占用。');
      saveShortcut(registered);
    }
    return { shortcut: registered, mac: process.platform === 'darwin' };
  });
  ipcMain.handle('lightmao:voice-open-panel', (event, mode) => {
    trusted(event);
    if (mode === 'control' || mode === 'chat') open(mode);
  });
  win?.webContents.on('render-process-gone', dismiss);
  win?.webContents.on('did-navigate', dismiss);
  for (const event of ['suspend', 'lock-screen']) powerMonitor.on(event, dismiss);
  return {
    attach(window) {
      if (panel && panel !== window) dismiss();
      panel = window;
    },
    detach(window) {
      if (panel === window) { stop(); panel = undefined; }
    },
    dispose() {
      dismiss();
      register(false);
      for (const [channel, listener] of listeners) ipcMain.removeListener(channel, listener);
      for (const name of ['start', 'settings', 'open-panel']) ipcMain.removeHandler('lightmao:voice-' + name);
      win?.webContents.off('render-process-gone', dismiss);
      win?.webContents.off('did-navigate', dismiss);
      for (const event of ['suspend', 'lock-screen']) powerMonitor.off(event, dismiss);
    },
  };
}
module.exports = { installVoice, voiceCommands };
