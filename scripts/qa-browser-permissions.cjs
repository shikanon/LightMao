// Run with Electron. Use fake devices and a synthetic tab as the only source.
// No desktop enumeration, physical microphone, webcam or screen is needed.
const { app, BrowserWindow } = require('electron');
const { createServer } = require('node:http');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { bindPermissions } = require('../apps/desktop/browser-permissions.cjs');

app.setPath(
  'userData',
  mkdtempSync(join(process.env.LIGHTMAO_QA_ARTIFACT_DIR || tmpdir(), 'device-qa-')),
);
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
app.commandLine.appendSwitch('disable-background-timer-throttling');
const server = createServer((_req, res) => res.end('<html><body>Device fixture</body></html>'));
async function run() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await app.whenReady();
  const options = {
    show: false,
    webPreferences: { sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  };
  const win = new BrowserWindow(options);
  const other = new BrowserWindow(options);
  const wc = win.webContents;
  let agentActive = false, focused = true;
  let active = true,
    grant = true,
    choices = 0;
  const asks = [];
  const notice = bindPermissions(
    wc,
    { isFocused: () => focused },
    () => active,
    async (_win, site, devices) => {
      assert.equal(site, origin);
      asks.push([...devices].sort().join(','));
      return grant;
    },
    async (_win, _signal, site) => {
      assert.equal(site, origin);
      choices++;
      return grant ? other.webContents.mainFrame : null;
    },
    { agentActive: () => agentActive },
  );
  await other.loadURL(origin + '/source');
  await win.loadURL(origin);
  const request = (expression) =>
    wc.executeJavaScript(
      `(async () => {
    try {
      const stream = await navigator.mediaDevices.${expression};
      const tracks = stream.getTracks();
      const types = tracks.map(t => t.kind).sort().join(',');
      for (const t of tracks) t.stop();
      return types;
    } catch (error) { return error.name; }
  })()`,
      true,
    );
  assert.equal(await request('getUserMedia({ video:true, audio:true })'), 'audio,video');
  assert.equal(await request('getUserMedia({ video:true })'), 'video');
  assert.deepEqual(asks, ['audio,video']);
  console.log('PASS fake camera + microphone, one prompt for the site');
  assert.equal(await request('getDisplayMedia({video:true})'), 'video');
  grant = false;
  assert.match(await request('getDisplayMedia({video:true})'), /Error$/);
  assert.equal(choices, 2);
  assert.match(notice(), /未选择/);
  console.log('PASS share a test tab, re-select and cancel');
  active = false;
  assert.match(await request('getDisplayMedia({video:true})'), /Error$/);
  assert.equal(choices, 2);
  console.log('PASS inactive tab cannot start screen sharing');
  agentActive = true;
  focused = false;
  grant = true;
  const waiting = request('getDisplayMedia({video:true})');
  for (let i = 0; i < 100 && !notice.waitingForTab(); i++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert(notice.waitingForTab());
  assert.match(notice(), /等待设备授权/);
  assert.equal(win.isVisible(), false);
  active = true;
  notice.visibilityChanged();
  assert(notice.waitingForTab());
  assert.equal(choices, 2);
  focused = true;
  notice.visibilityChanged();
  assert.equal(await waiting, 'video');
  assert(!notice.waitingForTab());
  assert.equal(choices, 3);
  assert.equal(notice(), undefined);
  console.log('PASS pending display request waits for explicit tab selection and focus');
  grant = false;
  active = true;
  await win.loadURL('about:blank');
  await win.loadURL(origin);
  assert.match(await request('getUserMedia({ video:true })'), /Error$/);
  assert.deepEqual(asks, ['audio,video', 'video']);
  assert.match(notice(), /未获得摄像头/);
  console.log('PASS leaving and revisiting the site requires a new camera decision');
  // Use the real isolated preload/IPC, keeping this synthetic login hidden.
  const seen = [];
  const frame = (await other.webContents.capturePage()).toJPEG(80).toString('base64');
  const { showRequest } = require('../apps/desktop/computer-request.cjs');
  let approval;
  const result = showRequest({ kind: 'handoff', resume: 'interactive', target: origin, detail: 'test' }, {
    onCreate(panel) { approval = panel; panel.showInactive = () => {}; },
    interactive(input) {
      if (input.type === 'frame') return { data: frame, origin };
      seen.push(input);
    },
  });
  let ready;
  for (let i = 0; i < 50 && !ready; i++) {
    await new Promise(resolve => setTimeout(resolve,100));
    ready = await approval.webContents.executeJavaScript(
      "document.getElementById('live')?.naturalWidth > 0"
    ).catch(() => false);
  }
  assert(ready, 'local handoff image did not load');
  await approval.webContents.executeJavaScript(`
    for (const key of ['1','2','Enter']) document.getElementById('live').dispatchEvent(
      new KeyboardEvent('keydown',{ key, bubbles:true }));
    document.getElementById('confirm').click();
  `).catch(() => {});
  assert.equal(await result,true);
  assert.deepEqual(seen.map(input => input.value), ['1','2','Enter']);
  console.log('PASS isolated live handoff frame and keyboard, explicit resume');
  win.destroy();
  other.destroy();
}
const timeout = setTimeout(() => {
  console.error('Media test timed out');
  app.exit(1);
}, 25000);
run()
  .then(
    () => 0,
    (error) => {
      console.error(error);
      return 1;
    },
  )
  .then((code) => {
    clearTimeout(timeout);
    server.close();
    app.exit(code);
  });
