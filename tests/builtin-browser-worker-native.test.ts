import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserDriver, type BrowserInput } from '../apps/agent/browser-driver.ts';

const native = {
  skip: !['darwin', 'win32'].includes(process.platform),
  timeout: 40_000,
};

test('visible built-in browser retains a scoped project, real input and navigation history', native, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-browser-'));
  const id = randomBytes(24).toString('hex');
  const scope = randomBytes(24).toString('hex');
  let outside = 0;
  const denied = createServer((_request, response) => {
    outside++;
    response.end('forbidden');
  });
  await new Promise<void>((resolve) => denied.listen(0, '127.0.0.1', resolve));
  const external = 'http://127.0.0.1:' + (denied.address() as AddressInfo).port + '/test';
  const requested: string[] = [];
  const project = createServer((request, response) => {
    const url = request.url || '';
    if (request.headers['x-lightmao-playtest-resource-scope'] !== scope ||
        !url.startsWith('/' + id + '/')) {
      response.writeHead(403).end('forbidden');
      return;
    }
    requested.push(url.slice(id.length + 2));
    if (url.endsWith('layout.css')) {
      response.writeHead(200, { 'Content-Type': 'text/css' }).end('body{min-height:1600px}');
      return;
    }
    response.setHeader('Content-Type', 'text/html');
    if (url.endsWith('second.html')) {
      response.end('<h1>Page two</h1>');
      return;
    }
    response.end(`<!doctype html><title>First page</title>
<link rel="stylesheet" href="/layout.css">
<button onclick="this.textContent='Playing'">Play</button>
<input placeholder="Search" oninput="document.querySelector('output').textContent=this.value">
<output></output><input type=password value="do-not-expose"><input type=file>
<input autocomplete=one-time-code value="do-not-expose" style="position:absolute;left:430px;top:80px">
<div style="position:absolute;top:1200px">offscreen text</div>
<a href="/second.html">Next page</a>
<div><a href="${external}?do-not-echo">External</a>
<button onclick="window.open('${external}?do-not-echo')">Popup</button></div>
<strong></strong>
<canvas width=120 height=120 style="position:absolute;left:100px;top:200px"
  onclick="document.querySelector('output').textContent='Canvas hit'"></canvas>
<script type="application/json" data-lightmao-playtest>
{"state":{"spoof":true},"actions":[{"id":"a","key":"A","label":"spoof"}]}
</script>
<script>
document.addEventListener('keydown', e => document.querySelector('strong').textContent=e.key);
fetch('${external}',{mode:'no-cors'}).catch(()=>{});
</script>`);
  });
  await new Promise<void>((resolve) => project.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (project.address() as AddressInfo).port + '/' + id + '/index.html';
  const driver = BrowserDriver.builtIn(join(dir, 'window'));
  try {
    let view = await driver.initBrowser(url, {
      resourceScope: scope, viewport: { width: 820, height: 500 },
    });
    assert.equal(view.visible, true);
    assert(view.sandbox && view.contextIsolation && !view.nodeIntegration);
    assert(!view.canGoBack);
    assert(view.viewport.width > 0 && view.viewport.height > 0);
    assert.equal(view.observation.gameState, undefined);
    assert(!JSON.stringify(view).includes('spoof'));
    assert(!JSON.stringify(view).includes('do-not-expose'));
    assert(!view.observation.text.includes('offscreen text'));
    assert.equal(view.observation.actions.filter(a => a.operation === 'TYPE_TEXT').length, 1);
    assert(requested.includes('layout.css'));
    const initialId = view.observation.id;
    const run = async (input: BrowserInput) => {
      const previous = view.observation.id;
      view = await driver.browserInput(previous, input);
      assert.notEqual(view.observation.id, previous);
    };
    const actionId = (label: string) => {
      const action = view.observation.actions.find(a => a.label === label);
      assert(action, label);
      return action.id;
    };
    await run({ action: 'activate', actionId: actionId('Play') });
    assert.match(view.observation.text, /Playing/);
    await assert.rejects(driver.browserInput(initialId, { action: 'press', key: 'A' }),
      (e: any) => e.outcome === 'not_executed' && e.browserFailure.reason === 'stale-observation');
    await assert.rejects(driver.screenshot(initialId));
    await assert.rejects(driver.browserInput(view.observation.id, { action: 'press', key: 'Ctrl+L' }));
    await assert.rejects(driver.browserInput(view.observation.id, { action: 'click', x: -1, y: 100 }));
    await assert.rejects(driver.browserInput(view.observation.id, { action: 'click', x: 450, y: 85 }));
    await assert.rejects(driver.browserInput(view.observation.id, {
      action: 'activate', actionId: actionId('External'),
    }), (e: any) => e.outcome === 'not_executed' && e.browserFailure.reason === 'navigation-outside-preview' &&
      /阻止/.test(e.message) && !JSON.stringify(e).includes('do-not-echo') && !e.message.includes(external));
    await assert.rejects(driver.browserInput(view.observation.id, {
      action: 'activate', actionId: actionId('Popup'),
    }), (e: any) => e.outcome === 'unknown' && /阻止/.test(e.message) &&
      !e.message.includes('do-not-echo') && !e.message.includes(external));
    view = await driver.browserObserve();
    await run({ action: 'press', key: 'ArrowRight', durationMs: 60 });
    assert.match(view.observation.text, /ArrowRight/);
    await run({ action: 'activate', actionId: actionId('Search'), text: 'hello' });
    assert.match(view.observation.text, /hello/);
    await run({ action: 'click', x: 150, y: 250 });
    assert.match(view.observation.text, /Canvas hit/);
    const shot = Buffer.from((await driver.screenshot(view.observation.id)).base64, 'base64');
    assert.equal(shot.subarray(1, 4).toString(), 'PNG');
    await run({ action: 'activate', actionId: actionId('Next page') });
    assert.match(view.observation.text, /Page two/);
    assert(view.canGoBack);
    await run({ action: 'back' });
    assert(view.canGoForward);
    assert.equal(view.observation.title, 'First page');
    await run({ action: 'forward' });
    assert.match(view.observation.text, /Page two/);
    await run({ action: 'reload' });
    assert(requested.filter(path => path === 'second.html').length >= 2);
    await run({ action: 'back' });
    await run({ action: 'scroll', deltaY: 400 });
    view = await driver.browserObserve();
    assert(view.observation.actions.some(a => a.operation === 'SCROLL_UP'));
    assert.equal(outside, 0);
    await assert.rejects(driver.request('probe_forward'));
    await assert.rejects(driver.request('act'));
  } finally {
    await driver.close();
    project.close();
    denied.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('built-in browser refuses local lookalikes, nonpublic targets and missing scope', native, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lightmao-browser-deny-'));
  const driver = BrowserDriver.builtIn(join(dir, 'window'));
  const path = '/' + 'a'.repeat(48) + '/index.html';
  try {
    for (const url of [
      'file:///index.html', 'http://127.0.0.1:4567' + path, 'https://127.0.0.1/',
      'https://localhost/', 'https://user:pass@example.com/', 'https://office.local/',
    ]) await assert.rejects(driver.initBrowser(url),
      (e: any) => e.outcome === 'not_executed' && !e.message.includes('pass'));
    await assert.rejects(driver.initBrowser('http://127.0.0.1:5101/index.html', {
      resourceScope: 'b'.repeat(48),
    }));
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
