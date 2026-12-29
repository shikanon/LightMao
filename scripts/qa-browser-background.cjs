// Run with node scripts/qa-browser-background.cjs. Use an isolated profile,
// a hidden parent and loopback-only content. No account or external upload.
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');

if (!process.versions.electron) {
  const profile = mkdtempSync(join(tmpdir(), 'lm-hidden-panel-'));
  try {
    const result = spawnSync(require('electron'), ['--user-data-dir=' + profile, __filename], {
      stdio: 'inherit', timeout: 75000, killSignal: 'SIGKILL',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
  }
} else {
  const { app, BaseWindow, BrowserWindow, WebContentsView } = require('electron');
  app.dock?.hide();
  app.whenReady().then(async () => {
    const downloadsDir = mkdtempSync(join(app.getPath('userData'), 'downloads-'));
    app.setPath('downloads', downloadsDir);
    const { createRuntime } = require('../apps/desktop/playtest-worker.cjs');
    const html = `<!doctype html><meta charset="utf-8"><title>${'T'.repeat(550)}title-tail</title>
      <div hidden>${'<p>hidden</p>'.repeat(5500)}</div>
      <select>${Array.from({ length: 1200 }, (_, i) => '<option>' + i + '</option>').join('')}</select>
      <button onclick="if(event.isTrusted)statusText.textContent='clicked'">Start</button>
      <input oninput="statusText.textContent=this.value" onkeydown="if(event.key==='Enter'&&event.isTrusted)statusText.textContent='entered'">
      <input hidden type="file" onchange="statusText.textContent='file-added'">
      <button onclick="const f=document.createElement('input'); f.type='file'; f.hidden=true; document.body.append(f); f.onchange=()=>statusText.textContent='chooser-added'; f.click()">Choose</button>
      <output id="statusText"></output>
      <p style="height:26px;overflow:hidden">${'Y'.repeat(18000)}text-tail</p>
      <div style="height:1000px"></div><p>scroll-tail</p>`;
    const api = createServer((_req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end('same-host-works');
    });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
    const sockets = new (require('ws').WebSocketServer)({ server: api });
    sockets.on('connection', client => client.send('socket-works'));
    const apiURL = 'http://127.0.0.1:' + api.address().port;
    const advanced = `<body>
      <input hidden type="file" webkitdirectory onchange="statusText.textContent='folder:'+this.files.length">
      <div id="shadow"></div>
      <iframe src="/frame"></iframe>
      <button onclick="const f=document.createElement('input');f.type='file';document.body.append(f);f.onchange=()=>statusText.textContent='delayed-'+runs;++runs;setTimeout(()=>f.click(),8000)">Delayed</button>
      <button onclick="for(let n=1;n<=2;n++)setTimeout(()=>{const a=document.createElement('a');a.href='/export'+n;a.download='item'+n+'.txt';a.click()},5200+400*n)">Export</button>
      <button onclick="const w=window.open('about:blank');w.document.body.innerHTML='hello-popup';w.location='/popup'">Blank</button>
      <form method="post" action="/popup" rel="opener" target="_blank"><input name="secret" value="saved"><button>Post</button></form>
      <button onclick="checkDependency()">Dependency</button>
      <output id="statusText"></output><p id="dependency"></p><p id="socketText"></p><p id="overrideText"></p>
      <script>
      let runs=0;
      const socket=new WebSocket('${apiURL.replace('http:','ws:')}');
      socket.onmessage=e=>socketText.textContent=e.data;
      function checkDependency(){
        fetch('${apiURL.replace('127.0.0.1','localhost')}').then(r=>r.text())
          .then(()=>overrideText.textContent='dependency-allowed')
          .catch(()=>overrideText.textContent='dependency-blocked');
      }
      checkDependency();
      const f=document.createElement('input'); f.type='file'; f.hidden=true;
      shadow.attachShadow({mode:'open'}).append('shadow-text',f);
      f.onchange=()=>statusText.textContent='shadow';
      window.onmessage=e=>statusText.textContent=e.data;
      fetch('${apiURL}').then(r=>r.text()).then(t=>dependency.textContent=t);
      </script></body>`;
    const server = createServer((req, res) => {
      if (/^\/export[12]$/.test(req.url)) {
        res.setHeader('Content-Disposition', 'attachment; filename="file.txt"');
        return res.end(req.url);
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/advanced') return res.end(advanced);
      if (req.url === '/frame') return res.end(`<body>frame-text<input type=file hidden onchange="parent.postMessage('frame','*')">`);
      if (req.url === '/popup') return res.end(`<body>popup-${req.method}<button onclick="opener.postMessage('restored-${req.method}','*'); window.close()">Return</button></body>`);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const parent = new BaseWindow({ show: false });
    let wc;
    const panel = createRuntime({
      agentActive: () => true,
      async attach(partition) {
        const view = new WebContentsView({ webPreferences: {
          session: partition, contextIsolation: true, sandbox: true,
          nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
        } });
        wc = view.webContents;
        view.setVisible(false);
        view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
        parent.contentView.addChildView(view);
        wc.focus = () => { throw Error('Unexpected focus'); };
        return {
          webContents: wc, loadURL: (...args) => wc.loadURL(...args),
          isDestroyed: () => wc.isDestroyed(), isVisible: () => false, canOperate: () => true,
          canFocus: () => false, isMinimized: () => false, getContentBounds: () => view.getBounds(),
          getBounds: () => view.getBounds(), destroy: () => wc.close(),
        };
      },
    });
    let page = await panel.request({ op: 'init', fullAccess: true, url: origin });
    assert.equal(page.background, true);
    assert(page.observation.title.endsWith('title-tail'));
    assert(page.observation.text.includes('text-tail'));
    assert.equal(page.observation.actions.filter(a => a.operation === 'SELECT').length, 1200);
    assert.deepEqual(page.observation.sourceTruncationReasons, []);
    console.log('PASS 5500 hidden nodes, 18000-character text, title and 1200 options');
    const send = async (input, expected) => {
      page = await panel.request({ op: 'browser_input', observationId: page.observation.id, input });
      assert.equal(page.background, true);
      assert.equal(parent.isFocused(), false);
      assert.equal(wc.debugger.isAttached(), false);
      assert(page.observation.text.includes(expected), 'Missing ' + expected);
      if (input.action === 'upload') assert.equal(page.fileSelection.verified, true);
      console.log('PASS hidden panel', input.action, expected);
    };
    const find = op => page.observation.actions.find(a => a.operation === op).id;
    await send({ action: 'activate', actionId: find('CLICK') }, 'clicked');
    await send({ action: 'activate', actionId: find('TYPE_TEXT'), text: 'edited' }, 'edited');
    await send({ action: 'press', key: 'Enter' }, 'entered');
    const path = join(app.getPath('userData'), 'sample.txt');
    writeFileSync(path, 'fixture');
    const file = { action: 'upload', files: [path], origin };
    await send({ ...file, actionId: page.observation.uploads[0].id }, 'file-added');
    await send({ ...file, actionId: page.observation.actions.find(a => a.label === 'Choose').id }, 'chooser-added');
    await send({ action: 'scroll', deltaY: 700 }, 'scroll-tail');
    const { browserPanels } = require('../apps/desktop/browser-panel.cjs');
    const { EventEmitter } = require('node:events');
    const main = new BrowserWindow({ show: false });
    const controller = browserPanels(() => main, () => true, 'loopback');
    const child = new EventEmitter();
    controller.connect(child);
    const token = 'qa';
    const target = { owner: 'qa', project: 'qa', session: 'qa', run: token, background: true };
    const ask = (op, args = {}) => new Promise((resolve,reject) => {
      child.postMessage = data => {
        if (data.browser === 'reply') {
          if (!data.ok) return reject(Error(JSON.stringify(data)));
          page = data.result;
          assert(!main.isVisible());
          resolve(page);
        }
      };
      child.emit('message', { browser: 'command', token, target, op, args });
    });
    const inspect = async text => {
      for (let i = 0; i < 25 && !page.observation.text.includes(text); i++) {
        await new Promise(done=>setTimeout(done, 100));
        await ask('browser_observe');
      }
      assert(page.observation.text.includes(text), 'missing ' + text + ' in ' + page.observation.text);
    };
    const act = async (input, expected) => {
      await ask('browser_input', { observationId: page.observation.id, input });
      if (input.directory) assert.equal(page.fileSelection.count, 2);
      if (input.action === 'upload') assert.equal(page.fileSelection.verified, true);
      await inspect(expected);
      console.log('PASS embedded', expected);
    };
    const button = name => page.observation.actions.find(a => a.label === name).id;
    await ask('init', { fullAccess: true, url: origin + '/advanced' });
    await inspect('same-host-works');
    await inspect('socket-works');
    await inspect('frame-text');
    await inspect('shadow-text');
    await inspect('dependency-blocked');
    const extra = apiURL.replace('127.0.0.1','localhost');
    assert(page.networkFailures.some(f=>f.origin === extra));
    await ask('browser_dependencies', { origins: [extra] });
    await ask('browser_observe');
    await act({action:'activate',actionId:button('Dependency')},'dependency-allowed');
    console.log('PASS cross-port HTTP and WebSocket, additional explicit origin');
    assert.equal(page.observation.uploads.length, 3, JSON.stringify(page.observation.uploads));
    for (const [scope,expected] of [['框架', 'frame'], ['Shadow DOM','shadow']]) {
      const field = page.observation.uploads.find(a => a.scope?.includes(scope));
      await act({ ...file, actionId: field.id }, expected);
    }
    for (const [name, method] of [['Blank','GET'],['Post','POST']]) {
      await act({ action:'activate', actionId:button(name) }, 'popup-' + method);
      assert.equal(page.popup.depth, 1);
      await act({ action:'activate', actionId:button('Return') }, 'restored-' + method);
      assert.equal(page.popup.depth, 0);
    }
    await act({ action:'activate', actionId:button('Post') }, 'popup-POST');
    await act({ action:'back' }, 'restored-POST');
    assert.equal(page.popup.depth, 0);
    await act({ ...file, actionId:button('Delayed'), chooserWaitMs:12000 }, 'delayed-1');
    await act({ action:'activate', actionId:button('Export'), expectedDownloads:3 }, 'delayed-1');
    for (let i=0; i < 40 && page.downloads?.filter(d=>d.verified).length !== 2; i++) {
      await new Promise(done=>setTimeout(done,250));
      await ask('browser_observe');
    }
    assert.equal(page.downloads?.length,2,JSON.stringify(page.downloads));
    assert.equal(page.downloadBatches.at(-1).missing,1);
    for (const [i,file] of page.downloads.entries()) {
      assert.equal(file.verified,true);
      assert(file.path.startsWith(downloadsDir));
      assert.equal(file.sha256,require('node:crypto').createHash('sha256').update('/export'+(i+1)).digest('hex'));
    }
    console.log('PASS delayed embedded downloads, unique paths, SHA-256 and missing count');
    const folder = mkdtempSync(join(app.getPath('userData'), 'folder-'));
    for (const name of ['1.txt','2.txt']) writeFileSync(join(folder,name),name);
    await act({ action: 'upload', origin, directory: true, files: [folder],
      actionId: page.observation.uploads.find(a => a.directory).id }, 'folder:2');
    child.emit('message', { browser:'release',token });
    sockets.close();
    api.close();
    server.close();
    app.exit(0);
  }).catch(error => {
    console.error(error);
    app.exit(1);
  });
}
