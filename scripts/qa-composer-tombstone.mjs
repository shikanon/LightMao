import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';
// Browser plugin not available: private Playwright, real input/upload/UI-state services.
// Only run POST responses are protocol fixtures. No model or user Chrome is used.
const root = await mkdtemp(join(tmpdir(), 'lm-composer-tombstone-'));
const gallery = resolve(
  process.env.LIGHTMAO_QA_ARTIFACT_DIR ||
    '/Users/bytedance/.codex/visualizations/2026/11/03/lightmao-composer-tombstone',
);
const webRoot = resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web');
await mkdir(gallery, { recursive: true });
const receipt = {
  passed: false,
  completed: [],
  errors: [],
  snapshots: {},
  runs: [],
  modelCalls: [],
  abortedNavigationSaves: 0,
};
let api,
  local,
  proxy,
  browser,
  page,
  owner,
  token,
  a,
  b,
  responseKind = 'success',
  release;
let dropEmptyPersistence = false,
  allowTombstoneSave = false;
const editor = () => page.getByRole('textbox', { name: '发送消息', exact: true });
async function until(check, message) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw Error(message);
}
async function call(path, payload) {
  const response = await local.app.inject({
    method: payload ? 'POST' : 'GET',
    url: path,
    headers: { authorization: 'Bearer ' + token },
    payload,
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json();
}
async function state(id) {
  return (await call('/local/sessions/' + id + '/ui-state/conversation')).value;
}
async function usable() {
  await until(
    async () => (await editor().count()) && !(await editor().isDisabled()),
    'Composer restoration did not finish',
  );
}
async function attach(name) {
  await page.getByLabel('添加对话附件', { exact: true }).setInputFiles({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from('Actual input bytes for ' + name),
  });
  await page
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByText('已添加', { exact: true })
    .waitFor();
}
async function send() {
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
}
try {
  api = await createApi({ dataDir: join(root, 'api'), demo: true });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: join(root, 'agent'),
    apiUrl: api.app.listeningOrigin,
    tickMs: 3600000,
  });
  // Keepalive fetches can outlive page interception. Fail the navigation save
  // at this owned fixture server so recovery must really read stale state.
  local.app.addHook('preHandler', async (request, reply) => {
    const input = request.body;
    if (
      dropEmptyPersistence &&
      !allowTombstoneSave &&
      request.method === 'PUT' &&
      request.url.endsWith('/ui-state/conversation') &&
      input?.value?.text === '' &&
      input.value.attachments?.length === 0
    ) {
      receipt.abortedNavigationSaves++;
      return reply.code(503).send({ error: '导航保存丢失夹具；只能从本地tombstone恢复' });
    }
  });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  token = login.token;
  owner = login.user.id;
  const project = (await call('/local/bootstrap')).projects[0];
  a = await call('/local/sessions', { projectId: project.id, title: '空草稿A' });
  b = await call('/local/sessions', { projectId: project.id, title: '保留草稿B' });
  proxy = desktop.createDesktopServer({
    webRoot,
    apiBase: api.app.listeningOrigin,
    agentBase: local.app.listeningOrigin,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 960 } });
  await context.addInitScript(
    ({ token, owner, session }) => {
      if (window.top !== window || location.protocol !== 'http:') return;
      sessionStorage.setItem('lightmao.token', token);
      sessionStorage.setItem('lightmao.user', owner);
      if (!sessionStorage.getItem('lightmao.active.' + owner))
        sessionStorage.setItem('lightmao.active.' + owner, session);
    },
    { token, owner, session: a.id },
  );
  page = await context.newPage();
  page.on('pageerror', (error) => receipt.errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/v1/'))
      receipt.modelCalls.push(new URL(request.url()).pathname);
  });
  await page.route('**/local/sessions/*/runs', async (route) => {
    const input = route.request().postDataJSON();
    receipt.runs.push(input);
    if (responseKind === 'failure') {
      await route.fulfill({ status: 503, json: { error: '明确的发送失败夹具，草稿应保留' } });
      return;
    }
    if (responseKind === 'hold') await new Promise((done) => (release = done));
    await route.fulfill({
      json: {
        id: randomUUID(),
        sessionId: a.id,
        projectId: project.id,
        status: 'completed',
        mode: input.mode,
        prompt: input.prompt,
        text: '',
        startedAt: new Date().toISOString(),
        toolCount: 0,
        toolErrorCount: 0,
      },
    });
  });
  await page.goto('http://127.0.0.1:' + proxy.address().port);
  await usable();
  await editor().fill('已发送的正文，不应从旧远端草稿恢复');
  await attach('sent-once.txt');
  await until(
    async () => (await state(a.id))?.attachments?.length === 1,
    'Old nonempty draft was not saved',
  );
  receipt.snapshots.beforeSend = await state(a.id);
  let reloaded = false;
  dropEmptyPersistence = true;
  // Simulate losing the final navigation save as well as beating the 220ms debounce.
  // Recovery must honor the newer local empty tombstone instead of reviving old media.
  await context.route('**/ui-state/conversation', async (route) => {
    if (reloaded && route.request().method() === 'GET' && !allowTombstoneSave) {
      const response = await route.fetch(),
        body = await response.json();
      receipt.snapshots.remoteBeforeRecovery = body.value;
      await route.fulfill({ response, json: body });
      allowTombstoneSave = true;
    } else await route.continue();
  });
  await send();
  await page.waitForFunction(() => {
    const input = document.querySelector('textarea[aria-label="发送消息"]');
    if (input?.value === '' && !document.querySelector('.conversation-attachment')) {
      window.__qaClearedAt = performance.now();
      return true;
    }
    return false;
  });
  await page.evaluate(() =>
    addEventListener(
      'pagehide',
      () =>
        sessionStorage.setItem('qa.reloadGap', String(performance.now() - window.__qaClearedAt)),
      { once: true },
    ),
  );
  page.once('framenavigated', () => (reloaded = true));
  await page.reload();
  await usable();
  receipt.reloadGapMs = await page.evaluate(() => Number(sessionStorage.getItem('qa.reloadGap')));
  assert(receipt.reloadGapMs < 220, 'The test did not beat the old 220ms save debounce');
  receipt.snapshots.afterImmediateReload = {
    text: await editor().inputValue(),
    attachments: await page.locator('.conversation-attachment').count(),
  };
  assert.equal(
    receipt.snapshots.remoteBeforeRecovery.text,
    receipt.snapshots.beforeSend.text,
    'The recovery must encounter the genuinely stale durable draft',
  );
  assert.equal(receipt.snapshots.remoteBeforeRecovery.attachments.length, 1);
  assert.equal(await editor().inputValue(), '');
  assert.equal(await page.locator('.conversation-attachment').count(), 0);
  await until(async () => {
    const saved = await state(a.id);
    return saved?.text === '' && saved.attachments?.length === 0;
  }, 'Empty tombstone was not reconciled back to durable state');
  receipt.snapshots.emptyDurable = await state(a.id);
  await page.screenshot({ path: join(gallery, 'empty-after-immediate-reload.png') });
  receipt.completed.push(
    'A newer empty tombstone survives reload under 220ms even when the navigation save is lost',
  );
  await context.unroute('**/ui-state/conversation');
  responseKind = 'failure';
  await editor().fill('发送失败必须保留的正文');
  await attach('retry-draft.txt');
  await send();
  await until(() => receipt.runs.length === 2, 'Failure request was not observed');
  await delay(300);
  assert.equal(await editor().inputValue(), '发送失败必须保留的正文');
  assert.equal(await page.getByRole('listitem').filter({ hasText: 'retry-draft.txt' }).count(), 1);
  receipt.completed.push('A failed send never clears its body or ready attachment');
  responseKind = 'hold';
  await send();
  await until(() => !!release, 'Delayed send was not held');
  await editor().fill('A等待回执时的新草稿');
  await attach('A-new-draft.txt');
  await page.locator('.session-item').filter({ hasText: '保留草稿B' }).click();
  await usable();
  await editor().fill('B不能被旧cleanup覆盖');
  await attach('B-draft.txt');
  release();
  await delay(550);
  assert.equal(await editor().inputValue(), 'B不能被旧cleanup覆盖');
  assert.equal(await page.getByRole('listitem').filter({ hasText: 'B-draft.txt' }).count(), 1);
  receipt.snapshots.scopeB = await state(b.id);
  assert.equal(receipt.snapshots.scopeB.text, 'B不能被旧cleanup覆盖');
  await page.locator('.session-item').filter({ hasText: '空草稿A' }).click();
  await usable();
  assert.equal(await editor().inputValue(), 'A等待回执时的新草稿');
  assert.equal(await page.getByRole('listitem').filter({ hasText: 'retry-draft.txt' }).count(), 0);
  assert.equal(await page.getByRole('listitem').filter({ hasText: 'A-new-draft.txt' }).count(), 1);
  await until(async () => {
    const saved = await state(a.id);
    return (
      saved?.text === 'A等待回执时的新草稿' &&
      saved.attachments?.length === 1 &&
      saved.attachments[0].name === 'A-new-draft.txt'
    );
  }, 'Scope A new draft and removal of sent attachments were not durably saved');
  receipt.snapshots.scopeA = await state(a.id);
  await page.screenshot({ path: join(gallery, 'new-draft-after-old-send-cleanup.png') });
  receipt.completed.push(
    'Old-scope send cleanup preserves new edits/attachments in both scopes and removes only sent attachments',
  );
  assert.deepEqual(receipt.errors, []);
  assert.deepEqual(receipt.modelCalls, []);
  assert.equal(receipt.runs.length, 3);
  receipt.passed = true;
} catch (error) {
  receipt.errors.push(error.stack || error.message);
  if (page && !page.isClosed())
    await page.screenshot({ path: join(gallery, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  release?.();
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  await writeFile(join(gallery, 'receipt.json'), JSON.stringify(receipt, null, 2));
  console.log(
    JSON.stringify({
      passed: receipt.passed,
      completed: receipt.completed,
      errors: receipt.errors,
      gallery,
    }),
  );
}
