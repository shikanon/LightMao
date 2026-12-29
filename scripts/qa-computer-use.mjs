// Run with node --import tsx after building. Only operate disposable Swift and
// Chrome windows owned by this process. No live credentials or paid model.
import { createApi } from '../apps/api/server.ts';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { _electron, chromium } from 'playwright';
import { saveDownload } from '../apps/agent/computer/downloads.ts';
import { BrowserPage } from '../apps/agent/computer/browser.ts';
import { nativeTarget } from '../apps/agent/computer/native.ts';
import { qaArtifactDirectory } from './verification-output.mjs';
import { Store } from '../packages/shared/store.ts';
import { COZE_TURBO_261215, DEEPSEEK_FLASH_261214 } from '../packages/shared/model-budget.ts';
const custom = process.argv.includes('--custom');
const previewChecked = Promise.withResolvers();
const visionModel = process.argv.includes('--deepseek') ? DEEPSEEK_FLASH_261214 : COZE_TURBO_261215;
const root = await mkdtemp(join(tmpdir(), 'lm-computer-qa-'));
const out = await qaArtifactDirectory('computer-use');
let chromeWindow;
const browserName = 'LMDownload' + process.pid;
const testFile = join(root, 'LightMao-fixture.csv');
const csv = 'id,name\n1,LightMao\n';
const targetName = 'LMFixture' + process.pid;
const target = join(root, targetName);
const dataDir = join(root, 'data');
const require = createRequire(import.meta.url);
const checks = [];
const pass = (step) => {
  checks.push(step);
  console.log('PASS', step);
};
let turn = 0,
  failed,
  chromeView,
  skillId;
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  let name, args;
  const wire = JSON.stringify(body.messages);
  const result = body.messages.findLast((m) => m.role === 'tool');
  const latest = JSON.stringify(result?.content || '');
  const text =
    typeof result?.content === 'string'
      ? result.content
      : result?.content?.map((c) => c.text).join('\\n') || '';
  const view = text.match(/"view":"([0-9a-f-]+)"/)?.[1];
  try {
    const names = body.tools.map((t) => t.function.name);
    assert(names.includes('computer_session'));
    if ([0, 1, 8, 9, 11, 12, 16].includes(turn))
      assert(!names.includes('computer_action'), 'Actions require a connected target');
    if ([2, 3, 4, 5, 6, 7, 13, 14, 15, 17, 18, 19, 20].includes(turn))
      assert(names.includes('computer_action'));
    assert(names.length <= 64);
    switch (turn++) {
      case 0:
        name = 'read_skill_resource';
        args = { skillId };
        break;
      case 1:
        assert(wire.includes('computer_observe'));
        pass('official skill read');
        name = 'computer_session';
        args = { action: 'open', app: targetName };
        break;
      case 2:
        assert(view && latest.includes('验证按钮'), 'missing window tree ' + latest.slice(0, 520));
        pass('authorized window tree over private IPC');
        name = 'computer_action';
        args = {
          action: 'fill',
          view,
          ref: text.match(/(@s\w+:e\d+) textfield/)?.[1],
          text: 'QA中文回读',
        };
        break;
      case 3:
        assert(
          view && latest.includes('QA中文回读'),
          'missing filled text ' + latest.slice(0, 520),
        );
        pass('Chinese write read back');
        name = 'computer_action';
        args = { action: 'click', view, ref: text.match(/(@s\w+:e\d+) button 验证按钮/)?.[1] };
        break;
      case 4:
        assert(view && latest.includes('已验证'), 'no native click effect ' + latest.slice(0, 520));
        pass('native button effect read back');
        name = 'computer_observe';
        args = { screenshot: true };
        break;
      case 5:
        assert.equal(body.model, visionModel);
        assert.equal(body.reasoning_effort, 'max');
        assert.equal(body.thinking.type, 'enabled');
        // The skill itself explains screenshotSkipped. Check the live tool receipt only.
        assert(
          text.includes('"imageInput":true') && !text.includes('screenshotSkipped'),
          text.slice(0, 300),
        );
        assert(wire.includes('data:image/jpeg;base64,'), 'image missing ' + latest.slice(0, 300));
        pass('bounded image and maximum effort in model input for ' + visionModel);
        name = 'computer_wait';
        args = { text: '已验证', timeoutMs: 1200 };
        break;
      case 6:
        assert(latest.includes('true') && latest.includes('已验证'));
        assert(!wire.includes('data:image/jpeg;base64,'));
        pass('wait and release of old screenshot');
        name = 'computer_session';
        args = { action: 'handoff', text: '请在测试窗口按下“已验证”，看到“人工已处理”后再继续。' };
        break;
      case 7:
        assert(view && latest.includes('人工已处理') && latest.includes('resumed'));
        pass('human handoff resumes with the changed native control');
        name = 'computer_session';
        args = { action: 'close' };
        break;
      case 8:
        assert(latest.includes('closed'));
        pass('session closed');
        break;
      case 9:
        assert(!wire.includes('QA中文回读'));
        name = 'computer_session';
        args = { action: 'open', app: targetName };
        break;
      case 10:
        await delay(3000);
        break;
      case 11:
        name = 'computer_session';
        args = { action: 'handoff', text: '请在应用中完成验证，返回原页面后继续。' };
        break;
      case 12:
        name = 'computer_session';
        args = { action: 'open', app: 'Google Chrome', windowId: chromeWindow };
        break;
      case 13:
        assert(view && text.includes('坐标测试') && text.includes('嵌套页面'), text.slice(0, 350));
        if (!custom) await previewChecked.promise;
        name = 'computer_observe';
        args = { screenshot: true };
        break;
      case 14: {
        assert(view && wire.includes('data:image/jpeg;base64,'), text.slice(0, 320));
        if (custom) await previewChecked.promise;
        const width = Number(text.match(/"width":(\d+)/)?.[1]);
        const height = Number(text.match(/"height":(\d+)/)?.[1]);
        assert(
          Math.abs(width / height - 1280 / 720) < 0.04,
          'unexpected page crop ' + width + 'x' + height,
        );
        name = 'computer_action';
        args = { action: 'click', view, x: 400, y: 55 };
        break;
      }
      case 15:
        assert(
          view && text.includes('"delivery":"sent"') && text.includes('点击次数1'),
          text.slice(0, 360),
        );
        pass('Chrome page crop and one verified click at (400,55) with nested frame');
        break;
      case 16:
        name = 'computer_session';
        args = { action: 'open', app: 'Google Chrome', windowId: chromeWindow };
        break;
      case 17:
        assert(view && latest.includes('下载测试文件'), 'no Chrome link ' + latest.slice(0, 260));
        assert(text.includes('"source":"native-window"') && text.includes('"imageInput":false'));
        name = 'computer_wait';
        args = { text: '不存在的控件', timeoutMs: 100 };
        break;
      case 18:
        assert(view && text.includes('"match":false'));
        chromeView = view;
        name = 'computer_observe';
        args = { screenshot: true };
        break;
      case 19:
        assert(view && view !== chromeView && text.includes('"screenshotSkipped":"text-only"'));
        assert(text.includes('下载测试文件') && !wire.includes('data:image/jpeg;base64,'));
        name = 'computer_observe';
        args = {};
        break;
      case 20:
        assert(view && view !== chromeView && text.includes('下载测试文件'));
        pass('text-only Chrome observation recovers from a skipped screenshot with a fresh read');
        name = 'computer_action';
        args = { action: 'download', view, ref: text.match(/(@s\w+:e\d+) link 下载测试文件/)?.[1] };
        assert(args.ref, 'missing link reference');
        break;
      case 21:
        assert(
          latest.includes('user-selected') &&
            latest.includes(createHash('sha256').update(csv).digest('hex')),
          'no receipt ' + latest.slice(0, 350),
        );
        assert(!wire.includes(testFile));
        break;
      default:
        throw Error('unexpected turn');
    }
  } catch (error) {
    failed ??= error;
    name = undefined;
  }
  const delta = name
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: randomUUID(),
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      }
    : { role: 'assistant', content: '检查完成' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const id = randomUUID();
  for (const last of [false, true])
    res.write(
      'data: ' +
        JSON.stringify({
          id,
          model: body.model,
          object: 'chat.completion.chunk',
          created: 1,
          choices: [
            {
              index: 0,
              delta: last ? {} : delta,
              finish_reason: last ? (name ? 'tool_calls' : 'stop') : null,
            },
          ],
          ...(last
            ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
            : {}),
        }) +
        '\n\n',
    );
  res.end('data: [DONE]\n\n');
});
let api, app, fixture, chrome;
try {
  chrome = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
  const tab = await chrome.newPage();
  await tab.route('https://fixture.test/**', (route) =>
    route.fulfill(
      route.request().url().endsWith('/sample.csv')
        ? {
            contentType: 'text/csv',
            headers: { 'content-disposition': 'attachment; filename="sample.csv"' },
            body: 'id,name\n1,LightMao\n',
          }
        : {
            contentType: 'text/html',
            body: '<input><button onclick="this.innerText=123">check</button><a href="/sample.csv">下载文件</a>',
          },
    ),
  );
  await tab.goto('https://fixture.test/');
  const web = new BrowserPage(tab, 'https://fixture.test', () => tab.close());
  const signal = AbortSignal.timeout(10000);
  const state = await web.snapshot(signal);
  const ref = (role) => [...state.refs].find(([, l]) => l.includes(role))[0];
  await web.act({ action: 'fill', ref: ref('textbox'), text: '中文' }, signal);
  await web.act({ action: 'click', ref: ref('button') }, signal);
  assert.match((await web.snapshot(signal)).tree, /123/);
  assert.equal(await tab.locator('input').inputValue(), '中文');
  const download = await web.download(ref('link'), signal);
  const receipt = await saveDownload(download, async (name) => join(root, name), signal);
  assert.equal(receipt.name, 'sample.csv');
  assert.equal(await readFile(join(root, receipt.name), 'utf8'), 'id,name\n1,LightMao\n');
  pass('Chrome download event and verified file');
  await web.close();
  await chrome.close();
  pass('Chrome semantic controls');
  execFileSync('swiftc', ['tests/fixtures/computer-window.swift', '-o', target]);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  api = await createApi({
    dataDir,
    demo: true,
    modelId: visionModel,
    arkKey: 'qa-only',
    arkBase: 'http://127.0.0.1:' + upstream.address().port,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const env = {
    ...process.env,
    LIGHTMAO_API_URL: api.app.listeningOrigin,
    LIGHTMAO_DATA_DIR: dataDir,
    LIGHTMAO_QA_SEED_EXAMPLE: '1',
    LIGHTMAO_USER_DATA_DIR: join(root, 'profile'),
    LIGHTMAO_QA_PROFILE: join(root, 'profile'),
  };
  for (const k of Object.keys(env))
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_ADMIN_|ELECTRON_RUN_AS_NODE)/.test(k)) delete env[k];
  const binary = process.env.LIGHTMAO_QA_BINARY;
  app = await _electron.launch({
    executablePath: binary || require('electron'),
    args: binary ? [] : ['scripts/qa-desktop-entry.cjs'],
    env,
    cwd: resolve('.'),
  });
  const page = await app.firstWindow();
  await page.getByRole('navigation', { name: '主导航' }).waitFor({ timeout: 20000 });
  const picker = page.getByRole('button', { name: /^选择模型/ });
  const depth = page.getByRole('slider', { name: '思考深度' });
  assert.equal(await depth.isVisible(), false);
  assert.equal(await picker.locator('.model-effort').innerText(), '高');
  assert.equal(
    await picker.evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  await picker.click();
  await depth.waitFor({ timeout: 5000 });
  assert.equal(await depth.getAttribute('aria-valuetext'), '高');
  const modelPanel = page.getByRole('dialog', { name: '模型与思考深度' });
  assert.equal(await modelPanel.locator('.model-choice strong').innerText(), '高');
  await modelPanel.getByRole('button', { name: '使用最低推理强度' }).click();
  await page.locator('.reasoning-slider input[aria-disabled="false"][aria-valuetext="关闭"]').waitFor();
  await modelPanel.getByRole('button', { name: '恢复默认推理强度' }).click();
  await page.locator('.reasoning-slider input[aria-disabled="false"][aria-valuetext="高"]').waitFor();
  await depth.press('ArrowLeft');
  await page
    .locator('.reasoning-slider input[aria-disabled="false"][aria-valuetext="低"]')
    .waitFor({ timeout: 5000 });
  assert.equal(await picker.locator('.model-effort').innerText(), '低');
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/model-selection') && r.request().method() === 'PATCH',
  );
  await depth.press('End');
  assert.equal((await saved).status(), 200);
  await page
    .locator('.reasoning-slider input:enabled[aria-disabled="false"][aria-valuetext="最高"]')
    .waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await depth.waitFor({ state: 'hidden' });
  assert.equal(await picker.locator('.model-effort').innerText(), '最高');
  pass('collapsed model shows the saved effort and hides the slider');
  const call = (url, payload) =>
    page.evaluate(
      async ({ url, payload }) => {
        const res = await fetch(url, {
          method: payload ? 'POST' : 'GET',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token'),
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw Error(url + ' ' + res.status + ' ' + (await res.text()).slice(0, 180));
        return res.json();
      },
      { url, payload },
    );
  const auth = await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} });
  assert.equal((await call('/api/permissions')).mode, 'full');
  if (custom) {
    const configured = await api.app.inject({
      method: 'PATCH',
      url: '/api/permissions',
      headers: { authorization: 'Bearer ' + auth.json().token },
      payload: { mode: 'custom', revision: 0 },
    });
    assert.equal(configured.statusCode, 200);
    assert.equal((await call('/api/permissions')).mode, 'custom');
  }
  skillId = (await call('/api/bootstrap')).skills.find((s) => s.slug === 'computer-use').id;
  const initial = await call('/local/bootstrap');
  const session = await call('/local/sessions', {
    projectId: initial.sessions[0].projectId,
    expertTeamChoice: 'none',
  });
  const activated = join(root, 'fixture-activated');
  fixture = spawn(target, [], {
    stdio: 'ignore',
    env: { ...process.env, LIGHTMAO_QA_ACTIVATED: activated },
  });
  async function waitForWindow(appName, pid, caption) {
    for (let i = 0; i < 35; i++) {
      await delay(240);
      const list = JSON.parse(
        spawnSync(
          'dist/runtime/computer-use/agent-desktop',
          ['list-windows', '--app', appName, '--session', 'qa'],
          {
            env: { HOME: root, AGENT_DESKTOP_HOME: root, PATH: '/usr/bin:/bin' },
            encoding: 'utf8',
          },
        ).stdout,
      );
      if (list.error?.code === 'APP_NOT_FOUND') continue;
      assert(list.ok);
      const match = list.data?.find(
        (w) => w.visible && !w.minimized && w.pid === pid && w.title.includes(caption),
      );
      if (match) return match.id;
    }
    throw Error('No visible QA window for ' + appName);
  }
  const fixtureWindow = await waitForWindow(targetName, fixture.pid, 'LightMao QA');
  const panel = async (kind) => {
    for (let i = 0; i < 165; i++) {
      if (failed) throw failed;
      const w = app
        .windows()
        .find((w) => !w.isClosed() && w.url().includes('computer-request.html'));
      if (w) {
        await w.locator('body[data-kind="' + kind + '"]').waitFor({ timeout: 3500 });
        if (chromeWindow && ['open', 'download', 'screenshot', 'action'].includes(kind)) {
          const title = await w.locator('#target').textContent();
          assert(title.includes(chromeWindow) && title.startsWith('Google Chrome'));
          if (kind !== 'open') assert(title.includes(browserName));
        } else if (['open', 'action', 'screenshot'].includes(kind))
          assert((await w.locator('#target').textContent()).startsWith(targetName));
        await delay(160);
        return w;
      }
      await delay(100);
    }
    throw Error('no ' + kind + ' panel, turn ' + turn);
  };
  const respond = async (w, choice) => {
    if (choice) await w.locator(choice).click({ timeout: 2000 });
    await w
      .locator('#confirm')
      .click({ noWaitAfter: true, timeout: 2000 })
      .catch((e) => {
        if (!w.isClosed()) throw e;
      });
    for (let i = 0; i < 25 && !w.isClosed(); i++) await delay(50);
    assert(w.isClosed());
  };
  await app.evaluate(({ Menu }) => {
    Menu.getApplicationMenu().getMenuItemById('computer-permissions').click();
  });
  const guide = await panel('permissions');
  await guide.locator('#refresh').click({ timeout: 2500 });
  await guide.screenshot({ path: join(out, 'permissions.png') });
  await respond(guide);
  pass('onboarding via application menu');
  const run = await call('/local/sessions/' + session.id + '/runs', {
    mode: 'ark',
    workMode: 'act',
    skillIds: [skillId],
    prompt: '电脑操作，检查本机测试窗口。',
  });
  let events;
  if (custom)
    for (const kind of ['open', 'action', 'action', 'screenshot']) {
      const w = await panel(kind);
      await w.screenshot({ path: join(out, kind + '.png') });
      if (kind === 'open')
        assert.equal(await waitForWindow(targetName, fixture.pid, 'LightMao QA'), fixtureWindow);
      await respond(w, '#allow');
    }
  const handoff = await panel('handoff');
  assert(!existsSync(activated), 'the background app became active before the handoff');
  pass('native open, fill, click, capture and wait leave the application in the background');
  pass(
    custom
      ? 'custom mode requests approval for open, actions and screenshot'
      : 'default full mode reaches handoff with zero permission clicks',
  );
  await handoff.screenshot({ path: join(out, 'handoff.png') });
  assert.equal(turn, 7);
  // Simulate the user's action in our disposable window, independently of the
  // waiting model. No application outside this fixture is a target.
  const human = (await nativeTarget(targetName, undefined, signalForFixture())).target;
  function signalForFixture() {
    return AbortSignal.timeout(10000);
  }
  assert(human);
  try {
    const snapshot = await human.snapshot(signalForFixture());
    const button = [...snapshot.refs].find(([, label]) => label.includes('button 已验证'));
    assert(button);
    await human.act({ action: 'click', ref: button[0] }, signalForFixture());
    assert.match((await human.snapshot(signalForFixture())).tree, /人工已处理/);
  } finally {
    await human.close();
  }
  assert.equal(turn, 7, 'no model calls while waiting for the human');
  await respond(handoff, '#allow');
  for (let i = 0; i < 180; i++) {
    events = await call('/local/runs/' + run.id + '/events');
    if (events.some((e) => e.type === 'run.finished')) break;
    await delay(200);
  }
  if (failed) throw failed;
  assert.equal(turn, 9, JSON.stringify(events.slice(-2)).slice(-750));
  assert(handoff.isClosed());
  assert.equal(events.at(-1).data.status, 'completed');
  assert.doesNotMatch(
    JSON.stringify(events),
    /QA中文回读|请在测试窗口按下|lightmao-private-view|data:image\/jpeg/,
  );
  const second = await call('/local/sessions/' + session.id + '/runs', {
    mode: 'ark',
    workMode: 'act',
    skillIds: [skillId],
    prompt: '电脑操作，读取测试窗口并等待我接管。',
  });
  if (custom) await respond(await panel('open'), '#allow');
  for (let i = 0; i < 100 && turn < 11 && !failed; i++) await delay(100);
  if (failed) throw failed;
  assert.equal(turn, 11);
  const bar = app.windows().find((w) => w.url().includes('computer-use.html'));
  assert(bar, 'no stop indicator');
  await bar.screenshot({ path: join(out, 'stop-indicator.png') });
  await bar
    .locator('a')
    .click({ noWaitAfter: true, timeout: 1500 })
    .catch((e) => {
      if (!bar.isClosed()) throw e;
    });
  for (let i = 0; i < 80; i++) {
    events = await call('/local/runs/' + second.id + '/events');
    if (events.some((e) => e.type === 'run.finished')) break;
    await delay(100);
  }
  assert.equal(events.at(-1).data.status, 'cancelled');
  assert(bar.isClosed());
  pass('floating stop interrupts second run');
  const third = await call('/local/sessions/' + session.id + '/runs', {
    mode: 'ark',
    workMode: 'act',
    skillIds: [skillId],
    prompt: '电脑操作，等我处理权限。',
  });
  const pending = await panel('handoff');
  await respond(pending, '#stop');
  for (let i = 0; i < 80; i++) {
    events = await call('/local/runs/' + third.id + '/events');
    if (events.some((e) => e.type === 'run.finished')) break;
    await delay(100);
  }
  assert.equal(events.at(-1).data.status, 'cancelled');
  assert(pending.isClosed());
  assert.equal(turn, 12);
  pass('handoff without a window cancels the run on Stop');
  chrome = await chromium.launch({
    channel: 'chrome',
    headless: false,
    chromiumSandbox: true,
    args: ['--force-renderer-accessibility', '--mute-audio'],
  });
  const context = await chrome.newContext({
    acceptDownloads: true,
    viewport: { width: 1280, height: 720 },
  });
  const other = await context.newPage();
  await other.setContent('<title>Other test tab</title>');
  const page2 = await context.newPage();
  await page2.route('https://fixture.test/**', (r) =>
    r.fulfill(
      r.request().url().endsWith('/sample.csv')
        ? {
            contentType: 'text/csv',
            headers: { 'content-disposition': 'attachment; filename="sample.csv"' },
            body: csv,
          }
        : {
            contentType: 'text/html; charset=utf-8',
            body: `<title>${browserName}</title><a href="/sample.csv">下载测试文件</a>
            <button style="position:absolute;left:340px;top:22px;width:160px;height:80px"
              onclick="this.innerText='点击次数'+(++window.hits)">坐标测试</button>
            <script>window.hits=0</script><iframe style="position:absolute;top:160px;left:50px" srcdoc="<button>嵌套页面</button>"></iframe>`,
          },
    ),
  );
  await page2.goto('https://fixture.test/');
  // Playwright normally forces document.hasFocus() to true even for background tabs.
  for (const tab of [other, page2]) {
    const client = await context.newCDPSession(tab);
    await client.send('Emulation.setFocusEmulationEnabled', { enabled: false });
  }
  const cdp = await chrome.newBrowserCDPSession();
  const pid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(
    (p) => p.type === 'browser',
  ).id;
  await cdp.detach();
  chromeWindow = await waitForWindow('Google Chrome', pid, browserName);
  assert(chromeWindow, 'no matching test Chrome window');
  const showWorkbench = async () => {
    await app.evaluate(({ app, BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('http'));
      app.focus({ steal: true });
      main.show();
      main.focus();
    });
    await page2.waitForFunction(() => !document.hasFocus(), null, { timeout: 5000 });
  };
  await showWorkbench();
  await page2.evaluate(() => {
    window.activations = 0;
    window.addEventListener('focus', () => window.activations++);
  });
  const previewSession = await call('/local/sessions', {
    projectId: initial.sessions[0].projectId,
    expertTeamChoice: 'none',
  });
  const vision = await call('/local/sessions/' + previewSession.id + '/runs', {
    mode: 'ark',
    workMode: 'act',
    skillIds: [skillId],
    prompt: '电脑操作，点击测试窗口中的坐标测试按钮一次并核验。',
  });
  if (custom)
    for (const kind of ['open', 'screenshot']) await respond(await panel(kind), '#allow');
  // Select the active run just as a user returning to this conversation would.
  // A newly mounted workbench must be able to recover its existing preview.
  await page.evaluate(({ owner, id }) => sessionStorage.setItem('lightmao.active.' + owner, id),
    { owner: (await call('/api/bootstrap')).user.id, id: previewSession.id });
  await page.reload();
  const preview = page.getByRole('button', { name: '双击切换到 Google Chrome' });
  await preview.locator('img').waitFor({ timeout: 20000 });
  await preview.locator('img').evaluate(img => img.decode());
  await page.screenshot({ path: join(out, custom ? 'window-preview-custom.png' : 'window-preview.png') });
  assert.equal(await page2.evaluate(() => document.hasFocus()), false, 'preview stole focus');
  await preview.click();
  assert.equal(await page2.evaluate(() => document.hasFocus()), false, 'single click switched windows');
  assert.equal(await page2.evaluate(() => window.activations), 0, 'Chrome briefly stole focus');
  await preview.dblclick();
  await page2.waitForFunction(() => document.hasFocus(), null, { timeout: 8000 });
  assert((await page2.evaluate(() => window.activations)) > 0);
  assert.equal(await other.evaluate(() => document.hasFocus()), false);
  assert.equal(await page2.evaluate(() => window.hits), 0);
  await showWorkbench();
  await page2.evaluate(() => { window.activations = 0; });
  await page.getByRole('button', { name: '关闭后台操作预览' }).click();
  await preview.waitFor({ state: 'hidden' });
  previewChecked.resolve();
  if (custom) await respond(await panel('action'), '#allow');
  pass('background preview, exact Chrome window focus and independent dismissal');
  for (let i = 0; i < 150; i++) {
    events = await call('/local/runs/' + vision.id + '/events');
    if (events.some((e) => e.type === 'run.finished')) break;
    await delay(150);
  }
  if (failed) throw failed;
  assert.equal(turn, 16);
  assert.equal(await preview.count(), 0);
  assert.equal(events.at(-1).data.status, 'completed');
  assert.equal(await page2.evaluate(() => window.hits), 1);
  assert.equal(await page2.evaluate(() => window.activations), 0, 'background click activated Chrome');
  pass('Chrome stayed in the background during the coordinate click and verification');
  // Playwright saves the exact Chrome event, simulating the user's file choice.
  // The actual UI approval, private IPC, AX click, file validation and model receipt run normally.
  await app.evaluate(({ dialog }, path) => {
    const original = dialog.showOpenDialog;
    const saved = new Promise((resolve) => {
      globalThis.fixtureSaved = resolve;
    });
    dialog.showOpenDialog = async (...args) => {
      if (args.at(-1).title !== '核对 Chrome 下载结果') return original(...args);
      await saved;
      return { canceled: false, filePaths: [path] };
    };
  }, testFile);
  // Replay a text-only model asking for pixels and then taking a fresh observation.
  // Only the local fixture API and synthetic upstream are used.
  const switched = await api.app.inject({
    method: 'PATCH',
    url: '/api/admin/model',
    headers: { authorization: 'Bearer ' + auth.json().token },
    payload: { modelId: 'fixture-text-only', revision: 0 },
  });
  assert.equal(switched.statusCode, 200);
  const saving = page2
    .waitForEvent('download', { timeout: 25000 })
    .then((file) => file.saveAs(testFile));
  saving.catch(() => {});
  const fourth = await call('/local/sessions/' + session.id + '/runs', {
    mode: 'ark',
    workMode: 'act',
    skillIds: [skillId],
    prompt: '电脑操作，仅下载测试窗口中的测试文件。',
  });
  if (custom) {
    await respond(await panel('open'), '#allow');
    const question = await panel('download');
    assert.match(await question.locator('#detail').innerText(), /链接「下载测试文件」/);
    await question.screenshot({ path: join(out, 'download.png') });
    await question.keyboard.press('2');
    assert.equal(await question.locator('#stop').getAttribute('aria-checked'), 'true');
    await question.keyboard.press('1');
    assert.equal(await question.locator('#allow').getAttribute('aria-checked'), 'true');
    await respond(question);
  }
  await saving;
  await app.evaluate(() => {
    globalThis.fixtureSaved();
    delete globalThis.fixtureSaved;
  });
  for (let i = 0; i < 80; i++) {
    events = await call('/local/runs/' + fourth.id + '/events');
    if (events.some((e) => e.type === 'run.finished')) break;
    await delay(150);
  }
  if (failed) throw failed;
  assert.equal(turn, 22);
  assert.equal(events.at(-1).data.status, 'completed');
  assert.equal(await readFile(testFile, 'utf8'), csv);
  assert.equal(await page2.evaluate(() => window.activations), 0, 'download activated Chrome');
  assert(!JSON.stringify(events).includes(testFile));
  pass('scoped native Chrome download and verified receipt');
  const db = new Store(join(dataDir, 'local.sqlite'));
  try {
    for (const kind of ['trace-payload', 'tool-payload', 'session']) {
      const found = db.list(kind);
      assert(found.length, kind);
      const leaked = found.filter((v) =>
        /QA中文回读|请在测试窗口按下|lightmao-private-view|data:image\/jpeg/.test(
          JSON.stringify(v),
        ),
      );
      assert(!leaked.length, kind + ' contains private view ' + leaked.length);
    }
  } finally {
    db.db.close();
  }
  pass('trace, event and archive privacy');
  await writeFile(
    join(out, 'computer-qa.json'),
    JSON.stringify({ checks, turn, packaged: !!binary }, null, 2),
  );
  console.log(out);
} finally {
  previewChecked.resolve();
  fixture?.kill();
  await chrome?.close();
  await app?.close();
  await api?.app.close();
  upstream.closeAllConnections();
  upstream.close();
  await rm(root, { recursive: true, force: true });
}
