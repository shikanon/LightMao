const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { connectVoice } = require('./voice-realtime.cjs');

const barURL = pathToFileURL(join(__dirname, 'skill-recording.html')).href;

// One instance for the lifetime of one recording bar. The ticket stays in the
// main process. Only the bar can send PCM, and only the workbench gets text.
function configureNarration(panel, win, apiBase, trusted, connect = connectVoice) {
  const bar = panel.webContents;
  const workbench = win.webContents;
  const { session } = bar;
  const done = Promise.withResolvers();
  let voice,
    online = false,
    listening = false,
    paused = false,
    closed = false;
  let generation = 0,
    hasAudio = false,
    drain;
  const visible = () =>
    !panel.isDestroyed() && panel.isVisible() && !bar.isDestroyed() && bar.getURL() === barURL;
  const allowed = (sender, details) =>
    sender === bar &&
    details.isMainFrame &&
    (!details.requestingUrl || details.requestingUrl === barURL) &&
    online &&
    !paused &&
    !closed &&
    !drain &&
    visible();
  session.setPermissionCheckHandler(
    (sender, permission, _, details) =>
      permission === 'media' && details.mediaType === 'audio' && allowed(sender, details),
  );
  session.setPermissionRequestHandler((sender, permission, decide, details) => {
    decide(
      permission === 'media' &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === 'audio' &&
        allowed(sender, details),
    );
  });

  function control(type) {
    listening = false;
    if (!bar.isDestroyed()) bar.send('skill-narration:control', { type, id: ++generation });
  }
  function notify(type, text) {
    if (!closed && !workbench.isDestroyed())
      workbench.send('skill-recording:narration', { type, text });
  }
  function cancel() {
    if (closed) return;
    closed = true;
    clearTimeout(drain);
    if (voice && !drain) control('stop');
    voice?.close();
    if (!workbench.isDestroyed()) workbench.ipc.removeHandler('skill-recording:narrate');
    workbench.off('did-start-navigation', navigation);
    session.setPermissionCheckHandler(() => false);
    session.setPermissionRequestHandler((_, _permission, decide) => decide(false));
    done.resolve();
  }
  function navigation(event) {
    if (event.isMainFrame && !event.isSameDocument) cancel();
  }
  workbench.on('did-start-navigation', navigation);
  panel.once('closed', cancel);

  function fail(reason) {
    notify('error', reason + ' 仍可用文字补充讲解。');
    cancel();
  }
  function emit(event) {
    if (event.type === 'error') fail(event.text);
    if (event.type === 'user' && event.final) notify('text', event.text);
  }
  workbench.ipc.handle('skill-recording:narrate', async (event, ticket) => {
    trusted(event);
    if (closed || voice || !visible() || typeof ticket !== 'string' || !/^[\w-]{43}$/.test(ticket))
      throw Error('无法开启语音讲解，请用文字补充。');
    try {
      // "control" selects the ASR-only model. Never dispatch voice commands.
      voice = connect({ mode: 'control', apiBase, ticket, emit, onCommand: () => {} });
      await voice.ready;
      if (closed) return;
      online = true;
      if (!paused) control('start');
    } catch {
      fail('无法连接语音服务。');
    }
  });
  const fromBar = (event) =>
    !closed && !paused && !drain && online && visible() && event.senderFrame === bar.mainFrame;
  bar.ipc.on('skill-narration:state', (event, value) => {
    if (!fromBar(event) || value?.id !== generation) return;
    if (value.type === 'ready') {
      listening = true;
      notify('ready', '正在听讲解');
    } else if (value.type === 'error') {
      fail(value.denied ? '麦克风未获授权，请检查系统设置。' : '麦克风不可用，请检查输入设备。');
    }
  });
  bar.ipc.on('skill-narration:audio', (event, bytes) => {
    if (!listening || !fromBar(event) || !(bytes instanceof Uint8Array) || bytes.length !== 1280)
      return;
    hasAudio = true;
    voice.audio(bytes);
  });

  // The recognizer finalizes an utterance after 500 ms of silence. Stop the
  // physical microphone immediately and flush with 600 ms of synthetic silence.
  function flush() {
    if (hasAudio) voice.audio(Buffer.alloc(19200));
  }
  return {
    pause() {
      if (paused || closed || drain) return;
      paused = true;
      if (online) {
        control('pause');
        flush();
      }
    },
    resume() {
      if (!paused || closed || drain) return;
      paused = false;
      if (online) control('start');
    },
    stop() {
      if (!closed && !drain) {
        if (!hasAudio) cancel();
        else {
          drain = setTimeout(cancel, 1500);
          control('stop');
          if (!paused) flush();
        }
      }
      return done.promise;
    },
    cancel,
  };
}

module.exports = { configureNarration };
