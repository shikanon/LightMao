import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import desktop from '../apps/desktop/proxy.cjs';

// Browser plugin not available. Private Playwright profile and isolated services.
// The runs POST is intercepted: this verifies rendered controls and request payloads,
// never paid model/game quality, and does not touch the user's running Agent/database.
const root = await mkdtemp(join(tmpdir(), 'lm-continuous-ui-'));
const gallery = resolve(
  process.env.LIGHTMAO_QA_ARTIFACT_DIR ||
    '/Users/bytedance/.codex/visualizations/2026/11/03/lightmao-continuous-goal-ui',
);
const webRoot = resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web');
await mkdir(gallery, { recursive: true });
const receipt = {
  passed: false,
  browser: 'Browser plugin not available; private Playwright fallback',
  checks: [],
  errors: [],
  runs: [],
  modelRequests: [],
  viewport: { width: 1512, height: 960 },
  webRoot,
};
let api, local, proxy, browser, page, upstream;
const mark = (name) => receipt.checks.push(name);
try {
  upstream = createServer((request, response) => {
    receipt.modelRequests.push(request.url);
    response
      .writeHead(503, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: 'No models run in this UI fixture' }));
  });
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
  api = await createApi({
    dataDir: join(root, 'api'),
    demo: true,
    arkKey: 'local-ui-fixture-only',
    arkBase: 'http://127.0.0.1:' + upstream.address().port,
  });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  local = await createLocalAgent({
    dataDir: join(root, 'agent'),
    apiUrl: api.app.listeningOrigin,
    tickMs: 3600000,
  });
  await local.app.listen({ host: '127.0.0.1', port: 0 });
  const login = (
    await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
  ).json();
  const token = login.token,
    owner = login.user.id;
  const bootstrap = (
    await local.app.inject({
      method: 'GET',
      url: '/local/bootstrap',
      headers: { authorization: 'Bearer ' + token },
    })
  ).json();
  const project = bootstrap.projects[0];
  const session = (
    await local.app.inject({
      method: 'POST',
      url: '/local/sessions',
      headers: { authorization: 'Bearer ' + token },
      payload: { projectId: project.id, title: '持续目标界面验收' },
    })
  ).json();
  proxy = desktop.createDesktopServer({
    webRoot,
    apiBase: api.app.listeningOrigin,
    agentBase: local.app.listeningOrigin,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: receipt.viewport });
  await context.addInitScript(
    ({ token, owner, session }) => {
      if (window.top !== window || location.protocol !== 'http:') return;
      sessionStorage.setItem('lightmao.token', token);
      sessionStorage.setItem('lightmao.user', owner);
      sessionStorage.setItem('lightmao.active.' + owner, session);
    },
    { token, owner, session: session.id },
  );
  page = await context.newPage();
  page.on('pageerror', (error) => receipt.errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning')
      receipt.errors.push(message.text());
  });
  await page.route('**/api/ark/**', async (route) => {
    receipt.modelRequests.push(route.request().url());
    await route.abort();
  });
  await page.route('**/local/sessions/*/runs', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    receipt.runs.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        id: randomUUID(),
        sessionId: session.id,
        projectId: project.id,
        status: 'completed',
        text: '',
        startedAt: new Date().toISOString(),
      },
    });
  });
  await page.route('**/local/sessions/*/collaboration', async (route) =>
    route.fulfill({
      json: {
        tasks: [
          {
            id: randomUUID(),
            parentRunId: randomUUID(),
            sessionId: session.id,
            projectId: project.id,
            window: 1,
            role: {
              id: 'framework',
              name: '框架验收任务',
              kind: 'implementer',
              writePaths: ['runtime/'],
            },
            objective: '检查持续进展文案',
            acceptance: '检查点不作为截止',
            writePaths: ['runtime/'],
            dependsOn: [],
            maxTurns: 4,
            checkpointEveryTurns: 4,
            turns: 9,
            status: 'reported',
            summary: '真实循环由另组集成测试覆盖；这里只验证状态渲染。',
            changes: [],
            leases: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        leases: [],
        sources: [],
        evidence: [],
        checkpoints: [],
      },
    }),
  );
  receipt.url = 'http://127.0.0.1:' + proxy.address().port;
  await page.goto(receipt.url);
  const editor = page.getByRole('textbox', { name: '发送消息', exact: true });
  await editor.waitFor();
  await page.waitForFunction(
    () => !document.querySelector('textarea[aria-label="发送消息"]')?.disabled,
  );
  assert.equal(await page.title(), 'LightMao · 游戏创作工作台');
  assert(await page.getByRole('navigation', { name: '主导航' }).isVisible());
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  mark('Page identity, meaningful content and no framework overlay');
  await editor.fill('/goal 复刻视频游戏并持续实现');
  await page.getByRole('button', { name: '移除Goal模式', exact: true }).waitFor();
  const settings = page.locator('.goal-options-panel');
  await settings.locator('summary').click();
  assert.match(await settings.innerText(), /持续执行/);
  assert.equal(await page.getByLabel('目标轮数预算', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('目标时间预算（分钟）', { exact: true }).count(), 0);
  assert(!/预算到达|轮数预算|时间预算/.test(await settings.innerText()));
  await page.getByLabel('目标验收方式', { exact: true }).selectOption('playtest');
  const score = page.getByLabel('参考作品视觉最低分', { exact: true });
  await score.fill('82');
  await page.screenshot({ path: join(gallery, 'goal-settings.png') });
  mark(
    'Slash Goal settings retain acceptance/visual score and show no turn/minute cutoff controls',
  );
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('textarea[aria-label="发送消息"]')?.value === '',
  );
  assert.equal(receipt.runs.length, 1);
  assert.deepEqual(receipt.runs[0].goalOptions, { evidencePolicy: 'playtest', visualMinScore: 82 });
  assert.equal(receipt.runs[0].workMode, 'goal');
  assert.equal(receipt.runs[0].prompt, '复刻视频游戏并持续实现');
  mark(
    'Real Workbench send payload contains only user acceptance settings; slash command/body stays intact',
  );
  await page.getByRole('button', { name: '查看协作任务', exact: true }).click();
  const collaboration = page.getByLabel('Sub-Agent 协作', { exact: true });
  await collaboration.locator(':scope > summary').click();
  await collaboration.getByText('框架验收任务', { exact: true }).waitFor();
  assert.match(await collaboration.innerText(), /9 轮.*每 4 轮检查/);
  assert(!/9\s*\/\s*4|每个任务 3–4 轮/.test(await collaboration.innerText()));
  await page.screenshot({ path: join(gallery, 'subagent-checkpoint.png') });
  mark('Nine-turn Sub-Agent renders a four-turn checkpoint frequency, never a 9/4 cutoff');
  await page.getByRole('button', { name: '工具与资源', exact: true }).click();
  await page.getByRole('button', { name: '运行与验证', exact: true }).click();
  const start = page.getByRole('button', { name: /自动试玩.*修复/ });
  await start.click();
  await page.waitForFunction(() => document.querySelector('textarea[aria-label="发送消息"]'));
  assert.equal(receipt.runs.length, 2);
  assert.deepEqual(receipt.runs[1].goalOptions, { evidencePolicy: 'playtest' });
  assert.equal(receipt.runs[1].workMode, 'goal');
  mark('GameStudio starts a continuous playtest Goal without an implicit three-round cutoff');
  assert.equal(receipt.modelRequests.length, 0);
  assert.deepEqual(receipt.errors, []);
  mark('No console/page errors or paid model requests');
  receipt.passed = true;
} catch (error) {
  receipt.errors.push(error.stack || error.message);
  if (page && !page.isClosed())
    await page.screenshot({ path: join(gallery, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  if (proxy) await new Promise((done) => proxy.close(done));
  await local?.app.close();
  await api?.app.close();
  if (upstream) await new Promise((done) => upstream.close(done));
  await writeFile(join(gallery, 'receipt.json'), JSON.stringify(receipt, null, 2));
  console.log(
    JSON.stringify({
      passed: receipt.passed,
      checks: receipt.checks.length,
      errors: receipt.errors,
      gallery,
    }),
  );
}
