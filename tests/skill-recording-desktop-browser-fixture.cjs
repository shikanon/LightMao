const assert = require('node:assert/strict');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const { origin } = require('../apps/desktop/transport.cjs');
const { browserPanels } = require('../apps/desktop/browser-panel.cjs');

app.setPath('userData', process.argv[2]);
// Serve only the in-memory fixture. No real sites, account or desktop input.
const html = (body) =>
  new Response('<meta charset="utf-8">' + body, {
    headers: { 'content-type': 'text/html' },
  });
require('../apps/desktop/browser-profiles.cjs').prepareProfile = async (session) => {
  session.protocol.handle('https', (req) =>
    new URL(req.url).pathname === '/next'
      ? html('<button id="download">导出</button>')
      : html(`
      <button id="test"><span>查询</span></button>
      <label>关键词<input id="search" type="search"></label>
      <label data-private hidden for="q">内部试验名字</label><input id="q">
      <div data-private><label for="ancestor">内部试验名字</label></div><input id="ancestor">
      <div style="display:none"><label for="css">内部试验名字</label></div><input id="css">
      <input id="mirror" aria-label="主题" oninput="this.setAttribute('aria-label',this.value)">
      <textarea id="anonymous" oninput="this.setAttribute('aria-label',this.value)"></textarea>
      <input id="previous" oninput="this.setAttribute('aria-label',this.value)">
      <label for="mutating">目的地</label><input id="mutating" oninput="this.labels[0].textContent=this.value">
      <button id="preview">预览<span style="display:none">内部</span><span style="visibility:hidden">资料</span><span style="opacity:0">文档</span></button>
      <input id="secret" aria-label="凭据" type="password">
      <label><input type="checkbox" id="check">仅已完成</label>
      <form aria-label="报表" onsubmit="return false"><button id="save">保存</button></form>
      <button id="recall" data-private>NEVERSHARE</button>
      <button id="other" aria-label="复制 token">NEVERSHARE</button>
      <button id="leak">https://foo.invalid/?k=NEVERSHARE</button>
      <a id="next" href="/next?token=NEVERSHARE">下一步</a>
    `),
  );
  return () => {};
};
async function wait(check) {
  for (let i = 0; i < 125; i++) {
    if (await check()) return;
    await delay(40);
  }
  throw Error(String(check));
}

async function check() {
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 650,
    webPreferences: {
      partition: 'test-window',
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      preload: join(__dirname, '../apps/desktop/preload.cjs'),
    },
  });
  win.isVisible = () => true;
  const wc = win.webContents;
  browserPanels(
    () => win,
    (event) => assert.equal(event.senderFrame, wc.mainFrame),
    'test',
  ).register();
  wc.session.protocol.handle('https', () => html('Workspace'));
  await win.loadURL(origin + '/');
  const run = (s) => wc.executeJavaScript(s, true);
  await run(`
    window.events = [];
    window.api = window.lightmaoDesktop.browserPanel;
    api.subscribe(event => { if(event.type==='recording') events.push(event); });
    undefined;
  `);
  const token = randomUUID();
  const command = (op, value) =>
    run(
      'api.command(' +
        JSON.stringify(op) +
        ',' +
        JSON.stringify(token) +
        ',' +
        JSON.stringify(value) +
        ')',
    );
  const last = () => run('events.at(-1)');
  await command('open', {
    owner: 'local',
    profile: { id: 'shared', name: '测试', userAgent: '' },
    url: 'https://fixture.invalid/',
  });
  await wait(() => win.contentView.children.length);
  const tab = win.contentView.children[0].webContents;
  const received = [];
  tab.ipc.on('lightmao:record-step', (_event, _revision, input) => received.push(input));
  await wait(() => tab.getURL().startsWith('https://fixture.invalid') && !tab.isLoading());
  await assert.rejects(command('record-start'));
  await command('layout', { x: 20, y: 60, width: 820, height: 500 });
  tab.debugger.attach('1.3');
  await tab.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const act = (cmd, payload) => tab.debugger.sendCommand('Input.' + cmd, payload);
  const click = async (id) => {
    const { x, y } = await tab.executeJavaScript(`(() => {
      const rect=document.getElementById('${id}').getBoundingClientRect();
      return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
    })()`);
    for (const type of ['mouseDown', 'mouseUp'])
      tab.sendInputEvent({
        type,
        x: Math.round(x),
        y: Math.round(y),
        button: 'left',
        clickCount: 1,
      });
    await tab.executeJavaScript('1');
  };
  await click('test');
  assert.equal(await last(), undefined);
  await command('record-start');
  assert.equal((await last()).state, 'recording');
  await tab.executeJavaScript(
    "document.querySelector('#test').click();document.querySelector('#check').click();document.querySelector('#check').click()",
  );
  await click('test');
  await wait(async () => (await last()).steps.length > 0);
  assert.equal((await last()).steps.length, 1);
  await command('record-pause');
  await click('test');
  await click('previous');
  await act('insertText', { text: '私密文本' });
  await command('record-resume');
  await act('insertText', { text: '私密文本' });
  await click('search');
  await act('insertText', { text: 'NEVERSHARE' });
  for (const id of ['q', 'ancestor', 'css', 'mirror', 'anonymous', 'mirror', 'mutating']) {
    await click(id);
    await act('insertText', { text: '私密文本' });
  }
  await click('preview');
  await click('secret');
  await act('insertText', { text: 'NEVERSHARE' });
  await click('check');
  await click('check');
  await click('save');
  await click('recall');
  await click('other');
  await click('leak');
  await click('next');
  await wait(() => tab.getURL().includes('/next') && !tab.isLoading());
  await click('download');
  await wait(async () => (await last()).steps.at(-1)?.note === '点击「导出」按钮');
  await command('record-stop');
  const snapshot = await last();
  assert.equal(snapshot.state, 'stopped');
  const notes = snapshot.steps.map((s) => s.note);
  assert.equal(notes.filter((n) => n === '点击「查询」按钮').length, 1);
  assert(notes.some((n) => n.includes('关键词')));
  assert.equal(notes.filter((n) => n === '按本次要求填写输入框').length, 5);
  assert(notes.includes('按本次要求填写「目的地」输入框'));
  assert.equal(notes.filter((n) => n === '按本次要求填写「主题」输入框').length, 2);
  assert(notes.includes('点击「预览」按钮'));
  assert(!JSON.stringify([snapshot, received]).match(/内部|私密文本|资料|文档/));
  assert(
    !JSON.stringify([snapshot, received]).match(/NEVERSHARE|凭据|invalid|https|token=|复制 token/),
  );
  assert(received.every(({ name, role, action, checked, ...other }) => !Object.keys(other).length));
  assert(notes.includes('选中「仅已完成」复选框'));
  assert(notes.includes('取消选中「仅已完成」复选框'));
  assert(notes.includes('点击「保存」按钮，提交「报表」表单'));
  assert(notes.includes('点击「下一步」链接'));
  assert(notes.at(-1) === '点击「导出」按钮');
  await command('record-start');
  await click('download');
  await wait(async () => (await last()).steps.length === 1);
  await command('layout', null);
  assert.equal((await last()).state, 'stopped');
  await command('close');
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
