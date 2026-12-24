import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from 'playwright';
import { qaArtifactDirectory } from './verification-output.mjs';

const output = await qaArtifactDirectory('browser-panel');
console.log(output);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-panel-'));
const answers = [];
let step = 0;
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (!body.stream) return res.writeHead(400).end('{}');
  const answer = answers.shift();
  if (!answer) return res.writeHead(400).end('{}');
  const call = typeof answer !== 'string';
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call' + ++step,
            type: 'function',
            function: { name: answer.name, arguments: JSON.stringify(answer.args) },
          },
        ],
      }
    : { role: 'assistant', content: answer };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const end of [false, true])
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              delta: end ? {} : delta,
              finish_reason: end ? (call ? 'tool_calls' : 'stop') : null,
            },
          ],
          ...(end
            ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
            : {}),
        }) +
        '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const api = await createApi({
  dataDir,
  demo: true,
  arkKey: 'fixture',
  arkBase: 'http://127.0.0.1:' + upstream.address().port,
  modelId: 'doubao-seed-evolving',
  contextWindowTokens: 258000,
});
let desktop, page;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const profile = join(dataDir, 'profile');
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key))
      delete env[key];
  Object.assign(env, {
    LIGHTMAO_API_URL: api.app.listeningOrigin,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_DATA_DIR: dataDir,
    LIGHTMAO_USER_DATA_DIR: profile,
  });
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: ['scripts/qa-desktop-entry.cjs'],
    env,
  });
  page = await desktop.firstWindow();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  await desktop.evaluate(({ shell, BrowserWindow }) => {
    globalThis.opened = [];
    shell.openExternal = async (url) => {
      globalThis.opened.push(url);
    };
    globalThis.host = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().startsWith('https://desktop.'),
    );
    host.setSize(1440, 860);
  });
  const views = () =>
    desktop.evaluate(async () =>
      Promise.all(
        host.contentView.children
          .filter((v) => v.webContents && v.getVisible())
          .map(async (v) => ({
            id: v.webContents.id,
            bounds: v.getBounds(),
            text: await v.webContents.executeJavaScript('document.body?.innerText'),
          })),
      ),
    );
  const opened = () => desktop.evaluate(() => globalThis.opened);
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(100);
    }
    throw Error('condition failed ' + check + ' ' + JSON.stringify(await views()));
  }
  const visible = (text) =>
    until(async () => {
      const list = await views();
      return list.length === 1 && list[0].text?.includes(text);
    });
  // BrowserWindow.capturePage excludes native child views. Capture both
  // renderers and place the child pixels at their measured content bounds.
  const shot = async (name) => {
    await delay(200);
    const png = await desktop.evaluate(async ({ nativeImage }) => {
      const { width, height } = host.getContentBounds();
      const bitmap = (await host.capturePage()).resize({ width, height }).toBitmap();
      const view = host.contentView.children.find((v) => v.webContents && v.getVisible());
      const { x, y, width: w, height: h } = view.getBounds();
      const surface = (await view.webContents.capturePage())
        .resize({ width: w, height: h })
        .toBitmap();
      for (let i = 0; i < h; i++)
        surface.copy(bitmap, ((y + i) * width + x) * 4, i * w * 4, (i + 1) * w * 4);
      return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG().toString('base64');
    });
    await writeFile(join(output, name + '.png'), Buffer.from(png, 'base64'));
  };
  await button('管理项目').click();
  await page
    .locator('.projects-page')
    .getByRole('button', { name: '新建项目', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('项目名称', { exact: true }).fill('城市漫游');
  const posted = page.waitForResponse(
    (r) => r.url().endsWith('/local/projects') && r.request().method() === 'POST',
  );
  await dialog.getByRole('button', { name: '创建并开始', exact: true }).click();
  const { root } = await (await posted).json();
  const html = `<!doctype html><meta charset="utf-8"><style>body{padding:10%;background:#edf5f2;color:#144d46;font:16px system-ui}button{border:0;border-radius:30px;padding:12px 24px;background:#155b4e;color:white}a{color:inherit;margin:12px}h1{font-size:3em}</style><small>WALK  /  01</small><h1>沿江散步</h1><p>从钟楼出发，沿着绿道走到老码头。</p><button onclick="this.textContent='已出发'">出发</button><a href="moon.html">夜游路线</a>`;
  await writeFile(join(root, 'index.html'), html);
  await writeFile(join(root, 'moon.html'), html.replace('沿江散步', '月下漫游'));
  const send = async (prompt, ...response) => {
    answers.push(...response);
    await page.getByRole('textbox', { name: '发送消息', exact: true }).fill(prompt);
    await button('发送消息').click();
  };
  await send(
    '列出项目里的日游与夜游路线，再给一个参考链接。',
    '可以对比这两条路线。\n\n[日游路线](index.html) · [夜游路线](moon.html) · [参考站点](https://example.com/)',
  );
  const click = (text) => page.getByText(text, { exact: true }).first().click();
  await page.getByText('参考站点', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.browser-panel:visible').count(), 0);
  assert.deepEqual(await opened(), []);
  await click('日游路线');
  await visible('沿江散步');
  const first = (await views())[0];
  const clickInPage = () =>
    desktop.evaluate(async () => {
      const { webContents: wc } = host.contentView.children.find(
        (v) => v.webContents && v.getVisible(),
      );
      const point = await wc.executeJavaScript(
        "(()=>{const r=document.querySelector('a').getBoundingClientRect();return {x:Math.round(r.x+8),y:Math.round(r.y+8)}})()",
      );
      for (const type of ['mouseDown', 'mouseUp'])
        wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
    });
  await clickInPage();
  await visible('月下漫游');
  await click('日游路线');
  await visible('沿江散步');
  assert.equal((await views())[0].id, first.id);
  await shot('tabs');
  await page.locator('.browser-page:visible .asset-slot-panel > summary').click();
  await page.locator('.browser-page:visible .asset-slot-controls').waitFor();
  await until(async () => (await views())[0]?.bounds.y > first.bounds.y);
  await page.locator('.browser-page:visible .asset-slot-panel > summary').click();
  await button('导出视频').click();
  await dialog.waitFor();
  await until(async () => !(await views()).length);
  await page.keyboard.press('Escape');
  await visible('沿江散步');
  await click('参考站点');
  await page.getByRole('tab', { name: 'example.com' }).waitFor();
  if (process.argv.includes('--network')) {
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.equal(
      await page.locator('.browser-page:visible input').inputValue(),
      'https://example.com/',
    );
    await shot('site');
  }
  assert.deepEqual(await opened(), []);
  await button('关闭 example.com').click();
  await visible('沿江散步');
  await button('展开网页').click();
  await until(async () => (await views())[0]?.bounds.width > first.bounds.width);
  await button('恢复分栏').click();
  await button('在系统浏览器中打开').click();
  await until(async () => (await opened()).length === 1);
  assert.match(await (await fetch((await opened())[0])).text(), /沿江散步/);
  await button('关闭预览面板').click();
  await until(async () => !(await views()).length);
  await page.locator('.browser-choice>button').click();
  await page.locator('.browser-choice section button').last().click();
  await click('参考站点');
  await click('夜游路线');
  await until(async () => (await opened()).length === 3);
  assert.equal((await opened())[1], 'https://example.com/');
  assert.match(await (await fetch((await opened())[2])).text(), /月下漫游/);
  assert.equal((await views()).length, 0);
  await send(
    '打开项目里的 index.html，在内置浏览器中操作给我看。',
    { name: 'browser_open', args: { path: 'index.html' } },
    { name: 'browser_action', args: { action: 'click', ref: 'node-1:click', view: 'v1' } },
    '已点击出发按钮。',
  );
  await visible('已出发');
  await page.getByText('已点击出发按钮。', { exact: true }).first().waitFor();
  await shot('agent');
  await clickInPage();
  await visible('月下漫游');
  assert.equal((await opened()).length, 3);
  assert.equal(await page.locator('.browser-choice>button').innerText(), '本次内置');
  await button('关闭预览面板').click();
  await send(
    '制作一份新的周末路线网页，保存为 trip.html。',
    {
      name: 'write_file',
      args: { path: 'trip.html', content: html.replace('沿江散步', '周末漫游') },
    },
    ...Array(4).fill('已生成 [周末路线](trip.html)，尚未进行运行验证。'),
  );
  await visible('周末漫游');
  assert.equal(await page.locator('.browser-choice>button').innerText(), '系统浏览器');
  assert.equal((await opened()).length, 3);
  assert.equal(
    await desktop.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length,
    ),
    1,
  );
  await shot('delivery');
  await button('关闭预览面板').click();
  await page.reload();
  await page.locator('.browser-choice>button').waitFor();
  assert.equal(await page.locator('.browser-choice>button').innerText(), '系统浏览器');
  await page.getByText('周末路线', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.browser-panel:visible').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Browser panel QA passed');
} catch (e) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-900));
    await page.screenshot({ path: join(output, 'failure.png') });
  }
  throw e;
} finally {
  await desktop?.close();
  await api.app.close();
  upstream.close();
  upstream.closeAllConnections();
  await rm(dataDir, { recursive: true, force: true });
}
