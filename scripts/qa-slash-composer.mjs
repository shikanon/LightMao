import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import desktop from '../apps/desktop/proxy.cjs';
// Browser plugin not available. Private Playwright profile, actual rendered UI.
// Run/approve/supervision responses below are explicit interaction fixtures; no models run.
const root = await mkdtemp(join(tmpdir(), 'lm-slash-ui-'));
const gallery = resolve(
  process.env.LIGHTMAO_QA_ARTIFACT_DIR ||
    '/Users/bytedance/.codex/visualizations/2026/11/03/lightmao-slash-ui',
);
const webRoot = resolve(process.env.LIGHTMAO_QA_WEB_ROOT || 'dist/web');
await mkdir(gallery, { recursive: true });
const receipt = {
  passed: false,
  completed: [],
  errors: [],
  runs: [],
  approvals: [],
  modelRequests: [],
  fixtureScope:
    'Pure rendered interactions and HTTP handoff contract; server integration and paid model behavior require separate acceptance.',
};
let api, local, proxy, browser, page, owner, token, a, b;
let showPlan = false,
  showReview = false,
  modern = true,
  automaticAdmission = true,
  workflowModes = true,
  approved = false;
async function until(check, message) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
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
const mark = (name) => {
  receipt.completed.push(name);
  console.log(JSON.stringify({ passed: name }));
};
const editor = () => page.getByRole('textbox', { name: '发送消息', exact: true });
const pill = (label) => page.getByRole('button', { name: '移除' + label + '模式', exact: true });
const send = () => page.getByRole('button', { name: '发送消息', exact: true });
async function usable() {
  await until(
    async () => (await editor().count()) && !(await editor().isDisabled()),
    'Composer did not become usable',
  );
}
async function selectSession(name) {
  await page.locator('.session-item').filter({ hasText: name }).click();
  await usable();
}
try {
  api = await createApi({ dataDir: join(root, 'api'), demo: true });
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
  token = login.token;
  owner = login.user.id;
  // Automatic game mode requires a project with a matching expert team.
  const project = (await call('/local/bootstrap')).projects.find((item) => item.engine === 'Godot');
  local.store.put('project', owner, {
    ...local.store.get('project', project.id, owner),
    expertTeamId: 'game-godot',
  });
  a = await call('/local/sessions', { projectId: project.id, title: 'Slash会话A' });
  b = await call('/local/sessions', { projectId: project.id, title: 'Slash会话B' });
  for (const session of [a, b])
    local.store.put('session', owner, {
      ...local.store.get('session', session.id, owner),
      workMode: 'plan',
    });
  proxy = desktop.createDesktopServer({
    webRoot,
    apiBase: api.app.listeningOrigin,
    agentBase: local.app.listeningOrigin,
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1512, height: 960 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.addInitScript(
    ({ token, owner, session }) => {
      if (window.top !== window || location.protocol !== 'http:') return;
      sessionStorage.setItem('lightmao.token', token);
      sessionStorage.setItem('lightmao.user', owner);
      sessionStorage.setItem('lightmao.active.' + owner, session);
    },
    { token, owner, session: a.id },
  );
  page = await context.newPage();
  page.on('pageerror', (error) => receipt.errors.push(error.message));
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/v1/'))
      receipt.modelRequests.push(new URL(request.url()).pathname);
  });
  await page.route('**/local/bootstrap', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.runtime.planExecutionHandoff = modern;
    body.runtime.automaticGameGoals = automaticAdmission;
    body.runtime.workflowModes = workflowModes;
    await route.fulfill({ response, json: body });
  });
  const plan = () => ({
    id: 'plan-interaction-fixture',
    sessionId: a.id,
    projectId: project.id,
    objective: '先确认再构建可玩样例',
    steps: [
      {
        id: 's1',
        text: '实现并运行样例',
        status: 'pending',
        acceptance: '真实输入能够改变游戏状态',
      },
    ],
    revision: 1,
    updatedAt: new Date().toISOString(),
    ...(approved ? { approvedAt: new Date().toISOString() } : {}),
  });
  await page.route('**/workflow', async (route) => {
    const goal = showReview
      ? {
          id: 'goal-interaction-fixture',
          sessionId: a.id,
          projectId: project.id,
          objective: '完成可玩的样例',
          provider: 'demo',
          evidencePolicy: 'runtime',
          status: 'reviewing',
          maxRounds: 12,
          rounds: 2,
          noProgressRounds: 0,
          revision: 3,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          evidence: [],
          supervision: {
            enabled: true,
            status: 'ready',
            reviewsStarted: 1,
            reviewsCompleted: 1,
            lastReview: {
              id: 'review-fixture',
              at: new Date().toISOString(),
              outcome: 'completed',
              action: 'change_strategy',
              summary: '先缩小关卡范围，再核对关键交互。',
              alternatives: ['先完成一条可玩的主路径。'],
            },
            candidate: { id: 'candidate-fixture' },
          },
        }
      : undefined;
    await route.fulfill({
      json: { requests: [], ...(showPlan ? { plan: plan() } : {}), ...(goal ? { goal } : {}) },
    });
  });
  await page.route('**/local/sessions/*/runs', async (route) => {
    const input = route.request().postDataJSON();
    receipt.runs.push(input);
    await route.fulfill({
      json: {
        id: randomUUID(),
        sessionId: a.id,
        projectId: project.id,
        prompt: input.prompt,
        mode: input.mode,
        status: 'completed',
        text: '',
        startedAt: new Date().toISOString(),
        toolCount: 0,
        toolErrorCount: 0,
      },
    });
  });
  await page.route('**/plan/approve', async (route) => {
    const input = route.request().postDataJSON();
    receipt.approvals.push(input);
    await delay(250);
    approved = true;
    await route.fulfill({
      json: modern ? { plan: plan(), run: { id: randomUUID(), status: 'running' } } : plan(),
    });
  });
  await page.goto('http://127.0.0.1:' + proxy.address().port);
  await usable();
  assert.equal(await page.title(), 'LightMao · Agent 工作台');
  assert(await page.getByRole('navigation', { name: '主导航' }).isVisible());
  assert.equal(await page.locator('vite-error-overlay').count(), 0);
  assert.equal(await page.getByRole('combobox', { name: '工作模式' }).count(), 0);
  assert.equal(await pill('Plan').count(), 0);
  assert.equal(await pill('Goal').count(), 0);
  mark(
    'Default composer has no execution dropdown or mode pill despite historical session.workMode=plan',
  );
  await editor().fill('/');
  await page.getByRole('listbox', { name: '选择工作方式' }).waitFor();
  assert.equal(
    await page.getByRole('listbox', { name: '选择工作方式' }).getByRole('option').count(),
    2,
  );
  await page.screenshot({ path: join(gallery, 'slash-menu.png') });
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert(await pill('Goal').isVisible());
  assert.equal(await editor().inputValue(), '');
  assert.equal(receipt.runs.length, 0);
  await editor().fill('/p');
  assert.equal(
    await page.getByRole('listbox', { name: '选择工作方式' }).getByRole('option').count(),
    1,
  );
  await page.keyboard.press('Tab');
  assert(await pill('Plan').isVisible());
  assert.equal(receipt.runs.length, 0);
  await editor().fill('/');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('listbox').count(), 0);
  assert.equal(await editor().inputValue(), '/');
  await editor().fill('/g');
  await page.getByRole('option').filter({ hasText: '/goal' }).click();
  assert(await pill('Goal').isVisible());
  await pill('Goal').click();
  mark(
    'Slash filtering, arrows, Enter, Tab, Escape, mouse choice and removable pills never send a message',
  );
  await editor().fill('/');
  await editor().dispatchEvent('compositionstart', { data: '中' });
  await editor().fill('/plan 中文正文');
  await editor().evaluate((node) =>
    node.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  assert.equal(receipt.runs.length, 0);
  assert.equal(await pill('Plan').count(), 0);
  await editor().dispatchEvent('compositionend', { data: '中' });
  assert.equal(await editor().inputValue(), '中文正文');
  assert(await pill('Plan').isVisible());
  await pill('Plan').click();
  await editor().fill('IME最终确认文字');
  await editor().evaluate((node) =>
    node.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  assert.equal(receipt.runs.length, 0);
  mark('IME Enter neither selects a command nor sends; the completed composition is parsed once');
  const bytes = encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(255) });
  await page
    .getByLabel('添加对话附件', { exact: true })
    .setInputFiles({ name: 'slash-attachment.png', mimeType: 'image/png', buffer: bytes });
  await page
    .getByRole('listitem')
    .filter({ hasText: 'slash-attachment.png' })
    .getByText('已添加', { exact: true })
    .waitFor();
  await editor().fill('');
  await page.evaluate(() => navigator.clipboard.writeText('/plan  保留缩进和附件'));
  await editor().focus();
  await page.keyboard.press((process.platform === 'darwin' ? 'Meta' : 'Control') + '+V');
  await until(
    async () => (await editor().inputValue()) === ' 保留缩进和附件',
    'Pasted slash command was not stripped',
  );
  assert(await pill('Plan').isVisible());
  assert.equal(
    await page.getByRole('listitem').filter({ hasText: 'slash-attachment.png' }).count(),
    1,
  );
  await pill('Plan').click();
  assert.equal(await editor().inputValue(), ' 保留缩进和附件');
  mark(
    'Actual clipboard text paste strips only the command; body indentation and uploaded attachment remain intact',
  );
  await editor().fill('/plan 会话A的草稿');
  await selectSession('Slash会话B');
  assert.equal(await pill('Plan').count(), 0);
  await selectSession('Slash会话A');
  assert(await pill('Plan').isVisible());
  assert.equal(await editor().inputValue(), '会话A的草稿');
  await send().click();
  await until(
    async () => (await editor().inputValue()) === '',
    'Successful send did not clear the sent draft',
  );
  assert.equal(receipt.runs.at(-1).workMode, 'plan');
  assert.equal(receipt.runs.at(-1).prompt, '会话A的草稿');
  assert.equal(receipt.runs.at(-1).assetIds.length, 1);
  assert.equal(await pill('Plan').count(), 0);
  await editor().fill('普通后续消息');
  await send().click();
  await until(async () => (await editor().inputValue()) === '', 'Ordinary send did not settle');
  assert.equal(Object.hasOwn(receipt.runs.at(-1), 'workMode'), false);
  mark(
    'Modes are isolated by session and apply to one explicit message; subsequent unselected sends omit workMode',
  );
  const completeGame = '根据所附录屏创建完整游戏，并持续核对玩法、画面、动画和声音。';
  await editor().fill(completeGame);
  assert(await page.getByText('完整游戏请求默认持续执行并自动试玩，可随时暂停。', { exact: true }).isVisible());
  await send().click();
  await until(async () => (await editor().inputValue()) === '', 'Automatic game send did not settle');
  assert.equal(Object.hasOwn(receipt.runs.at(-1), 'workMode'), false);
  assert.equal(Object.hasOwn(receipt.runs.at(-1), 'goalOptions'), false);
  await editor().fill('/goal ' + completeGame);
  await pill('Goal').click();
  await editor().fill(completeGame + '\n保留明确普通模式。');
  await send().click();
  await until(async () => (await editor().inputValue()) === '', 'Explicit act send did not settle');
  assert.equal(receipt.runs.at(-1).workMode, 'act');
  mark('Unselected complete-game send preserves native automatic admission; removing Goal pill preserves explicit act through edits');
  automaticAdmission = false;
  await page.reload();
  await usable();
  await editor().fill(completeGame);
  await send().click();
  await until(async () => (await editor().inputValue()) === '', 'Legacy Goal fallback did not settle');
  assert.equal(receipt.runs.at(-1).workMode, 'goal');
  assert.deepEqual(receipt.runs.at(-1).goalOptions, { evidencePolicy: 'playtest', visualMinScore: 90 });
  mark('A compatible older workflow backend receives explicit Goal and strict game options instead of a bounded act request');
  workflowModes = false;
  await page.reload();
  await usable();
  await editor().fill(completeGame);
  const beforeUnsupported = receipt.runs.length;
  await send().click();
  await page.getByText('当前本地 Agent 不支持 Plan / Goal，请先升级后再发送；此次指令未执行。', { exact: true }).waitFor();
  assert.equal(receipt.runs.length, beforeUnsupported);
  assert.equal(await editor().inputValue(), completeGame);
  mark('Unsupported workflow backend visibly blocks automatic complete-game submission and preserves the draft');
  automaticAdmission = true;
  workflowModes = true;
  showPlan = true;
  await page.reload();
  await usable();
  await page.getByRole('button', { name: '确认计划并开始执行', exact: true }).waitFor();
  await editor().fill('下一条消息的草稿');
  const beforeHandoff = receipt.runs.length;
  await page.getByRole('button', { name: '确认计划并开始执行', exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await until(() => approved, 'Approval fixture did not settle');
  await delay(350);
  assert.equal(receipt.approvals.length, 1);
  assert.deepEqual(receipt.approvals[0], { revision: 1, execute: true, mode: 'demo' });
  assert.equal(receipt.runs.length, beforeHandoff);
  assert.equal(await editor().inputValue(), '下一条消息的草稿');
  mark(
    'Modern plan confirmation makes exactly one approve request with execute/mode and no separate runs POST, preserving the future draft',
  );
  modern = false;
  approved = false;
  await page.reload();
  await usable();
  await page.getByRole('button', { name: '确认计划并开始执行', exact: true }).click();
  await until(
    () => receipt.runs.length === beforeHandoff + 1,
    'Legacy fallback did not submit its run',
  );
  assert.deepEqual(receipt.approvals[1], { revision: 1 });
  assert.equal(receipt.runs.at(-1).workMode, 'act');
  mark('Legacy backend fallback performs one approval followed by one act run');
  showPlan = false;
  showReview = true;
  await page.reload();
  await usable();
  await page.locator('.goal-supervision summary').click();
  assert(await page.getByText('先缩小关卡范围，再核对关键交互。', { exact: false }).isVisible());
  assert(await page.getByText('先完成一条可玩的主路径。', { exact: true }).isVisible());
  assert(await page.getByText('完成声明仍需独立审阅和实际证据核验。', { exact: true }).isVisible());
  await page.screenshot({ path: join(gallery, 'independent-review.png') });
  mark(
    'Goal displays independent review status and strategy suggestions while a completion candidate remains pending evidence',
  );
  const supervisionMessageId = randomUUID(),
    ordinaryMessageId = randomUUID();
  await page.route('**/local/sessions/' + a.id, async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    body.messages.push(
      {
        id: ordinaryMessageId,
        role: 'user',
        text: 'Goal 监护建议只是普通用户正文，不应被自动归类。',
        at: new Date().toISOString(),
        mode: 'demo',
      },
      {
        id: supervisionMessageId,
        role: 'user',
        origin: 'goal-supervisor',
        text: '下一步尝试：先完成一条可玩的主路径，再核对交互反馈。',
        at: new Date().toISOString(),
        mode: 'demo',
      },
    );
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await usable();
  const automatic = page.locator('#message-' + supervisionMessageId),
    processRow = automatic.locator('.goal-supervisor-process');
  assert.equal(await automatic.locator('.user-bubble').count(), 0);
  assert.equal(await processRow.getAttribute('open'), null);
  assert.equal(await processRow.locator('.goal-supervisor-plan').isVisible(), false);
  assert.equal(
    await page
      .locator('#message-' + ordinaryMessageId)
      .locator('.user-bubble')
      .count(),
    1,
  );
  await page.screenshot({ path: join(gallery, 'goal-supervisor-collapsed.png') });
  await processRow.locator('summary').click();
  assert(await processRow.locator('.goal-supervisor-plan').isVisible());
  assert.equal(await automatic.getAttribute('id'), 'message-' + supervisionMessageId);
  await page.screenshot({ path: join(gallery, 'goal-supervisor-expanded.png') });
  mark(
    'Only the trusted goal-supervisor origin renders as a collapsed process row; expanding reveals the next attempt and retains its message ID',
  );
  await page.setViewportSize({ width: 900, height: 900 });
  await page.screenshot({ path: join(gallery, 'slash-narrow.png') });
  assert.deepEqual(receipt.errors, []);
  assert.deepEqual(receipt.modelRequests, []);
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
  await writeFile(join(gallery, 'receipt.json'), JSON.stringify(receipt, null, 2));
  console.log(
    JSON.stringify({
      passed: receipt.passed,
      completed: receipt.completed.length,
      errors: receipt.errors,
      gallery,
    }),
  );
}
