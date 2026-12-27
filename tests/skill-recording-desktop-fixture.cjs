const assert = require('node:assert/strict');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, desktopCapturer } = require('electron');
const { origin } = require('../apps/desktop/transport.cjs');
const { registerSkillRecording } = require('../apps/desktop/skill-recording.cjs');

// Keep all windows off screen. Run the real IPC bridges, Chromium permission
// request and media stream, but never enumerate or access the user's desktop.
app.setPath('userData', process.argv[2]);
app.on('browser-window-created', (_, win) => {
  let visible = false;
  win.show = win.showInactive = () => {
    visible = true;
  };
  win.isVisible = () => visible;
  win.focus = () => {};
});
const source = { id: 'window:2', name: '演示窗口' };
const getSources = async () => [{ id: 'screen:1', name: '合成屏幕' }, source];
desktopCapturer.getSources = getSources;
assert.equal(desktopCapturer.getSources, getSources);

async function wait(check) {
  for (let i = 0; i < 125; i++) {
    if (await check()) return;
    await delay(40);
  }
  throw Error(String(check));
}

async function check() {
  const target = new BrowserWindow({
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  await target.loadURL('data:text/html,<body style="background:teal">Demo</body>');
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'test-workbench',
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, '../apps/desktop/preload.cjs'),
    },
  });
  win.show();
  const wc = win.webContents;
  const session = wc.session;
  const setHandler = session.setDisplayMediaRequestHandler.bind(session);
  session.setDisplayMediaRequestHandler = (handler, options) =>
    setHandler(
      (request, done) =>
        handler(request, (choice) => {
          // Translate only the expected selection to a synthetic, app-owned WebFrame.
          done(choice?.video === source ? { video: target.webContents.mainFrame } : null);
        }),
      options,
    );

  function trusted(event) {
    assert.equal(event.sender, wc);
    assert.equal(event.senderFrame, wc.mainFrame);
    assert.equal(new URL(event.senderFrame.url).origin, origin);
  }
  registerSkillRecording(win, trusted, '');
  session.protocol.handle(
    'https',
    () => new Response('<body>Test</body>', { headers: { 'content-type': 'text/html' } }),
  );
  await win.loadURL(origin + '/');
  const run = (s) => wc.executeJavaScript(s, true);
  const extra = () => BrowserWindow.getAllWindows().find((w) => w !== target && w !== win);
  const panel = (s) => extra().webContents.executeJavaScript(s, true);
  const click = (id) => panel("document.getElementById('" + id + "').click()");
  const settled = async () => (await run('result')) !== 'pending';

  await run(`
    window.api = window.lightmaoDesktop.skillRecording;
    window.capture = (audio=false) => {
      window.result = 'pending';
      navigator.mediaDevices.getDisplayMedia({ video: true, audio }).then(s => {
        window.stream = s;
        window.result = s.getTracks().map(t => t.kind).join('/');
      }, () => { window.result = 'denied'; });
    };
    window.actions = [];
    api.onAction(a => {
      actions.push(a);
      if (a === 'stop') {
        stream.getTracks().forEach(t => t.stop());
        api.hide();
      }
    });
    capture(true);
  `);
  await wait(settled);
  assert.equal(await run('result'), 'denied');
  assert(!extra());
  await assert.rejects(run('api.show(false)'));
  const subframe = await run(`
    new Promise(resolve => {
      const f = document.createElement('iframe');
      f.onload = () => resolve(true);
      f.src = '/preview';
      document.body.append(f);
    });
  `);
  assert(subframe);
  assert.equal(
    await wc.mainFrame.frames[0].executeJavaScript(
      'navigator.mediaDevices.getDisplayMedia({video:true}).then(()=>true,()=>false)',
      true,
    ),
    false,
  );
  assert(!extra());

  await run('capture()');
  await wait(() => extra()?.isVisible());
  await wait(() => panel("!!document.querySelector('input')"));
  assert(await panel("document.getElementById('share').disabled"));
  assert.equal(await panel('typeof window.skillNarration'), 'undefined');
  await panel("document.querySelector('input').click()");
  await click('screens');
  assert(await panel("document.getElementById('share').disabled"));
  assert.equal(await panel("document.querySelector('.name').textContent"), '合成屏幕');
  await click('cancel');
  await wait(settled);
  assert.equal(await run('result'), 'denied');
  await wait(() => !extra());

  async function start() {
    await run('capture()');
    await wait(() => extra()?.isVisible());
    await wait(() => panel("!!document.querySelector('input')"));
    await panel("document.querySelector('input').click()");
    await click('share');
    await wait(settled);
    assert.equal(await run('result'), 'video');
    await run('api.show(false)');
    await wait(() => panel("!document.getElementById('bar').hidden"));
  }

  await start();
  const bar = extra();
  await run('capture()');
  await wait(settled);
  assert.equal(await run('result'), 'denied');
  assert.equal(extra(), bar);
  await click('mark');
  await click('pause');
  await wait(async () => (await run('actions.join()')) === 'mark,pause');
  await run('api.show(true)');
  await wait(() => panel("document.getElementById('mark').disabled"));
  await click('pause');
  await wait(async () => (await run('actions.join()')) === 'mark,pause,resume');
  await run('api.show(false)');
  await click('stop');
  await wait(() => !extra());
  assert.equal(await run('actions.join()'), 'mark,pause,resume,stop');
  assert.equal(await run('stream.active'), false);

  await start();
  win.emit('hide');
  await wait(() => !extra());
  await wait(async () => !(await run('stream.active')));
}
app
  .whenReady()
  .then(check)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
