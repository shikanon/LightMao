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
import qrcode from 'qrcode-generator';
import { qaArtifactDirectory } from './verification-output.mjs';
import { uploadFixture } from './qa-browser-upload.mjs';

const output = await qaArtifactDirectory('browser-panel');
console.log(output);
const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-panel-'));
const answers = [];
let step = 0;
const uploads = process.argv.includes('--upload') ? uploadFixture() : undefined;
const profileQA = !!uploads || process.argv.includes('--profiles');
let handoffResult, continuedResult;
const upstream = createServer(async (req, res) => {
  if (profileQA && req.headers.host === 'profile.test:' + upstream.address().port) {
    if (uploads) return uploads.serve(req, res);
    if (req.url === '/scan' && !req.headers.cookie?.includes('scan=ready')) {
      return res.writeHead(302, {
        'Set-Cookie': 'scan=ready; HttpOnly; Path=/scan',
        Location: '/scan',
      }).end();
    }
    if (req.url === '/scan') {
      const code = qrcode(0, 'M');
      code.addData('LightMao QA - browser handoff');
      code.make();
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<title>登录测试</title><style>body{font:16px system-ui;text-align:center;padding-top:10vh}' +
        'button{display:block;margin:24px auto;padding:8px 20px}</style>' +
        '<h2>扫码登录</h2>' + code.createSvgTag(7, 28) +
        '<section><button onclick="this.parentElement.remove();document.querySelector(\'main\').hidden=false">模拟扫码完成</button></section>' +
        '<main hidden>扫码验证已完成<button onclick="document.body.innerText=\'已打开工作区\'">进入工作区</button></main>',
      );
    }
    const user = req.headers.cookie?.includes('demo=work')
      ? '工作账号'
      : req.headers.cookie?.includes('demo=second') ? '第二账号已登录'
      : req.headers.cookie?.includes('demo=shared') ? '共享账号已登录' : '未登录';
    if (req.url === '/?login=2')
      res.setHeader('Set-Cookie', 'demo=second; HttpOnly; Path=/; Max-Age=3600');
    if (req.url === '/?login=1')
      res.setHeader('Set-Cookie', 'demo=shared; HttpOnly; Path=/; Max-Age=3600');
    if (req.headers['user-agent'] === 'LightMaoQA/1.0')
      res.setHeader('Set-Cookie', 'demo=work; HttpOnly; Path=/; Max-Age=3600');
    return res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(
        '<title>档案测试</title><h2>浏览器档案测试</h2><p>' +
          user +
          '</p><p>' +
          req.headers['user-agent'] +
          '</p>',
      );
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  uploads?.checkModelInput(body);
  if (!body.stream) return res.writeHead(400).end('{}');
  // This fixture makes the model request tools it has not loaded yet.
  const requested = answers[0]?.name;
  const group = requested?.startsWith('browser_') ? 'browser' :
    requested === 'computer_session' ? 'computer' : undefined;
  const hasTool = name => body.tools?.some(tool => tool.function.name === name);
  let answer = answers.shift();
  if (group && !hasTool(requested) && hasTool('load_capabilities') && !answer.loadAttempted) {
    answers.unshift({ ...answer, loadAttempted: true });
    answer = { name: 'load_capabilities', args: { groups: [group] } };
  }
  if (answer === 'continue-after-scan' || answer === '已进入工作区。') {
    const last = body.messages.findLast(m => m.role === 'tool')?.content;
    const text = typeof last === 'string' ? last : last?.map(part => part.text).join('\n') ?? '';
    if (answer === 'continue-after-scan') {
      // Choose the next action from the fresh handoff result, never a guessed
      // control ID, a replayed click or a separate browser_observe call.
      handoffResult = text;
      const view = text.match(/"view":"(v\d+)"/)?.[1];
      const ref = text.match(/"ref":"([^"]+)","operation":"CLICK","label":"进入工作区"/)?.[1];
      answer = view && ref && text.includes('扫码验证已完成') &&
        body.tools.some(tool => tool.function.name === 'browser_action')
        ? { name: 'browser_action', args: { action: 'click', view, ref } }
        : '未接回原标签页。';
    } else continuedResult = text;
  }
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
const customPermissions = process.argv.includes('--custom-permissions');
const api = await createApi({
  permissionMode: 'full',
  dataDir,
  demo: true,
  arkKey: 'fixture',
  arkBase: 'http://127.0.0.1:' + upstream.address().port,
  modelId: 'doubao-seed-evolving',
  contextWindowTokens: 258000,
});
let desktop, page;
const errors = [];
async function checkPanel() {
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
    args: [
      'scripts/qa-desktop-entry.cjs',
      ...(profileQA ? ['--host-resolver-rules=MAP profile.test 127.0.0.1'] : []),
    ],
    env,
  });
  page = await desktop.firstWindow();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (e) => errors.push(e.message));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  await desktop.evaluate(({ shell, BrowserWindow }) => {
    globalThis.opened = [];
    globalThis.activation = [];
    shell.openExternal = async (url, options) => {
      globalThis.opened.push(url);
      globalThis.activation.push(options?.activate ?? true);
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
  async function until(check, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(100);
    }
    throw Error('condition failed ' + check + ' ' + JSON.stringify(await views()));
  }
  const visible = (text, timeout) =>
    until(async () => {
      const list = await views();
      return list.length === 1 && list[0].text?.includes(text);
    }, timeout);
  // BrowserWindow.capturePage excludes native child views. Capture both
  // renderers and place the child pixels at their measured content bounds.
  const shot = async (name) => {
    await delay(200);
    const png = await desktop.evaluate(async ({ nativeImage }) => {
      const { width, height } = host.getContentBounds();
      const bitmap = (await host.capturePage()).resize({ width, height }).toBitmap();
      const view = host.contentView.children.find((v) => v.webContents && v.getVisible());
      if (!view) return nativeImage.createFromBitmap(bitmap, { width, height }).toPNG().toString('base64');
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
  const browserPreference = async (expected, next) => {
    await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('settings').click());
    const select = page.getByRole('combobox', { name: '网页默认打开方式', exact: true });
    assert.equal(await select.inputValue(), expected);
    if (next) await select.selectOption(next);
    await page.screenshot({ path: join(output, 'browser-preference.png') });
    await button('返回应用').click();
    await page.locator('.conversation-header').waitFor();
  };
  const browserOptions = async () => {
    if (await button('切换预览面板').isVisible()) await button('切换预览面板').click();
    if (!(await button('浏览器选项').isVisible())) await button('新标签页').click();
    await button('浏览器选项').click();
    await button('浏览器档案').waitFor();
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
  await dialog.getByRole('button', { name: '创建项目', exact: true }).click();
  const { root } = await (await posted).json();
  const html = `<!doctype html><meta charset="utf-8"><style>body{padding:10%;background:#edf5f2;color:#144d46;font:16px system-ui}button{border:0;border-radius:30px;padding:12px 24px;background:#155b4e;color:white}a{color:inherit;margin:12px}h1{font-size:3em}</style><small>WALK  /  01</small><h1>沿江散步</h1><p>从钟楼出发，沿着绿道走到老码头。</p><button onclick="this.textContent='已出发'">出发</button><a href="moon.html">夜游路线</a>`;
  await writeFile(join(root, 'index.html'), html);
  await writeFile(join(root, 'moon.html'), html.replace('沿江散步', '月下漫游'));
  const send = async (prompt, ...response) => {
    answers.push(...response);
    await page.getByRole('textbox', { name: '发送消息', exact: true }).fill(prompt);
    await button('发送消息').click();
  };
  if (uploads) return uploads.run({ desktop, page, root, send, visible, port: upstream.address().port });
  await send(
    '列出项目里的日游与夜游路线，再给一个参考链接。',
    '可以对比这两条路线。\n\n[日游路线](index.html) · [夜游路线](moon.html) · [参考站点](https://example.com/)',
  );
  const click = (text) => page.getByText(text, { exact: true }).first().click();
  await page.getByText('参考站点', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.browser-panel:visible').count(), 0);
  assert.deepEqual(await opened(), []);
  await click('index.html');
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
  await click('index.html');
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
  if (profileQA) {
    // Exercise native cookies against our own loopback HTTP fixture. Only
    // the test application's public DNS preflight sees a synthetic address.
    await desktop.evaluate(({ app }) => {
      app.on('session-created', (ses) => {
        const resolve = ses.resolveHost.bind(ses);
        ses.resolveHost = (host, ...args) =>
          host === 'profile.test'
            ? Promise.resolve({ endpoints: [{ address: '1.1.1.1', family: 'ipv4' }] })
            : resolve(host, ...args);
      });
    });
  }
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
  await button('关闭 共享 · example.com').click();
  await visible('沿江散步');
  await button('展开网页').click();
  await until(async () => (await views())[0]?.bounds.width > first.bounds.width);
  await button('恢复分栏').click();
  await button('在系统浏览器中打开').click();
  await until(async () => (await opened()).length === 1);
  assert.match(await (await fetch((await opened())[0])).text(), /沿江散步/);
  await button('关闭预览面板').click();
  await until(async () => !(await views()).length);
  assert.equal(await page.locator('.conversation-header .browser-selected-profile').count(), 0);
  await browserOptions();
  await shot('browser-options');
  const panel = page.locator('.preview-panel:visible');
  await panel.evaluate((element) => { element.style.width = '340px'; });
  const tabs = panel.locator('.preview-tabs');
  assert.ok(await tabs.evaluate((element) => element.scrollWidth <= element.clientWidth));
  await panel.evaluate((element) => { element.style.width = ''; });
  await page.keyboard.press('Escape');
  await button('浏览器档案').waitFor({ state: 'hidden' });
  await button('新标签页').click();
  await button('关闭新标签页').waitFor();
  await shot('start-clean');
  await browserOptions();
  await shot('start-options');
  await button('浏览器档案').click();
  await button('关闭档案设置').click();
  await button('关闭预览面板').click();
  await browserPreference('panel', 'system');
  await click('参考站点');
  await click('moon.html');
  await until(async () => (await opened()).length === 3);
  assert.equal((await opened())[1], 'https://example.com/');
  assert.match(await (await fetch((await opened())[2])).text(), /月下漫游/);
  assert.equal((await views()).length, 0);
  await send(
    '打开项目里的 index.html。',
    { name: 'browser_open', args: { path: 'index.html' } },
    '已发送打开请求。',
  );
  await page.getByText('已发送打开请求。', { exact: true }).first().waitFor();
  await until(async () => (await opened()).length === 4);
  assert.deepEqual(await desktop.evaluate(() => globalThis.activation), [true, true, true, false]);
  assert.match(await (await fetch((await opened())[3])).text(), /沿江散步/);
  assert.equal((await views()).length, 0);
  await browserPreference('system', 'panel');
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
  assert.equal((await opened()).length, 4);
  await browserOptions();
  assert.equal(await button('本次内置 · 恢复默认').count(), 0);
  await button('浏览器选项').click();
  await button('关闭预览面板').click();
  await browserPreference('panel', 'system');
  await send(
    '制作一份新的周末路线网页，保存为 trip.html。',
    {
      name: 'write_file',
      args: { path: 'trip.html', content: html.replace('沿江散步', '周末漫游') },
    },
    ...Array(4).fill('已生成 [周末路线](trip.html)，尚未进行运行验证。'),
  );
  await visible('周末漫游', 30000);
  assert.equal(await page.locator('.conversation-header .browser-selected-profile').count(), 0);
  assert.equal((await opened()).length, 4);
  assert.equal(
    await desktop.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length,
    ),
    1,
  );
  await shot('delivery');
  await button('关闭预览面板').click();
  if (customPermissions) {
    // Switch the isolated demo account after provisioning its plug-ins.
    const status = await page.evaluate(async () => {
      const headers = {
        authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token'),
        'content-type': 'application/json',
      };
      const { revision } = await (await fetch('/api/permissions', { headers })).json();
      return (
        await fetch('/api/permissions', {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ mode: 'custom', revision }),
        })
      ).status;
    });
    assert.equal(status, 200);
  }
  await page.reload();
  await page.locator('.conversation-header').waitFor();
  await browserPreference('system', 'panel');
  await page.getByText('trip.html', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.browser-panel:visible').count(), 0);
  // Opt in separately: this exercises a live SPA with CDN scripts and an
  // unauthenticated same-site login redirect. Never interact with the form.
  if (process.argv.includes('--taptap')) {
    answers.length = 0;
    const url = 'https://developer.taptap.cn/developer-apply/authentication';
    await send('给我一个参考链接', '[TapTap 开发者中心](' + url + ')');
    await click('TapTap 开发者中心');
    await visible('手机号登录/注册');
    await shot('taptap-manual');
    await button('关闭预览面板').click();
    await send(
      '用内置浏览器打开 ' + url + ' ，只查看页面。',
      { name: 'browser_open', args: { url } },
      '已打开网页。',
    );
    const approval = () =>
      desktop.windows().find((w) => w.url().endsWith('/computer-request.html'));
    if (customPermissions) {
      await until(async () => !!approval());
      const request = approval();
      await request.locator('body[data-kind="open"] #target').waitFor();
      assert.equal(await request.locator('#target').innerText(), new URL(url).origin);
      await request.locator('#allow').click();
      await request.locator('#confirm').click();
    }
    await visible(customPermissions ? '请选择登录方式' : '手机号登录/注册');
    await page.getByText('已打开网页。', { exact: true }).first().waitFor();
    assert.equal(approval(), undefined);
    await shot('taptap-agent');
    const runtime = await desktop.evaluate(async () => {
      const { webContents } = host.contentView.children.find(
        (v) => v.webContents && v.getVisible(),
      );
      return {
        persistent: webContents.session.isPersistent(),
        electron: /Electron\//.test(webContents.getUserAgent()),
        host: new URL(webContents.getURL()).hostname,
      };
    });
    assert.equal(runtime.persistent, true);
    assert.equal(runtime.host, customPermissions ? new URL(url).hostname : 'accounts.taptap.cn');
    console.log('Public tab', runtime);
    assert.equal((await opened()).length, 4);
  }
  if (profileQA) {
    const testSite = 'http://profile.test:' + upstream.address().port + '/';
    answers.length = 0;
    await send(
      '给我本次档案测试页面',
      '[档案测试页](' + testSite + ') · [第二页](' + testSite + '?page=2) · [登录测试](' + testSite + '?login=1)',
    );
    await page.getByText('档案测试页', { exact: true }).first().waitFor();
    const picker = page.getByRole('dialog', { name: '浏览器档案' });
    const modes = picker.getByRole('group', { name: '登录状态使用范围' });
    const profiles = picker.getByRole('region', { name: '共享档案' });
    const switchMode = (name) => modes.getByRole('button', { name, exact: true }).click();
    const capturePicker = (name) =>
      picker.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
    const advanced = () => picker.getByText('高级设置', { exact: true }).click();
    const apply = () => picker.locator('button[type=submit]').click();
    const account = async (name, ua) => {
      await profiles.getByRole('button', { name: '新建共享档案' }).click();
      await picker.getByLabel('档案名称').fill(name);
      await advanced();
      await picker.getByLabel('User-Agent', { exact: true }).fill(ua);
    };
    const read = (mark = false) =>
      desktop.evaluate(async (_, mark) => {
        const wc = host.contentView.children.find(
          (v) => v.getVisible() && v.webContents,
        ).webContents;
        if (mark) await wc.executeJavaScript("localStorage.setItem('qa_profile','one')");
        return wc.executeJavaScript("[navigator.userAgent,localStorage.getItem('qa_profile')]");
      }, mark);
    // A computer handoff without a window must bring up a usable QR page,
    // even when the only link is in legacy instructions. Do not reload it.
    if (!customPermissions) {
      await send('帮我在浏览器中登录测试站点，等我扫码后继续进入工作区。',
        { name: 'computer_session', args: { action: 'handoff', text: '请打开 ' + testSite + 'scan 并扫码登录。' } },
        'continue-after-scan',
        '已进入工作区。');
      await visible('扫码登录');
      const approval = () =>
        desktop.windows().find((w) => w.url().endsWith('/computer-request.html'));
      await until(async () => !!approval());
      const request = approval();
      await request.locator('body[data-kind="handoff"] #target').waitFor();
      assert.equal(await request.locator('#target').innerText(), new URL(testSite).origin);
      assert.match(await request.locator('#title').innerText(), /右侧/);
      const tab = (await views())[0];
      assert(
        await desktop.evaluate(({ BrowserWindow }) => {
          const dialog = BrowserWindow.getAllWindows().find((w) =>
            w.webContents.getURL().endsWith('/computer-request.html'),
          );
          const box = dialog.getBounds();
          const pane = host.contentView.children.find((v) => v.webContents && v.getVisible());
          return (
            pane.webContents.session.isPersistent() &&
            box.x + box.width <= host.getContentBounds().x + pane.getBounds().x
          );
        }),
      );
      await shot('handoff');
      await request.screenshot({ path: join(output, 'handoff-request.png') });
      await desktop.evaluate(async () => {
        const view = host.contentView.children.find((v) => v.webContents && v.getVisible());
        await view.webContents.executeJavaScript("document.querySelector('button').click()");
      });
      await visible('扫码验证已完成');
      assert.equal(handoffResult, undefined);
      await button('关闭预览面板').click();
      await until(async () => !(await views()).length);
      await request.locator('#confirm').click();
      await visible('已打开工作区');
      await page.getByText('已进入工作区。', { exact: true }).first().waitFor();
      assert.equal((await views())[0].id, tab.id);
      assert.match(handoffResult, /"resumed":true/);
      assert.match(continuedResult, /已打开工作区/);
      await shot('handoff-resumed');
      // A new run must re-observe the original tab, including its in-page state.
      await button('关闭预览面板').click();
      await send(
        '就用刚才登录好的页面，查看工作区。',
        { name: 'browser_observe', args: {} },
        '已核对原标签。',
      );
      await visible('已打开工作区');
      await page.getByText('已核对原标签。', { exact: true }).first().waitFor();
      assert.equal((await views())[0].id, tab.id);
      await send(
        '用内置浏览器打开 ' + testSite + 'scan 。',
        { name: 'browser_open', args: { url: testSite + 'scan' } },
        '已复用登录页。',
      );
      await page.getByText('已复用登录页。', { exact: true }).first().waitFor();
      await visible('已打开工作区');
      assert.equal((await views())[0].id, tab.id);
      await button('关闭预览面板').click();
      await send(
        '请用电脑操作，让我在刚才的网页完成验证。',
        { name: 'computer_session', args: { action: 'handoff', text: '请在网页完成扫码验证。' } },
        '已接回网页。',
      );
      await until(async () => !!approval());
      const next = approval();
      await next.locator('body[data-kind="handoff"] #target').waitFor();
      assert.equal(await next.locator('#target').innerText(), new URL(testSite).origin);
      await visible('已打开工作区');
      assert.equal((await views())[0].id, tab.id);
      await next.locator('#confirm').click();
      await page.getByText('已接回网页。', { exact: true }).first().waitFor();
      await button('关闭 共享 · ' + new URL(testSite).host).click();
    }
    // No profile selection: a server login in one tab must be visible in the next.
    const sharedTab = '共享 · ' + new URL(testSite).host;
    await click('登录测试');
    await visible('未登录');
    await click('第二页');
    await visible('共享账号已登录');
    assert.equal(await page.getByRole('tab', { name: sharedTab }).count(), 2);
    await shot('shared-default');
    for (let i = 0; i < 2; i++)
      await button('关闭 ' + sharedTab)
        .first()
        .click();
    if (!customPermissions) {
      // This journey exceeds 30 model calls. Allow the real local API's
      // one-minute rate window to roll over without modifying the limit.
      page.setDefaultTimeout(90000);
      // A normal chat must see the original shared cookie, even on the first Agent call.
      const chooseSession = async (title) => {
        await page.locator('.session-item').filter({ hasText: title }).first().click();
        await page
          .locator('.session-row.selected .session-item')
          .filter({ hasText: title })
          .waitFor();
      };
      const visit = async (prompt, expected, url = testSite) => {
        const response = '核验完成 · ' + prompt;
        await send(
          prompt + '，用内置浏览器打开 ' + url + ' 。',
          { name: 'browser_open', args: { url } },
          response,
        );
        await page.getByText(response, { exact: true }).first().waitFor();
        await visible(expected);
      };
      await page.locator('button.new-chat').click();
      await page
        .locator('.session-row.selected .session-item')
        .filter({ hasText: '新会话' })
        .waitFor();
      await visit('跨会话验证', '共享账号已登录');
      await shot('agent-cross-chat');
      await browserOptions();
      await page.getByRole('button', { name: /新建隔离会话/ }).click();
      await page.locator('.browser-selected-profile').filter({ hasText: '隔离' }).waitFor();
      await browserOptions();
      const localMode = page.getByLabel('此隔离会话的网页打开方式');
      assert.equal(await localMode.inputValue(), 'panel');
      await localMode.selectOption('system');
      await button('浏览器选项').click();
      await browserOptions();
      assert.equal(await localMode.inputValue(), 'system');
      await localMode.selectOption('panel');
      await button('浏览器选项').click();
      await visit('手动隔离账号', '未登录', testSite + '?login=2');
      await visit('登录后再访问', '第二账号已登录');
      await page.reload();
      await page.locator('.browser-selected-profile').filter({ hasText: '隔离' }).waitFor();
      await visit('重载后再访问', '第二账号已登录');
      await shot('manual-isolated');
      await chooseSession('跨会话验证');
      await page.locator('.browser-selected-profile').waitFor({ state: 'hidden' });
      // The parent must wait for each isolated run. No account data or live
      // tab is copied from the parent or the first child into its sibling.
      const delegate = (title, url) => ({
        name: 'browser_open',
        args: {
          url,
          newSession: { title, task: '只查看当前账号状态。' },
        },
      });
      await send(
        '用内置浏览器为两个账号分别新建隔离会话，按顺序核对账号。',
        delegate('账号甲', testSite + '?login=2'),
        { name: 'browser_open', args: { url: testSite + '?login=2' } },
        '已处理甲。',
        delegate('账号乙', testSite),
        { name: 'browser_open', args: { url: testSite } },
        '已处理乙。',
        '两个会话均已结束。',
      );
      await page
        .locator('.session-row.selected .session-item')
        .filter({ hasText: '账号乙' })
        .waitFor();
      await page.getByText('已处理乙。', { exact: true }).first().waitFor();
      await visible('未登录');
      assert.equal(await page.locator('.browser-selected-profile').innerText(), '隔离');
      await shot('delegated');
      await button('主 Agent 分配 · 返回主会话').click();
      await page.getByText('两个会话均已结束。', { exact: true }).first().waitFor();
      await chooseSession('账号甲');
      await page.getByText('已处理甲。', { exact: true }).first().waitFor();
      await visit('回到账号甲', '第二账号已登录');
      await chooseSession('跨会话验证');
      await page.getByText('两个会话均已结束。', { exact: true }).first().waitFor();
      await visit('回到主会话', '共享账号已登录');
      await chooseSession('列出项目里的日游');
      await page.getByText('档案测试页', { exact: true }).first().waitFor();
      page.setDefaultTimeout(12000);
    }
    await browserOptions();
    await button('浏览器档案').click();
    assert.equal(await picker.getByRole('checkbox').count(), 0);
    assert.deepEqual(await modes.getByRole('button').allTextContents(), ['共享', '隔离']);
    assert.equal(await profiles.getByRole('button', { pressed: true }).innerText(), '默认档案');
    await capturePicker('shared-settings');
    await profiles.getByRole('button', { name: '新建共享档案' }).click();
    const field = picker.getByLabel('档案名称');
    await field.fill(' 默认档案 ');
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert(await picker.locator('button[type=submit]').isDisabled());
    await picker.getByText('名称已使用', { exact: true }).waitFor();
    await field.fill('默认档案 2');
    assert.notEqual(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await picker.getByText('名称已使用').count(), 0);
    assert(await picker.locator('button[type=submit]').isEnabled());
    await field.fill('默认档案');
    await picker.getByRole('button', { name: '选择已有档案' }).click();
    assert(await profiles.getByRole('button', { pressed: true }).evaluate(n => n === document.activeElement));
    await account('工作账号', 'LightMaoQA/1.0');
    assert.equal(await picker.locator('button[type=submit]').innerText(), '新建并使用');
    await page.screenshot({ path: join(output, 'profiles.png') });
    await apply();
    await button('会话浏览器档案：工作账号').click();
    await button('关闭档案设置').click();
    await click('档案测试页');
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.deepEqual(await read(true), ['LightMaoQA/1.0', 'one']);
    await button('切换浏览器档案').click();
    await account('个人账号', 'LightMaoQA/2.0');
    await picker.getByText('已手动打开的标签保留原档案', { exact: true }).waitFor();
    await apply();
    await page.getByRole('tab', { name: '个人账号 · ' + new URL(testSite).host }).waitFor();
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.deepEqual(await read(), ['LightMaoQA/2.0', null]);
    await shot('isolated');
    await button('切换浏览器档案').click();
    await profiles.getByRole('button', { name: '工作账号' }).click();
    await switchMode('隔离');
    assert.equal(await profiles.count(), 0);
    assert.equal(await picker.getByRole('button', { name: '新建共享档案' }).count(), 0);
    await capturePicker('isolated-settings');
    await switchMode('共享');
    assert.equal(await profiles.getByRole('button', { pressed: true }).innerText(), '工作账号');
    await profiles.getByRole('button', { name: '新建共享档案' }).click();
    await picker.getByLabel('档案名称').fill('未保存的档案');
    assert.equal(await picker.locator('button[type=submit]').innerText(), '新建并打开原链接');
    await capturePicker('new-profile');
    await button('取消新建').click();
    assert.equal(await profiles.getByRole('button', { pressed: true }).innerText(), '工作账号');
    assert.equal(await profiles.getByRole('button', { name: '未保存的档案' }).count(), 0);
    await capturePicker('shared-accounts');
    await page.screenshot({ path: join(output, 'switch.png') });
    await apply();
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.deepEqual(await read(), ['LightMaoQA/1.0', 'one']);
    await send(
      '用内置浏览器打开 ' + testSite + ' 。',
      { name: 'browser_open', args: { url: testSite } },
      '已检查档案。',
    );
    if (customPermissions) {
      const request = () => desktop.windows().find(w => w.url().endsWith('/computer-request.html'));
      await until(async () => !!request());
      const approval = request();
      await approval.locator('body[data-kind="open"] #target').waitFor();
      await approval.locator('#allow').click();
      await approval.locator('#confirm').click();
    }
    await page.getByText('已检查档案。', { exact: true }).first().waitFor();
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.deepEqual(await read(), ['LightMaoQA/1.0', 'one']);
    await visible('工作账号');
    await shot('agent-shared');
    await page.reload();
    await page.getByText('已检查档案。', {exact:true}).first().waitFor();
    await page.getByRole('link', {name:'档案测试页',exact:true}).first().press('Enter');
    await until(async () => ((await views())[0]?.text?.trim().length ?? 0) > 20);
    assert.deepEqual(await read(), ['LightMaoQA/1.0', 'one']);
    await button('切换浏览器档案').click();
    assert.equal(await picker.getByRole('checkbox').count(), 0);
    assert.equal(await profiles.getByRole('button', { pressed: true }).innerText(), '工作账号');
    await profiles.getByRole('button', { name: '默认档案' }).click();
    await apply();
    await visible('共享账号已登录');
    assert.equal((await read())[1], null);
    await read(true);
    await click('第二页');
    await until(async () => (await page.getByRole('tab', { name: sharedTab }).count()) === 2);
    await visible('共享账号已登录');
    assert.equal((await read())[1], 'one');
    for (let i = 0; i < 2; i++)
      await button('关闭 ' + sharedTab)
        .first()
        .click();
    await browserOptions();
    await button('浏览器档案').click();
    await switchMode('隔离');
    await picker.getByText(/仅允许 Agent 在当前会话/).waitFor();
    await page.screenshot({ path: join(output, 'isolated-profile.png') });
    await apply();
    await click('第二页');
    await page.getByRole('tab', { name: '隔离 · ' + new URL(testSite).host, exact: true }).waitFor();
    await visible('未登录');
    assert.equal((await read())[1], null);
    await button('切换浏览器档案').click();
    await switchMode('共享');
    await advanced();
    await button('清除网站数据').click();
    await button('确认清除').click();
    await picker.waitFor({ state: 'hidden' });
    await button('切换浏览器档案').click();
    await switchMode('共享');
    await apply();
    await visible('未登录');
    assert.equal((await read())[1], null);
  }
}
try {
  await checkPanel();
  assert.deepEqual(errors, []);
  console.log('Browser panel QA passed');
} catch (e) {
  console.error(e);
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-900));
    await page.screenshot({ path: join(output, 'failure.png'), timeout: 3000 }).catch(() => {});
  }
  throw e;
} finally {
  await desktop?.close();
  await api.app.close();
  upstream.close();
  upstream.closeAllConnections();
  await rm(dataDir, { recursive: true, force: true });
}
