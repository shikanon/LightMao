// Run with node --import tsx. Both origins and all transfers stay on loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, writeFile, rm, truncate } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ComputerSession } from '../apps/agent/computer/tools.ts';

const root = await mkdtemp(join(tmpdir(), 'lm-transfers-'));
const name = '视频 文件.mp4';
const path = join(root, name);
const received = [];
const digest = async (stream) => {
  const h = createHash('sha256');
  for await (const chunk of stream) h.update(chunk);
  return h.digest('hex');
};
const local = async (handler) => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
};
const files = await local(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.url === '/upload' && req.method === 'POST') {
    received.push(await digest(req));
    return res.end('received' + received.length);
  }
  if (req.url.startsWith('/diagnostic')) return res.writeHead(503).end();
  if (req.url === '/iframe') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<input type=file aria-label="cross-origin" onchange="parent.postMessage('framed','*')">`);
  }
  if (req.url === '/file') {
    res.setHeader('Content-Disposition', 'attachment; filename="large.mp4"');
    return createReadStream(path).pipe(res);
  }
  res.end('<body>second origin</body>');
});
const site = await local((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (/^\/export[123]$/.test(_req.url)) {
    res.setHeader('Content-Disposition', 'attachment; filename="' + _req.url.slice(1) + '.txt"');
    res.end(_req.url);
    return;
  }
  res.end(`<body><input id="original" hidden type=file multiple>
    <input id="draft" aria-label="draft" value="saved" style="position:absolute;top:120px;left:5px">
    <iframe src="${files.url}/iframe"></iframe>
    <input type=file hidden webkitdirectory aria-label="folder" onchange="statusText.innerText=this.files[0].webkitRelativePath">
    <div id="shadow"></div>
    <button onclick="const i=document.createElement('input');i.type='file';document.body.append(i);i.onchange=()=>statusText.innerText='later'+attempts;++attempts;setTimeout(()=>i.click(),8000)">late-file</button>
    <button onclick="setTimeout(()=>{let a=document.createElement('a');a.href='/export3';a.download='export3.txt';a.click()},1300)">export-later</button>
    <button onclick="for(let n=1;n<=2;n++)setTimeout(()=>{let a=document.createElement('a');a.href='/export'+n;a.download='export'+n+'.txt';a.click()},1000*n)">export-pair</button>
    <button onclick="statusText.innerText=[document.cookie, original.files.length, draft.value].join('-')">proof</button>
    <button onclick="const f=document.createElement('input');f.type='file';document.body.append(f);f.click()">choose</button>
    <a href="${files.url}/file">download video</a>
    <a target="_blank" href="${files.url}/popup">popup</a>
    <p id=statusText></p><script>
    let attempts=0;
    document.cookie='example=test';
    fetch('${files.url}/diagnostic?private-value');
    window.onmessage=e=>statusText.innerText=e.data;
    const inner=document.createElement('input');
    inner.type='file';inner.setAttribute('aria-label','shadow-file');
    shadow.attachShadow({mode:'open'}).append(inner);
    inner.onchange=()=>statusText.innerText='shadow-selected';
    document.addEventListener('change',async e=>{
      if(e.target.webkitdirectory || e.target.onchange) return;
      const r=await fetch('${files.url}/upload',{method:'POST',body:e.target.files[0]});
      document.getElementById('statusText').innerText=await r.text();
    });
    </script></body>`);
});
const start = await local((_req, res) => res.writeHead(302, { Location: site.url }).end());
let preview;
const session = new ComputerSession({
  root,
  fullAccess: true,
  run: 'fixture',
  signal: new AbortController().signal,
  host: {
    platform: { nativeWindows: false, browsers: ['chrome'] },
    present(_run, active) { preview = active; },
    async ask(_run, _req, _signal, _stop, auto) {
      if (_req.kind === 'handoff') {
        assert.equal(auto, false);
        assert.equal(_req.resume, 'interactive');
        const frame = await preview.handoff({ type: 'frame' });
        if (_req.detail === 'extra') {
          assert(frame.data && frame.origin === files.url);
          return true;
        }
        assert(frame.data && frame.origin === site.url);
        for (const event of ['down','up'])
          await preview.handoff({ type: 'pointer', x: 0.08, y: 0.16, event });
        await preview.handoff({ type: 'key', value: 'End' });
        await preview.handoff({ type: 'text', value: '-human' });
        return true;
      }
      assert.equal(auto, true);
      return true;
    },
    async chooseFile(_, item) {
      return join(root, item.name);
    },
    end() {},
  },
  stop() {},
  modelCanSee: () => false,
  validate: async () => {},
});
let seq = 0,
  view,
  tree;
async function step(name, args = {}) {
  const tool = session.tools().find((t) => t.name === 'computer_' + name);
  const id = String(++seq);
  const result = await tool.execute(id, args);
  assert(!result.details.failed, result.content[0].text);
  const fields = JSON.parse(result.content[0].text);
  view = fields.view;
  tree = session
    .project([{ ...result, role: 'toolResult', toolCallId: id, toolName: tool.name }])[0]
    .content.map((c) => c.text)
    .join('\n');
  return fields;
}
function ref(text) {
  const target = tree.split('\n').find((l) => l.includes(text) && l.includes('[ref='));
  assert(target, tree);
  return target.match(/\[ref=([eu]\d+)\]/)[1];
}
try {
  await writeFile(path, 'fixture');
  await truncate(path, 65 * 1024 * 1024);
  const hash = await digest(createReadStream(path));
  await step('session', { action: 'open', url: start.url });
  assert(tree.includes(site.url), tree);
  assert((await step('wait', {text:'HTTP_503'})).match,tree);
  assert(!tree.includes('private-value'));
  console.log('PASS dependency receipt reports the origin and status only');
  for (const [i, label] of ['UPLOAD', 'choose'].entries()) {
    await step('action', { action: 'upload', ref: ref(label), view, path: i ? path : name });
    assert((await step('wait', { text: 'received' + (i + 1) })).match, tree);
    assert.equal(received[i], hash);
  }
  console.log('PASS cross-site navigation, two 65 MiB uploads, both hashes verified');
  const resumed = await step('session', { action:'handoff', text:'登录' });
  assert(resumed.resumed);
  await step('action', { action:'click', ref:ref('proof'), view });
  assert(tree.includes('example=test-1-saved-human'),tree);
  console.log('PASS original-page handoff, cookie, selected file, draft and user input');
  await step('session', { action:'handoff', text:'extra', url:files.url + '/login' });
  await step('action', { action:'click', ref:ref('proof'), view });
  assert(tree.includes('example=test-1-saved-human'), tree);
  console.log('PASS explicit login in same context retained the original page');
  await mkdir(join(root,'folder','nested'), { recursive:true });
  await writeFile(join(root,'folder','nested','a.txt'),'content');
  for (const [label,status] of [['cross-origin','framed'],['shadow-file','shadow-selected'],['folder','folder/nested/a.txt'],['late-file','later1']]) {
    const input = label === 'folder' ? {directory:'folder'} : {path:'folder/nested/a.txt'};
    await step('action', { action:'upload', ref:ref(label), view, chooserWaitMs:12500, ...input });
    assert((await step('wait', {text:status})).match,tree);
    console.log('PASS upload',label);
  }
  const pair = await step('action', { action:'download', ref:ref('export-pair'), view, expectedDownloads:2, downloadWaitMs:1500 });
  const late = await step('observe',{downloads:true, downloadWaitMs:3000});
  const receipts = [...pair.downloads, ...late.downloads];
  assert.equal(receipts.length,2);
  assert.equal(late.downloadBatch.missing,0);
  for (const [i, receipt] of receipts.entries())
    assert.equal(receipt.sha256,createHash('sha256').update('/export'+(i+1)).digest('hex'));
  console.log('PASS delayed multi-downloads and checksums');
  const delayed = await session.tools().find(t=>t.name==='computer_action').execute(String(++seq), {
    action:'download', ref:ref('export-later'), view, downloadWaitMs:100,
  });
  assert.equal(delayed.details.code,'DOWNLOAD_PENDING');
  assert.equal(delayed.details.dispatched,true);
  const receivedLater = await step('observe', {downloads:true, downloadWaitMs:4000});
  assert.equal(receivedLater.downloads.length,1);
  assert.equal(receivedLater.downloads[0].verified,true);
  assert.equal(receivedLater.downloadBatch.missing,0);
  console.log('PASS generation timeout then collect through observe with no replay');
  const result = await step('action', {
    action: process.argv.includes('--click') ? 'click' : 'download',
    ref: ref('download video'),
    view,
  });
  assert.equal(result.download.sha256, hash);
  assert.equal(await digest(createReadStream(join(root, 'large.mp4'))), hash);
  console.log('PASS cross-site 65 MiB download', result.download);
  await step('observe');
  await step('action', { action: 'click', ref: ref('popup'), view });
  assert((await step('wait', { text: 'second origin' })).match, tree);
  console.log('PASS new window observed');
} finally {
  await session.close();
  for (const server of [start, site, files]) server.close();
  await rm(root, { recursive: true, force: true });
}
