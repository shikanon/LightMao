// A local model and an emulated LMC1 peripheral. Never scan or claim real hardware.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';
import { mockCompletion } from './mock-model.ts';

const dataDir = await mkdtemp(join(tmpdir(), 'lightmao-card-'));
const model = createServer(async (req, res) => {
  const blocks = [];
  for await (const data of req) blocks.push(data);
  const bytes = Buffer.concat(blocks).toString();
  if (bytes.includes('currentUser'))
    return mockCompletion(JSON.parse(bytes), res, {
      personalReply: () => ({ kind: 'reply', text: '助手收到啦。' }),
    });
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(': fixture pending\n\n');
});
model.listen(0, '127.0.0.1');
await once(model, 'listening');
let cloud, local, proxy, browser, page;
try {
  cloud = await createApi({
    dataDir,
    demo: true,
    arkKey: 'fixture',
    arkBase: 'http://127.0.0.1:' + model.address().port,
  });
  const apiBase = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir,
    apiUrl: apiBase,
    tickMs: 3600000,
    cardControlForTests: true,
    electronPath: join(dataDir, 'no-native-browser'),
  });
  const agentBase = await local.app.listen({ host: '127.0.0.1', port: 0 });
  proxy = desktop.createDesktopServer({ webRoot: resolve('dist/web'), apiBase, agentBase });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  browser = await chromium.launch({
    headless: true,
    channel: process.env.LIGHTMAO_CARD_QA_CHROME ? 'chrome' : undefined,
  });
  page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  await page.route('**/api/voice/session', (route) =>
    route.fulfill({ json: { ticket: 'x'.repeat(43) } }),
  );
  await page.addInitScript(() => {
    window.sent = [];
    window.lightmaoDesktop = {
      phone: async () => ({ addresses: [] }),
      onCardEvent: (fn) => {
        window.emitCard = fn;
        return () => {
          window.emitCard = null;
        };
      },
      card: async (q) => {
        if (q.op === 'supported') return { control: true };
        if (q.op === 'transcribe') {
          if (q.ticket.length !== 43) throw new Error('Missing ASR ticket');
          window.emitCard({ type: 'transcript', turn: q.turn, text: '向个人助手问好。' });
          return;
        }
        window.sent.push(q);
        if (q.op === 'scan')
          window.emitCard({
            type: 'device',
            device: { id: 'test', name: '模拟卡片', known: false },
          });
        if (q.op === 'connect') window.emitCard({ type: 'verify', digest: 'AABB1122' });
        if (q.op === 'confirm') window.emitCard({ type: 'ready', caps: 31, rev: 4 });
        if (q.op === 'profile')
          window.emitCard({ type: 'profileResult', phase: 2, code: 0, id: q.profile.id });
      },
    };
  });
  await page.goto('http://127.0.0.1:' + proxy.address().port + '/');
  const button = (name) => page.getByRole('button', { name, exact: true });
  await page.getByRole('button', { name: /账户菜单$/ }).click();
  await button('设置').click();
  await page.locator('.lmc-panel summary').click();
  await button('搜索轻喵卡').click();
  await button('连接').click();
  assert.equal(await page.evaluate(() => window.sent.some((q) => q.op === 'assistant')), false);
  await button('两端一致，确认登记').click();
  const voice = page.getByRole('switch', { name: /本次连接允许与个人助手/ });
  assert.equal(await voice.isChecked(), false);
  const nickname = page.getByLabel('昵称', { exact: true });
  assert.ok(await nickname.inputValue());
  await nickname.fill('轻喵');
  await button('发到卡片预览').click();
  await page.getByText('卡片已保存名片。').waitFor();
  assert.equal(
    await page.evaluate(() => window.sent.find((q) => q.op === 'profile').profile.avatar),
    1,
  );
  await page.getByRole('radio', { name: '像素猫' }).check();
  await page.getByRole('radio', { name: '暖橘' }).press('ArrowRight');
  assert.ok(await page.getByRole('radio', { name: '银蓝' }).isChecked());
  assert.equal(await page.getByText('卡片已保存名片。').count(), 0);
  assert.equal(await page.evaluate(() => window.sent.filter((q) => q.op === 'profile').length), 1);
  await button('发到卡片预览').click();
  await page.getByText('卡片已保存名片。').waitFor();
  const draft = await page.evaluate(() => window.sent.findLast((q) => q.op === 'profile').profile);
  assert.equal(draft.avatar, 0);
  assert.equal(draft.palette, 1);
  await voice.click();
  assert.equal(await voice.isChecked(), true);
  await page.evaluate(() => window.emitCard({ type: 'speech', turn: 1 }));
  await page.waitForFunction(() => window.sent.some((q) => q.op === 'chat' && q.kind === 2));
  assert.deepEqual(await page.evaluate(() => window.sent.filter((q) => q.op === 'chat')), [
    { op: 'chat', turn: 1, kind: 1, text: '向个人助手问好。' },
    { op: 'chat', turn: 1, kind: 2, text: '助手收到啦。' },
  ]);
  const select = page.getByLabel('轻喵卡关注会话', { exact: true });
  const session = await select.inputValue();
  assert.ok(session);
  await button('只读关注').click();
  await page.getByText('会话已共享。').waitFor();
  await voice.click();
  assert.equal(await voice.isChecked(), false);
  await page.getByRole('switch', { name: /测试账号允许/ }).click();
  await page.waitForFunction(() => window.sent.filter((q) => q.op === 'state').length >= 2);
  const send = (op, id) =>
    page.evaluate(
      ([op, id]) => {
        const { ctx, rev, target, permit } = window.sent.findLast((q) => q.op === 'state').state;
        window.emitCard({
          type: 'command',
          command: { id, op, ctx, rev, target, permit: op === 3 ? permit : '0000000000000000' },
        });
      },
      [op, id],
    );
  await send(2, 'a'.repeat(32));
  await page.locator('.lmc-notice').waitFor();
  await button('关闭卡片提醒').click();
  const started = await page.evaluate(async (session) => {
    const r = await fetch('/local/sessions/' + encodeURIComponent(session) + '/runs', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + sessionStorage.getItem('lightmao.token'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt: '仅模拟测试，请稍候。', mode: 'ark', workMode: 'act' }),
    });
    if (!r.ok) throw Error(await r.text());
    return (await r.json()).id;
  }, session);
  await send(1, 'b'.repeat(32));
  await page.waitForFunction(() =>
    window.sent.some((q) => q.op === 'state' && q.state.allow === 7),
  );
  await send(3, 'c'.repeat(32));
  await page.waitForFunction(
    () =>
      window.sent.some((q) => q.op === 'state' && q.state.state === 7) &&
      window.sent.some(
        (q) => q.op === 'result' && q.id.startsWith('c') && q.phase === 2 && q.code === 0,
      ),
  );
  assert.equal(local.store.list('run').find((r) => r.id === started)?.status, 'cancelled');
  const sent = await page.evaluate(() => window.sent);
  for (const q of sent.filter((q) => q.op === 'state')) {
    assert.ok(!JSON.stringify(q).includes(session) && !JSON.stringify(q).includes(started));
    assert.ok(!JSON.stringify(q).includes('仅模拟测试'));
  }
  await button('结束关注').click();
  assert.equal(await page.evaluate(() => window.sent.at(-1).op), 'clear');
  assert.deepEqual(errors, []);
  console.log(
    'PASS desktop card settings, account name, pixel profile, personal assistant reply, reminder, refresh, guarded Act stop and terminal receipt',
  );
} catch (error) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-550));
    console.error(
      await page.evaluate(() =>
        window.sent?.map((q) => [q.op, q.state?.state, q.state?.allow, q.phase, q.code]),
      ),
    );
  }
  throw error;
} finally {
  await browser?.close();
  proxy?.closeAllConnections();
  proxy?.close();
  model.closeAllConnections();
  model.close();
  await local?.app.close();
  await cloud?.app.close();
  await rm(dataDir, { recursive: true, force: true });
}
