// End-to-end desktop smoke for the Android protocol, using only a loopback listener.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, request } from 'playwright';
import { createMockApi } from './mock-model.ts';
import { newVerificationRun } from './verification-output.mjs';

const dataDir = await newVerificationRun('phone');
const choice = { question: '测试项目要创建成哪种类型？', options: ['空文件夹', 'Python 项目', 'Web 项目'] };
const api = await createMockApi({ dataDir, demo: true }, undefined, {
  ...choice,
  personalReply: () => ({ kind: 'reply', text: '你好，来自轻喵个人助手。' }),
});
let desktop, client;
try {
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(ARK_|OSS_|DOUBAO_|LIGHTMAO_|WECHAT_PAY_|ELECTRON_RUN_AS_NODE$)/.test(key))
      delete env[key];
  }
  const profile = join(dataDir, 'profile');
  Object.assign(env, {
    LIGHTMAO_API_URL: 'http://127.0.0.1:' + api.app.server.address().port,
    LIGHTMAO_QA_PROFILE: profile,
    LIGHTMAO_USER_DATA_DIR: profile,
    LIGHTMAO_DATA_DIR: dataDir,
  });
  desktop = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: ['scripts/qa-desktop-entry.cjs', '--lightmao-qa-hidden'],
    env,
  });
  const page = await desktop.firstWindow({ timeout: 90_000 });
  const status = () => page.evaluate(() => window.lightmaoDesktop.phone('status'));
  await page.getByRole('navigation', { name: '主导航' }).waitFor();
  assert.equal((await status()).address, undefined);
  if (process.platform === 'darwin') {
    const info = await page.evaluate(() => window.lightmaoDesktop.card({ op: 'supported' }));
    assert.equal(info.control, false);
    await assert.rejects(page.evaluate(() => window.lightmaoDesktop.card({ op: 'raw' })));
  }
  await desktop.evaluate(({ Menu }) =>
    Menu.getApplicationMenu().getMenuItemById('settings').click(),
  );
  await page.getByText('下载 Android 版', { exact: true }).click();
  const download = page.getByRole('img', { name: '安卓安装包下载二维码' });
  await download.waitFor();
  // Save the actual QR vector. A hidden window can suspend compositor frames.
  const svg = await download.evaluate((el) => new XMLSerializer().serializeToString(el));
  assert.match(svg, /<path d="M/);
  await writeFile(join(dataDir, 'android-download.svg'), svg);
  assert.equal((await status()).address, undefined);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => (window.copiedDownload = text) },
    });
  });
  await page.getByRole('button', { name: '复制下载链接' }).click();
  const copied = await page.evaluate(() => {
    delete navigator.clipboard;
    return window.copiedDownload;
  });
  const { androidPreviewArgs } = createRequire(import.meta.url)('../apps/desktop/phone.cjs');
  const preview = androidPreviewArgs(false, process.cwd())[0]?.split('=')[1];
  const base = 'https://lightmao.tensorbytes.com/downloads/android/';
  assert.equal(copied, base + (preview ? preview + '/' : '') + 'LightMao.apk');
  const label = preview ? 'Android ' + preview.split('/')[0] + ' 预览版' : 'Android 正式版';
  await page.getByText(label, { exact: true }).waitFor();
  await page.getByLabel('电脑网络地址').selectOption('127.0.0.1');
  await page.getByRole('button', { name: '开启配对' }).click();
  await page.getByRole('img', { name: '手机配对二维码' }).waitFor();
  assert.equal(await download.count(), 0);
  const [, address, , invite] = (await status()).code.split('|');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  // The separate desktop-phone unit test verifies the generated certificate fingerprint.
  client = await request.newContext({ baseURL: 'https://' + address, ignoreHTTPSErrors: true });
  let credential = invite;
  async function call(action, data = {}, expected = 200) {
    const response = await client.post('/v1', {
      headers: { Authorization: 'Bearer ' + credential },
      data: { action, ...data },
      maxRedirects: 0,
    });
    assert.equal(response.status(), expected, action);
    return response.json();
  }
  credential = (await call('pair')).token;
  assert.equal((await status()).paired, true);
  const projects = await call('projects');
  assert.equal(projects.mobileMedia, true);
  const [workspace] = projects.projects;
  assert.deepEqual(Object.keys(workspace).sort(), ['id', 'name']);
  const project = workspace.id;
  const session = (await call('create', { project })).id;
  assert((await call('sessions', { project })).sessions.some((s) => s.id === session));
  const other = (await call('create', { project })).id;
  // Real Electron IPC and paired LM1. A phone cannot supply its own grant or route.
  assert.equal(projects.cardBridge, 1);
  assert.equal(typeof projects.cardName, 'string');
  assert.equal(projects.cardAssistant, undefined);
  const voice = {id:'c'.repeat(32), text:'你好，轻喵。'};
  await call('cardAssistant', voice, 400);
  await call('voice', { mode:'cardDictate',op:'start' }, 400);
  await page.evaluate(() => window.lightmaoDesktop.phone('assistant-on'));
  assert.equal((await call('projects')).cardAssistant, 1);
  await call('cardAssistant', {...voice, session}, 400);
  let response = await call('cardAssistant', voice);
  assert.equal(response.status,'pending');
  for (let i=0; response.status==='pending' && i<60; i++) {
    await delay(150);
    response = await call('cardAssistantQuery', {id:voice.id});
  }
  assert.deepEqual(response,{id:voice.id, status:'ready',reply:'你好，来自轻喵个人助手。'});
  assert.ok((await call('cardAssistantCancel')).ok);
  assert.equal((await call('cardAssistantQuery', {id:voice.id})).status,'failed');
  const share = await call('cardAttach', {
    project, session, accessory: 'a'.repeat(32), stop: '1', stopApproved: true,
    cardRoute: 'b'.repeat(32),
  });
  assert.equal(share.stopGranted, false);
  assert.equal(share.card.allow, 3);
  assert.equal(share.card.permit, '0000000000000000');
  const cardCtx = share.card.ctx;
  await page.evaluate(() => window.lightmaoDesktop.phone('assistant-off'));
  await call('cardAssistantQuery', {id:voice.id}, 400);
  assert.equal((await call('view', { session: other, cardCtx })).card, null);
  assert.equal((await call('view', { session, cardCtx })).card.ctx, cardCtx);
  async function waitForView(ready) {
    const deadline = Date.now() + 45000;
    do {
      await delay(350);
      const view = await call('view', { session, decisions: '1', cardCtx });
      if (ready(view)) return view;
    } while (Date.now() < deadline);
    assert.fail('Timed out waiting for phone view');
  }
  for (const answer of [{ index: '1' }, { customText: '先建空目录，后续再决定' }]) {
    const prompt = '请新建测试项目，先询问类型 ' + Object.keys(answer)[0];
    const message = { session, prompt };
    if (answer.index) {
      const block = Buffer.from('测试项目资料');
      const { token, offset } = await call('upload', {
        session, name: '计划.txt', mime: 'text/plain', index: '0', offset: '0',
        data: block.toString('base64url'), last: '1',
      });
      assert.equal(offset, block.length);
      message.upload = token;
      await call('send', { ...message, session: other }, 400);
    }
    const { run } = await call('send', message);
    const view = await waitForView((v) => v.decision || !v.run);
    assert.ok(view.decision, view.failure || 'Missing question');
    const { id } = view.decision;
    assert.deepEqual(view.decision, { id, ...choice });
    assert.match((await call('view', { session })).progress, /等待你选择/);
    const activeCard = (await call('view', { session, cardCtx })).card;
    assert.equal(activeCard.state, 2);
    assert.equal(activeCard.allow, 3);
    assert(!JSON.stringify(activeCard).includes(session));
    assert.equal((await call('view', { session: other })).decision, null);
    const reply = { session, run, id, ...answer };
    await call('decision', { ...reply, session: other }, 400);
    await call('decision', { ...reply, index: '1', customText: '不能同时提交' }, 400);
    await call('decision', { ...reply, id: '00000000-0000-4000-a000-000000000000' }, 400);
    assert.ok((await call('decision', reply)).ok);
    await call('decision', reply, 400);
    const done = await waitForView((v) => !v.run);
    assert.equal(done.decision, null);
    assert.equal(done.status, 'completed');
    assert.equal(done.messages.filter((m) => m.text === prompt).length, 1);
    assert.equal(done.messages.find((m) => m.text === prompt).attachments, answer.index ? 1 : 0);
    assert.match(done.messages.at(-1).text, /项目上下文已就绪|检查完成/);
  }
  await page.evaluate(() => window.lightmaoDesktop.phone('card-revoke'));
  assert.equal((await call('view', { session, cardCtx })).card, null);
  await desktop.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('logout').click());
  await page.waitForFunction(async () => !(await window.lightmaoDesktop.phone('status')).address);
  console.log('Verified phone pairing, gated personal assistant, card scope and revocation, project/session scope, Agent round trip and logout');
} finally {
  await client?.dispose();
  await desktop?.close();
  api.app.server.closeAllConnections();
  await api.app.close();
}
